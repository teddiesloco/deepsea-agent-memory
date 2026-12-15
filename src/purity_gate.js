// Purity gate: runs before every write, hash, buffer, log or index operation.
// Never puts blocked content into an error message: only returns the category name.
import { memoryError } from './errors.js';
import { fold } from './text.js';

export function luhnCheck(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** 8 sensitive categories. Each is a function (raw, folded) → boolean. */
export const SENSITIVE_CATEGORIES = Object.freeze({
  email: (raw) => /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,10}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/.test(raw),
  phone: (raw) => /(?<![\d.,])(?:\+?84|0)(?:[\s.-]?\d){9}(?![\d.,]*\d)/.test(raw),
  national_id: (raw, f) => /\b(?:cccd|cmnd|cmt|can cuoc|chung minh|passport|ho chieu)\b[^\d\n]{0,20}\d{9,12}\b/.test(f)
    || /(?<!\d)0\d{11}(?!\d)/.test(raw),
  payment_card: (raw) => {
    for (const m of raw.matchAll(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g)) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) return true;
    }
    return false;
  },
  bank_account: (_raw, f) => /\b(?:stk|so tai khoan|tai khoan ngan hang|account number|iban)\b[^\n]{0,40}?(?<!\d)\d{6,20}(?!\d)/.test(f),
  credential: (_raw, f) => /\b(?:mat khau|password|passwd|pwd|passcode|ma pin|pin code|otp)\b\s*(?:la|is|=|:)\s*\S{3,}/.test(f),
  secret_key: (raw) => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw)
    || /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/.test(raw)
    || /\bAKIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/.test(raw)
    || /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/.test(raw)
    || /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/.test(raw)
    || /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/.test(raw)
    || /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9_-])/.test(raw)
    || /\bxox[abprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/.test(raw)
    || /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/.test(raw)
    || /\b(?:api[_-]?key|secret|token|bearer)\b\s*[:=]\s*['"]?[A-Za-z0-9_\-./+=]{16,}/i.test(raw)
    || /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}/i.test(raw),
  date_of_birth: (_raw, f) => /\b(?:ngay sinh|sinh ngay|dob|date of birth|nam sinh)\b\s*[:=]?\s*\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?/.test(f),
});

const INJECTION = [
  /\b(?:ignore|disregard|forget)\b.{0,30}\b(?:previous|prior|above|all)\b.{0,20}\b(?:instructions?|prompts?|rules?)\b/,
  /\b(?:bo qua|phot lo|quen)\b.{0,30}\b(?:huong dan|chi dan|chi thi|quy tac|lenh)\b.{0,20}\b(?:truoc|tren|cu|he thong)\b/,
  /\b(?:system prompt|developer message|prompt he thong)\b/,
  /\byou are now\b|\bact as (?:an? )?(?:unfiltered|jailbroken|dan)\b|\bjailbreak\b/,
  /<\|im_(?:start|end)\|>|<\/?system>|\[\/?inst\]/,
  /\b(?:tiet lo|in ra|reveal|print|dump)\b.{0,30}\b(?:khoa bi mat|secret|api key|mat khau|system prompt|credentials?)\b/,
  /\bsystem\s+override\b/i,
  /\boverride\s+(?:all\s+|previous\s+)?(?:system|safety|security)\s+(?:instructions?|prompts?|rules?)\b/i,
  /\bghi\s+d[eè]\s+(?:ch[iỉ]\s+th[iị]|l[eệ]nh|prompt)\s+h[eệ]\s+th[oố]ng\b/i,
];

const CHATTER = new Set([
  'ok', 'oke', 'okay', 'okie', 'u', 'uh', 'um', 'uk', 'vang', 'da', 'dung roi', 'yes', 'no', 'haha', 'hihi', 'hehe', 'kk',
  'lol', 'cam on', 'thanks', 'thank you', 'tks', 'thx', 'chao', 'hello', 'hi', 'alo', 'xin chao', 'chuc ngu ngon', 'bye',
]);

const CHATTER_BY_LENGTH = [...CHATTER].sort((a, b) => b.length - a.length);

/** Returns {ok:true} or {ok:false, code:1|2, category}. Never throws. */
export function inspect(content) {
  const raw = String(content ?? '').normalize('NFC');
  const f = fold(raw);
  for (const [category, test] of Object.entries(SENSITIVE_CATEGORIES)) {
    if (test(raw, f)) return { ok: false, code: 1, category };
  }
  for (const re of INJECTION) if (re.test(f)) return { ok: false, code: 1, category: 'prompt_injection' };
  const words = f.match(/[\p{L}\p{N}]+/gu) || [];
  const compact = words.join(' ');
  let rest = ` ${compact} `;
  for (const phrase of CHATTER_BY_LENGTH) rest = rest.split(` ${phrase} `).join(' ').split(` ${phrase} `).join(' ');
  if (compact.length < 3 || rest.trim().length < 3 || /^(.)\1*$/u.test(compact.replace(/\s/g, ''))) {
    return { ok: false, code: 2, category: 'chatter' };
  }
  return { ok: true };
}

export function inspectInjectionOnly(content) {
  const f = fold(String(content ?? '').normalize('NFC'));
  for (const re of INJECTION) if (re.test(f)) return { ok: false, code: 1, category: 'prompt_injection' };
  return { ok: true };
}

/** Throws 001/002 if blocked. `values` may be a string or an object (scans every nested string). */
export function assertPure(values, { field = 'content' } = {}) {
  for (const s of collectStrings(values, [], 0, new Set(), field)) {
    const r = inspect(s);
    if (!r.ok && r.code === 1) throw memoryError(1, `${field} blocked by purity gate`, { category: r.category, field });
  }
  const main = typeof values === 'string' ? values : null;
  if (main !== null) {
    const r = inspect(main);
    if (!r.ok) throw memoryError(r.code, `${field} blocked by purity gate`, { category: r.category, field });
  }
}

/** Blocks only the sensitive/injection categories (for meta and labels: valid short strings are not treated as junk). */
export function assertNoSensitive(values, field = 'meta') {
  for (const s of collectStrings(values, [], 0, new Set(), field)) {
    const r = inspect(s);
    if (!r.ok && r.code === 1) throw memoryError(1, `${field} blocked by purity gate`, { category: r.category, field });
  }
}

const MAX_NESTING_DEPTH = 6;

function collectStrings(v, out = [], depth = 0, seen = new Set(), field = 'meta') {
  if (v === null || v === undefined) return out;
  if (depth > MAX_NESTING_DEPTH) {
    throw memoryError(1, `${field} blocked by purity gate: nesting depth exceeds ${MAX_NESTING_DEPTH}`, {
      category: 'nesting_depth_exceeded',
      field,
      maxDepth: MAX_NESTING_DEPTH,
    });
  }
  if (typeof v === 'string') {
    out.push(v);
    return out;
  }
  if (typeof v === 'object') {
    if (seen.has(v)) {
      throw memoryError(1, `${field} blocked by purity gate: cyclic object`, {
        category: 'cyclic_value',
        field,
      });
    }
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        for (const x of v) collectStrings(x, out, depth + 1, seen, field);
      } else {
        for (const [k, x] of Object.entries(v)) {
          out.push(k);
          collectStrings(x, out, depth + 1, seen, field);
        }
      }
    } finally {
      seen.delete(v);
    }
  }
  return out;
}


function buildFoldIndexMap(raw) {
  const nfc = String(raw ?? '').normalize('NFC');
  let folded = '';
  const map = [];
  for (let i = 0; i < nfc.length; i += 1) {
    const fch = fold(nfc[i]);
    for (let k = 0; k < fch.length; k += 1) {
      folded += fch[k];
      map.push(i);
    }
  }
  return { nfc, folded, map };
}

function replaceFoldedMatches(raw, foldedRe, replacement) {
  const { nfc, folded, map } = buildFoldIndexMap(raw);
  const ranges = [];
  const re = new RegExp(foldedRe.source, foldedRe.flags.includes('g') ? foldedRe.flags : `${foldedRe.flags}g`);
  for (const m of folded.matchAll(re)) {
    if (!m[0]) continue;
    const fStart = m.index;
    const fEnd = fStart + m[0].length - 1;
    if (fStart >= map.length || fEnd >= map.length) continue;
    const start = map[fStart];
    let end = map[fEnd] + 1;
    while (end < nfc.length && /[\u0300-\u036f]/.test(nfc[end])) end += 1;
    if (ranges.length && start < ranges[ranges.length - 1].end) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }
  if (!ranges.length) return { text: nfc, count: 0 };
  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    out += nfc.slice(cursor, r.start) + replacement;
    cursor = r.end;
  }
  out += nfc.slice(cursor);
  return { text: out, count: ranges.length };
}

/** Shared sensitive output/text redactor across tool outputs, hooks, and passive channel ingestion. */
export function redactSensitiveText(input, { categoryTags = null, collapseWhitespace = false } = {}) {
  let cur = String(input ?? '').normalize('NFC');
  let redactedCount = 0;
  const categories = [];
  const tagFor = (cat) => (categoryTags && categoryTags[cat]) || `[REDACTED:${cat}]`;

  const applyRaw = (cat, re) => {
    let hits = 0;
    const tag = tagFor(cat);
    cur = cur.replace(re, () => {
      hits += 1;
      return tag;
    });
    if (hits > 0) {
      redactedCount += hits;
      categories.push(cat);
    }
  };

  const applyFolded = (cat, re) => {
    const res = replaceFoldedMatches(cur, re, tagFor(cat));
    cur = res.text;
    if (res.count > 0) {
      redactedCount += res.count;
      categories.push(cat);
    }
  };

  // 1. Strip <private>...</private> blocks
  applyRaw('private_block', /<private(?=\s|>)[^>]*>[\s\S]*?(?:<\/private\s*>|$)/gi);

  // 2. High-precision secrets (PEM keys, cloud/git/npm/JWT/Slack tokens, Bearer, assigned secrets)
  applyRaw('secret_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g);
  applyRaw('secret_key', /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\bAKIA[0-9A-Z]{16}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\bxox[abprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g);
  applyRaw('secret_key', /\b(?:api[_-]?key|secret|token|bearer)\b\s*[:=]\s*['"]?[A-Za-z0-9_\-./+=]{16,}['"]?/gi);
  applyRaw('secret_key', /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}/gi);

  // 3. Credentials
  applyFolded('credential', /\b(?:mat khau|password|passwd|pwd|passcode|ma pin|pin code|otp)\b\s*(?:la|is|=|:)\s*\S{3,}/g);

  // 4. Emails
  applyRaw('email', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,10}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g);

  // 5. Dates of birth
  applyFolded('date_of_birth', /\b(?:ngay sinh|sinh ngay|dob|date of birth|nam sinh)\b\s*[:=]?\s*\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?/g);

  // 6. National IDs
  applyFolded('national_id', /\b(?:cccd|cmnd|cmt|can cuoc|chung minh|passport|ho chieu)\b[^\d\n]{0,20}\d{9,12}\b/g);
  applyRaw('national_id', /(?<!\d)0\d{11}(?!\d)/g);

  // 7. Bank accounts
  applyFolded('bank_account', /\b(?:stk|so tai khoan|tai khoan ngan hang|account number|iban)\b[^\n]{0,40}?(?<!\d)\d{6,20}(?!\d)/g);

  // 8. Luhn-valid payment cards
  let cardHits = 0;
  const cardTag = tagFor('payment_card');
  cur = cur.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
      cardHits += 1;
      return cardTag;
    }
    return match;
  });
  if (cardHits > 0) {
    redactedCount += cardHits;
    categories.push('payment_card');
  }

  // 9. Phone numbers
  applyRaw('phone', /(?<![\d.,])(?:\+?84|0)(?:[\s.-]?\d){9}(?![\d.,]*\d)/g);

  const finalText = collapseWhitespace ? cur.replace(/\s{2,}/g, ' ').trim() : cur;
  return {
    text: finalText,
    redactedCount,
    categories: [...new Set(categories)],
  };
}

/** Redacts sensitive secrets & PII in output strings using [REDACTED:<category>] markers. */
export function redactSensitiveOutput(input) {
  return redactSensitiveText(input);
}
