// Portions derived from third-party code under the MIT licence. Copyright (c) 2025 Vectorize AI, Inc. See THIRD_PARTY_NOTICES.md.
//
// Pure-ESM port (stdlib only): anchors `event_date`, extracts facts with deterministic rules for
// Vietnamese, normalizes entity names and resolves entities without an LLM.
//
// Algorithm notes:
//   - Temporal anchoring -> relative anchors (day offset) + normalization to UTC midnight.
//   - Flexible date parsing -> reads absolute dates, rejects non-existent dates and sentinel years 1 / 9999.
//   - Candidate resolution -> candidate scoring, threshold >= threshold.
//   - Token matching -> token-wise matching; the JS version uses token Jaccard (see `resolveEntity`).
//
// Intentional differences from the Python version:
//   - No LLM call, no DB query: everything is a pure function over strings.
//   - `now` is always passed in (a parameter default), the logic never reads the clock internally.
//   - Resolution score = token Jaccard after normalization, boosted to 1.0 when the normalized name matches
//     exactly (in place of the original's weighted sum of name + co-occurrence + time).

/* ------------------------------------------------------------------ */
/* String utilities                                                   */
/* ------------------------------------------------------------------ */

const COMBINING_MARKS = /[\u0300-\u036f]/g;

/**
 * Folds one character to its lowercase, diacritic-free form. Returns a string (may be empty or multi-character).
 * @param {string} ch
 * @returns {string}
 */
function foldChar(ch) {
  if (ch === '\u0111' || ch === '\u0110') return 'd'; // d gach ngang
  return ch.normalize('NFD').replace(COMBINING_MARKS, '').toLowerCase();
}

/**
 * Folds a whole string while keeping a `folded index -> original index` map
 * so the original substring (keeping Vietnamese diacritics) can be recovered when reporting `matched`.
 * @param {string} text
 * @returns {{ folded: string, indexMap: number[] }}
 */
function foldWithMap(text) {
  const foldedParts = [];
  const indexMap = [];
  for (let i = 0; i < text.length; i += 1) {
    const normalized = text[i].normalize('NFC');
    for (const ch of normalized) {
      const folded = foldChar(ch);
      for (const out of folded) {
        foldedParts.push(out);
        indexMap.push(i);
      }
    }
  }
  return { folded: foldedParts.join(''), indexMap };
}

/**
 * Folds a string to its lowercase, diacritic-free form, regardless of position.
 * @param {string} text
 * @returns {string}
 */
function foldText(text) {
  return foldWithMap(text).folded;
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ------------------------------------------------------------------ */
/* Relative time anchors                                             */
/* ------------------------------------------------------------------ */

/**
 * Vietnamese relative anchors -> day offset. Both accented and unaccented forms.
 * Values fixed per the requirement: hôm qua -1, hôm nay 0, ngày mai +1, tuần -7/+7,
 * tháng -30/+30, năm ngoái -365, sang năm +365.
 * @type {Readonly<Record<string, number>>}
 */
export const RELATIVE_VI_PATTERNS = Object.freeze({
  'hôm qua': -1,
  'hom qua': -1,
  'hôm nay': 0,
  'hom nay': 0,
  'ngày mai': 1,
  'ngay mai': 1,
  'tuần trước': -7,
  'tuan truoc': -7,
  'tuần sau': 7,
  'tuan sau': 7,
  'tháng trước': -30,
  'thang truoc': -30,
  'tháng sau': 30,
  'thang sau': 30,
  'năm ngoái': -365,
  'nam ngoai': -365,
  'sang năm': 365,
  'sang nam': 365,
});

/**
 * Pre-folded lookup table, sorted longest phrase first (avoids partially matching a longer phrase).
 * @returns {Array<{ phrase: string, offset: number }>}
 */
function buildRelativeIndex() {
  const byFolded = new Map();
  for (const [phrase, offset] of Object.entries(RELATIVE_VI_PATTERNS)) {
    const key = foldText(phrase);
    if (!key) continue;
    if (!byFolded.has(key)) byFolded.set(key, offset);
  }
  return [...byFolded.entries()]
    .map(([phrase, offset]) => ({ phrase, offset }))
    .sort((a, b) => b.phrase.length - a.phrase.length || a.phrase.localeCompare(b.phrase));
}

const RELATIVE_INDEX = buildRelativeIndex();

/* ------------------------------------------------------------------ */
/* Absolute dates                                                    */
/* ------------------------------------------------------------------ */

const RE_ISO_DATE = /(\d{4})-(\d{1,2})-(\d{1,2})/g;
const RE_DMY_DATE = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})/g;

/**
 * @param {number} year
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @returns {boolean} true when it is a date that really exists on the calendar
 */
function isValidYmd(year, month, day) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * @param {number} n
 * @param {number} width
 * @returns {string}
 */
function pad(n, width) {
  return String(n).padStart(width, '0');
}

/**
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {string} `yyyy-mm-dd`
 */
function formatYmd(year, month, day) {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/**
 * Converts `now` (Date | string | number) into a valid Date, or null.
 * @param {Date|string|number|null|undefined} value
 * @returns {Date|null}
 */
function toValidDate(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * ISO-form anchor; null when `now` cannot be read.
 * @param {Date|string|number|null|undefined} value
 * @returns {string|null}
 */
function toIsoAnchor(value) {
  const date = toValidDate(value);
  if (!date) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  }
  return date.toISOString();
}

/**
 * Finds the earliest absolute date in the string (by position of occurrence).
 * @param {string} text
 * @returns {{ eventDate: string, matched: string, index: number } | null}
 */
function findExplicitDate(text) {
  let best = null;
  const scan = (re, toParts) => {
    re.lastIndex = 0;
    let m = re.exec(text);
    while (m !== null) {
      const parts = toParts(m);
      if (isValidYmd(parts.year, parts.month, parts.day)) {
        const candidate = {
          eventDate: formatYmd(parts.year, parts.month, parts.day),
          matched: m[0],
          index: m.index,
        };
        if (best === null || candidate.index < best.index) best = candidate;
      }
      m = re.exec(text);
    }
  };
  scan(RE_ISO_DATE, (m) => ({
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
  }));
  scan(RE_DMY_DATE, (m) => ({
    day: Number(m[1]),
    month: Number(m[2]),
    year: Number(m[3]),
  }));
  return best;
}

/**
 * Finds the earliest relative anchor; at the same position takes the longer phrase.
 * @param {string} text
 * @returns {{ offset: number, start: number, end: number, matched: string } | null}
 */
function findRelativeMarker(text) {
  const { folded, indexMap } = foldWithMap(text);
  let best = null;
  for (const { phrase, offset } of RELATIVE_INDEX) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`, 'gu');
    let m = re.exec(folded);
    while (m !== null) {
      const start = m.index;
      const end = start + phrase.length;
      const better =
        best === null ||
        start < best.start ||
        (start === best.start && end - start > best.end - best.start);
      if (better) {
        const originalStart = indexMap[start];
        const originalEnd = indexMap[end - 1] + 1;
        best = { offset, start, end, matched: text.slice(originalStart, originalEnd) };
      }
      m = re.exec(folded);
    }
  }
  return best;
}

/**
 * Anchors the event date for a text passage.
 *
 * Absolute dates (`dd/mm/yyyy`, `yyyy-mm-dd`) take priority, like the original: a relative anchor is only
 * a fallback when there is no absolute date.
 *
 * @param {string} text
 * @param {{ now?: Date|string|number }} [options] reference instant, must be passed when determinism is needed
 * @returns {{ eventDate: string|null, matched: string|null, source: 'explicit'|'relative'|null }}
 */
export function resolveEventDate(text, { now = new Date() } = {}) {
  const empty = { eventDate: null, matched: null, source: null };
  if (typeof text !== 'string' || text.length === 0) return empty;

  const explicit = findExplicitDate(text);
  if (explicit) {
    return { eventDate: explicit.eventDate, matched: explicit.matched, source: 'explicit' };
  }

  const relative = findRelativeMarker(text);
  if (!relative) return empty;

  const base = toValidDate(now);
  if (!base) return empty;

  const shifted = new Date(
    Date.UTC(
      base.getUTCFullYear(),
      base.getUTCMonth(),
      base.getUTCDate() + relative.offset,
    ),
  );
  return {
    eventDate: formatYmd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate()),
    matched: relative.matched,
    source: 'relative',
  };
}

/* ------------------------------------------------------------------ */
/* Money                                                             */
/* ------------------------------------------------------------------ */

const MONEY_UNITS = new Map([
  ['trieu', 'triệu'],
  ['tr', 'triệu'],
  ['ti', 'tỷ'],
  ['ty', 'tỷ'],
  ['nghin', 'nghìn'],
  ['ngan', 'nghìn'],
  ['dong', 'đồng'],
  ['vnd', 'đồng'],
  ['usd', 'USD'],
]);

const RE_MONEY = /(\d+(?:[.,]\d+)?)\s*([\p{L}]{1,8})/gu;

/**
 * Normalizes money phrases: `80tr` -> `80 triệu`, `1,5 ty` -> `1,5 tỷ`. Phrases that are not units are left unchanged.
 * @param {string} text
 * @returns {string}
 */
function normalizeMoney(text) {
  return text.replace(RE_MONEY, (whole, amount, unit) => {
    const canonical = MONEY_UNITS.get(foldText(unit));
    return canonical ? `${amount} ${canonical}` : whole;
  });
}

/**
 * @param {string} text
 * @returns {boolean} true when the passage contains at least one money phrase
 */
function hasMoney(text) {
  RE_MONEY.lastIndex = 0;
  let m = RE_MONEY.exec(text);
  while (m !== null) {
    if (MONEY_UNITS.has(foldText(m[2]))) return true;
    m = RE_MONEY.exec(text);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Fact extraction                                                   */
/* ------------------------------------------------------------------ */

// Common verbs after "đã". Multi-word phrases are checked first so they are not cut wrongly.
const VN_VERBS = [
  'ký kết',
  'thanh toán',
  'chuyển khoản',
  'hoàn thành',
  'bàn giao',
  'phê duyệt',
  'cập nhật',
  'đầu tư',
  'chuyển',
  'thanh lý',
  'từ chối',
  'giao',
  'nhận',
  'mua',
  'bán',
  'ký',
  'tạo',
  'xóa',
  'sửa',
  'đặt',
  'gửi',
  'trả',
  'vay',
  'tuyển',
  'tăng',
  'giảm',
  'chốt',
  'đóng',
  'mở',
  'hủy',
  'xuất',
  'nhập',
]
  .map((verb) => verb.normalize('NFC'))
  .sort((a, b) => b.length - a.length);

/**
 * Splits text into clauses. A comma / period / semicolon between two digits
 * (e.g. `1,5 ty`, `80.000`) is kept because it is part of the number.
 * @param {string} text
 * @returns {string[]}
 */
function splitClauses(text) {
  const out = [];
  let buffer = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';
    const next = i + 1 < text.length ? text[i + 1] : '';
    const betweenDigits = /\d/.test(prev) && /\d/.test(next);
    const isSeparator = ch === ',' || ch === ';' || ch === '.' || ch === '\n' || ch === '\r';
    if (isSeparator && betweenDigits) {
      buffer += ch;
      continue;
    }
    if (isSeparator) {
      out.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  out.push(buffer);
  return out.map((part) => part.trim()).filter((part) => part.length > 0);
}

/**
 * @param {string} value
 * @returns {string}
 */
function tidy(value) {
  return value
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.]+/u, '')
    .replace(/[\s,;:]+$/u, '')
    .trim();
}

/**
 * @param {string} clause
 * @returns {{ subject: string, predicate: string, object: string } | null}
 */
function matchFactClause(clause) {
  const text = tidy(clause);
  if (!text) return null;

  // 1. "<A> có <attribute> là <B>"
  const withAttr = /^(.{1,120}?)\s+có\s+(.{1,80}?)\s+là\s+(.+)$/u.exec(text);
  if (withAttr) {
    const subject = tidy(withAttr[1]);
    const attribute = tidy(withAttr[2]);
    const object = tidy(normalizeMoney(withAttr[3]));
    if (subject && attribute && object) {
      return { subject, predicate: `có ${attribute} là`, object };
    }
  }

  // 2. "<A> đã <action> <B>"
  const withVerb = /^(.{1,120}?)\s+đã\s+(.+)$/u.exec(text);
  if (withVerb) {
    const subject = tidy(withVerb[1]);
    const rest = tidy(withVerb[2]);
    if (subject && rest) {
      const verb = VN_VERBS.find(
        (candidate) => rest === candidate || rest.startsWith(`${candidate} `),
      );
      if (verb) {
        const object = tidy(normalizeMoney(rest.slice(verb.length)));
        if (object) return { subject, predicate: `đã ${verb}`, object };
        return null;
      }
      return { subject, predicate: 'đã', object: tidy(normalizeMoney(rest)) };
    }
  }

  // 3. "<A>: <B>" - skip time labels of the form hh:mm (e.g. "10:30")
  const colonIndex = text.indexOf(':');
  if (colonIndex > 0) {
    const left = text.slice(0, colonIndex);
    const right = text.slice(colonIndex + 1);
    const prevChar = text[colonIndex - 1] ?? '';
    const nextChar = text[colonIndex + 1] ?? '';
    const looksLikeTime = /\d/.test(prevChar) && /\d/.test(nextChar);
    if (!looksLikeTime) {
      const subject = tidy(left);
      const object = tidy(normalizeMoney(right));
      if (subject && object && /\p{L}/u.test(subject)) {
        return { subject, predicate: 'là', object };
      }
    }
  }

  // 4. "<A> có <amount>" - shortened form of pattern 1 when the attribute is missing
  const withMoney = /^(.{1,120}?)\s+có\s+(.+)$/u.exec(text);
  if (withMoney) {
    const subject = tidy(withMoney[1]);
    const object = tidy(normalizeMoney(withMoney[2]));
    if (subject && object && hasMoney(withMoney[2])) {
      return { subject, predicate: 'có', object };
    }
  }

  return null;
}

/**
 * Extracts facts with deterministic rules.
 *
 * Each clause yields at most one fact; facts with a duplicate (subject, predicate, object) triple are dropped.
 * `eventDate` comes from `resolveEventDate` over the whole text, `anchor` = `eventDate ?? now`.
 *
 * @param {string} text
 * @param {{ now?: Date|string|number }} [options]
 * @returns {Array<{ subject: string, predicate: string, object: string, eventDate: string|null, anchor: string|null }>}
 */
export function extractFacts(text, { now = new Date() } = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) return [];

  const { eventDate } = resolveEventDate(text, { now });
  const anchor = eventDate ?? toIsoAnchor(now);
  const facts = [];
  const seen = new Set();

  for (const clause of splitClauses(text)) {
    const matched = matchFactClause(clause);
    if (!matched) continue;
    const key = `${matched.subject}\u0000${matched.predicate}\u0000${matched.object}`;
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push({
      subject: matched.subject,
      predicate: matched.predicate,
      object: matched.object,
      eventDate,
      anchor,
    });
  }

  return facts;
}

/* ------------------------------------------------------------------ */
/* Normalization + entity resolution                                  */
/* ------------------------------------------------------------------ */

// Common legal-entity suffixes, in folded form. Long phrases first.
const LEGAL_TOKENS = [
  ['cong', 'ty', 'trach', 'nhiem', 'huu', 'han', 'mtv'],
  ['cong', 'ty', 'trach', 'nhiem', 'huu', 'han'],
  ['cong', 'ty', 'co', 'phan'],
  ['cong', 'ty', 'tnhh', 'mtv'],
  ['cong', 'ty', 'tnhh'],
  ['trach', 'nhiem', 'huu', 'han'],
  ['cong', 'ty', 'cp'],
  ['tnhh', 'mtv'],
  ['cong', 'ty'],
  ['co', 'phan'],
  ['cty'],
  ['tnhh'],
  ['mtv'],
  ['cp'],
];

/**
 * Strips legal-entity phrases at the start or end of the token list, repeating until none remain.
 * Never leaves the list empty: if a removal would empty it, keeps it unchanged.
 * @param {string[]} tokens
 * @returns {string[]}
 */
function stripLegalTokens(tokens) {
  let current = [...tokens];
  let changed = true;
  while (changed) {
    changed = false;
    for (const phrase of LEGAL_TOKENS) {
      for (const atStart of [true, false]) {
        if (phrase.length > current.length) continue;
        const slice = atStart
          ? current.slice(0, phrase.length)
          : current.slice(current.length - phrase.length);
        const isMatch = phrase.every((token, index) => slice[index] === token);
        if (!isMatch) continue;
        const rest = atStart
          ? current.slice(phrase.length)
          : current.slice(0, current.length - phrase.length);
        if (rest.length === 0) continue; // keep at least one token
        current = rest;
        changed = true;
      }
    }
  }
  return current;
}

/**
 * Normalizes an entity name: NFC -> strip Vietnamese diacritics -> lowercase -> strip decorative characters
 * -> collapse whitespace -> strip legal-entity suffixes.
 *
 * @param {string} name
 * @returns {string}
 */
export function normalizeEntityName(name) {
  if (typeof name !== 'string') return '';
  const nfc = name.normalize('NFC');
  const folded = foldText(nfc)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!folded) return '';
  const tokens = folded.split(/\s+/).filter(Boolean);
  const stripped = stripLegalTokens(tokens);
  return stripped.join(' ');
}

/**
 * Jaccard of two token sets.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Picks the best-matching entity candidate by name, without an LLM.
 *
 * Score = token Jaccard after normalization; a normalized name that matches exactly is boosted to 1.0.
 * Only returns when the score >= threshold (default 0.85).
 *
 * @param {string} name name to resolve
 * @param {Array<{ id?: string, name?: string, canonical_name?: string }>} candidates
 * @param {{ threshold?: number }} [options]
 * @returns {{ id: string, name: string, score: number } | null}
 */
export function resolveEntity(name, candidates, { threshold = 0.85 } = {}) {
  if (typeof name !== 'string' || !Array.isArray(candidates)) return null;
  const target = normalizeEntityName(name);
  if (!target) return null;
  const targetTokens = new Set(target.split(' '));

  let best = null;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const candidateName =
      typeof candidate.name === 'string'
        ? candidate.name
        : typeof candidate.canonical_name === 'string'
          ? candidate.canonical_name
          : null;
    if (!candidateName) continue;
    const normalized = normalizeEntityName(candidateName);
    if (!normalized) continue;

    const score =
      normalized === target ? 1 : jaccard(targetTokens, new Set(normalized.split(' ')));

    if (best === null || score > best.score) {
      best = { id: candidate.id, name: candidateName, score };
    }
  }

  if (best === null) return null;
  return best.score >= threshold ? best : null;
}
