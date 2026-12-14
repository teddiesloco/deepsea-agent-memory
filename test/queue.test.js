import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from '../src/engine.js';
import { KEY, caught, code, fakeClock, makeEngine, tempDir } from './helpers.js';

const CHILD = fileURLToPath(new URL('./fixtures/crash_child.mjs', import.meta.url));

test('two-phase write — commit + enqueue first, vectors after; payloads are encrypted', async () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's', content: 'Kho Hà Nội nhập 40 bao gạo.' });
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 0);
  const job = e.db.prepare('SELECT * FROM embedding_retry_queue').get();
  assert.equal(job.status, 'pending');
  assert.match(job.payload_cipher, /^v1:/);
  assert.deepEqual(e.queueStatus({ scopeId: 'acme', principalId: 'alice' }).pending, 1);
  const out = await e.drainQueue({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(out.processed, 1);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 1);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM sync_receipts').get().n, 1);
});

test('lease + exponential backoff, dead-letter after 5 attempts, manual retry', async () => {
  const clock = fakeClock();
  let calls = 0;
  const flaky = { model: 'flaky', embed: async () => { calls += 1; throw new Error('boom'); } };
  const e = makeEngine({ now: clock, encoder: flaky, baseBackoffMs: 1000 });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's', content: 'Kho Hà Nội nhập 40 bao gạo.' });
  const delays = [];
  for (let i = 0; i < 5; i += 1) {
    await e.drainQueue({});
    const j = e.db.prepare('SELECT * FROM embedding_retry_queue').get();
    delays.push(j.next_attempt_at - clock());
    assert.equal(j.attempts, i + 1);
    await e.drainQueue({});
    assert.equal(calls, i + 1, 'not retried before backoff elapses');
    clock.advance(j.next_attempt_at - clock());
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000]);
  const dead = e.db.prepare('SELECT * FROM embedding_retry_queue').get();
  assert.equal(dead.status, 'dead');
  assert.equal(e.queueStatus({ scopeId: 'acme', principalId: 'alice' }).dead, 1);
  const retried = e.retryJob({ scopeId: 'acme', principalId: 'alice', jobId: dead.id });
  assert.equal(retried.attempts, 0);
  assert.equal(e.db.prepare('SELECT status FROM embedding_retry_queue').get().status, 'pending');
});

test('delivery receipts stop double delivery of the same job', () => {
  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's', content: 'Kho Hà Nội nhập 40 bao gạo.' });
  const [job] = e.leaseJobs('embedding_retry_queue', {});
  let applied = 0;
  assert.equal(e.completeJob('embedding_retry_queue', job, 'vector', () => { applied += 1; }), true);
  assert.equal(e.completeJob('embedding_retry_queue', job, 'vector', () => { applied += 1; }), false);
  assert.equal(applied, 1);
});

test('queue cap gives 429 backpressure instead of growing', async () => {
  const e = makeEngine({ maxPendingJobs: 2 });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'a', content: 'Kho Hà Nội nhập 40 bao gạo.' });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'b', content: 'Kho Đà Nẵng nhập 10 can dầu.' });
  const err = await caught(() => e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'c', content: 'Kho Cần Thơ nhập 5 kiện vải.' }));
  assert.equal(err.code, code(5));
  assert.equal(err.status, 429);
  assert.equal(err.retryable, true);
  await e.drainQueue({});
  assert.equal(e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'c', content: 'Kho Cần Thơ nhập 5 kiện vải.' }).status, 'ingested');
});

test('process killed after commit, before ack — zero acked writes lost', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'crash.db');
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHILD, dbPath, 'ingest', '8'], { env: { ...process.env, TEST_KEY: KEY }, encoding: 'utf8' });
  assert.equal(run.signal, 'SIGKILL');
  const acked = run.stdout.split('\n').filter((l) => l.startsWith('ACK ')).map((l) => l.slice(4));
  assert.equal(acked.length, 7);
  const e = createEngine({ dbPath, encryptionKey: KEY, owners: ['owner'] });
  const stored = new Set(e.listSources({ scopeId: 'acme', principalId: 'owner', limit: 100 }).items.map((s) => s.sourceId));
  for (const id of acked) assert.ok(stored.has(id), `acked ${id} survived`);
  assert.ok(stored.has('crash-7'), 'the committed-but-unacked write is also durable');
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status = 'pending'").get().n, 8);
  e.close();
});

test('leases held by a crashed worker are recovered when the DB is opened', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'lease.db');
  const seed = createEngine({ dbPath, encryptionKey: KEY, owners: ['owner'] });
  seed.ensureScope('acme');
  for (let i = 0; i < 3; i += 1) seed.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: `l-${i}`, content: `Phiếu ${i}: nhập ${i + 2} bao gạo vào kho.` });
  seed.close();
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHILD, dbPath, 'lease'], { env: { ...process.env, TEST_KEY: KEY }, encoding: 'utf8' });
  assert.match(run.stdout, /LEASED 3/);
  const clock = fakeClock(Date.now() + 61_000);
  const e = createEngine({ dbPath, encryptionKey: KEY, owners: ['owner'], now: clock });
  assert.equal(e.recovered, 3);
  const out = await e.drainQueue({});
  assert.equal(out.processed, 3);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 3);
  e.close();
});

test('two worker processes on one database file claim every job exactly once (atomic lease, no double delivery)', async (t) => {
  const dbPath = join(tempDir(t), 'shared.db');
  const total = 60;
  const seed = createEngine({ dbPath, encryptionKey: KEY, owners: ['owner'] });
  seed.ensureScope('acme');
  for (let i = 0; i < total; i += 1) seed.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: `w-${i}`, content: `Phiếu nhập kho số ${i} ghi nhận ${i + 3} bao gạo.` });
  assert.equal(seed.db.prepare("SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status = 'pending'").get().n, total);
  seed.close();
  const DRAIN = fileURLToPath(new URL('./fixtures/drain_child.mjs', import.meta.url));
  const startAt = String(Date.now() + 800);
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DRAIN, dbPath, startAt], { env: { ...process.env, TEST_KEY: KEY }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`drain child exited ${status}: ${err}`))));
  });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.processed + b.processed, total, 'jobs finished by both workers add up to the total: none lost, none run twice');
  const check = createEngine({ dbPath, encryptionKey: KEY, owners: ['owner'] });
  const n = (sql) => check.db.prepare(sql).get().n;
  assert.equal(n("SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status = 'done'"), total);
  assert.equal(n('SELECT COUNT(*) AS n FROM sync_receipts'), total);
  assert.equal(n('SELECT COUNT(DISTINCT job_id) AS n FROM sync_receipts'), total);
  assert.equal(n('SELECT COUNT(*) AS n FROM vectors'), total);
  check.close();
});
