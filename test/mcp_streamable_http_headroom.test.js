import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHttpHandler } from '../src/http_server.js';
import {
  handleMcpMessage,
  handleMcpPayload,
  negotiateProtocolVersion,
  MCP_PROTOCOL_VERSIONS,
  LATEST_MCP_PROTOCOL_VERSION,
} from '../src/mcp_server.js';
import { compressTextHeadroom, compressRecallResult } from '../src/features/headroom.js';
import { makeEngine } from './helpers.js';

async function startTestServer(t, opts = {}) {
  const engine = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' }, vault: { carol: 'rw' } } });
  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
    },
    ratePerMinute: 100,
    ...opts,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const mcpUrl = `http://127.0.0.1:${server.address().port}/api/deepsea/mcp`;
  const statelessUrl = `http://127.0.0.1:${server.address().port}/api/deepsea/stateless-compute`;
  return { engine, mcpUrl, statelessUrl };
}

test('MCP protocol version negotiation supports 2024-11-05 through 2026-07-28 cleanly', async () => {
  assert.deepEqual(MCP_PROTOCOL_VERSIONS, ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
  assert.equal(LATEST_MCP_PROTOCOL_VERSION, '2026-07-28');
  assert.equal(negotiateProtocolVersion(undefined), '2024-11-05');
  assert.equal(negotiateProtocolVersion(''), '2024-11-05');
  for (const v of MCP_PROTOCOL_VERSIONS) {
    assert.equal(negotiateProtocolVersion(v), v);
  }
  assert.equal(negotiateProtocolVersion('2025-05-01'), '2025-03-26');
  assert.equal(negotiateProtocolVersion('2027-01-01'), '2026-07-28');
  assert.equal(negotiateProtocolVersion('2023-01-01'), '2024-11-05');
  assert.equal(negotiateProtocolVersion('not-a-date'), '2024-11-05');

  const engine = makeEngine();
  const resNew = await handleMcpMessage(
    engine,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
    { principalId: 'owner' },
  );
  assert.equal(resNew.result.protocolVersion, '2026-07-28');
  assert.deepEqual(resNew.result.capabilities, { tools: { listChanged: false } });

  const batchOut = await handleMcpPayload(
    engine,
    [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ],
    { principalId: 'owner' },
  );
  assert.equal(batchOut.length, 1);
  assert.equal(batchOut[0].id, 2);

  const emptyBatch = await handleMcpPayload(engine, [], { principalId: 'owner' });
  assert.equal(emptyBatch.error.code, -32600);
});

test('Streamable HTTP /api/deepsea/mcp enforces auth, origin check, sessions, SSE, batch, and deviceLocal=false', async (t) => {
  let clock = 1_700_000_000_000;
  const { engine, mcpUrl } = await startTestServer(t, { now: () => clock });

  // 401 without bearer token
  const unauth = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(unauth.status, 401);

  // 403 on untrusted non-loopback Origin (DNS rebinding protection)
  const evilOrigin = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-alice',
      origin: 'https://evil.example.com',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(evilOrigin.status, 403);
  const evilBody = await evilOrigin.json();
  assert.equal(evilBody.error, 'FORBIDDEN_ORIGIN');

  // GET -> 405 with Allow header
  const getRes = await fetch(mcpUrl, {
    method: 'GET',
    headers: { authorization: 'Bearer tok-alice' },
  });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST, DELETE');

  // POST initialize -> issues Mcp-Session-Id & MCP-Protocol-Version
  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-alice',
      origin: 'http://127.0.0.1:3000',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2026-07-28' },
    }),
  });
  assert.equal(initRes.status, 200);
  const sid = initRes.headers.get('mcp-session-id');
  assert.ok(sid && sid.length >= 16);
  assert.equal(initRes.headers.get('mcp-protocol-version'), '2026-07-28');
  const initJson = await initRes.json();
  assert.equal(initJson.result.protocolVersion, '2026-07-28');

  // Notification -> 202 empty body
  const notifRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-alice',
      'mcp-session-id': sid,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);
  assert.equal((await notifRes.text()), '');

  // Ingest private channel source directly, then verify HTTP /mcp runs with deviceLocal=false
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'priv-1',
    channelType: 'private',
    content: 'Private notebook token ZX-PRIVATE-771 should stay hidden over HTTP MCP.',
    principalId: 'alice',
  });

  // Batch POST over SSE Accept header
  const sseRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-alice',
      'mcp-session-id': sid,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_ingest', arguments: { scopeId: 'acme', sourceId: 'pub-1', content: 'Kho Da Nang nhap 25 bao gao ngay 2026-12-01.', principalId: 'owner' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_recall', arguments: { scopeId: 'acme', query: 'ZX-PRIVATE-771' } } },
    ]),
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /^text\/event-stream/);
  const sseText = await sseRes.text();
  assert.ok(sseText.startsWith('event: message\ndata: '));
  const payload = JSON.parse(sseText.split('data: ')[1].trim());
  assert.equal(payload.length, 2);
  assert.equal(payload[0].result.isError, false);
  const pubRow = engine.db.prepare('SELECT created_by FROM sources WHERE source_id = ?').get('pub-1');
  assert.equal(pubRow.created_by, 'alice', 'HTTP MCP ignores spoofed principalId argument');
  const privRecall = JSON.parse(payload[1].result.content[0].text);
  assert.equal(privRecall.items.filter((i) => i.text.includes('ZX-PRIVATE-771')).length, 0, 'deviceLocal=false blocks private channel');

  // Foreign principal cannot hijack alice session
  const hijack = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-bob',
      'mcp-session-id': sid,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
  });
  assert.equal(hijack.status, 404);

  // DELETE revokes session; subsequent call gets 404
  const delRes = await fetch(mcpUrl, {
    method: 'DELETE',
    headers: { authorization: 'Bearer tok-alice', 'mcp-session-id': sid },
  });
  assert.equal(delRes.status, 204);

  const afterDel = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok-alice',
      'mcp-session-id': sid,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
  });
  assert.equal(afterDel.status, 404);
});

test('Headroom compresses duplicates & verbose text while keeping ev1 handles and [src@rev] citations 100% intact', async (t) => {
  const verbose = [
    'Just to note, good morning team!',
    'Kho Q3 chốt đơn 120 thùng dầu ăn mã PX9001 ngày 2026-12-10 [doc-1@2] ev1_abcdef1234567890.',
    'Kho Q3 chot don 120 thung dau an ma PX9001 ngay 2026-12-10 [doc-1@2] ev1_abcdef1234567890.',
    'Basically there is nothing else to add for now.',
    'Thanks!',
  ].join(' ');
  const compressed = compressTextHeadroom(verbose, { query: 'PX9001 dầu ăn' });
  assert.ok(compressed.stats.savedTokens > 0);
  assert.ok(compressed.stats.droppedDuplicates >= 1);
  assert.ok(compressed.text.includes('ev1_abcdef1234567890'));
  assert.ok(compressed.text.includes('[doc-1@2]'));
  assert.ok(compressed.text.includes('120'));

  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  const textA = 'Chi Hoa dat 48 thung sua ma PX8812 ngay 2026-12-12 tai kho Can Tho. By the way, thanks for checking. By the way, thanks for checking.';
  const textB = 'Chi Hoa dat 48 thung sua ma PX8812 ngay 2026-12-12 tai kho Can Tho. Gia ban si ap dung 320000 VND/thung.';
  engine.ingestSource({ scopeId: 'acme', sourceId: 'ord-1', content: textA, principalId: 'alice' });
  engine.ingestSource({ scopeId: 'acme', sourceId: 'ord-2', content: textB, principalId: 'alice' });
  await engine.drainQueue({ scopeId: 'acme' });

  const baseline = await engine.recall({ scopeId: 'acme', query: 'PX8812 gia ban si', principalId: 'alice', includeHandlesInContext: true });
  const baselineAgain = await engine.recall({ scopeId: 'acme', query: 'PX8812 gia ban si', principalId: 'alice', headroom: false, includeHandlesInContext: true });
  assert.equal(baselineAgain.context, baseline.context);
  assert.equal(baselineAgain.headroomStats, undefined);

  const withHr = await engine.recall({ scopeId: 'acme', query: 'PX8812 gia ban si', principalId: 'alice', headroom: true, includeHandlesInContext: true });
  assert.equal(withHr.headroomStats.enabled, true);
  assert.ok(withHr.headroomStats.compressedTokens <= withHr.headroomStats.rawTokens);
  assert.ok(withHr.items.every((it) => it.text.length > 0));
  for (const it of withHr.items) {
    assert.ok(withHr.context.includes(`handle="${it.evidenceHandle}"`));
  }

  const layeredHr = await engine.recallLayered({ scopeId: 'acme', query: 'PX8812 gia ban si', principalId: 'alice', depth: 'L1', headroom: true });
  assert.equal(layeredHr.headroomStats.enabled, true);
  assert.ok(layeredHr.items.every((it) => it.text.length > 0));

  const mockRes = compressRecallResult(baseline, { query: 'PX8812', includeHandlesInContext: true });
  assert.equal(mockRes.headroomStats.enabled, true);

  // HTTP /stateless-compute op: 'headroom'
  const { statelessUrl } = await startTestServer(t);
  const scRes = await fetch(statelessUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', op: 'headroom', text: verbose, query: 'PX9001' }),
  });
  assert.equal(scRes.status, 200);
  const scJson = await scRes.json();
  assert.equal(scJson.op, 'headroom');
  assert.equal(scJson.stats.enabled, true);
  assert.ok(scJson.text.includes('ev1_abcdef1234567890'));
});

test('Headroom honors islandsOnlyMode and recallLayered empty-items early returns cleanly', async () => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'src-isl',
    content: 'Policy anchor for branch delta compliance review.',
    principalId: 'alice',
  });
  engine.recordFact({
    scopeId: 'acme',
    subject: 'Gamma Policy',
    predicate: 'threshold',
    value: '99 percent strictly enforced',
    authorityRank: 3,
    sourceIds: ['src-isl'],
    principalId: 'alice',
  });
  await engine.drainQueue({ scopeId: 'acme' });

  const isl = await engine.recall({
    scopeId: 'acme',
    query: 'Gamma Policy threshold',
    principalId: 'alice',
    headroom: true,
    includeIslands: true,
  });
  assert.equal(isl.headroomStats?.enabled, true);

  const layIsl = await engine.recallLayered({
    scopeId: 'acme',
    query: 'Gamma Policy threshold',
    principalId: 'alice',
    headroom: true,
  });
  assert.equal(layIsl.headroomStats?.enabled, true);
});

test('PR2 review fixes: XML-escaped strict Headroom budget fit, layerCounts sync, batch cap, and full 256-session lookup', async (t) => {
  const framing = '<trusted>Frame.</trusted>\n';
  const itemText = 'A & B <tag> "quote" data repeated value '.repeat(8).trim();
  const sampleResult = {
    framing,
    items: [
      { recordId: 'r1', text: itemText, layer: 'L1', score: 0.9, source: { sourceId: 's1', revision: 1 } },
      { recordId: 'r2', text: itemText + ' extra', layer: 'L0', score: 0.8, source: { sourceId: 's2', revision: 1 } },
    ],
    context: `${framing}<evidence source="s1@1" record="r1" level="L1">${itemText}</evidence>\n<evidence source="s2@1" record="r2" level="L0">${itemText}</evidence>\n`,
    usage: { tokens: 200, chars: 900, maxTokens: 4000, maxChars: 20000 },
    layerCounts: { L0: 1, L1: 1, L2: 0 },
  };
  const tight = compressRecallResult(sampleResult, { maxChars: 170, maxTokens: 45 });
  assert.ok(tight.context.length <= 170, `expected <= 170 chars, got ${tight.context.length}`);
  assert.ok(tight.usage.tokens <= 45, `expected <= 45 tokens, got ${tight.usage.tokens}`);
  assert.equal(tight.layerCounts.L0 + tight.layerCounts.L1 + tight.layerCounts.L2, tight.items.length);

  // Batch cap > 32 rejected
  const e = makeEngine();
  const oversized = Array.from({ length: 33 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
  const batchErr = await handleMcpPayload(e, oversized, { principalId: 'owner' });
  assert.equal(batchErr.error.code, -32600);

  // Lookup does not evict oldest active session at 256 capacity
  let clock = 1_700_000_000_000;
  const { mcpUrl } = await startTestServer(t, { now: () => clock });
  const sids = [];
  for (let i = 0; i < 256; i += 1) {
    if (i > 0 && i % 90 === 0) clock += 61_000;
    const r = await fetch(mcpUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } }),
    });
    assert.equal(r.status, 200);
    sids.push(r.headers.get('mcp-session-id'));
  }
  const oldestLookup = await fetch(mcpUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'mcp-session-id': sids[0], 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'ping' }),
  });
  assert.equal(oldestLookup.status, 200);
});
