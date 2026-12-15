import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHttpHandler } from '../src/http_server.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { createHttpEngineAdapter } from '../src/http_bridge.js';
import {
  extractCompressionProbes,
  evaluateCompressionProbes,
  PROBE_KINDS,
} from '../src/features/compression_probes.js';
import { makeEngine } from './helpers.js';

test('compression_probes extracts all 5 probe kinds, enforces numeric boundaries, and scores lossless vs lossy compression', () => {
  assert.deepEqual(PROBE_KINDS, ['dates', 'numbers', 'identifiers', 'decisions', 'entities']);

  const original = [
    'On 2026-12-15 (Q4 2026), team Alpha Core approved release v2.4.1 for ticket OPS-412.',
    'Budget cap is 1,250,000 VND with SLA 99.9% and port 8792 at /app/config/service.json (handle ev1_abcd1234efgh5678, [doc-policy@3]).',
    'Quyết định: bắt buộc chạy kiểm thử đầy đủ trước khi triển khai production.',
    'Helper recallLayered uses headroom_ratio=12 and MUST NOT skip ACL checks.',
  ].join('\n');

  const extracted = extractCompressionProbes(original, { maxProbes: 24 });
  assert.ok(extracted.probes.length >= 8);
  assert.ok(extracted.countsByKind.dates >= 2);
  assert.ok(extracted.countsByKind.numbers >= 2);
  assert.ok(extracted.countsByKind.identifiers >= 3);
  assert.ok(extracted.countsByKind.decisions >= 1);
  assert.ok(extracted.countsByKind.entities >= 1);

  const lossless = evaluateCompressionProbes(original, original);
  assert.equal(lossless.retentionScore, 1);
  assert.equal(lossless.missing.length, 0);
  assert.equal(lossless.compressionRatio, 1);

  const lossy = evaluateCompressionProbes(
    original,
    'On 2026-12-15 team Alpha Core shipped OPS-412 with handle ev1_abcd1234efgh5678 and MUST NOT skip ACL checks.',
  );
  assert.ok(lossy.preservedCount >= 3);
  assert.ok(lossy.missing.length >= 2);
  assert.ok(lossy.retentionScore > 0 && lossy.retentionScore < 1);
  assert.ok(lossy.compressionRatio < 0.6);

  // Verify %, VNĐ, tỷ, and Vietnamese accented proper names extract & evaluate accurately
  const vnText = 'Chi nhánh Đà Nẵng và Cần Thơ chốt SLA 99.9%, ngân sách 500 VNĐ và doanh thu 10 tỷ tại cổng 8792.';
  const vnExt = extractCompressionProbes(vnText, { maxProbes: 24 });
  assert.ok(vnExt.probes.some((p) => p.kind === 'numbers' && p.value === '99.9%'));
  assert.ok(vnExt.probes.some((p) => p.kind === 'numbers' && p.value === '500 VNĐ'));
  assert.ok(vnExt.probes.some((p) => p.kind === 'numbers' && p.value === '10 tỷ'));
  assert.ok(vnExt.probes.some((p) => p.kind === 'numbers' && p.value === '8792'));
  assert.ok(vnExt.probes.some((p) => p.kind === 'entities' && p.value === 'Đà Nẵng'));
  assert.ok(vnExt.probes.some((p) => p.kind === 'entities' && p.value === 'Cần Thơ'));
  const vnEval = evaluateCompressionProbes(vnText, 'Đà Nẵng và Cần Thơ giữ SLA 99.9%, 500 VNĐ, 10 tỷ, cổng 8792.');
  assert.equal(vnEval.byKind.numbers.score, 1);
  assert.equal(vnEval.byKind.entities.score, 1);

  // Numeric boundary safety: 1200, 120,000, and 1,120 must NOT satisfy probe 120; sentence period MUST match
  const boundary = evaluateCompressionProbes('Limit is 120 items.', 'Limit is 1200 items, 120,000 cap, 1,120 min.');
  assert.equal(boundary.preservedCount, 0);
  assert.equal(boundary.retentionScore, 0);
  const periodOk = evaluateCompressionProbes('Port 8792 open.', 'Port is 8792.');
  assert.equal(periodOk.preservedCount, 1);
  assert.equal(periodOk.retentionScore, 1);

  // Decision polarity/negation guard: dropping NOT / không must FAIL preservation
  const negDropEn = evaluateCompressionProbes('Policy: MUST NOT skip ACL checks.', 'Policy: MUST skip ACL checks.');
  assert.equal(negDropEn.byKind.decisions.preserved, 0);
  const negDropVi = evaluateCompressionProbes('Chốt không được mở cổng công khai.', 'Chốt được mở cổng công khai.');
  assert.equal(negDropVi.byKind.decisions.preserved, 0);

  // Empty text returns retentionScore 1 cleanly
  const empty = evaluateCompressionProbes('', '');
  assert.equal(empty.totalProbes, 0);
  assert.equal(empty.retentionScore, 1);

  assert.throws(
    () => extractCompressionProbes('hello', { maxProbes: 0 }),
    (err) => err.code === 'INVALID_REQUEST' && err.status === 400,
  );
});

test('recallLayered withProbes works with and without headroom, on abstention/islandsOnly, and via HTTP + MCP', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  const handler = createHttpHandler(engine, {
    tokens: { 'tok-alice': { principalId: 'alice', kind: 'internal' } },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Abstention branch with withProbes=true
  const abst = await engine.recallLayered({
    scopeId: 'acme',
    query: 'completely nonexistent quantum widget zzz999',
    principalId: 'alice',
    withProbes: true,
  });
  assert.equal(abst.abstained, true);
  assert.equal(abst.compressionProbes.totalProbes, 0);
  assert.equal(abst.compressionProbes.retentionScore, 1);

  // 2. Islands-only branch with withProbes=true
  engine.recordFact({
    scopeId: 'acme',
    subject: 'Enterprise SLA',
    predicate: 'response_minutes',
    value: '15 minutes as of 2026-12-15',
    principalId: 'alice',
  });
  const isl = await engine.recallLayered({
    scopeId: 'acme',
    query: 'Enterprise SLA response_minutes',
    principalId: 'alice',
    withProbes: true,
  });
  assert.equal(isl.items.length, 0);
  assert.ok(isl.verifiedFacts.length >= 1);
  assert.ok(isl.compressionProbes);
  assert.ok(isl.compressionProbes.retentionScore >= 0.5);

  // 3. Normal layered recall + headroom + withProbes
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'release-plan-2026',
    kind: 'doc',
    content: [
      'Release Plan 2026-12-20 for Phoenix Gateway v3.2.0 (ticket REL-778).',
      'Quyết định: bắt buộc bật TLS 1.3 trên cổng 8792 và không được mở 0.0.0.0.',
      'Extra background filler sentence one describing routine historical context without metrics.',
      'Extra background filler sentence two describing routine historical context without metrics.',
      'Extra background filler sentence three describing routine historical context without metrics.',
    ].join(' '),
    principalId: 'alice',
  });
  await engine.drainQueue({ scopeId: 'acme', principalId: 'alice' });

  const layered = await engine.recallLayered({
    scopeId: 'acme',
    query: 'Phoenix Gateway v3.2.0 REL-778 8792 TLS',
    depth: 'auto',
    headroom: { targetRatio: 0.65 },
    withProbes: true,
    principalId: 'alice',
  });
  assert.ok(layered.items.length >= 1);
  assert.ok(layered.compressionProbes);
  assert.ok(layered.compressionProbes.totalProbes >= 3);
  assert.ok(layered.compressionProbes.retentionScore > 0);
  const withoutProbes = await engine.recallLayered({
    scopeId: 'acme',
    query: 'Phoenix Gateway v3.2.0 REL-778 8792 TLS',
    depth: 'auto',
    principalId: 'alice',
  });
  assert.equal(withoutProbes.compressionProbes, undefined);

  // 4. MCP memory_recall_layered with withProbes=true over HTTP bridge
  const bridge = createHttpEngineAdapter({ baseUrl, getToken: () => 'tok-alice', defaultScope: 'acme' });
  const mcpRes = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'memory_recall_layered',
      arguments: { scopeId: 'acme', query: 'Phoenix Gateway REL-778 8792', headroom: true, withProbes: true },
    },
  }, { principalId: 'alice' });
  assert.equal(mcpRes.result.isError, false);
  const parsed = JSON.parse(mcpRes.result.content[0].text);
  assert.ok(parsed.compressionProbes);
  assert.ok(parsed.compressionProbes.totalProbes >= 2);

  // 5. HTTP POST /stateless-compute op: 'compressionProbes'
  const scRes = await fetch(`${baseUrl}/api/deepsea/stateless-compute`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({
      scopeId: 'acme',
      op: 'compressionProbes',
      text: 'Approved REL-778 on 2026-12-20 with 500ms budget.',
      compressedText: 'Approved REL-778 on 2026-12-20.',
    }),
  });
  assert.equal(scRes.status, 200);
  const scBody = await scRes.json();
  assert.equal(scBody.op, 'compressionProbes');
  assert.ok(scBody.totalProbes >= 3);
  assert.ok(scBody.preservedCount >= 2);
  assert.ok(scBody.missing.some((m) => m.value.includes('500ms')));

  const badSc = await fetch(`${baseUrl}/api/deepsea/stateless-compute`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', op: 'compressionProbes', text: 'abc' }),
  });
  assert.equal(badSc.status, 400);
});

test('listLessons computes recurrence telemetry, preserves default cursor pagination, and supports recurrence sorting/filtering via Engine, HTTP, and MCP', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
    },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const sid of ['s1', 's2', 's3', 's4']) {
    engine.ingestSource({
      scopeId: 'acme',
      sourceId: sid,
      kind: 'note',
      content: `Operational postmortem source ${sid} documenting concrete deployment steps.`,
      principalId: 'alice',
      extractLessons: false,
    });
  }

  // L1: 1 source, 0 still_failing -> recurrence 1 (no escalation)
  const l1 = engine.recordLesson({
    scopeId: 'acme',
    branch: 'preference',
    text: 'Prefer concise checklists for routine release notes.',
    sourceIds: ['s1'],
    principalId: 'alice',
  });
  engine.recordLessonOutcome({ scopeId: 'acme', lessonId: l1.lessonId, outcome: 'improved', principalId: 'alice' });

  // L2: 3 sources, 0 still_failing -> recurrence 3 (needsEscalation = true at threshold 3)
  const l2 = engine.recordLesson({
    scopeId: 'acme',
    branch: 'directive',
    text: 'Always verify TLS certificate expiry before reload.',
    sourceIds: ['s1', 's2', 's3'],
    principalId: 'alice',
  });

  // L3: 2 sources + 2 still_failing -> recurrence 4 (highest recurrence)
  const l3 = engine.recordLesson({
    scopeId: 'acme',
    branch: 'correction',
    text: 'Never run concurrent heavy builds on ARM64 workers.',
    sourceIds: ['s2', 's4'],
    principalId: 'alice',
  });
  engine.recordLessonOutcome({ scopeId: 'acme', lessonId: l3.lessonId, outcome: 'applied', principalId: 'alice' });
  engine.recordLessonOutcome({ scopeId: 'acme', lessonId: l3.lessonId, outcome: 'still_failing', principalId: 'alice' });
  engine.recordLessonOutcome({ scopeId: 'acme', lessonId: l3.lessonId, outcome: 'still_failing', principalId: 'alice' });

  // Default keyset pagination still works and carries telemetry fields
  const page1 = engine.listLessons({ scopeId: 'acme', limit: 2, principalId: 'alice' });
  assert.equal(page1.items.length, 2);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);
  for (const item of page1.items) {
    assert.equal(typeof item.sourceCount, 'number');
    assert.equal(typeof item.recurrenceCount, 'number');
    assert.equal(typeof item.needsEscalation, 'boolean');
    assert.equal(typeof item.outcomeCounts.still_failing, 'number');
  }
  const page2 = engine.listLessons({ scopeId: 'acme', limit: 2, cursor: page1.nextCursor, principalId: 'alice' });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.hasMore, false);

  // Sort by recurrence descending
  const byRec = engine.listLessons({ scopeId: 'acme', sortBy: 'recurrence', principalId: 'alice' });
  assert.deepEqual(byRec.items.map((i) => i.lessonId), [l3.lessonId, l2.lessonId, l1.lessonId]);
  assert.equal(byRec.items[0].recurrenceCount, 4);
  assert.deepEqual(byRec.items[0].outcomeCounts, { applied: 1, improved: 0, still_failing: 2 });
  assert.equal(byRec.items[0].needsEscalation, true);
  assert.equal(byRec.items[1].recurrenceCount, 3);
  assert.equal(byRec.items[1].needsEscalation, true);
  assert.equal(byRec.items[2].recurrenceCount, 1);
  assert.equal(byRec.items[2].needsEscalation, false);

  // Filter needsEscalationOnly + custom escalationThreshold=4
  const escOnly = engine.listLessons({
    scopeId: 'acme',
    needsEscalationOnly: true,
    escalationThreshold: 4,
    principalId: 'alice',
  });
  assert.deepEqual(escOnly.items.map((i) => i.lessonId), [l3.lessonId]);

  // Cursor rejected in recurrence mode
  assert.throws(
    () => engine.listLessons({ scopeId: 'acme', sortBy: 'recurrence', cursor: page1.nextCursor, principalId: 'alice' }),
    (err) => err.code === 'INVALID_REQUEST' && err.status === 400,
  );

  // HTTP GET /lessons/list with recurrence query params
  const httpRes = await fetch(`${baseUrl}/api/deepsea/lessons/list?scopeId=acme&sortBy=recurrence&needsEscalationOnly=true&minRecurrence=3`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(httpRes.status, 200);
  const httpBody = await httpRes.json();
  assert.deepEqual(httpBody.items.map((i) => i.lessonId), [l3.lessonId, l2.lessonId]);

  // MCP memory_lesson_list over HTTP bridge
  const bridge = createHttpEngineAdapter({ baseUrl, getToken: () => 'tok-bob', defaultScope: 'acme' });
  const mcpList = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'memory_lesson_list',
      arguments: { scopeId: 'acme', sortBy: 'recurrence', minRecurrence: 4 },
    },
  }, { principalId: 'bob' });
  assert.equal(mcpList.result.isError, false);
  const mcpItems = JSON.parse(mcpList.result.content[0].text).items;
  assert.deepEqual(mcpItems.map((i) => i.lessonId), [l3.lessonId]);

  // Empty query params do not cause 400; invalid minRecurrence=abc returns 400
  const emptyParamsRes = await fetch(`${baseUrl}/api/deepsea/lessons/list?scopeId=acme&sortBy=&escalationThreshold=`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(emptyParamsRes.status, 200);
  const badMinRes = await fetch(`${baseUrl}/api/deepsea/lessons/list?scopeId=acme&minRecurrence=abc`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(badMinRes.status, 400);

  // Retracting one of l2's 3 sources drops its active sourceCount from 3 -> 2 and clears needsEscalation
  engine.retractSource({ scopeId: 'acme', sourceId: 's3', principalId: 'alice' });
  const afterRetract = engine.listLessons({ scopeId: 'acme', sortBy: 'recurrence', principalId: 'alice' });
  const l2Item = afterRetract.items.find((i) => i.lessonId === l2.lessonId);
  assert.equal(l2Item.sourceCount, 2);
  assert.equal(l2Item.recurrenceCount, 2);
  assert.equal(l2Item.needsEscalation, false);

  // Private-channel lesson stays hidden in recurrence mode via HTTP & MCP even if caller injects deviceLocal:true
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'priv-s1',
    kind: 'note',
    channelType: 'private',
    content: 'Private laptop runbook source.',
    principalId: 'alice',
    extractLessons: false,
  });
  const lPriv = engine.recordLesson({
    scopeId: 'acme',
    branch: 'directive',
    text: 'Never sync private laptop scratch notes.',
    sourceIds: ['priv-s1'],
    principalId: 'alice',
  });
  const privMcpRec = await handleMcpMessage(engine, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'memory_lesson_list', arguments: { scopeId: 'acme', sortBy: 'recurrence', deviceLocal: true } },
  }, { principalId: 'alice', deviceLocal: false });
  assert.equal(privMcpRec.result.isError, false);
  const privMcpIds = JSON.parse(privMcpRec.result.content[0].text).items.map((i) => i.lessonId);
  assert.equal(privMcpIds.includes(lPriv.lessonId), false);
});
