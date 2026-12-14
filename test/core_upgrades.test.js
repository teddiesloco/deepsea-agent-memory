// Comprehensive tests for 5 groups of core upgrades to DeepSea Memory:
// 1. Signed evidence handles ev1_* & ACL / live-revision freshness check (openEvidence)
// 2. Incremental append that keeps old chunks & vectors intact (appendSource)
// 3. O(1) signed keyset pagination (listSources, listLessons, studioTimeline, listAudit)
// 4. Asymmetric read-side admission gate + fail-open breaker + envelope filter + multi-scope recall
// 5. Loss-proof 4-step consolidation (Digest -> Store -> Index -> Promote) + ACL-cache transaction fence
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHttpHandler } from '../src/http_server.js';
import { stripQueryEnvelope } from '../src/features/recall.js';
import { resolveEffectiveAdmission } from '../src/features/admission.js';
import { code, makeEngine } from './helpers.js';

async function withServer(handler, fn) {
  const srv = createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, { token, body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  try {
    return await fn(req);
  } finally {
    srv.close();
  }
}

test('Evidence handle ev1_*: recall & ask issue signed handles; openEvidence resolves with neighbor context and rejects tamper/ACL/retract/stale', async () => {
  const e = makeEngine();
  e.grantScope({ scopeId: 'acme', target: 'bob', mode: 'r', principalId: 'owner' });
  e.grantScope({ scopeId: 'hr', target: 'alice', mode: 'r', principalId: 'owner' });

  const body = [
    'Đoạn 0: Giới thiệu quy trình nhập kho miền Bắc cho mùa cao điểm.',
    'Đoạn 1: Quy định hạn mức giao hàng nhanh Hà Nội là 45 triệu đồng mỗi chuyến.',
    'Đoạn 2: Mọi chuyến vượt hạn mức phải có chữ ký duyệt của trưởng ca vận hành.',
  ].join('\n\n');

  e.ingestSource({ scopeId: 'acme', sourceId: 'doc-ops', content: body, principalId: 'owner' });
  await e.drainQueue({ scopeId: 'acme', principalId: 'owner' });

  const rec = await e.recall({ scopeId: 'acme', query: 'hạn mức giao hàng nhanh Hà Nội 45 triệu', principalId: 'bob' });
  assert.equal(rec.abstained, false);
  const hit = rec.items.find((x) => x.text.includes('45 triệu'));
  assert.ok(hit?.evidenceHandle?.startsWith('ev1_'), 'recall item carries signed ev1_ handle');

  // 1. Open resolved with 1 neighbor on each side
  const opened = e.openEvidence({ handle: hit.evidenceHandle, context: 1, principalId: 'bob' });
  assert.equal(opened.status, 'resolved');
  assert.equal(opened.sourceId, 'doc-ops');
  assert.equal(opened.revision, 1);
  assert.match(opened.text, /45 triệu/);
  assert.equal(opened.before.length, 1);
  assert.match(opened.before[0].text, /Giới thiệu quy trình/);
  assert.equal(opened.after.length, 1);
  assert.match(opened.after[0].text, /chữ ký duyệt/);

  // 2. Ask citations also carry evidenceHandle
  const asked = await e.ask({ scopeId: 'acme', question: 'Hạn mức giao hàng nhanh Hà Nội bao nhiêu?', principalId: 'bob' });
  assert.ok(asked.citations.length >= 1);
  assert.ok(asked.citations[0].evidenceHandle.startsWith('ev1_'));

  // 3. Tampered handle → 400 INVALID_REQUEST
  assert.throws(() => e.openEvidence({ handle: `${hit.evidenceHandle}x`, principalId: 'bob' }), (err) => err.status === 400);
  assert.throws(() => e.openEvidence({ handle: 'bad_handle', principalId: 'bob' }), (err) => err.status === 400);

  // 4. Cross-scope / revoked principal → 403 immediately (re-checked every open)
  e.revokeScope({ scopeId: 'acme', target: 'bob', principalId: 'owner' });
  assert.throws(() => e.openEvidence({ handle: hit.evidenceHandle, principalId: 'bob' }), (err) => err.code === code(4) && err.status === 403);
  e.grantScope({ scopeId: 'acme', target: 'bob', mode: 'r', principalId: 'owner' });

  // 5. Source revised → stale handle returns 409 EVIDENCE_STALE
  e.reviseSource({ scopeId: 'acme', sourceId: 'doc-ops', revision: 1, content: `${body}\n\nĐoạn 3: Bổ sung hạn mức Đà Nẵng 30 triệu.`, principalId: 'owner' });
  assert.throws(() => e.openEvidence({ handle: hit.evidenceHandle, principalId: 'bob' }), (err) => err.status === 409 && err.errorName === 'EVIDENCE_STALE');

  // 6. Retracted source → 404 NOT_FOUND
  e.retractSource({ scopeId: 'acme', sourceId: 'doc-ops', principalId: 'owner' });
  assert.throws(() => e.openEvidence({ handle: hit.evidenceHandle, principalId: 'bob' }), (err) => err.status === 404);
});

test('Incremental appendSource preserves earlier chunks & vectors while re-chunking only tail boundary', async () => {
  const e = makeEngine();
  const initial = [
    'Mục 1: Chính sách bảo hành máy chủ biên trong 24 tháng tại trung tâm Đà Nẵng.',
    'Mục 2: Quy trình sao lưu lạnh định kỳ vào lúc 02 giờ sáng hàng ngày.',
    'Mục 3: Ghi nhận nhật ký vận hành ca đầu tiên bình thường.',
  ].join('\n\n');

  const r1 = e.ingestSource({ scopeId: 'acme', sourceId: 'runlog-1', content: initial, principalId: 'alice' });
  assert.equal(r1.revision, 1);
  await e.drainQueue({ scopeId: 'acme', principalId: 'alice' });

  const oldRecs = e.db.prepare(`SELECT id, ordinal FROM memory_records WHERE scope_id = 'acme' AND source_id = 'runlog-1' AND superseded_at IS NULL ORDER BY ordinal`).all();
  assert.equal(oldRecs.length, 3);
  const keptId0 = oldRecs[0].id;
  const keptId1 = oldRecs[1].id;
  const tailOldId = oldRecs[2].id;

  const app = e.appendSource({
    scopeId: 'acme',
    sourceId: 'runlog-1',
    revision: 1,
    content: 'Mục 4: Phát hiện độ trễ tăng nhẹ ở cụm miền Nam lúc 04 giờ và đã chuyển hướng thành công.',
    principalId: 'alice',
  });
  assert.equal(app.status, 'appended');
  assert.equal(app.revision, 2);
  assert.equal(app.preservedChunks, 2);
  assert.equal(app.preservedRecords, 2);
  assert.equal(app.reusedVectors, 2, 'earlier 2 vectors reused without re-embedding');
  assert.ok(app.newRecords >= 1);

  // Earlier records still active with updated revision and valid vectors; old tail superseded
  const rec0 = e.db.prepare('SELECT revision, superseded_at FROM memory_records WHERE id = ?').get(keptId0);
  const rec1 = e.db.prepare('SELECT revision, superseded_at FROM memory_records WHERE id = ?').get(keptId1);
  const rec2 = e.db.prepare('SELECT superseded_at FROM memory_records WHERE id = ?').get(tailOldId);
  assert.equal(rec0.revision, 2);
  assert.equal(rec0.superseded_at, null);
  assert.equal(rec1.revision, 2);
  assert.equal(rec1.superseded_at, null);
  assert.ok(rec2.superseded_at !== null);

  // Both preserved and newly appended passages are recallable
  await e.drainQueue({ scopeId: 'acme', principalId: 'alice' });
  const qOld = await e.recall({ scopeId: 'acme', query: 'bảo hành máy chủ biên 24 tháng Đà Nẵng', principalId: 'alice' });
  const qNew = await e.recall({ scopeId: 'acme', query: 'độ trễ tăng nhẹ cụm miền Nam 04 giờ', principalId: 'alice' });
  assert.ok(qOld.items.some((x) => x.text.includes('24 tháng')));
  assert.ok(qNew.items.some((x) => x.text.includes('cụm miền Nam')));

  // CAS conflict rejected on stale revision
  assert.throws(() => e.appendSource({ scopeId: 'acme', sourceId: 'runlog-1', revision: 1, content: 'Mục 5: Thử ghi đè bản cũ.', principalId: 'alice' }),
    (err) => err.code === code(7) && err.status === 409);
});

test('Keyset cursor pagination walks listSources, listLessons, studioTimeline, and listAudit without duplicates or gaps', () => {
  let clock = 1_760_000_000_000;
  const e = makeEngine({ now: () => (clock += 1000) });

  for (let i = 1; i <= 5; i += 1) {
    e.ingestSource({
      scopeId: 'acme',
      sourceId: `src-${i}`,
      content: `Luôn luôn kiểm tra đơn hàng số DH-2026-00${i} trước khi xuất kho.`,
      principalId: 'owner',
    });
  }

  // Walk listSources in pages of 2
  const seenSrc = [];
  let cur = undefined;
  let pages = 0;
  do {
    const page = e.listSources({ scopeId: 'acme', principalId: 'owner', limit: 2, cursor: cur });
    for (const item of page.items) seenSrc.push(item.sourceId);
    cur = page.nextCursor;
    pages += 1;
    assert.ok(pages <= 5);
  } while (cur);
  assert.deepEqual(seenSrc, ['src-5', 'src-4', 'src-3', 'src-2', 'src-1']);

  // Walk listLessons in pages of 2
  const seenLes = [];
  cur = undefined;
  do {
    const page = e.listLessons({ scopeId: 'acme', principalId: 'owner', limit: 2, cursor: cur });
    for (const item of page.items) seenLes.push(item.lessonId);
    cur = page.nextCursor;
  } while (cur);
  assert.equal(seenLes.length, 5);
  assert.equal(new Set(seenLes).size, 5);

  // Walk studioTimeline in pages of 2
  const seenTl = [];
  cur = undefined;
  do {
    const page = e.studioTimeline({ scopeId: 'acme', principalId: 'owner', limit: 2, cursor: cur });
    for (const item of page.items) seenTl.push(item.recordId);
    cur = page.nextCursor;
  } while (cur);
  assert.equal(seenTl.length, 5);
  assert.equal(new Set(seenTl).size, 5);

  // Walk listAudit in pages of 3
  const seenAud = [];
  cur = undefined;
  do {
    const page = e.listAudit({ scopeId: 'acme', principalId: 'owner', limit: 3, cursor: cur });
    for (const item of page.items) seenAud.push(item.id);
    cur = page.nextCursor;
  } while (cur);
  assert.ok(seenAud.length >= 5);
  assert.equal(new Set(seenAud).size, seenAud.length);

  // Cross-scope or tampered cursor rejected with 400
  const p1 = e.listSources({ scopeId: 'acme', principalId: 'owner', limit: 2 });
  e.grantScope({ scopeId: 'other', target: 'owner', mode: 'admin', principalId: 'owner' });
  assert.throws(() => e.listSources({ scopeId: 'other', principalId: 'owner', limit: 2, cursor: p1.nextCursor }), (err) => err.status === 400);
  assert.throws(() => e.listSources({ scopeId: 'acme', principalId: 'owner', limit: 2, cursor: `${p1.nextCursor}z` }), (err) => err.status === 400);
});

test('Asymmetric read-side admission gate: shadow vs gate, uncertain admits, fail-open circuit breaker, and strict-only scope overrides', async () => {
  let clock = 1_760_100_000_000;
  let evaluatorFn = ({ candidates }) => candidates.map((c) => {
    if (c.r.text.includes('nhiễu')) return { recordId: c.r.id, score: 0.1, confidence: 0.9 }; // confident low → reject
    if (c.r.text.includes('mơ hồ')) return { recordId: c.r.id, score: 0.2, confidence: 0.3 }; // low confidence → MUST ADMIT (asymmetric!)
    return { recordId: c.r.id, score: 0.9, confidence: 0.9 };
  });

  const e = makeEngine({
    now: () => clock,
    admissionEvaluator: (ctx) => evaluatorFn(ctx),
  });
  e.grantScope({ scopeId: 'acme', target: 'admin1', mode: 'admin', principalId: 'owner' });
  e.ingestSource({ scopeId: 'acme', sourceId: 's-good', content: 'Bảng giá vận chuyển kho Sài Gòn chuẩn là 120000 đồng.', principalId: 'owner' });
  e.ingestSource({ scopeId: 'acme', sourceId: 's-ambig', content: 'Thông tin mơ hồ về bảng giá vận chuyển kho Sài Gòn cần kiểm tra thêm.', principalId: 'owner' });
  e.ingestSource({ scopeId: 'acme', sourceId: 's-noise', content: 'Ghi chú nhiễu không liên quan tới bảng giá vận chuyển kho Sài Gòn.', principalId: 'owner' });

  // Strict-only override rejected when instance is off
  assert.throws(() => e.setScopeAdmissionOverride({ scopeId: 'acme', principalId: 'admin1', mode: 'gate' }), (err) => err.code === code(9));

  // Turn on shadow mode: records telemetry without altering returned items
  e.setAdmissionConfig({ principalId: 'owner', enabled: true, mode: 'shadow', breakerThreshold: 2, breakerCooldownMs: 30_000 });
  const rShadow = await e.recall({ scopeId: 'acme', query: 'bảng giá vận chuyển kho Sài Gòn', principalId: 'owner', allowAbstain: false });
  assert.equal(rShadow.admission.mode, 'shadow');
  assert.equal(rShadow.admission.outcome, 'shadow_observed');
  assert.equal(rShadow.items.length, 3, 'shadow mode must not remove candidates');

  // Switch to gate mode: rejects confident-low ('nhiễu'), keeps uncertain ('mơ hồ') and high ('chuẩn')
  e.setAdmissionConfig({ principalId: 'owner', enabled: true, mode: 'gate', admitThreshold: 0.5, minConfidence: 0.5 });
  const rGate = await e.recall({ scopeId: 'acme', query: 'bảng giá vận chuyển kho Sài Gòn', principalId: 'owner', allowAbstain: false });
  assert.equal(rGate.admission.mode, 'gate');
  assert.equal(rGate.admission.rejected, 1);
  assert.equal(rGate.items.some((x) => x.text.includes('nhiễu')), false);
  assert.equal(rGate.items.some((x) => x.text.includes('mơ hồ')), true, 'low confidence verdict must admit');
  assert.equal(rGate.items.some((x) => x.text.includes('120000')), true);

  // Scope override can tighten (gate → shadow, higher minConfidence) but never loosen
  const ov = e.setScopeAdmissionOverride({ scopeId: 'acme', principalId: 'admin1', mode: 'shadow', minConfidence: 0.7 });
  assert.equal(ov.effective.mode, 'shadow');
  assert.equal(ov.effective.minConfidence, 0.7);
  assert.throws(() => e.setScopeAdmissionOverride({ scopeId: 'acme', principalId: 'admin1', minConfidence: 0.2 }), (err) => err.code === code(9));
  assert.equal(resolveEffectiveAdmission({ enabled: true, mode: 'shadow', admitThreshold: 0.5, minConfidence: 0.5, timeoutMs: 1500, maxCandidates: 10 }, { mode: 'gate' }).mode, 'shadow');

  // Circuit breaker: 2 consecutive evaluator errors → opens breaker for 30s and fails open without losing results
  e.setScopeAdmissionOverride({ scopeId: 'acme', principalId: 'admin1', mode: 'gate' });
  evaluatorFn = () => { throw new Error('boom'); };
  const f1 = await e.recall({ scopeId: 'acme', query: 'bảng giá vận chuyển kho Sài Gòn', principalId: 'owner', allowAbstain: false });
  assert.equal(f1.admission.outcome, 'fail_open_error');
  assert.equal(f1.items.length, 3);
  const f2 = await e.recall({ scopeId: 'acme', query: 'bảng giá vận chuyển kho Sài Gòn', principalId: 'owner', allowAbstain: false });
  assert.equal(f2.admission.breaker, 'open');
  const f3 = await e.recall({ scopeId: 'acme', query: 'bảng giá vận chuyển kho Sài Gòn', principalId: 'owner', allowAbstain: false });
  assert.equal(f3.admission.outcome, 'fail_open_breaker');
  assert.equal(f3.items.length, 3);

  // Content-free decision log never stores raw memory text
  const decs = e.listAdmissionDecisions({ scopeId: 'acme', principalId: 'owner', limit: 10 });
  assert.ok(decs.items.length >= 4);
  assert.equal(JSON.stringify(decs).includes('120000'), false);
});

test('Query envelope stripping, datedLines, and multi-scope recall with upfront fail-closed ACL & budget splitting', async () => {
  assert.equal(
    stripQueryEnvelope('[Telegram user:123]\n[2026-12-06 01:30]\nsender: admin\n\nHạn mức vận chuyển Đà Nẵng là bao nhiêu?'),
    'Hạn mức vận chuyển Đà Nẵng là bao nhiêu?',
  );

  const e = makeEngine();
  e.grantScope({ scopeId: 'alpha', target: 'alice', mode: 'rw', principalId: 'owner' });
  e.grantScope({ scopeId: 'beta', target: 'alice', mode: 'rw', principalId: 'owner' });
  e.grantScope({ scopeId: 'secret', target: 'owner', mode: 'admin', principalId: 'owner' });

  e.ingestSource({ scopeId: 'alpha', sourceId: 'a1', content: 'Dự án Alpha chốt lịch bàn giao ngày 15/12/2026 tại Hà Nội.', eventDate: '2026-12-15', principalId: 'alice' });
  e.ingestSource({ scopeId: 'beta', sourceId: 'b1', content: 'Dự án Beta chốt ngân sách quảng cáo 80 triệu đồng cho chiến dịch Hà Nội.', eventDate: '2026-12-10', principalId: 'alice' });
  e.ingestSource({ scopeId: 'secret', sourceId: 's1', content: 'Mật danh chiến dịch nội bộ Hà Nội chỉ dành cho giám đốc.', principalId: 'owner' });

  // Envelope noise stripped automatically during recall + datedLines prefix applied
  const rSingle = await e.recall({
    scopeId: 'alpha',
    query: '[Zalo group:ops] Dự án Alpha chốt lịch bàn giao Hà Nội khi nào?',
    principalId: 'alice',
    datedLines: true,
    includeHandlesInContext: true,
  });
  assert.equal(rSingle.abstained, false);
  assert.match(rSingle.context, /\[2026-12-15\]/);
  assert.match(rSingle.context, /handle="ev1_/);

  // Multi-scope merges results across authorized scopes
  const multi = await e.recallMultiScope({
    scopeIds: ['alpha', 'beta'],
    query: 'chiến dịch bàn giao Hà Nội',
    principalId: 'alice',
    budget: 'mid',
    allowAbstain: false,
  });
  assert.deepEqual(multi.scopes, ['alpha', 'beta']);
  assert.equal(multi.abstained, false);
  assert.ok(multi.items.some((x) => x.scopeId === 'alpha'));
  assert.ok(multi.items.some((x) => x.scopeId === 'beta'));
  assert.equal(multi.perScope.alpha.allocatedTokens, 2000);
  assert.equal(multi.perScope.beta.allocatedTokens, 2000);

  // Fail-closed: requesting any unauthorized scope denies entire multi-scope recall BEFORE touching alpha
  let embedCalls = 0;
  const origEmbed = e.encoder.embed.bind(e.encoder);
  e.encoder.embed = async (...a) => {
    embedCalls += 1;
    return origEmbed(...a);
  };
  await assert.rejects(() => e.recallMultiScope({
    scopeIds: ['alpha', 'secret'],
    query: 'Hà Nội',
    principalId: 'alice',
  }), (err) => err.code === code(4) && err.status === 403);
  assert.equal(embedCalls, 0, 'unauthorized scope in scopeIds must fail closed before querying earlier scopes');
});

test('Crash-safe 4-step consolidation (Digest -> Store -> Index -> Promote) handles retry, failure cleanup, and idempotency', async () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', sourceId: 'c1', content: 'Đội vận hành dùng PostgreSQL 17 cho cụm thanh toán chính.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'c2', content: 'Đội vận hành đã chuyển cụm thanh toán chính lên PostgreSQL 17 ổn định.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 'c3', content: 'Kho Đà Nẵng bổ sung 20 máy in mã vạch mới.', principalId: 'alice' });

  // 1. Simulated index failure marks degraded and leaves no active consolidation source
  const degraded = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice', _failAt: 'index' });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.degradedReason, 'index_failed');

  // 2. Simulated promote failure keeps status 'indexed' so next retry finishes Promote without re-ingesting
  const indexedOnly = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice', _failAt: 'promote' });
  assert.equal(indexedOnly.status, 'indexed');
  assert.equal(indexedOnly.degraded, true);
  assert.equal(indexedOnly.degradedReason, 'promote_failed');

  // 3. Retry completes Promote reusing indexed artifact
  const promoted = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(promoted.status, 'promoted');
  assert.equal(promoted.reused, true);
  assert.equal(promoted.degraded, false);
  assert.ok(promoted.sourceId.startsWith('cons_'));

  // 4. Subsequent run sees all records already promoted → skips cleanly (never duplicates)
  const again = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(again.status, 'skipped');
  assert.equal(again.reason, 'below_min_records');

  const list = e.listConsolidations({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].status, 'promoted');
});

test('HTTP API exposes /sources/append, /evidence/open, /recall/multi, /admission/*, and /consolidate with ACL enforcement', async () => {
  const e = makeEngine();
  e.grantScope({ scopeId: 'acme', target: 'alice', mode: 'rw', principalId: 'owner' });
  e.grantScope({ scopeId: 'other', target: 'alice', mode: 'r', principalId: 'owner' });
  const h = createHttpHandler(e, { tokens: { 'tok-owner': 'owner', 'tok-alice': 'alice' } });

  await withServer(h, async (req) => {
    const ing = await req('POST', '/api/deepsea/sources/ingest', {
      token: 'tok-alice',
      body: { scopeId: 'acme', sourceId: 'hdoc', content: 'Đoạn đầu: Báo cáo tồn kho quý 4.\n\nĐoạn hai: Tổng tồn kho Hà Nội đạt 500 thùng.' },
    });
    assert.equal(ing.status, 200);

    const app = await req('POST', '/api/deepsea/sources/append', {
      token: 'tok-alice',
      body: { scopeId: 'acme', sourceId: 'hdoc', revision: 1, content: 'Đoạn ba: Đã kiểm kê xong toàn bộ lô hàng mới.' },
    });
    assert.equal(app.status, 200);
    assert.equal(app.body.status, 'appended');
    assert.equal(app.body.revision, 2);

    const rec = await req('POST', '/api/deepsea/recall', {
      token: 'tok-alice',
      body: { scopeId: 'acme', query: 'tồn kho Hà Nội 500 thùng' },
    });
    assert.equal(rec.status, 200);
    const handle = rec.body.items[0].evidenceHandle;
    assert.ok(handle.startsWith('ev1_'));

    const ev = await req('GET', `/api/deepsea/evidence/open?handle=${encodeURIComponent(handle)}&context=1`, { token: 'tok-alice' });
    assert.equal(ev.status, 200);
    assert.equal(ev.body.status, 'resolved');

    const multi = await req('POST', '/api/deepsea/recall/multi', {
      token: 'tok-alice',
      body: { scopeIds: ['acme', 'other'], query: 'tồn kho Hà Nội', allowAbstain: false },
    });
    assert.equal(multi.status, 200);
    assert.deepEqual(multi.body.scopes, ['acme', 'other']);

    const admStatus = await req('GET', '/api/deepsea/admission/status?scopeId=acme', { token: 'tok-owner' });
    assert.equal(admStatus.status, 200);
    assert.equal(admStatus.body.state, 'off');

    const admCfg = await req('POST', '/api/deepsea/admission/config', {
      token: 'tok-owner',
      body: { enabled: true, mode: 'shadow' },
    });
    assert.equal(admCfg.status, 200);
    assert.equal(admCfg.body.mode, 'shadow');

    const cons = await req('POST', '/api/deepsea/consolidate', {
      token: 'tok-alice',
      body: { scopeId: 'acme', minRecords: 2 },
    });
    assert.equal(cons.status, 200);
    assert.equal(cons.body.status, 'promoted');
  });
});
