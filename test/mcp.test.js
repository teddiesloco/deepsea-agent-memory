import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { handleMcpMessage, resolveBridgeBaseUrl, runMcpServerWithWorkers } from '../src/mcp_server.js';
import { DEFAULT_BRIDGE_URL } from '../src/legacy_compat.js';
import { KEY, code, makeEngine } from './helpers.js';

test('MCP: initialize, tools/list, tools/call ingest + recall; errors come back as tool errors', async () => {
  const e = makeEngine();
  const ctx = { principalId: 'alice' };
  const init = await handleMcpMessage(e, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ctx);
  assert.equal(init.result.serverInfo.name, 'deepsea-memory');
  const list = await handleMcpMessage(e, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
  assert.deepEqual(list.result.tools.map((t) => t.name), [
    'memory_ingest', 'memory_recall', 'memory_ask', 'memory_lesson_record', 'memory_lesson_list', 'memory_lesson_outcome',
    'memory_trace', 'memory_retract',
    'memory_append', 'memory_open_evidence', 'memory_recall_multi', 'memory_consolidate',
    'memory_reflect', 'memory_mental_model', 'memory_recall_layered', 'memory_browse', 'memory_drill_down',
    'memory_fact_record', 'memory_vault_write', 'memory_vault_pack', 'memory_distill_batch', 'memory_kg_as_of',
    'memory_person_consent', 'memory_person_profile',
    'memory_ingest_media', 'memory_media_status', 'memory_scope_settings', 'memory_handoff_save', 'memory_handoff_latest',
  ]);
  const ing = await handleMcpMessage(e, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_ingest', arguments: { scopeId: 'acme', sourceId: 'm1', content: 'Kho Hà Nội nhập 40 bao gạo.', principalId: 'owner' } } }, ctx);
  assert.equal(ing.result.isError, false);
  assert.equal(e.db.prepare('SELECT created_by FROM sources').get().created_by, 'alice', 'principal cannot be overridden by arguments');
  const rec = await handleMcpMessage(e, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_recall', arguments: { scopeId: 'acme', query: 'kho Hà Nội' } } }, ctx);
  assert.match(JSON.parse(rec.result.content[0].text).items[0].text, /40 bao gạo/);
  const bad = await handleMcpMessage(e, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_recall', arguments: { scopeId: 'hr', query: 'x' } } }, ctx);
  assert.equal(bad.result.isError, true);
  assert.equal(JSON.parse(bad.result.content[0].text).code, code(4));
  assert.equal((await handleMcpMessage(e, { jsonrpc: '2.0', id: 6, method: 'nope' }, ctx)).error.code, -32601);
  assert.equal(await handleMcpMessage(e, { jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);
});

test('MCP: `deepsea mcp` speaks newline-delimited JSON-RPC on stdio', async () => {
  const bin = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'mcp'], {
    env: { ...process.env, DEEPSEA_ENCRYPTION_KEY: KEY, DEEPSEA_PRINCIPAL_ID: 'owner', DEEPSEA_SCOPES: 'acme' },
  });
  const lines = [];
  child.stdout.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  child.stdin.write('not json\n');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_ingest', arguments: { scopeId: 'acme', content: 'Kho Huế nhập 7 két bia.' } } })}\n`);
  child.stdin.end();
  const codeOut = await new Promise((r) => child.once('exit', r));
  assert.equal(codeOut, 0);
  const msgs = lines.map((l) => JSON.parse(l));
  assert.equal(msgs[0].id, 1);
  assert.equal(msgs[1].error.code, -32700);
  assert.equal(msgs[2].result.isError, false);
});

test('MCP stdio runtime drains the embedding queue and processes media jobs (workers run without `serve`)', async () => {
  const described = [];
  const mediaClient = { canTranscribe: false, async describeImage(args) { described.push(args); return { description: 'A red apple on a table', visibleText: '' }; } };
  const e = makeEngine({ mediaClient, grants: { acme: { alice: 'rw' } } });
  const input = new PassThrough();
  const output = new PassThrough();
  const out = [];
  output.on('data', (d) => out.push(...String(d).split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');
  const call = (id, name, args) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  const running = runMcpServerWithWorkers(e, { input, output, principalId: 'alice', workerIntervalMs: 20, mediaIntervalMs: 20 });
  call(1, 'memory_ingest', { scopeId: 'acme', sourceId: 'w1', content: 'Kho Hà Nội nhập 40 bao gạo.' });
  call(2, 'memory_ingest_media', { scopeId: 'acme', mime: 'image/png', dataBase64: png });
  const deadline = Date.now() + 5000;
  const vectors = () => e.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n;
  const mediaStatus = () => e.db.prepare('SELECT status FROM media_items').get()?.status;
  while ((vectors() === 0 || mediaStatus() === 'queued' || mediaStatus() === undefined) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.ok(vectors() > 0, 'embedding queue was drained into vectors by the stdio runtime');
  assert.notEqual(mediaStatus(), 'queued', 'media job left the queued state');
  input.end();
  await running;
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status IN ('pending','leased')").get().n, 0, 'queue is empty after the final drain');
  assert.ok(out.find((m) => m.id === 1 && m.result.isError === false));
  e.close();
});

test('MCP exit: a stuck embedding call cannot hold the stdio runtime past its exit budget', async () => {
  const stuck = { model: 'stuck', embed: () => new Promise(() => {}) };
  const e = makeEngine({ encoder: stuck });
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const running = runMcpServerWithWorkers(e, { input, output, principalId: 'alice', workerIntervalMs: 20, exitBudgetMs: 300 });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_ingest', arguments: { scopeId: 'acme', sourceId: 'x', content: 'Kho Hà Nội nhập 40 bao gạo.' } } })}\n`);
  await new Promise((r) => setTimeout(r, 200));
  const started = Date.now();
  input.end();
  await running;
  assert.ok(Date.now() - started < 1500, `exit took ${Date.now() - started} ms`);
});

test('bridge base URL: default comes from the build, DEEPSEA_URL overrides it, non-loopback is refused', () => {
  assert.equal(resolveBridgeBaseUrl({}), DEFAULT_BRIDGE_URL);
  assert.equal(resolveBridgeBaseUrl({ DEEPSEA_URL: 'http://localhost:9000/' }), 'http://localhost:9000');
  assert.equal(resolveBridgeBaseUrl({ DEEPSEA_CLOUD_URL: 'http://[::1]:9001' }), 'http://[::1]:9001');
  assert.throws(() => resolveBridgeBaseUrl({ DEEPSEA_URL: 'http://example.org:8788' }), /loopback/);
});
