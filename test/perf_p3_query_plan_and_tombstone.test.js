import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveVectorIndex } from '../src/vector_index.js';
import { startMaintenance } from '../src/maintenance.js';
import { makeEngine } from './helpers.js';

function unitVec(dim, seed) {
  const v = new Float32Array(dim);
  let s = seed >>> 0;
  let norm = 0;
  for (let i = 0; i < dim; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const x = (s / 4294967296) * 2 - 1;
    v[i] = x;
    norm += x * x;
  }
  const inv = 1 / Math.sqrt(norm || 1);
  for (let i = 0; i < dim; i += 1) v[i] *= inv;
  return v;
}

test('1. Query plan for memory_records batch lookup uses PRIMARY KEY (with full private-channel guard)', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  try {
    const ids = [];
    for (let i = 0; i < 60; i += 1) {
      e.ingestSource({ scopeId: 'acme', sourceId: `d-${i}`, content: `Document payload number ${i} about AgentSea architecture.`, principalId: 'alice' });
    }
    const rows = e.db.prepare("SELECT id FROM memory_records WHERE scope_id = 'acme' LIMIT 50").all();
    for (const r of rows) ids.push(r.id);
    const qm = ids.map(() => '?').join(',');

    const visPlan = e.db.prepare(
      `EXPLAIN QUERY PLAN SELECT m.id FROM memory_records m
       LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
       WHERE m.id IN (${qm}) AND COALESCE(m.scope_id, '') = ?
         AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
         AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))`
    ).all(...ids, 'acme', 0).map((r) => r.detail).join(' | ');
    assert.ok(visPlan.includes('sqlite_autoindex_memory_records_1'), `expected PK lookup, got: ${visPlan}`);
    assert.ok(!visPlan.includes('memory_records_scope'), `must not scan memory_records_scope, got: ${visPlan}`);

    const loadPlan = e.db.prepare(
      `EXPLAIN QUERY PLAN SELECT m.*, s.retracted_at AS source_retracted, s.kind AS source_kind FROM memory_records m
       JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
       WHERE m.id IN (${qm}) AND COALESCE(m.scope_id, '') = ?
         AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL`
    ).all(...ids, 'acme').map((r) => r.detail).join(' | ');
    assert.ok(loadPlan.includes('sqlite_autoindex_memory_records_1'), `expected PK lookup, got: ${loadPlan}`);
    assert.ok(!loadPlan.includes('memory_records_scope'), `must not scan memory_records_scope, got: ${loadPlan}`);

    // Functional check: loadRecords & graph expansion preserve scope isolation
    const loaded = e.loadRecords('acme', ids.slice(0, 10));
    assert.equal(loaded.length, 10);
    assert.equal(e.loadRecords('other', ids.slice(0, 10)).length, 0);
  } finally {
    e.close();
  }
});

test('2. AdaptiveVectorIndex.removeIds skips tombstoned slots in both exact & ivf-int8, guards promotion, and compacts on rebalance', () => {
  const dim = 16;

  // (a) mode === 'exact' + promotion guard with tombstones
  const exactIdx = new AdaptiveVectorIndex({ dim, annThreshold: 42, maxClusters: 16 });
  const eIds = [];
  const eVecs = [];
  for (let i = 0; i < 55; i += 1) {
    eIds.push(`e_${i}`);
    eVecs.push(unitVec(dim, 500 + i));
  }
  exactIdx.buildFromVectors(eIds.slice(0, 40), eVecs.slice(0, 40));
  assert.equal(exactIdx.mode, 'exact');
  // 2 / 40 = 0.05 (at maxRatio boundary -> kept)
  assert.equal(exactIdx.removeIds(['e_0', 'e_1']), true);
  assert.equal(exactIdx.tombstoneCount, 2);
  assert.equal(exactIdx.search(eVecs[0], { topK: 5 }).some(([id]) => id === 'e_0'), false);
  // ceil(42 * 1.25) = 53. Appending 13 vectors reaches total slots 53, liveCount = 51 < 53 -> must stay exact!
  for (let i = 40; i < 53; i += 1) exactIdx.append(eIds[i], eVecs[i]);
  assert.equal(exactIdx.mode, 'exact', 'must not promote while liveCount < ceil(annThreshold * 1.25)');
  // Appending 2 more brings liveCount to 53 -> promotes and compacts tombstones to 0!
  exactIdx.append(eIds[53], eVecs[53]);
  exactIdx.append(eIds[54], eVecs[54]);
  assert.equal(exactIdx.mode, 'ivf-int8');
  assert.equal(exactIdx.tombstoneCount, 0);
  assert.equal(exactIdx.pos.has('e_0'), false);

  // (b) mode === 'ivf-int8' + exact: true + lastScanned + rebalance compaction
  const idx = new AdaptiveVectorIndex({ dim, annThreshold: 32, maxClusters: 16 });
  const ids = [];
  const vecs = [];
  for (let i = 0; i < 64; i += 1) {
    ids.push(`r_${i}`);
    vecs.push(unitVec(dim, 1000 + i));
  }
  idx.buildFromVectors(ids, vecs);
  assert.equal(idx.mode, 'ivf-int8');

  const q7 = vecs[7];
  assert.equal(idx.search(q7, { topK: 5 })[0][0], 'r_7');

  assert.equal(idx.removeIds(['r_7']), true);
  assert.equal(idx.getVector('r_7'), null);
  assert.equal(idx.tombstoneCount, 1);
  const after = idx.search(q7, { topK: 10 });
  assert.equal(after.some(([id]) => id === 'r_7'), false);
  assert.ok(idx.lastScanned <= 63, `ivf-int8 lastScanned must exclude tombstoned slot (got ${idx.lastScanned})`);
  const afterExact = idx.search(q7, { topK: 10, exact: true });
  assert.equal(afterExact.some(([id]) => id === 'r_7'), false);

  // Re-append r_7 with a new vector -> becomes searchable again
  const newVec = unitVec(dim, 9999);
  assert.equal(idx.append('r_7', newVec), true);
  assert.equal(idx.search(newVec, { topK: 5 })[0][0], 'r_7');

  // Rebalance compacts tombstones cleanly to 0 without resurrecting old slot
  idx._rebalanceIvf();
  assert.equal(idx.tombstoneCount, 0);
  assert.equal(idx.ids.length, 64);
  assert.equal(idx.search(newVec, { topK: 5 })[0][0], 'r_7');

  // Exceeding maxRatio returns false to signal full rebuild
  assert.equal(idx.removeIds(['r_0', 'r_1', 'r_2', 'r_3']), false);
});

test('3. Engine tombstones ivf-int8 vectorCache on retract/revise without full rebuild, while external SQL still forces rebuild', async () => {
  const e = makeEngine({ annThreshold: 32, grants: { big: { alice: 'rw' } } });
  try {
    for (let i = 0; i < 50; i += 1) {
      e.ingestSource({
        scopeId: 'big',
        sourceId: `src-${i}`,
        content: `Dữ liệu vận hành dự án DeepSea số ${i} về chỉ mục vector phân cụm.`,
        principalId: 'alice',
      });
    }
    await e.drainQueue({ scopeId: 'big', batch: 200 });
    const idx1 = await e.vectorIndexAsync('big');
    assert.equal(idx1.mode, 'ivf-int8');
    assert.equal(idx1.rebuilds, 1);

    // Retract 1 source -> O(1) tombstone in ivf-int8 cache, rebuilds MUST remain 1!
    const targetRec = e.db.prepare("SELECT id FROM memory_records WHERE scope_id = 'big' AND source_id = 'src-49'").get().id;
    e.retractSource({ scopeId: 'big', sourceId: 'src-49', principalId: 'alice' });
    const idx2 = await e.vectorIndexAsync('big');
    assert.equal(idx2.rebuilds, 1, 'retracting 1 record in ivf-int8 must tombstone without full rebuild');
    assert.equal(idx2.pos.has(targetRec), false);
    assert.equal(idx2.ann.getVector(targetRec), null);

    // Revise 1 source -> tombstone old + incremental append new, rebuilds STILL 1!
    e.reviseSource({
      scopeId: 'big',
      sourceId: 'src-48',
      revision: 1,
      content: 'Bản sửa đổi chuyên biệt về tối ưu độ trễ dưới 2 giây cho AgentSea.',
      principalId: 'alice',
    });
    await e.drainQueue({ scopeId: 'big', batch: 50 });
    const idx3 = await e.vectorIndexAsync('big');
    assert.equal(idx3.rebuilds, 1, 'revising 1 record in ivf-int8 must tombstone + incremental append without full rebuild');

    // External SQL retraction bypassing engine must STILL force a full rebuild (rebuilds -> 2)
    const extRec = e.db.prepare("SELECT id FROM memory_records WHERE scope_id = 'big' AND source_id = 'src-0'").get().id;
    e.db.prepare('UPDATE memory_records SET retracted_at = ? WHERE id = ?').run(e.now(), extRec);
    const idx4 = await e.vectorIndexAsync('big');
    assert.equal(idx4.rebuilds, 2, 'external SQL invalidation must still force full rebuild');
    assert.equal(idx4.pos.has(extRec), false);
  } finally {
    e.close();
  }
});

test('4. Maintenance prewarmScopes handles explicit list, empty [] (disabled), auto, and ignores reused promotions', async () => {
  const runCase = async (prewarmScopes, consolidateResult) => {
    const events = [];
    const warmedIslands = [];
    const warmedVectors = [];
    const drained = [];
    const fakeEngine = {
      encoder: { model: 'test-e5' },
      async consolidateScope({ scopeId }) {
        return consolidateResult[scopeId] || { ok: true, status: 'skipped' };
      },
      async dreamScope() { return { ok: true, status: 'skipped' }; },
      async refreshPersonProfiles() { return { ok: true, status: 'refreshed' }; },
      warmIslandStats(scopeId) { warmedIslands.push(scopeId); },
      async drainQueue({ scopeId }) { drained.push(scopeId); },
      async vectorIndexAsync(scopeId, model) { warmedVectors.push([scopeId, model]); return { mode: 'ivf-int8' }; },
    };
    const m = startMaintenance(fakeEngine, {
      scopes: ['agentsea', 'reused_scope', 'idle'],
      principalId: 'sys',
      intervalMs: 15,
      prewarmScopes,
      log: (ev) => events.push(ev),
    });
    await new Promise((r) => setTimeout(r, 70));
    await m.stop();
    return { events, warmedIslands, warmedVectors, drained };
  };

  // (a) Explicit list: warms agentsea only, ignores reused: true & idle
  const r1 = await runCase(['agentsea'], {
    agentsea: { ok: true, status: 'promoted' },
    reused_scope: { ok: true, status: 'promoted', reused: true },
  });
  assert.ok(r1.warmedIslands.includes('agentsea'));
  assert.ok(!r1.warmedIslands.includes('reused_scope'), 'reused batch must not trigger warm');
  assert.ok(!r1.warmedIslands.includes('idle'));
  assert.ok(r1.drained.includes('agentsea'), 'must drain new consolidation embeddings before vector warm');
  assert.ok(r1.warmedVectors.some(([s, mod]) => s === 'agentsea' && mod === 'test-e5'));

  // (b) Empty prewarmScopes []: warms islands for mutated scope, NEVER warms vectors into LRU cache
  const r2 = await runCase([], { agentsea: { ok: true, status: 'promoted' } });
  assert.ok(r2.warmedIslands.includes('agentsea'));
  assert.equal(r2.warmedVectors.length, 0, 'empty prewarmScopes must disable vector warming');

  // (c) prewarmScopes: ['auto']: warms vectors for mutated scope
  const r3 = await runCase(['auto'], { agentsea: { ok: true, status: 'promoted' } });
  assert.ok(r3.warmedVectors.some(([s, mod]) => s === 'agentsea' && mod === 'test-e5'), 'auto prewarmScopes must warm vectors');
});
