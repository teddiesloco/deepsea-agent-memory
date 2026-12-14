// Portions derived from third-party code under the MIT licence. Copyright (c) 2025 Vectorize AI, Inc. See THIRD_PARTY_NOTICES.md.
//
// Selects candidates over 8 time buckets (time-bucket coverage) and packs them to
// a token budget of 1500 / 4000 / 12000. The JS version keeps the three invariants of the original:
//   1. split the window [start, end] into `n_buckets` equal buckets, taking the
//      first-ranked item of every bucket round-robin before the second-ranked;
//   2. an item over budget is trimmed rather than dropped (split, don't drop);
//   3. an item's timestamp is the midpoint of the occurred range when both ends are known.

export const TEMPORAL_COVERAGE_BUCKETS = 8;
export const TEMPORAL_POOL_SIZE = 60;
export const TEMPORAL_ENTRY_POINTS = 10;

/** Three token budget levels per the DeepSea Memory recall contract. */
export const TOKEN_BUDGETS = Object.freeze({ low: 1500, mid: 4000, high: 12000 });

const HOUR_MS = 3600000;

const toMs = (value) => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

/** Effective timestamp: occurred_start → mentioned_at → occurred_end. */
export function coalesceDate(row = {}) {
  return toMs(row.occurredStart ?? row.occurred_start) ?? toMs(row.mentionedAt ?? row.mentioned_at) ?? toMs(row.occurredEnd ?? row.occurred_end);
}

/** Single timestamp used for scoring: midpoint of the occurred range when both ends are known. */
export function bestDate(row = {}) {
  const start = toMs(row.occurredStart ?? row.occurred_start);
  const end = toMs(row.occurredEnd ?? row.occurred_end);
  if (start !== null && end !== null) return start + (end - start) / 2;
  return start ?? end ?? toMs(row.mentionedAt ?? row.mentioned_at);
}

/**
 * Picks `limit` entry points from the similarity-ranked pool, spread evenly across the time window.
 * Returns a new array, does not modify the pool.
 */
export function selectWithTemporalCoverage({ pool = [], startDate, endDate, limit = TEMPORAL_ENTRY_POINTS, nBuckets = TEMPORAL_COVERAGE_BUCKETS } = {}) {
  if (!Array.isArray(pool) || pool.length === 0) return [];
  if (pool.length <= limit) return [...pool];
  const start = toMs(startDate);
  const end = toMs(endDate);
  if (start === null || end === null || end <= start) {
    return [...pool].sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0)).slice(0, limit);
  }
  const span = end - start;
  const bucketOf = (row) => {
    const at = coalesceDate(row);
    if (at === null || span <= 0) return 0;
    const frac = (at - start) / span;
    return Math.max(0, Math.min(Math.trunc(frac * nBuckets), nBuckets - 1));
  };
  const ranked = [...pool].sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0));
  const buckets = new Map();
  for (const row of ranked) {
    const key = bucketOf(row);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const selected = [];
  for (let tier = 0; selected.length < limit; tier += 1) {
    const tierRows = [];
    for (const list of buckets.values()) if (list.length > tier) tierRows.push(list[tier]);
    if (tierRows.length === 0) break;
    tierRows.sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0));
    for (const row of tierRows) if (selected.length < limit) selected.push(row);
  }
  return selected;
}

/**
 * Deterministic token estimate, independent of an external tokenizer: 1 token ≈ 4 characters
 * for Latin text, rounded up, at least 1 when any text remains.
 */
export function estimateTokens(text) {
  const value = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  if (!value) return 0;
  return Math.max(1, Math.ceil(value.length / 4));
}

/** Accepts a budget level (`low`/`mid`/`high`) or a token count; returns a valid token count. */
export function resolveTokenBudget(budget = 'mid') {
  if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) return Math.floor(budget);
  const key = String(budget ?? 'mid').toLowerCase();
  if (Object.hasOwn(TOKEN_BUDGETS, key)) return TOKEN_BUDGETS[key];
  const numeric = Number(key);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  return TOKEN_BUDGETS.mid;
}

/** Trims an over-budget item at ratio 0.95 until it fits, always making progress. */
export function cutEntryToBudget({ entry = {}, tokenBudget = 0, textOf = (item) => item?.text ?? '' } = {}) {
  const original = String(textOf(entry) ?? '');
  let kept = original;
  let tokens = estimateTokens(kept);
  while (kept.length > 0 && tokens > tokenBudget) {
    const ratio = Math.min(1, (tokenBudget / tokens) * 0.95);
    const keep = Math.min(kept.length - 1, Math.max(1, Math.trunc(kept.length * ratio)));
    kept = kept.slice(0, keep);
    tokens = estimateTokens(kept);
  }
  return { ...entry, truncated: kept !== original, originalTokens: estimateTokens(original), tokens, text: kept };
}

/**
 * Greedy packing in order: keeps the ranking, packs until the next item
 * exceeds the budget; a single item exceeding the whole budget is trimmed instead of dropped.
 */
export function packByTokenBudget({ items = [], budget = 'mid', textOf = (item) => item?.text ?? '' } = {}) {
  const total = resolveTokenBudget(budget);
  const packed = [];
  let used = 0;
  let truncated = 0;
  let dropped = 0;
  for (const item of items) {
    const tokens = estimateTokens(textOf(item) ?? '');
    if (used + tokens <= total) {
      packed.push(item);
      used += tokens;
      continue;
    }
    if (used === 0 && tokens > total) {
      const cut = cutEntryToBudget({ entry: item, tokenBudget: total, textOf });
      packed.push(cut);
      used += cut.tokens;
      truncated += 1;
      continue;
    }
    dropped += 1;
  }
  return { items: packed, tokens: used, budget: total, truncated, dropped };
}

/** Default time window when the caller declares none: the last 7 days. */
export function defaultWindow({ now = Date.now(), days = 7 } = {}) {
  const end = toMs(now) ?? Date.now();
  return { startDate: end - days * 24 * HOUR_MS, endDate: end };
}

export const recallBucketsConstants = Object.freeze({
  TEMPORAL_COVERAGE_BUCKETS,
  TEMPORAL_POOL_SIZE,
  TEMPORAL_ENTRY_POINTS,
  TOKEN_BUDGETS,
});
