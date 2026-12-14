// Unit & integration tests for Wave 2b Slice 2: PgSyncAdapter, worker error handling, zero-plaintext migrateSqliteToPostgres, and CLI `migrate --to postgres`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createEngine } from '../src/engine.js';
import { PgSyncAdapter } from '../src/storage/pg_adapter.js';
import { migrateSqliteToPostgres } from '../src/storage/migrate_postgres.js';
import { KEY, tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));

/**
 * In-memory PostgreSQL query simulator backed by SQLite so tests exercise the exact PG wire SQL
 * (`$1..$N`, `BIGINT` string returns with OID 20, `RETURNING rid`, `setval`, `ON CONFLICT DO NOTHING`)
 * with zero external services or npm dependencies.
 */
function makePgHarness() {
  const backing = new DatabaseSync(':memory:');
  const executed = [];

  function pgToSqlite(sql) {
    let s = sql.trim();
    if (/^CREATE\s+OR\s+REPLACE\s+FUNCTION\b/i.test(s) || /^DROP\s+TRIGGER\b/i.test(s) || /^CREATE\s+TRIGGER\b/i.test(s)) {
      return { noop: true };
    }
    if (/^SELECT\s+setval\(/i.test(s)) {
      return { noop: true, rows: [{ setval: 1 }] };
    }
    if (/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+(.+?);?$/i.test(s)) {
      const m = /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+(.+?);?$/i.exec(s);
      const cols = backing.prepare(`PRAGMA table_info(${m[1]})`).all().map((c) => c.name);
      if (cols.includes(m[2])) return { noop: true };
      s = `ALTER TABLE ${m[1]} ADD COLUMN ${m[2]} ${m[3]}`;
    }
    s = s
      .replace(/\brid\s+BIGSERIAL\s+UNIQUE\b/gi, 'rid INTEGER UNIQUE')
      .replace(/\bBIGINT\b/g, 'INTEGER')
      .replace(/\bBYTEA\b/g, 'BLOB')
      .replace(/\bDOUBLE PRECISION\b/g, 'REAL')
      .replace(/\$(\d+)/g, '?');
    return { noop: false, sql: s };
  }

  function execQuery(sql, params = []) {
    executed.push({ sql, params });
    const conv = pgToSqlite(sql);
    if (conv.noop) return { rows: conv.rows || [], rowCount: 0, fields: [] };
    if (/^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|CREATE\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|ALTER\s+TABLE)\b/i.test(conv.sql)) {
      backing.exec(conv.sql);
      return { rows: [], rowCount: 0, fields: [] };
    }
    const stmt = backing.prepare(conv.sql);
    if (/^\s*SELECT\b/i.test(conv.sql) || /\bRETURNING\b/i.test(conv.sql)) {
      const rows = stmt.all(...params);
      // Simulate pg returning BIGINT values as strings with dataTypeID 20.
      const fields = rows.length
        ? Object.keys(rows[0]).map((name) => ({ name, dataTypeID: typeof rows[0][name] === 'number' ? 20 : 25 }))
        : [];
      const stringified = rows.map((r) => {
        const out = { ...r };
        for (const f of fields) {
          if (f.dataTypeID === 20 && out[f.name] !== null && out[f.name] !== undefined) out[f.name] = String(out[f.name]);
        }
        return out;
      });
      return { rows: stringified, rowCount: rows.length, fields };
    }
    const info = stmt.run(...params);
    return { rows: [], rowCount: Number(info.changes || 0), fields: [] };
  }

  return { backing, executed, execQuery };
}

test('PgSyncAdapter coerces BIGINT (OID 20) to safe JS numbers, preserves TEXT numeric strings, and supports prepare/exec/iterate', () => {
  const { execQuery, backing } = makePgHarness();
  const db = new PgSyncAdapter({ executor: execQuery });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS memory_records (
      id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, text_cipher TEXT NOT NULL, created_at INTEGER NOT NULL
    );
  `);
  const ins = db.prepare('INSERT INTO memory_records (id, scope_id, text_cipher, created_at) VALUES (?, ?, ?, ?)');
  const r = ins.run('mem_1', '00123', 'v1:abc', 1765590000000);
  assert.equal(r.changes, 1);

  const got = db.prepare('SELECT id, scope_id, created_at FROM memory_records WHERE id = ?').get('mem_1');
  assert.equal(got.scope_id, '00123', 'TEXT numeric strings must NOT be coerced into numbers');
  assert.equal(got.created_at, 1765590000000, 'BIGINT epoch ms must be coerced to JS number');

  const iterRows = [...db.prepare('SELECT id FROM memory_records').iterate()];
  assert.deepEqual(iterRows, [{ id: 'mem_1' }]);

  db.close();
  assert.throws(() => db.prepare('SELECT 1'), /closed/);
  backing.close();
});

test('PgSyncAdapter coerces NUMERIC (OID 1700) to JS numbers and restores Uint8Array/hex BYTEA to Buffer', () => {
  const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const db = new PgSyncAdapter({
    executor: () => ({
      rows: [{ total: '42', ratio: '3.5', bin: rawBytes, hexBin: '\\xdeadbeef' }],
      rowCount: 1,
      fields: [
        { name: 'total', dataTypeID: 1700 },
        { name: 'ratio', dataTypeID: 1700 },
        { name: 'bin', dataTypeID: 17 },
        { name: 'hexBin', dataTypeID: 17 },
      ],
    }),
  });
  const row = db.prepare('SELECT 1').get();
  assert.equal(row.total, 42);
  assert.equal(row.ratio, 3.5);
  assert.equal(Buffer.isBuffer(row.bin), true);
  assert.equal(row.bin.equals(Buffer.from(rawBytes)), true);
  assert.equal(Buffer.isBuffer(row.hexBin), true);
  assert.equal(row.hexBin.toString('hex'), 'deadbeef');
  db.close();
});

test('PgSyncAdapter worker reports clear optional-driver error when pg is not installed', () => {
  assert.throws(
    () => new PgSyncAdapter({ pgUrl: 'postgres://user:secretPass@127.0.0.1:5432/db', pgModule: 'nonexistent-pg-driver-xyz' }),
    (err) => /optional "pg" driver/i.test(err.message) && !err.message.includes('secretPass'),
  );
});

test('migrateSqliteToPostgres copies encrypted rows zero-plaintext (no encryption key), preserves rid & AAD, and is resumable/verifiable', async (t) => {
  const dir = tempDir(t);
  const sqlitePath = join(dir, 'source.sqlite');

  // 1. Seed a real encrypted SQLite DeepSea database with sources, vectors, facts, and lessons.
  const srcEngine = createEngine({ dbPath: sqlitePath, encryptionKey: KEY, owners: ['owner'] });
  srcEngine.grantScope({ scopeId: 'acme', target: 'alice', mode: 'rw', system: true });
  srcEngine.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'src-policy',
    content: 'Từ nay luôn kiểm tra tồn kho trước khi xuất đơn.\n\nGiá thuê xe Vision là 170.000đ mỗi ngày.',
  });
  await srcEngine.drainQueue({ scopeId: 'acme', principalId: 'owner' });
  srcEngine.recordFact({
    scopeId: 'acme',
    principalId: 'owner',
    subject: 'Xe Vision',
    predicate: 'giá thuê',
    value: '170.000đ/ngày',
  });
  const srcRecCount = srcEngine.db.prepare('SELECT COUNT(*) AS n FROM memory_records').get().n;
  const srcVecCount = srcEngine.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n;
  assert.ok(srcRecCount >= 2 && srcVecCount >= 2);
  srcEngine.close();

  // 2. Dry-run needs neither pg nor encryption key.
  const dry = await migrateSqliteToPostgres({ sqlitePath, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.ok(dry.totalSourceRows > 0);
  assert.equal(dry.totalCopied, 0);

  // 3. Real migration into simulated PostgreSQL without passing KEY.
  const pg = makePgHarness();
  const res1 = await migrateSqliteToPostgres({
    sqlitePath,
    queryFn: async (sql, params) => pg.execQuery(sql, params),
    batchSize: 1,
  });
  assert.equal(res1.ok, true, `mismatches: ${JSON.stringify(res1.mismatches)}`);
  assert.equal(res1.mismatches.length, 0);
  assert.equal(res1.totalCopied, res1.totalSourceRows);

  // 4. Resumable second run skips existing rows via ON CONFLICT DO NOTHING and still verifies 100%.
  const res2 = await migrateSqliteToPostgres({
    sqlitePath,
    queryFn: async (sql, params) => pg.execQuery(sql, params),
    batchSize: 2,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.totalCopied, 0);
  assert.equal(res2.totalSkipped, res2.totalSourceRows);

  // 5. Verify-only mode passes cleanly and detects tampering if any ciphertext is altered.
  const verOk = await migrateSqliteToPostgres({
    sqlitePath,
    queryFn: async (sql, params) => pg.execQuery(sql, params),
    verifyOnly: true,
  });
  assert.equal(verOk.ok, true);

  // Verify AAD/ciphertext integrity: decrypt migrated memory_records using the original KEY via a Postgres-backed engine!
  const pgEngine = createEngine({
    storage: 'postgres',
    pgExecutor: pg.execQuery,
    encryptionKey: KEY,
    owners: ['owner'],
  });
  assert.equal(pgEngine.storage, 'postgres');
  assert.equal(pgEngine.status().storage, 'postgres');
  const pgRows = pgEngine.db.prepare('SELECT id, scope_id, text_cipher FROM memory_records').all();
  assert.equal(pgRows.length, srcRecCount);
  const decryptedTexts = pgRows.map((r) => pgEngine.dec(r.scope_id, r.id, r.text_cipher));
  assert.ok(decryptedTexts.some((txt) => txt.includes('170.000đ')), 'original encryptionKey must decrypt migrated PG rows cleanly');

  // Tamper check: corrupt 1 migrated ciphertext -> verifyOnly must report mismatch!
  pg.backing.prepare('UPDATE memory_records SET text_cipher = ? WHERE id = ?').run('v1:tampered', pgRows[0].id);
  const verBad = await migrateSqliteToPostgres({
    sqlitePath,
    queryFn: async (sql, params) => pg.execQuery(sql, params),
    verifyOnly: true,
  });
  assert.equal(verBad.ok, false);
  assert.ok(verBad.mismatches.some((m) => m.table === 'memory_records'));

  pgEngine.close();
  pg.backing.close();
});

test('CLI: `deepsea migrate --to postgres --from <db> --dry-run` works with zero DEEPSEA_ENCRYPTION_KEY', (t) => {
  const dir = tempDir(t);
  const sqlitePath = join(dir, 'cli-src.sqlite');
  const eng = createEngine({ dbPath: sqlitePath, encryptionKey: KEY, owners: ['owner'] });
  eng.grantScope({ scopeId: 'acme', target: 'alice', mode: 'rw', system: true });
  eng.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's1', content: 'Biên bản kiểm kê kho tháng 12.' });
  eng.close();

  const env = { ...process.env };
  delete env.DEEPSEA_ENCRYPTION_KEY;
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'migrate', '--to', 'postgres', '--from', sqlitePath, '--dry-run'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.ok(parsed.totalSourceRows >= 1);

  const badTarget = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'migrate', '--to', 'mysql', '--from', sqlitePath], {
    encoding: 'utf8',
    env,
  });
  assert.equal(badTarget.status, 1);
});
