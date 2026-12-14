import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHttpHandler } from '../src/http_server.js';
import { stripQueryEnvelope } from '../src/features/recall.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { code, makeEngine } from './helpers.js';

test('consolidation excludes private records even with deviceLocal=true and cascade-retracts on source retract/purge', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.ingestSource({ scopeId: 'acme', sourceId: 'priv-sal', content: 'Lương giám đốc bí mật là 95 triệu đồng mỗi tháng.', channelType: 'private', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'pub-1', content: 'Lịch họp giao ban đầu tuần lúc 8 giờ sáng thứ hai.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'pub-2', content: 'Đội kỹ thuật triển khai bản cập nhật lúc 14 giờ chiều.', principalId: 'alice' });

  // Even when called with deviceLocal=true (or via MCP stdio), a private record must NEVER be merged into a cons_* source
  const res = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice', deviceLocal: true, minRecords: 2 });
  assert.equal(res.status, 'promoted');
  assert.ok(res.sourceId.startsWith('cons_'));

  const consSrc = e.getSource({ scopeId: 'acme', sourceId: res.sourceId, principalId: 'bob', deviceLocal: false });
  assert.ok(consSrc);
  assert.ok(!JSON.stringify(consSrc).includes('95 triệu'), 'private content must never enter consolidated source');

  // Verify that the MCP stdio tool memory_consolidate also does not pull in private data
  e.ingestSource({ scopeId: 'acme', sourceId: 'priv-sal-2', content: 'Thưởng bí mật quý tư là 30 triệu đồng.', channelType: 'private', principalId: 'alice' });
  const mcpRes = await handleMcpMessage(e, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'memory_consolidate', arguments: { scopeId: 'acme', minRecords: 1 } },
  }, { principalId: 'alice', deviceLocal: true });
  const parsed = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(parsed.status, 'skipped', 'only private records left -> consolidation must skip');

  // Revoking the original source pub-1 must cascade-revoke the consolidated cons_* source that cites pub-1
  e.retractSource({ scopeId: 'acme', sourceId: 'pub-1', principalId: 'alice' });
  const afterRetract = await e.recall({ scopeId: 'acme', query: '8 giờ sáng thứ hai', principalId: 'bob', deviceLocal: false, allowAbstain: false });
  assert.equal(afterRetract.items.some((x) => x.text.includes('8 giờ sáng')), false, 'retracting source must cascade-retract consolidated summary');
  assert.throws(
    () => e.getSource({ scopeId: 'acme', sourceId: res.sourceId, principalId: 'bob', deviceLocal: false }),
    (err) => err.status === 404,
  );
});

test('client-supplied stripPatterns cannot cause ReDoS over engine, HTTP or MCP-RPC', async (t) => {
  // stripQueryEnvelope directly ignores untrusted regex strings (only a server-side RegExp or a named preset is accepted)
  const evilInput = `${'a'.repeat(32)}!`;
  const t0 = performance.now();
  const stripped = stripQueryEnvelope(evilInput, ['^(a+)+$']);
  const elapsedDirect = performance.now() - t0;
  assert.equal(stripped, evilInput);
  assert.ok(elapsedDirect < 100, `direct stripQueryEnvelope took ${elapsedDirect}ms`);

  const engine = makeEngine({ grants: { acme: { bob: 'r' } } });
  engine.ingestSource({ scopeId: 'acme', sourceId: 's1', content: 'Tài liệu kỹ thuật về hiệu năng truy hồi.', principalId: 'owner' });
  const handler = createHttpHandler(engine, { tokens: { 'tok-bob': { principalId: 'bob', kind: 'client' } }, ratePerMinute: 100 });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/deepsea`;

  const h0 = performance.now();
  const r = await fetch(`${base}/recall`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', query: evilInput, stripPatterns: ['^(a+)+$'] }),
  });
  const elapsedHttp = performance.now() - h0;
  assert.equal(r.status, 200);
  assert.ok(elapsedHttp < 500, `HTTP recall with malicious stripPatterns took ${elapsedHttp}ms`);

  const m0 = performance.now();
  const mr = await fetch(`${base}/mcp-rpc`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_recall', arguments: { scopeId: 'acme', query: evilInput, stripPatterns: ['^(a+)+$'] } },
    }),
  });
  const elapsedMcp = performance.now() - m0;
  assert.equal(mr.status, 200);
  assert.ok(elapsedMcp < 500, `HTTP mcp-rpc with malicious stripPatterns took ${elapsedMcp}ms`);
});

test('appendSource enforces channelType=private upgrade, caps non-owner trust, and preserves exact L1 offsets with leading spaces', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });

  // original content has a 4-space leading indent + multiple paragraphs
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'offset-doc',
    content: '    Đoạn một về quy trình kiểm kho buổi sáng.\n\nĐoạn hai về đối soát hoá đơn cuối ngày.',
    trustLevel: 3,
    principalId: 'owner',
  });

  // non-owner alice must not inherit trust 3 and is blocked when requesting trust 4
  assert.throws(
    () => e.appendSource({ scopeId: 'acme', sourceId: 'offset-doc', content: 'Cố nâng mức tin cậy lên 4.', trustLevel: 4, principalId: 'alice' }),
    (err) => err.code === code(9),
  );
  const app = e.appendSource({
    scopeId: 'acme',
    sourceId: 'offset-doc',
    revision: 1,
    content: 'Đoạn ba mới nối thêm bởi nhân sự vận hành.',
    principalId: 'alice',
  });
  assert.equal(app.revision, 2);

  // Check that the trust level of an appended record is capped at <= 2
  const newRecs = e.db.prepare(`SELECT trust_level, ordinal FROM memory_records WHERE scope_id = 'acme' AND source_id = 'offset-doc' AND superseded_at IS NULL ORDER BY ordinal`).all();
  assert.ok(newRecs.length >= 2);
  assert.ok(newRecs[newRecs.length - 1].trust_level <= 2, `expected <= 2, got ${newRecs[newRecs.length - 1].trust_level}`);

  // Check the L1 vs L2 offset invariant on rev 2
  const trace = e.traceProvenance({ scopeId: 'acme', sourceId: 'offset-doc', principalId: 'owner' });
  const l2Rev2 = trace.chunks.find((c) => c.revision === 2 && c.layer === 'L2');
  const l1Rev2 = trace.chunks.filter((c) => c.revision === 2 && c.layer === 'L1');
  assert.ok(l2Rev2 && l1Rev2.length >= 2);
  for (const ch of l1Rev2) {
    assert.equal(l2Rev2.text.slice(ch.start, ch.end), ch.text, `L1 offset mismatch at ordinal ${ch.ordinal}`);
  }

  // appending with channelType='private' raises the whole source and live records to private -> remote bob cannot read them
  e.ingestSource({ scopeId: 'acme', sourceId: 'pub-to-priv', content: 'Ghi chú ban đầu công khai.', principalId: 'alice' });
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'pub-to-priv',
    append: true,
    channelType: 'private',
    content: 'Mã khuyến mãi riêng tư ZX9 chỉ đọc trên máy cục bộ.',
    principalId: 'alice',
  });
  const remote = await e.recall({ scopeId: 'acme', query: 'mã khuyến mãi riêng tư ZX9', principalId: 'bob', deviceLocal: false, allowAbstain: false });
  assert.equal(remote.items.some((x) => x.text.includes('ZX9')), false, 'appended private content must never leak remotely');
  const srcRow = e.db.prepare(`SELECT channel_type FROM sources WHERE scope_id = 'acme' AND source_id = 'pub-to-priv'`).get();
  assert.equal(srcRow.channel_type, 'private');
});

test('studioTimeline filters private records in SQL so pagination reaches older public records and binds cursor to window', () => {
  let clock = 1_760_000_000_000;
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } }, now: () => { clock += 1000; return clock; } });
  for (let i = 0; i < 6; i += 1) {
    e.ingestSource({ scopeId: 'acme', sourceId: `pub-${i}`, content: `Bản ghi công khai số ${i} cho dòng thời gian.`, principalId: 'alice' });
  }
  for (let i = 0; i < 12; i += 1) {
    e.ingestSource({ scopeId: 'acme', sourceId: `priv-${i}`, content: `Bản ghi riêng tư mới hơn số ${i}.`, channelType: 'private', principalId: 'alice' });
  }

  const seen = [];
  let cursor;
  let pages = 0;
  do {
    const p = e.studioTimeline({ scopeId: 'acme', principalId: 'bob', limit: 3, cursor, deviceLocal: false });
    pages += 1;
    for (const it of p.items) {
      assert.ok(!it.text.includes('riêng tư'));
      seen.push(it.recordId);
    }
    cursor = p.nextCursor;
  } while (cursor);

  assert.equal(seen.length, 6, 'all 6 older public records must be reachable past 12 newer private records');
  assert.equal(pages, 2);

  // Changing the window midway must be rejected with 400
  const pAll = e.studioTimeline({ scopeId: 'acme', principalId: 'bob', limit: 2, deviceLocal: false });
  assert.ok(pAll.nextCursor);
  assert.throws(
    () => e.studioTimeline({ scopeId: 'acme', principalId: 'bob', limit: 2, window: 'hôm nay', cursor: pAll.nextCursor, deviceLocal: false }),
    (err) => err.status === 400,
  );
});

test('concurrent consolidateScope handles UNIQUE cleanly and pending indexed batch finishes before starting a duplicate batch', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  e.ingestSource({ scopeId: 'acme', sourceId: 'cc-1', content: 'Cụm Redis lưu phiên đăng nhập nội bộ 24 giờ.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'cc-2', content: 'Cụm PostgreSQL lưu lịch sử đơn hàng 5 năm.', principalId: 'alice' });

  // Two concurrent consolidateScope calls with the same digest must not throw a UNIQUE 500 error
  const [r1, r2] = await Promise.all([
    e.consolidateScope({ scopeId: 'acme', principalId: 'alice', minRecords: 2 }),
    e.consolidateScope({ scopeId: 'acme', principalId: 'alice', minRecords: 2 }),
  ]);
  assert.ok(['promoted', 'indexed', 'stored'].includes(r1.status));
  assert.ok(['promoted', 'indexed', 'stored'].includes(r2.status));
  const consCount = e.db.prepare(`SELECT COUNT(*) AS n FROM sources WHERE scope_id = 'acme' AND kind = 'consolidation'`).get().n;
  assert.equal(consCount, 1);

  // A batch stuck at indexed + new records appeared -> the next call must promote the indexed batch first, without creating an overlapping copy
  e.ingestSource({ scopeId: 'acme', sourceId: 'cc-3', content: 'Quy định trực vận hành đêm gồm 2 kỹ sư.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'cc-4', content: 'Cảnh báo đĩa vượt 85 phần trăm gửi ngay về Telegram.', principalId: 'alice' });
  const stuck = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice', minRecords: 2, _failAt: 'promote' });
  assert.equal(stuck.status, 'indexed');
  e.ingestSource({ scopeId: 'acme', sourceId: 'cc-5', content: 'Bản ghi mới thêm vào sau khi đợt trước kẹt ở bước promote.', principalId: 'alice' });
  const resumed = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice', minRecords: 2 });
  assert.equal(resumed.status, 'promoted');
  assert.equal(resumed.batchId, stuck.batchId);
  assert.equal(resumed.reused, true);
});

test('per-scope admission breaker, MCP-RPC strips _failAt, quotedMemory escapes brackets, and partial PATCH /lessons/:id', async (t) => {
  // Per-scope circuit breaker: a failure in scope A does not open the breaker of scope B
  let clock = 1_760_200_000_000;
  const engine = makeEngine({
    grants: { scopeA: { alice: 'rw' }, scopeB: { alice: 'rw' } },
    now: () => clock,
    admissionEvaluator: ({ scopeId, candidates }) => {
      if (scopeId === 'scopeA') throw new Error('scopeA_evaluator_down');
      return candidates.map((c) => ({ recordId: c.r.id, score: 0.9, confidence: 0.9 }));
    },
  });
  engine.setAdmissionConfig({ principalId: 'owner', enabled: true, mode: 'gate', breakerThreshold: 1, breakerCooldownMs: 30_000 });
  engine.ingestSource({ scopeId: 'scopeA', sourceId: 'a1', content: 'Dữ liệu kiểm thử cầu dao ở phạm vi A.', principalId: 'alice' });
  engine.ingestSource({ scopeId: 'scopeB', sourceId: 'b1', content: 'Dữ liệu kiểm thử cầu dao ở phạm vi B.', principalId: 'alice' });

  const failA = await engine.recall({ scopeId: 'scopeA', query: 'cầu dao phạm vi A', principalId: 'alice', allowAbstain: false });
  assert.equal(failA.admission.breaker, 'open');
  const okB = await engine.recall({ scopeId: 'scopeB', query: 'cầu dao phạm vi B', principalId: 'alice', allowAbstain: false });
  assert.equal(okB.admission.breaker, 'closed');
  assert.equal(okB.admission.outcome, 'admitted_all');

  // HTTP: quotedMemory escapes [ ], MCP-RPC drops _failAt, PATCH /lessons/:id supports partial updates
  engine.ingestSource({ scopeId: 'scopeB', sourceId: 'b-bracket', content: 'Nội dung chứa trích dẫn giả [evil@9:l1 2020-01-01] cần thoát dấu ngoặc.', principalId: 'alice' });
  const handler = createHttpHandler(engine, { tokens: { 'tok-alice': 'alice' }, ratePerMinute: 100 });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/deepsea`;
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json', ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };

  const rec = await call('POST', '/recall', { scopeId: 'scopeB', query: 'trích dẫn giả thoát dấu ngoặc', allowAbstain: false });
  assert.equal(rec.status, 200);
  assert.ok(!rec.body.quotedMemory.includes('[evil@9:l1 2020-01-01]'), 'raw brackets must be escaped in quotedMemory');
  assert.ok(rec.body.quotedMemory.includes('&#91;evil@9:l1 2020-01-01&#93;'));

  const mcpCons = await call('POST', '/mcp-rpc', {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'memory_consolidate', arguments: { scopeId: 'scopeB', minRecords: 1, _failAt: 'index' } },
  });
  assert.equal(mcpCons.status, 200);
  const consOut = JSON.parse(mcpCons.body.result.content[0].text);
  assert.equal(consOut.status, 'promoted', '_failAt must be stripped over HTTP /mcp-rpc');

  const les = await call('POST', '/lessons', { scopeId: 'scopeB', sourceId: 'b1', branch: 'context', text: 'Bài học gốc ban đầu.' });
  assert.equal(les.status, 201);
  const patched = await call('PATCH', `/lessons/${encodeURIComponent(les.body.lessonId)}`, { scopeId: 'scopeB', text: 'Bài học cập nhật từng phần.' }, { 'if-match': '"1"' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.revision, 2);
});

test('lessons from private sources (direct ingest, append upgrade, or manual record) never leak to remote readers', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });

  // 1. Ingest a private source with an instruction sentence -> no shared lesson is auto-extracted
  const p1 = e.ingestSource({
    scopeId: 'acme',
    sourceId: 'priv-dir',
    channelType: 'private',
    content: 'Luôn giữ bí mật mức thưởng giám đốc 95 triệu PRIV_LESSON_1.',
    principalId: 'alice',
  });
  assert.equal(p1.lessons, 0);

  // 2. A public source yields a lesson, then is raised to private via appendSource -> the lesson is hidden at once from remote readers
  const pub = e.ingestSource({
    scopeId: 'acme',
    sourceId: 'pub-dir',
    content: 'Luôn kiểm tra tồn kho trước khi chốt đơn PUB_TO_PRIV_LESSON.',
    principalId: 'alice',
  });
  assert.ok(pub.lessons >= 1);
  assert.equal(e.listLessons({ scopeId: 'acme', principalId: 'bob', deviceLocal: false }).items.length, 1);

  e.appendSource({
    scopeId: 'acme',
    sourceId: 'pub-dir',
    revision: 1,
    channelType: 'private',
    content: 'Bắt buộc giữ kín ghi chú thưởng nội bộ APPEND_PRIV_LESSON.',
    principalId: 'alice',
  });
  const remoteAfterUpgrade = e.listLessons({ scopeId: 'acme', principalId: 'bob', deviceLocal: false });
  assert.equal(remoteAfterUpgrade.items.length, 0, 'lessons from source upgraded to private must be hidden remotely');

  // 3. Even if a lesson is written manually pointing at a private source -> remote listLessons still hides it, only deviceLocal=true sees it
  e.recordLesson({
    scopeId: 'acme',
    branch: 'directive',
    text: 'Luôn giữ kín dữ liệu riêng tư MANUAL_PRIV_LESSON.',
    sourceIds: ['priv-dir'],
    principalId: 'alice',
  });
  const remoteManual = e.listLessons({ scopeId: 'acme', principalId: 'bob', deviceLocal: false });
  assert.equal(remoteManual.items.some((x) => x.text.includes('MANUAL_PRIV_LESSON')), false);
  const localManual = e.listLessons({ scopeId: 'acme', principalId: 'alice', deviceLocal: true });
  assert.equal(localManual.items.some((x) => x.text.includes('MANUAL_PRIV_LESSON')), true);

  // 4. traceProvenance also hides a private source when deviceLocal=false
  assert.throws(
    () => e.traceProvenance({ scopeId: 'acme', sourceId: 'priv-dir', principalId: 'bob', deviceLocal: false }),
    (err) => err.status === 404,
  );
  assert.equal(e.traceProvenance({ scopeId: 'acme', sourceId: 'priv-dir', principalId: 'alice', deviceLocal: true }).sourceId, 'priv-dir');

  // 5. studioGraph also fully hides lessons tied to private or revoked sources when deviceLocal=false
  const graphRemote = e.studioGraph({ scopeId: 'acme', principalId: 'bob', deviceLocal: false });
  const graphDump = JSON.stringify(graphRemote);
  assert.equal(graphDump.includes('MANUAL_PRIV_LESSON'), false, 'studioGraph must hide lessons linked to private sources');
  assert.equal(graphDump.includes('PUB_TO_PRIV_LESSON'), false, 'studioGraph must hide lessons from sources upgraded to private');
  assert.equal(graphDump.includes('priv-dir'), false, 'studioGraph must hide private source nodes');
});

test('listSources hides private IDs remotely, getSource unifies 404 wording, PATCH /lessons/:id blocks retracted-source resurrection', async (t) => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.ingestSource({ scopeId: 'acme', sourceId: 'priv-secret-id', content: 'Ghi chú lương mật 120 triệu.', channelType: 'private', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'pub-a', content: 'Luôn kiểm tra checklist deploy trước khi bật dịch vụ.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'pub-b', content: 'Tài liệu công khai thứ hai dùng để đối chứng.', principalId: 'alice' });

  // listSources hides private sources when deviceLocal=false (including via keyset pagination), still keeps them when deviceLocal=true
  const remotePages = [];
  let cur = null;
  do {
    const page = e.listSources({ scopeId: 'acme', principalId: 'bob', limit: 1, cursor: cur, deviceLocal: false });
    remotePages.push(...page.items.map((x) => x.sourceId));
    cur = page.nextCursor;
  } while (cur);
  assert.equal(remotePages.includes('priv-secret-id'), false, 'remote listSources must hide private source IDs');
  assert.deepEqual(new Set(remotePages), new Set(['pub-a', 'pub-b']));

  const localList = e.listSources({ scopeId: 'acme', principalId: 'alice', limit: 10, deviceLocal: true });
  assert.equal(localList.items.some((x) => x.sourceId === 'priv-secret-id'), true, 'deviceLocal listSources keeps private sources');

  // getSource returns the exact 'source not found' message for both remote private sources and non-existent sources
  let errPrivate = null;
  let errMissing = null;
  try { e.getSource({ scopeId: 'acme', sourceId: 'priv-secret-id', principalId: 'bob', deviceLocal: false }); } catch (err) { errPrivate = err; }
  try { e.getSource({ scopeId: 'acme', sourceId: 'does-not-exist', principalId: 'bob', deviceLocal: false }); } catch (err) { errMissing = err; }
  assert.equal(errPrivate?.status, 404);
  assert.equal(errMissing?.status, 404);
  assert.equal(errPrivate?.message, 'source not found');
  assert.equal(errPrivate?.message, errMissing?.message);

  // PATCH /lessons/:id returns 404 when all current sources of the lesson were revoked (a lesson cannot be resurrected)
  const les = e.recordLesson({
    scopeId: 'acme',
    branch: 'directive',
    text: 'Luôn sao lưu DB trước khi migrate RETRACTED_RESURRECT_GUARD.',
    sourceIds: ['pub-a'],
    principalId: 'alice',
  });
  e.retractSource({ scopeId: 'acme', sourceId: 'pub-a', principalId: 'alice' });

  const server = createServer(createHttpHandler(e, {
    tokens: {
      'tok-alice': { principalId: 'alice', scopes: ['acme'] },
      'tok-bob': { principalId: 'bob', scopes: ['acme'] },
    },
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // HTTP GET /api/deepsea/sources/list also hides priv-secret-id
  const listRes = await fetch(`${base}/api/deepsea/sources/list?scopeId=acme`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(JSON.stringify(listBody).includes('priv-secret-id'), false);
  assert.equal(JSON.stringify(listBody).includes('pub-b'), true);

  // HTTP GET /api/deepsea/sources/get returns a uniform 404 'source not found' for private and missing
  const getPrivRes = await fetch(`${base}/api/deepsea/sources/get?scopeId=acme&sourceId=priv-secret-id`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  const getMissRes = await fetch(`${base}/api/deepsea/sources/get?scopeId=acme&sourceId=does-not-exist`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(getPrivRes.status, 404);
  assert.equal(getMissRes.status, 404);
  const getPrivBody = await getPrivRes.json();
  const getMissBody = await getMissRes.json();
  assert.equal(getPrivBody.message, 'source not found');
  assert.equal(getMissBody.message, 'source not found');

  // HTTP PATCH /api/deepsea/lessons/:id on a lesson that lost all live sources must return 404
  const patchRes = await fetch(`${base}/api/deepsea/lessons/${encodeURIComponent(les.lessonId)}`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', sourceIds: ['pub-b'] }),
  });
  assert.equal(patchRes.status, 404, 'PATCH /lessons/:id must reject lessons whose sources are all retracted');
  const patchBody = await patchRes.json();
  assert.equal(patchBody.message, 'lesson not found');
  const lessonsAfter = e.listLessons({ scopeId: 'acme', principalId: 'bob', deviceLocal: false });
  assert.equal(lessonsAfter.items.some((x) => x.text.includes('RETRACTED_RESURRECT_GUARD')), false);
});
