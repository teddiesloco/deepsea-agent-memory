// Portions derived from third-party code under the Apache-2.0 licence. Copyright (c) 2023 Taranjeet Singh. See THIRD_PARTY_NOTICES.md.
// Modified: rewritten in pure ESM (stdlib only) for hybrid recall scoring and entity-link decay boost.
//
// Hybrid scoring for recall: normalizes BM25 with a sigmoid by query length,
// adds an entity boost that decays with the number of links. Two constants are kept from the original:
// ENTITY_BOOST_WEIGHT = 0.5 and the count weight 1 / (1 + 0.001 * (n - 1)^2).
// Key invariant: the threshold is applied to the semantic score BEFORE the boost is added, so a
// weak candidate cannot slip in merely because it has many entity links.

export const ENTITY_BOOST_WEIGHT = 0.5;
export const ENTITY_COUNT_DECAY = 0.001;

const BM25_STEPS = Object.freeze([
  { maxTerms: 3, midpoint: 5.0, steepness: 0.7 },
  { maxTerms: 6, midpoint: 7.0, steepness: 0.6 },
  { maxTerms: 9, midpoint: 9.0, steepness: 0.5 },
  { maxTerms: 15, midpoint: 10.0, steepness: 0.5 },
]);

/** Number of query terms by whitespace splitting, at least 1. */
export function countTerms(query) {
  if (typeof query === 'number' && Number.isFinite(query)) return Math.max(1, Math.trunc(query));
  if (typeof query !== 'string' || query.trim() === '') return 1;
  return Math.max(1, query.trim().split(/\s+/).length);
}

/** Sigmoid parameters for BM25 by query length, exactly the original table. */
export function getBm25Params(query) {
  const terms = countTerms(query);
  for (const step of BM25_STEPS) {
    if (terms <= step.maxTerms) return { midpoint: step.midpoint, steepness: step.steepness, terms };
  }
  return { midpoint: 12.0, steepness: 0.5, terms };
}

/** Normalizes unbounded BM25 into [0, 1] with a logistic sigmoid. */
export function normalizeBm25(rawScore, midpoint, steepness) {
  const raw = Number(rawScore);
  const mid = Number(midpoint);
  const steep = Number(steepness);
  if (!Number.isFinite(raw) || !Number.isFinite(mid) || !Number.isFinite(steep)) return 0;
  return 1 / (1 + Math.exp(-steep * (raw - mid)));
}

/** Decay weight by number of entity links: 1 / (1 + 0.001 * (n - 1)^2). */
export function entityCountWeight(numLinked) {
  const n = Number(numLinked);
  if (!Number.isFinite(n) || n < 1) return 1;
  return 1 / (1 + ENTITY_COUNT_DECAY * (n - 1) ** 2);
}

/** Entity boost of a candidate: similarity * 0.5 * count weight. */
export function entityBoost(similarity, numLinked) {
  const sim = Number(similarity);
  if (!Number.isFinite(sim) || sim <= 0) return 0;
  return sim * ENTITY_BOOST_WEIGHT * entityCountWeight(numLinked);
}

/**
 * Adds semantic + BM25 + entity boost, divides by the maximum total weight of
 * the enabled signals, then cuts to the top-k.
 */
export function scoreAndRank({ semanticResults = [], bm25Scores = {}, entityBoosts = {}, threshold = 0, topK = 10, explain = false } = {}) {
  const hasBm25 = Boolean(bm25Scores) && Object.keys(bm25Scores).length > 0;
  const hasEntity = Boolean(entityBoosts) && Object.keys(entityBoosts).length > 0;

  let maxPossible = 1.0;
  if (hasBm25) maxPossible += 1.0;
  if (hasEntity) maxPossible += ENTITY_BOOST_WEIGHT;

  const scored = [];
  for (const result of semanticResults) {
    const id = result?.id;
    if (id === null || id === undefined) continue;
    const semanticScore = Number(result.score ?? 0) || 0;
    if (semanticScore < threshold) continue;
    const key = String(id);
    const bm25Score = Number(bm25Scores?.[key] ?? 0) || 0;
    const boost = Number(entityBoosts?.[key] ?? 0) || 0;
    const rawCombined = semanticScore + bm25Score + boost;
    const combined = Math.min(rawCombined / maxPossible, 1.0);
    const entry = { id: key, score: combined, payload: result.payload ?? null };
    if (explain) {
      entry.scoreDetails = {
        semanticScore,
        bm25Score,
        entityBoost: boost,
        rawScore: rawCombined,
        maxPossibleScore: maxPossible,
        finalScore: combined,
        threshold,
      };
    }
    scored.push(entry);
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, Math.max(0, topK));
}

export const entityScoringConstants = Object.freeze({
  ENTITY_BOOST_WEIGHT,
  ENTITY_COUNT_DECAY,
  BM25_STEPS,
});
