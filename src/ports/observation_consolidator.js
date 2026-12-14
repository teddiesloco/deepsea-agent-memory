// Portions derived from third-party code under the MIT licence. Copyright (c) 2025 Vectorize AI, Inc. See THIRD_PARTY_NOTICES.md.
//
// Observation layer + merge verdict of consolidation, rewritten in pure ESM.
// The Python source uses an LLM to decide; this port replaces it with deterministic rules derived from the original prompt:
//   - _DEDUP_TOP_K = 5, merge threshold consolidation_dedup_threshold (default 0.97).
//   - _DedupDecision: merge | keep  ->  pickDedupCandidate() + classifyVerdict().
//   - verdict enum "unrelated|repeats|changes|ends" (_build_fact_response_model) -> VERDICTS.
//   - _ObservationChange.effect -> applyVerdict(): repeats = add evidence, changes/ends = rewrite.
// No network, no LLM, no external libraries.

/** The four verdicts of the observation merge step. Frozen. */
export const VERDICTS = Object.freeze(['unrelated', 'repeats', 'changes', 'ends']);

/** Cosine threshold for treating a fact as a candidate for an existing observation (consolidation_dedup_threshold). */
export const DEDUP_THRESHOLD = 0.97;

/** Number of nearest observations fetched during dedup (_DEDUP_TOP_K). */
export const DEDUP_TOP_K = 5;

/** Cosine threshold below which topics are treated as entirely different. */
const UNRELATED_SIMILARITY = 0.3;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'with', 'and', 'or', 'but',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'has', 'have', 'had', 'do', 'does',
  'did', 'it', 'its', 'this', 'that', 'these', 'those', 'from', 'as', 'not', 'no', 'so', 'than',
  'then', 'there', 'their', 'his', 'her', 'he', 'she', 'they', 'we', 'i', 'you', 'my', 'your',
  'our', 'us', 'them', 'also', 'still', 'now', 'just', 'very', 'more', 'most',
  'la', 'cua', 'va', 'cho', 'trong', 'voi', 'mot', 'cac', 'nhung', 'da', 'dang', 'se', 'bi',
  'duoc', 'tu', 'den', 'tren', 'duoi', 'ra', 'vao', 'thi', 'ma', 'nay', 'do', 'kia', 'no',
  'ho', 'minh', 'ban', 'toi', 'chung', 'ai', 'gi', 'sao', 'nao', 'luon', 'van', 'rat', 'cung',
]);

const COPULAS = new Set(['is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'la', 'co']);

const END_WORDS = new Set([
  'done', 'finished', 'ended', 'end', 'cancelled', 'canceled', 'cancelled', 'closed', 'stopped',
  'retired', 'sold', 'deleted', 'removed', 'quit', 'left', 'expired', 'terminated', 'resolved',
  'completed', 'halted', 'discontinued', 'archived', 'dead', 'gone',
]);

const END_PHRASES = [
  'da xong', 'da huy', 'da huy bo', 'ket thuc', 'da ket thuc', 'da nghi', 'da nghi viec',
  'da roi', 'da ban', 'da ngung', 'ngung hoat dong', 'khong con', 'da dong cua', 'da chet',
  'da mat', 'het hieu luc', 'khong hoat dong', 'da giai the', 'da thanh ly',
];

const UNITS = new Set([
  'b', 'kb', 'mb', 'gb', 'tb', 'pb', 'ms', 's', 'sec', 'secs', 'min', 'mins', 'h', 'hr', 'hrs',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'usd', 'vnd', 'eur', 'jpy',
  'gbp', 'kg', 'g', 'ton', 'km', 'cm', 'mm', 'm', 'l', 'ml', 'pct', 'percent', 'req', 'qps',
  'rps', 'tps', 'w', 'kw', 'kwh', 'c', 'f',
]);

/**
 * Normalizes text for comparison: strips Vietnamese diacritics and punctuation, lowercases, collapses whitespace.
 * @param {unknown} text
 * @returns {string}
 */
function norm(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function rawTokens(text) {
  const n = norm(text);
  return n ? n.split(' ') : [];
}

function contentTokens(input) {
  const source = Array.isArray(input) ? input : rawTokens(input);
  return source.filter((t) => t && !STOPWORDS.has(t));
}

/**
 * Cosine between two vectors. Returns 0 for empty vectors, different lengths, or non-finite elements.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  const sim = dot / (Math.sqrt(na) * Math.sqrt(nb));
  if (!Number.isFinite(sim)) return 0;
  return Math.min(1, Math.max(-1, sim));
}

function textOf(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  const value = entry.text ?? entry.observation_text ?? entry.observationText ?? entry.fact_text ?? '';
  return value == null ? '' : String(value);
}

function factIdOf(fact) {
  if (!fact || typeof fact !== 'object') return null;
  const value = fact.id ?? fact.factId ?? fact.fact_id ?? null;
  return value == null || value === '' ? null : String(value);
}

function factDateOf(fact) {
  if (!fact || typeof fact !== 'object') return null;
  const value = fact.date ?? fact.factDate ?? fact.fact_date ?? fact.endedAt ?? null;
  return value == null || value === '' ? null : value;
}

function revisionOf(observation) {
  const rev = observation && typeof observation === 'object' ? observation.revision : 0;
  return Number.isInteger(rev) ? rev : 0;
}

// ---------------------------------------------------------------------------
// Subject / aspect (subject, aspect)
// ---------------------------------------------------------------------------

function subjectFromText(text) {
  const tokens = rawTokens(text);
  if (tokens.length === 0) return '';
  const cut = tokens.findIndex((t) => COPULAS.has(t));
  const head = cut > 0 ? tokens.slice(0, cut) : tokens.slice(0, 3);
  return contentTokens(head).join(' ');
}

function subjectOf(entry) {
  const explicit = entry && typeof entry === 'object'
    ? entry.subject ?? entry.about ?? entry.observation_about ?? entry.observationAbout ?? ''
    : '';
  if (String(explicit ?? '').trim()) return String(explicit);
  return subjectFromText(textOf(entry));
}

function aspectOf(entry) {
  const explicit = entry && typeof entry === 'object'
    ? entry.aspect ?? entry.facet ?? entry.attribute ?? ''
    : '';
  if (String(explicit ?? '').trim()) return String(explicit);
  return 'general';
}

function groupKeyOf(entry) {
  return `${norm(subjectOf(entry))}|${norm(aspectOf(entry))}`;
}

function containsAll(haystack, needles) {
  if (needles.length === 0) return true;
  const set = new Set(haystack);
  return needles.every((t) => set.has(t));
}

function unitsOf(text) {
  const found = new Set();
  for (const token of rawTokens(text)) {
    if (UNITS.has(token)) found.add(token);
  }
  return found;
}

function disjoint(a, b) {
  for (const item of a) {
    if (b.has(item)) return false;
  }
  return true;
}

function hasEndSignal(text) {
  const normalized = norm(text);
  if (!normalized) return false;
  for (const phrase of END_PHRASES) {
    if (normalized.includes(phrase)) return true;
  }
  for (const token of rawTokens(text)) {
    if (END_WORDS.has(token)) return true;
  }
  return false;
}

function sharedContentTokens(a, b) {
  const left = new Set(contentTokens(a));
  const right = new Set(contentTokens(b));
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared;
}

// ---------------------------------------------------------------------------
// classifyVerdict
// ---------------------------------------------------------------------------

/**
 * Deterministically decides what a fact does to an observation, without an LLM.
 *
 * Consolidation verdict rules:
 *   1. Different subject, or same subject but different numeric unit -> 'unrelated'.
 *   2. Same content after normalization -> 'repeats'.
 *   3. Fact with an ending signal (đã xong / đã hủy / kết thúc / done / cancelled / ended) -> 'ends'.
 *   4. Same topic but different value / status -> 'changes'.
 *
 * @param {{factText?: string, factDate?: string|Date|null, observation?: object|string, similarity?: number}} input
 * @returns {'unrelated'|'repeats'|'changes'|'ends'}
 */
export function classifyVerdict(input = {}) {
  const { factText, observation, similarity } = input;
  const factNormalized = norm(factText);
  const observationText = textOf(observation);
  const observationNormalized = norm(observationText);
  if (!factNormalized || !observationNormalized) return 'unrelated';

  const subject = subjectOf(observation);
  const subjectTokens = contentTokens(subject);
  if (subjectTokens.length > 0) {
    const factTokens = rawTokens(factText);
    if (!containsAll(factTokens, subjectTokens)) return 'unrelated';
  }

  const factUnits = unitsOf(factText);
  const observationUnits = unitsOf(observationText);
  if (factUnits.size > 0 && observationUnits.size > 0 && disjoint(factUnits, observationUnits)) {
    return 'unrelated';
  }

  if (factNormalized === observationNormalized) return 'repeats';

  if (hasEndSignal(factText)) return 'ends';

  if (Number.isFinite(similarity) && similarity < UNRELATED_SIMILARITY) return 'unrelated';

  if (sharedContentTokens(factText, observationText) > 0) return 'changes';

  return 'unrelated';
}

// ---------------------------------------------------------------------------
// pickDedupCandidate
// ---------------------------------------------------------------------------

/**
 * Picks the nearest observation in the Top-K as the merge candidate (_dedup_adjudicate).
 * Only takes candidates with similarity >= threshold, skips excludeId, takes the highest similarity.
 *
 * @param {number[]} newEmbedding embedding of the new fact / observation
 * @param {Array<{id?: string, observationId?: string, observation_id?: string, similarity?: number, embedding?: number[], vector?: number[]}>} candidates
 * @param {{threshold?: number, topK?: number, excludeId?: string|null}} [options]
 * @returns {{id: string, similarity: number}|null}
 */
export function pickDedupCandidate(newEmbedding, candidates, options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEDUP_THRESHOLD;
  const topK = Number.isFinite(options.topK) ? options.topK : DEDUP_TOP_K;
  const excludeId = options.excludeId ?? null;
  if (!Array.isArray(candidates) || topK <= 0) return null;

  const scored = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const rawId = candidate.id ?? candidate.observationId ?? candidate.observation_id ?? null;
    if (rawId == null || rawId === '') continue;
    const id = String(rawId);
    if (excludeId != null && id === String(excludeId)) continue;
    let similarity;
    if (Number.isFinite(candidate.similarity)) {
      similarity = Number(candidate.similarity);
    } else {
      const vector = candidate.embedding ?? candidate.vector ?? [];
      similarity = cosine(newEmbedding, vector);
    }
    if (!Number.isFinite(similarity)) continue;
    scored.push({ id, similarity });
  }
  if (scored.length === 0) return null;

  scored.sort((a, b) => (b.similarity - a.similarity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const head = scored.slice(0, Math.floor(topK));
  const best = head.find((item) => item.similarity >= threshold);
  return best ? { id: best.id, similarity: best.similarity } : null;
}

// ---------------------------------------------------------------------------
// applyVerdict
// ---------------------------------------------------------------------------

function cloneObservation(observation) {
  if (!observation || typeof observation !== 'object') return observation;
  return {
    ...observation,
    factIds: Array.isArray(observation.factIds) ? [...observation.factIds] : [],
  };
}

function citedFact(fact, fallbackId) {
  if (factIdOf(fact) != null) return fact;
  return { ...(fact && typeof fact === 'object' ? fact : { text: fact }), id: fallbackId };
}

/**
 * Applies a verdict to an observation, immutably: never modifies the passed-in observation or fact.
 *
 * @param {object|string} observation current observation
 * @param {'unrelated'|'repeats'|'changes'|'ends'} verdict
 * @param {{id?: string, factId?: string, fact_id?: string, text?: string, date?: string|Date|null}} fact
 * @returns {{observation: object, touched: boolean}}
 */
export function applyVerdict(observation, verdict, fact) {
  if (!VERDICTS.includes(verdict)) {
    throw new TypeError(`Unknown verdict: ${String(verdict)}`);
  }
  const base = observation && typeof observation === 'object'
    ? observation
    : { text: textOf(observation) };

  if (verdict === 'unrelated') {
    return { observation: base, touched: false };
  }

  const factId = factIdOf(fact);
  if (factId == null) {
    throw new TypeError('applyVerdict requires fact.id (or fact.factId) to cite the fact');
  }

  const factIds = Array.isArray(base.factIds) ? [...base.factIds] : [];
  if (!factIds.includes(factId)) factIds.push(factId);

  if (verdict === 'repeats') {
    return { observation: { ...base, factIds }, touched: true };
  }

  if (verdict === 'changes') {
    return {
      observation: {
        ...base,
        text: textOf(fact),
        previousText: textOf(base),
        revision: revisionOf(base) + 1,
        factIds,
      },
      touched: true,
    };
  }

  // ends
  return {
    observation: {
      ...base,
      status: 'ended',
      endedAt: factDateOf(fact) ?? base.endedAt ?? null,
      factIds,
    },
    touched: true,
  };
}

// ---------------------------------------------------------------------------
// consolidate
// ---------------------------------------------------------------------------

function newObservationFromFact(fact, factId) {
  return {
    id: `obs-${factId}`,
    subject: subjectOf(fact) || null,
    aspect: aspectOf(fact) || null,
    text: textOf(fact),
    factIds: [factId],
    revision: 0,
    status: 'active',
    createdAt: factDateOf(fact),
  };
}

/**
 * One consolidation pass: groups facts by (subject, aspect), blocks merging when cosine >= threshold
 * with an existing observation (pickDedupCandidate), then applies the verdict.
 *
 * `report.merged` = number of new observations created in this pass (facts that found no
 * candidate >= threshold, or verdict 'unrelated').
 *
 * @param {object[]} observations
 * @param {object[]} facts
 * @param {{embed: (text: string) => number[]|Promise<number[]>, threshold?: number, topK?: number}} options
 * @returns {Promise<{observations: object[], report: {repeats: number, changes: number, ends: number, unrelated: number, merged: number}}>}
 */
export async function consolidate(observations = [], facts = [], options = {}) {
  const embed = options.embed;
  if (typeof embed !== 'function') {
    throw new TypeError('consolidate(observations, facts, { embed }) requires an embed function');
  }
  if (!Array.isArray(observations) || !Array.isArray(facts)) {
    throw new TypeError('consolidate expects arrays of observations and facts');
  }
  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEDUP_THRESHOLD;
  const topK = Number.isFinite(options.topK) ? options.topK : DEDUP_TOP_K;

  const report = { repeats: 0, changes: 0, ends: 0, unrelated: 0, merged: 0 };
  const work = observations.map(cloneObservation);
  const embeddingCache = new Map();
  let autoFactId = 0;

  const embedText = async (cacheKey, text) => {
    if (embeddingCache.has(cacheKey)) return embeddingCache.get(cacheKey);
    const vector = await embed(text);
    embeddingCache.set(cacheKey, vector);
    return vector;
  };

  const groups = new Map();
  for (const fact of facts) {
    if (!fact || typeof fact !== 'object') continue;
    const key = groupKeyOf(fact);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(fact);
  }

  for (const [key, groupFacts] of groups) {
    for (const fact of groupFacts) {
      const factText = textOf(fact);
      const factId = factIdOf(fact) ?? `fact-${(autoFactId += 1)}`;
      const factEmbedding = await embedText(`f:${factId}`, factText);

      const members = [];
      work.forEach((observation, index) => {
        if (groupKeyOf(observation) !== key) return;
        members.push({ id: String(observation.id ?? `obs-${index}`), observation, index });
      });

      const candidates = [];
      for (const member of members) {
        const vector = await embedText(`o:${member.id}`, textOf(member.observation));
        candidates.push({ id: member.id, similarity: cosine(factEmbedding, vector) });
      }

      const hit = pickDedupCandidate(factEmbedding, candidates, { threshold, topK });
      const cited = citedFact(fact, factId);

      if (hit === null) {
        work.push(newObservationFromFact(fact, factId));
        report.merged += 1;
        continue;
      }

      const target = members.find((member) => member.id === hit.id);
      if (!target) {
        work.push(newObservationFromFact(fact, factId));
        report.merged += 1;
        continue;
      }

      const verdict = classifyVerdict({
        factText,
        factDate: factDateOf(fact),
        observation: target.observation,
        similarity: hit.similarity,
      });
      report[verdict] += 1;

      const applied = applyVerdict(target.observation, verdict, cited);
      if (verdict === 'unrelated' || !applied.touched) {
        work.push(newObservationFromFact(fact, factId));
        report.merged += 1;
        continue;
      }
      work[target.index] = applied.observation;
    }
  }

  return { observations: work, report };
}
