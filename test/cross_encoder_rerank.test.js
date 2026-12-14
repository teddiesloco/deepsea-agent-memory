// TDD for the Cross-Encoder rerank path + protection of Vietnamese diacritics/identifiers + fail-open circuit breaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { HttpEncoderClient, HashingEncoder } from '../src/encoder.js';
import { accentExactRatio, extractIdentifiers } from '../src/features/recall.js';
import {
  RERANK_MODES,
  DEFAULT_RERANK_CONFIG,
  calibrateRerankScore,
  blendRerankScores,
  rerankerMethods,
} from '../src/features/reranker.js';
import { code, fakeClock, makeEngine } from './helpers.js';

function makeRerankEngine(opts = {}) {
  const engine = makeEngine(opts);
  Object.assign(engine, rerankerMethods);
  if (opts.skipInit !== true) {
    engine.initRerankState(opts);
  }
  return engine;
}

function makeCandidate({
  id,
  text,
  score,
  trustLevel = 2,
  createdAt = 1_760_000_000_000,
  accExact = undefined,
}) {
  return {
    r: {
      id,
      text,
      trust_level: trustLevel,
      created_at: createdAt,
      source_id: `src-${id}`,
      revision: 1,
    },
    score,
    arms: { lexical: score, semantic: score, entity: 0, temporal: 0 },
    cov: 0.8,
    accExact,
    bigram: 0.5,
  };
}

function startStubRerankServer(handler) {
  return new Promise((resolve) => {
    const activeSockets = new Set();
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
        }
        handler(req, res, body);
      });
    });
    srv.on('connection', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => {
          for (const sock of activeSockets) sock.destroy();
          srv.close(() => done());
        }),
      });
    });
  });
}

test('exports RERANK_MODES, DEFAULT_RERANK_CONFIG, and calibrateRerankScore handles probabilities, logits, and invalid inputs', () => {
  assert.deepEqual(RERANK_MODES, ['off', 'auto', 'on']);
  assert.equal(Object.isFrozen(RERANK_MODES), true);
  assert.equal(Object.isFrozen(DEFAULT_RERANK_CONFIG), true);
  assert.deepEqual(DEFAULT_RERANK_CONFIG, {
    mode: 'auto',
    topK: 24,
    timeoutMs: 1200,
    alphaRerank: 0.55,
    alphaBase: 0.45,
    accentGuardWeight: 0.12,
    identifierGuardWeight: 0.10,
    breakerThreshold: 4,
    breakerCooldownMs: 30_000,
    maxDocChars: 1600,
  });

  // Probabilities already in [0, 1] are preserved verbatim
  assert.equal(calibrateRerankScore(0), 0);
  assert.equal(calibrateRerankScore(1), 1);
  assert.equal(calibrateRerankScore(0.7325), 0.7325);
  assert.equal(Object.is(calibrateRerankScore(-0), 0), true);

  // Raw logits outside [0, 1] pass through logistic sigmoid
  for (const logit of [-5, -2.5, -0.5, 1.5, 3, 5]) {
    const expected = 1 / (1 + Math.exp(-logit));
    const actual = calibrateRerankScore(logit);
    assert.ok(actual !== null && actual >= 0 && actual <= 1);
    assert.ok(Math.abs(actual - expected) < 1e-12, `logit ${logit}: expected ${expected}, got ${actual}`);
  }
  assert.equal(calibrateRerankScore(1000), 1);
  assert.equal(calibrateRerankScore(-1000), 0);

  // Non-finite or invalid inputs return null
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, '', '   ', 'abc', true, false, {}, []]) {
    assert.equal(calibrateRerankScore(bad), null, `expected null for ${String(bad)}`);
  }
});

test('blendRerankScores promotes semantic match over lexical decoy and protects Vietnamese exact diacritics & identifiers without mutating inputs', () => {
  const query = 'Hợp đồng HD-2026-MP01 của Khách Ánh quy định mức phạt chậm bàn giao thế nào?';
  const queryIdentifiers = extractIdentifiers(query);
  assert.ok(queryIdentifiers.includes('hd-2026-mp01'));

  const decoyText = 'Bản nháp tham khảo về mức phạt chậm bàn giao của Khách Anh theo mẫu chung.';
  const exactText = 'Điều khoản hợp đồng HD-2026-MP01 ký với Khách Ánh quy định phạt chậm bàn giao 0.5% mỗi ngày.';

  const cDecoy = makeCandidate({
    id: 'rec-decoy',
    text: decoyText,
    score: 0.90,
    accExact: accentExactRatio(decoyText, query),
  });
  const cExact = makeCandidate({
    id: 'rec-exact',
    text: exactText,
    score: 0.72,
    accExact: accentExactRatio(exactText, query),
  });

  const snapshotDecoy = structuredClone(cDecoy);
  const snapshotExact = structuredClone(cExact);

  // Case A: Cross-encoder strongly prefers exact semantic match over lexical decoy
  const blended = blendRerankScores(
    [cDecoy, cExact],
    [
      { index: 0, relevance_score: 0.18 },
      { index: 1, relevance_score: 0.94 },
    ],
    DEFAULT_RERANK_CONFIG,
    { queryIdentifiers },
  );

  assert.equal(blended[0].r.id, 'rec-exact');
  assert.equal(blended[1].r.id, 'rec-decoy');
  assert.equal(blended[0].rerankScore, 0.94);
  assert.equal(blended[1].rerankScore, 0.18);
  assert.ok(blended[0].score > blended[1].score + 0.35);

  // Input objects must remain completely unmutated
  assert.deepEqual(cDecoy, snapshotDecoy);
  assert.deepEqual(cExact, snapshotExact);
  assert.equal('rerankScore' in cDecoy, false);

  // Case B: Vietnamese accent + identifier guards protect exact code/accent against cross-encoder demotion
  const cDecoyEqualBase = makeCandidate({
    id: 'rec-decoy-eq',
    text: decoyText,
    score: 0.85,
    accExact: accentExactRatio(decoyText, query),
  });
  const cExactEqualBase = makeCandidate({
    id: 'rec-exact-eq',
    text: exactText,
    score: 0.85,
    accExact: accentExactRatio(exactText, query),
  });
  const biasedRerank = [
    { index: 0, score: 0.85 },
    { index: 1, score: 0.70 },
  ];
  const guarded = blendRerankScores(
    [cDecoyEqualBase, cExactEqualBase],
    biasedRerank,
    DEFAULT_RERANK_CONFIG,
    { queryIdentifiers: ['HD-2026-MP01'] },
  );
  const unguarded = blendRerankScores(
    [cDecoyEqualBase, cExactEqualBase],
    biasedRerank,
    { ...DEFAULT_RERANK_CONFIG, accentGuardWeight: 0, identifierGuardWeight: 0 },
    { queryIdentifiers: ['HD-2026-MP01'] },
  );
  assert.equal(unguarded[0].r.id, 'rec-decoy-eq', 'without guards, biased cross-encoder would demote exact match');
  assert.equal(guarded[0].r.id, 'rec-exact-eq', 'accent + identifier guards must protect HD-2026-MP01 and Khách Ánh');
  assert.equal(guarded[0].rerankScore, 0.70);

  // Isolated Vietnamese accent guard test: Khách Ánh vs Khách Anh
  const viQuery = 'Khách Ánh';
  const viWrong = makeCandidate({
    id: 'vi-anh',
    text: 'Hồ sơ của Khách Anh.',
    score: 0.80,
    accExact: accentExactRatio('Hồ sơ của Khách Anh.', viQuery),
  });
  const viRight = makeCandidate({
    id: 'vi-anh-sac',
    text: 'Hồ sơ của Khách Ánh.',
    score: 0.80,
    accExact: accentExactRatio('Hồ sơ của Khách Ánh.', viQuery),
  });
  const viOut = blendRerankScores(
    [viWrong, viRight],
    [{ index: 0, relevance_score: 0.82 }, { index: 1, relevance_score: 0.70 }],
    DEFAULT_RERANK_CONFIG,
  );
  assert.equal(viOut[0].r.id, 'vi-anh-sac', 'accent guard must protect exact Vietnamese diacritic match');

  // Case C: Deterministic tie-breaking (score DESC, trust_level DESC, created_at DESC, id ASC) + generic { text, score } support
  const tied = [
    makeCandidate({ id: 'rec-b', text: 'Nội dung giống nhau', score: 0.8, trustLevel: 2, createdAt: 100 }),
    makeCandidate({ id: 'rec-a', text: 'Nội dung giống nhau', score: 0.8, trustLevel: 2, createdAt: 100 }),
    makeCandidate({ id: 'rec-newer', text: 'Nội dung giống nhau', score: 0.8, trustLevel: 2, createdAt: 200 }),
    makeCandidate({ id: 'rec-trusted', text: 'Nội dung giống nhau', score: 0.8, trustLevel: 4, createdAt: 50 }),
  ];
  const tiedOut = blendRerankScores(
    tied,
    tied.map((_, index) => ({ index, relevance_score: 0.5 })),
    DEFAULT_RERANK_CONFIG,
  );
  assert.deepEqual(tiedOut.map((x) => x.r.id), ['rec-trusted', 'rec-newer', 'rec-a', 'rec-b']);

  // Generic { text, score } candidates work cleanly too
  const generic = [
    { id: 'g1', text: 'Hồ sơ nghị định cũ không liên quan', score: 0.9 },
    { id: 'g2', text: 'Nghị định ND-70 quy định hóa đơn điện tử', score: 0.6 },
  ];
  const genericOut = blendRerankScores(
    generic,
    [
      { index: 0, relevance_score: -1.5 },
      { index: 1, relevance_score: 3.0 },
    ],
    DEFAULT_RERANK_CONFIG,
    { queryIdentifiers: ['nd-70'] },
  );
  assert.equal(genericOut[0].id, 'g2');
  assert.ok(genericOut[0].rerankScore > 0.95);
  assert.ok(genericOut[1].rerankScore < 0.2);
});

test('a: live loopback /v1/rerank 200 OK reorders head, truncates maxDocChars, preserves tail, and reports applied telemetry', async () => {
  const received = [];
  const stub = await startStubRerankServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/rerank') {
      received.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      // Reverse scores so index 1 wins over index 0
      const results = body.documents.map((_, index) => ({
        index,
        relevance_score: index === 1 ? 0.96 : 0.12,
      }));
      res.end(JSON.stringify({ results }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 2000 });
    const engine = makeRerankEngine({ encoder: client });
    engine.setRerankConfig({ principalId: 'owner', mode: 'auto', topK: 2, maxDocChars: 120 });

    const longDecoy = `Nhiễu lặp lại ${'x'.repeat(300)}`;
    const candidates = [
      makeCandidate({ id: 'c0', text: longDecoy, score: 0.95 }),
      makeCandidate({ id: 'c1', text: 'Chính sách chiết khấu đại lý miền Trung là 15%.', score: 0.70 }),
      makeCandidate({ id: 'c2-tail', text: 'Ứng viên phần đuôi giữ nguyên ngoài topK.', score: 0.30 }),
    ];

    const res = await engine.evaluateCrossEncoderRerank({
      scopeId: 'acme',
      query: 'chiết khấu đại lý miền Trung',
      candidates,
    });

    assert.equal(res.telemetry.outcome, 'applied');
    assert.equal(res.telemetry.evaluated, 2);
    assert.equal(res.telemetry.breaker, 'closed');
    assert.equal(typeof res.telemetry.ms, 'number');
    assert.equal(received.length, 1);
    assert.equal(received[0].documents.length, 2);
    assert.equal(received[0].documents[0].length, 120, 'head docs truncated to maxDocChars');

    assert.deepEqual(res.candidates.map((c) => c.r.id), ['c1', 'c0', 'c2-tail']);
    assert.equal(res.candidates[0].rerankScore, 0.96);
    assert.equal(res.candidates[2].r.id, 'c2-tail');
    assert.equal('rerankScore' in res.candidates[2], false, 'tail candidate untouched');

    const st = engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' });
    assert.equal(st.state, 'ready');
    assert.equal(st.encoderCapable, true);
    assert.equal(st.breaker.state, 'closed');
    assert.equal(st.breaker.totalApplied, 1);
    assert.equal(st.breaker.totalFailOpen, 0);
  } finally {
    await stub.close();
  }
});

test('b: live loopback /v1/rerank 404 opens breaker immediately and subsequent call bypasses in <2ms', async () => {
  let hits = 0;
  const stub = await startStubRerankServer((_req, res) => {
    hits += 1;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  try {
    const clock = fakeClock();
    const client = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 2000 });
    const engine = makeRerankEngine({ encoder: client, now: clock });

    const candidates = [
      makeCandidate({ id: 'c0', text: 'Tài liệu A về quy trình giao hàng.', score: 0.9 }),
      makeCandidate({ id: 'c1', text: 'Tài liệu B về quy trình đối soát.', score: 0.7 }),
    ];

    const first = await engine.evaluateCrossEncoderRerank({
      scopeId: 'acme',
      query: 'quy trình giao hàng',
      candidates,
    });
    assert.equal(hits, 1);
    assert.equal(first.telemetry.outcome, 'fail_open_404');
    assert.equal(first.telemetry.breaker, 'open');
    assert.deepEqual(first.candidates.map((c) => c.r.id), ['c0', 'c1']);

    const statusDegraded = engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' });
    assert.equal(statusDegraded.state, 'degraded');
    assert.equal(statusDegraded.breaker.state, 'open');
    assert.equal(statusDegraded.breaker.lastOutcome, 'fail_open_404');

    // Subsequent call within cooldown must NOT hit HTTP server and must bypass in < 2ms/call
    const second = await engine.evaluateCrossEncoderRerank({
      scopeId: 'acme',
      query: 'quy trình giao hàng',
      candidates,
    });
    const burstCount = 10;
    const t0 = performance.now();
    for (let i = 0; i < burstCount; i += 1) {
      const r = await engine.evaluateCrossEncoderRerank({
        scopeId: 'acme',
        query: 'quy trình giao hàng',
        candidates,
      });
      assert.equal(r.telemetry.outcome, 'fail_open_breaker');
      assert.equal(r.telemetry.ms, 0);
    }
    const avgMs = (performance.now() - t0) / burstCount;

    assert.equal(hits, 1, 'breaker open must prevent spamming 404 sidecar');
    assert.equal(second.telemetry.outcome, 'fail_open_breaker');
    assert.equal(second.telemetry.breaker, 'open');
    assert.equal(second.telemetry.evaluated, 0);
    assert.equal(second.telemetry.ms, 0);
    assert.ok(avgMs < 2, `expected <2ms/call bypass, got ${avgMs.toFixed(3)}ms`);
    assert.deepEqual(second.candidates.map((c) => c.r.id), ['c0', 'c1']);
  } finally {
    await stub.close();
  }
});

test('c: slow /v1/rerank server exceeding timeoutMs fails open cleanly without leaking open timer handles', async () => {
  const pendingTimers = [];
  const stub = await startStubRerankServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/rerank') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] }));
        }
      }, 500);
      t.unref?.();
      pendingTimers.push(t);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 250 });
    const engine = makeRerankEngine({ encoder: client });
    engine.setRerankConfig({ principalId: 'owner', timeoutMs: 60 });

    const candidates = [
      makeCandidate({ id: 'c0', text: 'Báo cáo tài chính quý 3 năm 2026.', score: 0.85 }),
      makeCandidate({ id: 'c1', text: 'Báo cáo nhân sự quý 3 năm 2026.', score: 0.65 }),
    ];

    const t0 = performance.now();
    const res = await engine.evaluateCrossEncoderRerank({
      scopeId: 'acme',
      query: 'báo cáo tài chính quý 3',
      candidates,
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.telemetry.outcome, 'fail_open_timeout');
    assert.equal(res.telemetry.evaluated, 2);
    assert.equal(res.telemetry.breaker, 'closed');
    assert.ok(elapsedMs < 350, `expected timeout well before 500ms server delay, got ${elapsedMs.toFixed(1)}ms`);
    assert.deepEqual(res.candidates.map((c) => c.r.id), ['c0', 'c1']);

    const b = engine.rerankBreakerFor('acme');
    assert.equal(b.consecutiveFailures, 1);
    assert.equal(b.totalFailOpen, 1);
    assert.equal(b.lastOutcome, 'fail_open_timeout');

    // Verify timer handle is cleaned up even when a custom rerank function never resolves
    const beforeTimeouts = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    const hangEngine = makeRerankEngine({
      rerank: () => new Promise((resolve) => {
        if (false) resolve([]);
      }),
    });
    hangEngine.setRerankConfig({ principalId: 'owner', timeoutMs: 50 });
    const hangRes = await hangEngine.evaluateCrossEncoderRerank({
      scopeId: 'acme',
      query: 'báo cáo tài chính quý 3',
      candidates,
    });
    assert.equal(hangRes.telemetry.outcome, 'fail_open_timeout');
    const afterTimeouts = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    assert.ok(afterTimeouts <= beforeTimeouts, `timeout handle leaked: before=${beforeTimeouts}, after=${afterTimeouts}`);
  } finally {
    for (const t of pendingTimers) clearTimeout(t);
    await stub.close();
  }
});

test('d: repeated 500 errors trip per-scope breaker at breakerThreshold and auto-recover after breakerCooldownMs via injectable clock', async () => {
  let failMode = true;
  let calls = 0;
  const stub = await startStubRerankServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/rerank') {
      calls += 1;
      if (failMode) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        results: body.documents.map((_, index) => ({
          index,
          relevance_score: index === 1 ? 0.92 : 0.20,
        })),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const clock = fakeClock();
    const client = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 2000 });
    const engine = makeRerankEngine({ encoder: client, now: clock });
    engine.grantScope({ scopeId: 'other', target: 'alice', mode: 'rw', principalId: 'owner' });
    engine.setRerankConfig({ principalId: 'owner', breakerThreshold: 3, breakerCooldownMs: 30_000 });

    const candidates = [
      makeCandidate({ id: 'c0', text: 'Ghi chú chung về hạ tầng.', score: 0.88 }),
      makeCandidate({ id: 'c1', text: 'Quy trình xử lý sự cố máy chủ biên khẩn cấp.', score: 0.72 }),
    ];

    // Failure 1 & 2 keep breaker closed
    const f1 = await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'sự cố máy chủ', candidates });
    assert.equal(f1.telemetry.outcome, 'fail_open_error');
    assert.equal(f1.telemetry.breaker, 'closed');

    const f2 = await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'sự cố máy chủ', candidates });
    assert.equal(f2.telemetry.outcome, 'fail_open_error');
    assert.equal(f2.telemetry.breaker, 'closed');

    // Failure 3 hits breakerThreshold -> opens breaker for scope 'acme' ONLY
    const f3 = await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'sự cố máy chủ', candidates });
    assert.equal(f3.telemetry.outcome, 'fail_open_error');
    assert.equal(f3.telemetry.breaker, 'open');
    assert.equal(calls, 3);

    // Scope isolation: 'other' scope still has closed breaker
    assert.equal(engine.rerankStatus({ scopeId: 'other', principalId: 'alice' }).state, 'ready');
    assert.equal(engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' }).state, 'degraded');

    // During cooldown: skipped without hitting server
    clock.advance(29_000);
    const blocked = await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'sự cố máy chủ', candidates });
    assert.equal(blocked.telemetry.outcome, 'fail_open_breaker');
    assert.equal(blocked.telemetry.breaker, 'open');
    assert.equal(calls, 3);

    // After cooldown expires and server recovers: breaker auto-recovers and resets consecutiveFailures
    failMode = false;
    clock.advance(1_500);
    const recovered = await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'sự cố máy chủ', candidates });
    assert.equal(calls, 4);
    assert.equal(recovered.telemetry.outcome, 'applied');
    assert.equal(recovered.telemetry.breaker, 'closed');
    assert.equal(recovered.candidates[0].r.id, 'c1');

    const b = engine.rerankBreakerFor('acme');
    assert.equal(b.consecutiveFailures, 0);
    assert.equal(b.openedUntil, 0);
    assert.equal(b.totalApplied, 1);
    assert.equal(b.totalFailOpen, 4);
  } finally {
    await stub.close();
  }
});

test('HashingEncoder, mode=off, single candidate, supportsRerank=false, and lazy init bypass cleanly at 0ms', async () => {
  // HashingEncoder (no .rerank method) + lazy init (skipInit: true)
  const engine = makeRerankEngine({ encoder: new HashingEncoder(), skipInit: true });
  const candidates = [
    makeCandidate({ id: 'h1', text: 'Nội dung mẫu số một.', score: 0.9 }),
    makeCandidate({ id: 'h2', text: 'Nội dung mẫu số hai.', score: 0.6 }),
  ];

  const res = await engine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates,
  });
  const burst = 10;
  const t0 = performance.now();
  for (let i = 0; i < burst; i += 1) {
    await engine.evaluateCrossEncoderRerank({ scopeId: 'acme', query: 'nội dung mẫu', candidates });
  }
  const avgMs = (performance.now() - t0) / burst;

  assert.equal(res.candidates, candidates, 'returns original candidate array reference on bypass');
  assert.equal(res.telemetry.outcome, 'bypassed_no_reranker');
  assert.equal(res.telemetry.ms, 0);
  assert.equal(res.telemetry.evaluated, 0);
  assert.ok(avgMs < 2, `expected <2ms/call bypass, got ${avgMs.toFixed(3)}ms`);

  const st = engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(st.state, 'unavailable');
  assert.equal(st.encoderCapable, false);

  // supportsRerank === false in mode 'auto' bypasses as bypassed_unsupported
  let called = 0;
  engine.encoder = {
    model: 'embed-only',
    supportsRerank: false,
    async rerank() {
      called += 1;
      return [{ index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.9 }];
    },
  };
  const unsup = await engine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates,
  });
  assert.equal(called, 0);
  assert.equal(unsup.telemetry.outcome, 'bypassed_unsupported');
  assert.equal(unsup.telemetry.ms, 0);
  assert.equal(engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' }).state, 'unavailable');

  // Switching to mode 'on' overrides supportsRerank === false and invokes reranker
  engine.setRerankConfig({ principalId: 'owner', mode: 'on' });
  const forced = await engine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates,
  });
  assert.equal(called, 1);
  assert.equal(forced.telemetry.outcome, 'applied');
  assert.equal(forced.candidates[0].r.id, 'h2');

  // Single candidate bypasses without calling reranker
  const single = await engine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates: [candidates[0]],
  });
  assert.equal(called, 1);
  assert.equal(single.telemetry.evaluated, 0);
  assert.equal(single.telemetry.ms, 0);

  // mode 'off' bypasses and status reports 'off'
  engine.setRerankConfig({ principalId: 'owner', mode: 'off' });
  const offRes = await engine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates,
  });
  assert.equal(called, 1);
  assert.equal(offRes.telemetry.ms, 0);
  assert.equal(offRes.telemetry.evaluated, 0);
  assert.equal(engine.rerankStatus({ scopeId: 'acme', principalId: 'alice' }).state, 'off');

  // Invalid shape from custom rerankFn fails open cleanly instead of throwing
  const customEngine = makeRerankEngine({
    rerank: async () => [{ index: 99, relevance_score: 0.5 }],
  });
  const badShape = await customEngine.evaluateCrossEncoderRerank({
    scopeId: 'acme',
    query: 'nội dung mẫu',
    candidates,
  });
  assert.equal(badShape.telemetry.outcome, 'fail_open_error');
  assert.deepEqual(badShape.candidates.map((c) => c.r.id), ['h1', 'h2']);
});

test('setRerankConfig & rerankStatus enforce owner/ACL checks and strict numeric bounds validation', () => {
  const engine = makeRerankEngine();
  engine.grantScope({ scopeId: 'secret', target: 'owner', mode: 'admin', principalId: 'owner' });

  // Non-owner rejected with 403 / ADMIN_REQUIRED
  assert.throws(
    () => engine.setRerankConfig({ principalId: 'alice', mode: 'on' }),
    (err) => err.status === 403 && err.code === 'ADMIN_REQUIRED',
  );
  assert.throws(
    () => engine.setRerankConfig({ principalId: 'outsider', topK: 10 }),
    (err) => err.status === 403 && err.code === 'ADMIN_REQUIRED',
  );

  // rerankStatus checks ACL on scopeId and owner when scopeId omitted
  assert.throws(
    () => engine.rerankStatus({ scopeId: 'secret', principalId: 'alice' }),
    (err) => err.status === 403 && err.code === code(4),
  );
  assert.throws(
    () => engine.rerankStatus({ principalId: 'alice' }),
    (err) => err.status === 403 && err.code === 'ADMIN_REQUIRED',
  );
  const ownerGlobal = engine.rerankStatus({ principalId: 'owner' });
  assert.equal(ownerGlobal.state, 'unavailable');

  // Invalid config bounds rejected with 400 / INVALID_REQUEST
  const badConfigs = [
    { mode: 'turbo' },
    { topK: 0 },
    { topK: 1.5 },
    { topK: 500 },
    { timeoutMs: 10 },
    { timeoutMs: 999_999 },
    { alphaRerank: -0.1 },
    { alphaRerank: 1.5 },
    { alphaBase: NaN },
    { alphaRerank: 0, alphaBase: 0 },
    { accentGuardWeight: -0.05 },
    { accentGuardWeight: 1.2 },
    { identifierGuardWeight: -1 },
    { identifierGuardWeight: 2 },
    { breakerThreshold: 0 },
    { breakerThreshold: 100 },
    { breakerCooldownMs: 100 },
    { breakerCooldownMs: 9_999_999 },
    { maxDocChars: 10 },
    { maxDocChars: 100_000 },
    { topK: null },
  ];

  for (const patch of badConfigs) {
    assert.throws(
      () => engine.setRerankConfig({ principalId: 'owner', ...patch }),
      (err) => err.status === 400 && err.code === 'INVALID_REQUEST',
      `expected 400 INVALID_REQUEST for ${JSON.stringify(patch)}`,
    );
  }

  // Valid update succeeds and records governance audit entry 'rerank.config'
  const updated = engine.setRerankConfig({
    principalId: 'owner',
    mode: 'on',
    topK: 16,
    timeoutMs: 900,
    alphaRerank: 0.6,
    alphaBase: 0.4,
    accentGuardWeight: 0.15,
    identifierGuardWeight: 0.12,
    breakerThreshold: 5,
    breakerCooldownMs: 45_000,
    maxDocChars: 2000,
  });
  assert.equal(updated.mode, 'on');
  assert.equal(updated.topK, 16);
  assert.equal(updated.timeoutMs, 900);
  assert.equal(updated.alphaRerank, 0.6);
  assert.equal(updated.alphaBase, 0.4);
  assert.equal(updated.accentGuardWeight, 0.15);
  assert.equal(updated.identifierGuardWeight, 0.12);
  assert.equal(updated.breakerThreshold, 5);
  assert.equal(updated.breakerCooldownMs, 45_000);
  assert.equal(updated.maxDocChars, 2000);

  const auditRow = engine.db.prepare("SELECT action, principal_id, details FROM governance_audit WHERE action = 'rerank.config' ORDER BY created_at DESC LIMIT 1").get();
  assert.ok(auditRow, 'setRerankConfig must record rerank.config audit entry');
  assert.equal(auditRow.principal_id, 'owner');
  assert.equal(JSON.parse(auditRow.details).topK, 16);
});
