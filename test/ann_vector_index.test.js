import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_ANN_THRESHOLD,
  normalizeUnit,
  quantizeUnitVectorInt8,
  dequantizeInt8,
  dotInt8Scaled,
  AdaptiveVectorIndex,
} from '../src/vector_index.js';

function makeRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randGaussian(rng) {
  let u1 = rng();
  if (u1 < 1e-12) u1 = 1e-12;
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function randomUnitVec(dim, rng) {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) v[i] = randGaussian(rng);
  return normalizeUnit(v, dim);
}

function exactDot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function exactCosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function generateClusteredDataset(count, dim, numClusters, noiseScale, seed) {
  const rng = makeRng(seed);
  const centers = [];
  for (let c = 0; c < numClusters; c += 1) {
    centers.push(randomUnitVec(dim, rng));
  }
  const ids = new Array(count);
  const vectors = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const center = centers[i % numClusters];
    const v = new Float32Array(dim);
    for (let d = 0; d < dim; d += 1) {
      v[d] = center[d] + randGaussian(rng) * noiseScale;
    }
    ids[i] = `vec-${String(i).padStart(6, '0')}`;
    vectors[i] = normalizeUnit(v, dim);
  }
  return { ids, vectors, centers, rng };
}

function bruteForceFlatSearch(ids, flatMatrix, dim, queryUnit, topK, floor = -1) {
  const scored = [];
  for (let i = 0, off = 0; i < ids.length; i += 1, off += dim) {
    let dot = 0;
    for (let d = 0; d < dim; d += 1) dot += queryUnit[d] * flatMatrix[off + d];
    if (dot >= floor) scored.push([ids[i], dot]);
  }
  scored.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return scored.slice(0, topK);
}

test('1. Quantization Fidelity: Int8 dot error < 0.015 on 100% of pairs and getVector cosine > 0.998', () => {
  assert.equal(DEFAULT_ANN_THRESHOLD, 4096);

  const dim = 384;
  const count = 200;
  const rng = makeRng(20261206);
  const ids = [];
  const unitVecs = [];
  const qMatrix = new Int8Array(count * dim);
  const scales = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    const raw = new Float32Array(dim);
    const mag = 0.5 + rng() * 10;
    for (let d = 0; d < dim; d += 1) raw[d] = randGaussian(rng) * mag;
    const u = normalizeUnit(raw, dim);
    const norm = Math.sqrt(exactDot(u, u));
    assert.ok(Math.abs(norm - 1) < 1e-5, `normalizeUnit norm expected ~1, got ${norm}`);

    const { q, scale } = quantizeUnitVectorInt8(u, dim);
    assert.ok(q instanceof Int8Array && q.length === dim);
    assert.ok(Number.isFinite(scale) && scale > 0);
    qMatrix.set(q, i * dim);
    scales[i] = scale;

    const recon = dequantizeInt8(qMatrix, i, dim, scale);
    assert.ok(recon instanceof Float32Array && recon.length === dim);
    assert.ok(exactCosine(u, recon) > 0.998, `dequantize cosine too low at ${i}`);

    ids.push(`v-${i}`);
    unitVecs.push(u);
  }

  // Zero-vector safety
  const zeroNorm = normalizeUnit(new Float32Array(dim), dim);
  assert.equal(exactDot(zeroNorm, zeroNorm), 0);
  const zeroQ = quantizeUnitVectorInt8(zeroNorm, dim);
  assert.ok(Number.isFinite(zeroQ.scale) && zeroQ.scale > 0);
  assert.equal(dotInt8Scaled(unitVecs[0], zeroQ.q, 0, dim, zeroQ.scale), 0);

  // Pairwise dot error check across all 200 x 200 = 40,000 pairs
  let maxErr = 0;
  for (let i = 0; i < count; i += 1) {
    const qi = unitVecs[i];
    for (let j = 0; j < count; j += 1) {
      const exact = exactDot(qi, unitVecs[j]);
      const approx = dotInt8Scaled(qi, qMatrix, j * dim, dim, scales[j]);
      const err = Math.abs(exact - approx);
      if (err > maxErr) maxErr = err;
      assert.ok(err < 0.015, `pair (${i},${j}) error ${err} >= 0.015`);
    }
  }
  assert.ok(maxErr < 0.015, `max dot error was ${maxErr}`);

  // Also verify AdaptiveVectorIndex.getVector() in ivf-int8 mode
  const idx = new AdaptiveVectorIndex({ dim, annThreshold: 100 });
  idx.buildFromVectors(ids, unitVecs);
  assert.equal(idx.mode, 'ivf-int8');
  assert.equal(idx.getVector('non-existent'), null);
  for (let i = 0; i < count; i += 1) {
    const got = idx.getVector(ids[i]);
    assert.ok(got instanceof Float32Array && got.length === dim);
    const cos = exactCosine(unitVecs[i], got);
    assert.ok(cos > 0.998, `getVector cosine ${cos} <= 0.998 for ${ids[i]}`);
    const gotNorm = Math.sqrt(exactDot(got, got));
    assert.ok(Math.abs(gotNorm - 1) < 1e-4, `getVector norm expected ~1, got ${gotNorm}`);
  }
});

test('2. Exact Mode (< annThreshold): matches brute-force Float32 search 100% identically', () => {
  const dim = 128;
  const count = 400;
  const { ids, vectors, rng } = generateClusteredDataset(count, dim, 12, 0.12, 777);

  // Add two identical vectors with different IDs to verify deterministic tie-breaking (id ASC)
  const tieVec = randomUnitVec(dim, rng);
  ids.push('tie-b', 'tie-a');
  vectors.push(tieVec, tieVec);

  const flat = new Float32Array(ids.length * dim);
  for (let i = 0; i < ids.length; i += 1) flat.set(vectors[i], i * dim);

  const idx = new AdaptiveVectorIndex({ dim, annThreshold: DEFAULT_ANN_THRESHOLD });
  idx.buildFromVectors(ids, vectors);

  assert.equal(idx.mode, 'exact');
  assert.equal(idx.ids.length, ids.length);
  assert.equal(idx.pos.size, ids.length);
  assert.equal(idx.rebuilds, 1);
  assert.equal(idx.incrementalUpdates, 0);
  assert.equal(idx.byteLength, ids.length * dim * 4);
  assert.equal(idx.stats().memoryReductionVsFloat32, 1);

  const gv = idx.getVector('tie-a');
  assert.ok(gv instanceof Float32Array && gv.length === dim);
  assert.ok(Math.abs(exactDot(gv, tieVec) - 1) < 1e-5);

  // Tie-break check
  const tieRes = idx.search(tieVec, { topK: 2 });
  assert.equal(tieRes[0][0], 'tie-a');
  assert.equal(tieRes[1][0], 'tie-b');

  // 20 queries compared against brute force
  for (let q = 0; q < 20; q += 1) {
    const rawQ = new Float32Array(dim);
    const base = vectors[Math.floor(rng() * vectors.length)];
    for (let d = 0; d < dim; d += 1) rawQ[d] = (base[d] + randGaussian(rng) * 0.08) * 3.5;
    const unitQ = normalizeUnit(rawQ, dim);
    const floor = q % 2 === 0 ? 0.25 : -1;
    const expected = bruteForceFlatSearch(ids, flat, dim, unitQ, 25, floor);
    const actual = idx.search(rawQ, { topK: 25, floor });

    assert.equal(actual.length, expected.length, `query ${q} result count mismatch`);
    for (let k = 0; k < expected.length; k += 1) {
      assert.equal(actual[k][0], expected[k][0], `query ${q} rank ${k} id mismatch`);
      assert.ok(Math.abs(actual[k][1] - expected[k][1]) < 1e-5, `query ${q} rank ${k} score mismatch`);
    }
  }
});

test('3. ANN Recall@10 Quality (>= 90%) and Memory Reduction (>= 3.5x) on 10,000 clustered 128d vectors', () => {
  const count = 10000;
  const dim = 128;
  const numClusters = 40;
  const { ids, vectors, centers, rng } = generateClusteredDataset(count, dim, numClusters, 0.09, 1337);

  const flat = new Float32Array(count * dim);
  for (let i = 0; i < count; i += 1) flat.set(vectors[i], i * dim);

  const idx = new AdaptiveVectorIndex({ dim, annThreshold: 1000, seed: 1337 });
  idx.buildFromVectors(ids, vectors);

  assert.equal(idx.mode, 'ivf-int8');
  assert.equal(idx.matrix.byteLength, 0, 'exact Float32 matrix must be released in ivf-int8 mode');
  const st = idx.stats();
  assert.equal(st.mode, 'ivf-int8');
  assert.equal(st.count, count);
  assert.equal(st.dim, dim);
  assert.ok(st.clusters >= 16 && st.clusters <= 256);
  assert.ok(st.nProbe >= 6 && st.nProbe <= st.clusters);
  assert.ok(
    st.memoryReductionVsFloat32 >= 3.5,
    `expected memoryReductionVsFloat32 >= 3.5, got ${st.memoryReductionVsFloat32.toFixed(3)}`,
  );

  // Determinism check with identical seed
  const idx2 = new AdaptiveVectorIndex({ dim, annThreshold: 1000, seed: 1337 });
  idx2.buildFromVectors(ids, vectors);
  const probeQuery = centers[0];
  assert.deepEqual(idx.search(probeQuery, { topK: 10 }), idx2.search(probeQuery, { topK: 10 }));

  // 30 realistic queries vs Float32 brute-force ground truth
  const numQueries = 30;
  let totalRecall = 0;
  let totalExactInt8Recall = 0;
  for (let q = 0; q < numQueries; q += 1) {
    const center = centers[q % numClusters];
    const qv = new Float32Array(dim);
    for (let d = 0; d < dim; d += 1) qv[d] = center[d] + randGaussian(rng) * 0.11;
    const unitQ = normalizeUnit(qv, dim);

    const truth = bruteForceFlatSearch(ids, flat, dim, unitQ, 10);
    const truthSet = new Set(truth.map((x) => x[0]));

    const annRes = idx.search(unitQ, { topK: 10 });
    assert.equal(annRes.length, 10);
    let hits = 0;
    for (const [id] of annRes) {
      if (truthSet.has(id)) hits += 1;
    }
    totalRecall += hits / 10;

    if (q < 5) {
      const exactInt8Res = idx.search(unitQ, { topK: 10, exact: true });
      let eHits = 0;
      for (const [id] of exactInt8Res) {
        if (truthSet.has(id)) eHits += 1;
      }
      totalExactInt8Recall += eHits / 10;
    }
  }

  const avgRecall = totalRecall / numQueries;
  assert.ok(avgRecall >= 0.90, `expected average Recall@10 >= 0.90, got ${avgRecall.toFixed(4)}`);
  const avgExactInt8 = totalExactInt8Recall / 5;
  assert.ok(avgExactInt8 >= 0.96, `expected exact Int8 Recall@10 >= 0.96, got ${avgExactInt8.toFixed(4)}`);
});

test('4. Scale Speedup Proof (20,000 x 384d): <35% vectors scanned, faster than brute force, >=90% top-1, >3.3x RAM savings', () => {
  const count = 20000;
  const dim = 384;
  const numClusters = 60;
  const { ids, vectors, centers, rng } = generateClusteredDataset(count, dim, numClusters, 0.06, 9001);

  const flat = new Float32Array(count * dim);
  for (let i = 0; i < count; i += 1) flat.set(vectors[i], i * dim);

  const idx = new AdaptiveVectorIndex({ dim, annThreshold: 2000, seed: 1337 });
  idx.buildFromVectors(ids, vectors);

  assert.equal(idx.mode, 'ivf-int8');
  const float32Bytes = count * dim * 4;
  assert.ok(
    idx.byteLength < float32Bytes * 0.30,
    `expected byteLength (${idx.byteLength}) < 30% of Float32 (${float32Bytes * 0.30})`,
  );

  // Build 30 queries derived from actual dataset items + tiny perturbation (realistic semantic recall)
  const queries = [];
  for (let q = 0; q < 30; q += 1) {
    const baseIdx = (q * 653) % count;
    const base = vectors[baseIdx];
    const qv = new Float32Array(dim);
    for (let d = 0; d < dim; d += 1) qv[d] = base[d] + randGaussian(rng) * 0.015;
    queries.push(normalizeUnit(qv, dim));
  }

  // JIT warm-up
  for (let w = 0; w < 3; w += 1) {
    idx.search(queries[w], { topK: 10 });
    bruteForceFlatSearch(ids, flat, dim, queries[w], 10);
  }

  // Measure brute-force exact Float32 scan
  const tExact0 = performance.now();
  const groundTruthTop1 = [];
  for (let q = 0; q < queries.length; q += 1) {
    const res = bruteForceFlatSearch(ids, flat, dim, queries[q], 10);
    groundTruthTop1.push(res[0][0]);
  }
  const exactMs = performance.now() - tExact0;

  // Measure ANN IVF-Int8 scan
  const tAnn0 = performance.now();
  let top1Hits = 0;
  let totalScanned = 0;
  for (let q = 0; q < queries.length; q += 1) {
    const res = idx.search(queries[q], { topK: 10 });
    totalScanned += idx.lastScanned;
    if (res.length > 0 && res[0][0] === groundTruthTop1[q]) top1Hits += 1;
  }
  const annMs = performance.now() - tAnn0;

  const avgScanRatio = (totalScanned / queries.length) / count;
  const top1Acc = top1Hits / queries.length;

  assert.ok(avgScanRatio < 0.35, `expected ANN to scan < 35% of vectors, got ${(avgScanRatio * 100).toFixed(2)}%`);
  assert.ok(top1Acc >= 0.90, `expected top-1 hit accuracy >= 90%, got ${(top1Acc * 100).toFixed(1)}%`);
  assert.ok(
    annMs < exactMs,
    `expected ANN (${annMs.toFixed(2)}ms) to beat brute-force (${exactMs.toFixed(2)}ms)`,
  );
  // Keep reference to centers to satisfy usage
  assert.equal(centers.length, numClusters);
});

test('5. Incremental Append, Validation, Auto-Promotion to ivf-int8, and >50% Auto-Rebalance', () => {
  const dim = 64;
  const annThreshold = 200;
  const initialCount = 150;
  const { ids, vectors, rng } = generateClusteredDataset(initialCount, dim, 10, 0.1, 31415);

  const idx = new AdaptiveVectorIndex({ dim, annThreshold, seed: 1337 });
  idx.buildFromVectors(ids, vectors);
  assert.equal(idx.mode, 'exact');
  assert.equal(idx.rebuilds, 1);
  assert.equal(idx.incrementalUpdates, 0);

  // Validation: wrong dimension and duplicate ID must be rejected cleanly
  assert.equal(idx.append('bad-dim', new Float32Array(dim - 1)), false);
  assert.equal(idx.append(ids[0], randomUnitVec(dim, rng)), false);
  assert.equal(idx.ids.length, initialCount);
  assert.equal(idx.incrementalUpdates, 0);

  // Append 90 vectors (total 240 < 200 * 1.25 = 250) -> stays in exact mode
  for (let i = 0; i < 90; i += 1) {
    assert.equal(idx.append(`inc-exact-${i}`, randomUnitVec(dim, rng)), true);
  }
  assert.equal(idx.mode, 'exact');
  assert.equal(idx.ids.length, 240);
  assert.equal(idx.rebuilds, 1);
  assert.equal(idx.incrementalUpdates, 90);

  // Append 15 more vectors crossing 250 (= annThreshold * 1.25) -> auto-promotes to ivf-int8
  let promoNeedle = null;
  for (let i = 0; i < 15; i += 1) {
    const v = randomUnitVec(dim, rng);
    if (i === 14) promoNeedle = v;
    assert.equal(idx.append(`inc-promo-${i}`, v), true);
  }
  assert.equal(idx.mode, 'ivf-int8');
  assert.equal(idx.ids.length, 255);
  assert.equal(idx.rebuilds, 2, 'promotion should increment rebuilds once');
  assert.equal(idx.incrementalUpdates, 105);
  assert.equal(idx.matrix.byteLength, 0);

  // Newly promoted vector must be immediately searchable in top-1
  const promoRes = idx.search(promoNeedle, { topK: 5 });
  assert.equal(promoRes[0][0], 'inc-promo-14');
  assert.ok(promoRes[0][1] > 0.99);

  // Append a distinctive vector while ALREADY in ivf-int8 mode (no rebuild yet)
  const ivfNeedle = randomUnitVec(dim, rng);
  assert.equal(idx.append('inc-ivf-needle', ivfNeedle), true);
  assert.equal(idx.rebuilds, 2, 'single append in ivf-int8 must not rebuild');
  const ivfRes = idx.search(ivfNeedle, { topK: 5 });
  assert.equal(ivfRes[0][0], 'inc-ivf-needle');
  assert.ok(ivfRes[0][1] > 0.99);

  // Append > 50% more vectors (builtCount was 250 -> need > 125 appends since build) -> triggers auto-rebalance
  const postBuildSoFar = idx.ids.length - 250; // 6 vectors already appended after promotion at 250
  const neededForRebalance = Math.floor(250 * 0.5) + 2 - postBuildSoFar;
  let lastRebalancedNeedle = null;
  for (let i = 0; i < neededForRebalance; i += 1) {
    const v = randomUnitVec(dim, rng);
    if (i === neededForRebalance - 1) lastRebalancedNeedle = v;
    assert.equal(idx.append(`inc-rebal-${i}`, v), true);
  }
  assert.equal(idx.mode, 'ivf-int8');
  assert.ok(idx.rebuilds >= 3, `expected auto-rebalance rebuilds >= 3, got ${idx.rebuilds}`);

  // Verify old, promoted, post-promo, and post-rebalance needles are ALL top-1 searchable
  assert.equal(idx.search(promoNeedle, { topK: 5 })[0][0], 'inc-promo-14');
  assert.equal(idx.search(ivfNeedle, { topK: 5 })[0][0], 'inc-ivf-needle');
  assert.equal(idx.search(lastRebalancedNeedle, { topK: 5 })[0][0], `inc-rebal-${neededForRebalance - 1}`);
  assert.ok(exactCosine(ivfNeedle, idx.getVector('inc-ivf-needle')) > 0.998);
});

test('6. Edge cases: empty index, non-mod-4 dimensions, duplicate/invalid inputs, degenerate vectors, custom nProbe, mode downgrade', () => {
  // Empty index behavior
  const empty = new AdaptiveVectorIndex({ dim: 17 });
  assert.deepEqual(empty.search(new Float32Array(17)), []);
  assert.equal(empty.getVector('missing'), null);
  assert.equal(empty.byteLength, 0);
  assert.deepEqual(empty.stats(), {
    mode: 'exact',
    count: 0,
    dim: 17,
    clusters: 0,
    nProbe: 0,
    byteLength: 0,
    memoryReductionVsFloat32: 1,
    rebuilds: 0,
    incrementalUpdates: 0,
  });

  // Non-multiple-of-4 dim (17), count (37), maxClusters (19) -> exercises all tail loops
  const rng = makeRng(555);
  const dim = 17;
  const ids = [];
  const vecs = [];
  for (let i = 0; i < 37; i += 1) {
    ids.push(`odd-${i}`);
    vecs.push(randomUnitVec(dim, rng));
  }
  // Inject invalid vectors & duplicate ID -> must be filtered cleanly
  ids.push('odd-0', 'bad-len', 'bad-null');
  vecs.push(randomUnitVec(dim, rng), new Float32Array(dim + 1), null);

  const idx = new AdaptiveVectorIndex({ dim, annThreshold: 20, maxClusters: 19, nProbe: 7, seed: 99 });
  idx.buildFromVectors(ids, vecs);
  assert.equal(idx.mode, 'ivf-int8');
  assert.equal(idx.ids.length, 37);
  assert.equal(idx.pos.size, 37);
  assert.equal(idx.nProbe, 7);
  assert.deepEqual(idx.search(vecs[5], { floor: 1.5 }), []);
  assert.deepEqual(idx.search(new Float32Array(dim - 1)), []);

  const topExact = idx.search(vecs[5], { topK: 3, exact: true });
  assert.equal(topExact[0][0], 'odd-5');
  const topCustomProbe = idx.search(vecs[5], { topK: 3, nProbe: 19 });
  assert.equal(topCustomProbe[0][0], 'odd-5');

  // Degenerate identical & zero vectors in ivf-int8 mode (exercises empty-cluster & zero-dist fallbacks)
  const degIds = Array.from({ length: 40 }, (_, i) => `d-${i}`);
  const fixed = normalizeUnit(new Float32Array(dim).fill(1), dim);
  const degVecs = degIds.map((_, i) => (i < 5 ? new Float32Array(dim) : fixed));
  const degIdx = new AdaptiveVectorIndex({ dim, annThreshold: 20, seed: 7 });
  degIdx.buildFromVectors(degIds, degVecs);
  assert.equal(degIdx.mode, 'ivf-int8');
  const degRes = degIdx.search(fixed, { topK: 5 });
  assert.equal(degRes.length, 5);
  assert.ok(Number.isFinite(degRes[0][1]));

  // Downgrade from ivf-int8 back to exact when rebuilt with fewer vectors
  idx.buildFromVectors(ids.slice(0, 5), vecs.slice(0, 5));
  assert.equal(idx.mode, 'exact');
  assert.equal(idx.ids.length, 5);
  assert.equal(idx.qMatrix.byteLength, 0);
  assert.equal(idx.centroids.byteLength, 0);
  assert.equal(idx.rebuilds, 2);

  // Append from scratch without specifying dim up-front
  const inferred = new AdaptiveVectorIndex({ annThreshold: 16, seed: 11 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(inferred.append(`inf-${i}`, randomUnitVec(13, rng)), true);
  }
  assert.equal(inferred.dim, 13);
  assert.equal(inferred.mode, 'ivf-int8');
  assert.equal(inferred.ids.length, 20);
});

