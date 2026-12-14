// Unit tests for Wave 2b Slice 1: PostgreSQL DDL compiler and SQLite-to-PostgreSQL dialect translator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TABLES as SQLITE_CORE_TABLES } from '../src/db.js';
import {
  PG_ADDITIVE_MIGRATIONS,
  PG_FULL_SCHEMA_SQL,
  PG_SCHEMA_STATEMENTS,
  PG_TABLES,
  ROWID_TABLES,
  compileSqliteDdlToPostgres,
  splitSqlStatements,
} from '../src/storage/pg_ddl.js';
import {
  redactPgUrl,
  rewriteBindParams,
  translateSqliteToPostgres,
} from '../src/storage/pg_dialect.js';

test('PG DDL covers all 62 core tables plus all 5 lazy-init tables with PG types, rid BIGSERIAL, and append-only triggers', () => {
  const lazyTables = ['media_items', 'person_consent', 'person_evidence', 'person_profiles', 'scope_settings'];
  assert.equal(PG_TABLES.length, SQLITE_CORE_TABLES.length + lazyTables.length);
  for (const tbl of [...SQLITE_CORE_TABLES, ...lazyTables]) {
    assert.ok(PG_TABLES.includes(tbl), `missing PG table ${tbl}`);
    assert.ok(PG_FULL_SCHEMA_SQL.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `missing CREATE TABLE for ${tbl}`);
  }

  // No SQLite-only types or RAISE(ABORT) remain in compiled PG DDL.
  assert.ok(!/\bINTEGER\b/.test(PG_FULL_SCHEMA_SQL), 'INTEGER must be mapped to BIGINT');
  assert.ok(!/\bBLOB\b/.test(PG_FULL_SCHEMA_SQL), 'BLOB must be mapped to BYTEA');
  assert.ok(!/\bRAISE\s*\(\s*ABORT\b/i.test(PG_FULL_SCHEMA_SQL), 'SQLite RAISE(ABORT) must be converted to PL/pgSQL');

  // Tables using rowid in SQLite receive `rid BIGSERIAL UNIQUE`.
  for (const tbl of ROWID_TABLES) {
    const createStmt = PG_SCHEMA_STATEMENTS.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${tbl}`));
    assert.ok(createStmt, `missing CREATE TABLE for ${tbl}`);
    assert.match(createStmt, /\brid BIGSERIAL UNIQUE,/);
  }

  // Binary columns become BYTEA (including media_items.raw_cipher for raw binary envelopes).
  const mediaStmt = PG_SCHEMA_STATEMENTS.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS media_items'));
  assert.match(mediaStmt, /\bpending_cipher BYTEA\b/);
  assert.match(mediaStmt, /\braw_cipher BYTEA\b/);
  const vecStmt = PG_SCHEMA_STATEMENTS.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS vectors'));
  assert.match(vecStmt, /\bvec BYTEA NOT NULL\b/);

  // Append-only triggers become PL/pgSQL guard function + BEFORE UPDATE/DELETE triggers.
  assert.ok(PG_FULL_SCHEMA_SQL.includes('CREATE OR REPLACE FUNCTION deepsea_append_only_guard()'));
  assert.ok(PG_FULL_SCHEMA_SQL.includes('CREATE TRIGGER human_interaction_case_events_no_update BEFORE UPDATE ON human_interaction_case_events FOR EACH ROW EXECUTE FUNCTION deepsea_append_only_guard();'));
  assert.ok(PG_FULL_SCHEMA_SQL.includes('CREATE TRIGGER human_interaction_case_events_no_delete BEFORE DELETE ON human_interaction_case_events FOR EACH ROW EXECUTE FUNCTION deepsea_append_only_guard();'));

  // Additive migrations include lesson structured columns from PR #86.
  for (const col of ['context_cipher', 'mistake_cipher', 'fix_cipher', 'reason_cipher', 'superseded_by', 'text_hash', 'auto_extracted']) {
    assert.ok(PG_ADDITIVE_MIGRATIONS.some((s) => s.includes(col)), `missing additive PG column ${col}`);
  }
});

test('splitSqlStatements preserves quoted semicolons, comments, and SQLite trigger blocks', () => {
  const sample = `
    -- comment with ; inside
    CREATE TABLE IF NOT EXISTS t1 (id TEXT DEFAULT 'a;b');
    CREATE TRIGGER IF NOT EXISTS tr_no_del BEFORE DELETE ON t1
    BEGIN
      SELECT RAISE(ABORT, 'nope; never');
    END;
    CREATE INDEX IF NOT EXISTS idx_t1 ON t1 (id);
  `;
  const parts = splitSqlStatements(sample);
  assert.equal(parts.length, 3);
  assert.match(parts[1], /^CREATE TRIGGER IF NOT EXISTS tr_no_del/);
  const compiled = compileSqliteDdlToPostgres(sample);
  assert.ok(compiled.some((s) => s.includes('CREATE OR REPLACE FUNCTION deepsea_append_only_guard()')));
  assert.ok(compiled.some((s) => s.includes('CREATE TRIGGER tr_no_del BEFORE DELETE ON t1')));
});

test('rewriteBindParams converts ? to $1..$N while ignoring string literals and SQL comments', () => {
  const sql = `SELECT id, 'why? ''still?''' AS q FROM t -- ignore ?\nWHERE a = ? /* block ? */ AND b = ?`;
  const res = rewriteBindParams(sql);
  assert.equal(res.paramCount, 2);
  assert.equal(res.sql, `SELECT id, 'why? ''still?''' AS q FROM t -- ignore ?\nWHERE a = $1 /* block ? */ AND b = $2`);
});

test('translateSqliteToPostgres handles PRAGMA, transactions, INSERT OR IGNORE, sqlite_master, json_each, json_valid, and rowid', () => {
  assert.equal(translateSqliteToPostgres('PRAGMA journal_mode = WAL;').kind, 'pragma_noop');

  const ti = translateSqliteToPostgres('PRAGMA table_info(deepsea_lessons)');
  assert.equal(ti.kind, 'pragma_table_info');
  assert.equal(ti.table, 'deepsea_lessons');
  assert.match(ti.sql, /information_schema\.columns/);
  assert.match(ti.sql, /table_name = 'deepsea_lessons'/);

  assert.equal(translateSqliteToPostgres('BEGIN IMMEDIATE').sql, 'BEGIN');
  assert.equal(translateSqliteToPostgres('SAVEPOINT sp1').sql, 'SAVEPOINT sp1');

  const insIgnore = translateSqliteToPostgres('INSERT OR IGNORE INTO episodic_edges (id, scope_id) VALUES (?, ?)');
  assert.equal(insIgnore.sql, 'INSERT INTO episodic_edges (id, scope_id) VALUES ($1, $2) ON CONFLICT DO NOTHING');
  assert.equal(insIgnore.paramCount, 2);

  const master = translateSqliteToPostgres("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodic_summaries'");
  assert.match(master.sql, /information_schema\.tables/);
  assert.ok(!/sqlite_master/i.test(master.sql));

  const jsonEach = translateSqliteToPostgres(`SELECT l.* FROM deepsea_lessons l
    WHERE l.scope_id = ? AND EXISTS (
      SELECT 1 FROM json_each(l.source_ids) je
      CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value
    )`);
  assert.match(jsonEach.sql, /jsonb_array_elements_text\(CAST\(CASE WHEN left\(btrim\(COALESCE\(l\.source_ids, ''\)\), 1\) = '\[' THEN l\.source_ids ELSE '\[\]' END AS jsonb\)\) AS je\(value\)/);
  assert.match(jsonEach.sql, /INNER JOIN sources s ON/);
  assert.equal(jsonEach.paramCount, 1);

  const jsonEachNoAlias = translateSqliteToPostgres('SELECT 1 FROM json_each(person_profiles.source_refs_json) WHERE value = ?');
  assert.match(jsonEachNoAlias.sql, /AS _je\(value\) WHERE value = \$1/);

  const commaJsonGroup = translateSqliteToPostgres(`SELECT l.id, je.value AS linked_source
    FROM deepsea_lessons l, json_each(l.source_ids) je
    JOIN sources s ON s.source_id = je.value
    GROUP BY l.id`);
  assert.match(commaJsonGroup.sql, /CROSS JOIN jsonb_array_elements_text\(/);
  assert.match(commaJsonGroup.sql, /MIN\(je\.value\) AS linked_source/);

  const indexedBy = translateSqliteToPostgres('SELECT record_id FROM entity_facts INDEXED BY entity_facts_key_rec WHERE scope_id = ?');
  assert.ok(!/INDEXED BY/i.test(indexedBy.sql));

  const cursorUpsert = translateSqliteToPostgres(`INSERT INTO consolidation_cursor (scope_id, created_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(scope_id) DO UPDATE SET created_at = MAX(created_at, excluded.created_at), updated_at = excluded.updated_at`);
  assert.match(cursorUpsert.sql, /GREATEST\(consolidation_cursor\.created_at, excluded\.created_at\)/);

  const camelAlias = translateSqliteToPostgres('SELECT source_id AS sourceId, MAX(version) AS maxVer FROM sources');
  assert.match(camelAlias.sql, /AS "sourceId"/);
  assert.match(camelAlias.sql, /AS "maxVer"/);

  const masterIdx = translateSqliteToPostgres("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'island_keys' ORDER BY name");
  assert.match(masterIdx.sql, /FROM pg_indexes/);

  const jsonValid = translateSqliteToPostgres('SELECT id FROM consolidation_batches WHERE json_valid(record_ids_json)');
  assert.ok(!/json_valid/i.test(jsonValid.sql));
  assert.match(jsonValid.sql, /left\(btrim\(record_ids_json\), 1\)/);

  const rowidSel = translateSqliteToPostgres('SELECT m.rowid AS rid, m.id FROM memory_records m WHERE m.scope_id = ? AND m.rowid > ? ORDER BY m.rowid');
  assert.equal(rowidSel.sql, 'SELECT m.rid AS rid, m.id FROM memory_records m WHERE m.scope_id = $1 AND m.rid > $2 ORDER BY m.rid');

  const insRec = translateSqliteToPostgres('INSERT INTO memory_records (id, scope_id) VALUES (?, ?)');
  assert.equal(insRec.returnsRid, true);
  assert.equal(insRec.sql, 'INSERT INTO memory_records (id, scope_id) VALUES ($1, $2) RETURNING rid');
});

test('redactPgUrl masks passwords cleanly without exposing credentials', () => {
  assert.equal(redactPgUrl('postgres://deepsea:s3cr3tPass@127.0.0.1:5432/deepsea_db'), 'postgres://deepsea:***@127.0.0.1:5432/deepsea_db');
  assert.equal(redactPgUrl('postgresql://admin@localhost/mem'), 'postgresql://admin@localhost/mem');
  assert.equal(redactPgUrl(''), '');
});
