// Wave 2a: bounded caches, streaming vector loads, keyset consolidation and HTTP-bridge argument fidelity.
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { BoundedCache, positiveNumber } from '../src/bounded_cache.js';
import { AdaptiveVectorIndex, normalizeUnit } from '../src/vector_index.js';
import { SqliteVectorBackend } from '../src/vector_backends.js';
import { createHttpEngineAdapter, encodeQuery, stripInternal } from '../src/http_bridge.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { fakeClock, makeEngine } from './helpers.js';

function rng(seed = 7) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randVecs(n, dim, seed) {
  const r = rng(seed);
  return Array.from({ length: n }, () => {
    const v = new Float32Array(dim);
    for (let i = 0; i < dim; i += 1) v[i] = r() - 0.5;
    return v;
  });
}

// ---- BoundedCache ---------------------------------------------------------------------------

test('BoundedCache evicts the least recently used entry beyond maxEntries', () => {
  const c = new BoundedCache({ maxEntries: 2 });
  c.set('a', 1); c.set('b', 2);
  assert.equal(c.get('a'), 1); // a is now newest
  c.set('c', 3); // evicts b
  assert.deepEqual([...c.keys()], ['a', 'c']);
  assert.equal(c.has('b'), false);
  assert.equal(c.evictions, 1);
});

test('BoundedCache enforces the byte budget but always keeps the newest entry', () => {
  const c = new BoundedCache({ maxBytes: 100, sizeOf: (v) => v.n });
  c.set('a', { n: 60 }); c.set('b', { n: 30 });
  assert.equal(c.bytes, 90);
  c.set('c', { n: 30 }); // 120 > 100 -> evict a
  assert.deepEqual([...c.keys()], ['b', 'c']);
  assert.equal(c.bytes, 60);
  c.set('big', { n: 500 }); // oversized: everything older goes, the newest stays
  assert.deepEqual([...c.keys()], ['big']);
  c.set('big', { n: 10 }); // replacing re-accounts
  assert.equal(c.bytes, 10);
  assert.equal(c.delete('big'), true);
  assert.equal(c.bytes, 0);
  assert.equal(positiveNumber('x', 5), 5);
  assert.equal(positiveNumber('12', 5), 12);
});

test('engine vectorCache is LRU-bounded by vectorCacheMaxEntries and rebuilds an evicted scope', async () => {
  const e = makeEngine({ vectorCacheMaxEntries: 2, grants: { s1: { alice: 'rw' }, s2: { alice: 'rw' }, s3: { alice: 'rw' } } });
  for (const scopeId of ['s1', 's2', 's3']) {
    for (let i = 0; i < 6; i += 1) {
      e.ingestSource({ scopeId, sourceId: `d${i}`, content: `Tài liệu ${scopeId} số ${i} về quy trình kiểm định.`, principalId: 'alice' });
    }
    await e.drainQueue({ scopeId, batch: 50 });
    assert.equal(e.vectorIndex(scopeId).ids.length, 6);
  }
  assert.equal(e.vectorCache.size, 2, 'only the two most recent scopes stay cached');
  const again = e.vectorIndex('s1'); // evicted -> clean rebuild
  assert.equal(again.ids.length, 6);
  assert.equal(again.rebuilds, 1);
  assert.equal(e.vectorCache.size, 2);
  e.close();
});

// ---- streaming vector index ----------------------------------------------------------------

test('buildFromStream matches buildFromVectors exactly below the ANN threshold, skipping duplicates and wrong dims', () => {
  const dim = 16;
  const vecs = randVecs(300, dim, 11);
  const ids = vecs.map((_, i) => `r${i}`);
  const rows = [...vecs.map((vec, i) => ({ id: ids[i], vec })), { id: 'r5', vec: vecs[5] }, { id: 'odd', vec: new Float32Array(dim + 1).fill(1) }];
  const a = new AdaptiveVectorIndex({ dim: 0 }).buildFromVectors(rows.map((r) => r.id), rows.map((r) => r.vec));
  const b = new AdaptiveVectorIndex({ dim: 0 }).buildFromStream(rows, { countHint: 10 });
  assert.equal(b.mode, 'exact');
  assert.deepEqual(b.ids, a.ids);
  assert.equal(b.ids.length, 300);
  assert.deepEqual(Array.from(b.matrix), Array.from(a.matrix));
  for (const q of vecs.slice(0, 20)) assert.deepEqual(b.search(q, { topK: 10 }), a.search(q, { topK: 10 }));
});

test('buildFromStream at IVF scale keeps every vector, recalls like the materialized build and handles a wrong countHint', () => {
  const dim = 32;
  const n = 3000;
  const vecs = randVecs(n, dim, 21);
  const ids = vecs.map((_, i) => `r${i}`);
  const opts = { dim: 0, annThreshold: 500 };
  const a = new AdaptiveVectorIndex(opts).buildFromVectors(ids, vecs);
  const b = new AdaptiveVectorIndex(opts).buildFromStream(vecs.map((vec, i) => ({ id: ids[i], vec })), { countHint: 40 });
  assert.equal(b.mode, 'ivf-int8');
  assert.equal(b.ids.length, n);
  assert.equal(b.byteLength, a.byteLength);
  const recall = (idx) => {
    let hit = 0; let total = 0;
    for (let q = 0; q < 40; q += 1) {
      const qv = vecs[q * 37];
      const truth = new Set(a.search(qv, { topK: 10, exact: true }).map((x) => x[0]));
      total += truth.size;
      hit += idx.search(qv, { topK: 10 }).filter((x) => truth.has(x[0])).length;
    }
    return hit / total;
  };
  // uniform random data is the worst case for any IVF; what matters is that streaming is not worse than the materialized build
  assert.ok(recall(b) >= recall(a) - 0.05, `streamed recall ${recall(b)} vs materialized ${recall(a)}`);
  // appends after a streamed build still work
  assert.equal(b.append('late', normalizeUnit(vecs[0], dim)), true);
  assert.equal(b.ids.length, n + 1);
  // exactly threshold rows -> IVF, like buildFromVectors (count < threshold is the exact condition)
  const edge = new AdaptiveVectorIndex(opts).buildFromStream(vecs.slice(0, 500).map((vec, i) => ({ id: ids[i], vec })));
  assert.equal(edge.mode, 'ivf-int8');
  const below = new AdaptiveVectorIndex(opts).buildFromStream(vecs.slice(0, 499).map((vec, i) => ({ id: ids[i], vec })));
  assert.equal(below.mode, 'exact');
});

test('buildFromStream on an empty stream yields an empty exact index', () => {
  const idx = new AdaptiveVectorIndex({ dim: 0 }).buildFromStream([]);
  assert.equal(idx.ids.length, 0);
  assert.deepEqual(idx.search(new Float32Array(4).fill(1), { topK: 5 }), []);
});

// ---- SqliteVectorBackend: bounded cache + constant-memory search ---------------------------

test('SqliteVectorBackend streams a scope that exceeds the cache budget and returns the same hits as the cached path', async () => {
  const dim = 24;
  const vecs = randVecs(400, dim, 5);
  const mk = (opts) => {
    const db = new DatabaseSync(':memory:');
    return new SqliteVectorBackend({ db, ...opts });
  };
  const cached = mk({});
  const streamed = mk({ cacheMaxMB: 0.001 }); // budget far below one scope's matrix
  for (const b of [cached, streamed]) {
    await b.upsert('s', 'm', vecs.map((v, i) => ({ recordId: `r${i}`, vector: Array.from(v) })));
  }
  for (const q of vecs.slice(0, 15)) {
    const a = await cached.search('s', 'm', Array.from(q), { topK: 12, floor: -1 });
    const b = await streamed.search('s', 'm', Array.from(q), { topK: 12, floor: -1 });
    assert.deepEqual(b, a);
    assert.equal(a.length, 12);
  }
  assert.equal(streamed._cache.size, 0, 'oversized scope is never cached');
  assert.equal(cached._cache.size, 1);
});

test('SqliteVectorBackend cache is LRU-bounded by entries', async () => {
  const b = new SqliteVectorBackend({ db: new DatabaseSync(':memory:'), cacheMaxEntries: 2 });
  for (const s of ['a', 'b', 'c']) {
    await b.upsert(s, 'm', randVecs(5, 8, s.charCodeAt(0)).map((v, i) => ({ recordId: `${s}${i}`, vector: Array.from(v) })));
    await b.search(s, 'm', new Array(8).fill(0.3), { topK: 3, floor: -1 });
  }
  assert.equal(b._cache.size, 2);
});

// ---- keyset consolidation ------------------------------------------------------------------

function ingestMany(engine, n, prefix = 'rec') {
  for (let i = 0; i < n; i += 1) {
    engine.ingestSource({ scopeId: 'acme', sourceId: `${prefix}-${i}`, kind: 'note', content: `Ghi chú ${prefix} số ${i}: khách ${i} chốt ${i + 3} thùng.`, principalId: 'alice' });
  }
}

async function runPasses(engine, passes, { fullScan = false, clock } = {}) {
  const out = [];
  for (let i = 0; i < passes; i += 1) {
    if (fullScan) engine.db.prepare('DELETE FROM consolidation_cursor').run();
    clock?.advance(1000);
    const r = await engine.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
    out.push({ status: r.status, recordCount: r.recordCount, ids: r.batchId ? engine.db.prepare('SELECT record_ids_json FROM consolidation_batches WHERE id = ?').get(r.batchId)?.record_ids_json ?? null : null });
  }
  return out;
}

test('keyset consolidation picks exactly the same batches as a full scan on a fixture', async () => {
  const run = async (fullScan) => {
    const clock = fakeClock();
    const e = makeEngine({ now: clock });
    for (let i = 0; i < 95; i += 1) {
      clock.advance(3000);
      ingestMany(e, 1, `n${i}`);
    }
    const res = await runPasses(e, 6, { fullScan, clock });
    const src = new Map(e.db.prepare('SELECT id, source_id FROM memory_records').all().map((x) => [x.id, x.source_id]));
    e.close();
    return res.map((r) => ({ ...r, ids: r.ids && JSON.parse(r.ids).map((id) => src.get(id)).sort() }));
  };
  const keyset = await run(false);
  const full = await run(true);
  assert.deepEqual(keyset.map((r) => [r.status, r.recordCount]), full.map((r) => [r.status, r.recordCount]));
  assert.deepEqual(keyset.map((r) => r.ids), full.map((r) => r.ids));
  assert.equal(keyset.filter((r) => r.status === 'promoted').length, 5); // 4 batches of 20 + one of 15, then nothing left
});

test('keyset consolidation never consolidates a record twice and the cursor only moves forward', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  for (let i = 0; i < 70; i += 1) { clock.advance(2000); ingestMany(e, 1, `k${i}`); }
  let prev = -Infinity;
  for (let p = 0; p < 4; p += 1) {
    const r = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
    assert.equal(r.status, 'promoted');
    const cur = e.db.prepare('SELECT created_at FROM consolidation_cursor WHERE scope_id = ?').get('acme').created_at;
    assert.ok(cur >= prev);
    prev = cur;
  }
  const used = e.db.prepare("SELECT record_ids_json FROM consolidation_batches WHERE status = 'promoted'").all().flatMap((b) => JSON.parse(b.record_ids_json));
  assert.equal(new Set(used).size, used.length);
  assert.equal(used.length, 70, '3 batches of 20 + 1 of 10 cover all 70 records');
  e.close();
});

test('a record that appears slightly behind the cursor (clock step) is still consolidated', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  for (let i = 0; i < 40; i += 1) { clock.advance(1000); ingestMany(e, 1, `a${i}`); }
  assert.equal((await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' })).status, 'promoted');
  assert.equal((await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' })).status, 'promoted');
  clock.advance(-30_000); // wall clock stepped back 30 s: the late record sorts before the newest consolidated one
  ingestMany(e, 2, 'late');
  clock.advance(60_000);
  const r = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(r.status, 'promoted');
  const ids = JSON.parse(e.db.prepare('SELECT record_ids_json FROM consolidation_batches WHERE id = ?').get(r.batchId).record_ids_json);
  const lateIds = e.db.prepare("SELECT id FROM memory_records WHERE source_id LIKE 'late-%'").all().map((x) => x.id);
  for (const id of lateIds) assert.ok(ids.includes(id), 'late record was picked up');
  e.close();
});

test('retracting a consolidated record resets the cursor so its batch siblings become eligible again', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  for (let i = 0; i < 50; i += 1) { clock.advance(5000); ingestMany(e, 1, `r${i}`); }
  const first = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  const second = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(first.status, 'promoted');
  assert.equal(second.status, 'promoted');
  assert.ok(e.db.prepare('SELECT 1 FROM consolidation_cursor WHERE scope_id = ?').get('acme'));
  const victim = JSON.parse(e.db.prepare('SELECT record_ids_json FROM consolidation_batches WHERE id = ?').get(first.batchId).record_ids_json)[0];
  const src = e.db.prepare('SELECT source_id FROM memory_records WHERE id = ?').get(victim).source_id;
  e.retractSource({ scopeId: 'acme', sourceId: src, principalId: 'alice' });
  assert.equal(e.db.prepare('SELECT 1 FROM consolidation_cursor WHERE scope_id = ?').get('acme'), undefined, 'cursor reset by the cascade');
  const next = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  const nextIds = JSON.parse(e.db.prepare('SELECT record_ids_json FROM consolidation_batches WHERE id = ?').get(next.batchId).record_ids_json);
  const siblings = JSON.parse(e.db.prepare('SELECT record_ids_json FROM consolidation_batches WHERE id = ?').get(first.batchId).record_ids_json).filter((id) => id !== victim);
  assert.ok(siblings.some((id) => nextIds.includes(id)), 'records of the degraded batch are consolidated again');
  e.close();
});

test('consolidation candidates are served by the keyset index (no temp sort of the whole scope)', () => {
  const e = makeEngine();
  const plan = e.db.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM memory_records m WHERE m.scope_id = ? AND m.created_at >= ?
    ORDER BY m.created_at ASC, m.id ASC LIMIT ?`).all('acme', 0, 20).map((r) => r.detail).join(' | ');
  assert.match(plan, /memory_records_scope_created_id/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  e.close();
});

// ---- HTTP bridge: object/array arguments survive -------------------------------------------

test('encodeQuery keeps scalars and scalar arrays plain, and JSON-encodes objects and arrays of objects', () => {
  const qs = new URLSearchParams(encodeQuery({
    a: 'x', n: 3, t: true, none: null, un: undefined, ords: [1, 2, 3], obj: { k: [1, { z: 'y' }] }, list: [{ id: 1 }, { id: 2 }],
  }));
  assert.equal(qs.get('a'), 'x');
  assert.equal(qs.get('n'), '3');
  assert.equal(qs.get('t'), 'true');
  assert.equal(qs.has('none'), false);
  assert.equal(qs.get('ords'), '1,2,3');
  assert.deepEqual(JSON.parse(qs.get('obj')), { k: [1, { z: 'y' }] });
  assert.deepEqual(JSON.parse(qs.get('list')), [{ id: 1 }, { id: 2 }]);
  assert.ok(![...qs.values()].some((v) => v.includes('[object Object]')));
});

test('stripInternal drops server-internal keys and applies the default scope', () => {
  assert.deepEqual(stripInternal({ principalId: 'x', deviceLocal: true, session: 's', now: 1, q: 'a', skip: undefined }, 'dflt'), { q: 'a', scopeId: 'dflt' });
  assert.deepEqual(stripInternal({ scopeIds: ['a'] }, 'dflt'), { scopeIds: ['a'] });
});

test('the MCP HTTP bridge forwards object and array arguments intact (POST body and GET query)', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null, auth: req.headers.authorization });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adapter = createHttpEngineAdapter({ baseUrl, getToken: () => 'tok', defaultScope: 'dflt' });
  const call = (name, args) => handleMcpMessage(adapter, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { principalId: 'http-token', deviceLocal: false });

  const patch = { mediaEnabled: true, nested: { limits: [1, 2, { x: 'y' }] }, off: null };
  let r = await call('memory_scope_settings', { scopeId: 's', patch });
  assert.equal(r.result.isError, false, r.result.content[0].text);
  assert.equal(seen.at(-1).method, 'POST');
  assert.equal(seen.at(-1).path, '/api/deepsea/settings/scope');
  assert.deepEqual(seen.at(-1).body.patch, patch);
  assert.equal(seen.at(-1).auth, 'Bearer tok');

  r = await call('memory_recall_multi', { query: 'q', scopeIds: ['a', 'b'] });
  assert.deepEqual(seen.at(-1).body.scopeIds, ['a', 'b']);

  r = await call('memory_drill_down', { scopeId: 's', sourceId: 'src', ordinals: [0, 2, 5] });
  assert.equal(seen.at(-1).method, 'GET');
  assert.equal(seen.at(-1).query.ordinals, '0,2,5');

  r = await call('memory_person_profile', { scopeId: 's', personKey: 'p1' });
  assert.equal(seen.at(-1).path, '/api/deepsea/persons/profile');
  r = await call('memory_person_profile', { scopeId: 's' });
  assert.equal(seen.at(-1).path, '/api/deepsea/persons/list');
  r = await call('memory_person_consent', { scopeId: 's', personKey: 'p1', consent: true });
  assert.equal(seen.at(-1).path, '/api/deepsea/persons/consent');
  r = await call('memory_media_status', { scopeId: 's', jobId: 'j' });
  assert.equal(seen.at(-1).path, '/api/deepsea/media/status');
  r = await call('memory_ingest_media', { scopeId: 's', personKeys: ['a', 'b'] });
  assert.deepEqual(seen.at(-1).body.personKeys, ['a', 'b']);
  assert.equal(seen.at(-1).path, '/api/deepsea/media/ingest');
  // default scope applied when none is given
  r = await call('memory_scope_settings', { patch: { x: 1 } });
  assert.equal(seen.at(-1).body.scopeId, 'dflt');
  assert.ok(seen.every((s) => !JSON.stringify(s).includes('[object Object]')));
});

// ---- wave 2a review regressions (each guards one fix; reverting the fix turns it red) --------

function addDocs(engine, from, to) {
  for (let i = from; i < to; i += 1) {
    engine.ingestSource({ scopeId: 'acme', sourceId: `d${i}`, content: `Ghi chu so ${i} ve kiem dinh ${i}.`, principalId: 'alice' });
  }
  return engine.drainQueue({ scopeId: 'acme', batch: 500 });
}

test('vectorCache.bytes equals the real size of cached indexes after incremental updates', async () => {
  const e = makeEngine({ annThreshold: 8 });
  try {
    await addDocs(e, 0, 5);
    let idx = e.vectorIndex('acme');
    for (const [a, b] of [[5, 20], [20, 60], [60, 200]]) {
      await addDocs(e, a, b);
      idx = e.vectorIndex('acme');
      assert.ok(idx.incrementalUpdates > 0, 'went through the incremental path');
      let actual = 0;
      for (const k of [...e.vectorCache.keys()]) actual += e.vectorCache.sizeOf(e.vectorCache.get(k));
      assert.equal(e.vectorCache.bytes, actual);
      assert.equal(e.vectorCache.bytes, e.vectorCache.sizeOf(idx));
    }
  } finally { e.close(); }
});

test('SqliteVectorBackend drops a stale cache entry once the scope outgrows the budget', async () => {
  const b = new SqliteVectorBackend({ db: new DatabaseSync(':memory:'), cacheMaxMB: 0.01 }); // ~10 KB
  const q = new Array(8).fill(0.3);
  await b.upsert('s', 'm', randVecs(100, 8, 1).map((v, i) => ({ recordId: `a${i}`, vector: Array.from(v) }))); // 3.2 KB
  await b.search('s', 'm', q, { topK: 3, floor: -1 });
  assert.equal(b._cache.size, 1, 'fits the budget, cached');
  // Grow the scope through a second handle so `b`'s own upsert-time cache clearing cannot mask the stale entry.
  const writer = new SqliteVectorBackend({ db: b.db });
  await writer.upsert('s', 'm', randVecs(400, 8, 2).map((v, i) => ({ recordId: `b${i}`, vector: Array.from(v) }))); // now 16 KB
  const hits = await b.search('s', 'm', q, { topK: 3, floor: -1 });
  assert.equal(hits.length, 3, 'still answered by streaming');
  assert.equal(b._cache.size, 0, 'stale entry removed, not left pinned');
});

test('a delta larger than maxIncrementalDelta takes the full rebuild path', async () => {
  const e = makeEngine({ annThreshold: 8, maxIncrementalDelta: 3 });
  try {
    await addDocs(e, 0, 5);
    e.vectorIndex('acme');
    await addDocs(e, 5, 7); // 2 new rows: incremental
    let idx = e.vectorIndex('acme');
    assert.equal(idx.incrementalUpdates, 1);
    assert.equal(idx.rebuilds, 1);
    await addDocs(e, 7, 12); // 5 new rows > 3: rebuild
    idx = e.vectorIndex('acme');
    assert.equal(idx.rebuilds, 2);
    assert.equal(idx.incrementalUpdates, 1, 'counters carried across the rebuild');
    assert.equal(idx.ids.length, 12);
  } finally { e.close(); }
});

test('the old index is collectable while a full rebuild is streaming', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const e = makeEngine();
  const orig = AdaptiveVectorIndex.prototype.buildFromStream;
  try {
    await addDocs(e, 0, 30);
    const weak = new WeakRef(e.vectorIndex('acme').ann);
    await new Promise((r) => setTimeout(r, 0));
    e.db.prepare('UPDATE vectors SET updated_at = updated_at + 100000 WHERE rowid = (SELECT MIN(rowid) FROM vectors)').run();
    e.db.prepare("UPDATE scope_data_versions SET version = version + 1 WHERE scope_id = 'acme'").run();
    let alive = null;
    AdaptiveVectorIndex.prototype.buildFromStream = function patched(...a) {
      gc();
      alive = weak.deref() !== undefined;
      return orig.apply(this, a);
    };
    const idx = e.vectorIndex('acme');
    assert.equal(idx.rebuilds, 2);
    assert.equal(alive, false, 'old index must not be referenced during the rebuild');
  } finally { AdaptiveVectorIndex.prototype.buildFromStream = orig; e.close(); }
});
