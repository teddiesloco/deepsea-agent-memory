import test from 'node:test';
import assert from 'node:assert/strict';
import { caught, code, fakeClock, makeEngine } from './helpers.js';
import { parseTimeWindow, splitWindow, ymd } from '../src/time_window.js';

async function seeded(opts = {}) {
  const clock = fakeClock();
  const e = makeEngine({ now: clock, ...opts });
  const docs = [
    ['s1', 'Chị Lan chốt đơn 12 thùng nước mắm, giao thứ Sáu.'],
    ['s2', 'Anh Minh nhập 40 bao gạo vào kho Hà Nội.'],
    ['s3', 'Đơn hàng của chị Lan được giao đủ tại cửa hàng quận 3.'],
    ['s4', 'Kho Đà Nẵng kiểm kê 18 can dầu.'],
    ['s5', 'Chi phí vận chuyển tháng này tăng 8%.'],
  ];
  for (const [sourceId, content] of docs) e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId, content });
  await e.drainQueue({});
  return { e, clock };
}

const q = (e, query, extra = {}) => e.recall({ scopeId: 'acme', principalId: 'alice', query, ...extra });

test('same input + same DB gives the same order (deterministic merge)', async () => {
  const { e } = await seeded();
  const a = await q(e, 'đơn hàng của chị Lan');
  const b = await q(e, 'đơn hàng của chị Lan');
  assert.ok(a.items.length >= 2);
  assert.deepEqual(a.items.map((x) => [x.recordId, x.score]), b.items.map((x) => [x.recordId, x.score]));
  for (let i = 1; i < a.items.length; i += 1) assert.ok(a.items[i - 1].score >= a.items[i].score);
  for (const item of a.items) for (const v of Object.values(item.arms)) assert.ok(v >= 0 && v <= 1, 'each arm normalized to [0,1]');
});

test('four candidate arms — lexical, semantic, entity, temporal — all contribute', async () => {
  const { e } = await seeded();
  const r = await q(e, 'chị Lan hôm nay chốt đơn');
  const top = r.items[0];
  assert.match(top.text, /Lan/);
  assert.ok(top.arms.lexical > 0);
  assert.ok(top.arms.semantic > 0);
  assert.ok(top.arms.entity > 0);
  assert.ok(top.arms.temporal > 0);
});

test('Vietnamese recall matches with and without diacritics; accented form wins ties', async () => {
  const { e } = await seeded();
  const plain = await q(e, 'kho ha noi nhap gao');
  assert.match(plain.items[0].text, /kho Hà Nội/);
  const accented = await q(e, 'kho Hà Nội nhập gạo');
  assert.equal(accented.items[0].recordId, plain.items[0].recordId);
  const e2 = makeEngine();
  e2.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'a', content: 'Ghi chú về bàn làm việc mới.' });
  e2.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'b', content: 'Ghi chú về ban làm việc mới.' });
  const tie = await e2.recall({ scopeId: 'acme', principalId: 'alice', query: 'bàn làm việc' });
  assert.equal(tie.items[0].source.sourceId, 'a', 'accented match kept first on equal score');
});

test('time words — hôm qua, tuần trước, N ngày — and 8 buckets cover the whole window', () => {
  const now = Date.parse('2026-11-23T03:00:00Z');
  const y = parseTimeWindow('đơn hôm qua', now);
  assert.deepEqual([ymd(y.start), ymd(y.end - 1)], ['2026-11-22', '2026-11-22']);
  const w = parseTimeWindow('tuần trước có gì', now);
  assert.deepEqual([ymd(w.start), ymd(w.end - 1)], ['2026-11-16', '2026-11-22']);
  const n = parseTimeWindow('3 ngày qua', now);
  assert.deepEqual([ymd(n.start), ymd(n.end - 1)], ['2026-11-21', '2026-11-23']);
  assert.deepEqual(parseTimeWindow('tuan truoc', now), { ...w, matched: 'tuan truoc' });
  const buckets = splitWindow(w, 8);
  assert.equal(buckets.length, 8);
  assert.equal(buckets[0].start, w.start);
  assert.equal(buckets[7].end, w.end);
  for (let i = 1; i < 8; i += 1) assert.equal(buckets[i].start, buckets[i - 1].end);
});

test('temporal arm favours records dated inside the asked window', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'old', content: 'Kho Hà Nội nhập 10 bao gạo.', eventDate: '2026-11-02T03:00:00Z' });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'new', content: 'Kho Hà Nội nhập 12 bao gạo.', eventDate: '2026-11-22T03:00:00Z' });
  await e.drainQueue({});
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'hôm qua kho Hà Nội nhập gì' });
  assert.equal(r.items[0].source.sourceId, 'new');
  assert.equal(r.window.start, '2026-11-22');
  const explicit = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kho Hà Nội nhập gạo', window: { start: '2026-11-01', end: '2026-11-05' } });
  assert.equal(explicit.items[0].source.sourceId, 'old');
});

test('semantic dedup (cosine ≥ 0.97 on top 5) keeps the higher-authority copy', async () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'agent', content: 'Giá nước mắm loại một là 285.000đ mỗi thùng.', trustLevel: 'agent_derived' });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'boss', content: 'Giá nước mắm loại một là 285.000đ mỗi thùng!', trustLevel: 'owner_explicit' });
  await e.drainQueue({});
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'giá nước mắm loại một' });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].source.sourceId, 'boss');
  assert.equal(r.items[0].authority, 4);
});

test('without an encoder recall degrades to lexical and says so; requiring the encoder throws 008', async () => {
  const e = makeEngine({ encoder: null });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'x', content: 'Kho Cần Thơ nhập 30 bao đường.' });
  const drained = await e.drainQueue({});
  assert.equal(drained.degraded, true);
  assert.equal(drained.failed, 1);
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kho Cần Thơ' });
  assert.equal(r.degraded, true);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].arms.semantic, 0);
  const err = await caught(() => e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kho Cần Thơ', requireEncoder: true }));
  assert.equal(err.code, code(8));
  assert.equal(err.status, 503);
  assert.equal(err.retryable, true);
  const job = e.db.prepare('SELECT last_error FROM embedding_retry_queue').get();
  assert.equal(job.last_error, code(8));
});

test('an encoder that fails at query time degrades instead of erroring', async () => {
  const broken = { model: 'broken', embed: async () => { throw new Error('down'); } };
  const e = makeEngine({ encoder: broken });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'x', content: 'Kho Cần Thơ nhập 30 bao đường.' });
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kho Cần Thơ' });
  assert.equal(r.degraded, true);
  assert.equal(r.items.length, 1);
});

test('ask answers extractively with citations inside the scope', async () => {
  const { e } = await seeded();
  const a = await e.ask({ scopeId: 'acme', principalId: 'alice', question: 'Anh Minh nhập gì vào kho Hà Nội?' });
  assert.match(a.answer, /40 bao gạo/);
  assert.ok(a.citations.length >= 1);
  assert.equal(a.citations[0].sourceId, 's2');
  const none = await e.ask({ scopeId: 'acme', principalId: 'alice', question: 'xyzzy plugh' });
  assert.equal(none.citations.length, 0);
});
