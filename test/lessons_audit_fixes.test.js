// Regression tests for 2026-12-13 audit items #16, #17, and #18 (lessons lifecycle, same-source dedup, structured fields).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/db.js';
import { startHttpServer } from '../src/http_server.js';
import { createHttpEngineAdapter } from '../src/http_bridge.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { caught, makeEngine, tempDir } from './helpers.js';

test('#16: revising a source supersedes stale auto-lessons and avoids duplicates when an old directive returns', () => {
  const e = makeEngine();
  const s1 = e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'policy',
    content: 'Luôn gửi báo giá trước 9 giờ sáng. Đừng giao hàng ngày Chủ nhật.',
  });
  assert.equal(s1.lessons, 2);
  let active = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(active.length, 2);
  const origQuoteLesson = active.find((l) => l.text.includes('9 giờ sáng'));
  assert.ok(origQuoteLesson);

  // Rev 2 edits the first directive and keeps the second unchanged.
  e.reviseSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'policy',
    revision: 1,
    content: 'Luôn gửi báo giá trước 8 giờ sáng. Đừng giao hàng ngày Chủ nhật.',
  });
  active = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(active.length, 2, 'stale rev 1 lesson must be superseded and unchanged lesson must not duplicate');
  assert.ok(active.some((l) => l.text.includes('8 giờ sáng')));
  assert.ok(active.some((l) => l.text.includes('Chủ nhật')));
  assert.ok(!active.some((l) => l.text.includes('9 giờ sáng')));

  // Unified lesson search must also drop the superseded directive immediately.
  const searchOld = e.searchActiveLessons({ scopeId: 'acme', principalId: 'alice', query: 'báo giá 9 giờ sáng' }).items;
  assert.ok(!searchOld.some((l) => l.text.includes('9 giờ sáng')));

  // Rev 3 brings back the original directive — must not produce 3 duplicate active lessons.
  e.reviseSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'policy',
    revision: 2,
    content: 'Luôn gửi báo giá trước 9 giờ sáng. Đừng giao hàng ngày Chủ nhật.',
  });
  active = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(active.length, 2, 'reintroducing an earlier directive must not create duplicate active lessons');
  const revived = active.find((l) => l.text.includes('9 giờ sáng'));
  assert.ok(revived);
  assert.equal(revived.lessonId, origQuoteLesson.lessonId, 'revives prior auto-lesson revision instead of minting duplicate lessonIds');
  assert.equal(revived.revision, 2);

  // Rev 4 removes all actionable directives → 0 active auto-lessons remain.
  e.reviseSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'policy',
    revision: 3,
    content: 'Kho Hà Nội mở cửa từ thứ Hai đến thứ Sáu.',
  });
  active = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(active.length, 0);
  const withSuperseded = e.listLessons({ scopeId: 'acme', principalId: 'alice', includeSuperseded: true }).items;
  assert.ok(withSuperseded.length >= 2);
  assert.ok(withSuperseded.every((l) => typeof l.supersededBy === 'string' && l.supersededBy.length > 0));
});

test('#16: appendSource deduplicates repeated directives, multi-source auto-lessons preserve provenance, and manual lessons survive source revision', () => {
  const e = makeEngine();
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'doc-a',
    content: 'Luôn kiểm tra tồn kho trước khi chốt đơn.',
  });
  const manual = e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'context',
    text: 'Kho miền Bắc đóng sổ lúc 17 giờ.',
    sourceIds: ['doc-a'],
  });

  // Appending the same directive again must not create a duplicate.
  const app = e.appendSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'doc-a',
    revision: 1,
    content: 'Luôn kiểm tra tồn kho trước khi chốt đơn.\n\nLuôn kiểm tra tồn kho trước khi chốt đơn.',
  });
  assert.equal(app.lessons, 0);
  assert.equal(e.listLessons({ scopeId: 'acme', principalId: 'alice', branch: 'directive' }).items.length, 1);

  // A second source with the identical directive shares provenance instead of duplicating.
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'doc-b',
    content: 'Luôn kiểm tra tồn kho trước khi chốt đơn.',
  });
  const shared = e.listLessons({ scopeId: 'acme', principalId: 'alice', branch: 'directive' }).items;
  assert.equal(shared.length, 1);
  assert.deepEqual(shared[0].sourceIds.sort(), ['doc-a', 'doc-b']);

  // Revising doc-a to drop the directive keeps the lesson alive via doc-b AND preserves the manual lesson.
  e.reviseSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'doc-a',
    revision: 2,
    content: 'Ghi chú kiểm kê hàng tuần.',
  });
  const afterA = e.listLessons({ scopeId: 'acme', principalId: 'alice', branch: 'directive' }).items;
  assert.equal(afterA.length, 1);
  assert.deepEqual(afterA[0].sourceIds, ['doc-b']);
  const manualList = e.listLessons({ scopeId: 'acme', principalId: 'alice', branch: 'context' }).items;
  assert.equal(manualList.length, 1);
  assert.equal(manualList[0].lessonId, manual.lessonId);

  // Once doc-b also removes the directive, the auto-lesson is superseded.
  e.reviseSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'doc-b',
    revision: 1,
    content: 'Biên bản bàn giao ca chiều.',
  });
  assert.equal(e.listLessons({ scopeId: 'acme', principalId: 'alice', branch: 'directive' }).items.length, 0);
});

test('#17: dedup stays within the same source so retracting one source never erases another source with identical text', async () => {
  const e = makeEngine();
  const sharedPara = 'Chính sách bảo hành sản phẩm máy nén khí là 24 tháng tính từ ngày xuất kho.';
  const srcA = e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'hop-dong-a',
    content: `${sharedPara}\n\n${sharedPara}\n\nĐiều khoản giao nhận tại cảng Hải Phòng.`,
  });
  assert.equal(srcA.deduped, 1);
  assert.equal(srcA.records, 2);

  // Appending the same paragraph inside the same source is still deduplicated.
  const appA = e.appendSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'hop-dong-a',
    revision: 1,
    content: sharedPara,
  });
  assert.equal(appA.deduped, 1);
  assert.equal(appA.newRecords, 1); // boundary chunk re-cut + deduped repeat

  // A different source carrying the same paragraph keeps its own memory record.
  const srcB = e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'hop-dong-b',
    content: `${sharedPara}\n\nĐội kỹ thuật bảo trì định kỳ mỗi quý tại xưởng Bình Dương.`,
  });
  assert.equal(srcB.deduped, 0);
  assert.equal(srcB.records, 2);

  e.retractSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'hop-dong-a' });
  const recalled = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Chính sách bảo hành máy nén khí bao nhiêu tháng?',
  });
  assert.ok(recalled.items.length >= 1, 'content from hop-dong-b must still be recallable after hop-dong-a is retracted');
  assert.equal(recalled.items[0].source.sourceId, 'hop-dong-b');
  assert.match(recalled.items[0].text, /24 tháng/);
});

test('#18: structured lesson fields use field-specific AAD encryption, purity checks, partial CAS updates, search, and supersession', async () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'postmortem-1', content: 'Họp rút kinh nghiệm sự cố phát hành v2.4.', extractLessons: false });

  // Purity gate rejects secrets placed inside structured detail fields.
  const dirty = await caught(() => e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'correction',
    sourceIds: ['postmortem-1'],
    context: 'Deploy CI',
    mistake: 'Đẩy nhầm số điện thoại 0912345678 vào log',
    fix: 'Lọc PII trước khi ghi',
  }));
  assert.ok(dirty, 'sensitive content in mistake field must be rejected');

  // Recording with structured fields only (no explicit `text`) synthesizes `text` and encrypts each detail separately.
  const l1 = e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'correction',
    sourceIds: ['postmortem-1'],
    context: 'Triển khai bản vá cơ sở dữ liệu cuối tuần',
    mistake: 'Chạy migration mà chưa kiểm tra khóa ngoại SQLite',
    fix: 'Luôn chạy dry-run trên bản sao trước khi mở khóa ghi',
    reason: 'Tránh hỏng bảng giao dịch khi quay lui',
  });
  assert.equal(l1.revision, 1);

  const rawRow = e.db.prepare('SELECT * FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ?').get('acme', l1.lessonId);
  assert.ok(rawRow.context_cipher && rawRow.mistake_cipher && rawRow.fix_cipher && rawRow.reason_cipher);
  for (const col of ['text_cipher', 'context_cipher', 'mistake_cipher', 'fix_cipher', 'reason_cipher']) {
    assert.ok(!String(rawRow[col]).includes('SQLite'), `${col} must not store plaintext`);
    assert.ok(!String(rawRow[col]).includes('dry-run'), `${col} must not store plaintext`);
  }

  // Detail fields are searchable via unified lesson search even when queried by terms only in `reason`.
  const hits = e.searchActiveLessons({ scopeId: 'acme', principalId: 'alice', query: 'hỏng bảng giao dịch quay lui' }).items;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].lessonId, l1.lessonId);
  assert.equal(hits[0].mistake, 'Chạy migration mà chưa kiểm tra khóa ngoại SQLite');
  assert.equal(hits[0].reason, 'Tránh hỏng bảng giao dịch khi quay lui');

  // Partial revision preserves omitted detail fields and allows clearing one explicitly.
  const l1v2 = e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    lessonId: l1.lessonId,
    revision: 1,
    branch: 'directive',
    sourceIds: ['postmortem-1'],
    fix: 'Chạy kiểm tra toàn vẹn PRAGMA integrity_check sau dry-run',
    reason: '',
  });
  assert.equal(l1v2.revision, 2);
  let cur = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items[0];
  assert.equal(cur.context, 'Triển khai bản vá cơ sở dữ liệu cuối tuần');
  assert.equal(cur.mistake, 'Chạy migration mà chưa kiểm tra khóa ngoại SQLite');
  assert.equal(cur.fix, 'Chạy kiểm tra toàn vẹn PRAGMA integrity_check sau dry-run');
  assert.equal(cur.reason, null);

  // Field-specific AAD prevents swapping ciphertext across columns of the same row.
  const rowV2 = e.db.prepare('SELECT id, mistake_cipher, fix_cipher FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1').get('acme', l1.lessonId);
  e.db.prepare('UPDATE deepsea_lessons SET fix_cipher = ? WHERE id = ?').run(rowV2.mistake_cipher, rowV2.id);
  const tampered = await caught(() => e.listLessons({ scopeId: 'acme', principalId: 'alice' }));
  assert.ok(tampered, 'swapping mistake_cipher into fix_cipher must fail AAD verification');
  // Restore valid ciphertext so supersession assertions continue cleanly.
  e.db.prepare('UPDATE deepsea_lessons SET fix_cipher = ? WHERE id = ?').run(rowV2.fix_cipher, rowV2.id);

  // Supersede l1 via supersedesLessonId on a new lesson l2.
  const l2 = e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'directive',
    sourceIds: ['postmortem-1'],
    text: 'Quy trình nâng cấp chuẩn v2: sao lưu nóng, chạy migration thử, kiểm integrity_check.',
    supersedesLessonId: l1.lessonId,
  });
  assert.equal(l2.supersededLessonId, l1.lessonId);
  const activeAfterL2 = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(activeAfterL2.length, 1);
  assert.equal(activeAfterL2[0].lessonId, l2.lessonId);
  const allAfterL2 = e.listLessons({ scopeId: 'acme', principalId: 'alice', includeSuperseded: true }).items;
  assert.equal(allAfterL2.find((x) => x.lessonId === l1.lessonId)?.supersededBy, l2.lessonId);

  // Supersede l2 via recordLessonOutcome({ outcome: 'still_failing', supersededBy: l3 }).
  const l3 = e.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'directive',
    sourceIds: ['postmortem-1'],
    text: 'Quy trình nâng cấp v3: dùng snapshot tự động trước mọi thay đổi schema.',
  });
  const selfSup = await caught(() => e.recordLessonOutcome({
    scopeId: 'acme',
    principalId: 'alice',
    lessonId: l2.lessonId,
    outcome: 'still_failing',
    supersededBy: l2.lessonId,
  }));
  assert.equal(selfSup.code, 'INVALID_REQUEST');

  const outRes = e.recordLessonOutcome({
    scopeId: 'acme',
    principalId: 'alice',
    lessonId: l2.lessonId,
    outcome: 'still_failing',
    supersededBy: l3.lessonId,
  });
  assert.equal(outRes.supersededBy, l3.lessonId);
  const finalActive = e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(finalActive.length, 1);
  assert.equal(finalActive[0].lessonId, l3.lessonId);
});

test('#18: additive migration upgrades a pre-existing 11-column deepsea_lessons table without losing rows', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'pre18.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE deepsea_lessons (
    id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, lesson_id TEXT NOT NULL,
    branch TEXT NOT NULL CHECK (branch IN ('directive','preference','correction','context')),
    revision INTEGER NOT NULL, text_cipher TEXT NOT NULL, source_ids TEXT NOT NULL, is_current INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retracted_at INTEGER, UNIQUE (scope_id, lesson_id, revision));`);
  raw.exec("INSERT INTO deepsea_lessons VALUES ('old_row_1', 'acme', 'les_old', 'context', 1, 'cipher_old', '[\"s_old\"]', 1, 100, 100, NULL)");
  raw.close();

  const db = openDatabase(dbPath);
  const cols = db.prepare('PRAGMA table_info(deepsea_lessons)').all().map((c) => c.name);
  for (const required of ['context_cipher', 'mistake_cipher', 'fix_cipher', 'reason_cipher', 'superseded_by', 'text_hash', 'auto_extracted']) {
    assert.ok(cols.includes(required), `missing migrated column ${required}`);
  }
  const kept = db.prepare("SELECT id, lesson_id, context_cipher, superseded_by, auto_extracted FROM deepsea_lessons WHERE id = 'old_row_1'").get();
  assert.equal(kept.lesson_id, 'les_old');
  assert.equal(kept.context_cipher, null);
  assert.equal(kept.superseded_by, null);
  assert.equal(kept.auto_extracted, 0);
  db.close();

  const eng = makeEngine({ dbPath });
  t.after(() => eng.close());
  eng.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's1', content: 'Biên bản vận hành kho.', extractLessons: false });
  const created = eng.recordLesson({
    scopeId: 'acme',
    principalId: 'alice',
    branch: 'context',
    sourceIds: ['s1'],
    context: 'Kiểm kê cuối tháng',
    fix: 'Đối chiếu phiếu xuất nhập theo ca',
  });
  const got = eng.listLessons({ scopeId: 'acme', principalId: 'alice' }).items.find((x) => x.lessonId === created.lessonId);
  assert.equal(got.context, 'Kiểm kê cuối tháng');
  assert.equal(got.fix, 'Đối chiếu phiếu xuất nhập theo ca');
});

test('#18: native HTTP routes, legacy adapter, HTTP bridge, and MCP lesson tools preserve structured fields & outcomes', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  engine.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'src-ops', content: 'Sổ tay vận hành hệ thống.', extractLessons: false });
  const server = await startHttpServer(engine, {
    port: 0,
    tokens: { 'tok-alice': 'alice' },
    admins: ['owner'],
  });
  t.after(() => server.close());
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}/api/deepsea${path}`, {
      method,
      headers: { authorization: 'Bearer tok-alice', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. Legacy POST /lessons preserves structured fields instead of collapsing them away.
  const legPost = await req('POST', '/lessons', {
    scopeId: 'acme',
    sourceId: 'src-ops',
    branch: 'project',
    context: 'Đóng gói bản phát hành',
    mistake: 'Quên chạy kiểm tra tích hợp',
    fix: 'Chạy toàn bộ npm test trước khi gắn thẻ',
    reason: 'Giữ độ tin cậy bản dựng',
  });
  assert.equal(legPost.status, 201);

  // Legacy PATCH /lessons/:id updates one structured field without losing the others.
  const legPatch = await req('PATCH', `/lessons/${encodeURIComponent(legPost.body.lessonId)}`, {
    scopeId: 'acme',
    expectedRevision: 1,
    fix: 'Chạy toàn bộ npm test và export-public gate trước khi gắn thẻ',
  });
  assert.equal(legPatch.status, 200);
  const nativeList = await req('GET', '/lessons/list?scopeId=acme');
  assert.equal(nativeList.status, 200);
  const gotLeg = nativeList.body.items.find((x) => x.lessonId === legPost.body.lessonId);
  assert.equal(gotLeg.context, 'Đóng gói bản phát hành');
  assert.equal(gotLeg.mistake, 'Quên chạy kiểm tra tích hợp');
  assert.equal(gotLeg.fix, 'Chạy toàn bộ npm test và export-public gate trước khi gắn thẻ');
  assert.equal(gotLeg.reason, 'Giữ độ tin cậy bản dựng');

  // 2. MCP tools routed through HTTP bridge (record, list, outcome with supersededBy).
  const bridge = createHttpEngineAdapter({ baseUrl, getToken: () => 'tok-alice', defaultScope: 'acme' });
  const ctx = { principalId: 'alice' };
  const mcpRec = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'memory_lesson_record',
      arguments: {
        scopeId: 'acme',
        branch: 'directive',
        sourceIds: ['src-ops'],
        context: 'Triển khai dịch vụ',
        mistake: 'Khởi động lại khi chưa thoát hết kết nối',
        fix: 'Dùng graceful shutdown 10 giây',
        reason: 'Không làm rớt yêu cầu đang xử lý',
      },
    },
  }, ctx);
  assert.equal(mcpRec.result.isError, false);
  const mcpLesson = JSON.parse(mcpRec.result.content[0].text);
  assert.ok(mcpLesson.lessonId);

  const mcpOut = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'memory_lesson_outcome',
      arguments: {
        scopeId: 'acme',
        lessonId: legPost.body.lessonId,
        outcome: 'still_failing',
        supersededBy: mcpLesson.lessonId,
      },
    },
  }, ctx);
  assert.equal(mcpOut.result.isError, false);
  assert.equal(JSON.parse(mcpOut.result.content[0].text).supersededBy, mcpLesson.lessonId);

  const mcpListActive = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'memory_lesson_list', arguments: { scopeId: 'acme' } },
  }, ctx);
  assert.equal(mcpListActive.result.isError, false);
  const activeItems = JSON.parse(mcpListActive.result.content[0].text).items;
  assert.equal(activeItems.length, 1);
  assert.equal(activeItems[0].lessonId, mcpLesson.lessonId);
  assert.equal(activeItems[0].fix, 'Dùng graceful shutdown 10 giây');

  const mcpListAll = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'memory_lesson_list', arguments: { scopeId: 'acme', includeSuperseded: true } },
  }, ctx);
  assert.equal(mcpListAll.result.isError, false);
  const allItems = JSON.parse(mcpListAll.result.content[0].text).items;
  assert.equal(allItems.find((x) => x.lessonId === legPost.body.lessonId)?.supersededBy, mcpLesson.lessonId);
});
