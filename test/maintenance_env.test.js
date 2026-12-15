// Env-driven feature flags and the scheduled consolidation + dreaming pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { featureConfigFromEnv, gcDoneTtlDaysFromEnv, maintenanceIntervalFromEnv, startMaintenance } from '../src/maintenance.js';
import { makeEngine } from './helpers.js';

test('featureConfigFromEnv leaves engine defaults when unset or empty', () => {
  assert.deepEqual(featureConfigFromEnv({}), {});
  assert.deepEqual(featureConfigFromEnv({ DEEPSEA_ADMISSION_MODE: '', DEEPSEA_ASSOCIATIVE_MODE: '  ' }), {});
});

test('featureConfigFromEnv rejects invalid modes naming the variable and allowed values', () => {
  assert.throws(() => featureConfigFromEnv({ DEEPSEA_ADMISSION_MODE: 'on' }), /DEEPSEA_ADMISSION_MODE.*off\|shadow\|gate/);
  assert.throws(() => featureConfigFromEnv({ DEEPSEA_ASSOCIATIVE_MODE: 'gate' }), /DEEPSEA_ASSOCIATIVE_MODE.*off\|shadow\|active/);
});

test('featureConfigFromEnv maps modes and the engine reports them', () => {
  assert.deepEqual(featureConfigFromEnv({ DEEPSEA_ADMISSION_MODE: 'off', DEEPSEA_ASSOCIATIVE_MODE: 'off' }), {
    admission: { enabled: false, mode: 'off' },
    associativeConfig: { enabled: false, mode: 'off' },
  });
  const cfg = featureConfigFromEnv({ DEEPSEA_ADMISSION_MODE: 'Gate', DEEPSEA_ASSOCIATIVE_MODE: 'shadow' });
  assert.deepEqual(cfg, { admission: { enabled: true, mode: 'gate' }, associativeConfig: { enabled: true, mode: 'shadow' } });
  const engine = makeEngine(cfg);
  try {
    const status = engine.admissionStatus({ principalId: 'owner' });
    assert.equal(status.instance.enabled, true);
    assert.equal(status.instance.mode, 'gate');
    assert.equal(status.effective.mode, 'gate');
    const assoc = engine._getAssociativeConfig();
    assert.equal(assoc.enabled, true);
    assert.equal(assoc.mode, 'shadow');
    assert.equal(assoc.maxProbes, 3);
  } finally {
    engine.close();
  }
});

test('maintenanceIntervalFromEnv: disabled, valid, and invalid values', () => {
  assert.equal(maintenanceIntervalFromEnv({}), 0);
  assert.equal(maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: '' }), 0);
  assert.equal(maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: '0' }), 0);
  assert.equal(maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: '60000' }), 60000);
  assert.equal(maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: '3600000' }), 3_600_000);
  assert.equal(maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: '2147483647' }), 2_147_483_647);
  for (const bad of ['59999', '-1', '1.5', 'abc', '1e6', '60000ms', '2147483648']) {
    assert.throws(() => maintenanceIntervalFromEnv({ DEEPSEA_MAINTENANCE_INTERVAL_MS: bad }), /DEEPSEA_MAINTENANCE_INTERVAL_MS/, bad);
  }
});

const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for maintenance pass');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('startMaintenance runs all three steps per scope, survives a failing step, and stops', async () => {
  const engine = makeEngine({ grants: { s1: {}, s2: {} } });
  const events = [];
  const realDream = engine.dreamScope.bind(engine);
  engine.dreamScope = async (args) => {
    if (args.scopeId === 's1') throw new Error('boom');
    return realDream(args);
  };
  const handle = startMaintenance(engine, { scopes: ['s1', 's2'], principalId: 'owner', intervalMs: 10, log: (e) => events.push(e) });
  try {
    assert.equal(events.length, 0, 'first pass waits one interval');
    await until(() => events.length >= 6);
  } finally {
    await handle.stop();
  }
  const firstPass = events.slice(0, 6).map((e) => [e.scopeId, e.step, e.ok]);
  assert.deepEqual(firstPass, [
    ['s1', 'consolidate', true], ['s1', 'dream', false], ['s1', 'person_profiles', true],
    ['s2', 'consolidate', true], ['s2', 'dream', true], ['s2', 'person_profiles', true],
  ]);
  assert.equal(events[1].error, 'boom');
  assert.equal(events[0].status, 'skipped');
  assert.equal(events[0].reason, 'below_min_records');
  assert.equal(events[4].status, 'skipped');
  assert.equal(events[4].reason, 'below_min_episodes');
  assert.equal(events[5].status, 'skipped');
  assert.equal(events[5].reason, 'no_stale_persons');
  assert.ok(events.every((e) => e.event === 'maintenance'));

  await new Promise((r) => setTimeout(r, 40));
  const settled = events.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(events.length, settled, 'no passes after stop()');
  engine.close();
});

test('startMaintenance does not overlap passes', async () => {
  const engine = makeEngine({ grants: { s1: {} } });
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  engine.consolidateScope = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    calls += 1;
    await new Promise((r) => setTimeout(r, 40));
    active -= 1;
  };
  const handle = startMaintenance(engine, { scopes: ['s1'], principalId: 'owner', intervalMs: 5 });
  try {
    await until(() => calls >= 2);
  } finally {
    handle.stop();
  }
  await until(() => active === 0);
  assert.equal(maxActive, 1);
  engine.close();
});

test('stop() resolves only after the in-flight pass finishes and starts no further steps', async () => {
  const engine = makeEngine({ grants: { s1: {} } });
  let release;
  const gate = new Promise((r) => { release = r; });
  let started = 0;
  let dreamCalls = 0;
  engine.consolidateScope = async () => { started += 1; await gate; return { status: 'skipped' }; };
  engine.dreamScope = async () => { dreamCalls += 1; return { status: 'skipped' }; };
  const handle = startMaintenance(engine, { scopes: ['s1'], principalId: 'owner', intervalMs: 5 });
  await until(() => started === 1);
  let stopped = false;
  const p = handle.stop().then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stopped, false, 'stop() waits for the running pass');
  release();
  await p;
  assert.equal(dreamCalls, 0, 'no step starts after stop()');
  assert.equal(started, 1);
  engine.close();
});

test('gcDoneTtlDaysFromEnv defaults to 7, accepts 0..3650, rejects invalid, and startMaintenance emits maintenance_gc only when rows are deleted', async () => {
  assert.equal(gcDoneTtlDaysFromEnv({}), 7);
  assert.equal(gcDoneTtlDaysFromEnv({ DEEPSEA_GC_DONE_TTL_DAYS: '' }), 7);
  assert.equal(gcDoneTtlDaysFromEnv({ DEEPSEA_GC_DONE_TTL_DAYS: '0' }), 0);
  assert.equal(gcDoneTtlDaysFromEnv({ DEEPSEA_GC_DONE_TTL_DAYS: '30' }), 30);
  for (const bad of ['-1', '1.5', 'abc', '3651']) {
    assert.throws(() => gcDoneTtlDaysFromEnv({ DEEPSEA_GC_DONE_TTL_DAYS: bad }), /DEEPSEA_GC_DONE_TTL_DAYS/);
  }
  const engine = makeEngine({ grants: { s1: {} } });
  const oldTs = Date.now() - 10 * 86_400_000;
  engine.db.prepare(
    `INSERT INTO embedding_retry_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES ('job_maint_gc_1', 's1', 'embed', 'cipher', 'done', 0, 0, ?, ?)`,
  ).run(oldTs, oldTs);
  const events = [];
  const handle = startMaintenance(engine, {
    scopes: ['s1'],
    principalId: 'owner',
    intervalMs: 10,
    gcDoneTtlDays: 7,
    log: (e) => events.push(e),
  });
  try {
    await until(() => events.filter((e) => e.event === 'maintenance').length >= 6 && events.some((e) => e.event === 'maintenance_gc'));
    const gcEvents = events.filter((e) => e.event === 'maintenance_gc');
    assert.equal(gcEvents.length, 1, 'no log spam once done rows are cleared');
    assert.equal(gcEvents[0].ok, true);
    assert.equal(gcEvents[0].deleted.embedding_retry_queue, 1);
  } finally {
    await handle.stop();
    engine.close();
  }
});
