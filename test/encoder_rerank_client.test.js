// Tests for HttpEncoderClient capability discovery, /healthz -> /health fallback, and /v1/rerank contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HttpEncoderClient } from '../src/encoder.js';

function startStubServer(handler) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        handler(req, res, body);
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          srv.closeAllConnections?.();
          srv.close(r);
        }),
      });
    });
  });
}

test('HttpEncoderClient constructor enforces loopback and initializes rerankTimeoutMs and supportsRerank', () => {
  for (const bad of ['http://192.168.1.10:8791', 'http://0.0.0.0:8791', 'https://example.com/v1']) {
    assert.throws(() => new HttpEncoderClient({ endpoint: bad }), TypeError, `must reject ${bad}`);
  }

  for (const ok of ['http://127.0.0.1:8791', 'http://localhost:8791', 'http://[::1]:8791']) {
    const c = new HttpEncoderClient({ endpoint: ok });
    assert.equal(c.supportsRerank, null);
    assert.equal(c.rerankTimeoutMs, 1500);
  }

  const short = new HttpEncoderClient({ endpoint: 'http://127.0.0.1:8791', timeoutMs: 800 });
  assert.equal(short.rerankTimeoutMs, 800);

  const custom = new HttpEncoderClient({
    endpoint: 'http://127.0.0.1:8791',
    timeoutMs: 3000,
    rerankTimeoutMs: 2200,
    supportsRerank: true,
  });
  assert.equal(custom.rerankTimeoutMs, 2200);
  assert.equal(custom.supportsRerank, true);

  const disabled = new HttpEncoderClient({
    endpoint: 'http://127.0.0.1:8791',
    supportsRerank: false,
  });
  assert.equal(disabled.supportsRerank, false);
});

test('HttpEncoderClient.health() falls back from /healthz (404) to /health and discovers capabilities.rerank', async () => {
  const seenPaths = [];
  const stub = await startStubServer((req, res) => {
    seenPaths.push(req.url);
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        ok: true,
        model: 'intfloat/multilingual-e5-small',
        dimension: 384,
        capabilities: { embed: true, rerank: true },
        rerank_model: 'cross-encoder/test',
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url });
    assert.equal(client.supportsRerank, null);
    const body = await client.health();
    assert.deepEqual(seenPaths, ['/healthz', '/health']);
    assert.equal(body.status, 'ok');
    assert.equal(body.capabilities.rerank, true);
    assert.equal(client.supportsRerank, true);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.health() sets supportsRerank false when advertised false and keeps null when omitted', async () => {
  let mode = 'false';
  const stub = await startStubServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'false') {
        res.end(JSON.stringify({
          status: 'ok',
          ok: true,
          model: 'intfloat/multilingual-e5-small',
          dimension: 384,
          capabilities: { embed: true, rerank: false },
          rerank_model: null,
        }));
      } else {
        res.end(JSON.stringify({ ok: true, model: 'intfloat/multilingual-e5-small', dimensions: 384 }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const c1 = new HttpEncoderClient({ endpoint: stub.url });
    await c1.health();
    assert.equal(c1.supportsRerank, false);

    mode = 'legacy';
    const c2 = new HttpEncoderClient({ endpoint: stub.url });
    await c2.health();
    assert.equal(c2.supportsRerank, null);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.health() throws without fallback on 500 and when both /healthz and /health return 404', async () => {
  const seen = [];
  let statusMode = 500;
  const stub = await startStubServer((req, res) => {
    seen.push(req.url);
    res.writeHead(statusMode, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'fail' }));
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url });
    await assert.rejects(() => client.health(), /encoder health status 500/);
    assert.deepEqual(seen, ['/healthz']);

    seen.length = 0;
    statusMode = 404;
    await assert.rejects(() => client.health(), /encoder health status 404/);
    assert.deepEqual(seen, ['/healthz', '/health']);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.rerank() returns results and sets supportsRerank = true on 200', async () => {
  const received = [];
  const stub = await startStubServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/rerank') {
      received.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'cross-encoder/test',
        results: [
          { index: 0, relevance_score: 0.12 },
          { index: 1, relevance_score: 0.91 },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url });
    assert.equal(client.supportsRerank, null);

    const empty = await client.rerank('tax', []);
    assert.deepEqual(empty, []);
    assert.equal(received.length, 0);

    const results = await client.rerank('tax rules', ['weather', 'vat tax rules']);
    assert.equal(client.supportsRerank, true);
    assert.deepEqual(received[0], { query: 'tax rules', documents: ['weather', 'vat tax rules'] });
    assert.deepEqual(results, [
      { index: 0, relevance_score: 0.12 },
      { index: 1, relevance_score: 0.91 },
    ]);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.rerank() sets supportsRerank = false and err.statusCode = 404 on 404', async () => {
  const stub = await startStubServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'reranker not configured' } }));
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url, supportsRerank: null });
    await assert.rejects(
      () => client.rerank('query', ['doc1']),
      (err) => err instanceof Error && err.statusCode === 404 && /404/.test(err.message),
    );
    assert.equal(client.supportsRerank, false);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.rerank() preserves supportsRerank on transient 503 and validates response shape', async () => {
  let mode = '503';
  const stub = await startStubServer((req, res) => {
    if (mode === '503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'reranker busy' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'cross-encoder', wrong: [] }));
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url, supportsRerank: true });
    await assert.rejects(
      () => client.rerank('query', ['doc1']),
      (err) => err instanceof Error && err.statusCode === 503,
    );
    assert.equal(client.supportsRerank, true);

    mode = 'bad_shape';
    const c2 = new HttpEncoderClient({ endpoint: stub.url });
    await assert.rejects(() => client.rerank('query', ['doc1']), /rerank shape mismatch/);
    await assert.rejects(() => c2.rerank('query', ['doc1']), /rerank shape mismatch/);
    assert.equal(c2.supportsRerank, null);
  } finally {
    await stub.close();
  }
});

test('HttpEncoderClient.rerank() aborts cleanly on rerankTimeoutMs and per-call timeoutMs override', async () => {
  const timers = [];
  const stub = await startStubServer((_req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] }));
      }
    }, 500);
    timers.push(t);
  });

  try {
    const c1 = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 3000, rerankTimeoutMs: 40 });
    const t0 = Date.now();
    await assert.rejects(() => c1.rerank('slow', ['doc']), /abort/i);
    assert.ok(Date.now() - t0 < 400, 'default rerankTimeoutMs aborted quickly');

    const c2 = new HttpEncoderClient({ endpoint: stub.url, timeoutMs: 3000, rerankTimeoutMs: 2000 });
    const t1 = Date.now();
    await assert.rejects(() => c2.rerank('slow', ['doc'], { timeoutMs: 40 }), /abort/i);
    assert.ok(Date.now() - t1 < 400, 'per-call timeoutMs override aborted quickly');
  } finally {
    for (const t of timers) clearTimeout(t);
    await stub.close();
  }
});

test('HttpEncoderClient rejects redirects on /health fallback and /v1/rerank', async () => {
  const stub = await startStubServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });

  try {
    const client = new HttpEncoderClient({ endpoint: stub.url });
    await assert.rejects(() => client.health(), /redirect|fetch failed/i);
    await assert.rejects(() => client.rerank('q', ['d']), /redirect|fetch failed/i);
  } finally {
    await stub.close();
  }
});
