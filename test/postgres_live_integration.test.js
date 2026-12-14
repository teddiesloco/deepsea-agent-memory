// Wave 2b Slice 3: Live PostgreSQL end-to-end integration tests.
// Activated when DEEPSEA_TEST_PG_URL is provided (with optional DEEPSEA_TEST_PG_MODULE);
// offline `npm test` runs cleanly with zero external services or runtime dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createEngine } from '../src/engine.js';
import { PG_TABLES } from '../src/storage/pg_ddl.js';
import { redactPgUrl } from '../src/storage/pg_dialect.js';
import { migrateSqliteToPostgres } from '../src/storage/migrate_postgres.js';
import { KEY, tempDir } from './helpers.js';

const LIVE_PG_URL = (process.env.DEEPSEA_TEST_PG_URL || '').trim();
const LIVE_PG_MODULE = (process.env.DEEPSEA_TEST_PG_MODULE || 'pg').trim();

function withSchemaSearchPath(baseUrl, schemaName) {
  const u = new URL(baseUrl);
  u.searchParams.set('options', `-c search_path=${schemaName}`);
  return u.toString();
}

async function openPgClient(pgUrl) {
  const mod = await import(LIVE_PG_MODULE);
  const Client = mod?.Client || mod?.default?.Client;
  const client = new Client({ connectionString: pgUrl });
  await client.connect();
  return client;
}

if (!LIVE_PG_URL) {
  test('live PostgreSQL integration gate stays cleanly inactive when DEEPSEA_TEST_PG_URL is unset', () => {
    assert.equal(LIVE_PG_URL, '');
    assert.equal(redactPgUrl('postgres://deepsea:pw@127.0.0.1:5432/mem'), 'postgres://deepsea:***@127.0.0.1:5432/mem');
  });
} else {
  test('live PostgreSQL: fresh createEngine initializes all 67 tables, enforces PL/pgSQL append-only triggers, and runs full core E2E', async (t) => {
    const schema = `deepsea_live_${randomBytes(5).toString('hex')}`;
    const admin = await openPgClient(LIVE_PG_URL);
    await admin.query(`CREATE SCHEMA ${schema}`);
    t.after(async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => null);
      await admin.end().catch(() => null);
    });

    const pgUrl = withSchemaSearchPath(LIVE_PG_URL, schema);

    // 1. Fresh initialization creates all 67 tables and reopens idempotently.
    const e1 = createEngine({ storage: 'postgres', pgUrl, pgModule: LIVE_PG_MODULE, encryptionKey: KEY, owners: ['owner'] });
    const createdTables = e1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const tbl of PG_TABLES) {
      assert.ok(createdTables.includes(tbl), `missing table ${tbl} in live PostgreSQL`);
    }
    e1.close();

    const eng = createEngine({ storage: 'postgres', pgUrl, pgModule: LIVE_PG_MODULE, encryptionKey: KEY, owners: ['owner'] });
    t.after(() => eng.close());
    assert.equal(eng.storage, 'postgres');
    assert.equal(eng.status().storage, 'postgres');

    // 2. Append-only PL/pgSQL trigger rejects UPDATE and DELETE on human_interaction_case_events.
    const now = Date.now();
    eng.db.prepare(`INSERT INTO human_interaction_case_events
      (id, scope_id, case_id, seq, event_type, actor_principal_id, note_cipher, prev_event_hash, event_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'evt_live_1', 'acme', 'case_live_1', 1, 'opened', 'owner', 'v1:note', null, 'hash_1', now,
    );
    assert.throws(
      () => eng.db.prepare("UPDATE human_interaction_case_events SET event_type = 'approved' WHERE id = ?").run('evt_live_1'),
      /append-only/i,
    );
    assert.throws(
      () => eng.db.prepare('DELETE FROM human_interaction_case_events WHERE id = ?').run('evt_live_1'),
      /append-only/i,
    );

    // 3. Full core flow: ACL -> ingest -> queue -> recall/ask -> facts -> lessons (json_each + INNER JOIN) -> vault -> studioOverview -> retract.
    eng.grantScope({ scopeId: 'acme', target: 'alice', mode: 'rw', system: true });
    eng.ingestSource({
      scopeId: 'acme',
      principalId: 'alice',
      sourceId: 'src-live-1',
      content: 'Từ nay luôn kiểm tra tồn kho trước khi xuất đơn.\n\nGiá thuê xe Vision là 170.000đ mỗi ngày tại chi nhánh Quận 1.',
    });
    await eng.drainQueue({ scopeId: 'acme', principalId: 'owner' });

    const rec = await eng.recall({ scopeId: 'acme', principalId: 'alice', query: 'Giá thuê xe Vision bao nhiêu?' });
    assert.ok(rec.items.some((it) => it.text.includes('170.000đ')), 'recall must decrypt and return Vision price from PostgreSQL');

    const askRes = await eng.ask({ scopeId: 'acme', principalId: 'alice', query: 'Giá thuê xe Vision là bao nhiêu?' });
    assert.ok(askRes.citations.length >= 1 && askRes.answer.includes('170.000đ'));

    const listedSources = eng.listSources({ scopeId: 'acme', principalId: 'alice' });
    assert.deepEqual(listedSources.items.map((s) => s.sourceId), ['src-live-1']);

    eng.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Xe Vision', predicate: 'giá thuê', value: '170.000đ/ngày' });
    const facts = eng.listFacts({ scopeId: 'acme', principalId: 'alice' });
    assert.ok(facts.items.length >= 1);

    const lesson = eng.recordLesson({
      scopeId: 'acme',
      principalId: 'alice',
      branch: 'directive',
      text: 'Luôn kiểm tra tồn kho trước khi xuất đơn.',
      sourceIds: ['src-live-1'],
    });
    assert.ok(lesson.lessonId);
    const lessons = eng.listLessons({ scopeId: 'acme', principalId: 'alice' });
    assert.ok(lessons.items.some((l) => l.lessonId === lesson.lessonId));

    const ov = eng.studioOverview({ scopeId: 'acme', principalId: 'owner' });
    assert.ok(ov.sources >= 1 && ov.records >= 2 && ov.lessons >= 1 && ov.facts.active >= 1);

    eng.retractSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'src-live-1', reason: 'live-pg-cascade' });
    const afterRetract = await eng.recall({ scopeId: 'acme', principalId: 'alice', query: 'Giá thuê xe Vision' });
    assert.ok(!afterRetract.items.some((it) => it.text.includes('170.000đ')), 'retracted source must disappear immediately on PostgreSQL');
  });

  test('live PostgreSQL: zero-plaintext SQLite->PG migration (no KEY), original-KEY decryption, rid sequence continuity, and tamper detection', async (t) => {
    const dir = tempDir(t);
    const sqlitePath = join(dir, 'live-src.sqlite');

    // Seed an encrypted SQLite database with sources, vectors, facts, lessons, and binary media_items.raw_cipher.
    const src = createEngine({ dbPath: sqlitePath, encryptionKey: KEY, owners: ['owner'] });
    src.grantScope({ scopeId: 'acme', target: 'alice', mode: 'rw', system: true });
    src.ingestSource({
      scopeId: 'acme',
      principalId: 'alice',
      sourceId: 'src-mig-1',
      content: 'Quy trình thanh toán mới: xuất hóa đơn VAT trong 24h.\n\nKhách hàng VIP được chiết khấu 12%.',
    });
    await src.drainQueue({ scopeId: 'acme', principalId: 'owner' });
    src.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Khách VIP', predicate: 'chiết khấu', value: '12%' });
    src.recordLesson({
      scopeId: 'acme',
      principalId: 'alice',
      branch: 'directive',
      text: 'Xuất hóa đơn VAT trong 24 giờ.',
      sourceIds: ['src-mig-1'],
    });
    const srcRecCount = src.db.prepare('SELECT COUNT(*) AS n FROM memory_records').get().n;
    assert.ok(srcRecCount >= 2);
    src.close();

    const schema = `deepsea_mig_${randomBytes(5).toString('hex')}`;
    const admin = await openPgClient(LIVE_PG_URL);
    await admin.query(`CREATE SCHEMA ${schema}`);
    t.after(async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => null);
      await admin.end().catch(() => null);
    });
    const pgUrl = withSchemaSearchPath(LIVE_PG_URL, schema);

    // 1. Migrate without passing any encryptionKey.
    const m1 = await migrateSqliteToPostgres({ sqlitePath, pgUrl, pgModule: LIVE_PG_MODULE, batchSize: 2 });
    assert.equal(m1.ok, true, `mismatches: ${JSON.stringify(m1.mismatches)}`);
    assert.equal(m1.totalCopied, m1.totalSourceRows);
    assert.equal(m1.mismatches.length, 0);

    // 2. Resumable re-run skips existing rows via ON CONFLICT DO NOTHING and verifies 100%.
    const m2 = await migrateSqliteToPostgres({ sqlitePath, pgUrl, pgModule: LIVE_PG_MODULE, batchSize: 2 });
    assert.equal(m2.ok, true);
    assert.equal(m2.totalCopied, 0);
    assert.equal(m2.totalSkipped, m2.totalSourceRows);

    // 3. Verify-only passes cleanly.
    const mv = await migrateSqliteToPostgres({ sqlitePath, pgUrl, pgModule: LIVE_PG_MODULE, verifyOnly: true });
    assert.equal(mv.ok, true);

    // 4. Open migrated PostgreSQL DB with original KEY -> decrypt, recall, and insert new rows (rid sequence aligned by setval).
    const pgEng = createEngine({ storage: 'postgres', pgUrl, pgModule: LIVE_PG_MODULE, encryptionKey: KEY, owners: ['owner'] });
    const beforeRows = pgEng.db.prepare('SELECT rid, id, scope_id, text_cipher FROM memory_records ORDER BY rid').all();
    assert.equal(beforeRows.length, srcRecCount);
    const decrypted = beforeRows.map((r) => pgEng.dec(r.scope_id, r.id, r.text_cipher));
    assert.ok(decrypted.some((txt) => txt.includes('chiết khấu 12%')), 'original KEY must decrypt migrated PG rows');

    const recalled = await pgEng.recall({ scopeId: 'acme', principalId: 'alice', query: 'chiết khấu khách VIP' });
    assert.ok(recalled.items.some((it) => it.text.includes('12%')), 'recall over migrated PostgreSQL vectors must succeed');

    const maxOldRid = beforeRows[beforeRows.length - 1].rid;
    pgEng.ingestSource({
      scopeId: 'acme',
      principalId: 'alice',
      sourceId: 'src-post-mig',
      content: 'Bản ghi mới tạo trực tiếp sau khi migrate lên PostgreSQL.',
    });
    await pgEng.drainQueue({ scopeId: 'acme', principalId: 'owner' });
    const afterRows = pgEng.db.prepare('SELECT rid, id FROM memory_records ORDER BY rid').all();
    assert.ok(afterRows.length > srcRecCount);
    assert.ok(afterRows[afterRows.length - 1].rid > maxOldRid, 'BIGSERIAL rid sequence must continue strictly above migrated max rid');
    pgEng.close();

    // 5. Remove post-mig row and tamper 1 migrated ciphertext directly in PG -> verifyOnly must detect mismatch.
    const checkClient = await openPgClient(pgUrl);
    try {
      await checkClient.query("DELETE FROM vectors WHERE record_id IN (SELECT id FROM memory_records WHERE source_id = 'src-post-mig')");
      await checkClient.query("DELETE FROM memory_records WHERE source_id = 'src-post-mig'");
      await checkClient.query("UPDATE memory_records SET text_cipher = 'v1:tampered' WHERE rid = (SELECT MIN(rid) FROM memory_records)");
    } finally {
      await checkClient.end();
    }
    const mBad = await migrateSqliteToPostgres({ sqlitePath, pgUrl, pgModule: LIVE_PG_MODULE, verifyOnly: true });
    assert.equal(mBad.ok, false);
    assert.ok(mBad.mismatches.some((m) => m.table === 'memory_records'));
  });
}
