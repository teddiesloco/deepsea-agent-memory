// Behavior tests for the 8-time-bucket selection algorithm and token-budget packing.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TEMPORAL_COVERAGE_BUCKETS,
  TEMPORAL_ENTRY_POINTS,
  TEMPORAL_POOL_SIZE,
  TOKEN_BUDGETS,
  bestDate,
  coalesceDate,
  cutEntryToBudget,
  defaultWindow,
  estimateTokens,
  packByTokenBudget,
  resolveTokenBudget,
  selectWithTemporalCoverage,
} from '../../src/ports/recall_time_buckets.js';

const T0 = Date.parse('2026-11-01T00:00:00Z');
const DAY = 86400000;

test('constants match the recall contract: 8 buckets, pool 60, 10 entry points, three budget levels', () => {
  assert.equal(TEMPORAL_COVERAGE_BUCKETS, 8);
  assert.equal(TEMPORAL_POOL_SIZE, 60);
  assert.equal(TEMPORAL_ENTRY_POINTS, 10);
  assert.deepEqual(TOKEN_BUDGETS, { low: 1500, mid: 4000, high: 12000 });
});

test('effective timestamp takes occurredStart first, then mentionedAt, then occurredEnd', () => {
  assert.equal(coalesceDate({ occurredStart: T0, mentionedAt: T0 + DAY, occurredEnd: T0 + 2 * DAY }), T0);
  assert.equal(coalesceDate({ mentionedAt: T0 + DAY, occurredEnd: T0 + 2 * DAY }), T0 + DAY);
  assert.equal(coalesceDate({ occurredEnd: T0 + 2 * DAY }), T0 + 2 * DAY);
  assert.equal(coalesceDate({}), null);
  assert.equal(coalesceDate({ occurredStart: 'không phải ngày' }), null);
});

test('the scoring timestamp is the midpoint of the occurred range when both ends are known', () => {
  assert.equal(bestDate({ occurredStart: T0, occurredEnd: T0 + 8 * DAY }), T0 + 4 * DAY);
  assert.equal(bestDate({ occurredStart: T0 }), T0);
  assert.equal(bestDate({ occurredEnd: T0 + 2 * DAY }), T0 + 2 * DAY);
  assert.equal(bestDate({ mentionedAt: T0 + DAY }), T0 + DAY);
  assert.equal(bestDate({}), null);
});

test('a pool smaller than or equal to limit is returned whole, not reordered', () => {
  const pool = [{ id: 'a', similarity: 0.1 }, { id: 'b', similarity: 0.9 }];
  const selected = selectWithTemporalCoverage({ pool, startDate: T0, endDate: T0 + DAY, limit: 5 });
  assert.deepEqual(selected.map((r) => r.id), ['a', 'b']);
});

test('12 candidates in 2 buckets, limit 4: every bucket appears before a second item is taken', () => {
  const pool = [];
  for (let i = 0; i < 12; i += 1) {
    pool.push({
      id: `r${i}`,
      similarity: Number((0.99 - i * 0.01).toFixed(4)),
      occurredStart: i < 6 ? T0 + 1000 : T0 + 6 * DAY,
    });
  }
  const selected = selectWithTemporalCoverage({ pool, startDate: T0, endDate: T0 + 8 * DAY, limit: 4 });
  assert.equal(selected.length, 4);
  assert.deepEqual(selected.map((r) => r.id), ['r0', 'r6', 'r1', 'r7']);
});

test('when all timestamps fall in one bucket it degenerates to similarity order', () => {
  const pool = [];
  for (let i = 0; i < 6; i += 1) {
    pool.push({ id: `s${i}`, similarity: Number((0.5 + i * 0.05).toFixed(4)), mentionedAt: T0 + DAY });
  }
  const selected = selectWithTemporalCoverage({ pool, startDate: T0, endDate: T0 + 8 * DAY, limit: 3 });
  assert.deepEqual(selected.map((r) => r.id), ['s5', 's4', 's3']);
});

test('an invalid window or missing timestamps sorts by similarity then cuts to limit', () => {
  const pool = [
    { id: 'x', similarity: 0.2 },
    { id: 'y', similarity: 0.8 },
    { id: 'z', similarity: 0.5 },
  ];
  const selected = selectWithTemporalCoverage({ pool, startDate: 'hỏng', endDate: 'hỏng', limit: 2 });
  assert.deepEqual(selected.map((r) => r.id), ['y', 'z']);
  assert.deepEqual(selectWithTemporalCoverage({ pool: [], limit: 2 }), []);
});

test('deterministic token estimate: 4 characters per token, rounded up', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('a'.repeat(1512)), 378);
  assert.equal(estimateTokens({ a: 1 }), 2);
});

test('budget accepts low/mid/high levels and direct numbers', () => {
  assert.equal(resolveTokenBudget('low'), 1500);
  assert.equal(resolveTokenBudget('MID'), 4000);
  assert.equal(resolveTokenBudget('high'), 12000);
  assert.equal(resolveTokenBudget(2200), 2200);
  assert.equal(resolveTokenBudget('rác'), 4000);
  assert.equal(resolveTokenBudget(), 4000);
});

test('greedy packing: keeps order, stops when the next item exceeds the budget', () => {
  const items = [
    { id: 'a', text: 'a'.repeat(400) }, // 100 token
    { id: 'b', text: 'b'.repeat(400) }, // 100 token
    { id: 'c', text: 'c'.repeat(3200) }, // 800 token
  ];
  const packed = packByTokenBudget({ items, budget: 250 });
  assert.deepEqual(packed.items.map((r) => r.id), ['a', 'b']);
  assert.equal(packed.tokens, 200);
  assert.equal(packed.budget, 250);
  assert.equal(packed.dropped, 1);
  assert.equal(packed.truncated, 0);
});

test('a single item exceeding the whole budget is trimmed, not dropped', () => {
  const items = [{ id: 'big', text: 'x'.repeat(4000) }]; // 1000 token
  const packed = packByTokenBudget({ items, budget: 'low' }); // 1500 -> fits
  assert.equal(packed.items.length, 1);
  assert.equal(packed.truncated, 0);

  const tight = packByTokenBudget({ items, budget: 100 });
  assert.equal(tight.items.length, 1);
  assert.equal(tight.truncated, 1);
  assert.ok(tight.items[0].tokens <= 100, `tokens left ${tight.items[0].tokens}`);
  assert.ok(tight.items[0].text.length < 4000);
  assert.equal(tight.items[0].originalTokens, 1000);
});

test('budget trimming always progresses and reports the truncated flag correctly', () => {
  const entry = { id: 'e', text: 'y'.repeat(8000) };
  const cut = cutEntryToBudget({ entry, tokenBudget: 500 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.tokens <= 500);
  assert.ok(cut.text.length > 0 && cut.text.length < 8000);
  assert.equal(entry.text.length, 8000, 'the original is not modified');

  const untouched = cutEntryToBudget({ entry: { id: 'short', text: 'ngắn' }, tokenBudget: 10 });
  assert.equal(untouched.truncated, false);
  assert.equal(untouched.tokens, 1);
});

test('the three budget levels pack the same list at three increasing sizes', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `i${i}`, text: 'z'.repeat(800) })); // 200 tokens/item
  const low = packByTokenBudget({ items, budget: 'low' });
  const mid = packByTokenBudget({ items, budget: 'mid' });
  const high = packByTokenBudget({ items, budget: 'high' });
  assert.equal(low.items.length, 7); // 7 * 200 = 1400 <= 1500, the 8th item overflows
  assert.equal(mid.items.length, 20); // 4000 / 200
  assert.equal(high.items.length, 40); // 12000 > 40 * 200
  assert.ok(low.tokens <= 1500 && mid.tokens <= 4000 && high.tokens <= 12000);
  assert.deepEqual([low.dropped, mid.dropped, high.dropped], [33, 20, 0]);
});

test('the default window is 7 days counting back from now', () => {
  const window = defaultWindow({ now: T0, days: 7 });
  assert.equal(window.endDate, T0);
  assert.equal(window.startDate, T0 - 7 * DAY);
  assert.equal(defaultWindow({ now: T0 }).startDate, T0 - 7 * 24 * 3600000);
});
