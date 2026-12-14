// Purity gate: runs before every write, hash, buffer, log or index operation.
// Never puts blocked content into an error message: only returns the category name.
import { memoryError } from './errors.js';
import { fold } from './text.js';

function luhn(digits) {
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
    for (const m of raw.matchAll(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g)) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
    }
    return false;
  },
  bank_account: (_raw, f) => /\b(?:stk|so tai khoan|tai khoan ngan hang|account number|iban)\b[^\n]{0,40}?(?<!\d)\d{6,20}(?!\d)/.test(f),
  credential: (_raw, f) => /\b(?:mat khau|password|passwd|pwd|passcode|ma pin|pin code|otp)\b\s*(?:la|is|=|:)\s*\S{3,}/.test(f),
  secret_key: (raw) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(raw)
    || /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9]{16,}\b/.test(raw)
    || /\bAKIA[0-9A-Z]{16}\b/.test(raw)
    || /\bgh[pousr]_[A-Za-z0-9]{30,}\b/.test(raw)
    || /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/.test(raw)
    || /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/.test(raw)
    || /\b(?:api[_-]?key|secret|token|bearer)\b\s*[:=]\s*['"]?[A-Za-z0-9_\-./+]{16,}/i.test(raw),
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
