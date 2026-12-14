// Zero-plaintext SQLite-to-PostgreSQL migrator (`deepsea migrate --to postgres`).
// Copies all active tables verbatim without decrypting or requiring DEEPSEA_ENCRYPTION_KEY,
// preserving AES-256-GCM AAD bindings (`scopeId:id`, `${rowId}:field`) and `rowid -> rid` sequences.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PG_SCHEMA_STATEMENTS, PG_TABLES, ROWID_TABLES } from './pg_ddl.js';
import { redactPgUrl } from './pg_dialect.js';

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 5000;

function assertSafeIdent(name, label = 'identifier') {
  if (typeof name !== 'string' || !SAFE_IDENT_RE.test(name)) {
    throw new Error(`unsafe SQL ${label}: ${name}`);
  }
  return name;
}

function hashValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (Buffer.isBuffer(v)) return `B:${v.toString('base64')}`;
  if (v instanceof Uint8Array) return `B:${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')}`;
  return `S:${String(v)}`;
}

/** Deterministic SHA-256 over key + encrypted columns so migration integrity is verifiable with zero decryption. */
export function computeTableDigest(rows, cols) {
  const h = createHash('sha256');
  for (const row of rows) {
    const parts = cols.map((c) => `${c}=${hashValue(row[c])}`);
    h.update(parts.join('\u001f'));
    h.update('\u001e');
  }
  return h.digest('hex');
}

function normalizePgResult(raw) {
  if (Array.isArray(raw)) return { rows: raw, rowCount: raw.length };
  const rows = Array.isArray(raw?.rows) ? raw.rows : [];
  const rowCount = typeof raw?.rowCount === 'number' ? raw.rowCount : rows.length;
  return { rows, rowCount };
}

function selectDigestColumns(columns) {
  const preferred = columns.filter((c) => (
    c === 'id'
    || c === 'rid'
    || c === 'scope_id'
    || c.includes('cipher')
    || c === 'vec'
    || c === 'text_hash'
    || c === 'content_hash'
  ));
  return preferred.length ? preferred : columns.slice(0, 4);
}

function selectOrderColumn(columns) {
  if (columns.includes('rid')) return 'rid';
  if (columns.includes('id')) return 'id';
  return columns[0];
}

async function openPgQueryFn({ pgUrl, queryFn, pgModule = 'pg' }) {
  if (typeof queryFn === 'function') {
    return {
      query: async (sql, params = []) => normalizePgResult(await queryFn(sql, params)),
      close: async () => undefined,
    };
  }
  if (typeof pgUrl !== 'string' || !pgUrl.trim()) {
    throw new Error('pgUrl (or DEEPSEA_PG_URL) is required for PostgreSQL migration');
  }
  let mod;
  try {
    mod = await import(pgModule);
  } catch (err) {
    throw new Error(`PostgreSQL migration requires the optional "pg" driver (install with: npm install pg) [${err?.code || 'MODULE_NOT_FOUND'}]`);
  }
  const ClientCtor = mod?.Client || mod?.default?.Client;
  if (typeof ClientCtor !== 'function') throw new Error('loaded pg module does not export Client');
  const client = new ClientCtor({ connectionString: pgUrl.trim() });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(`failed to connect to PostgreSQL (${redactPgUrl(pgUrl)}): ${err?.message || err}`);
  }
  return {
    query: async (sql, params = []) => normalizePgResult(await client.query(sql, params)),
    close: async () => { await client.end(); },
  };
}

/**
 * Migrates a DeepSea SQLite database into PostgreSQL without decrypting any record.
 * Supports `--dry-run`, `--verify-only`, batched `ON CONFLICT DO NOTHING` (resumable),
 * `rid` sequence alignment, and SHA-256 ciphertext verification.
 */
export async function migrateSqliteToPostgres({
  sqlitePath,
  pgUrl = '',
  queryFn = null,
  pgModule = 'pg',
  batchSize = DEFAULT_BATCH_SIZE,
  dryRun = false,
  verifyOnly = false,
  tables = null,
  log = null,
} = {}) {
  if (typeof sqlitePath !== 'string' || !sqlitePath.trim()) {
    throw new Error('sqlitePath is required');
  }
  if (!existsSync(sqlitePath)) {
    const err = new Error(`SQLite database not found: ${sqlitePath}`);
    err.code = 'ENOENT';
    throw err;
  }
  const chunkSize = Number(batchSize);
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}`);
  }

  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  const pg = dryRun ? null : await openPgQueryFn({ pgUrl, queryFn, pgModule });

  try {
    const sqliteTables = new Set(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
    );
    const requestedTables = Array.isArray(tables) && tables.length
      ? tables.filter((t) => PG_TABLES.includes(t))
      : PG_TABLES;
    const activeTables = requestedTables.filter((t) => sqliteTables.has(t));

    if (!dryRun && !verifyOnly) {
      await pg.query('BEGIN');
      try {
        for (const ddl of PG_SCHEMA_STATEMENTS) await pg.query(ddl);
        await pg.query('COMMIT');
      } catch (err) {
        await pg.query('ROLLBACK').catch(() => null);
        throw err;
      }
    }

    const reportTables = [];
    let totalSourceRows = 0;
    let totalCopied = 0;
    let totalSkipped = 0;
    const mismatches = [];

    for (const rawTable of activeTables) {
      const table = assertSafeIdent(rawTable, 'table');
      const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => assertSafeIdent(c.name, 'column'));
      if (!cols.length) continue;

      const hasRowid = ROWID_TABLES.includes(table);
      const pgCols = hasRowid && !cols.includes('rid') ? ['rid', ...cols] : [...cols];
      const selectExpr = hasRowid && !cols.includes('rid') ? `rowid AS rid, ${cols.join(', ')}` : cols.join(', ');
      const orderCol = selectOrderColumn(pgCols);
      const countRow = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      const sourceCount = Number(countRow?.n || 0);
      totalSourceRows += sourceCount;

      if (dryRun) {
        reportTables.push({ table, sourceCount, copied: 0, skipped: 0, verified: null });
        continue;
      }

      let copied = 0;
      let skipped = 0;
      if (!verifyOnly && sourceCount > 0) {
        const readStmt = sqlite.prepare(`SELECT ${selectExpr} FROM ${table} ORDER BY ${orderCol} LIMIT ? OFFSET ?`);
        for (let offset = 0; offset < sourceCount; offset += chunkSize) {
          const batch = readStmt.all(chunkSize, offset);
          if (!batch.length) break;
          const params = [];
          const valueGroups = [];
          let paramIdx = 1;
          for (const row of batch) {
            const refs = [];
            for (const c of pgCols) {
              const v = row[c];
              params.push(v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : (v ?? null));
              refs.push(`$${paramIdx}`);
              paramIdx += 1;
            }
            valueGroups.push(`(${refs.join(', ')})`);
          }
          const insertSql = `INSERT INTO ${table} (${pgCols.join(', ')}) VALUES ${valueGroups.join(', ')} ON CONFLICT DO NOTHING`;
          await pg.query('BEGIN');
          try {
            const ins = await pg.query(insertSql, params);
            await pg.query('COMMIT');
            copied += ins.rowCount;
            skipped += Math.max(0, batch.length - ins.rowCount);
          } catch (err) {
            await pg.query('ROLLBACK').catch(() => null);
            throw err;
          }
        }
        if (hasRowid) {
          await pg.query(
            `SELECT setval(pg_get_serial_sequence('${table}', 'rid'), COALESCE((SELECT MAX(rid) FROM ${table}), 1), true)`,
          );
        }
      }

      totalCopied += copied;
      totalSkipped += skipped;

      // Verify row count + ciphertext SHA-256 digest between SQLite and PostgreSQL.
      const pgCountRes = await pg.query(`SELECT COUNT(*) AS n FROM ${table}`);
      const targetCount = Number(pgCountRes.rows[0]?.n || 0);
      const digestCols = selectDigestColumns(pgCols);
      const sqliteDigestRows = sourceCount > 0
        ? sqlite.prepare(`SELECT ${digestCols.map((c) => (c === 'rid' && !cols.includes('rid') ? 'rowid AS rid' : c)).join(', ')} FROM ${table} ORDER BY ${orderCol}`).all()
        : [];
      const pgDigestRes = targetCount > 0
        ? await pg.query(`SELECT ${digestCols.join(', ')} FROM ${table} ORDER BY ${orderCol}`)
        : { rows: [] };
      const sourceDigest = computeTableDigest(sqliteDigestRows, digestCols);
      const targetDigest = computeTableDigest(pgDigestRes.rows, digestCols);
      const countOk = targetCount >= sourceCount && (!verifyOnly || targetCount === sourceCount);
      const digestOk = targetCount === sourceCount ? sourceDigest === targetDigest : true;
      const verified = countOk && digestOk;
      if (!verified) {
        mismatches.push({ table, sourceCount, targetCount, sourceDigest, targetDigest });
      }
      reportTables.push({ table, sourceCount, targetCount, copied, skipped, verified, digest: sourceDigest.slice(0, 16) });
      if (typeof log === 'function') log(`migrate: ${table} (${sourceCount} -> ${targetCount}, copied=${copied}, verified=${verified})`);
    }

    return {
      ok: mismatches.length === 0,
      dryRun: Boolean(dryRun),
      verifyOnly: Boolean(verifyOnly),
      sqlitePath,
      target: pgUrl ? redactPgUrl(pgUrl) : 'injected-queryFn',
      totalTables: reportTables.length,
      totalSourceRows,
      totalCopied,
      totalSkipped,
      mismatches,
      tables: reportTables,
    };
  } finally {
    sqlite.close();
    if (pg) await pg.close();
  }
}
