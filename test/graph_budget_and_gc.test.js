import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planRecordEdges } from '../src/features/graph.js';
import { caught, fakeClock, KEY, makeEngine, tempDir } from './helpers.js';

const CLI = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));
const recordIdOf = (engine, scopeId, sourceId) =>
  engine.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ? ORDER BY created_at DESC LIMIT 1').get(scopeId, sourceId)?.id;

test('graph budget: 16-entity chunk emits <= 48 directed rows deterministically, preserves causal + all 4 types, and legacy mode emits > 48', (t) => {
  const entities = Array.from({ length: 16 }, (_, i) => `CompanyAlpha${String(i + 1).padStart(2, '0')}`);
  const text = [
    `${entities[0]} delayed delivery because ${entities[1]} missed milestone under Contract HD-2026-01.`,
    `${entities[2]} works with ${entities[3]} and ${entities[4]} and ${entities[5]} on [[Project Delta]].`,
    `${entities.slice(6).join(', ')} joined the review with INV-9001.`,
  ].join(' ');

  const p1 = planRecordEdges(text);
  const p2 = planRecordEdges(text);
  assert.deepEqual(p1, p2, 'planRecordEdges must be deterministic');
  assert.ok(p1.edges.length * 2 + p1.temporalEntities.length <= 48, `bounded total rows ${p1.edges.length * 2 + p1.temporalEntities.length} <= 48`);
  assert.ok(p1.edges.some((e) => e.relationType === 'causal'), 'preserves causal pairs');
  assert.ok(p1.edges.some((e) => e.relationType === 'references'), 'preserves references pairs');
  assert.ok(p1.edges.some((e) => e.relationType === 'co_occurs'), 'preserves co_occurs pairs');

  const leg = planRecordEdges(text, { budget: 'legacy' });
  assert.ok(leg.edges.length * 2 + leg.temporalEntities.length > 48, 'legacy mode exceeds 48 directed rows');

  const now = fakeClock();
  const engine = makeEngine({ now });
  t.after(() => engine.close());
  engine.ingestSource({ scopeId: 'acme', sourceId: 's-cap-1', content: `${entities[0]} works with ${entities[1]} in Hanoi.`, principalId: 'alice' });
  engine.ingestSource({ scopeId: 'acme', sourceId: 's-cap-2', content: text, principalId: 'alice' });
  const recCap2 = recordIdOf(engine, 'acme', 's-cap-2');
  const rowCount = engine.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND record_id = ?').get('acme', recCap2).n;
  assert.ok(rowCount <= 48, `stored directed rows ${rowCount} <= 48`);
});

test('pruneGraphEdges: dry-run makes zero writes, apply preserves causal/reference recall + temporal_next, clears cursor on exhausted, and enforces owner ACL', async (t) => {
  const now = fakeClock();
  const prevBudget = process.env.DEEPSEA_GRAPH_EDGE_BUDGET;
  process.env.DEEPSEA_GRAPH_EDGE_BUDGET = 'legacy';
  t.after(() => {
    if (prevBudget === undefined) delete process.env.DEEPSEA_GRAPH_EDGE_BUDGET;
    else process.env.DEEPSEA_GRAPH_EDGE_BUDGET = prevBudget;
  });

  const engine = makeEngine({ now });
  t.after(() => engine.close());

  const entities = Array.from({ length: 16 }, (_, i) => `PartnerCorp${String(i + 1).padStart(2, '0')}`);
  const textA = `${entities[0]} failed audit because ${entities[1]} omitted INV-101. Also ${entities.slice(2).join(', ')}.`;
  const textB = `${entities[0]} updated Contract HD-2026-99 with ${entities.slice(1).join(', ')}.`;

  engine.ingestSource({ scopeId: 'acme', sourceId: 'leg-1', content: textA, eventDate: '2026-12-01', principalId: 'alice' });
  now.advance(1000);
  engine.ingestSource({ scopeId: 'acme', sourceId: 'leg-2', content: textB, eventDate: '2026-12-02', principalId: 'alice' });
  const rec1 = recordIdOf(engine, 'acme', 'leg-1');
  const rec2 = recordIdOf(engine, 'acme', 'leg-2');

  const before2 = engine.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND record_id = ?').get('acme', rec2).n;
  assert.ok(before2 > 100, `legacy fixture created ${before2} edges`);

  // Capture graph recall & entity neighbor discovery BEFORE prune
  const beforeCausal = engine.expandGraphCandidates({ scopeId: 'acme', principalId: 'alice', query: `${entities[0]} ${entities[1]}` });
  const beforeRef = engine.expandGraphCandidates({ scopeId: 'acme', principalId: 'alice', query: 'INV-101' });
  assert.ok(beforeCausal.has(rec1));
  assert.ok(beforeRef.has(rec1));

  // Switch default back to bounded 48
  delete process.env.DEEPSEA_GRAPH_EDGE_BUDGET;

  // Cross-scope prune without owner principalId MUST fail with UNAUTHORIZED / ADMIN_REQUIRED
  const unauthErr = await caught(() => engine.pruneGraphEdges({ dryRun: true }));
  assert.equal(unauthErr.code, 'UNAUTHORIZED');
  assert.equal(unauthErr.status, 401);
  const aliceCrossErr = await caught(() => engine.pruneGraphEdges({ principalId: 'alice', dryRun: true }));
  assert.equal(aliceCrossErr.code, 'ADMIN_REQUIRED');
  assert.equal(aliceCrossErr.status, 403);

  const dry = await engine.pruneGraphEdges({ scopeId: 'acme', principalId: 'alice', dryRun: true, recordsPerBatch: 1, maxBatches: 10 });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.recordsOverBudget, 2);
  assert.equal(dry.recordsPruned, 0);
  assert.ok(dry.estimatedRemovedEdges > 100);
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND record_id = ?').get('acme', rec2).n, before2);

  // Apply 1 batch of 1 record, check cursor saved, then finish and verify cursor deleted on exhausted
  const step1 = await engine.pruneGraphEdges({ scopeId: 'acme', principalId: 'alice', dryRun: false, recordsPerBatch: 1, maxBatches: 1, pauseMs: 0 });
  assert.equal(step1.recordsPruned, 1);
  assert.equal(step1.exhausted, false);
  assert.ok(Number(step1.cursor) >= 1);
  assert.ok(engine.db.prepare("SELECT value FROM schema_meta WHERE key = 'graph_prune_cursor:acme'").get());

  const step2 = await engine.pruneGraphEdges({ scopeId: 'acme', principalId: 'alice', dryRun: false, recordsPerBatch: 5, maxBatches: 5, pauseMs: 0 });
  assert.equal(step2.recordsPruned, 1);
  assert.equal(step2.exhausted, true);
  assert.equal(step2.cursor, null);
  assert.equal(engine.db.prepare("SELECT value FROM schema_meta WHERE key = 'graph_prune_cursor:acme'").get(), undefined);

  // Second pass is an exact no-op (proves pruned records stay <= budget)
  const noopPass = await engine.pruneGraphEdges({ scopeId: 'acme', principalId: 'alice', dryRun: false, recordsPerBatch: 10, maxBatches: 5, pauseMs: 0 });
  assert.equal(noopPass.recordsOverBudget, 0);
  assert.equal(noopPass.recordsPruned, 0);
  assert.equal(noopPass.edgesDeleted, 0);

  const after2 = engine.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND record_id = ?').get('acme', rec2).n;
  const tn2 = engine.db.prepare("SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ? AND record_id = ? AND relation_type = 'temporal_next'").get('acme', rec2).n;
  assert.ok(after2 <= 48, `pruned record has ${after2} <= 48 rows`);
  assert.ok(tn2 >= 1 && tn2 <= 8, `temporal_next preserved and capped (${tn2})`);

  // Graph recall & causal/reference neighbor discovery AFTER prune MUST remain equivalent
  const afterCausal = engine.expandGraphCandidates({ scopeId: 'acme', principalId: 'alice', query: `${entities[0]} ${entities[1]}` });
  const afterRef = engine.expandGraphCandidates({ scopeId: 'acme', principalId: 'alice', query: 'INV-101' });
  assert.ok(afterCausal.has(rec1), 'causal neighbor preserved after prune');
  assert.ok(afterCausal.get(rec1).relationTypes.includes('causal'));
  assert.ok(afterRef.has(rec1), 'reference neighbor preserved after prune');
  assert.ok(afterRef.get(rec1).relationTypes.includes('references'));

  // Corrupt text_cipher on one over-budget record -> skipped safely without aborting batch
  engine.db.prepare('UPDATE memory_records SET text_cipher = ? WHERE id = ?').run('corrupt-cipher', rec1);
  const corruptDry = await engine.pruneGraphEdges({ scopeId: 'acme', principalId: 'alice', dryRun: true, budget: 8 });
  assert.equal(corruptDry.recordsSkippedDecode, 1, 'corrupt cipher skipped gracefully');
});

test('gcDoneJobs: deletes only old done rows in bounded per-table batches, leaves pending/leased/dead and recent done rows intact', async (t) => {
  const now = fakeClock(Date.parse('2026-12-15T00:00:00Z'));
  const engine = makeEngine({ now });
  t.after(() => engine.close());

  const oldTs = now() - 10 * 86_400_000;
  const recentTs = now() - 2 * 86_400_000;
  const ins = engine.db.prepare(
    `INSERT INTO embedding_retry_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, 'acme', 'embed', 'cipher', ?, 0, 0, ?, ?)`,
  );
  for (let i = 0; i < 5; i += 1) ins.run(`job_old_done_${i}`, 'done', oldTs, oldTs + i);
  ins.run('job_recent_done', 'done', recentTs, recentTs);
  ins.run('job_old_pending', 'pending', oldTs, oldTs);
  ins.run('job_old_leased', 'leased', oldTs, oldTs);
  ins.run('job_old_dead', 'dead', oldTs, oldTs);

  const mqIns = engine.db.prepare(
    `INSERT INTO memory_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, 'acme', 'fact', 'cipher', ?, 0, 0, ?, ?)`,
  );
  mqIns.run('mq_old_done', 'done', oldTs, oldTs);
  mqIns.run('mq_old_pending', 'pending', oldTs, oldTs);

  const dry = await engine.gcDoneJobs({ ttlDays: 7, dryRun: true });
  assert.equal(dry.eligible.embedding_retry_queue, 5);
  assert.equal(dry.eligible.memory_queue, 1);
  assert.equal(dry.deleted.embedding_retry_queue, 0);

  // Batch size 2, maxBatches 2 per table -> deletes 4 of 5 old embedding rows AND clears memory_queue without starvation
  const pass1 = await engine.gcDoneJobs({ ttlDays: 7, batchSize: 2, maxBatches: 2, pauseMs: 0, dryRun: false });
  assert.equal(pass1.deleted.embedding_retry_queue, 4);
  assert.equal(pass1.deleted.memory_queue, 1);

  const pass2 = await engine.gcDoneJobs({ ttlDays: 7, batchSize: 10, maxBatches: 5, pauseMs: 0, dryRun: false });
  assert.equal(pass2.deleted.embedding_retry_queue, 1);
  assert.equal(pass2.deleted.memory_queue, 0);

  const remaining = engine.db.prepare('SELECT id FROM embedding_retry_queue ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(remaining, ['job_old_dead', 'job_old_leased', 'job_old_pending', 'job_recent_done']);
  const mqRemaining = engine.db.prepare('SELECT id FROM memory_queue ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(mqRemaining, ['mq_old_pending']);
});

test('CLI maintenance validates flags, treats --apply=false as dry-run, and does not create new scopes on dry-run', (t) => {
  const dir = tempDir(t, 'ds-maint-cli-');
  const dbPath = join(dir, 'test.sqlite');
  const engine = makeEngine({ dbPath });
  engine.ingestSource({ scopeId: 'acme', sourceId: 'cli-1', content: 'Minh reviewed Contract HD-2026-01.', principalId: 'alice' });
  engine.close();

  const env = { ...process.env, DEEPSEA_ENCRYPTION_KEY: KEY };
  const gcOut = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'maintenance', 'gc', '--db', dbPath, '--apply=false'], { env, encoding: 'utf8' }));
  assert.equal(gcOut.dryRun, true);
  assert.equal(gcOut.ttlDays, 7);

  const gpOut = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'maintenance', 'graph-prune', '--db', dbPath, '--dry-run', '--scope', 'acme'], { env, encoding: 'utf8' }));
  assert.equal(gpOut.dryRun, true);
  assert.equal(gpOut.budget, 48);

  assert.throws(() => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'maintenance', 'gc', '--db', dbPath, '--ttl-days', 'abc'], { env, encoding: 'utf8', stdio: 'pipe' }), /status 1|Command failed/);
  assert.throws(() => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'maintenance', 'graph-prune', '--db', dbPath, '--budget', '999'], { env, encoding: 'utf8', stdio: 'pipe' }), /status 1|Command failed/);
});
