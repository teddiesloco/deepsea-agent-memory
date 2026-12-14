import test from "node:test";
import assert from "node:assert/strict";
import { makeEngine, fakeClock } from "./helpers.js";
import { AdaptiveVectorIndex } from "../src/vector_index.js";
import { startHttpServer } from "../src/http_server.js";

test("1. SQLite trigger island epoch catches in-place same-timestamp update & partial island_keys delete while ignoring source ingest", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });

  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Chính sách đại lý khu vực miền Nam." });
  const l1 = engine.recordLesson({
    scopeId: "alpha",
    principalId: "bob",
    branch: "directive",
    text: "Áp dụng chiết khấu ban đầu 10% cho đại lý miền Nam.",
    sourceIds: ["s1"],
  });
  const l2 = engine.recordLesson({
    scopeId: "alpha",
    principalId: "bob",
    branch: "correction",
    text: "Bắt buộc đối soát công nợ trước ngày 5 hàng tháng.",
    sourceIds: ["s1"],
  });

  // Initial sync populates both lessons
  engine.syncIslandIndex("alpha");
  assert.equal(engine.syncIslandIndex("alpha").cached, true);

  // Source ingest bumps scopeVersion but must NOT invalidate island cache
  const v0 = engine.scopeVersion("alpha");
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s2", content: "Nhật ký vận hành không sửa lessons." });
  assert.ok(engine.scopeVersion("alpha") > v0);
  assert.equal(engine.syncIslandIndex("alpha").cached, true);

  // Edge case A: In-place UPDATE on deepsea_lessons with IDENTICAL updated_at, rowid, COUNT(*)
  const row1 = engine.db.prepare("SELECT id, lesson_id, updated_at FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1").get("alpha", l1.lessonId);
  const newCipher = engine.enc("alpha", row1.id, "Cập nhật đột xuất chiết khấu đặc biệt 18% mã ZETA99.");
  engine.db.prepare("UPDATE deepsea_lessons SET text_cipher = ? WHERE id = ?").run(newCipher, row1.id);
  const sUpd = engine.syncIslandIndex("alpha");
  assert.notEqual(sUpd.cached, true, "in-place same-timestamp UPDATE must invalidate island cache via SQLite trigger");
  assert.equal(sUpd.indexed.lessons, 1);
  const foundUpd = engine.searchActiveLessons({ scopeId: "alpha", principalId: "bob", query: "ZETA99 chiết khấu 18%" });
  assert.equal(foundUpd.items.length, 1);
  assert.match(foundUpd.items[0].text, /ZETA99/);

  // Edge case B: Partial deletion of ONLY 1 lesson from island_keys (other lesson remains, so EXISTS would be fooled)
  engine.db.prepare("DELETE FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' AND item_id = ?").run("alpha", l2.lessonId);
  const sPart = engine.syncIslandIndex("alpha");
  assert.notEqual(sPart.cached, true, "partial 1-item delete from island_keys must trigger backfill");
  assert.equal(sPart.indexed.lessons, 1);
  const foundL2 = engine.searchActiveLessons({ scopeId: "alpha", principalId: "bob", query: "đối soát công nợ trước ngày 5" });
  assert.equal(foundL2.items.length, 1);

  engine.close();
});

test("2. SQLite vec_invalidate trigger enables O(delta) append-only updates and forces rebuild on retract/update", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });

  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Tài liệu gốc về quy trình xuất hóa đơn điện tử." });
  await engine.drainQueue({ scopeId: "alpha" });

  const idx1 = await engine.vectorIndexAsync("alpha");
  assert.equal(idx1.ids.length, 1);
  assert.equal(idx1.rebuilds, 1);
  assert.equal(idx1.incrementalUpdates, 0);

  // Append-only ingest must take O(delta) incremental path (rebuilds stays 1, incrementalUpdates -> 1)
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s2", content: "Bổ sung hướng dẫn ký số token USB cho doanh nghiệp." });
  await engine.drainQueue({ scopeId: "alpha" });
  const idx2 = await engine.vectorIndexAsync("alpha");
  assert.equal(idx2.ids.length, 2);
  assert.equal(idx2.rebuilds, 1);
  assert.equal(idx2.incrementalUpdates, 1);

  // External SQL retraction on memory_records must fire trg_mrec_inv and force clean rebuild excluding retracted row
  const rec1Id = idx1.ids[0];
  engine.db.prepare("UPDATE memory_records SET retracted_at = ? WHERE id = ?").run(clock(), rec1Id);
  const idx3 = await engine.vectorIndexAsync("alpha");
  assert.equal(idx3.ids.length, 1);
  assert.equal(idx3.pos.has(rec1Id), false);
  assert.equal(idx3.rebuilds, 2);

  engine.close();
});

test("3. buildFromVectorsAsync yields event loop during IVF-Int8 build, matches sync bit-for-bit, and vectorIndexAsync single-flights concurrently", async () => {
  const count = 4500;
  const dim = 32;
  const ids = [];
  const vecs = [];
  let s = 42;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1; };
  for (let i = 0; i < count; i += 1) {
    ids.push(`rec_${i}`);
    const v = new Float32Array(dim);
    for (let j = 0; j < dim; j += 1) v[j] = rnd();
    vecs.push(v);
  }

  const syncIdx = new AdaptiveVectorIndex({ dim, annThreshold: 4096, seed: 1337 });
  syncIdx.buildFromVectors(ids, vecs);

  const asyncIdx = new AdaptiveVectorIndex({ dim, annThreshold: 4096, seed: 1337 });
  let heartbeats = 0;
  let running = true;
  const beat = () => {
    if (!running) return;
    heartbeats += 1;
    setImmediate(beat);
  };
  setImmediate(beat);
  await asyncIdx.buildFromVectorsAsync(ids, vecs);
  running = false;

  assert.equal(asyncIdx.mode, "ivf-int8");
  assert.ok(heartbeats >= 5, `expected non-blocking yields >= 5 heartbeats, got ${heartbeats}`);
  assert.deepEqual(Array.from(asyncIdx.centroids), Array.from(syncIdx.centroids));
  assert.deepEqual(Array.from(asyncIdx.qMatrix), Array.from(syncIdx.qMatrix));
  assert.deepEqual(Array.from(asyncIdx.scales), Array.from(syncIdx.scales));
  assert.deepEqual(asyncIdx.lists, syncIdx.lists);

  // Single-flight across 3 concurrent cold callers
  const engine = makeEngine({ grants: { alpha: { bob: "rw" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "sf1", content: "Single-flight concurrency verification document." });
  await engine.drainQueue({ scopeId: "alpha" });
  engine.clearVectorCache("alpha");
  const [a, b, c] = await Promise.all([
    engine.vectorIndexAsync("alpha"),
    engine.vectorIndexAsync("alpha"),
    engine.vectorIndexAsync("alpha"),
  ]);
  assert.strictEqual(a, b);
  assert.strictEqual(b, c);
  assert.equal(a.rebuilds, 1);
  engine.close();
});

test("4. Per-request non-enumerable _timings isolates concurrent HTTP recalls and error paths without shared engine state", async () => {
  const engine = makeEngine({ grants: { alpha: { bob: "r" }, beta: { bob: "r" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "owner", sourceId: "sa", content: "Thông tin bảo mật phạm vi alpha cho bob." });
  engine.ingestSource({ scopeId: "beta", principalId: "owner", sourceId: "sb", content: "Báo cáo doanh thu phạm vi beta cho bob." });
  await engine.drainQueue({ scopeId: "alpha" });
  await engine.drainQueue({ scopeId: "beta" });

  // Verify direct recall does not set shared engine._lastRecallTimings and _timings is non-enumerable
  const direct = await engine.recall({ scopeId: "alpha", principalId: "bob", query: "phạm vi alpha" });
  assert.equal(engine._lastRecallTimings, undefined);
  assert.equal(Object.keys(direct).includes("_timings"), false);
  assert.equal(direct._timings.scopeId, "alpha");

  const logs = [];
  const prevEnv = process.env.DEEPSEA_LOG_TIMINGS;
  process.env.DEEPSEA_LOG_TIMINGS = "1";
  const server = await startHttpServer(engine, {
    host: "127.0.0.1",
    port: 0,
    tokens: { "tok-bob": "bob" },
    log: (e) => logs.push(e),
  });
  try {
    const port = server.address().port;
    const call = (body) => fetch(`http://127.0.0.1:${port}/api/deepsea/recall`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok-bob" },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const [rAlpha, rBeta, rDenied] = await Promise.all([
      call({ scopeId: "alpha", query: "phạm vi alpha" }),
      call({ scopeId: "beta", query: "doanh thu beta" }),
      call({ scopeId: "forbidden_scope", query: "hack" }),
    ]);

    assert.equal(rAlpha.status, 200);
    assert.equal(rBeta.status, 200);
    assert.equal(rDenied.status, 403);
    assert.equal("_timings" in rAlpha.body, false, "_timings must never serialize into JSON body");
    assert.equal("_timings" in rBeta.body, false);

    const okLogs = logs.filter((l) => l.status === 200);
    const errLogs = logs.filter((l) => l.status === 403);
    assert.equal(okLogs.length, 2);
    assert.equal(errLogs.length, 1);
    assert.deepEqual(okLogs.map((l) => l.timings?.scopeId).sort(), ["alpha", "beta"]);
    assert.equal(errLogs[0].timings, undefined, "error requests must never inherit timings from concurrent recalls");
  } finally {
    if (prevEnv === undefined) delete process.env.DEEPSEA_LOG_TIMINGS;
    else process.env.DEEPSEA_LOG_TIMINGS = prevEnv;
    await new Promise((r) => server.close(r));
    engine.close();
  }
});

test("5. Partial 1-row posting deletion within an item is detected via island_dirty_items and fully restored", () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Chính sách đối soát." });
  const l = engine.recordLesson({
    scopeId: "alpha",
    principalId: "bob",
    branch: "directive",
    text: "Quy tắc kiểm toán mã ALPHA9988 bắt buộc ký duyệt hai lớp trước khi xuất kho.",
    sourceIds: ["s1"],
  });
  engine.syncIslandIndex("alpha");
  const totalBefore = engine.db.prepare("SELECT COUNT(*) AS n FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' AND item_id = ?").get("alpha", l.lessonId).n;
  assert.ok(totalBefore >= 6, `expected >= 6 postings, got ${totalBefore}`);

  // Delete ONLY the posting row for folded token "alpha9988" (leaving all other postings intact!)
  const targetKey = engine.ik("f:alpha9988");
  const del = engine.db.prepare("DELETE FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' AND item_id = ? AND key = ?").run("alpha", l.lessonId, targetKey).changes;
  assert.equal(del, 1);
  const partialLeft = engine.db.prepare("SELECT COUNT(*) AS n FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' AND item_id = ?").get("alpha", l.lessonId).n;
  assert.equal(partialLeft, totalBefore - 1);

  // syncIslandIndex must recover the single deleted posting and searchActiveLessons must find ALPHA9988 again
  const res = engine.syncIslandIndex("alpha");
  assert.notEqual(res.cached, true);
  assert.equal(res.indexed.lessons, 1);
  const totalAfter = engine.db.prepare("SELECT COUNT(*) AS n FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' AND item_id = ?").get("alpha", l.lessonId).n;
  assert.equal(totalAfter, totalBefore);
  const found = engine.searchActiveLessons({ scopeId: "alpha", principalId: "bob", query: "ALPHA9988" });
  assert.equal(found.items.length, 1);
  engine.close();
});

test("6. Mid-rebuild invalidation discards stale vector index and retries to return strictly fresh state", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Tài liệu số 1 chuẩn bị bị thu hồi giữa chừng." });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s2", content: "Tài liệu số 2 hợp lệ vẫn giữ nguyên." });
  await engine.drainQueue({ scopeId: "alpha" });
  const initial = await engine.vectorIndexAsync("alpha");
  const recToRetract = initial.ids[0];
  engine.clearVectorCache("alpha");

  // Intercept AdaptiveVectorIndex.prototype.buildFromVectorsAsync once to retract recToRetract mid-build
  const origBuild = AdaptiveVectorIndex.prototype.buildFromVectorsAsync;
  let injected = false;
  let buildCalls = 0;
  AdaptiveVectorIndex.prototype.buildFromVectorsAsync = async function (...args) {
    buildCalls += 1;
    const out = await origBuild.apply(this, args);
    if (!injected) {
      injected = true;
      engine.db.prepare("UPDATE memory_records SET retracted_at = ? WHERE id = ?").run(clock(), recToRetract);
    }
    return out;
  };
  try {
    const fresh = await engine.vectorIndexAsync("alpha");
    assert.equal(buildCalls, 2, "stale build must be discarded and retried once");
    assert.equal(fresh.ids.length, 1);
    assert.equal(fresh.pos.has(recToRetract), false, "retracted record must NEVER appear in returned index");
  } finally {
    AdaptiveVectorIndex.prototype.buildFromVectorsAsync = origBuild;
    engine.close();
  }
});

test("7. Strict cacheKey single-flight prevents overlapping rebuilds even when scopeVersion bumps mid-build", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Văn bản nền tảng thứ nhất." });
  await engine.drainQueue({ scopeId: "alpha" });
  engine.clearVectorCache("alpha");

  const origBuild = AdaptiveVectorIndex.prototype.buildFromVectorsAsync;
  let activeBuilds = 0;
  let maxConcurrentBuilds = 0;
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  let enteredFirst;
  const firstStarted = new Promise((r) => { enteredFirst = r; });

  AdaptiveVectorIndex.prototype.buildFromVectorsAsync = async function (...args) {
    activeBuilds += 1;
    if (activeBuilds > maxConcurrentBuilds) maxConcurrentBuilds = activeBuilds;
    enteredFirst();
    await gate;
    try {
      return await origBuild.apply(this, args);
    } finally {
      activeBuilds -= 1;
    }
  };
  try {
    const p1 = engine.vectorIndexAsync("alpha");
    await firstStarted;
    // Bump scopeVersion via new ingest WHILE p1 is still rebuilding, then launch p2
    engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s2", content: "Văn bản bổ sung khi đang rebuild." });
    await engine.drainQueue({ scopeId: "alpha" });
    const p2 = engine.vectorIndexAsync("alpha");
    releaseGate();
    const [idx1, idx2] = await Promise.all([p1, p2]);
    assert.equal(maxConcurrentBuilds, 1, "must NEVER run >1 concurrent rebuild for same (scopeId, model)");
    assert.equal(idx1.ids.length, 2, "caller 1 must see incremental delta appended cleanly");
    assert.equal(idx2.ids.length, 2, "caller 2 must see incremental delta appended cleanly");
  } finally {
    AdaptiveVectorIndex.prototype.buildFromVectorsAsync = origBuild;
    engine.close();
  }
});

test("8. Continuous invalidation exceeding max async attempts NEVER falls back to sync vectorIndex() and throws retryable CONFLICT", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Tài liệu kiểm thử invalidation liên tục." });
  await engine.drainQueue({ scopeId: "alpha" });
  const initial = await engine.vectorIndexAsync("alpha");
  const recId = initial.ids[0];
  engine.clearVectorCache("alpha");
  engine._maxVectorAsyncAttempts = 5;

  let syncCalls = 0;
  const origSync = engine.vectorIndex.bind(engine);
  engine.vectorIndex = (...args) => { syncCalls += 1; return origSync(...args); };

  const origBuild = AdaptiveVectorIndex.prototype.buildFromVectorsAsync;
  let asyncBuilds = 0;
  AdaptiveVectorIndex.prototype.buildFromVectorsAsync = async function (...args) {
    asyncBuilds += 1;
    const out = await origBuild.apply(this, args);
    // Continuously bump vec_invalidate epoch during every rebuild attempt
    engine.db.prepare("UPDATE vectors SET updated_at = updated_at + 1 WHERE record_id = ?").run(recId);
    return out;
  };
  try {
    await assert.rejects(
      () => engine.vectorIndexAsync("alpha"),
      (err) => err && err.code === "CONFLICT" && /retry/.test(err.message),
    );
    assert.equal(asyncBuilds, 5, "must attempt bounded 5 async builds");
    assert.equal(syncCalls, 0, "must NEVER fall back to blocking synchronous vectorIndex()");
  } finally {
    AdaptiveVectorIndex.prototype.buildFromVectorsAsync = origBuild;
    engine.close();
  }
});

test("9. Event-loop responsiveness during async rebuild and HTTP /health readiness before background prewarm finishes", async () => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock, grants: { alpha: { bob: "rw" } } });
  const dim = 32;
  const n = 5000;
  const ids = [];
  const vecs = [];
  for (let i = 0; i < n; i += 1) {
    ids.push(`r_${i}`);
    const v = new Float32Array(dim);
    v[i % dim] = 1;
    v[(i * 7) % dim] += 0.5;
    vecs.push(v);
  }
  // 9a: Event-loop responsiveness during AdaptiveVectorIndex.buildFromVectorsAsync
  let ticks = 0;
  let maxGapMs = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxGapMs) maxGapMs = gap;
    lastTick = now;
    ticks += 1;
  }, 5);
  const ann = new AdaptiveVectorIndex({ dim, annThreshold: 1000 });
  try {
    await ann.buildFromVectorsAsync(ids, vecs);
  } finally {
    clearInterval(timer);
  }
  assert.equal(ann.ids.length, n);
  assert.equal(ann.mode, "ivf-int8");
  assert.ok(ticks >= 2, `event loop must yield so interval ticks fire during async rebuild (got ${ticks})`);
  assert.ok(maxGapMs < 500, `max event-loop tick gap must stay bounded (got ${maxGapMs.toFixed(1)}ms)`);

  // 9b: HTTP /health responds 200 OK while background prewarmVectorIndexes is still in-flight
  engine.ingestSource({ scopeId: "alpha", principalId: "bob", sourceId: "s1", content: "Kiểm thử HTTP readiness trước khi prewarm xong." });
  await engine.drainQueue({ scopeId: "alpha" });
  engine.clearVectorCache("alpha");

  const origBuild = AdaptiveVectorIndex.prototype.buildFromVectorsAsync;
  let releasePrewarm;
  const prewarmGate = new Promise((r) => { releasePrewarm = r; });
  let enteredPrewarm;
  const prewarmStarted = new Promise((r) => { enteredPrewarm = r; });
  AdaptiveVectorIndex.prototype.buildFromVectorsAsync = async function (...args) {
    enteredPrewarm();
    await prewarmGate;
    return origBuild.apply(this, args);
  };

  const server = await startHttpServer(engine, {
    host: "127.0.0.1",
    port: 0,
    tokens: { "test-tok": { principalId: "bob", kind: "internal" } },
  });
  let prewarmDone = false;
  try {
    const prewarmPromise = engine.prewarmVectorIndexes({ scopes: ["alpha"] }).then((r) => { prewarmDone = true; return r; });
    await prewarmStarted;
    assert.equal(prewarmDone, false, "prewarm must still be in-flight");
    const port = server.address().port;
    const t0 = performance.now();
    const resp = await fetch(`http://127.0.0.1:${port}/api/deepsea/health`, {
      headers: { Authorization: "Bearer test-tok" },
    });
    const healthMs = performance.now() - t0;
    assert.equal(resp.status, 200, "HTTP /health must return 200 while prewarm is still running");
    assert.equal(prewarmDone, false, "HTTP /health must complete BEFORE background prewarm finishes");
    assert.ok(healthMs < 250, `HTTP /health latency during prewarm must stay low (got ${healthMs.toFixed(1)}ms)`);
    releasePrewarm();
    const summary = await prewarmPromise;
    assert.equal(prewarmDone, true);
    assert.equal(summary[0].scopeId, "alpha");
    assert.equal(summary[0].vectors, 1);
  } finally {
    AdaptiveVectorIndex.prototype.buildFromVectorsAsync = origBuild;
    await new Promise((r) => server.close(r));
    engine.close();
  }
});

test("10. Empty-snapshot mid-build ingest NEVER calls sync vectorIndex() and recallMultiScope embeds & reranks ONCE", async () => {
  const clock = fakeClock();
  const engine = makeEngine({
    now: clock,
    grants: { empty_s: { bob: "rw" }, s1: { bob: "rw" }, s2: { bob: "rw" }, s3: { bob: "rw" } },
  });

  // 10a: Start vectorIndexAsync on an EMPTY scope (0 vectors at snapVersion), ingest mid-build so version bumps
  let syncCalls = 0;
  const origSync = engine.vectorIndex.bind(engine);
  engine.vectorIndex = (...args) => { syncCalls += 1; return origSync(...args); };

  const origBuild = AdaptiveVectorIndex.prototype.buildFromVectorsAsync;
  let injected = false;
  let asyncBuilds = 0;
  AdaptiveVectorIndex.prototype.buildFromVectorsAsync = async function (...args) {
    asyncBuilds += 1;
    const out = await origBuild.apply(this, args);
    if (!injected) {
      injected = true;
      engine.ingestSource({ scopeId: "empty_s", principalId: "bob", sourceId: "late1", content: "Dữ liệu mới chèn khi snapshot rỗng đang build." });
      await engine.drainQueue({ scopeId: "empty_s" });
    }
    return out;
  };
  try {
    const emptyNoModel = await engine.vectorIndexAsync("empty_s", null);
    assert.equal(emptyNoModel.ids.length, 0);
    assert.equal(emptyNoModel.model, null);
    assert.equal(syncCalls, 0, "!model path in vectorIndexAsync must NEVER call sync vectorIndex()");
    const idx = await engine.vectorIndexAsync("empty_s");
    assert.equal(syncCalls, 0, "empty-snapshot mid-build ingest must NEVER fall back to sync vectorIndex()");
    assert.equal(asyncBuilds, 2, "must discard empty stale snapshot and retry asynchronously once");
    assert.equal(idx.ids.length, 1, "retried async index must include newly ingested record");
  } finally {
    AdaptiveVectorIndex.prototype.buildFromVectorsAsync = origBuild;
    engine.vectorIndex = origSync;
  }

  // 10b: recallMultiScope across 3 scopes embeds query ONCE and runs cross-encoder rerank ONCE on merged pool
  for (const sc of ["s1", "s2", "s3"]) {
    engine.ingestSource({ scopeId: sc, principalId: "bob", sourceId: `${sc}-doc`, content: `Tài liệu nghiệp vụ thuế GTGT và kế toán doanh nghiệp thuộc phạm vi ${sc}.` });
    await engine.drainQueue({ scopeId: sc });
  }
  let embedCalls = 0;
  const origEmbed = engine.encoder.embed.bind(engine.encoder);
  engine.encoder.embed = async (...args) => { embedCalls += 1; return origEmbed(...args); };
  let rerankCalls = 0;
  engine.rerankFn = async (_q, docs) => {
    rerankCalls += 1;
    // Explicitly promote s3's document to the top so we verify cross-scope merged ranking quality
    return docs.map((d, i) => ({ index: i, score: d.includes("phạm vi s3") ? 0.99 : 0.15 }));
  };
  const multi = await engine.recallMultiScope({
    scopeIds: ["s1", "s2", "s3"],
    principalId: "bob",
    query: "nghiệp vụ thuế GTGT kế toán",
    limit: 6,
  });
  assert.equal(embedCalls, 1, `recallMultiScope must share 1 embed call across 3 scopes (got ${embedCalls})`);
  assert.equal(rerankCalls, 1, `recallMultiScope must run 1 merged rerank across 3 scopes (got ${rerankCalls})`);
  assert.ok(multi.items.length >= 3, `expected merged items from all 3 scopes (got ${multi.items.length})`);
  assert.equal(multi.items[0].scopeId, "s3", "merged cross-encoder rerank must promote highest-scoring cross-scope doc to rank 0");
  engine.close();
});
