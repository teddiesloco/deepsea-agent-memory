// PostgreSQL DDL compiler derived directly from the single-source-of-truth SQLite schemas in mvp/src/.
// Zero runtime dependencies; preserves every table, unique constraint, index, and append-only trigger.
import { FULL_SCHEMA } from '../db.js';
import { MEDIA_SCHEMA_SQL } from '../features/media.js';
import { PERSON_SCHEMA_SQL } from '../features/persons.js';
import { SETTINGS_SCHEMA_SQL } from '../features/scope_settings.js';

/** Tables that rely on SQLite's implicit integer `rowid` and therefore get an explicit `rid BIGSERIAL` column in PostgreSQL. */
export const ROWID_TABLES = Object.freeze(['memory_records', 'vectors', 'entity_facts', 'entity_edges']);

/** Idempotent additive columns kept in sync with SQLite migrations (including Wave 1/PR #86 lesson detail columns). */
export const PG_ADDITIVE_MIGRATIONS = Object.freeze([
  'ALTER TABLE sources ADD COLUMN IF NOT EXISTS channel_type TEXT;',
  'ALTER TABLE decision_policies ADD COLUMN IF NOT EXISTS authority_rank BIGINT NOT NULL DEFAULT 2;',
  'ALTER TABLE passive_channel_configs ADD COLUMN IF NOT EXISTS channel_type TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS context_cipher TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS mistake_cipher TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS fix_cipher TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS reason_cipher TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS superseded_by TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS text_hash TEXT;',
  'ALTER TABLE deepsea_lessons ADD COLUMN IF NOT EXISTS auto_extracted BIGINT NOT NULL DEFAULT 0;',
]);

const APPEND_ONLY_GUARD_FN_SQL = `
CREATE OR REPLACE FUNCTION deepsea_append_only_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
`.trim();

/**
 * Splits a multi-statement SQL script on top-level semicolons, keeping SQLite
 * `CREATE TRIGGER ... BEGIN ... END;` blocks intact and ignoring semicolons inside quotes/comments.
 */
export function splitSqlStatements(sql) {
  const src = String(sql ?? '');
  const stmts = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let inDollar = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inTriggerBlock = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        buf += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'") {
        if (next === "'") {
          buf += next;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === '"') {
        if (next === '"') {
          buf += next;
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (inDollar) {
      if (ch === '$' && next === '$') {
        buf += '$$';
        i += 1;
        inDollar = false;
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === '$' && next === '$') {
      inDollar = true;
      buf += '$$';
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }

    buf += ch;
    if (!inTriggerBlock && /\bCREATE\s+TRIGGER\b/i.test(buf) && /\bBEGIN\b/i.test(buf)) {
      inTriggerBlock = true;
    }
    if (ch === ';') {
      if (inTriggerBlock) {
        if (/\bEND\s*;\s*$/i.test(buf)) {
          const trimmed = buf.trim();
          if (trimmed) stmts.push(trimmed);
          buf = '';
          inTriggerBlock = false;
        }
      } else {
        const trimmed = buf.trim();
        if (trimmed && trimmed !== ';') stmts.push(trimmed);
        buf = '';
      }
    }
  }
  const tail = buf.trim();
  if (tail && tail !== ';') stmts.push(tail);
  return stmts;
}

function translateCreateTable(stmt) {
  const m = /^CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(\w+)\s*\(/i.exec(stmt);
  if (!m) return stmt;
  const tableName = m[1];
  let out = stmt
    .replace(/\bINTEGER\b/g, 'BIGINT')
    .replace(/\bBLOB\b/g, 'BYTEA')
    .replace(/\bREAL\b/g, 'DOUBLE PRECISION');

  // SQLite dynamic typing stores binary AES-GCM blobs in `media_items.raw_cipher` (copied from `pending_cipher BLOB`);
  // PostgreSQL enforces static column types, so `raw_cipher` must be BYTEA to preserve raw binary envelopes.
  if (tableName === 'media_items') {
    out = out.replace(/\braw_cipher\s+TEXT\b/g, 'raw_cipher BYTEA');
  }

  if (ROWID_TABLES.includes(tableName) && !/\brid\s+BIGSERIAL\b/i.test(out)) {
    out = out.replace(
      /^(CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+\w+\s*\()/i,
      '$1\n  rid BIGSERIAL UNIQUE,',
    );
  }
  return out;
}

function translateTrigger(stmt) {
  if (/\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\b/i.test(stmt)) {
    return [stmt];
  }
  const m = /^CREATE\s+TRIGGER(?:\s+IF\s+NOT\s+EXISTS)?\s+(\w+)\s+BEFORE\s+(UPDATE|DELETE)\s+ON\s+(\w+)\b/i.exec(stmt);
  if (!m) return [];
  const [, name, op, table] = m;
  return [
    `DROP TRIGGER IF EXISTS ${name} ON ${table};`,
    `CREATE TRIGGER ${name} BEFORE ${op.toUpperCase()} ON ${table} FOR EACH ROW EXECUTE FUNCTION deepsea_append_only_guard();`,
  ];
}

/**
 * Compiles one or more SQLite DDL scripts into ordered, idempotent PostgreSQL DDL statements.
 * Preserves all tables, indexes, constraints, `rid BIGSERIAL` columns, and PL/pgSQL append-only triggers.
 */
export function compileSqliteDdlToPostgres(sqliteSql) {
  const stmts = splitSqlStatements(sqliteSql);
  const out = [];
  let hasAppendOnlyTrigger = false;
  const triggerStmts = [];

  for (const stmt of stmts) {
    if (/^CREATE\s+TABLE\b/i.test(stmt)) {
      out.push(translateCreateTable(stmt));
    } else if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(stmt)) {
      out.push(stmt);
    } else if (/^CREATE\s+TRIGGER\b/i.test(stmt)) {
      hasAppendOnlyTrigger = true;
      triggerStmts.push(...translateTrigger(stmt));
    }
  }

  if (hasAppendOnlyTrigger) {
    out.push(APPEND_ONLY_GUARD_FN_SQL, ...triggerStmts);
  }
  return out;
}

/** Combined SQLite DDL covering all 67 active tables (62 core + 5 lazy-initialized tables). */
export const ALL_ACTIVE_SQLITE_SCHEMA = [
  FULL_SCHEMA,
  MEDIA_SCHEMA_SQL,
  PERSON_SCHEMA_SQL,
  SETTINGS_SCHEMA_SQL,
].join('\n');

/** Ordered list of PostgreSQL DDL statements for all 67 active tables + additive migrations. */
export const PG_SCHEMA_STATEMENTS = Object.freeze([
  ...compileSqliteDdlToPostgres(ALL_ACTIVE_SQLITE_SCHEMA),
  ...PG_ADDITIVE_MIGRATIONS,
]);

/** Full PostgreSQL schema script ready for execution inside a migration transaction. */
export const PG_FULL_SCHEMA_SQL = PG_SCHEMA_STATEMENTS.join('\n');

/** Frozen list of all active table names created in PostgreSQL. */
export const PG_TABLES = Object.freeze([
  ...new Set([...ALL_ACTIVE_SQLITE_SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1])),
]);
