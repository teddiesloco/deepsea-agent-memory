// Deterministic, zero-dependency compression fidelity probes (dates, numbers, identifiers, decisions, entities).
import { fold } from '../text.js';
import { invalid } from '../errors.js';

export const PROBE_KINDS = Object.freeze(['dates', 'numbers', 'identifiers', 'decisions', 'entities']);

const MAX_PROBES_CAP = 100;

const ENTITY_STOP = new Set([
  'MUST', 'NEVER', 'NOT', 'AND', 'THE', 'FOR', 'WITH', 'FROM', 'THIS', 'THAT',
  'DECIDED', 'APPROVED', 'REJECTED', 'ROLLED', 'BACK', 'VND', 'USD', 'EUR',
]);

const POLARITY_TOKENS = new Set([
  'not', 'never', 'cam', 'khong', 'rejected', 'tu', 'choi', 'rolled', 'back', 'avoid', 'forbid',
]);

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addUnique(buckets, seen, kind, rawValue) {
  const value = String(rawValue ?? '').trim().replace(/\s+/g, ' ');
  if (!value || value.length < 2) return;
  const normalized = fold(value).replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length < 2) return;
  const key = `${kind}|${normalized}`;
  if (seen.has(key)) return;
  seen.add(key);
  buckets[kind].push({ kind, value, normalized });
}

function tokenizeFolded(foldedText) {
  const out = [];
  for (const m of String(foldedText ?? '').matchAll(/[a-z0-9]{2,}/g)) {
    out.push(m[0]);
  }
  return out;
}

/**
 * Extracts deterministic fidelity probes across 5 semantic categories from originalText.
 * Caps output fairly across categories up to maxProbes (default 24).
 */
export function extractCompressionProbes(originalText, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const rawMax = safeOpts.maxProbes === undefined ? 24 : safeOpts.maxProbes;
  if (typeof rawMax === 'boolean' || typeof rawMax === 'object') {
    throw invalid('maxProbes must be an integer between 1 and 100', { field: 'maxProbes' });
  }
  const cap = Number(rawMax);
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_PROBES_CAP) {
    throw invalid('maxProbes must be an integer between 1 and 100', { field: 'maxProbes' });
  }
  const text = String(originalText ?? '').normalize('NFC');
  const countsByKind = { dates: 0, numbers: 0, identifiers: 0, decisions: 0, entities: 0 };
  if (!text.trim()) return { probes: [], countsByKind };

  const buckets = { dates: [], numbers: [], identifiers: [], decisions: [], entities: [] };
  const seen = new Set();
  const occupiedSpans = [];
  const markSpan = (start, end) => occupiedSpans.push([start, end]);
  const overlapsOccupied = (start, end) => occupiedSpans.some(([a, b]) => start < b && end > a);

  // 1. Dates (ISO, DD/MM/YYYY, YYYY-MM, Q1..Q4 YYYY)
  const isoDates = [];
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\p{L}\p{N}_])/gu)) {
    isoDates.push(m[0]);
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'dates', m[0]);
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])(?:0?[1-9]|[12]\d|3[01])[/.-](?:0?[1-9]|1[0-2])[/.-](?:19|20)\d{2}(?![\p{L}\p{N}_])/gu)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'dates', m[0]);
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])(?![\p{L}\p{N}_-])/gu)) {
    if (!isoDates.some((d) => d.startsWith(m[0]))) {
      markSpan(m.index, m.index + m[0].length);
      addUnique(buckets, seen, 'dates', m[0]);
    }
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])Q[1-4][\s/-]?(?:19|20)\d{2}(?![\p{L}\p{N}_])/giu)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'dates', m[0]);
  }

  // 2. Identifiers (evidence handles, [src@rev], ticket IDs, paths, snake_case, camelCase)
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])ev1_[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'identifiers', m[0]);
  }
  for (const m of text.matchAll(/\[[A-Za-z0-9._:-]+@\d+\]/g)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'identifiers', m[0]);
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])[A-Z]{2,8}-\d{1,6}(?![A-Za-z0-9_])/g)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'identifiers', m[0]);
  }
  for (const m of text.matchAll(/(?:^|[\s(`'"\[])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/g)) {
    const start = m.index + (m[0].length - m[1].length);
    markSpan(start, start + m[1].length);
    addUnique(buckets, seen, 'identifiers', m[1]);
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])[a-z][a-z0-9]{1,20}_[a-z0-9_]{2,32}(?![A-Za-z0-9_])/g)) {
    if (!m[0].startsWith('ev1_')) {
      markSpan(m.index, m.index + m[0].length);
      addUnique(buckets, seen, 'identifiers', m[0]);
    }
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])[a-z]{2,15}[A-Z][A-Za-z0-9]{2,25}(?![A-Za-z0-9_])/g)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'identifiers', m[0]);
  }

  // 3. Numbers (versions, currency/percentage/unit metrics, significant standalone integers/decimals)
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])v\d+\.\d+(?:\.\d+)?(?![\p{L}\p{N}_])/giu)) {
    markSpan(m.index, m.index + m[0].length);
    addUnique(buckets, seen, 'numbers', m[0]);
  }
  // Bounded digit/separator class avoids quadratic backtracking; Unicode-safe trailing lookahead handles %, VNĐ, tỷ
  const metricRe = /(?:[$€£¥₫]\s?\d[\d.,]{0,20}(?![\d])|(?<![\p{L}\p{N}_.,])\d[\d.,]{0,20}\s?(?:%(?![\p{L}\p{N}])|(?:VND|VNĐ|USD|EUR|triệu|tỷ|ms|GB|MB|KB|qps)(?![\p{L}\p{N}_])))/giu;
  for (const m of text.matchAll(metricRe)) {
    if (!overlapsOccupied(m.index, m.index + m[0].length)) {
      markSpan(m.index, m.index + m[0].length);
      addUnique(buckets, seen, 'numbers', m[0]);
    }
  }
  const standaloneNumRe = /(?<![\p{L}\p{N}_/:-])(?<!\d[.,])(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{3,}(?:\.\d+)?)(?![\p{L}\p{N}_/:-])(?![.,]\d)/gu;
  for (const m of text.matchAll(standaloneNumRe)) {
    if (!overlapsOccupied(m.index, m.index + m[0].length)) {
      markSpan(m.index, m.index + m[0].length);
      addUnique(buckets, seen, 'numbers', m[0]);
    }
  }

  // 4. Decisions (Vietnamese + English imperative / decision clauses)
  const decisionRe = /(?:^|[\s,.;:(\[])((?:quyết định|chốt|bắt buộc|cấm|không được|đã duyệt|từ chối|MUST NOT|MUST|NEVER|DECIDED|APPROVED|REJECTED|ROLLED BACK)(?![\p{L}\p{N}_])[^.;!\n?]{4,72})/giu;
  for (const m of text.matchAll(decisionRe)) {
    addUnique(buckets, seen, 'decisions', m[1]);
  }

  // 5. Entities (Unicode multi-word capitalized proper names + ALL-CAPS acronyms >= 3 chars)
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])[\p{Lu}][\p{Ll}]{1,20}(?:\s+[\p{Lu}][\p{Ll}]{1,20}){1,3}(?![\p{L}\p{N}_])/gu)) {
    addUnique(buckets, seen, 'entities', m[0]);
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])[A-Z]{3,10}(?![\p{L}\p{N}_])/gu)) {
    if (!ENTITY_STOP.has(m[0]) && !buckets.identifiers.some((p) => p.value.includes(m[0]))) {
      addUnique(buckets, seen, 'entities', m[0]);
    }
  }

  // Round-robin pick up to cap for balanced coverage across all 5 categories
  const probes = [];
  const cursors = { dates: 0, numbers: 0, identifiers: 0, decisions: 0, entities: 0 };
  while (probes.length < cap) {
    let addedAny = false;
    for (const kind of PROBE_KINDS) {
      if (probes.length >= cap) break;
      const list = buckets[kind];
      if (cursors[kind] < list.length) {
        probes.push(list[cursors[kind]]);
        cursors[kind] += 1;
        countsByKind[kind] += 1;
        addedAny = true;
      }
    }
    if (!addedAny) break;
  }

  return { probes, countsByKind };
}

function matchProbe(probe, compressedNfc, compressedFolded, compressedTokenSet) {
  if (!compressedNfc) return false;
  if (probe.kind === 'numbers') {
    const val = probe.value;
    const escaped = escapeRegex(val).replace(/\s+/g, '\\s*');
    const startsDigit = /^\d/.test(val);
    const endsDigit = /\d$/.test(val);
    const endsPercent = val.endsWith('%');
    const prefix = startsDigit ? '(?<!\\d)(?<!\\d[.,])' : '';
    const suffix = endsDigit
      ? '(?!\\d)(?![.,]\\d)'
      : endsPercent
        ? '(?![\\p{L}\\p{N}])'
        : '(?![\\p{L}\\p{N}_])';
    const re = new RegExp(`${prefix}${escaped}${suffix}`, 'iu');
    if (re.test(compressedNfc)) return true;
    const foldedVal = escapeRegex(probe.normalized).replace(/\s+/g, '\\s*');
    const reFold = new RegExp(`${prefix}${foldedVal}${suffix}`, 'iu');
    return reFold.test(compressedFolded);
  }
  if (probe.kind === 'identifiers') {
    const val = probe.value;
    const escaped = escapeRegex(val);
    const prefix = /^[A-Za-z0-9_]/.test(val) ? '(?<![A-Za-z0-9_])' : '';
    const suffix = /[A-Za-z0-9_]$/.test(val) ? '(?![A-Za-z0-9_])' : '';
    const re = new RegExp(`${prefix}${escaped}${suffix}`, 'i');
    return re.test(compressedNfc);
  }
  if (probe.kind === 'dates') {
    const val = probe.value;
    const escaped = escapeRegex(val);
    const prefix = /^[A-Za-z0-9]/.test(val) ? '(?<![A-Za-z0-9])' : '';
    const suffix = /[A-Za-z0-9]$/.test(val) ? '(?![A-Za-z0-9])' : '';
    const re = new RegExp(`${prefix}${escaped}${suffix}`, 'i');
    return re.test(compressedNfc);
  }
  if (probe.kind === 'decisions') {
    const norm = probe.normalized;
    if (compressedFolded.includes(norm)) return true;
    const tokens = tokenizeFolded(norm);
    if (!tokens.length) return false;
    // Polarity / negation guard: every polarity token in the decision must be preserved
    for (const tok of tokens) {
      if (POLARITY_TOKENS.has(tok) && !compressedTokenSet.has(tok)) return false;
    }
    let hits = 0;
    for (const tok of tokens) {
      if (compressedTokenSet.has(tok)) hits += 1;
    }
    return hits / tokens.length >= 0.75;
  }
  // entities
  const escaped = escapeRegex(probe.normalized).replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`);
  return re.test(compressedFolded);
}

/**
 * Evaluates how faithfully compressedText preserves probes extracted from originalText.
 */
export function evaluateCompressionProbes(originalText, compressedText, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const orig = String(originalText ?? '').normalize('NFC');
  const comp = String(compressedText ?? '').normalize('NFC');
  const compFolded = fold(comp);
  const compTokenSet = new Set(tokenizeFolded(compFolded));

  let probes;
  if (Array.isArray(safeOpts.probes)) {
    probes = [];
    for (const p of safeOpts.probes) {
      if (probes.length >= MAX_PROBES_CAP) break;
      if (!p || typeof p.value !== 'string' || !PROBE_KINDS.includes(p.kind)) continue;
      const trimmed = p.value.trim();
      if (!trimmed) continue;
      const norm = typeof p.normalized === 'string' && p.normalized.trim()
        ? p.normalized.trim()
        : fold(trimmed).replace(/\s+/g, ' ').trim();
      if (!norm) continue;
      probes.push({ kind: p.kind, value: trimmed, normalized: norm });
    }
  } else {
    probes = extractCompressionProbes(orig, { maxProbes: safeOpts.maxProbes ?? 24 }).probes;
  }

  const byKind = {};
  for (const kind of PROBE_KINDS) {
    byKind[kind] = { total: 0, preserved: 0, score: 1 };
  }
  const preserved = [];
  const missing = [];

  for (const probe of probes) {
    byKind[probe.kind].total += 1;
    if (matchProbe(probe, comp, compFolded, compTokenSet)) {
      byKind[probe.kind].preserved += 1;
      preserved.push({ kind: probe.kind, value: probe.value });
    } else {
      missing.push({ kind: probe.kind, value: probe.value });
    }
  }

  for (const kind of PROBE_KINDS) {
    const b = byKind[kind];
    b.score = b.total === 0 ? 1 : Number((b.preserved / b.total).toFixed(4));
  }

  const totalProbes = probes.length;
  const preservedCount = preserved.length;
  const retentionScore = totalProbes === 0 ? 1 : Number((preservedCount / totalProbes).toFixed(4));
  const originalChars = orig.length;
  const compressedChars = comp.length;
  const compressionRatio = originalChars > 0 ? Number((compressedChars / originalChars).toFixed(4)) : 1;

  return {
    totalProbes,
    preservedCount,
    retentionScore,
    byKind,
    preserved,
    missing,
    originalChars,
    compressedChars,
    compressionRatio,
  };
}
