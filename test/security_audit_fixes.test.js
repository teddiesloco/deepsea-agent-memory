// Regression tests for the 2026-12-13 security audit fixes (#1 P0, #10-#15 P1, #20 & #22 P2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHttpHandler, startHttpServer } from '../src/http_server.js';
import { inspect, assertNoSensitive } from '../src/purity_gate.js';
import { extractDocument } from '../src/doc_extractor.js';
import { buildZip } from '../src/zip.js';
import { handleMcpMessage, runMcpServer } from '../src/mcp_server.js';
import { createHttpEngineAdapter } from '../src/http_bridge.js';
import { DeepseaClient, DeepseaClientError } from '../src/sdk.js';
import { caught, code, makeEngine } from './helpers.js';

const BRIDGE_BIN = fileURLToPath(new URL('../bin/deepsea-http-mcp.mjs', import.meta.url));

test('#1 P0: malformed request-target returns 400 without crashing the HTTP server', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  t.after(() => engine.close());
  const server = await startHttpServer(engine, {
    host: '127.0.0.1',
    port: 0,
    tokens: { 'tok-owner': 'owner' },
  });
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;

  // Send a syntactically broken URL target that makes `new URL(req.url, 'http://local')` throw.
  const rawResp = await new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.write('GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
  assert.match(rawResp, /^HTTP\/1\.1 400\b/);

  // Server must still be alive and answer subsequent valid requests.
  const ok = await fetch(`http://127.0.0.1:${port}/api/deepsea/health`, {
    headers: { authorization: 'Bearer tok-owner' },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
});

test('#10 P1: email purity-gate regex runs in linear time on 256 KB adversarial input', () => {
  const bigAlpha = 'ab'.repeat(128 * 1024);
  const bigAt = `${'ab'.repeat(64 * 1024)}@${'cd'.repeat(64 * 1024)}`;
  const t0 = performance.now();
  const r1 = inspect(bigAlpha);
  const r2 = inspect(bigAt);
  const elapsedMs = performance.now() - t0;
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.ok(elapsedMs < 500, `expected < 500ms, took ${elapsedMs.toFixed(1)}ms`);

  // Valid emails are still blocked.
  const blocked = inspect('Lien he tai user.name+01@sub.company.vn ngay nhe.');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.category, 'email');
});

test('#11 P1: purity gate fails closed on nesting deeper than 6 levels or cyclic objects', async () => {
  // Depth 7 hides a secret: must fail closed with 001.
  const deep = { a: { b: { c: { d: { e: { f: { g: `${'sk'}-live-00001111222233334444` } } } } } } };
  const err = await caught(() => assertNoSensitive(deep, 'meta'));
  assert.equal(err.code, code(1));
  assert.equal(err.details.category, 'nesting_depth_exceeded');

  // Depth 6 clean object still passes.
  const ok6 = { a: { b: { c: { d: { e: { f: 'gia ban on dinh' } } } } } };
  assert.doesNotThrow(() => assertNoSensitive(ok6, 'meta'));

  // Cyclic object fails closed.
  const cyc = { a: 'clean' };
  cyc.self = cyc;
  const cycErr = await caught(() => assertNoSensitive(cyc, 'meta'));
  assert.equal(cycErr.code, code(1));
  assert.equal(cycErr.details.category, 'cyclic_value');
});

test('#12 P1: grantScope prevents downgrading admin/owner, re-granting revoked users, and bounded writes', async () => {
  const e = makeEngine({
    owners: ['owner'],
    grants: { acme: { admin1: 'admin', worker: 'rw', revoked_user: 'r' } },
  });
  // rw cannot downgrade an admin
  const downAdmin = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'worker', target: 'admin1', mode: 'r' }));
  assert.equal(downAdmin.code, code(9));
  // rw cannot modify an owner grant
  const downOwner = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'worker', target: 'owner', mode: 'r' }));
  assert.equal(downOwner.code, code(9));
  // After owner revokes revoked_user, rw (and even scope admin) cannot re-grant them
  e.revokeScope({ scopeId: 'acme', principalId: 'owner', target: 'revoked_user' });
  const regrantByRw = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'worker', target: 'revoked_user', mode: 'r' }));
  assert.equal(regrantByRw.code, code(9));
  const regrantByAdmin = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'admin1', target: 'revoked_user', mode: 'r' }));
  assert.equal(regrantByAdmin.code, code(9));
  // Owner can legitimately re-grant
  assert.equal(e.grantScope({ scopeId: 'acme', principalId: 'owner', target: 'revoked_user', mode: 'r' }).mode, 'r');
  // Bounded session cannot call grantScope
  const boundedSession = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'worker', target: 'new_u', mode: 'r', session: { bounded: true } }));
  assert.equal(boundedSession.code, code(11));
  e.setBoundedSession({ principalId: 'owner', target: 'worker', bounded: true });
  const boundedPrincipal = await caught(() => e.grantScope({ scopeId: 'acme', principalId: 'worker', target: 'new_u', mode: 'r' }));
  assert.equal(boundedPrincipal.code, code(11));
});

test('#13 P1: doc_extractor handles massive unclosed HTML and DOCX tags in linear time', () => {
  const evilHtml = `${'<h1>'.repeat(20_000)}${'<!--'.repeat(20_000)}${'<script>'.repeat(5_000)}${'<'.repeat(50_000)}<p>Noi dung hop le.</p>`;
  const t0 = performance.now();
  const hRes = extractDocument(Buffer.from(evilHtml, 'utf8'), { filename: 'evil.html' });
  const hMs = performance.now() - t0;
  assert.equal(hRes.status, 'indexed');
  assert.ok(hMs < 500, `HTML extraction took ${hMs.toFixed(1)}ms`);

  const evilDocxXml = `<w:document><w:body><w:p>${'<w:t>'.repeat(20_000)}<w:t>Hop dong</w:t></w:p><w:tbl>${'<w:tr>'.repeat(10_000)}</w:tbl></w:body></w:document>`;
  const docxBuf = buildZip([{ name: 'word/document.xml', data: Buffer.from(evilDocxXml, 'utf8') }]);
  const t1 = performance.now();
  const dRes = extractDocument(docxBuf, { filename: 'evil.docx' });
  const dMs = performance.now() - t1;
  assert.equal(dRes.status, 'indexed');
  assert.ok(dMs < 500, `DOCX extraction took ${dMs.toFixed(1)}ms`);
});

test('#14 P1: MCP stdio survives null/primitive lines and HTTP bridge preserves original error codes', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  t.after(() => engine.close());

  // 1) In-process runMcpServer survives JSON `null`, `[]`, `123` and still serves subsequent `ping`.
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  const done = runMcpServer(engine, { input, output, principalId: 'owner' });
  input.write('null\n');
  input.write('[]\n');
  input.write('{"jsonrpc":"2.0","id":7,"method":"ping"}\n');
  input.end();
  await done;
  assert.equal(lines.length, 3);
  assert.equal(lines[0].error.code, -32600);
  assert.equal(lines[0].id, null);
  assert.equal(lines[1].error.code, -32600);
  assert.deepEqual(lines[2], { jsonrpc: '2.0', id: 7, result: {} });

  // 2) HTTP bridge preserves E-deepsea-memory-js-001 and E-deepsea-memory-js-004 instead of turning them into INTERNAL.
  const handler = createHttpHandler(engine, { tokens: { 'tok-alice': { principalId: 'alice', kind: 'internal' } } });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const adapter = createHttpEngineAdapter({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    getToken: () => 'tok-alice',
    defaultScope: 'acme',
  });
  const piiReply = await handleMcpMessage(adapter, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_ingest', arguments: { scopeId: 'acme', content: 'Email khach la khach@example.com.' } },
  }, { principalId: 'http-token', deviceLocal: false });
  assert.equal(piiReply.result.isError, true);
  const piiBody = JSON.parse(piiReply.result.content[0].text);
  assert.equal(piiBody.code, code(1));

  const scopeReply = await handleMcpMessage(adapter, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memory_recall', arguments: { scopeId: 'forbidden', query: 'don hang' } },
  }, { principalId: 'http-token', deviceLocal: false });
  assert.equal(scopeReply.result.isError, true);
  const scopeBody = JSON.parse(scopeReply.result.content[0].text);
  assert.equal(scopeBody.code, code(4));

  // 3) Actual bin/deepsea-http-mcp.mjs process handles `null` line followed by `ping`.
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', BRIDGE_BIN], {
    env: { ...process.env, DEEPSEA_URL: `http://127.0.0.1:${server.address().port}`, DEEPSEA_TOKEN: 'tok-alice' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
  child.stdin.write('null\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
  child.stdin.end();
  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(exitCode, 0);
  const procLines = stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(procLines.length, 2);
  assert.equal(procLines[0].error.code, -32600);
  assert.deepEqual(procLines[1], { jsonrpc: '2.0', id: 9, result: {} });
});

test('#15 P1: bounded session cannot buffer or flush group messages', async (t) => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  t.after(() => e.close());
  e.upsertGroup({ scopeId: 'acme', groupId: 'g1', channelType: 'public', principalId: 'owner' });

  const bufErr = await caught(() => e.bufferGroupMessages({
    scopeId: 'acme',
    groupId: 'g1',
    messages: [{ text: 'Tin nhan tu phien bi gioi han.' }],
    principalId: 'alice',
    session: { bounded: true },
  }));
  assert.equal(bufErr.code, code(11));

  const flushErr = await caught(() => e.flushGroup({
    scopeId: 'acme',
    groupId: 'g1',
    principalId: 'alice',
    session: { bounded: true },
  }));
  assert.equal(flushErr.code, code(11));
});

test('#20 P2: /health hides global scope/record counts from non-owner tokens', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  t.after(() => engine.close());
  const server = await startHttpServer(engine, {
    host: '127.0.0.1',
    port: 0,
    tokens: {
      'tok-owner': 'owner',
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
      'tok-public': { principalId: 'alice', kind: 'public' },
    },
  });
  t.after(() => new Promise((r) => server.close(r)));
  const getHealth = async (tok) => (await fetch(`http://127.0.0.1:${server.address().port}/api/deepsea/health`, {
    headers: { authorization: `Bearer ${tok}` },
  })).json();

  const ownerH = await getHealth('tok-owner');
  assert.equal(typeof ownerH.scopes, 'number');
  assert.equal(typeof ownerH.records, 'number');

  const clientH = await getHealth('tok-bob');
  assert.deepEqual(Object.keys(clientH).sort(), ['degraded', 'ok']);

  const pubH = await getHealth('tok-public');
  assert.deepEqual(Object.keys(pubH).sort(), ['degraded', 'ok']);

  const internalH = await getHealth('tok-alice');
  assert.equal('scopes' in internalH, false);
  assert.equal('records' in internalH, false);
  assert.equal(internalH.ok, true);
});

test('#22 P2: SDK does not retry mutating POST on timeout/network failure unless idempotencyKey is provided', async () => {
  let noKeyCalls = 0;
  const c1 = new DeepseaClient({
    baseUrl: 'http://127.0.0.1:8788',
    token: 'tok-test',
    maxRetries: 2,
    retryBaseDelayMs: 5,
    fetchImpl: async () => {
      noKeyCalls += 1;
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });
  await assert.rejects(
    () => c1.remember('Du lieu khong duoc ghi trung lap.'),
    (err) => err instanceof DeepseaClientError && err.code === 'TIMEOUT' && err.retryable === false,
  );
  assert.equal(noKeyCalls, 1, 'mutating POST without idempotencyKey must not retry on timeout');

  // With idempotencyKey: sends header and retries.
  let keyedCalls = 0;
  let seenHeader = null;
  const c2 = new DeepseaClient({
    baseUrl: 'http://127.0.0.1:8788',
    token: 'tok-test',
    maxRetries: 2,
    retryBaseDelayMs: 5,
    fetchImpl: async (_url, init) => {
      keyedCalls += 1;
      seenHeader = init.headers['idempotency-key'];
      if (keyedCalls === 1) throw new TypeError('network reset');
      return new Response(JSON.stringify({ status: 'ingested', sourceId: 's1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const res2 = await c2.remember('Ghi co khoa chong trung.', { idempotencyKey: 'idem-001' });
  assert.equal(res2.status, 'ingested');
  assert.equal(keyedCalls, 2);
  assert.equal(seenHeader, 'idem-001');

  // Mutating POST still retries explicit HTTP 429/503 (rejected before commit).
  let busyCalls = 0;
  const c3 = new DeepseaClient({
    baseUrl: 'http://127.0.0.1:8788',
    token: 'tok-test',
    maxRetries: 2,
    retryBaseDelayMs: 5,
    fetchImpl: async () => {
      busyCalls += 1;
      if (busyCalls === 1) {
        return new Response(JSON.stringify({ code: 'RATE_LIMITED', message: 'busy' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      return new Response(JSON.stringify({ status: 'ingested' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const res3 = await c3.remember('Thu lai khi 429.');
  assert.equal(res3.status, 'ingested');
  assert.equal(busyCalls, 2);
});
