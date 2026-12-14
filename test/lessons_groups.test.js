import test from 'node:test';
import assert from 'node:assert/strict';
import { caught, code, makeEngine } from './helpers.js';
import { detectLessonBranch } from '../src/features/lessons.js';

test('action directives in a source become lessons on 4 branches with provenance', () => {
  const e = makeEngine();
  const out = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'policy', content: 'Từ nay luôn gửi báo giá trước 9 giờ sáng. Kho Hà Nội mở cửa lúc 7 giờ.' });
  assert.equal(out.lessons, 1);
  const { items } = e.listLessons({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(items.length, 1);
  assert.equal(items[0].branch, 'directive');
  assert.deepEqual(items[0].sourceIds, ['policy']);
  assert.equal(detectLessonBranch('Sếp thích báo cáo ngắn gọn.'), 'preference');
  assert.equal(detectLessonBranch('Đính chính: giá là 290.000đ.'), 'correction');
  assert.equal(detectLessonBranch('Đừng giao hàng ngày Chủ nhật.'), 'directive');
  assert.equal(detectLessonBranch('Kho mở cửa lúc 7 giờ.'), null);
});

test('every lesson traces to ≥ 1 source; editing creates a revision (CAS)', async () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'meeting', content: 'Họp giao ban kho ngày 22/11.', extractLessons: false });
  const noSource = await caught(() => e.recordLesson({ scopeId: 'acme', principalId: 'alice', branch: 'context', text: 'Kho Hà Nội là kho chính.', sourceIds: [] }));
  assert.equal(noSource.code, 'INVALID_REQUEST');
  const foreign = await caught(() => e.recordLesson({ scopeId: 'acme', principalId: 'alice', branch: 'context', text: 'Kho Hà Nội là kho chính.', sourceIds: ['nope'] }));
  assert.equal(foreign.code, 'INVALID_REQUEST');
  const v1 = e.recordLesson({ scopeId: 'acme', principalId: 'alice', branch: 'context', text: 'Kho Hà Nội là kho chính.', sourceIds: ['meeting'] });
  assert.equal(v1.revision, 1);
  const v2 = e.recordLesson({ scopeId: 'acme', principalId: 'alice', lessonId: v1.lessonId, revision: 1, branch: 'context', text: 'Kho Hà Nội và Đà Nẵng là kho chính.', sourceIds: ['meeting'] });
  assert.equal(v2.revision, 2);
  const stale = await caught(() => e.recordLesson({ scopeId: 'acme', principalId: 'alice', lessonId: v1.lessonId, revision: 1, branch: 'context', text: 'Sai.', sourceIds: ['meeting'] }));
  assert.equal(stale.code, code(7));
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM deepsea_lessons WHERE lesson_id = ?').get(v1.lessonId).n, 2);
  assert.match(e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items[0].text, /Đà Nẵng/);
  e.retractSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'meeting' });
  assert.equal(e.listLessons({ scopeId: 'acme', principalId: 'alice' }).items.length, 0, 'lesson disappears with its sources');
});

test('group buffer keeps only the 20 most recent turns; write dedup checks the 50 most recent records within the same source', async () => {
  const e = makeEngine();
  e.upsertGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'sales', channelType: 'paid' });
  const msgs = Array.from({ length: 30 }, (_, i) => ({ author: 'Lan', text: `Đơn số ${i} gồm ${i + 1} thùng nước mắm.` }));
  const out = e.bufferGroupMessages({ scopeId: 'acme', principalId: 'alice', groupId: 'sales', messages: msgs });
  assert.equal(out.buffered, 20);
  assert.equal(out.cap, 20);
  assert.equal(out.accepted, 30);
  assert.equal(Object.hasOwn(out, 'reply'), false, 'passive: never replies');
  const seqs = e.db.prepare('SELECT seq FROM group_buffers ORDER BY seq').all().map((r) => r.seq);
  assert.deepEqual([seqs[0], seqs.at(-1)], [11, 30]);
  const first = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'one', content: 'Kho Hà Nội nhập 40 bao gạo.\n\nKho Hà Nội nhập 40 bao gạo.\n\nKho Đà Nẵng nhập 5 can dầu.' });
  assert.equal(first.deduped, 1, 'identical paragraph inside the same source is deduplicated');
  assert.equal(first.records, 2);
  const other = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'two', content: 'Kho Hà Nội nhập 40 bao gạo.\n\nKho Cần Thơ nhập 9 kiện vải.' });
  assert.equal(other.deduped, 0, 'distinct source keeps its own indexed record');
  assert.equal(other.records, 2);
  e.retractSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'one' });
  const rec = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'Kho Hà Nội nhập 40 bao gạo' });
  assert.ok(rec.items.length >= 1, 'retracting source one must not erase matching content owned by source two');
  assert.equal(rec.items[0].source.sourceId, 'two');
  assert.match(rec.items[0].text, /40 bao gạo/);
});

test('public group digest carries no identities; buffer drops sensitive/chatter messages', () => {
  const e = makeEngine();
  e.upsertGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'cong-dong', channelType: 'public' });
  const out = e.bufferGroupMessages({ scopeId: 'acme', principalId: 'alice', groupId: 'cong-dong', messages: [
    { author: 'Nguyễn Văn An', text: 'Giá phân bón tuần này tăng 5% do vận chuyển.' },
    { author: 'Trần Thị Bích', text: 'An ơi, @bich_tran nói kho Long An còn 200 bao.' },
    { author: 'Lê Cường', text: 'ok' },
    { author: 'Lê Cường', text: 'Gọi mình 0912345678 nhé' },
  ] });
  assert.equal(out.accepted, 2);
  assert.equal(out.rejected, 2);
  const flushed = e.flushGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'cong-dong' });
  assert.ok(flushed.digestId);
  const { digest } = e.readGroupDigest({ scopeId: 'acme', principalId: 'alice', groupId: 'cong-dong' });
  for (const name of ['Nguyễn', 'Văn', 'Bích', 'Trần', 'bich_tran', 'Cường']) assert.ok(!digest.includes(name), `${name} leaked`);
  assert.ok(!/(?<![\p{L}])An(?![\p{L}])/u.test(digest.replace('Long An', '')), 'first name scrubbed');
  assert.match(digest, /phân bón/);
});

test('paid groups use aliases inside the scope; private digests never leave the device', async () => {
  const e = makeEngine();
  e.upsertGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'vip', channelType: 'paid', aliasMap: { 'Phạm Quân': 'Khách VIP 1' } });
  e.bufferGroupMessages({ scopeId: 'acme', principalId: 'alice', groupId: 'vip', messages: [{ author: 'Phạm Quân', text: 'Tôi muốn đặt thêm 30 két bia cho tiệc cuối năm.' }] });
  e.flushGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'vip' });
  const paid = e.readGroupDigest({ scopeId: 'acme', principalId: 'alice', groupId: 'vip' });
  assert.match(paid.digest, /Khách VIP 1: /);
  assert.ok(!paid.digest.includes('Phạm Quân'));

  e.upsertGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'rieng', channelType: 'private' });
  e.bufferGroupMessages({ scopeId: 'acme', principalId: 'alice', groupId: 'rieng', messages: [{ author: 'Mai', text: 'Kế hoạch mở kho Bình Dương quý sau.' }] });
  e.flushGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'rieng' });
  await e.drainQueue({});
  assert.equal(e.readGroupDigest({ scopeId: 'acme', principalId: 'alice', groupId: 'rieng' }).digest, null);
  assert.match(e.readGroupDigest({ scopeId: 'acme', principalId: 'alice', groupId: 'rieng', deviceLocal: true }).digest, /Bình Dương/);
  assert.equal((await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kế hoạch kho Bình Dương' })).items.length, 0);
  assert.equal((await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kế hoạch kho Bình Dương', deviceLocal: true })).items.length, 1);
});

test('background distillation runs from the queue and does not block the buffer call', async () => {
  const e = makeEngine({ autoDistill: true });
  e.upsertGroup({ scopeId: 'acme', principalId: 'alice', groupId: 'sales', channelType: 'paid' });
  const out = e.bufferGroupMessages({ scopeId: 'acme', principalId: 'alice', groupId: 'sales',
    messages: Array.from({ length: 20 }, (_, i) => ({ author: 'Lan', text: `Khách ${i} đặt ${i + 2} hộp bánh.` })) });
  assert.equal(out.distillScheduled, true);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM group_digests').get().n, 0, 'nothing distilled inline');
  await e.drainQueue({});
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM group_digests').get().n, 1);
  assert.equal(e.readGroupDigest({ scopeId: 'acme', principalId: 'alice', groupId: 'sales' }).buffered, 0);
});
