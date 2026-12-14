import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDatabase } from '../src/db.js';
import { cosineSim } from '../src/encoder.js';
import { fakeClock } from './helpers.js';
import {
  VECTOR_BACKEND_TYPES,
  recordIdToUuid,
  formatPgVectorLiteral,
  SqliteVectorBackend,
  QdrantVectorBackend,
  PgVectorBackend,
  createVectorBackend,
} from '../src/vector_backends.js';

const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Minimal loopback Qdrant REST mock server for testing HTTP contract, filters, payloads & fault injection. */
async function startMockQdrantServer(t) {
  const collections = new Map();
  const requests = [];
  let failStatus = 0;
  let rogueSearchPoints = [];

  const readJson = (req) => new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const matchesFilter = (point, filter) => {
    if (!filter || !Array.isArray(filter.must)) return true;
    for (const cond of filter.must) {
      if (cond.has_id) {
        if (!cond.has_id.includes(point.id)) return false;
      } else if (cond.key) {
        if (point.payload?.[cond.key] !== cond.match?.value) return false;
      }
    }
    return true;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readJson(req);
    requests.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      headers: { ...req.headers },
      body,
    });

    if (failStatus > 0) {
      return send(res, failStatus, { status: { error: `injected failure ${failStatus}` } });
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'collections' || !parts[1]) {
      return send(res, 404, { status: { error: 'not found' } });
    }
    const name = decodeURIComponent(parts[1]);

    // GET /collections/:name
    if (req.method === 'GET' && parts.length === 2) {
      const col = collections.get(name);
      if (!col) return send(res, 404, { status: { error: 'collection not found' } });
      return send(res, 200, { status: 'ok', result: { status: 'green', points_count: col.points.size } });
    }

    // PUT /collections/:name
    if (req.method === 'PUT' && parts.length === 2) {
      if (collections.has(name)) {
        return send(res, 409, { status: { error: 'already exists' } });
      }
      collections.set(name, { config: body, indexes: new Map(), points: new Map() });
      return send(res, 200, { status: 'ok', result: true });
    }

    const col = collections.get(name);
    if (!col) return send(res, 404, { status: { error: 'collection not found' } });

    // PUT /collections/:name/index
    if (req.method === 'PUT' && parts[2] === 'index') {
      col.indexes.set(body.field_name, body.field_schema);
      return send(res, 200, { status: 'ok', result: { operation_id: 1, status: 'completed' } });
    }

    // PUT /collections/:name/points
    if (req.method === 'PUT' && parts[2] === 'points' && parts.length === 3) {
      for (const pt of body.points || []) {
        col.points.set(pt.id, { id: pt.id, vector: [...pt.vector], payload: { ...pt.payload } });
      }
      return send(res, 200, { status: 'ok', result: { operation_id: 2, status: 'completed' } });
    }

    // POST /collections/:name/points/search
    if (req.method === 'POST' && parts[2] === 'points' && parts[3] === 'search') {
      const hits = [];
      for (const pt of col.points.values()) {
        if (!matchesFilter(pt, body.filter)) continue;
        const score = cosineSim(body.vector, pt.vector);
        if (typeof body.score_threshold === 'number' && score < body.score_threshold) continue;
        hits.push({
          id: pt.id,
          score,
          payload: body.with_payload ? { ...pt.payload } : undefined,
        });
      }
      for (const rogue of rogueSearchPoints) {
        hits.push(rogue);
      }
      hits.sort((a, b) => b.score - a.score);
      const limit = Math.max(1, Number(body.limit) || 60);
      return send(res, 200, { status: 'ok', result: hits.slice(0, limit) });
    }

    // POST /collections/:name/points/delete
    if (req.method === 'POST' && parts[2] === 'points' && parts[3] === 'delete') {
      let removed = 0;
      if (Array.isArray(body.points)) {
        for (const id of body.points) {
          if (col.points.delete(id)) removed += 1;
        }
      } else if (body.filter) {
        for (const [id, pt] of [...col.points.entries()]) {
          if (matchesFilter(pt, body.filter)) {
            col.points.delete(id);
            removed += 1;
          }
        }
      }
      return send(res, 200, { status: 'ok', result: { operation_id: 3, status: 'completed', removed } });
    }

    return send(res, 404, { status: { error: 'unknown route' } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return {
    endpoint,
    server,
    collections,
    requests,
    setFailStatus(code) { failStatus = code; },
    setRogueSearchPoints(list) { rogueSearchPoints = list; },
    close() { return new Promise((resolve) => server.close(resolve)); },
  };
}

/** In-memory PostgreSQL + pgvector mock queryFn that records exact SQL/params and executes vector ops. */
function makeMockPgQueryFn() {
  const log = [];
  const rows = new Map(); // key = `${scope_id}\0${record_id}`
  let failError = null;
  let rogueRows = [];

  const parseVectorLiteral = (lit) => {
    const inner = String(lit).trim().replace(/^\[/, '').replace(/\]$/, '');
    return inner.split(',').map((s) => Number(s));
  };

  const queryFn = async (sql, params = []) => {
    log.push({ sql, params });
    if (failError) throw failError;

    const trimmed = sql.trim();
    if (/^CREATE\s+(?:EXTENSION|TABLE|INDEX)/i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }

    if (/^INSERT\s+INTO\s+/i.test(trimmed)) {
      // Multi-row or single-row tuples of (scope_id, record_id, model, dim, embedding, NULL) -> 5 params per row
      const stride = 5;
      let count = 0;
      for (let i = 0; i < params.length; i += stride) {
        const [scopeId, recordId, model, dim, embeddingLiteral] = params.slice(i, i + stride);
        rows.set(`${scopeId}\0${recordId}`, {
          scope_id: scopeId,
          record_id: recordId,
          model,
          dim,
          embedding: parseVectorLiteral(embeddingLiteral),
          invalid_at: null,
        });
        count += 1;
      }
      return { rows: [], rowCount: count };
    }

    if (/^UPDATE\s+/i.test(trimmed)) {
      const [invalidAt, scopeId, recordIds] = params;
      const targetSet = new Set(recordIds);
      let updated = 0;
      for (const r of rows.values()) {
        if (r.scope_id === scopeId && targetSet.has(r.record_id) && r.invalid_at === null) {
          r.invalid_at = invalidAt;
          updated += 1;
        }
      }
      return { rows: [], rowCount: updated };
    }

    if (/^DELETE\s+FROM\s+/i.test(trimmed)) {
      const [scopeId] = params;
      let deleted = 0;
      for (const [k, r] of [...rows.entries()]) {
        if (r.scope_id === scopeId) {
          rows.delete(k);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (/^SELECT\s+COUNT\(/i.test(trimmed)) {
      let n = 0;
      for (const r of rows.values()) if (r.invalid_at === null) n += 1;
      return { rows: [{ vectors_count: n }], rowCount: 1 };
    }

    if (/^SELECT\s+/i.test(trimmed)) {
      const [scopeId, model, vecLiteral, limit] = params;
      const q = parseVectorLiteral(vecLiteral);
      const out = [];
      for (const r of rows.values()) {
        if (r.scope_id !== scopeId || r.model !== model || r.invalid_at !== null) continue;
        const score = cosineSim(q, r.embedding);
        out.push({ scope_id: r.scope_id, record_id: r.record_id, model: r.model, score });
      }
      for (const rogue of rogueRows) {
        out.push(rogue);
      }
      out.sort((a, b) => b.score - a.score || (a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0));
      return { rows: out.slice(0, limit), rowCount: Math.min(out.length, limit) };
    }

    throw new Error(`Unexpected SQL in mock queryFn: ${sql}`);
  };

  queryFn.log = log;
  queryFn.rows = rows;
  queryFn.setFailError = (err) => { failError = err; };
  queryFn.setRogueRows = (list) => { rogueRows = list; };
  return queryFn;
}

// ============================================================================
// 1. Constants & Pure Utility Tests
// ============================================================================

test('VECTOR_BACKEND_TYPES exports frozen sqlite, qdrant, pgvector list', () => {
  assert.deepEqual(VECTOR_BACKEND_TYPES, ['sqlite', 'qdrant', 'pgvector']);
  assert.equal(Object.isFrozen(VECTOR_BACKEND_TYPES), true);
});

test('recordIdToUuid produces deterministic RFC-4122 UUIDs with zero cross-scope collision', () => {
  const u1 = recordIdToUuid('scope-alpha', 'mem_001');
  const u2 = recordIdToUuid('scope-alpha', 'mem_001');
  const uOtherScope = recordIdToUuid('scope-beta', 'mem_001');
  const uOtherRec = recordIdToUuid('scope-alpha', 'mem_002');

  assert.equal(u1, u2, 'same (scopeId, recordId) must yield identical UUID');
  assert.match(u1, UUID_V5_RE, 'must be RFC-4122 v5 UUID format');
  assert.match(uOtherScope, UUID_V5_RE);
  assert.notEqual(u1, uOtherScope, 'same recordId in different scopes must map to distinct UUIDs');
  assert.notEqual(u1, uOtherRec, 'different recordIds in same scope must map to distinct UUIDs');

  assert.throws(() => recordIdToUuid('', 'mem_001'));
  assert.throws(() => recordIdToUuid('scope-alpha', ''));
  assert.throws(() => recordIdToUuid(null, 'mem_001'));
});

test('formatPgVectorLiteral formats finite vectors strictly and rejects NaN, Infinity and injection strings', () => {
  assert.equal(formatPgVectorLiteral([0.123456, -0.234567, 0]), '[0.123456,-0.234567,0]');
  assert.equal(formatPgVectorLiteral([-0, 1, -1]), '[0,1,-1]');
  assert.equal(formatPgVectorLiteral(new Float32Array([0.5, -0.25, 1])), '[0.5,-0.25,1]');

  assert.throws(() => formatPgVectorLiteral([0.1, Number.NaN, 0.2]), /finite|vector|number/i);
  assert.throws(() => formatPgVectorLiteral([0.1, Number.POSITIVE_INFINITY]), /finite|vector|number/i);
  assert.throws(() => formatPgVectorLiteral([Number.NEGATIVE_INFINITY, 0.2]), /finite|vector|number/i);
  assert.throws(() => formatPgVectorLiteral(['0.1); DROP TABLE deepsea_vectors; --']), /finite|vector|number/i);
  assert.throws(() => formatPgVectorLiteral([]), /empty|vector/i);
  assert.throws(() => formatPgVectorLiteral('not-a-vector'), /vector/i);
  assert.throws(() => formatPgVectorLiteral(null), /vector/i);
});

// ============================================================================
// 2. SqliteVectorBackend Tests
// ============================================================================

test('SqliteVectorBackend: upsert, search ordering, model isolation, scope isolation, invalidate and deleteScope', async () => {
  const db = openDatabase(':memory:');
  const backend = new SqliteVectorBackend({ db });

  await backend.upsert('scope-a', 'model-e5', [
    { recordId: 'rec-b', vector: [1, 0, 0], text: 'ignored plaintext' },
    { recordId: 'rec-a', vector: [1, 0, 0] }, // tie score with rec-b -> rec-a sorts first
    { recordId: 'rec-c', vector: [0.8, 0.6, 0] },
    { recordId: 'rec-low', vector: [0, 1, 0] },
  ]);
  await backend.upsert('scope-a', 'model-hash', [
    { recordId: 'rec-other-model', vector: [1, 0, 0] },
  ]);
  await backend.upsert('scope-b', 'model-e5', [
    { recordId: 'rec-foreign-scope', vector: [1, 0, 0] },
  ]);

  // 1. Exact ordering: score DESC, recordId ASC + floor filtering
  const hitsA = await backend.search('scope-a', 'model-e5', [1, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(hitsA.map(([id]) => id), ['rec-a', 'rec-b', 'rec-c']);
  assert.ok(Math.abs(hitsA[0][1] - 1) < 1e-6);
  assert.ok(Math.abs(hitsA[1][1] - 1) < 1e-6);
  assert.ok(Math.abs(hitsA[2][1] - 0.8) < 1e-5);

  // 2. topK cap
  const top2 = await backend.search('scope-a', 'model-e5', [1, 0, 0], { topK: 2, floor: 0.25 });
  assert.deepEqual(top2.map(([id]) => id), ['rec-a', 'rec-b']);

  // 3. Model isolation: searching model-hash NEVER returns model-e5 vectors
  const hitsModelHash = await backend.search('scope-a', 'model-hash', [1, 0, 0], { topK: 10, floor: 0.1 });
  assert.deepEqual(hitsModelHash.map(([id]) => id), ['rec-other-model']);

  // 4. Scope isolation: searching scope-b NEVER returns scope-a vectors
  const hitsScopeB = await backend.search('scope-b', 'model-e5', [1, 0, 0], { topK: 10, floor: 0.1 });
  assert.deepEqual(hitsScopeB.map(([id]) => id), ['rec-foreign-scope']);

  // 5. Cross-scope invalidation attempt must NOT affect another scope
  await backend.invalidate('scope-a', ['rec-foreign-scope']);
  const hitsScopeBAfterCross = await backend.search('scope-b', 'model-e5', [1, 0, 0], { topK: 10, floor: 0.1 });
  assert.deepEqual(hitsScopeBAfterCross.map(([id]) => id), ['rec-foreign-scope']);

  // 6. Cross-scope overwrite attempt on same recordId fails closed
  await assert.rejects(
    () => backend.upsert('scope-b', 'model-e5', [{ recordId: 'rec-a', vector: [1, 0, 0] }]),
    /scope/i,
  );

  // 7. Invalidate removes immediately
  await backend.invalidate('scope-a', ['rec-a', 'rec-c']);
  const hitsAfterInv = await backend.search('scope-a', 'model-e5', [1, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(hitsAfterInv.map(([id]) => id), ['rec-b']);

  const h1 = await backend.health();
  assert.equal(h1.ok, true);
  assert.equal(h1.backend, 'sqlite');
  assert.equal(h1.vectorsCount, 4); // rec-b, rec-low, rec-other-model, rec-foreign-scope

  // 8. deleteScope removes only target scope
  await backend.deleteScope('scope-a');
  assert.deepEqual(await backend.search('scope-a', 'model-e5', [1, 0, 0], { topK: 10, floor: 0 }), []);
  assert.deepEqual(await backend.search('scope-a', 'model-hash', [1, 0, 0], { topK: 10, floor: 0 }), []);
  const remainingB = await backend.search('scope-b', 'model-e5', [1, 0, 0], { topK: 10, floor: 0.1 });
  assert.deepEqual(remainingB.map(([id]) => id), ['rec-foreign-scope']);

  const h2 = await backend.health();
  assert.equal(h2.vectorsCount, 1);
  db.close();
});

// ============================================================================
// 3. QdrantVectorBackend Tests (real loopback HTTP mock server)
// ============================================================================

test('QdrantVectorBackend: ensureCollection, zero-plaintext upsert, strict filter, defense-in-depth, invalidate and deleteScope', async (t) => {
  const mock = await startMockQdrantServer(t);
  const backend = new QdrantVectorBackend({
    endpoint: mock.endpoint,
    collection: 'deepsea_test_vecs',
    apiKey: 'qdrant-secret-key',
    dim: 4,
  });

  // 1. ensureCollection is idempotent and creates payload indexes on scope_id and model
  const ensured1 = await backend.ensureCollection(4);
  assert.equal(ensured1.ok, true);
  const ensured2 = await backend.ensureCollection(4);
  assert.equal(ensured2.ok, true);

  const col = mock.collections.get('deepsea_test_vecs');
  assert.ok(col, 'collection must be created');
  assert.deepEqual(col.config, { vectors: { size: 4, distance: 'Cosine' } });
  assert.equal(col.indexes.get('scope_id'), 'keyword');
  assert.equal(col.indexes.get('model'), 'keyword');

  // 2. Upsert strips all plaintext/metadata and sends ONLY { scope_id, record_id, model }
  await backend.upsert('scope-a', 'e5-small', [
    {
      recordId: 'mem_1',
      vector: [1, 0, 0, 0],
      text: 'TOP_SECRET_CUSTOMER_PLAINTEXT_DO_NOT_SEND',
      title: 'Confidential Contract',
      meta: { owner: 'secret' },
    },
    { recordId: 'mem_2', vector: [0.6, 0.8, 0, 0] },
  ]);
  await backend.upsert('scope-a', 'hash-256', [
    { recordId: 'mem_other_model', vector: [1, 0, 0, 0] },
  ]);
  await backend.upsert('scope-b', 'e5-small', [
    { recordId: 'mem_1', vector: [1, 0, 0, 0] }, // same recordId in scope-b -> distinct UUID!
  ]);

  const upsertReqs = mock.requests.filter((r) => r.method === 'PUT' && r.path.endsWith('/points'));
  assert.equal(upsertReqs.length, 3);
  assert.equal(upsertReqs[0].headers['api-key'], 'qdrant-secret-key');
  const wireJson = JSON.stringify(upsertReqs[0].body);
  assert.equal(wireJson.includes('TOP_SECRET_CUSTOMER_PLAINTEXT'), false, 'zero plaintext on wire');
  assert.equal(wireJson.includes('Confidential Contract'), false, 'zero title on wire');
  for (const pt of upsertReqs[0].body.points) {
    assert.deepEqual(Object.keys(pt.payload).sort(), ['model', 'record_id', 'scope_id']);
  }
  assert.equal(upsertReqs[0].body.points[0].id, recordIdToUuid('scope-a', 'mem_1'));
  assert.equal(upsertReqs[2].body.points[0].id, recordIdToUuid('scope-b', 'mem_1'));
  assert.notEqual(upsertReqs[0].body.points[0].id, upsertReqs[2].body.points[0].id);

  // 3. Search enforces strict filter on scope_id AND model
  const hits = await backend.search('scope-a', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(hits.map(([id]) => id), ['mem_1', 'mem_2']);
  const searchReq = mock.requests.filter((r) => r.path.endsWith('/points/search')).at(-1);
  assert.deepEqual(searchReq.body.filter, {
    must: [
      { key: 'scope_id', match: { value: 'scope-a' } },
      { key: 'model', match: { value: 'e5-small' } },
    ],
  });
  assert.equal(searchReq.body.with_payload, true);
  assert.equal(searchReq.body.with_vector, false);

  // 4. Defense-in-depth: rogue Qdrant server returning foreign scope or foreign model points is dropped client-side!
  mock.setRogueSearchPoints([
    {
      id: recordIdToUuid('scope-evil', 'leaked_1'),
      score: 0.9999,
      payload: { scope_id: 'scope-evil', record_id: 'leaked_1', model: 'e5-small' },
    },
    {
      id: recordIdToUuid('scope-a', 'wrong_model_1'),
      score: 0.9998,
      payload: { scope_id: 'scope-a', record_id: 'wrong_model_1', model: 'different-model' },
    },
  ]);
  const safeHits = await backend.search('scope-a', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(safeHits.map(([id]) => id), ['mem_1', 'mem_2'], 'rogue foreign-scope & foreign-model points must be dropped');
  mock.setRogueSearchPoints([]);

  // 5. Invalidate deletes exact deterministic UUID + scope_id filter
  await backend.invalidate('scope-a', ['mem_1']);
  const delReq = mock.requests.filter((r) => r.path.endsWith('/points/delete')).at(-1);
  assert.deepEqual(delReq.body.filter, {
    must: [
      { key: 'scope_id', match: { value: 'scope-a' } },
      { has_id: [recordIdToUuid('scope-a', 'mem_1')] },
    ],
  });
  const afterInv = await backend.search('scope-a', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(afterInv.map(([id]) => id), ['mem_2']);
  // scope-b's mem_1 must remain untouched
  const scopeBHits = await backend.search('scope-b', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(scopeBHits.map(([id]) => id), ['mem_1']);

  // 6. deleteScope deletes only scope-a points
  await backend.deleteScope('scope-a');
  assert.deepEqual(await backend.search('scope-a', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0 }), []);
  assert.deepEqual(await backend.search('scope-a', 'hash-256', [1, 0, 0, 0], { topK: 10, floor: 0 }), []);
  assert.deepEqual((await backend.search('scope-b', 'e5-small', [1, 0, 0, 0], { topK: 10, floor: 0 })).map(([id]) => id), ['mem_1']);

  const health = await backend.health();
  assert.equal(health.ok, true);
  assert.equal(health.backend, 'qdrant');
  assert.equal(health.breaker.state, 'closed');
  assert.equal(health.fallbackAvailable, false);
});

test('QdrantVectorBackend: circuit breaker trips on 503/disconnect, fails open to SqliteVectorBackend, and recovers after cooldown', async (t) => {
  const mock = await startMockQdrantServer(t);
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const clock = fakeClock();
  const fallback = new SqliteVectorBackend({ db, now: clock });
  const backend = new QdrantVectorBackend({
    endpoint: mock.endpoint,
    collection: 'deepsea_cb_test',
    dim: 3,
    fallbackBackend: fallback,
    breakerThreshold: 3,
    breakerCooldownMs: 30_000,
    now: clock,
  });

  await backend.ensureCollection(3);
  await backend.upsert('scope-cb', 'e5-small', [
    { recordId: 'r1', vector: [1, 0, 0] },
    { recordId: 'r2', vector: [0.5, 0.866, 0] },
  ]);

  // Inject HTTP 503 outage -> fail open to SQLite for 3 requests until circuit opens
  mock.setFailStatus(503);
  const beforeOutageReqs = mock.requests.length;

  for (let i = 1; i <= 3; i += 1) {
    const res = await backend.search('scope-cb', 'e5-small', [1, 0, 0], { topK: 5, floor: 0.25 });
    assert.deepEqual(res.map(([id]) => id), ['r1', 'r2'], `attempt ${i} must fail open to SQLite`);
  }
  assert.equal(mock.requests.length - beforeOutageReqs, 3);

  const healthOpen = await backend.health();
  assert.equal(healthOpen.ok, false);
  assert.equal(healthOpen.backend, 'qdrant');
  assert.equal(healthOpen.breaker.state, 'open');
  assert.equal(healthOpen.fallbackAvailable, true);

  // While breaker is open, searches MUST short-circuit directly to SQLite without hitting Qdrant!
  const reqCountWhenOpen = mock.requests.length;
  const cachedFallbackRes = await backend.search('scope-cb', 'e5-small', [1, 0, 0], { topK: 5, floor: 0.25 });
  assert.deepEqual(cachedFallbackRes.map(([id]) => id), ['r1', 'r2']);
  assert.equal(mock.requests.length, reqCountWhenOpen, 'open breaker must not send network requests during cooldown');

  // Advance clock past cooldown & recover Qdrant -> breaker closes again
  clock.advance(30_001);
  mock.setFailStatus(0);
  const recoveredRes = await backend.search('scope-cb', 'e5-small', [1, 0, 0], { topK: 5, floor: 0.25 });
  assert.deepEqual(recoveredRes.map(([id]) => id), ['r1', 'r2']);
  assert.equal(mock.requests.length, reqCountWhenOpen + 1, 'half-open probe should hit Qdrant once');

  const healthRecovered = await backend.health();
  assert.equal(healthRecovered.ok, true);
  assert.equal(healthRecovered.breaker.state, 'closed');

  // Hard disconnect (server closed) -> also fails open cleanly to SQLite
  await mock.close();
  const afterDisconnect = await backend.search('scope-cb', 'e5-small', [1, 0, 0], { topK: 5, floor: 0.25 });
  assert.deepEqual(afterDisconnect.map(([id]) => id), ['r1', 'r2']);
});

test('QdrantVectorBackend: enforces loopback SSRF guard unless allowRemote is true and validates collection name', () => {
  assert.throws(
    () => new QdrantVectorBackend({ endpoint: 'https://qdrant.internal.example:6333' }),
    /loopback|allowRemote/i,
  );
  assert.throws(
    () => new QdrantVectorBackend({ endpoint: 'ftp://127.0.0.1:6333', allowRemote: true }),
    /http|protocol/i,
  );
  assert.throws(
    () => new QdrantVectorBackend({ endpoint: 'http://127.0.0.1:6333', collection: '../evil' }),
    /collection/i,
  );
  const remoteAllowed = new QdrantVectorBackend({
    endpoint: 'https://qdrant.internal.example:6333',
    allowRemote: true,
  });
  assert.equal(remoteAllowed.allowRemote, true);
});

// ============================================================================
// 4. PgVectorBackend Tests (in-memory mock queryFn)
// ============================================================================

test('PgVectorBackend: validates tableName against SQL injection, generates HNSW DDL, enforces parameterized SQL, zero plaintext, client-side scope check and fail-open', async () => {
  const queryFn = makeMockPgQueryFn();

  // 1. Strict tableName validation
  for (const badName of [
    'deepsea_vectors; DROP TABLE scopes;--',
    'DeepSea_Vectors',
    '123_vectors',
    'bad-name',
    '',
    'a'.repeat(64),
  ]) {
    assert.throws(
      () => new PgVectorBackend({ queryFn, tableName: badName }),
      /tableName/i,
      `should reject tableName "${badName}"`,
    );
  }
  assert.throws(() => new PgVectorBackend({ queryFn: null }), /queryFn/i);

  const db = openDatabase(':memory:');
  const clock = fakeClock();
  const fallback = new SqliteVectorBackend({ db, now: clock });
  const pg = new PgVectorBackend({
    queryFn,
    tableName: 'deepsea_vectors',
    dim: 3,
    fallbackBackend: fallback,
    now: clock,
  });

  // 2. HNSW DDL generation and init()
  const ddl = pg.schemaSql();
  assert.ok(Array.isArray(ddl) && ddl.length >= 3);
  assert.match(ddl[0], /CREATE EXTENSION IF NOT EXISTS vector/i);
  assert.match(ddl[1], /CREATE TABLE IF NOT EXISTS deepsea_vectors/i);
  assert.match(ddl[1], /embedding\s+vector\(3\)/i);
  assert.ok(ddl.some((s) => /CREATE INDEX .* USING hnsw \(embedding vector_cosine_ops\)/i.test(s)));

  await pg.init();
  assert.equal(queryFn.log.length, ddl.length);

  // 3. Upsert uses parameterized SQL ($1, $2, ...) with ZERO plaintext
  await pg.upsert('scope-pg-1', 'e5-small', [
    { recordId: 'pg_rec_1', vector: [1, 0, 0], text: 'SECRET_PG_PLAINTEXT', meta: { pii: '123' } },
    { recordId: 'pg_rec_2', vector: [0.6, 0.8, 0] },
  ]);
  await pg.upsert('scope-pg-2', 'e5-small', [
    { recordId: 'pg_rec_foreign', vector: [1, 0, 0] },
  ]);

  const insertEntry = queryFn.log.find((e) => /^INSERT INTO deepsea_vectors/i.test(e.sql.trim()));
  assert.ok(insertEntry, 'must run INSERT INTO deepsea_vectors');
  assert.match(insertEntry.sql, /ON CONFLICT \(scope_id, record_id\) DO UPDATE/i);
  assert.match(insertEntry.sql, /\$1.*\$2.*\$3.*\$4.*\$5::vector/s);
  assert.equal(JSON.stringify(insertEntry).includes('SECRET_PG_PLAINTEXT'), false, 'zero plaintext in SQL or params');

  // 4. Search uses exact parameterized HNSW cosine SQL + client-side defense-in-depth scope check
  queryFn.setRogueRows([
    { scope_id: 'scope-pg-rogue', record_id: 'rogue_rec', model: 'e5-small', score: 0.9999 },
    { scope_id: 'scope-pg-1', record_id: 'wrong_model_rec', model: 'other-model', score: 0.9998 },
  ]);
  const pgHits = await pg.search('scope-pg-1', 'e5-small', [1, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(pgHits.map(([id]) => id), ['pg_rec_1', 'pg_rec_2']);

  const searchEntry = queryFn.log.filter((e) => /1 - \(embedding <=> \$3::vector\) AS score/i.test(e.sql)).at(-1);
  assert.ok(searchEntry, 'must execute cosine score query');
  assert.match(searchEntry.sql, /WHERE scope_id = \$1 AND model = \$2 AND invalid_at IS NULL/i);
  assert.deepEqual(searchEntry.params, ['scope-pg-1', 'e5-small', '[1,0,0]', 10]);
  queryFn.setRogueRows([]);

  // 5. Invalidate uses parameterized UPDATE ... SET invalid_at = $1 WHERE scope_id = $2 AND record_id = ANY($3)
  await pg.invalidate('scope-pg-1', ['pg_rec_1']);
  const updEntry = queryFn.log.find((e) => /^UPDATE deepsea_vectors/i.test(e.sql.trim()));
  assert.ok(updEntry);
  assert.match(updEntry.sql, /SET invalid_at = \$1 WHERE scope_id = \$2 AND record_id = ANY\(\$3\)/i);
  assert.deepEqual(updEntry.params, [clock(), 'scope-pg-1', ['pg_rec_1']]);

  const afterInv = await pg.search('scope-pg-1', 'e5-small', [1, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(afterInv.map(([id]) => id), ['pg_rec_2']);

  // 6. deleteScope uses parameterized DELETE FROM ... WHERE scope_id = $1
  await pg.deleteScope('scope-pg-2');
  const delEntry = queryFn.log.find((e) => /^DELETE FROM deepsea_vectors/i.test(e.sql.trim()));
  assert.ok(delEntry);
  assert.match(delEntry.sql, /WHERE scope_id = \$1/i);
  assert.deepEqual(delEntry.params, ['scope-pg-2']);

  const okHealth = await pg.health();
  assert.equal(okHealth.ok, true);
  assert.equal(okHealth.backend, 'pgvector');
  assert.equal(okHealth.vectorsCount, 1);

  // 7. DB outage -> fails open to fallback SqliteVectorBackend
  queryFn.setFailError(new Error('ECONNREFUSED postgres'));
  const fallbackHits = await pg.search('scope-pg-1', 'e5-small', [1, 0, 0], { topK: 10, floor: 0.25 });
  assert.deepEqual(fallbackHits.map(([id]) => id), ['pg_rec_2'], 'DB outage must fail open to mirrored SQLite fallback');

  const badHealth = await pg.health();
  assert.equal(badHealth.ok, false);
  assert.equal(badHealth.backend, 'pgvector');
  assert.equal(badHealth.fallbackAvailable, true);
  db.close();
});

// ============================================================================
// 5. createVectorBackend Factory Tests
// ============================================================================

test('createVectorBackend constructs sqlite, qdrant, pgvector from config/env and validates backend type', () => {
  const db = openDatabase(':memory:');
  const queryFn = makeMockPgQueryFn();

  const bSqlite = createVectorBackend({ db, env: {} });
  assert.ok(bSqlite instanceof SqliteVectorBackend);

  const bQdrant = createVectorBackend({
    db,
    env: {
      DEEPSEA_VECTOR_BACKEND: 'qdrant',
      DEEPSEA_QDRANT_URL: 'http://127.0.0.1:6333',
      DEEPSEA_QDRANT_COLLECTION: 'env_vecs',
    },
  });
  assert.ok(bQdrant instanceof QdrantVectorBackend);
  assert.equal(bQdrant.collection, 'env_vecs');
  assert.ok(bQdrant.fallbackBackend instanceof SqliteVectorBackend, 'auto-wires SQLite fallback when db provided');

  const bPg = createVectorBackend({
    type: 'pgvector',
    queryFn,
    db,
    env: { DEEPSEA_PGVECTOR_TABLE: 'custom_vectors' },
  });
  assert.ok(bPg instanceof PgVectorBackend);
  assert.equal(bPg.tableName, 'custom_vectors');
  assert.ok(bPg.fallbackBackend instanceof SqliteVectorBackend);

  assert.throws(
    () => createVectorBackend({ type: 'unknown-store', db }),
    /backend|sqlite|qdrant|pgvector/i,
  );
  db.close();
});

test('SqliteVectorBackend: excludes retracted/superseded memory_records and supports optional injected index', async () => {
  const db = openDatabase(':memory:');
  const now = Date.now();
  db.prepare(`INSERT INTO memory_records (id, scope_id, source_id, revision, ordinal, text_cipher, text_hash, token_count, event_date, trust_level, channel_type, created_at, updated_at, superseded_at, retracted_at)
    VALUES (?, ?, ?, 1, 0, 'v1:enc', 'h1', 5, ?, 2, NULL, ?, ?, NULL, NULL)`).run('rec-live', 's1', 'src1', now, now, now);
  db.prepare(`INSERT INTO memory_records (id, scope_id, source_id, revision, ordinal, text_cipher, text_hash, token_count, event_date, trust_level, channel_type, created_at, updated_at, superseded_at, retracted_at)
    VALUES (?, ?, ?, 1, 0, 'v1:enc', 'h2', 5, ?, 2, NULL, ?, ?, NULL, ?)`).run('rec-retracted', 's1', 'src2', now, now, now, now);
  db.prepare(`INSERT INTO memory_records (id, scope_id, source_id, revision, ordinal, text_cipher, text_hash, token_count, event_date, trust_level, channel_type, created_at, updated_at, superseded_at, retracted_at)
    VALUES (?, ?, ?, 1, 0, 'v1:enc', 'h3', 5, ?, 2, NULL, ?, ?, ?, NULL)`).run('rec-superseded', 's1', 'src3', now, now, now, now);

  const backend = new SqliteVectorBackend({ db });
  await backend.upsert('s1', 'm1', [
    { recordId: 'rec-live', vector: [1, 0] },
    { recordId: 'rec-retracted', vector: [1, 0] },
    { recordId: 'rec-superseded', vector: [1, 0] },
  ]);

  const hits = await backend.search('s1', 'm1', [1, 0], { topK: 10, floor: 0.1 });
  assert.deepEqual(hits.map(([id]) => id), ['rec-live']);

  // Optional injected in-memory index delegation
  const events = [];
  const customIndex = {
    async upsert(scopeId, model, items) { events.push(['upsert', scopeId, model, items.length]); },
    async invalidate(scopeId, ids) { events.push(['invalidate', scopeId, ids]); },
    async deleteScope(scopeId) { events.push(['deleteScope', scopeId]); },
    async search(scopeId, model, _q, opts) {
      events.push(['search', scopeId, model, opts.topK]);
      return [['rec-custom', 0.91], ['rec-low', 0.1]];
    },
  };
  const indexed = new SqliteVectorBackend({ db, index: customIndex });
  await indexed.upsert('s2', 'm1', [{ recordId: 'rec-custom', vector: [1, 0] }]);
  const customHits = await indexed.search('s2', 'm1', [1, 0], { topK: 5, floor: 0.5 });
  assert.deepEqual(customHits, [['rec-custom', 0.91]]);
  await indexed.invalidate('s2', ['rec-custom']);
  await indexed.deleteScope('s2');
  assert.deepEqual(events.map((e) => e[0]), ['upsert', 'search', 'invalidate', 'deleteScope']);
  db.close();
});

test('QdrantVectorBackend: handles request timeout fail-open, half-open re-open, and throws without fallback', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const clock = fakeClock();
  const fallback = new SqliteVectorBackend({ db, now: clock });
  await fallback.upsert('s-to', 'm1', [{ recordId: 'fallback-rec', vector: [1, 0, 0] }]);

  let mode = 'timeout';
  const fetchImpl = async (_url, opts) => {
    if (mode === 'timeout') {
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('aborted timeout')));
      });
    }
    return {
      ok: false,
      status: 503,
      async text() { return JSON.stringify({ status: { error: 'unavailable' } }); },
    };
  };

  const withFallback = new QdrantVectorBackend({
    endpoint: 'http://127.0.0.1:6333',
    collection: 'timeout_test',
    dim: 3,
    timeoutMs: 120,
    breakerThreshold: 2,
    breakerCooldownMs: 10_000,
    fallbackBackend: fallback,
    fetchImpl,
    now: clock,
  });

  // 2 failures trip breaker to open while transparently failing open to SQLite
  assert.deepEqual((await withFallback.search('s-to', 'm1', [1, 0, 0])).map(([id]) => id), ['fallback-rec']);
  mode = '503';
  assert.deepEqual((await withFallback.search('s-to', 'm1', [1, 0, 0])).map(([id]) => id), ['fallback-rec']);
  assert.equal(withFallback.breakerStatus().state, 'open');

  // After cooldown, half-open probe fails -> re-opens immediately for another cooldown
  clock.advance(10_001);
  assert.equal(withFallback.breakerStatus().state, 'half-open');
  assert.deepEqual((await withFallback.search('s-to', 'm1', [1, 0, 0])).map(([id]) => id), ['fallback-rec']);
  assert.equal(withFallback.breakerStatus().state, 'open');

  // Without fallbackBackend, open breaker / 503 rejects cleanly
  const noFallback = new QdrantVectorBackend({
    endpoint: 'http://127.0.0.1:6333',
    collection: 'no_fb',
    dim: 3,
    breakerThreshold: 1,
    fetchImpl,
    now: clock,
  });
  await assert.rejects(() => noFallback.search('s-to', 'm1', [1, 0, 0]), /503/);
  await assert.rejects(() => noFallback.search('s-to', 'm1', [1, 0, 0]), /circuit breaker/i);
});

test('PgVectorBackend: coerces string cosine scores from pg drivers and throws on outage without fallback', async () => {
  const stringScoreQueryFn = async () => ({
    rows: [
      { scope_id: 's1', record_id: 'r-str', model: 'm1', score: '0.875' },
      { scope_id: 's-other', record_id: 'r-leak', model: 'm1', score: '0.999' },
      { scope_id: 's1', record_id: 'r-low', model: 'm1', score: '0.10' },
    ],
  });
  const pg = new PgVectorBackend({ queryFn: stringScoreQueryFn, dim: 3 });
  const hits = await pg.search('s1', 'm1', [1, 0, 0], { topK: 5, floor: 0.25 });
  assert.deepEqual(hits, [['r-str', 0.875]]);

  const failingPg = new PgVectorBackend({
    queryFn: async () => { throw new Error('pg socket closed'); },
    dim: 3,
  });
  await assert.rejects(() => failingPg.search('s1', 'm1', [1, 0, 0]), /pg socket closed/);
});

