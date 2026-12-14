import test from 'node:test';
import assert from 'node:assert/strict';
import { DeepseaMemoryEngine } from '../src/engine.js';
import {
  GRAPH_SCHEMA_SQL,
  RELATION_WEIGHTS,
  extractGraphRelations,
  graphMethods,
} from '../src/features/graph.js';
import { caught, code, fakeClock, makeEngine } from './helpers.js';

Object.assign(DeepseaMemoryEngine.prototype, graphMethods);

function recordIdsOf(engine, scopeId, sourceId) {
  return engine.db.prepare(
    'SELECT id, event_date FROM memory_records WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL AND superseded_at IS NULL ORDER BY ordinal',
  ).all(scopeId, sourceId);
}

function ingestAndIndex(engine, args) {
  const res = engine.ingestSource(args);
  const recs = recordIdsOf(engine, args.scopeId, res.sourceId);
  for (const r of recs) {
    const plain = engine.dec(args.scopeId, r.id, engine.db.prepare('SELECT text_cipher FROM memory_records WHERE id = ?').get(r.id).text_cipher);
    engine.indexRecordGraph(args.scopeId, r.id, plain, r.event_date);
  }
  return { ...res, recordIds: recs.map((r) => r.id) };
}

test('exports GRAPH_SCHEMA_SQL, frozen RELATION_WEIGHTS, and idempotent ensureGraphSchema', (t) => {
  assert.equal(typeof GRAPH_SCHEMA_SQL, 'string');
  assert.match(GRAPH_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS entity_edges/);
  assert.match(GRAPH_SCHEMA_SQL, /CREATE INDEX IF NOT EXISTS entity_edges_src/);
  assert.match(GRAPH_SCHEMA_SQL, /CREATE INDEX IF NOT EXISTS entity_edges_rec/);
  assert.match(GRAPH_SCHEMA_SQL, /CREATE INDEX IF NOT EXISTS entity_edges_trec/);

  assert.equal(Object.isFrozen(RELATION_WEIGHTS), true);
  assert.deepEqual(RELATION_WEIGHTS, {
    causal: 1.5,
    references: 1.4,
    temporal_next: 1.25,
    co_occurs: 1.0,
  });

  const engine = makeEngine();
  t.after(() => engine.close());
  engine.ensureGraphSchema();
  engine.ensureGraphSchema();

  const tables = engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entity_edges'").all();
  assert.equal(tables.length, 1);
  const indexes = engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'entity_edges'").all().map((r) => r.name);
  assert.ok(indexes.includes('entity_edges_src'));
  assert.ok(indexes.includes('entity_edges_rec'));
  assert.ok(indexes.includes('entity_edges_trec'));
});

test('extractGraphRelations: structured codes, wikilinks, VI/EN causal connectors, entity cap, determinism', () => {
  const sample = 'Khách hàng Minh ký Hợp đồng HD-2026-A1 tham chiếu ND-70, hóa đơn INV-8842, PR #42 và [[Dự án Bạch Đằng|Bạch Đằng]].';
  const r1 = extractGraphRelations(sample);
  const r2 = extractGraphRelations(sample);
  assert.deepEqual(r1, r2, 'must be deterministic');

  assert.ok(r1.entities.includes('minh'));
  assert.ok(r1.entities.includes('hd-2026-a1'));
  assert.ok(r1.entities.includes('nd-70'));
  assert.ok(r1.entities.includes('inv-8842'));
  assert.ok(r1.entities.includes('pr #42'));
  assert.ok(r1.entities.includes('du an bach dang'));

  const minhToHd = r1.edges.find((e) =>
    (e.src === 'minh' && e.dst === 'hd-2026-a1') || (e.src === 'hd-2026-a1' && e.dst === 'minh'));
  assert.ok(minhToHd, 'entity-to-code reference edge emitted');
  assert.equal(minhToHd.relationType, 'references');
  assert.equal(minhToHd.weight, RELATION_WEIGHTS.references);

  const minhToWiki = r1.edges.find((e) =>
    (e.src === 'minh' && e.dst === 'du an bach dang') || (e.src === 'du an bach dang' && e.dst === 'minh'));
  assert.ok(minhToWiki, 'entity-to-wikilink reference edge emitted');
  assert.equal(minhToWiki.relationType, 'references');

  // Vietnamese causal connectors
  const viCausalCases = [
    'Hợp đồng HD-2026-A1 dẫn đến Phụ lục điều chỉnh giá 15%.',
    'Công ty Sao Mai trễ hạn vì Đối tác Hoàng Long thiếu nguyên liệu.',
    'Công ty Sao Mai thiếu hàng, do đó Đối tác Hoàng Long hủy đơn.',
    'Công ty Sao Mai thay đổi quy trình gây ra Đối tác Hoàng Long phản hồi chậm.',
    'Công ty Sao Mai cắt giảm nhân sự, kết quả là Dự án Lam Sơn chậm tiến độ.',
    'Công ty Sao Mai tăng giá, cho nên Đối tác Hoàng Long chuyển nhà cung cấp.',
    'Dự án Lam Sơn tạm dừng bởi vì Công ty Sao Mai chưa ký nghiệm thu.',
  ];
  for (const text of viCausalCases) {
    const out = extractGraphRelations(text);
    assert.ok(out.edges.some((e) => e.relationType === 'causal' && e.weight === 1.5), `expected causal edge for: ${text}`);
  }

  // English causal connectors
  const enCausalCases = [
    'Project Orion slipped because Vendor Polaris delayed delivery.',
    'Vendor Polaris missed deadline; therefore Project Orion paused.',
    'Outage Alpha was caused by Service Nebula.',
    'Contract HD-2026-B2 leads to Audit Gamma.',
    'Policy ND-70 results in Compliance Delta.',
  ];
  for (const text of enCausalCases) {
    const out = extractGraphRelations(text);
    assert.ok(out.edges.some((e) => e.relationType === 'causal' && e.weight === 1.5), `expected causal edge for: ${text}`);
  }

  // False-positive guard: "đơn vị" must NOT trigger causal "vì"
  const nonCausal = extractGraphRelations('Đơn vị Hải Phòng gửi báo cáo cho Chi nhánh Đà Nẵng.');
  assert.equal(nonCausal.edges.some((e) => e.relationType === 'causal'), false);
  assert.ok(nonCausal.edges.some((e) => e.relationType === 'co_occurs' && e.weight === 1.0));

  // Dense list capping prevents quadratic explosion
  const manyEntities = Array.from({ length: 40 }, (_, i) => `Công ty Alpha${String(i + 1).padStart(2, '0')}`).join(', ');
  const dense = extractGraphRelations(`Danh sách đối tác gồm ${manyEntities}.`);
  assert.ok(dense.entities.length <= 16, `expected <= 16 entities, got ${dense.entities.length}`);
  assert.ok(dense.edges.length <= (16 * 15) / 2, `expected <= 120 logical edges, got ${dense.edges.length}`);
});

test('1. 2-Hop Multi-Hop Discovery: discovers Doc2 via bridge HD-2026-A1 with zero direct entity overlap', (t) => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock });
  t.after(() => engine.close());

  const doc1 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'doc-minh-hd',
    principalId: 'alice',
    content: 'Khách hàng Minh ký kết Hợp đồng HD-2026-A1 trong quý một.',
  });
  clock.advance(60_000);
  const doc2 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'doc-hd-phuluc',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-A1 dẫn đến Phụ lục điều chỉnh giá 15%.',
  });
  clock.advance(60_000);
  const unrelated = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'doc-unrelated',
    principalId: 'alice',
    content: 'Đối tác Bình Dương bàn giao Hợp đồng HD-2026-Z9 cho Kho Cần Thơ.',
  });

  const doc1Id = doc1.recordIds[0];
  const doc2Id = doc2.recordIds[0];
  const unrelatedId = unrelated.recordIds[0];

  // 1-hop only sees Doc1 (direct entity Minh), NOT Doc2
  const hop1 = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Khách hàng Minh điều chỉnh giá',
    maxHops: 1,
  });
  assert.equal(hop1 instanceof Map, true);
  assert.equal(hop1.has(doc1Id), true);
  assert.equal(hop1.has(doc2Id), false);

  // 2-hop discovers Doc2 via bridge HD-2026-A1!
  const hop2 = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Khách hàng Minh điều chỉnh giá',
    maxHops: 2,
  });
  assert.equal(hop2 instanceof Map, true);
  assert.equal(hop2.has(doc1Id), true);
  assert.equal(hop2.has(doc2Id), true, 'Doc2 must be discovered via 2-hop bridge HD-2026-A1');
  assert.equal(hop2.has(unrelatedId), false, 'Unrelated contract HD-2026-Z9 must not leak via fragment');

  const d2 = hop2.get(doc2Id);
  assert.equal(d2.minHop, 2);
  assert.ok(d2.score > 0 && d2.score <= 1, `expected normalized score in (0, 1], got ${d2.score}`);
  assert.ok(d2.relationTypes.includes('causal'));

  // Helper array is sorted deterministically and matches Map order
  assert.ok(Array.isArray(hop2.items));
  assert.deepEqual(hop2.items.map((x) => x.recordId), [...hop2.keys()]);
  for (let i = 1; i < hop2.items.length; i += 1) {
    assert.ok(hop2.items[i - 1].score >= hop2.items[i].score);
  }

  // seedRecordIds expansion also discovers Doc2 even when query lacks entity name
  const fromSeed = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'điều chỉnh giá bao nhiêu',
    seedRecordIds: [doc1Id],
    maxHops: 2,
  });
  assert.equal(fromSeed.has(doc2Id), true, 'seedRecordIds should bridge to Doc2');
});

test('2. Causal & Temporal Ordering: causal outranks co_occurs, temporal_next links chronological updates, hub damping applies', (t) => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock });
  t.after(() => engine.close());

  const causalDoc = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'src-causal',
    principalId: 'alice',
    content: 'Dự án Hải Đăng dẫn đến Quyết định Bảo Trì khẩn cấp.',
  });
  clock.advance(60_000);
  const cooccurDoc = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'src-cooccur',
    principalId: 'alice',
    content: 'Dự án Hải Đăng họp cùng Phòng Kế Toán chiều nay.',
  });

  // Check raw edge weights
  const edgeRows = engine.db.prepare('SELECT relation_type, weight, record_id FROM entity_edges WHERE scope_id = ?').all('acme');
  const causalEdge = edgeRows.find((r) => r.record_id === causalDoc.recordIds[0] && r.relation_type === 'causal');
  const cooccurEdge = edgeRows.find((r) => r.record_id === cooccurDoc.recordIds[0] && r.relation_type === 'co_occurs');
  assert.ok(causalEdge, 'causal edge exists');
  assert.ok(cooccurEdge, 'co_occurs edge exists');
  assert.ok(causalEdge.weight > cooccurEdge.weight);
  assert.equal(causalEdge.weight, 1.5);
  assert.equal(cooccurEdge.weight, 1.0);

  // Check temporal_next chronological chain for the same entity across 3 dates
  const t1 = Date.parse('2026-01-10T00:00:00Z');
  const t2 = Date.parse('2026-02-10T00:00:00Z');
  const t3 = Date.parse('2026-03-10T00:00:00Z');
  clock.set(t1);
  const u1 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chron-1',
    principalId: 'alice',
    eventDate: t1,
    content: 'Tuyến vận tải Vịnh Hạ Long mở chuyến đầu tiên tại Cảng Hải Phòng.',
  });
  clock.set(t2);
  const u2 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chron-2',
    principalId: 'alice',
    eventDate: t2,
    content: 'Tuyến vận tải Vịnh Hạ Long nâng công suất tàu tại Cảng Đà Nẵng.',
  });
  clock.set(t3);
  const u3 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chron-3',
    principalId: 'alice',
    eventDate: t3,
    content: 'Tuyến vận tải Vịnh Hạ Long hoàn tất kiểm định tại Cảng Quy Nhơn.',
  });

  const keyVhl = engine.ik('n:vinh ha long');
  const tempEdges = engine.db.prepare(
    "SELECT record_id, target_record_id, weight, event_date FROM entity_edges WHERE scope_id = ? AND src_entity_key = ? AND relation_type = 'temporal_next' ORDER BY created_at ASC",
  ).all('acme', keyVhl);

  assert.equal(tempEdges.length, 2, 'u2 -> u1 and u3 -> u2 temporal_next edges');
  assert.equal(tempEdges[0].record_id, u2.recordIds[0]);
  assert.equal(tempEdges[0].target_record_id, u1.recordIds[0]);
  assert.equal(tempEdges[0].weight, 1.25);
  assert.equal(tempEdges[1].record_id, u3.recordIds[0]);
  assert.equal(tempEdges[1].target_record_id, u2.recordIds[0]);
  assert.equal(tempEdges[1].weight, 1.25);

  // Unindexing u1 also removes temporal_next edges referencing u1 via target_record_id
  const removedTarget = engine.unindexRecordGraph('acme', [u1.recordIds[0]]);
  assert.ok(removedTarget > 0);
  const remainingTargetRefs = engine.db.prepare(
    'SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND (record_id = ? OR target_record_id = ?)',
  ).get('acme', u1.recordIds[0], u1.recordIds[0]).n;
  assert.equal(remainingTargetRefs, 0, 'unindexRecordGraph removes target_record_id references too');

  // Separate clean scope to verify causal expansion score > co_occurs expansion score without temporal interference
  engine.grantScope({ scopeId: 'rankscope', target: 'alice', mode: 'rw', system: true });
  const c1 = ingestAndIndex(engine, {
    scopeId: 'rankscope',
    sourceId: 'r-causal',
    principalId: 'alice',
    content: 'Công ty Nhật Minh dẫn đến Dự án Đại Dương mở rộng.',
  });
  // Use a different entity so no temporal_next skews comparison, or compare directly with same degree
  const c2 = ingestAndIndex(engine, {
    scopeId: 'rankscope',
    sourceId: 'r-cooccur',
    principalId: 'alice',
    content: 'Công ty Nhật Quang làm việc cùng Dự án Trường Sơn.',
  });
  const expanded = engine.expandGraphCandidates({
    scopeId: 'rankscope',
    query: 'Công ty Nhật Minh và Công ty Nhật Quang',
    maxHops: 1,
  });
  assert.ok(expanded.get(c1.recordIds[0]).score > expanded.get(c2.recordIds[0]).score,
    'causal candidate must outrank co_occurs candidate of equal degree');

  // Hub damping: high-degree hub entity contributes less than low-degree specific entity
  engine.grantScope({ scopeId: 'hubscope', target: 'alice', mode: 'rw', system: true });
  for (let i = 0; i < 40; i += 1) {
    clock.advance(1000);
    ingestAndIndex(engine, {
      scopeId: 'hubscope',
      sourceId: `hub-${i}`,
      principalId: 'alice',
      content: `Tập đoàn Trung Tâm ký biên bản với Chi nhánh Số${i} tại Khu vực Miền${i}.`,
    });
  }
  clock.advance(1000);
  const rareDoc = ingestAndIndex(engine, {
    scopeId: 'hubscope',
    sourceId: 'rare-doc',
    principalId: 'alice',
    content: 'Tổ chức Viễn Dương hợp tác cùng Viện Hải Dương.',
  });
  const hubExpanded = engine.expandGraphCandidates({
    scopeId: 'hubscope',
    query: 'Tập đoàn Trung Tâm và Tổ chức Viễn Dương',
    maxHops: 1,
    limit: 50,
  });
  assert.equal(hubExpanded.items[0].recordId, rareDoc.recordIds[0], 'low-degree specific entity outranks damped hub entity');
});

test('3. Zero Plaintext: entity_edges contains zero plaintext entity names, codes, wikilinks, or record text', (t) => {
  const engine = makeEngine();
  t.after(() => engine.close());

  const sensitiveTerms = [
    'minh', 'Minh',
    'hai au', 'Hải Âu',
    'hd-2026-a1', 'HD-2026-A1',
    'inv-8842', 'INV-8842',
    'bach dang', 'Bạch Đằng',
    'pr #99', 'PR #99',
    'phu luc', 'Phụ lục',
  ];

  ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'secret-1',
    principalId: 'alice',
    content: 'Khách hàng Minh của Công ty Hải Âu ký Hợp đồng HD-2026-A1, hóa đơn INV-8842, PR #99 và [[Dự án Bạch Đằng]].',
  });
  ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'secret-2',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-A1 dẫn đến Phụ lục Hải Âu điều chỉnh giá.',
  });

  const rows = engine.db.prepare('SELECT * FROM entity_edges').all();
  assert.ok(rows.length > 0, 'edges must have been persisted');

  const serialized = JSON.stringify(rows);
  const lowerSerialized = serialized.toLowerCase();
  for (const term of sensitiveTerms) {
    assert.equal(serialized.includes(term), false, `plaintext leak detected for "${term}"`);
    assert.equal(lowerSerialized.includes(term.toLowerCase()), false, `lowercase plaintext leak detected for "${term}"`);
  }

  // Confirm stored keys are exact HMAC keys via engine.ik('n:...')
  const expectedMinhKey = engine.ik('n:minh');
  const expectedHdKey = engine.ik('n:hd-2026-a1');
  assert.ok(rows.some((r) => r.src_entity_key === expectedMinhKey && r.dst_entity_key === expectedHdKey));
});

test('4. Retract & Private Channel Isolation & Cross-Scope Isolation & ACL', (t) => {
  const clock = fakeClock();
  const engine = makeEngine({
    now: clock,
    grants: {
      scopeA: { alice: 'rw', viewer: 'r' },
      scopeB: { bob: 'rw' },
    },
  });
  t.after(() => engine.close());

  // Ingest public bridge + public target + retracted source + private source in scopeA
  const pub1 = ingestAndIndex(engine, {
    scopeId: 'scopeA',
    sourceId: 'pub-1',
    principalId: 'alice',
    content: 'Khách hàng Tùng ký Hợp đồng HD-2026-P1.',
  });
  clock.advance(10_000);
  const pub2 = ingestAndIndex(engine, {
    scopeId: 'scopeA',
    sourceId: 'pub-2',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-P1 dẫn đến Báo giá Sài Gòn.',
  });
  clock.advance(10_000);
  const toUnindex = ingestAndIndex(engine, {
    scopeId: 'scopeA',
    sourceId: 'pub-unindex',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-P1 dẫn đến Kho Bình Thạnh.',
  });
  clock.advance(10_000);
  const privBridge = ingestAndIndex(engine, {
    scopeId: 'scopeA',
    sourceId: 'priv-bridge',
    principalId: 'alice',
    channelType: 'private',
    content: 'Khách hàng Tùng liên kết Dự án Mật Khẩu HD-2026-PRIV.',
  });
  clock.advance(10_000);
  const behindPriv = ingestAndIndex(engine, {
    scopeId: 'scopeA',
    sourceId: 'behind-priv',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-PRIV dẫn đến Danh mục Chiến Lược.',
  });

  // Foreign scopeB with exact same entities
  const foreign = ingestAndIndex(engine, {
    scopeId: 'scopeB',
    sourceId: 'foreign-1',
    principalId: 'bob',
    content: 'Khách hàng Tùng ký Hợp đồng HD-2026-P1 tại Kho Ngoại Biên.',
  });

  // 4a. unindexRecordGraph completely removes edges (record_id OR target_record_id)
  const unindexId = toUnindex.recordIds[0];
  const deleted = engine.unindexRecordGraph('scopeA', [unindexId]);
  assert.ok(deleted > 0);
  const ghosts = engine.db.prepare(
    'SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND (record_id = ? OR target_record_id = ?)',
  ).get('scopeA', unindexId, unindexId).n;
  assert.equal(ghosts, 0, 'unindexRecordGraph must leave zero graph ghosts');

  // 4b. retractSource immediately hides pub2 from expansion even without manual unindexRecordGraph
  engine.retractSource({ scopeId: 'scopeA', sourceId: 'pub-2', principalId: 'alice' });
  const pub2Id = pub2.recordIds[0];

  // 4c. Remote expansion (deviceLocal: false): hides retracted, unindexed, private, covert bridge through private, and foreign scopeB!
  const remoteExpanded = engine.expandGraphCandidates({
    scopeId: 'scopeA',
    principalId: 'viewer',
    query: 'Khách hàng Tùng',
    seedRecordIds: [foreign.recordIds[0], privBridge.recordIds[0]],
    maxHops: 2,
    deviceLocal: false,
  });
  assert.equal(remoteExpanded.has(pub1.recordIds[0]), true);
  assert.equal(remoteExpanded.has(pub2Id), false, 'retracted record must never appear');
  assert.equal(remoteExpanded.has(unindexId), false, 'unindexed record must never appear');
  assert.equal(remoteExpanded.has(privBridge.recordIds[0]), false, 'private record must never appear when deviceLocal=false');
  assert.equal(remoteExpanded.has(behindPriv.recordIds[0]), false, 'private record must not act as covert bridge when deviceLocal=false');
  assert.equal(remoteExpanded.has(foreign.recordIds[0]), false, 'zero cross-scope leakage from scopeB');

  // 4d. Local expansion (deviceLocal: true): private record DOES appear
  const localExpanded = engine.expandGraphCandidates({
    scopeId: 'scopeA',
    principalId: 'viewer',
    query: 'Khách hàng Tùng',
    maxHops: 2,
    deviceLocal: true,
  });
  assert.equal(localExpanded.has(privBridge.recordIds[0]), true, 'private record appears when deviceLocal=true');
  assert.equal(localExpanded.has(behindPriv.recordIds[0]), true, '2-hop through private works when deviceLocal=true');
  assert.equal(localExpanded.has(pub2Id), false, 'retracted record stays hidden even when deviceLocal=true');
  assert.equal(localExpanded.has(foreign.recordIds[0]), false, 'zero cross-scope leakage even when deviceLocal=true');

  // 4e. Fail-closed ACL checks & bounded session write protection
  const deniedExpand = caught(() => engine.expandGraphCandidates({ scopeId: 'scopeA', principalId: 'bob', query: 'Tùng' }));
  return deniedExpand.then(async (err) => {
    assert.equal(err.code, code(4));
    const deniedStats = await caught(() => engine.graphStats({ scopeId: 'scopeA', principalId: 'bob' }));
    assert.equal(deniedStats.code, code(4));
    const deniedBackfillRO = await caught(() => engine.backfillScopeGraph({ scopeId: 'scopeA', principalId: 'viewer' }));
    assert.equal(deniedBackfillRO.code, code(4));
    const deniedBounded = await caught(() => engine.backfillScopeGraph({
      scopeId: 'scopeA',
      principalId: 'alice',
      session: { bounded: true },
    }));
    assert.equal(deniedBounded.code, code(11));
  });
});

test('5. Backfill & GraphStats: backfillScopeGraph populates existing sources chronologically and graphStats matches SQLite', (t) => {
  const clock = fakeClock();
  const engine = makeEngine({
    now: clock,
    grants: { acme: { alice: 'rw', reader: 'r' } },
  });
  t.after(() => engine.close());

  // Ingest 4 sources WITHOUT calling indexRecordGraph (simulating existing pre-upgrade DB)
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'bf-1',
    principalId: 'alice',
    content: 'Khách hàng Lan ký Hợp đồng HD-2026-BF1 với Công ty Phú Quốc.',
  });
  clock.advance(86_400_000);
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'bf-2',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-BF1 dẫn đến Phụ lục Giao Hàng nhanh.',
  });
  clock.advance(86_400_000);
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'bf-3',
    principalId: 'alice',
    content: 'Khách hàng Lan xác nhận nghiệm thu với Công ty Phú Quốc.',
  });
  clock.advance(86_400_000);
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'bf-retracted',
    principalId: 'alice',
    content: 'Khách hàng Lan hủy Hợp đồng HD-2026-OLD.',
  });
  engine.retractSource({ scopeId: 'acme', sourceId: 'bf-retracted', principalId: 'alice' });

  // Clear live-indexed edges to simulate a pre-upgrade DB before running backfillScopeGraph
  engine.db.prepare('DELETE FROM entity_edges WHERE scope_id = ?').run('acme');

  // Before backfill: 0 edges
  const statsBefore = engine.graphStats({ scopeId: 'acme', principalId: 'reader' });
  assert.deepEqual(statsBefore, {
    scopeId: 'acme',
    edgesTotal: 0,
    byRelation: { co_occurs: 0, temporal_next: 0, causal: 0, references: 0 },
    indexedRecords: 0,
  });

  // Run backfill
  const bf1 = engine.backfillScopeGraph({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(bf1.indexedRecords, 3, 'should index 3 active records and skip retracted');
  assert.ok(bf1.totalEdges > 0);

  // Verify graphStats matches exact SQLite counts
  const statsAfter = engine.graphStats({ scopeId: 'acme', principalId: 'reader' });
  assert.equal(statsAfter.scopeId, 'acme');
  assert.equal(statsAfter.indexedRecords, 3);
  assert.equal(statsAfter.edgesTotal, bf1.totalEdges);
  assert.ok(statsAfter.byRelation.causal > 0, 'has causal edges');
  assert.ok(statsAfter.byRelation.references > 0, 'has references edges');
  assert.ok(statsAfter.byRelation.co_occurs > 0, 'has co_occurs edges');
  assert.ok(statsAfter.byRelation.temporal_next > 0, 'has temporal_next edges');

  const rawTotal = engine.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ?').get('acme').n;
  assert.equal(statsAfter.edgesTotal, rawTotal);
  assert.equal(
    statsAfter.byRelation.co_occurs + statsAfter.byRelation.temporal_next + statsAfter.byRelation.causal + statsAfter.byRelation.references,
    statsAfter.edgesTotal,
  );

  // Verify 2-hop discovery works right after backfill
  const bf2RecId = recordIdsOf(engine, 'acme', 'bf-2')[0].id;
  const expanded = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Khách hàng Lan giao hàng',
    maxHops: 2,
  });
  assert.equal(expanded.has(bf2RecId), true, 'backfilled graph enables 2-hop discovery');

  // Idempotent second backfill call
  const bf2 = engine.backfillScopeGraph({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(bf2.indexedRecords, 0, 'second backfill must be idempotent no-op');
  assert.equal(bf2.totalEdges, bf1.totalEdges);
});

test('bounds & superseded isolation: maxHops clamped to 1..2, limit/edgeCap enforced, superseded revisions hidden', (t) => {
  const clock = fakeClock();
  const engine = makeEngine({ now: clock });
  t.after(() => engine.close());

  // 3-hop chain: NodeA --(r1)--> NodeB --(r2)--> NodeC --(r3)--> NodeD
  const r1 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chain-1',
    principalId: 'alice',
    content: 'Công ty Kestrel ký Hợp đồng HD-2026-C1.',
  });
  clock.advance(10_000);
  const r2 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chain-2',
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-C1 dẫn đến Dự án Falcon.',
  });
  clock.advance(10_000);
  const r3 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chain-3',
    principalId: 'alice',
    content: 'Dự án Falcon tham chiếu Hóa đơn INV-9001.',
  });
  clock.advance(10_000);
  const r4 = ingestAndIndex(engine, {
    scopeId: 'acme',
    sourceId: 'chain-4',
    principalId: 'alice',
    content: 'Hóa đơn INV-9001 dẫn đến Kho Hải Châu.',
  });

  // maxHops=5 must clamp to 2: reaches r1 (hop 1) and r2 (hop 2), NOT r4 (hop 4)
  const clampedHigh = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Công ty Kestrel',
    maxHops: 5,
    limit: 20,
  });
  assert.equal(clampedHigh.has(r1.recordIds[0]), true);
  assert.equal(clampedHigh.has(r2.recordIds[0]), true);
  assert.equal(clampedHigh.has(r4.recordIds[0]), false, 'maxHops must be clamped to 2');

  // maxHops=0 must clamp to 1: only r1
  const clampedLow = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Công ty Kestrel',
    maxHops: 0,
  });
  assert.equal(clampedLow.has(r1.recordIds[0]), true);
  assert.equal(clampedLow.has(r2.recordIds[0]), false, 'maxHops=0 clamps to 1');

  // limit=1 caps output to top 1 entry
  const limited = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Công ty Kestrel',
    maxHops: 2,
    limit: 1,
  });
  assert.equal(limited.size, 1);
  assert.equal(limited.items.length, 1);

  // Superseding chain-2 hides the old revision record immediately
  const oldR2Id = r2.recordIds[0];
  clock.advance(10_000);
  engine.reviseSource({
    scopeId: 'acme',
    sourceId: 'chain-2',
    revision: 1,
    principalId: 'alice',
    content: 'Hợp đồng HD-2026-C1 chuyển sang Dự án Condor.',
  });
  const afterRevise = engine.expandGraphCandidates({
    scopeId: 'acme',
    query: 'Công ty Kestrel',
    maxHops: 2,
  });
  assert.equal(afterRevise.has(oldR2Id), false, 'superseded record must never appear in expansion');
  assert.equal(afterRevise.has(r3.recordIds[0]), false, 'superseded record must not bridge to r3');
});

