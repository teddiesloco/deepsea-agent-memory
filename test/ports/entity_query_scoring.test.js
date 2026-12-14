// Behavior tests for BM25 + entity boost hybrid scoring.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENTITY_BOOST_WEIGHT,
  countTerms,
  entityBoost,
  entityCountWeight,
  getBm25Params,
  normalizeBm25,
  scoreAndRank,
} from '../../src/ports/entity_query_scoring.js';

const close = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`);

test('entity boost constants match the original: 0.5 and decay factor 0.001', () => {
  assert.equal(ENTITY_BOOST_WEIGHT, 0.5);
});

test('BM25 parameters change with query length: 3/6/9/15 tiers and above 15', () => {
  assert.deepEqual(getBm25Params('một hai ba'), { midpoint: 5.0, steepness: 0.7, terms: 3 });
  assert.deepEqual(getBm25Params('a b c d'), { midpoint: 7.0, steepness: 0.6, terms: 4 });
  assert.deepEqual(getBm25Params('a b c d e f g'), { midpoint: 9.0, steepness: 0.5, terms: 7 });
  assert.deepEqual(getBm25Params('a b c d e f g h i j'), { midpoint: 10.0, steepness: 0.5, terms: 10 });
  assert.deepEqual(getBm25Params('a '.repeat(16).trim()), { midpoint: 12.0, steepness: 0.5, terms: 16 });
  assert.equal(countTerms('   '), 1);
  assert.equal(countTerms(5), 5);
});

test('BM25 sigmoid: exactly 0.5 at the midpoint and 0.802184 when offset by 2 points', () => {
  close(normalizeBm25(5, 5, 0.7), 0.5);
  close(normalizeBm25(7, 5, 0.7), 0.8021838885585817, 1e-12);
  close(normalizeBm25(0, 5, 0.7), 0.02931223075135632, 1e-12);
  assert.equal(normalizeBm25('hỏng', 5, 0.7), 0);
});

test('entity count weight: 1 link = 1, 3 links = 0.996016, 11 links = 0.909091', () => {
  assert.equal(entityCountWeight(1), 1);
  close(entityCountWeight(2), 1 / 1.001);
  close(entityCountWeight(3), 1 / 1.004);
  close(entityCountWeight(11), 1 / 1.1);
  assert.equal(entityCountWeight(0), 1);
  assert.equal(entityCountWeight('hỏng'), 1);
});

test('entity boost = similarity * 0.5 * count weight', () => {
  assert.equal(entityBoost(0.8, 1), 0.4);
  close(entityBoost(0.8, 3), 0.8 * 0.5 * (1 / 1.004), 1e-12);
  close(entityBoost(0.9, 11), 0.9 * 0.5 * (1 / 1.1), 1e-12);
  assert.equal(entityBoost(0, 5), 0);
  assert.equal(entityBoost(-0.2, 5), 0);
});

test('scoring with both BM25 and entity: divide by 2.5 and cut top-k', () => {
  const ranked = scoreAndRank({
    semanticResults: [
      { id: 'a', score: 0.8, payload: { text: 'a' } },
      { id: 'b', score: 0.6 },
      { id: 'c', score: 0.4 },
    ],
    bm25Scores: { a: 0.6, b: 0.9 },
    entityBoosts: { a: 0.4, c: 0.25 },
    threshold: 0,
    topK: 2,
    explain: true,
  });
  assert.equal(ranked.length, 2);
  // a: (0.8 + 0.6 + 0.4) / 2.5 = 0.72 ; c: (0.4 + 0 + 0.25) / 2.5 = 0.26 ; b: (0.6 + 0.9)/2.5 = 0.6
  assert.deepEqual(ranked.map((r) => r.id), ['a', 'b']);
  close(ranked[0].score, 0.72);
  close(ranked[1].score, 0.6);
  const details = ranked[0].scoreDetails;
  assert.equal(details.semanticScore, 0.8);
  assert.equal(details.bm25Score, 0.6);
  assert.equal(details.entityBoost, 0.4);
  close(details.rawScore, 1.8, 1e-12);
  assert.equal(details.maxPossibleScore, 2.5);
  assert.equal(details.finalScore, 0.72);
  assert.equal(details.threshold, 0);
});

test('threshold applied to the semantic score before the boost is added', () => {
  const ranked = scoreAndRank({
    semanticResults: [
      { id: 'yeu', score: 0.2 },
      { id: 'kha', score: 0.55 },
    ],
    bm25Scores: { yeu: 1.0 },
    entityBoosts: { yeu: 0.5 },
    threshold: 0.3,
    topK: 5,
  });
  assert.deepEqual(ranked.map((r) => r.id), ['kha']);
  close(ranked[0].score, 0.55 / 2.5);
});

test('semantic signal only: denominator 1.0, score unchanged, empty ids dropped', () => {
  const ranked = scoreAndRank({
    semanticResults: [{ id: 'x', score: 0.42 }, { id: null, score: 0.9 }, { score: 0.7 }, { id: 'y', score: 0 }],
    threshold: 0,
    topK: 10,
  });
  assert.deepEqual(ranked.map((r) => r.id), ['x', 'y']);
  close(ranked[0].score, 0.42);
  assert.equal(ranked[1].score, 0);
});

test('final score is capped at 1.0 when the summed signals exceed the denominator', () => {
  const ranked = scoreAndRank({
    semanticResults: [{ id: 'p', score: 1 }],
    bm25Scores: { p: 1 },
    entityBoosts: { p: 1 },
    threshold: 0,
    topK: 1,
  });
  assert.equal(ranked[0].score, 1);
});

test('no candidates or topK = 0 returns an empty array', () => {
  assert.deepEqual(scoreAndRank({ semanticResults: [], topK: 3 }), []);
  assert.deepEqual(scoreAndRank({ semanticResults: [{ id: 'a', score: 0.5 }], topK: 0 }), []);
});
