// Vietnamese-aware text processing: diacritic folding, tokenization, sentence splitting, L0/L1/L2 layering.
import { estimateTokens } from './ports/recall_time_buckets.js';

export { estimateTokens };

/** Diacritic folding: "Đơn hàng" → "don hang". Keeps digits, collapses whitespace. */
export function fold(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/** True when the string contains any Vietnamese/Latin diacritic (including đ/Đ). */
export function hasDiacritics(s) {
  return /[\u00C0-\u024F\u1E00-\u1EFF]/u.test(String(s ?? ''));
}

/** Diacritic-exact stopwords (keeps accented content words like "chó", "chở", "chỗ", "chợ", "cửa", "đồ", "đỗ", "độ", "mã", "đề", "cổ"). */
const STOP_EXACT = new Set([
  'và', 'là', 'của', 'có', 'cho', 'các', 'những', 'một', 'thì', 'mà', 'ở', 'với', 'để', 'được', 'này', 'đó', 'khi',
  'the', 'a', 'an', 'of', 'to', 'and', 'is', 'in', 'on', 'for',
]);

/** Safe folded stopwords used only when the whole input has no diacritics (never strips ambiguous words like cua/cho/do/ma/de/co/o). */
const STOP_UNACCENTED_SAFE = new Set([
  'va', 'la', 'cac', 'nhung', 'mot', 'thi', 'voi', 'duoc', 'nay', 'khi',
]);

/** Normalized words (diacritics kept, lowercase) paired with their folded form. */
export function tokenize(s) {
  const raw = String(s ?? '').toLowerCase().normalize('NFC');
  const accented = hasDiacritics(raw);
  const out = [];
  for (const m of raw.matchAll(/[\p{L}\p{N}]+/gu)) {
    const exact = m[0];
    const folded = fold(exact);
    if (!folded) continue;
    if (accented) {
      if (STOP_EXACT.has(exact)) continue;
    } else if (STOP_EXACT.has(exact) || STOP_UNACCENTED_SAFE.has(folded)) {
      continue;
    }
    out.push({ exact, folded });
  }
  return out;
}

export const foldedTerms = (s) => tokenize(s).map((t) => t.folded);

/**
 * Split into sentences at sentence terminators or line breaks. Returns spans with [start, end) offsets in the original text,
 * joining the spans (minus the whitespace between them) reproduces the original text exactly — no sentence is lost.
 */
export function splitSentences(text, offset = 0) {
  const s = String(text ?? '');
  const out = [];
  let begin = 0;
  const push = (from, to) => {
    const raw = s.slice(from, to);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const start = from + raw.indexOf(trimmed);
    out.push({ text: trimmed, start: offset + start, end: offset + start + trimmed.length });
  };
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\n') {
      push(begin, i);
      begin = i + 1;
    } else if ('.!?…'.includes(ch)) {
      let j = i;
      while (j + 1 < s.length && '.!?…'.includes(s[j + 1])) j += 1;
      if (j + 1 >= s.length || /\s/.test(s[j + 1])) {
        push(begin, j + 1);
        begin = j + 1;
      }
      i = j;
    }
  }
  push(begin, s.length);
  return out;
}

export function splitParagraphs(text) {
  const out = [];
  const s = String(text ?? '');
  const re = /[\s\S]*?(?:\n[ \t]*\n|$)/g;
  for (const m of s.matchAll(re)) {
    if (!m[0]) break;
    const trimmed = m[0].trim();
    if (!trimmed) continue;
    const start = m.index + m[0].indexOf(trimmed);
    out.push({ text: trimmed, start, end: start + trimmed.length });
  }
  return out;
}

const L1_TARGET_CHARS = 1000;
const L1_MIN_SPLIT_CHARS = 240;

function isHeadingParagraph(text) {
  return /^#{1,4}\s+/.test(text);
}

/** Merges adjacent short spans of the same Markdown section (heading + content beneath it) into one L1 chunk <= 1000 chars. */
export function coalesceParagraphs(doc, paras) {
  if (paras.length <= 1) return paras;
  if (!paras.some((p) => isHeadingParagraph(p.text))) return paras;
  const groups = [];
  let cur = null;
  for (const p of paras) {
    if (!cur) {
      cur = { start: p.start, end: p.end, text: doc.slice(p.start, p.end) };
      continue;
    }
    const mergedLen = p.end - cur.start;
    const headingBreak = isHeadingParagraph(p.text) && cur.text.length >= L1_MIN_SPLIT_CHARS;
    if (!headingBreak && mergedLen <= L1_TARGET_CHARS) {
      cur.end = p.end;
      cur.text = doc.slice(cur.start, cur.end);
    } else {
      groups.push(cur);
      cur = { start: p.start, end: p.end, text: doc.slice(p.start, p.end) };
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

/** L0 = sentence, L1 = section-merged paragraph, L2 = document. */
export function layerChunks(content) {
  const doc = String(content ?? '');
  const rawParas = splitParagraphs(doc);
  const L1 = coalesceParagraphs(doc, rawParas);
  const L0 = rawParas.flatMap((p) => splitSentences(p.text, p.start));
  const trimmed = doc.trim();
  const start = doc.indexOf(trimmed);
  const L2 = trimmed ? [{ text: trimmed, start, end: start + trimmed.length }] : [];
  return { L0, L1, L2 };
}

/** Entity: consecutive capitalized phrase (a lone sentence-initial word is not treated as a generic title). */
const HONORIFICS = new Set(['cong', 'cty', 'chi', 'anh', 'em', 'co', 'chu', 'bac', 'ong', 'ba', 'mr', 'mrs', 'ms']);

const CALENDAR_PREFIX = /(?:thu|thang|ngay|chu)\s+$/;

export function extractEntities(text) {
  const found = new Set();
  const s = String(text ?? '').normalize('NFC');
  for (const m of s.matchAll(/(?:\p{Lu}[\p{L}\p{N}]*)(?:\s+\p{Lu}[\p{L}\p{N}]*)*/gu)) {
    const before = s.slice(0, m.index);
    if (CALENDAR_PREFIX.test(fold(before.slice(-8)))) continue;
    const all = m[0].split(/\s+/);
    const words = all.filter((w) => !HONORIFICS.has(fold(w)));
    if (!words.length) continue;
    const atSentenceStart = /(?:^|[.!?…\n:;"“(]\s*)$/.test(before) || before.trim() === '';
    if (atSentenceStart && words.length === 1 && all.length === 1) continue;
    const name = fold(words.join(' '));
    if (name.length >= 2 && !STOP_EXACT.has(name) && !STOP_UNACCENTED_SAFE.has(name)) found.add(name);
  }
  return [...found];
}

/** N-grams 1..3 over folded words (used to match entities from lowercase questions). */
export function ngrams(s, max = 3) {
  const words = String(fold(s)).match(/[\p{L}\p{N}]+/gu) || [];
  const out = new Set();
  for (let i = 0; i < words.length; i += 1) {
    for (let n = 1; n <= max && i + n <= words.length; n += 1) out.add(words.slice(i, i + n).join(' '));
  }
  return [...out];
}


const EN_IRREGULAR_STEMS = Object.freeze({
  went: 'go', goes: 'go', going: 'go', gone: 'go',
  bought: 'buy', buying: 'buy', buys: 'buy',
  taught: 'teach', caught: 'catch', brought: 'bring', thought: 'think', fought: 'fight',
  wrote: 'writ', written: 'writ', writing: 'writ', writes: 'writ', write: 'writ',
  spoke: 'speak', spoken: 'speak', chose: 'choos', chosen: 'choos',
  drove: 'driv', driven: 'driv', took: 'tak', taken: 'tak',
  gave: 'giv', given: 'giv', saw: 'see', seen: 'see',
  knew: 'know', known: 'know', grew: 'grow', grown: 'grow',
  flew: 'fly', flown: 'fly', drew: 'draw', drawn: 'draw',
  ran: 'run', running: 'run', swam: 'swim', swimming: 'swim',
  sang: 'sing', sung: 'sing', began: 'begin', begun: 'begin',
  drank: 'drink', drunk: 'drink', ate: 'eat', eaten: 'eat',
  felt: 'feel', kept: 'keep', slept: 'sleep', left: 'leav',
  met: 'meet', paid: 'pay', said: 'say', sold: 'sell', told: 'tell',
  sent: 'send', spent: 'spend', built: 'build', held: 'hold',
  found: 'find', heard: 'hear', made: 'mak', lost: 'los', won: 'win',
  children: 'child', people: 'person', men: 'man', women: 'woman',
  mice: 'mouse', feet: 'foot', teeth: 'tooth', geese: 'goose',
  studied: 'study', studies: 'study', studying: 'study',
  married: 'marry', marries: 'marry', marrying: 'marry',
  tried: 'try', tries: 'try', trying: 'try',
  carried: 'carry', carries: 'carry', carrying: 'carry',
  hobbies: 'hobby', countries: 'country', cities: 'city', families: 'family',
  activities: 'activity', stories: 'story', memories: 'memory', parties: 'party',
});

const EN_ASCII_WORD_RE = /^[a-z]{4,}$/;

/**
 * Lightweight zero-dependency English morphological stemmer for pure ASCII tokens (>=4 chars).
 * Never runs on Vietnamese diacritic words and never collides with Vietnamese final consonants.
 */
export function enStem(folded) {
  if (!folded || !EN_ASCII_WORD_RE.test(folded)) return folded;
  if (Object.prototype.hasOwnProperty.call(EN_IRREGULAR_STEMS, folded)) {
    return EN_IRREGULAR_STEMS[folded];
  }
  let w = folded;
  if (w.length >= 5 && w.endsWith('ies')) {
    return w.slice(0, -3) + 'y';
  }
  if (w.length >= 5 && w.endsWith('ied')) {
    return w.slice(0, -3) + 'y';
  }
  if (w.length >= 5 && /(?:ches|shes|sses|xes|zes|oes)$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length >= 4 && w.endsWith('s') && !/(?:ss|us|is|os)$/.test(w)) {
    w = w.slice(0, -1);
  }
  if (w.length >= 6 && w.endsWith('ing')) {
    let stem = w.slice(0, -3);
    if (stem.length >= 4 && stem[stem.length - 1] === stem[stem.length - 2] && !/[lsz]$/.test(stem)) {
      stem = stem.slice(0, -1);
    }
    if (stem.length >= 3) w = stem;
  } else if (w.length >= 5 && w.endsWith('ed')) {
    let stem = w.slice(0, -2);
    if (stem.length >= 4 && stem[stem.length - 1] === stem[stem.length - 2] && !/[lsz]$/.test(stem)) {
      stem = stem.slice(0, -1);
    }
    if (stem.length >= 3) w = stem;
  } else if (w.length >= 8 && w.endsWith('ation')) {
    w = w.slice(0, -5);
  } else if (w.length >= 7 && w.endsWith('tion')) {
    w = w.slice(0, -3);
  }
  // Normalize silent trailing -e (e.g. hike/hiked/hiking -> hik, bake/baked/baking -> bak, house/houses -> hous)
  if (w.length >= 4 && w.endsWith('e') && /[bcdfghjkmnprstvwxz]e$/.test(w)) {
    w = w.slice(0, -1);
  }
  return w.length >= 3 ? w : folded;
}

export function escapeXml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Formats a single <evidence> XML element using consistent attribute escaping. */
export function formatEvidenceBlock(item, text, { layer = null, datedLines = false, includeHandlesInContext = false } = {}) {
  const body = datedLines && item.eventDate ? `[${item.eventDate}] ${text}` : text;
  const scopeAttr = item.scopeId ? ` scope="${escapeXml(item.scopeId)}"` : '';
  const srcId = escapeXml(item.source?.sourceId ?? '');
  const rev = escapeXml(String(item.source?.revision ?? ''));
  const recId = escapeXml(item.recordId ?? '');
  const levelAttr = layer ? ` level="${escapeXml(layer)}"` : '';
  const dateAttr = item.eventDate ? ` date="${escapeXml(item.eventDate)}"` : '';
  const handleAttr = includeHandlesInContext && item.evidenceHandle ? ` handle="${escapeXml(item.evidenceHandle)}"` : '';
  return `<evidence${scopeAttr} source="${srcId}@${rev}" record="${recId}"${levelAttr}${dateAttr}${handleAttr}>${escapeXml(body)}</evidence>\n`;
}
