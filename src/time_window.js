// Time branch of recall: finds a time expression in the question and returns a half-open window [start, end).
// Rewritten from the Go side of the product itself (internal/memory/timewindow.go, same owner),
// adding "last/previous N days" as a recall rule. Matches on diacritic-folded text.
import { fold } from './text.js';

export const DEFAULT_TZ_OFFSET_HOURS = 7;
const DAY = 86_400_000;

const RE = {
  iso: /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/,
  dmy: /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/,
  monthNum: /\bthang (\d{1,2})(?:\s*(?:nam|\/|-)\s*(\d{4}))?\b/,
  yearNum: /\bnam (\d{4})\b/,
  nDays: /\b(\d{1,3}) (?:ngay|days?) (?:qua|truoc|gan day|gan nhat|vua qua|ago)\b|\b(?:last|past) (\d{1,3}) days?\b/,
  dayBefore: /\bhom kia\b/,
  yesterday: /\b(?:hom qua|yesterday)\b/,
  today: /\b(?:hom nay|today)\b/,
  lastWeek: /\b(?:tuan truoc|tuan roi|last week)\b/,
  thisWeek: /\b(?:tuan nay|this week)\b/,
  lastMonth: /\b(?:thang truoc|thang roi|last month)\b/,
  thisMonth: /\b(?:thang nay|this month)\b/,
  lastYear: /\b(?:nam ngoai|nam truoc|last year)\b/,
};

/** Wall clock in the configured timezone: returns {y, m, d, wd} of `now`. */
function wall(now, tzHours) {
  const t = new Date(now + tzHours * 3_600_000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), wd: t.getUTCDay() };
}

/** UTC instant (ms) of 00:00 on day y-m-d in the configured timezone. */
const at = (y, m, d, tzHours) => Date.UTC(y, m - 1, d) - tzHours * 3_600_000;

function validDate(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return m >= 1 && m <= 12 && t.getUTCDate() === d && t.getUTCFullYear() === y;
}

/**
 * Window of the first time expression. Explicit dates are checked before relative words.
 * @returns {{start:number, end:number, matched:string}|null}
 */
export function parseTimeWindow(text, now = Date.now(), tzHours = DEFAULT_TZ_OFFSET_HOURS) {
  const s = fold(text);
  const w = wall(now, tzHours);
  const day = (y, m, d, matched) => ({ start: at(y, m, d, tzHours), end: at(y, m, d, tzHours) + DAY, matched });
  let g = s.match(RE.iso);
  if (g && validDate(+g[1], +g[2], +g[3])) return day(+g[1], +g[2], +g[3], g[0]);
  g = s.match(RE.dmy);
  if (g && validDate(+g[3], +g[2], +g[1])) return day(+g[3], +g[2], +g[1], g[0]);
  const today = at(w.y, w.m, w.d, tzHours);
  const weekStart = today - ((w.wd + 6) % 7) * DAY;
  const monthStart = (dy, dm) => {
    const t = new Date(Date.UTC(w.y + dy, w.m - 1 + dm, 1));
    return at(t.getUTCFullYear(), t.getUTCMonth() + 1, 1, tzHours);
  };
  g = s.match(RE.nDays);
  if (g) {
    const n = Number(g[1] ?? g[2]);
    if (n >= 1) return { start: today - (n - 1) * DAY, end: today + DAY, matched: g[0] };
  }
  const rel = [
    [RE.dayBefore, () => [today - 2 * DAY, today - DAY]],
    [RE.yesterday, () => [today - DAY, today]],
    [RE.today, () => [today, today + DAY]],
    [RE.lastWeek, () => [weekStart - 7 * DAY, weekStart]],
    [RE.thisWeek, () => [weekStart, weekStart + 7 * DAY]],
    [RE.lastMonth, () => [monthStart(0, -1), monthStart(0, 0)]],
    [RE.thisMonth, () => [monthStart(0, 0), monthStart(0, 1)]],
    [RE.lastYear, () => [at(w.y - 1, 1, 1, tzHours), at(w.y, 1, 1, tzHours)]],
  ];
  for (const [re, fn] of rel) {
    const m = s.match(re);
    if (m) {
      const [start, end] = fn();
      return { start, end, matched: m[0] };
    }
  }
  g = s.match(RE.monthNum);
  if (g) {
    const m = +g[1];
    if (m >= 1 && m <= 12) {
      let y = w.y;
      if (g[2]) y = +g[2];
      else if (m > w.m) y -= 1;
      const start = at(y, m, 1, tzHours);
      const next = new Date(Date.UTC(y, m, 1));
      return { start, end: at(next.getUTCFullYear(), next.getUTCMonth() + 1, 1, tzHours), matched: g[0] };
    }
  }
  g = s.match(RE.yearNum);
  if (g) return { start: at(+g[1], 1, 1, tzHours), end: at(+g[1] + 1, 1, 1, tzHours), matched: g[0] };
  return null;
}

/** Splits the window into n equal intervals covering all of [start, end). */
export function splitWindow({ start, end }, n = 8) {
  const out = [];
  const span = end - start;
  for (let i = 0; i < n; i += 1) {
    out.push({ start: start + Math.floor((span * i) / n), end: i === n - 1 ? end : start + Math.floor((span * (i + 1)) / n) });
  }
  return out;
}

/** Date as YYYY-MM-DD for the ms value in the configured timezone. */
export function ymd(ms, tzHours = DEFAULT_TZ_OFFSET_HOURS) {
  const w = wall(ms, tzHours);
  return `${w.y}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/** Ms of 00:00 on the date YYYY-MM-DD in the configured timezone, or null. */
export function dayStart(ymdString, tzHours = DEFAULT_TZ_OFFSET_HOURS) {
  const g = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymdString ?? ''));
  if (!g || !validDate(+g[1], +g[2], +g[3])) return null;
  return at(+g[1], +g[2], +g[3], tzHours);
}
