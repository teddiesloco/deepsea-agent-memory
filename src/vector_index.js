// Zero-dependency adaptive vector index: exact Float32Array below threshold,
// per-vector Int8 scalar quantization + IVF-Flat (seeded K-Means++) at scale.

export const DEFAULT_ANN_THRESHOLD = 4096;

const MAX_TRAIN_SAMPLES = 8192;
const LLOYD_ITERATIONS = 6;
const MIN_CLUSTERS = 16;
const PROMOTION_FACTOR = 1.25;
const REBALANCE_GROWTH_RATIO = 0.5;

function createSeededRng(seed) {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeUnitNormalized(dst, dstOffset, vec, dim) {
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const x = vec[i];
    normSq += x * x;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < dim; i += 1) {
      dst[dstOffset + i] = vec[i] * inv;
    }
  } else {
    for (let i = 0; i < dim; i += 1) {
      dst[dstOffset + i] = 0;
    }
  }
}

function quantizeSliceInto(unitVec, unitOffset, dstQ, dstOffset, dim) {
  let maxAbs = 0;
  for (let i = 0; i < dim; i += 1) {
    const abs = Math.abs(unitVec[unitOffset + i]);
    if (abs > maxAbs) maxAbs = abs;
  }
  const rawScale = Math.fround((maxAbs > 0 ? maxAbs : 1) / 127);
  const scale = rawScale > 0 ? rawScale : Math.fround(1 / 127);
  const invScale = 1 / scale;
  for (let i = 0; i < dim; i += 1) {
    let qv = Math.round(unitVec[unitOffset + i] * invScale);
    if (qv > 127) qv = 127;
    else if (qv < -127) qv = -127;
    dstQ[dstOffset + i] = qv;
  }
  return scale;
}

function dotFloat32Unrolled(a, aOff, b, bOff, dim) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  const limit = dim - (dim & 3);
  let i = 0;
  for (; i < limit; i += 4) {
    const ai = aOff + i;
    const bi = bOff + i;
    s0 += a[ai] * b[bi];
    s1 += a[ai + 1] * b[bi + 1];
    s2 += a[ai + 2] * b[bi + 2];
    s3 += a[ai + 3] * b[bi + 3];
  }
  let sum = (s0 + s1) + (s2 + s3);
  for (; i < dim; i += 1) {
    sum += a[aOff + i] * b[bOff + i];
  }
  return sum;
}

function findNearestCentroidFloat32(vec, vecOff, centroids, numClusters, dim) {
  let bestCluster = 0;
  let bestDot = -Infinity;
  const limit = numClusters - (numClusters & 3);
  let c = 0;
  for (; c < limit; c += 4) {
    const c0 = c * dim;
    const c1 = c0 + dim;
    const c2 = c1 + dim;
    const c3 = c2 + dim;
    let d0 = 0;
    let d1 = 0;
    let d2 = 0;
    let d3 = 0;
    for (let j = 0; j < dim; j += 1) {
      const vj = vec[vecOff + j];
      d0 += vj * centroids[c0 + j];
      d1 += vj * centroids[c1 + j];
      d2 += vj * centroids[c2 + j];
      d3 += vj * centroids[c3 + j];
    }
    if (d0 > bestDot) { bestDot = d0; bestCluster = c; }
    if (d1 > bestDot) { bestDot = d1; bestCluster = c + 1; }
    if (d2 > bestDot) { bestDot = d2; bestCluster = c + 2; }
    if (d3 > bestDot) { bestDot = d3; bestCluster = c + 3; }
  }
  for (; c < numClusters; c += 1) {
    const d = dotFloat32Unrolled(vec, vecOff, centroids, c * dim, dim);
    if (d > bestDot) {
      bestDot = d;
      bestCluster = c;
    }
  }
  return bestCluster;
}

function quantizeCentroids(centroids, numClusters, dim, qCentroids, cScales) {
  for (let c = 0; c < numClusters; c += 1) {
    cScales[c] = quantizeSliceInto(centroids, c * dim, qCentroids, c * dim, dim);
  }
}

// Monomorphic 4x4 register-tiled Int8 x Int8 nearest-centroid assignment.
// outScores is optional (Float32Array of length count; receives scaled dot when scales != null).
function assignInt8Tiled(qMat, count, qCentroids, cScales, numClusters, dim, outAssign, outScores, vecScales) {
  const limN = count - (count & 3);
  const limK = numClusters - (numClusters & 3);
  let i = 0;

  for (; i < limN; i += 4) {
    const q0 = i * dim;
    const q1 = q0 + dim;
    const q2 = q1 + dim;
    const q3 = q2 + dim;
    let bs0 = -Infinity;
    let bs1 = -Infinity;
    let bs2 = -Infinity;
    let bs3 = -Infinity;
    let bi0 = 0;
    let bi1 = 0;
    let bi2 = 0;
    let bi3 = 0;

    let k = 0;
    for (; k < limK; k += 4) {
      const c0 = k * dim;
      const c1 = c0 + dim;
      const c2 = c1 + dim;
      const c3 = c2 + dim;
      let a00 = 0;
      let a01 = 0;
      let a02 = 0;
      let a03 = 0;
      let a10 = 0;
      let a11 = 0;
      let a12 = 0;
      let a13 = 0;
      let a20 = 0;
      let a21 = 0;
      let a22 = 0;
      let a23 = 0;
      let a30 = 0;
      let a31 = 0;
      let a32 = 0;
      let a33 = 0;

      for (let j = 0; j < dim; j += 1) {
        const v0 = qMat[q0 + j];
        const v1 = qMat[q1 + j];
        const v2 = qMat[q2 + j];
        const v3 = qMat[q3 + j];
        const w0 = qCentroids[c0 + j];
        const w1 = qCentroids[c1 + j];
        const w2 = qCentroids[c2 + j];
        const w3 = qCentroids[c3 + j];
        a00 = (a00 + v0 * w0) | 0;
        a01 = (a01 + v0 * w1) | 0;
        a02 = (a02 + v0 * w2) | 0;
        a03 = (a03 + v0 * w3) | 0;
        a10 = (a10 + v1 * w0) | 0;
        a11 = (a11 + v1 * w1) | 0;
        a12 = (a12 + v1 * w2) | 0;
        a13 = (a13 + v1 * w3) | 0;
        a20 = (a20 + v2 * w0) | 0;
        a21 = (a21 + v2 * w1) | 0;
        a22 = (a22 + v2 * w2) | 0;
        a23 = (a23 + v2 * w3) | 0;
        a30 = (a30 + v3 * w0) | 0;
        a31 = (a31 + v3 * w1) | 0;
        a32 = (a32 + v3 * w2) | 0;
        a33 = (a33 + v3 * w3) | 0;
      }

      const s0 = cScales[k];
      const s1 = cScales[k + 1];
      const s2 = cScales[k + 2];
      const s3 = cScales[k + 3];
      let t = a00 * s0;
      if (t > bs0) { bs0 = t; bi0 = k; }
      t = a01 * s1;
      if (t > bs0) { bs0 = t; bi0 = k + 1; }
      t = a02 * s2;
      if (t > bs0) { bs0 = t; bi0 = k + 2; }
      t = a03 * s3;
      if (t > bs0) { bs0 = t; bi0 = k + 3; }

      t = a10 * s0;
      if (t > bs1) { bs1 = t; bi1 = k; }
      t = a11 * s1;
      if (t > bs1) { bs1 = t; bi1 = k + 1; }
      t = a12 * s2;
      if (t > bs1) { bs1 = t; bi1 = k + 2; }
      t = a13 * s3;
      if (t > bs1) { bs1 = t; bi1 = k + 3; }

      t = a20 * s0;
      if (t > bs2) { bs2 = t; bi2 = k; }
      t = a21 * s1;
      if (t > bs2) { bs2 = t; bi2 = k + 1; }
      t = a22 * s2;
      if (t > bs2) { bs2 = t; bi2 = k + 2; }
      t = a23 * s3;
      if (t > bs2) { bs2 = t; bi2 = k + 3; }

      t = a30 * s0;
      if (t > bs3) { bs3 = t; bi3 = k; }
      t = a31 * s1;
      if (t > bs3) { bs3 = t; bi3 = k + 1; }
      t = a32 * s2;
      if (t > bs3) { bs3 = t; bi3 = k + 2; }
      t = a33 * s3;
      if (t > bs3) { bs3 = t; bi3 = k + 3; }
    }

    for (; k < numClusters; k += 1) {
      const ck = k * dim;
      let a0 = 0;
      let a1 = 0;
      let a2 = 0;
      let a3 = 0;
      for (let j = 0; j < dim; j += 1) {
        const w = qCentroids[ck + j];
        a0 = (a0 + qMat[q0 + j] * w) | 0;
        a1 = (a1 + qMat[q1 + j] * w) | 0;
        a2 = (a2 + qMat[q2 + j] * w) | 0;
        a3 = (a3 + qMat[q3 + j] * w) | 0;
      }
      const sk = cScales[k];
      let t = a0 * sk;
      if (t > bs0) { bs0 = t; bi0 = k; }
      t = a1 * sk;
      if (t > bs1) { bs1 = t; bi1 = k; }
      t = a2 * sk;
      if (t > bs2) { bs2 = t; bi2 = k; }
      t = a3 * sk;
      if (t > bs3) { bs3 = t; bi3 = k; }
    }

    outAssign[i] = bi0;
    outAssign[i + 1] = bi1;
    outAssign[i + 2] = bi2;
    outAssign[i + 3] = bi3;
    if (outScores !== null) {
      outScores[i] = bs0 * vecScales[i];
      outScores[i + 1] = bs1 * vecScales[i + 1];
      outScores[i + 2] = bs2 * vecScales[i + 2];
      outScores[i + 3] = bs3 * vecScales[i + 3];
    }
  }

  // Remainder vectors (< 4)
  for (; i < count; i += 1) {
    const qi = i * dim;
    let bestScore = -Infinity;
    let bestCluster = 0;
    for (let k = 0; k < numClusters; k += 1) {
      const ck = k * dim;
      let acc = 0;
      for (let j = 0; j < dim; j += 1) {
        acc = (acc + qMat[qi + j] * qCentroids[ck + j]) | 0;
      }
      const sc = acc * cScales[k];
      if (sc > bestScore) {
        bestScore = sc;
        bestCluster = k;
      }
    }
    outAssign[i] = bestCluster;
    if (outScores !== null) {
      outScores[i] = bestScore * vecScales[i];
    }
  }
}

function sampleIndices(totalCount, sampleSize, rng) {
  if (sampleSize >= totalCount) {
    const all = new Int32Array(totalCount);
    for (let i = 0; i < totalCount; i += 1) all[i] = i;
    return all;
  }
  const chosen = new Set();
  for (let j = totalCount - sampleSize; j < totalCount; j += 1) {
    const t = Math.floor(rng() * (j + 1));
    chosen.add(chosen.has(t) ? j : t);
  }
  const out = Int32Array.from(chosen);
  out.sort();
  return out;
}

function trainCentroidsSphericalKMeans(sampleMatrix, sampleQ, sampleScales, sampleCount, numClusters, dim, rng) {
  const centroids = new Float32Array(numClusters * dim);
  const minDistSq = new Float64Array(sampleCount);
  minDistSq.fill(Infinity);

  // K-Means++ seeded initialization on unit sphere (||x - c||^2 = 2 - 2 * dot(x, c))
  const firstIdx = Math.floor(rng() * sampleCount);
  centroids.set(sampleMatrix.subarray(firstIdx * dim, (firstIdx + 1) * dim), 0);

  for (let c = 0; c < numClusters - 1; c += 1) {
    const cOff = c * dim;
    let totalDistSq = 0;
    for (let s = 0; s < sampleCount; s += 1) {
      const dot = dotFloat32Unrolled(sampleMatrix, s * dim, centroids, cOff, dim);
      let dSq = 2 - 2 * dot;
      if (dSq < 0) dSq = 0;
      if (dSq < minDistSq[s]) minDistSq[s] = dSq;
      totalDistSq += minDistSq[s];
    }
    let nextIdx = (c + 1) % sampleCount;
    if (totalDistSq > 1e-12) {
      const target = rng() * totalDistSq;
      let acc = 0;
      nextIdx = sampleCount - 1;
      for (let s = 0; s < sampleCount; s += 1) {
        acc += minDistSq[s];
        if (acc >= target) {
          nextIdx = s;
          break;
        }
      }
    }
    centroids.set(sampleMatrix.subarray(nextIdx * dim, (nextIdx + 1) * dim), (c + 1) * dim);
  }

  // Spherical Lloyd refinement using fast tiled Int8 assignment + Float64 centroid accumulation
  const prevAssignments = new Int32Array(sampleCount);
  prevAssignments.fill(-1);
  const assignments = new Int32Array(sampleCount);
  const sampleBestDot = new Float32Array(sampleCount);
  const qCentroids = new Int8Array(numClusters * dim);
  const cScales = new Float32Array(numClusters);
  const sums = new Float64Array(numClusters * dim);
  const counts = new Int32Array(numClusters);

  for (let iter = 0; iter < LLOYD_ITERATIONS; iter += 1) {
    quantizeCentroids(centroids, numClusters, dim, qCentroids, cScales);
    assignInt8Tiled(sampleQ, sampleCount, qCentroids, cScales, numClusters, dim, assignments, sampleBestDot, sampleScales);

    sums.fill(0);
    counts.fill(0);
    let changed = 0;

    for (let s = 0; s < sampleCount; s += 1) {
      const cluster = assignments[s];
      if (prevAssignments[s] !== cluster) {
        prevAssignments[s] = cluster;
        changed += 1;
      }
      counts[cluster] += 1;
      const sOff = s * dim;
      const sumOff = cluster * dim;
      for (let j = 0; j < dim; j += 1) {
        sums[sumOff + j] += sampleMatrix[sOff + j];
      }
    }

    let emptyClusters = 0;
    for (let c = 0; c < numClusters; c += 1) {
      if (counts[c] > 0) {
        const sumOff = c * dim;
        let normSq = 0;
        for (let j = 0; j < dim; j += 1) {
          const v = sums[sumOff + j];
          normSq += v * v;
        }
        const norm = Math.sqrt(normSq);
        if (norm > 0) {
          const inv = 1 / norm;
          const cOff = c * dim;
          for (let j = 0; j < dim; j += 1) {
            centroids[cOff + j] = sums[sumOff + j] * inv;
          }
        }
      } else {
        emptyClusters += 1;
      }
    }

    // Re-seed empty clusters with samples farthest from their assigned centroid
    if (emptyClusters > 0) {
      const used = new Uint8Array(sampleCount);
      for (let c = 0; c < numClusters; c += 1) {
        if (counts[c] > 0) continue;
        let worstSample = -1;
        let worstDot = Infinity;
        for (let s = 0; s < sampleCount; s += 1) {
          if (used[s]) continue;
          if (sampleBestDot[s] < worstDot) {
            worstDot = sampleBestDot[s];
            worstSample = s;
          }
        }
        if (worstSample >= 0) {
          used[worstSample] = 1;
          centroids.set(
            sampleMatrix.subarray(worstSample * dim, (worstSample + 1) * dim),
            c * dim,
          );
        }
      }
    }

    if (iter > 0 && changed === 0) break;
  }

  return centroids;
}

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

async function trainCentroidsSphericalKMeansAsync(sampleMatrix, sampleQ, sampleScales, sampleCount, numClusters, dim, rng) {
  const centroids = new Float32Array(numClusters * dim);
  const minDistSq = new Float64Array(sampleCount);
  minDistSq.fill(Infinity);

  const firstIdx = Math.floor(rng() * sampleCount);
  centroids.set(sampleMatrix.subarray(firstIdx * dim, (firstIdx + 1) * dim), 0);

  for (let c = 0; c < numClusters - 1; c += 1) {
    const cOff = c * dim;
    let totalDistSq = 0;
    for (let s = 0; s < sampleCount; s += 1) {
      const dot = dotFloat32Unrolled(sampleMatrix, s * dim, centroids, cOff, dim);
      let dSq = 2 - 2 * dot;
      if (dSq < 0) dSq = 0;
      if (dSq < minDistSq[s]) minDistSq[s] = dSq;
      totalDistSq += minDistSq[s];
    }
    let nextIdx = (c + 1) % sampleCount;
    if (totalDistSq > 1e-12) {
      const target = rng() * totalDistSq;
      let acc = 0;
      nextIdx = sampleCount - 1;
      for (let s = 0; s < sampleCount; s += 1) {
        acc += minDistSq[s];
        if (acc >= target) {
          nextIdx = s;
          break;
        }
      }
    }
    centroids.set(sampleMatrix.subarray(nextIdx * dim, (nextIdx + 1) * dim), (c + 1) * dim);
    if ((c & 3) === 3) await yieldEventLoop();
  }

  const prevAssignments = new Int32Array(sampleCount);
  prevAssignments.fill(-1);
  const assignments = new Int32Array(sampleCount);
  const sampleBestDot = new Float32Array(sampleCount);
  const qCentroids = new Int8Array(numClusters * dim);
  const cScales = new Float32Array(numClusters);
  const sums = new Float64Array(numClusters * dim);
  const counts = new Int32Array(numClusters);

  for (let iter = 0; iter < LLOYD_ITERATIONS; iter += 1) {
    quantizeCentroids(centroids, numClusters, dim, qCentroids, cScales);
    const trainStep = 512;
    for (let st = 0; st < sampleCount; st += trainStep) {
      const en = Math.min(sampleCount, st + trainStep);
      assignInt8Tiled(
        sampleQ.subarray(st * dim, en * dim),
        en - st,
        qCentroids,
        cScales,
        numClusters,
        dim,
        assignments.subarray(st, en),
        sampleBestDot.subarray(st, en),
        sampleScales.subarray(st, en),
      );
      await yieldEventLoop();
    }

    sums.fill(0);
    counts.fill(0);
    let changed = 0;
    for (let s = 0; s < sampleCount; s += 1) {
      const cluster = assignments[s];
      if (prevAssignments[s] !== cluster) {
        prevAssignments[s] = cluster;
        changed += 1;
      }
      counts[cluster] += 1;
      const sOff = s * dim;
      const sumOff = cluster * dim;
      for (let j = 0; j < dim; j += 1) {
        sums[sumOff + j] += sampleMatrix[sOff + j];
      }
    }

    let emptyClusters = 0;
    for (let c = 0; c < numClusters; c += 1) {
      if (counts[c] > 0) {
        const sumOff = c * dim;
        let normSq = 0;
        for (let j = 0; j < dim; j += 1) {
          const v = sums[sumOff + j];
          normSq += v * v;
        }
        const norm = Math.sqrt(normSq);
        if (norm > 0) {
          const inv = 1 / norm;
          const cOff = c * dim;
          for (let j = 0; j < dim; j += 1) {
            centroids[cOff + j] = sums[sumOff + j] * inv;
          }
        }
      } else {
        emptyClusters += 1;
      }
    }

    if (emptyClusters > 0) {
      const used = new Uint8Array(sampleCount);
      for (let c = 0; c < numClusters; c += 1) {
        if (counts[c] > 0) continue;
        let worstSample = -1;
        let worstDot = Infinity;
        for (let s = 0; s < sampleCount; s += 1) {
          if (used[s]) continue;
          if (sampleBestDot[s] < worstDot) {
            worstDot = sampleBestDot[s];
            worstSample = s;
          }
        }
        if (worstSample >= 0) {
          used[worstSample] = 1;
          centroids.set(
            sampleMatrix.subarray(worstSample * dim, (worstSample + 1) * dim),
            c * dim,
          );
        }
      }
    }

    if (iter > 0 && changed === 0) break;
    await yieldEventLoop();
  }

  return centroids;
}

function isWorseCandidate(slotA, scoreA, slotB, scoreB, ids) {
  return scoreA < scoreB || (scoreA === scoreB && ids[slotA] > ids[slotB]);
}

function heapSiftUp(slots, scores, ids, idx) {
  let i = idx;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!isWorseCandidate(slots[i], scores[i], slots[parent], scores[parent], ids)) break;
    const tmpSlot = slots[i];
    const tmpScore = scores[i];
    slots[i] = slots[parent];
    scores[i] = scores[parent];
    slots[parent] = tmpSlot;
    scores[parent] = tmpScore;
    i = parent;
  }
}

function heapSiftDown(slots, scores, ids, idx, size) {
  let i = idx;
  for (;;) {
    const left = (i << 1) + 1;
    if (left >= size) break;
    const right = left + 1;
    let worst = left;
    if (right < size && isWorseCandidate(slots[right], scores[right], slots[left], scores[left], ids)) {
      worst = right;
    }
    if (!isWorseCandidate(slots[worst], scores[worst], slots[i], scores[i], ids)) break;
    const tmpSlot = slots[i];
    const tmpScore = scores[i];
    slots[i] = slots[worst];
    scores[i] = scores[worst];
    slots[worst] = tmpSlot;
    scores[worst] = tmpScore;
    i = worst;
  }
}

function selectTopProbes(centroidScores, numClusters, probeCount, outClusters, outScores) {
  if (probeCount >= numClusters) {
    for (let c = 0; c < numClusters; c += 1) outClusters[c] = c;
    return numClusters;
  }
  let size = 0;
  for (let c = 0; c < numClusters; c += 1) {
    const sc = centroidScores[c];
    if (size < probeCount) {
      outClusters[size] = c;
      outScores[size] = sc;
      let i = size;
      size += 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (outScores[i] < outScores[p] || (outScores[i] === outScores[p] && outClusters[i] > outClusters[p])) {
          const tc = outClusters[i];
          const ts = outScores[i];
          outClusters[i] = outClusters[p];
          outScores[i] = outScores[p];
          outClusters[p] = tc;
          outScores[p] = ts;
          i = p;
        } else {
          break;
        }
      }
    } else if (sc > outScores[0] || (sc === outScores[0] && c < outClusters[0])) {
      outClusters[0] = c;
      outScores[0] = sc;
      let i = 0;
      for (;;) {
        const left = (i << 1) + 1;
        if (left >= size) break;
        const right = left + 1;
        let worst = left;
        if (
          right < size
          && (outScores[right] < outScores[left] || (outScores[right] === outScores[left] && outClusters[right] > outClusters[left]))
        ) {
          worst = right;
        }
        if (
          outScores[worst] < outScores[i]
          || (outScores[worst] === outScores[i] && outClusters[worst] > outClusters[i])
        ) {
          const tc = outClusters[i];
          const ts = outScores[i];
          outClusters[i] = outClusters[worst];
          outScores[i] = outScores[worst];
          outClusters[worst] = tc;
          outScores[worst] = ts;
          i = worst;
        } else {
          break;
        }
      }
    }
  }
  return size;
}

export function normalizeUnit(vec, dim = vec.length) {
  const out = new Float32Array(dim);
  writeUnitNormalized(out, 0, vec, dim);
  return out;
}

export function quantizeUnitVectorInt8(unitVec, dim = unitVec.length) {
  const q = new Int8Array(dim);
  const scale = quantizeSliceInto(unitVec, 0, q, 0, dim);
  return { q, scale };
}

export function dequantizeInt8(qMatrix, slot, dim, scale) {
  const out = new Float32Array(dim);
  const offset = slot * dim;
  for (let i = 0; i < dim; i += 1) {
    out[i] = qMatrix[offset + i] * scale;
  }
  return out;
}

export function dotInt8Scaled(queryFloat32, qMatrix, offset, dim, scale) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  const limit = dim - (dim & 3);
  let i = 0;
  let j = offset;
  for (; i < limit; i += 4, j += 4) {
    s0 += queryFloat32[i] * qMatrix[j];
    s1 += queryFloat32[i + 1] * qMatrix[j + 1];
    s2 += queryFloat32[i + 2] * qMatrix[j + 2];
    s3 += queryFloat32[i + 3] * qMatrix[j + 3];
  }
  let sum = (s0 + s1) + (s2 + s3);
  for (; i < dim; i += 1, j += 1) {
    sum += queryFloat32[i] * qMatrix[j];
  }
  return sum * scale;
}

export class AdaptiveVectorIndex {
  constructor({
    dim = 0,
    annThreshold = DEFAULT_ANN_THRESHOLD,
    nProbe = null,
    maxClusters = 256,
    seed = 1337,
  } = {}) {
    this.dim = Number.isInteger(dim) && dim > 0 ? dim : 0;
    this.ids = [];
    this.pos = new Map();
    this.mode = 'exact';
    this.annThreshold = Math.max(1, Math.floor(Number(annThreshold) || DEFAULT_ANN_THRESHOLD));
    this.userNProbe = nProbe == null ? null : Math.max(1, Math.floor(Number(nProbe)));
    this.nProbe = this.userNProbe ?? 0;
    this.maxClusters = Math.max(1, Math.floor(Number(maxClusters) || 256));
    this.seed = seed >>> 0;
    this.rebuilds = 0;
    this.incrementalUpdates = 0;
    this.clusters = 0;
    this.capacity = 0;
    this.matrix = new Float32Array(0);
    this.qMatrix = new Int8Array(0);
    this.scales = new Float32Array(0);
    this.centroids = new Float32Array(0);
    this.lists = [];
    this.lastScanned = 0;
    this.version = -1;
    this.model = null;
    this._builtCount = 0;
    this._appendedSinceBuild = 0;
    this._tombstones = new Set();
    this._centroidScores = new Float32Array(0);
    this._probeClusters = new Int32Array(0);
    this._probeScores = new Float32Array(0);
  }

  get byteLength() {
    if (this.mode === 'exact') return this.matrix.byteLength;
    return this.qMatrix.byteLength + this.scales.byteLength + this.centroids.byteLength;
  }

  _computeClusterCount(count) {
    const minK = Math.min(MIN_CLUSTERS, count);
    const targetK = Math.round(Math.sqrt(count));
    return Math.max(minK, Math.min(this.maxClusters, count, targetK));
  }

  _computeDefaultNProbe(numClusters) {
    if (numClusters <= 0) return 0;
    if (this.userNProbe !== null) return Math.max(1, Math.min(numClusters, this.userNProbe));
    return Math.min(numClusters, Math.max(6, Math.ceil(Math.sqrt(numClusters) * 1.5)));
  }

  _buildIvfFromQuantized(sampleMatrix, sampleSlots) {
    const count = this.ids.length;
    const dim = this.dim;
    const sampleCount = sampleSlots.length;
    const numClusters = this._computeClusterCount(count);
    const rng = createSeededRng(this.seed);

    const sampleQ = new Int8Array(sampleCount * dim);
    const sampleScales = new Float32Array(sampleCount);
    for (let s = 0; s < sampleCount; s += 1) {
      const slot = sampleSlots[s];
      sampleQ.set(this.qMatrix.subarray(slot * dim, (slot + 1) * dim), s * dim);
      sampleScales[s] = this.scales[slot];
    }

    this.centroids = trainCentroidsSphericalKMeans(
      sampleMatrix,
      sampleQ,
      sampleScales,
      sampleCount,
      numClusters,
      dim,
      rng,
    );
    this.clusters = numClusters;
    this.nProbe = this._computeDefaultNProbe(numClusters);

    const qCentroids = new Int8Array(numClusters * dim);
    const cScales = new Float32Array(numClusters);
    quantizeCentroids(this.centroids, numClusters, dim, qCentroids, cScales);

    const assignments = new Int32Array(count);
    assignInt8Tiled(this.qMatrix, count, qCentroids, cScales, numClusters, dim, assignments, null, null);

    const lists = Array.from({ length: numClusters }, () => []);
    for (let slot = 0; slot < count; slot += 1) {
      lists[assignments[slot]].push(slot);
    }

    this.lists = lists;
    this.mode = 'ivf-int8';
    this.matrix = new Float32Array(0);
    this._builtCount = count;
    this._appendedSinceBuild = 0;
    this._centroidScores = new Float32Array(numClusters);
    this._probeClusters = new Int32Array(numClusters);
    this._probeScores = new Float32Array(numClusters);
  }

  buildFromVectors(ids, vectors) {
    const inputCount = Math.min(ids?.length || 0, vectors?.length || 0);
    if (this.dim === 0) {
      for (let i = 0; i < inputCount; i += 1) {
        const v = vectors[i];
        if (v && v.length > 0) {
          this.dim = v.length;
          break;
        }
      }
    }

    const dim = this.dim;
    const keptIds = [];
    const keptVecs = [];
    const pos = new Map();

    if (dim > 0) {
      for (let i = 0; i < inputCount; i += 1) {
        const id = ids[i];
        const v = vectors[i];
        if (!v || v.length !== dim || pos.has(id)) continue;
        pos.set(id, keptIds.length);
        keptIds.push(id);
        keptVecs.push(v);
      }
    }

    const count = keptIds.length;
    this.ids = keptIds;
    this.pos = pos;
    this._tombstones.clear();
    this.capacity = count;
    this.lastScanned = 0;

    if (count === 0 || dim === 0) {
      this.mode = 'exact';
      this.clusters = 0;
      this.nProbe = this.userNProbe ?? 0;
      this.matrix = new Float32Array(0);
      this.qMatrix = new Int8Array(0);
      this.scales = new Float32Array(0);
      this.centroids = new Float32Array(0);
      this.lists = [];
      this._builtCount = 0;
      this._appendedSinceBuild = 0;
      this.rebuilds += 1;
      return this;
    }

    if (count < this.annThreshold) {
      const matrix = new Float32Array(count * dim);
      for (let i = 0; i < count; i += 1) {
        writeUnitNormalized(matrix, i * dim, keptVecs[i], dim);
      }
      this.mode = 'exact';
      this.matrix = matrix;
      this.qMatrix = new Int8Array(0);
      this.scales = new Float32Array(0);
      this.centroids = new Float32Array(0);
      this.lists = [];
      this.clusters = 0;
      this.nProbe = this.userNProbe ?? 0;
      this._builtCount = count;
      this._appendedSinceBuild = 0;
      this.rebuilds += 1;
      return this;
    }

    // IVF-Int8 mode: stream directly into compact Int8 storage
    this.qMatrix = new Int8Array(count * dim);
    this.scales = new Float32Array(count);
    const scratch = new Float32Array(dim);
    for (let i = 0; i < count; i += 1) {
      writeUnitNormalized(scratch, 0, keptVecs[i], dim);
      this.scales[i] = quantizeSliceInto(scratch, 0, this.qMatrix, i * dim, dim);
    }

    const numClusters = this._computeClusterCount(count);
    const sampleSize = Math.min(count, MAX_TRAIN_SAMPLES, Math.max(numClusters * 20, 1536));
    const sampleRng = createSeededRng((this.seed ^ 0x5bf03635) >>> 0);
    const sampleSlots = sampleIndices(count, sampleSize, sampleRng);
    const sampleMatrix = new Float32Array(sampleSize * dim);
    for (let s = 0; s < sampleSize; s += 1) {
      writeUnitNormalized(sampleMatrix, s * dim, keptVecs[sampleSlots[s]], dim);
    }

    this._buildIvfFromQuantized(sampleMatrix, sampleSlots);
    this.rebuilds += 1;
    return this;
  }

  /**
   * Streaming twin of buildFromVectors: consumes `{ id, vec }` rows one at a time, so peak memory is the final index plus one
   * row instead of raw rows + decoded vectors + the index. Below annThreshold the result is identical to buildFromVectors; at
   * scale the IVF is trained on the int8 data (as _rebalanceIvf does), so clusters differ only by quantization noise.
   * @param {Iterable<{id:string, vec:ArrayLike<number>}>} rows
   * @param {{countHint?:number}} [opts] expected row count; only sizes the first allocation
   */
  buildFromStream(rows, { countHint = 0 } = {}) {
    const threshold = this.annThreshold;
    let dim = this.dim;
    const ids = [];
    const pos = new Map();
    let f32 = null; // exact phase: unit vectors
    let fcap = 0;
    let q = null; // ivf phase: int8 rows
    let scales = null;
    let capacity = 0;
    let scratch = null;

    const toIvf = () => {
      capacity = Math.max(Number(countHint) || 0, ids.length + 1, threshold * 2);
      q = new Int8Array(capacity * dim);
      scales = new Float32Array(capacity);
      for (let i = 0; i < ids.length; i += 1) scales[i] = quantizeSliceInto(f32, i * dim, q, i * dim, dim);
      f32 = null;
    };

    for (const row of rows) {
      const vec = row?.vec;
      if (!vec || vec.length === 0) continue;
      if (dim === 0) dim = vec.length;
      if (vec.length !== dim || pos.has(row.id)) continue;
      const slot = ids.length;
      if (q === null) {
        if (slot >= threshold) toIvf();
        else if (slot >= fcap) {
          fcap = Math.min(threshold, Math.max(16, fcap * 2, Math.min(Number(countHint) || 0, threshold)));
          const grown = new Float32Array(fcap * dim);
          if (f32) grown.set(f32.subarray(0, slot * dim));
          f32 = grown;
        }
      }
      if (q !== null) {
        if (slot >= capacity) {
          capacity = Math.ceil(capacity * 1.5);
          const gq = new Int8Array(capacity * dim);
          gq.set(q);
          const gs = new Float32Array(capacity);
          gs.set(scales);
          q = gq;
          scales = gs;
        }
        scratch ||= new Float32Array(dim);
        writeUnitNormalized(scratch, 0, vec, dim);
        scales[slot] = quantizeSliceInto(scratch, 0, q, slot * dim, dim);
      } else {
        writeUnitNormalized(f32, slot * dim, vec, dim);
      }
      pos.set(row.id, slot);
      ids.push(row.id);
    }

    this.dim = dim;
    this.ids = ids;
    this.pos = pos;
    this._tombstones.clear();
    this.lastScanned = 0;
    const count = ids.length;
    if (q === null && count >= threshold && count > 0) toIvf();

    if (q === null) {
      this.mode = 'exact';
      this.matrix = count > 0 ? f32.slice(0, count * dim) : new Float32Array(0);
      this.qMatrix = new Int8Array(0);
      this.scales = new Float32Array(0);
      this.centroids = new Float32Array(0);
      this.lists = [];
      this.clusters = 0;
      this.nProbe = this.userNProbe ?? 0;
      this.capacity = count;
      this._builtCount = count;
      this._appendedSinceBuild = 0;
      this.rebuilds += 1;
      return this;
    }
    this.qMatrix = q;
    this.scales = scales;
    this.capacity = capacity;
    this._rebalanceIvf();
    return this;
  }

  async _buildIvfFromQuantizedAsync(sampleMatrix, sampleSlots, { assignChunk = 512 } = {}) {
    const count = this.ids.length;
    const dim = this.dim;
    const sampleCount = sampleSlots.length;
    const numClusters = this._computeClusterCount(count);
    const rng = createSeededRng(this.seed);

    const sampleQ = new Int8Array(sampleCount * dim);
    const sampleScales = new Float32Array(sampleCount);
    for (let s = 0; s < sampleCount; s += 1) {
      const slot = sampleSlots[s];
      sampleQ.set(this.qMatrix.subarray(slot * dim, (slot + 1) * dim), s * dim);
      sampleScales[s] = this.scales[slot];
    }

    this.centroids = await trainCentroidsSphericalKMeansAsync(
      sampleMatrix,
      sampleQ,
      sampleScales,
      sampleCount,
      numClusters,
      dim,
      rng,
    );
    this.clusters = numClusters;
    this.nProbe = this._computeDefaultNProbe(numClusters);

    const qCentroids = new Int8Array(numClusters * dim);
    const cScales = new Float32Array(numClusters);
    quantizeCentroids(this.centroids, numClusters, dim, qCentroids, cScales);

    const assignments = new Int32Array(count);
    const step = Math.max(4, assignChunk - (assignChunk & 3));
    for (let start = 0; start < count; start += step) {
      const end = Math.min(count, start + step);
      const len = end - start;
      assignInt8Tiled(
        this.qMatrix.subarray(start * dim, end * dim),
        len,
        qCentroids,
        cScales,
        numClusters,
        dim,
        assignments.subarray(start, end),
        null,
        null,
      );
      if (end < count) await yieldEventLoop();
    }

    const lists = Array.from({ length: numClusters }, () => []);
    for (let slot = 0; slot < count; slot += 1) {
      lists[assignments[slot]].push(slot);
    }

    this.lists = lists;
    this.mode = 'ivf-int8';
    this.matrix = new Float32Array(0);
    this._builtCount = count;
    this._appendedSinceBuild = 0;
    this._centroidScores = new Float32Array(numClusters);
    this._probeClusters = new Int32Array(numClusters);
    this._probeScores = new Float32Array(numClusters);
  }

  async buildFromVectorsAsync(ids, vectors, { yieldEvery = 1024 } = {}) {
    const inputCount = Math.min(ids?.length || 0, vectors?.length || 0);
    if (this.dim === 0) {
      for (let i = 0; i < inputCount; i += 1) {
        const v = vectors[i];
        if (v && v.length > 0) {
          this.dim = v.length;
          break;
        }
      }
    }

    const dim = this.dim;
    const keptIds = [];
    const keptVecs = [];
    const pos = new Map();

    if (dim > 0) {
      for (let i = 0; i < inputCount; i += 1) {
        const id = ids[i];
        const v = vectors[i];
        if (!v || v.length !== dim || pos.has(id)) continue;
        pos.set(id, keptIds.length);
        keptIds.push(id);
        keptVecs.push(v);
      }
    }

    const count = keptIds.length;
    this.ids = keptIds;
    this.pos = pos;
    this._tombstones.clear();
    this.capacity = count;
    this.lastScanned = 0;

    if (count === 0 || dim === 0) {
      this.mode = 'exact';
      this.clusters = 0;
      this.nProbe = this.userNProbe ?? 0;
      this.matrix = new Float32Array(0);
      this.qMatrix = new Int8Array(0);
      this.scales = new Float32Array(0);
      this.centroids = new Float32Array(0);
      this.lists = [];
      this._builtCount = 0;
      this._appendedSinceBuild = 0;
      this.rebuilds += 1;
      return this;
    }

    const chunk = Math.max(256, yieldEvery);
    if (count < this.annThreshold) {
      const matrix = new Float32Array(count * dim);
      for (let i = 0; i < count; i += 1) {
        writeUnitNormalized(matrix, i * dim, keptVecs[i], dim);
        if ((i + 1) % chunk === 0 && i + 1 < count) await yieldEventLoop();
      }
      this.mode = 'exact';
      this.matrix = matrix;
      this.qMatrix = new Int8Array(0);
      this.scales = new Float32Array(0);
      this.centroids = new Float32Array(0);
      this.lists = [];
      this.clusters = 0;
      this.nProbe = this.userNProbe ?? 0;
      this._builtCount = count;
      this._appendedSinceBuild = 0;
      this.rebuilds += 1;
      return this;
    }

    this.qMatrix = new Int8Array(count * dim);
    this.scales = new Float32Array(count);
    const scratch = new Float32Array(dim);
    for (let i = 0; i < count; i += 1) {
      writeUnitNormalized(scratch, 0, keptVecs[i], dim);
      this.scales[i] = quantizeSliceInto(scratch, 0, this.qMatrix, i * dim, dim);
      if ((i + 1) % chunk === 0 && i + 1 < count) await yieldEventLoop();
    }

    const numClusters = this._computeClusterCount(count);
    const sampleSize = Math.min(count, MAX_TRAIN_SAMPLES, Math.max(numClusters * 20, 1536));
    const sampleRng = createSeededRng((this.seed ^ 0x5bf03635) >>> 0);
    const sampleSlots = sampleIndices(count, sampleSize, sampleRng);
    const sampleMatrix = new Float32Array(sampleSize * dim);
    for (let s = 0; s < sampleSize; s += 1) {
      writeUnitNormalized(sampleMatrix, s * dim, keptVecs[sampleSlots[s]], dim);
    }
    await yieldEventLoop();

    await this._buildIvfFromQuantizedAsync(sampleMatrix, sampleSlots);
    this.rebuilds += 1;
    return this;
  }

  _compactTombstones() {
    if (this._tombstones.size === 0) return;
    const dim = this.dim;
    const oldCount = this.ids.length;
    const liveIds = [];
    const livePos = new Map();
    const keepSlots = [];
    for (let slot = 0; slot < oldCount; slot += 1) {
      if (this._tombstones.has(slot)) continue;
      livePos.set(this.ids[slot], liveIds.length);
      liveIds.push(this.ids[slot]);
      keepSlots.push(slot);
    }
    const liveCount = liveIds.length;
    if (this.mode === 'exact') {
      const compact = new Float32Array(liveCount * dim);
      for (let i = 0; i < liveCount; i += 1) {
        const s = keepSlots[i];
        compact.set(this.matrix.subarray(s * dim, (s + 1) * dim), i * dim);
      }
      this.matrix = compact;
    } else {
      const compactQ = new Int8Array(liveCount * dim);
      const compactScales = new Float32Array(liveCount);
      for (let i = 0; i < liveCount; i += 1) {
        const s = keepSlots[i];
        compactQ.set(this.qMatrix.subarray(s * dim, (s + 1) * dim), i * dim);
        compactScales[i] = this.scales[s];
      }
      this.qMatrix = compactQ;
      this.scales = compactScales;
    }
    this.ids = liveIds;
    this.pos = livePos;
    this.capacity = liveCount;
    this._tombstones.clear();
  }

  removeIds(ids, { maxRatio = 0.05, maxCount = 500 } = {}) {
    if (!Array.isArray(ids) || !ids.length) return true;
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      const slot = this.pos.get(id);
      if (slot !== undefined) {
        this.pos.delete(id);
        this._tombstones.add(slot);
      }
    }
    const total = this.ids.length;
    const dead = this._tombstones.size;
    if (dead === 0) return true;
    if (total === 0 || dead >= total) return false;
    if (dead > maxCount || (dead / total) > maxRatio) return false;
    return true;
  }

  _promoteExactToIvf() {
    this._compactTombstones();
    const count = this.ids.length;
    const dim = this.dim;
    const exactMatrix = this.matrix;
    if (count === 0 || dim === 0) return;

    this.qMatrix = new Int8Array(count * dim);
    this.scales = new Float32Array(count);
    this.capacity = count;
    for (let i = 0; i < count; i += 1) {
      this.scales[i] = quantizeSliceInto(exactMatrix, i * dim, this.qMatrix, i * dim, dim);
    }

    const numClusters = this._computeClusterCount(count);
    const sampleSize = Math.min(count, MAX_TRAIN_SAMPLES, Math.max(numClusters * 20, 1536));
    const sampleRng = createSeededRng((this.seed ^ 0x5bf03635) >>> 0);
    const sampleSlots = sampleIndices(count, sampleSize, sampleRng);
    const sampleMatrix = new Float32Array(sampleSize * dim);
    for (let s = 0; s < sampleSize; s += 1) {
      const slot = sampleSlots[s];
      sampleMatrix.set(exactMatrix.subarray(slot * dim, (slot + 1) * dim), s * dim);
    }

    this._buildIvfFromQuantized(sampleMatrix, sampleSlots);
    this.rebuilds += 1;
  }

  _rebalanceIvf() {
    this._compactTombstones();
    const count = this.ids.length;
    const dim = this.dim;
    if (count === 0 || dim === 0) return;

    if (this.capacity > count) {
      const compactQ = new Int8Array(count * dim);
      compactQ.set(this.qMatrix.subarray(0, count * dim), 0);
      const compactScales = new Float32Array(count);
      compactScales.set(this.scales.subarray(0, count), 0);
      this.qMatrix = compactQ;
      this.scales = compactScales;
      this.capacity = count;
    }

    const numClusters = this._computeClusterCount(count);
    const sampleSize = Math.min(count, MAX_TRAIN_SAMPLES, Math.max(numClusters * 20, 1536));
    const sampleRng = createSeededRng((this.seed ^ 0x5bf03635) >>> 0);
    const sampleSlots = sampleIndices(count, sampleSize, sampleRng);
    const sampleMatrix = new Float32Array(sampleSize * dim);
    const scratch = new Float32Array(dim);
    for (let s = 0; s < sampleSize; s += 1) {
      const slot = sampleSlots[s];
      const off = slot * dim;
      const scale = this.scales[slot];
      for (let j = 0; j < dim; j += 1) {
        scratch[j] = this.qMatrix[off + j] * scale;
      }
      writeUnitNormalized(sampleMatrix, s * dim, scratch, dim);
    }

    this._buildIvfFromQuantized(sampleMatrix, sampleSlots);
    this.rebuilds += 1;
  }

  append(id, vec) {
    if (!vec || typeof vec.length !== 'number') return false;
    if (this.dim === 0 && this.ids.length === 0 && vec.length > 0) {
      this.dim = vec.length;
    }
    if (this.dim === 0 || vec.length !== this.dim || this.pos.has(id)) return false;

    const dim = this.dim;
    const slot = this.ids.length;

    if (this.mode === 'exact') {
      if (slot >= this.capacity) {
        const newCap = Math.max(slot + 1, Math.ceil(this.capacity * 1.5), 16);
        const grown = new Float32Array(newCap * dim);
        if (slot > 0) grown.set(this.matrix.subarray(0, slot * dim), 0);
        this.matrix = grown;
        this.capacity = newCap;
      }
      writeUnitNormalized(this.matrix, slot * dim, vec, dim);
      this.ids.push(id);
      this.pos.set(id, slot);
      this.incrementalUpdates += 1;

      if ((this.ids.length - this._tombstones.size) >= Math.ceil(this.annThreshold * PROMOTION_FACTOR)) {
        this._promoteExactToIvf();
      }
      return true;
    }

    // IVF-Int8 incremental append
    if (slot >= this.capacity) {
      const newCap = Math.max(slot + 1, Math.ceil(this.capacity * 1.5), 16);
      const grownQ = new Int8Array(newCap * dim);
      const grownScales = new Float32Array(newCap);
      if (slot > 0) {
        grownQ.set(this.qMatrix.subarray(0, slot * dim), 0);
        grownScales.set(this.scales.subarray(0, slot), 0);
      }
      this.qMatrix = grownQ;
      this.scales = grownScales;
      this.capacity = newCap;
    }

    const unit = normalizeUnit(vec, dim);
    this.scales[slot] = quantizeSliceInto(unit, 0, this.qMatrix, slot * dim, dim);
    this.ids.push(id);
    this.pos.set(id, slot);

    const bestCluster = findNearestCentroidFloat32(unit, 0, this.centroids, this.clusters, dim);
    this.lists[bestCluster].push(slot);
    this._appendedSinceBuild += 1;
    this.incrementalUpdates += 1;

    if (this._builtCount > 0 && this._appendedSinceBuild > this._builtCount * REBALANCE_GROWTH_RATIO) {
      this._rebalanceIvf();
    }
    return true;
  }

  getVector(id) {
    const slot = this.pos.get(id);
    if (slot === undefined) return null;
    if (this.mode === 'exact') {
      return this.matrix.subarray(slot * this.dim, (slot + 1) * this.dim);
    }
    const reconstructed = dequantizeInt8(this.qMatrix, slot, this.dim, this.scales[slot]);
    return normalizeUnit(reconstructed, this.dim);
  }

  search(queryVec, { topK = 60, floor = -1, nProbe = null, exact = false } = {}) {
    const count = this.ids.length;
    const tombstones = this._tombstones.size > 0 ? this._tombstones : null;
    const liveCount = tombstones ? count - tombstones.size : count;
    const dim = this.dim;
    if (liveCount <= 0 || dim === 0 || !queryVec || queryVec.length !== dim || topK <= 0) {
      this.lastScanned = 0;
      return [];
    }

    const q = normalizeUnit(queryVec, dim);
    const k = Math.min(Math.floor(topK), liveCount);
    const ids = this.ids;
    const heapSlots = new Int32Array(k);
    const heapScores = new Float64Array(k);
    let heapSize = 0;

    const pushCandidate = (slot, score) => {
      if (score < floor) return;
      if (heapSize < k) {
        heapSlots[heapSize] = slot;
        heapScores[heapSize] = score;
        heapSiftUp(heapSlots, heapScores, ids, heapSize);
        heapSize += 1;
      } else if (score > heapScores[0] || (score === heapScores[0] && ids[slot] < ids[heapSlots[0]])) {
        heapSlots[0] = slot;
        heapScores[0] = score;
        heapSiftDown(heapSlots, heapScores, ids, 0, heapSize);
      }
    };

    if (this.mode === 'exact') {
      const matrix = this.matrix;
      for (let slot = 0, off = 0; slot < count; slot += 1, off += dim) {
        if (tombstones && tombstones.has(slot)) continue;
        const score = dotFloat32Unrolled(q, 0, matrix, off, dim);
        if (score >= floor && (heapSize < k || score >= heapScores[0])) {
          pushCandidate(slot, score);
        }
      }
      this.lastScanned = liveCount;
    } else if (exact === true) {
      const qMatrix = this.qMatrix;
      const scales = this.scales;
      for (let slot = 0, off = 0; slot < count; slot += 1, off += dim) {
        if (tombstones && tombstones.has(slot)) continue;
        const score = dotInt8Scaled(q, qMatrix, off, dim, scales[slot]);
        if (score >= floor && (heapSize < k || score >= heapScores[0])) {
          pushCandidate(slot, score);
        }
      }
      this.lastScanned = liveCount;
    } else {
      const numClusters = this.clusters;
      const centroids = this.centroids;
      const centroidScores = this._centroidScores;
      for (let c = 0, off = 0; c < numClusters; c += 1, off += dim) {
        centroidScores[c] = dotFloat32Unrolled(q, 0, centroids, off, dim);
      }
      const probeCount = Math.max(1, Math.min(numClusters, nProbe ?? this.nProbe));
      const selectedCount = selectTopProbes(
        centroidScores,
        numClusters,
        probeCount,
        this._probeClusters,
        this._probeScores,
      );

      const qMatrix = this.qMatrix;
      const scales = this.scales;
      const lists = this.lists;
      const probeClusters = this._probeClusters;
      let scanned = 0;

      for (let p = 0; p < selectedCount; p += 1) {
        const list = lists[probeClusters[p]];
        const len = list.length;
        for (let i = 0; i < len; i += 1) {
          const slot = list[i];
          if (tombstones && tombstones.has(slot)) continue;
          scanned += 1;
          const score = dotInt8Scaled(q, qMatrix, slot * dim, dim, scales[slot]);
          if (score >= floor && (heapSize < k || score >= heapScores[0])) {
            pushCandidate(slot, score);
          }
        }
      }
      this.lastScanned = scanned;
    }

    const results = new Array(heapSize);
    for (let i = 0; i < heapSize; i += 1) {
      results[i] = [ids[heapSlots[i]], heapScores[i]];
    }
    results.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return results;
  }

  stats() {
    const count = this.ids.length;
    const byteLength = this.byteLength;
    const float32Bytes = count * this.dim * 4;
    const memoryReductionVsFloat32 = byteLength > 0 ? float32Bytes / byteLength : 1;
    return {
      mode: this.mode,
      count,
      dim: this.dim,
      clusters: this.clusters,
      nProbe: this.nProbe,
      byteLength,
      memoryReductionVsFloat32,
      rebuilds: this.rebuilds,
      incrementalUpdates: this.incrementalUpdates,
    };
  }

  get tombstoneCount() {
    return this._tombstones.size;
  }
}
