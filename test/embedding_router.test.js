// Tests for the multi-provider embedding & rerank router:
// OpenAI-compatible, Gemini batchEmbedContents, Voyage, LRU + SQLite content-hash cache,
// USD budget ceiling, fallback circuit breaker, model-space separation and API key/SSRF protection.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PROVIDER_PRESETS,
  EMBEDDING_CACHE_SCHEMA_SQL,
  OpenAICompatibleProvider,
  GeminiEmbeddingProvider,
  VoyageEmbeddingProvider,
  EmbeddingRouter,
} from '../src/embedding_router.js';
import { HashingEncoder } from '../src/encoder.js';
import { sha256 } from '../src/crypto.js';
import { fakeClock, makeEngine, tempDir, KEY } from './helpers.js';

/** Builds a deterministic normalized vector from a string with the given dimension (using exact float32 values). */
function deterministicVec(text, dim, seed = 1) {
  const out = new Array(dim).fill(0);
  let h = seed;
  for (let i = 0; i < text.length; i += 1) {
    h = (h * 31 + text.charCodeAt(i)) >>> 0;
  }
  const slotA = h % dim;
  const slotB = (h >>> 4) % dim;
  out[slotA] = 0.5;
  out[slotB] = out[slotB] + 0.5;
  return out;
}

/** Starts a simulated loopback HTTP server to test the network protocol directly. */
async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    const entry = {
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body,
    };
    requests.push(entry);
    await handler(req, res, body, entry);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

test('PROVIDER_PRESETS and EMBEDDING_CACHE_SCHEMA_SQL expose required metadata and DDL', () => {
  const expectedKeys = [
    'openai-small',
    'openai-large',
    'bge-m3',
    'gemini-embedding',
    'voyage-3-lite',
    'local-e5',
    'local-hash',
  ];
  for (const key of expectedKeys) {
    const preset = PROVIDER_PRESETS[key];
    assert.ok(preset, `preset ${key} must exist`);
    assert.equal(typeof preset.model, 'string');
    assert.ok(preset.dim > 0, `preset ${key} must have positive dim`);
    assert.equal(preset.dimensions, preset.dim);
    assert.equal(typeof preset.pricePerMillionTokensUsd, 'number');
    assert.equal(typeof preset.queryPrefix, 'string');
    assert.equal(typeof preset.passagePrefix, 'string');
    assert.equal(typeof preset.protocol, 'string');
  }
  assert.equal(PROVIDER_PRESETS['openai-small'].model, 'text-embedding-3-small');
  assert.equal(PROVIDER_PRESETS['openai-small'].dim, 1536);
  assert.equal(PROVIDER_PRESETS['openai-small'].pricePerMillionTokensUsd, 0.02);
  assert.equal(PROVIDER_PRESETS['openai-large'].model, 'text-embedding-3-large');
  assert.equal(PROVIDER_PRESETS['openai-large'].dim, 3072);
  assert.equal(PROVIDER_PRESETS['openai-large'].pricePerMillionTokensUsd, 0.13);
  assert.equal(PROVIDER_PRESETS['bge-m3'].model, 'BAAI/bge-m3');
  assert.equal(PROVIDER_PRESETS['bge-m3'].dim, 1024);
  assert.equal(PROVIDER_PRESETS['bge-m3'].pricePerMillionTokensUsd, 0.01);
  assert.equal(PROVIDER_PRESETS['gemini-embedding'].model, 'text-embedding-004');
  assert.equal(PROVIDER_PRESETS['gemini-embedding'].dim, 768);
  assert.equal(PROVIDER_PRESETS['voyage-3-lite'].model, 'voyage-3-lite');
  assert.equal(PROVIDER_PRESETS['voyage-3-lite'].dim, 512);
  assert.equal(PROVIDER_PRESETS['voyage-3-lite'].pricePerMillionTokensUsd, 0.02);
  assert.equal(PROVIDER_PRESETS['local-e5'].model, 'intfloat/multilingual-e5-small');
  assert.equal(PROVIDER_PRESETS['local-e5'].dim, 384);
  assert.equal(PROVIDER_PRESETS['local-e5'].queryPrefix, 'query: ');
  assert.equal(PROVIDER_PRESETS['local-e5'].passagePrefix, 'passage: ');
  assert.equal(PROVIDER_PRESETS['local-hash'].model, 'hash-features-v1-256');
  assert.equal(PROVIDER_PRESETS['local-hash'].dim, 256);

  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS embedding_cache/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /cache_key TEXT PRIMARY KEY/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /model TEXT NOT NULL/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /dim INTEGER NOT NULL/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /vec BLOB NOT NULL/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /created_at INTEGER NOT NULL/i);
  assert.match(EMBEDDING_CACHE_SCHEMA_SQL, /last_used_at INTEGER NOT NULL/i);
});

test('1. Live mock loopback servers: OpenAI-compatible (/v1/embeddings + /v1/rerank), Gemini (batchEmbedContents), Voyage (/v1/embeddings)', async (t) => {
  // --- OpenAI-compatible mock server (embeddings + rerank + batching + prefixes) ---
  const openaiServer = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      assert.equal(req.headers.authorization, 'Bearer sk-openai-test-token');
      const data = body.input.map((text, idx) => ({
        index: idx,
        embedding: deterministicVec(text, 8, 11),
      })).reverse(); // reverse the order to check the provider re-sorts by index
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        data,
        usage: { prompt_tokens: body.input.length * 10, total_tokens: body.input.length * 10 },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/rerank') {
      assert.equal(req.headers.authorization, 'Bearer sk-openai-test-token');
      const results = body.documents.map((doc, index) => ({
        index,
        relevance_score: doc.includes('ưu tiên') ? 0.95 : 0.25 + index * 0.01,
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, results }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => openaiServer.close());

  const openai = new OpenAICompatibleProvider({
    name: 'openai-local-mock',
    endpoint: openaiServer.url,
    apiKey: 'sk-openai-test-token',
    model: 'text-embedding-3-small',
    dim: 8,
    maxBatchSize: 2,
    pricePerMillionTokensUsd: 0.02,
    queryPrefix: 'q: ',
    passagePrefix: 'p: ',
  });

  const oRes = await openai.embed(['một', 'hai', 'ba'], { kind: 'passage' });
  assert.equal(oRes.model, 'text-embedding-3-small');
  assert.equal(oRes.vectors.length, 3);
  assert.equal(oRes.tokensUsed, 30);
  assert.deepEqual(oRes.vectors[0], deterministicVec('p: một', 8, 11));
  assert.deepEqual(oRes.vectors[2], deterministicVec('p: ba', 8, 11));
  // 3 texts with maxBatchSize = 2 → exactly 2 HTTP requests
  const oEmbedReqs = openaiServer.requests.filter((r) => r.url === '/v1/embeddings');
  assert.equal(oEmbedReqs.length, 2);
  assert.deepEqual(oEmbedReqs[0].body.input, ['p: một', 'p: hai']);
  assert.deepEqual(oEmbedReqs[1].body.input, ['p: ba']);

  const qRes = await openai.embed(['tìm kiếm'], { kind: 'query' });
  assert.deepEqual(qRes.vectors[0], deterministicVec('q: tìm kiếm', 8, 11));

  const reranked = await openai.rerank('chọn câu ưu tiên', ['văn bản thường', 'câu ưu tiên hàng đầu'], {
    rerankModel: 'bge-reranker-v2-m3',
  });
  assert.equal(reranked.length, 2);
  assert.equal(reranked[0].index, 1);
  assert.equal(reranked[0].relevance_score, 0.95);
  const rerankReq = openaiServer.requests.find((r) => r.url === '/v1/rerank');
  assert.equal(rerankReq.body.model, 'bge-reranker-v2-m3');

  // --- Gemini batchEmbedContents mock server ---
  const geminiServer = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url.endsWith('/models/text-embedding-004:batchEmbedContents')) {
      assert.equal(req.headers['x-goog-api-key'], 'AIza-test-gemini-key');
      const embeddings = body.requests.map((r) => ({
        values: deterministicVec(r.content.parts[0].text, 6, 23),
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => geminiServer.close());

  const gemini = new GeminiEmbeddingProvider({
    name: 'gemini-mock',
    endpoint: geminiServer.url,
    apiKey: 'AIza-test-gemini-key',
    model: 'text-embedding-004',
    pricePerMillionTokensUsd: 0,
  });

  const gDoc = await gemini.embed(['tài liệu A', 'tài liệu B'], { kind: 'passage' });
  assert.equal(gDoc.model, 'text-embedding-004');
  assert.equal(gDoc.vectors.length, 2);
  assert.equal(gDoc.vectors[0].length, 6);
  assert.ok(gDoc.tokensUsed > 0);
  assert.equal(geminiServer.requests[0].body.requests[0].taskType, 'RETRIEVAL_DOCUMENT');
  assert.equal(geminiServer.requests[0].body.requests[0].model, 'models/text-embedding-004');

  const gQuery = await gemini.embed(['truy vấn A'], { kind: 'query' });
  assert.equal(gQuery.vectors.length, 1);
  assert.equal(geminiServer.requests[1].body.requests[0].taskType, 'RETRIEVAL_QUERY');

  // --- Voyage /v1/embeddings mock server ---
  const voyageServer = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      assert.equal(req.headers.authorization, 'Bearer pa-voyage-test-key');
      const data = body.input.map((text, index) => ({
        index,
        embedding: deterministicVec(`${body.input_type}:${text}`, 4, 37),
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        data,
        usage: { total_tokens: body.input.length * 12 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => voyageServer.close());

  const voyage = new VoyageEmbeddingProvider({
    name: 'voyage-mock',
    endpoint: voyageServer.url,
    apiKey: 'pa-voyage-test-key',
    model: 'voyage-3-lite',
    pricePerMillionTokensUsd: 0.02,
  });

  const vDoc = await voyage.embed(['đoạn văn 1', 'đoạn văn 2'], { kind: 'passage' });
  assert.equal(vDoc.model, 'voyage-3-lite');
  assert.equal(vDoc.vectors.length, 2);
  assert.equal(vDoc.tokensUsed, 24);
  assert.equal(voyageServer.requests[0].body.input_type, 'document');

  const vQuery = await voyage.embed(['câu hỏi 1'], { kind: 'query' });
  assert.equal(vQuery.vectors.length, 1);
  assert.equal(voyageServer.requests[1].body.input_type, 'query');
});

test('2. Content-hash cache: 5 texts embedded twice triggers only 1 upstream HTTP call (cacheHits === 5, 50% cost saved) and persists across SQLite restart', async (t) => {
  let upstreamCalls = 0;
  const server = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      upstreamCalls += 1;
      const data = body.input.map((text, index) => ({
        index,
        embedding: deterministicVec(text, 8, 7),
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        data,
        usage: { total_tokens: body.input.length * 100 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());

  const dir = tempDir(t, 'deepsea-embed-cache-');
  const dbPath = join(dir, 'cache.sqlite');
  const db1 = new DatabaseSync(dbPath);
  const now = fakeClock();

  const makeProvider = () => new OpenAICompatibleProvider({
    name: 'openai-cached',
    endpoint: server.url,
    model: 'text-embedding-3-small',
    dim: 8,
    pricePerMillionTokensUsd: 0.02,
  });

  const router1 = new EmbeddingRouter({
    providers: [makeProvider(), new HashingEncoder()],
    db: db1,
    cacheMaxEntries: 100,
    now,
  });

  const texts = ['chunk-alpha', 'chunk-beta', 'chunk-gamma', 'chunk-delta', 'chunk-epsilon'];
  const first = await router1.embed(texts, { kind: 'passage' });
  assert.equal(first.length, 5);
  assert.equal(first.model, 'text-embedding-3-small');
  assert.equal(first.dim, 8);
  assert.equal(upstreamCalls, 1);

  const second = await router1.embed(texts, { kind: 'passage' });
  assert.equal(second.length, 5);
  assert.deepEqual(second, first);
  assert.equal(upstreamCalls, 1, 'identical batch must NOT trigger a second upstream HTTP call');

  const st1 = router1.stats();
  assert.equal(st1.totalTexts, 10);
  assert.equal(st1.cacheHits, 5);
  assert.equal(st1.cacheMisses, 5);
  assert.equal(st1.cacheHitRate, 0.5);
  assert.equal(st1.providerCalls, 1);
  assert.equal(st1.billedTokens, 500);
  assert.equal(st1.estimatedUsd, 0.00001);
  assert.ok(st1.estimatedSavedUsd > 0);

  // Check that the hash key in the SQLite table equals sha256(model + '|' + kind + '|' + text)
  const expectedKey = sha256('text-embedding-3-small|passage|chunk-alpha');
  const row = db1.prepare('SELECT cache_key, model, dim FROM embedding_cache WHERE cache_key = ?').get(expectedKey);
  assert.ok(row, 'SQLite embedding_cache must store hashed key');
  assert.equal(row.model, 'text-embedding-3-small');
  assert.equal(row.dim, 8);

  // Close the DB and restart a new router on the same SQLite file → 0 new HTTP calls!
  db1.close();
  const db2 = new DatabaseSync(dbPath);
  t.after(() => db2.close());

  const router2 = new EmbeddingRouter({
    providers: [makeProvider(), new HashingEncoder()],
    db: db2,
    cacheMaxEntries: 100,
    now,
  });

  const third = await router2.embed(texts, { kind: 'passage' });
  assert.equal(upstreamCalls, 1, 'restarted router backed by SQLite must hit persistent cache with 0 new HTTP calls');
  assert.deepEqual(third, first);
  assert.equal(router2.stats().cacheHits, 5);
  assert.equal(router2.stats().cacheMisses, 0);
  assert.equal(router2.stats().providerCalls, 0);

  // A different kind ('query' vs 'passage') must have its own separate cache key
  const queryVecs = await router2.embed(['chunk-alpha'], { kind: 'query' });
  assert.equal(queryVecs.length, 1);
  assert.equal(upstreamCalls, 2);
});

test('2b. SQLite cache supports optional AES-256-GCM vector blob encryption and LRU eviction', async (t) => {
  let upstreamCalls = 0;
  const server = await startMockServer((req, res, body) => {
    upstreamCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 8, 5) })),
      usage: { total_tokens: body.input.length * 10 },
    }));
  });
  t.after(() => server.close());

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  const provider = new OpenAICompatibleProvider({
    name: 'openai-enc',
    endpoint: server.url,
    model: 'text-embedding-3-small',
    dim: 8,
  });

  const routerA = new EmbeddingRouter({
    providers: [provider],
    db,
    encryptionKey: KEY,
    cacheMaxEntries: 2,
  });
  const vecsA = await routerA.embed(['a', 'b', 'c'], { kind: 'passage' });
  assert.equal(upstreamCalls, 1);
  assert.equal(routerA.stats().cacheSize, 2, 'in-memory LRU must obey cacheMaxEntries');

  // The vector blob in SQLite must be encrypted (larger than the raw 8 * 4 = 32 bytes because of header + nonce + tag)
  const rawRow = db.prepare('SELECT vec FROM embedding_cache LIMIT 1').get();
  assert.ok(rawRow.vec.byteLength > 32);

  // A new router with the correct decryption key reads successfully from SQLite (0 network calls)
  const routerB = new EmbeddingRouter({
    providers: [provider],
    db,
    encryptionKey: KEY,
    cacheMaxEntries: 10,
  });
  const vecsB = await routerB.embed(['a', 'b', 'c'], { kind: 'passage' });
  assert.equal(upstreamCalls, 1);
  assert.deepEqual(vecsB, vecsA);

  // A router with the wrong key cannot decrypt → safe cache miss, does not break the process
  const routerWrongKey = new EmbeddingRouter({
    providers: [provider],
    db,
    encryptionKey: '11'.repeat(32),
    cacheMaxEntries: 10,
  });
  await routerWrongKey.embed(['a'], { kind: 'passage' });
  assert.equal(upstreamCalls, 2);
});

test('3. Budget ceiling guard: maxBudgetUsd: 0.000001 forces automatic fallback from paid cloud provider to local HashingEncoder without crashing', async (t) => {
  let paidCalls = 0;
  const paidServer = await startMockServer((req, res, body) => {
    paidCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 16, 3) })),
      usage: { total_tokens: body.input.length * 100 },
    }));
  });
  t.after(() => paidServer.close());

  const paidProvider = new OpenAICompatibleProvider({
    name: 'paid-openai',
    endpoint: paidServer.url,
    apiKey: 'sk-budget-test',
    model: 'text-embedding-3-small',
    dim: 16,
    pricePerMillionTokensUsd: 0.02,
  });
  const localFallback = new HashingEncoder();

  const router = new EmbeddingRouter({
    providers: [paidProvider, localFallback],
    maxBudgetUsd: 0.000001, // 50 tokens at $0.02/1M hits the $0.000001 ceiling
  });

  // A long text batch (~200 tokens -> estimated $0.000004 > $0.000001) must be blocked right before the cloud call and fall back to local
  const longTexts = [
    'Đây là tài liệu dài hơn nhiều so với giới hạn ngân sách siêu nhỏ được thiết lập để buộc bộ định tuyến chuyển về encoder cục bộ ngay lập tức.',
    'Một đoạn văn bản bổ sung nhằm bảo đảm số token ước lượng vượt ngưỡng một phần triệu đô la Mỹ và không phát sinh chi phí cloud nào.',
    'Đoạn văn thứ ba kiểm chứng rằng toàn bộ vector trả về thuộc cùng một không gian mô hình cục bộ 256 chiều nhất quán.',
  ];
  const vecs = await router.embed(longTexts, { kind: 'passage' });
  assert.equal(paidCalls, 0, 'paid provider must not be called when estimated batch cost exceeds maxBudgetUsd');
  assert.equal(vecs.length, 3);
  assert.equal(vecs[0].length, 256);
  assert.equal(router.model, localFallback.model);
  assert.equal(vecs.model, localFallback.model);
  assert.equal(vecs.dim, 256);

  const st = router.stats();
  assert.equal(st.activeModel, 'hash-features-v1-256');
  assert.equal(st.fallbacks, 1);
  assert.equal(st.estimatedUsd, 0);
  assert.equal(st.providers[0].budgetSkips, 1);

  // Test the case of exceeding the ceiling after the first call (call 1 fits the budget, call 2 hits the ceiling and falls back to local automatically)
  const routerStep = new EmbeddingRouter({
    providers: [paidProvider, localFallback],
    maxBudgetUsd: 0.000001,
  });
  const firstSmall = await routerStep.embed(['hi'], { kind: 'passage' });
  assert.equal(paidCalls, 1);
  assert.equal(firstSmall.model, 'text-embedding-3-small');
  assert.equal(firstSmall[0].length, 16);
  // Server reports 100 tokens -> $0.000002 >= maxBudgetUsd (0.000001)
  assert.equal(routerStep.stats().budgetExceeded, true);

  const secondAfterCeiling = await routerStep.embed(['another text'], { kind: 'passage' });
  assert.equal(paidCalls, 1, 'subsequent call after budget exceeded must skip paid provider');
  assert.equal(secondAfterCeiling.model, localFallback.model);
  assert.equal(secondAfterCeiling[0].length, 256);
  assert.equal(routerStep.model, localFallback.model);
});

test('4. Circuit breaker failover: 3 failures open primary breaker, routes seamlessly to secondary, and recovers after breakerCooldownMs', async (t) => {
  let primaryHealthy = false;
  let primaryCalls = 0;
  let secondaryCalls = 0;

  const primaryServer = await startMockServer((req, res, body) => {
    primaryCalls += 1;
    if (!primaryHealthy) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'primary overloaded' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 12, 91) })),
      usage: { total_tokens: body.input.length * 10 },
    }));
  });
  t.after(() => primaryServer.close());

  const secondaryServer = await startMockServer((req, res, body) => {
    secondaryCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 6, 41) })),
      usage: { total_tokens: body.input.length * 10 },
    }));
  });
  t.after(() => secondaryServer.close());

  const now = fakeClock();
  const primary = new OpenAICompatibleProvider({
    name: 'primary-cloud',
    endpoint: primaryServer.url,
    model: 'text-embedding-3-small',
    dim: 12,
  });
  const secondary = new OpenAICompatibleProvider({
    name: 'secondary-local',
    endpoint: secondaryServer.url,
    model: 'BAAI/bge-m3',
    dim: 6,
    pricePerMillionTokensUsd: 0.01,
  });

  const router = new EmbeddingRouter({
    providers: [primary, secondary],
    breakerThreshold: 3,
    breakerCooldownMs: 30_000,
    now,
  });

  // 3 consecutive failures on primary → switch smoothly to secondary and open the breaker after the 3rd
  for (let i = 1; i <= 3; i += 1) {
    const vecs = await router.embed([`doc-${i}`], { kind: 'passage' });
    assert.equal(vecs.length, 1);
    assert.equal(vecs[0].length, 6);
    assert.equal(vecs.model, 'BAAI/bge-m3');
    assert.equal(router.model, 'BAAI/bge-m3');
  }
  assert.equal(primaryCalls, 3);
  assert.equal(secondaryCalls, 3);
  assert.equal(router.stats().providers[0].breakerState, 'open');
  assert.equal(router.stats().providers[0].consecutiveErrors, 3);
  assert.equal(router.stats().fallbacks, 3);

  // 4th call during cooldown: the breaker is open so primary is NOT called again
  now.advance(5_000);
  const v4 = await router.embed(['doc-4'], { kind: 'passage' });
  assert.equal(primaryCalls, 3, 'open breaker must short-circuit without calling primary');
  assert.equal(secondaryCalls, 4);
  assert.equal(v4.model, 'BAAI/bge-m3');

  // After the cooldown + primary recovers → the probe succeeds and the breaker closes
  now.advance(25_000);
  primaryHealthy = true;
  const v5 = await router.embed(['doc-5'], { kind: 'passage' });
  assert.equal(primaryCalls, 4, 'primary must be probed after breakerCooldownMs');
  assert.equal(v5.length, 1);
  assert.equal(v5[0].length, 12);
  assert.equal(v5.model, 'text-embedding-3-small');
  assert.equal(router.model, 'text-embedding-3-small');
  assert.equal(router.stats().providers[0].breakerState, 'closed');
  assert.equal(router.stats().providers[0].consecutiveErrors, 0);
});

test('4b. Strict model-space isolation: partial primary cache hit never mixes with secondary fallback vectors', async (t) => {
  let failPrimary = false;
  const primaryServer = await startMockServer((req, res, body) => {
    if (failPrimary) {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 10, 17) })),
      usage: { total_tokens: body.input.length * 10 },
    }));
  });
  t.after(() => primaryServer.close());

  const router = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({
        name: 'primary-10d',
        endpoint: primaryServer.url,
        model: 'text-embedding-3-small',
        dim: 10,
      }),
      new HashingEncoder({ dim: 256 }),
    ],
  });

  // Put 'cached-one' into primary's cache (10 dimensions)
  const warm = await router.embed(['cached-one'], { kind: 'passage' });
  assert.equal(warm[0].length, 10);

  // Break primary then call a batch of ['cached-one', 'uncached-two']
  failPrimary = true;
  const fallback = await router.embed(['cached-one', 'uncached-two'], { kind: 'passage' });
  assert.equal(fallback.length, 2);
  assert.equal(fallback.model, 'hash-features-v1-256');
  assert.equal(fallback.dim, 256);
  // Both vectors must be 256-dimensional (never mix 10d with 256d!)
  assert.equal(fallback[0].length, 256);
  assert.equal(fallback[1].length, 256);
});

test('5. Security: rejects remote non-loopback endpoints unless allowRemote: true, blocks redirects, and never leaks API keys in stats() or errors', async (t) => {
  const SECRET_KEY = 'test-credential-do-not-leak-0001';

  // Reject a non-loopback endpoint unless allowRemote: true is set
  assert.throws(() => new OpenAICompatibleProvider({
    endpoint: 'https://api.example.com',
    apiKey: SECRET_KEY,
    model: 'text-embedding-3-small',
  }), /loopback/i);

  assert.throws(() => new GeminiEmbeddingProvider({
    endpoint: 'https://generativelanguage.example.com',
    apiKey: SECRET_KEY,
  }), /loopback/i);

  assert.throws(() => new VoyageEmbeddingProvider({
    endpoint: 'https://api.voyage.example.com',
    apiKey: SECRET_KEY,
  }), /loopback/i);

  // A spoofed hostname such as 127.0.0.1.evil.test must also be rejected
  assert.throws(() => new OpenAICompatibleProvider({
    endpoint: 'http://127.0.0.1.evil.test:8080',
    model: 'text-embedding-3-small',
  }), /loopback/i);

  // allowRemote: 'true' (a string, not boolean true) must also be rejected
  assert.throws(() => new OpenAICompatibleProvider({
    endpoint: 'https://api.example.com',
    model: 'text-embedding-3-small',
    allowRemote: 'true',
  }), /loopback/i);

  // allowRemote: true allows creating a remote endpoint (tested via the internal fetchImpl, no real network)
  const remoteProvider = new OpenAICompatibleProvider({
    name: 'remote-allowed',
    endpoint: 'https://api.example.com',
    apiKey: SECRET_KEY,
    model: 'text-embedding-3-small',
    allowRemote: true,
    fetchImpl: async () => {
      throw new Error(`upstream rejected Bearer ${SECRET_KEY} at key=${SECRET_KEY}`);
    },
  });

  // An error thrown from a provider MUST NOT contain the API key
  await assert.rejects(
    () => remoteProvider.embed(['test']),
    (err) => {
      assert.equal(err.message.includes(SECRET_KEY), false, 'provider error must redact apiKey');
      return true;
    },
  );

  // A loopback server returns a 401 error echoing the API key in the body → it must be scrubbed from both the error and stats()
  const leakyServer = await startMockServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Invalid API key: ${SECRET_KEY}` }));
  });
  t.after(() => leakyServer.close());

  const leakyProvider = new OpenAICompatibleProvider({
    name: 'leaky-mock',
    endpoint: leakyServer.url,
    apiKey: SECRET_KEY,
    model: 'text-embedding-3-small',
  });
  const router = new EmbeddingRouter({
    providers: [leakyProvider],
    breakerThreshold: 2,
  });

  await assert.rejects(
    () => router.embed(['hello']),
    (err) => {
      assert.equal(err.message.includes(SECRET_KEY), false, 'router error must never expose apiKey');
      return true;
    },
  );

  const statsJson = JSON.stringify(router.stats());
  assert.equal(statsJson.includes(SECRET_KEY), false, 'stats() must never expose apiKey');
  assert.equal(JSON.stringify(leakyProvider).includes(SECRET_KEY), false, 'serialized provider must never expose apiKey');

  // Block HTTP redirect SSRF (redirect: 'error')
  const redirectServer = await startMockServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  t.after(() => redirectServer.close());

  const redirectProvider = new OpenAICompatibleProvider({
    name: 'redirect-mock',
    endpoint: redirectServer.url,
    model: 'text-embedding-3-small',
  });
  await assert.rejects(() => redirectProvider.embed(['ssrf']), /redirect|fetch failed/i);
});

test('6. Router rerank routing, failover, and 404 fail-open when no rerank provider is configured', async (t) => {
  // The default router (HashingEncoder only) has no rerank → throws statusCode === 404
  const defaultRouter = new EmbeddingRouter();
  assert.equal(defaultRouter.model, 'hash-features-v1-256');
  await assert.rejects(
    () => defaultRouter.rerank('query', ['doc A', 'doc B']),
    (err) => err.statusCode === 404 && err.status === 404,
  );

  // A router with 2 rerank providers: provider 1 returns 500 -> automatically switches to provider 2
  const failingRerank = await startMockServer((_req, res) => {
    res.writeHead(500);
    res.end('rerank unavailable');
  });
  t.after(() => failingRerank.close());

  const workingRerank = await startMockServer((req, res, body) => {
    if (req.url === '/v1/rerank') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        results: body.documents.map((d, index) => ({
          index,
          relevance_score: d.includes('trúng') ? 0.99 : 0.1,
        })),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => workingRerank.close());

  const router = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({ name: 'bad-rerank', endpoint: failingRerank.url, model: 'm1' }),
      new OpenAICompatibleProvider({ name: 'good-rerank', endpoint: workingRerank.url, model: 'm2' }),
    ],
  });

  const ranked = await router.rerank('tìm mục trúng', ['sai', 'mục trúng đích']);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].index, 1);
  assert.equal(ranked[0].relevance_score, 0.99);
  assert.equal(router.stats().rerankCalls, 1);
});

test('7. Full integration with DeepseaMemoryEngine: ingest, drainQueue, recall using EmbeddingRouter', async (t) => {
  let embedCalls = 0;
  const server = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      embedCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        data: body.input.map((text, index) => ({
          index,
          embedding: deterministicVec(text, 16, 101),
        })),
        usage: { total_tokens: body.input.length * 15 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());

  const router = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({
        name: 'engine-openai',
        endpoint: server.url,
        model: 'text-embedding-3-small',
        dim: 16,
      }),
      new HashingEncoder(),
    ],
  });

  const engine = makeEngine({ encoder: router });
  t.after(() => engine.close());

  engine.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'sop-shipping',
    content: 'Quy trình giao hàng Hải Phòng xác nhận mã vận đơn HP-2026-01 trước 17 giờ hằng ngày.',
  });
  const drained = await engine.drainQueue({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(drained.processed, 1);
  assert.equal(drained.failed, 0);

  const res = await engine.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'mã vận đơn HP-2026-01 giao hàng Hải Phòng',
  });
  assert.equal(res.abstained, false);
  assert.equal(res.degraded, false);
  assert.ok(res.items.length >= 1);
  assert.match(res.items[0].text, /HP-2026-01/);
  assert.equal(embedCalls, 2); // 1 passage embed + 1 query embed

  // Repeating the same query must hit the router cache (0 new HTTP calls)
  await engine.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'mã vận đơn HP-2026-01 giao hàng Hải Phòng',
  });
  assert.equal(embedCalls, 2);
  assert.equal(router.stats().cacheHits, 1);
});

test('8. Edge cases: Gemini :embedContent mode, in-batch deduplication, timeout failover, rerank 404 preserves embed breaker, and half-open cache guard', async (t) => {
  // 8a. Gemini single :embedContent endpoint support
  const embedContentServer = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1beta/models/text-embedding-004:embedContent') {
      assert.equal(body.taskType, 'RETRIEVAL_QUERY');
      assert.equal(body.model, 'models/text-embedding-004');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        embedding: { values: deterministicVec(body.content.parts[0].text, 4, 55) },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => embedContentServer.close());

  const geminiSingle = new GeminiEmbeddingProvider({
    name: 'gemini-single',
    endpoint: `${embedContentServer.url}/v1beta/models/text-embedding-004:embedContent`,
    model: 'text-embedding-004',
  });
  const singleRes = await geminiSingle.embed(['truy vấn 1', 'truy vấn 2'], { kind: 'query' });
  assert.equal(singleRes.vectors.length, 2);
  assert.equal(singleRes.vectors[0].length, 4);
  assert.equal(embedContentServer.requests.length, 2);

  // 8b. In-batch deduplication + rerank 404 does not open the embedding breaker
  const receivedInputs = [];
  const embedOnlyServer = await startMockServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      receivedInputs.push(body.input);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 8, 19) })),
        usage: { total_tokens: body.input.length * 10 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => embedOnlyServer.close());

  const dedupRouter = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({ name: 'embed-only', endpoint: embedOnlyServer.url, model: 'text-embedding-3-small', dim: 8 }),
    ],
  });
  const dupVecs = await dedupRouter.embed(['same-text', 'same-text', 'other-text'], { kind: 'passage' });
  assert.equal(dupVecs.length, 3);
  assert.deepEqual(dupVecs[0], dupVecs[1]);
  assert.deepEqual(receivedInputs[0], ['same-text', 'other-text'], 'duplicate text in same batch must only be sent once');
  assert.equal(dedupRouter.stats().cacheHits, 1);
  assert.equal(dedupRouter.stats().cacheMisses, 2);

  await assert.rejects(
    () => dedupRouter.rerank('q', ['doc1']),
    (err) => err.statusCode === 404,
  );
  assert.equal(dedupRouter.stats().providers[0].breakerState, 'closed');
  assert.equal(dedupRouter.stats().providers[0].consecutiveErrors, 0);

  // 8c. Timeout failover: primary hangs past timeoutMs -> switch to HashingEncoder
  const timers = [];
  const slowServer = await startMockServer((_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    }, 500);
    timer.unref?.();
    timers.push(timer);
  });
  t.after(async () => {
    for (const tm of timers) clearTimeout(tm);
    await slowServer.close();
  });

  const timeoutRouter = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({ name: 'slow', endpoint: slowServer.url, model: 'text-embedding-3-small', timeoutMs: 80 }),
      new HashingEncoder(),
    ],
  });
  const timedOutFallback = await timeoutRouter.embed(['urgent'], { kind: 'query' });
  assert.equal(timedOutFallback.model, 'hash-features-v1-256');
  assert.equal(timedOutFallback[0].length, 256);
  assert.equal(timeoutRouter.stats().fallbacks, 1);

  // 8d. A breaker in half_open state must not close early because of 1 internal cache hit
  let failNow = false;
  const flakyServer = await startMockServer((req, res, body) => {
    if (failNow) {
      res.writeHead(500);
      res.end('down');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model,
      data: body.input.map((text, index) => ({ index, embedding: deterministicVec(text, 8, 29) })),
      usage: { total_tokens: 10 },
    }));
  });
  t.after(() => flakyServer.close());

  const clock = fakeClock();
  const halfOpenRouter = new EmbeddingRouter({
    providers: [
      new OpenAICompatibleProvider({ name: 'flaky', endpoint: flakyServer.url, model: 'text-embedding-3-small', dim: 8 }),
      new HashingEncoder(),
    ],
    breakerThreshold: 1,
    breakerCooldownMs: 10_000,
    now: clock,
  });

  await halfOpenRouter.embed(['warm-cached'], { kind: 'passage' });
  failNow = true;
  await halfOpenRouter.embed(['trigger-open'], { kind: 'passage' });
  assert.equal(halfOpenRouter.stats().providers[0].breakerState, 'open');

  // Cooldown over → half_open; call 'warm-cached' again (cache hit only, no network probe) → the breaker must stay half_open
  clock.advance(10_000);
  assert.equal(halfOpenRouter.stats().providers[0].breakerState, 'half_open');
  await halfOpenRouter.embed(['warm-cached'], { kind: 'passage' });
  assert.equal(halfOpenRouter.stats().providers[0].breakerState, 'half_open');
});

