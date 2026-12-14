// Synchronous DatabaseSync-compatible PostgreSQL adapter for DeepSea Memory.
// Supports both injectable sync executors (zero-dep unit testing) and live PostgreSQL via worker_threads + optional `pg`.
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { compileSqliteDdlToPostgres, splitSqlStatements } from './pg_ddl.js';
import { redactPgUrl, translateSqliteToPostgres } from './pg_dialect.js';

const PG_OID_BYTEA = 17;
const PG_OID_INT8 = 20;
const PG_OID_INT2 = 21;
const PG_OID_INT4 = 23;
const PG_OID_FLOAT4 = 700;
const PG_OID_FLOAT8 = 701;
const PG_OID_NUMERIC = 1700;
const NUMERIC_OIDS = new Set([PG_OID_INT8, PG_OID_INT2, PG_OID_INT4, PG_OID_FLOAT4, PG_OID_FLOAT8, PG_OID_NUMERIC]);
const INTEGER_STRING_RE = /^-?\d+$/;

function coercePgRows(rows, fields) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const numericCols = new Set();
  const byteaCols = new Set();
  if (Array.isArray(fields)) {
    for (const f of fields) {
      if (!f) continue;
      if (NUMERIC_OIDS.has(f.dataTypeID)) numericCols.add(f.name);
      else if (f.dataTypeID === PG_OID_BYTEA) byteaCols.add(f.name);
    }
  }
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    let copy = null;
    for (const col of numericCols) {
      const val = row[col];
      if (typeof val === 'string') {
        if (!copy) copy = { ...row };
        if (INTEGER_STRING_RE.test(val)) {
          const n = Number(val);
          if (Number.isSafeInteger(n)) copy[col] = n;
        } else {
          const n = Number(val);
          if (Number.isFinite(n)) copy[col] = n;
        }
      }
    }
    // Worker structuredClone turns Node Buffer into plain Uint8Array; restore Buffer for BYTEA / Uint8Array fields.
    for (const col of Object.keys(row)) {
      const val = (copy || row)[col];
      if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
        if (!copy) copy = { ...row };
        copy[col] = Buffer.from(val.buffer, val.byteOffset, val.byteLength);
      } else if (byteaCols.has(col) && typeof val === 'string' && val.startsWith('\\x')) {
        if (!copy) copy = { ...row };
        copy[col] = Buffer.from(val.slice(2), 'hex');
      }
    }
    return copy || row;
  });
}

function normalizeParam(p) {
  if (p === undefined) return null;
  if (p instanceof Uint8Array && !Buffer.isBuffer(p)) return Buffer.from(p.buffer, p.byteOffset, p.byteLength);
  return p;
}

class WorkerPgBridge {
  constructor({ pgUrl, timeoutMs = 30_000, pgModule = 'pg' }) {
    if (typeof pgUrl !== 'string' || !pgUrl.trim()) {
      throw new Error('pgUrl is required for PostgreSQL storage');
    }
    this.pgUrl = pgUrl.trim();
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 30_000);
    this.closed = false;
    this.signalBuf = new SharedArrayBuffer(4);
    this.signal = new Int32Array(this.signalBuf);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL('./pg_worker.js', import.meta.url), {
      workerData: {
        signalBuf: this.signalBuf,
        port: port2,
        pgUrl: this.pgUrl,
        pgModule,
      },
      transferList: [port2],
    });
    this.worker.unref?.();
    this._call({ op: 'connect' });
  }

  _call(req) {
    if (this.closed) throw new Error('PostgreSQL database connection is closed');
    Atomics.store(this.signal, 0, 0);
    this.port.postMessage(req);
    const waitRes = Atomics.wait(this.signal, 0, 0, this.timeoutMs);
    if (waitRes === 'timed-out') {
      throw new Error(`PostgreSQL worker timed out after ${this.timeoutMs} ms (${redactPgUrl(this.pgUrl)})`);
    }
    const envelope = receiveMessageOnPort(this.port);
    const msg = envelope?.message;
    if (!msg) throw new Error('PostgreSQL worker exited unexpectedly');
    if (!msg.ok) {
      const err = new Error(msg.error?.message || 'PostgreSQL query failed');
      if (msg.error?.code) err.code = msg.error.code;
      throw err;
    }
    return msg;
  }

  query(sql, params) {
    return this._call({ op: 'query', sql, params });
  }

  close() {
    if (this.closed) return;
    try {
      this._call({ op: 'close' });
    } catch {
      // best-effort shutdown
    }
    this.closed = true;
    this.port.close();
    this.worker.terminate().catch(() => null);
  }
}

/**
 * Synchronous PostgreSQL adapter exposing the `node:sqlite` `DatabaseSync` surface:
 * `prepare(sql).get/all/run/iterate`, `exec(sql)`, and `close()`.
 */
export class PgSyncAdapter {
  constructor({ pgUrl, executor, timeoutMs = 30_000, pgModule = 'pg' } = {}) {
    this.dialect = 'postgres';
    this.closed = false;
    if (typeof executor === 'function') {
      this._bridge = null;
      this._executor = executor;
    } else {
      this._bridge = new WorkerPgBridge({ pgUrl, timeoutMs, pgModule });
      this._executor = (sql, params) => this._bridge.query(sql, params);
    }
  }

  _runTranslated(translated, params = []) {
    if (this.closed) throw new Error('PostgreSQL database connection is closed');
    if (translated.kind === 'pragma_noop' || !translated.sql) {
      return { rows: [], rowCount: 0, fields: [] };
    }
    const bound = params.map(normalizeParam);
    const raw = this._executor(translated.sql, bound) || {};
    const rows = Array.isArray(raw) ? raw : (Array.isArray(raw.rows) ? raw.rows : []);
    const rowCount = typeof raw.rowCount === 'number' ? raw.rowCount : rows.length;
    const fields = Array.isArray(raw.fields) ? raw.fields : [];
    return { rows: coercePgRows(rows, fields), rowCount, fields };
  }

  exec(sqlScript) {
    if (this.closed) throw new Error('PostgreSQL database connection is closed');
    const stmts = splitSqlStatements(sqlScript);
    for (const stmt of stmts) {
      if (/^CREATE\s+TRIGGER\b/i.test(stmt) && /\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\b/i.test(stmt)) {
        this._runTranslated({ kind: 'query', sql: stmt, paramCount: 0, returnsRid: false }, []);
        continue;
      }
      if (/^CREATE\s+(?:TABLE|UNIQUE\s+INDEX|INDEX|TRIGGER)\b/i.test(stmt)) {
        for (const pgDdl of compileSqliteDdlToPostgres(stmt)) {
          this._runTranslated({ kind: 'query', sql: pgDdl, paramCount: 0, returnsRid: false }, []);
        }
        continue;
      }
      if (/^CREATE\s+OR\s+REPLACE\s+FUNCTION\b/i.test(stmt) || /^DROP\s+TRIGGER\b/i.test(stmt) || /^ALTER\s+TABLE\b/i.test(stmt)) {
        const pgStmt = stmt.replace(/\bINTEGER\b/g, 'BIGINT').replace(/\bBLOB\b/g, 'BYTEA');
        this._runTranslated({ kind: 'query', sql: pgStmt, paramCount: 0, returnsRid: false }, []);
        continue;
      }
      const translated = translateSqliteToPostgres(stmt);
      this._runTranslated(translated, []);
    }
  }

  prepare(sql) {
    if (this.closed) throw new Error('PostgreSQL database connection is closed');
    const translated = translateSqliteToPostgres(sql);
    const self = this;
    return {
      get(...params) {
        const res = self._runTranslated(translated, params);
        return res.rows[0];
      },
      all(...params) {
        const res = self._runTranslated(translated, params);
        return res.rows;
      },
      run(...params) {
        const res = self._runTranslated(translated, params);
        const rid = translated.returnsRid && res.rows[0] && res.rows[0].rid !== undefined
          ? Number(res.rows[0].rid)
          : 0;
        return { changes: res.rowCount, lastInsertRowid: Number.isFinite(rid) ? rid : 0 };
      },
      *iterate(...params) {
        const res = self._runTranslated(translated, params);
        for (const row of res.rows) yield row;
      },
    };
  }

  close() {
    if (this.closed) return;
    if (this._bridge) this._bridge.close();
    this.closed = true;
  }
}

export function openPostgresAdapter(opts = {}) {
  return new PgSyncAdapter(opts);
}
