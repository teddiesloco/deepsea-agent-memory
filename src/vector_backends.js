// Pluggable zero-plaintext vector store backends: SQLite (default), Qdrant REST, and PostgreSQL pgvector HNSW.
// Zero-Plaintext Guarantee: external vector stores ONLY receive { scopeId, recordId, model, vector }.
import { createHash } from 'node:crypto';
import { BoundedCache, positiveNumber } from './bounded_cache.js';
import { randomId } from './crypto.js';
import { tx } from './db.js';
import { blobToVec, vecToBlob } from './encoder.js';
import { invalid, memoryError } from './errors.js';

export const VECTOR_BACKEND_TYPES = Object.freeze(['sqlite', 'qdrant', 'pgvector']);

const PG_TABLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const QDRANT_COLLECTION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const QDRANT_UPSERT_BATCH_SIZE = 500;
const PG_UPSERT_BATCH_SIZE = 500;

function redactErrorText(message, secrets = []) {
  let out = String(message ?? 'backend error');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
      const enc = encodeURIComponent(s);
      if (enc && enc !== s) out = out.split(enc).join('[REDACTED]');
    }
  }
  out = out.replace(/\b(?:https?|postgres(?:ql)?):\/\/[^\s'"<>]+/gi, '[REDACTED_URL]');
  out = out.replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/((?:api[-_]?key|authorization|password|secret|token)\s*[:=]\s*)[^\s,;'"`]+/gi, '$1[REDACTED]');
  out = out.replace(/([?&][^=\s&]+=)[^&\s'"]+/g, '$1[REDACTED]');
  return out;
}

function checkNonEmptyString(value, field, maxLen = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
    throw invalid(`${field} must be a non-empty string`, { field });
  }
  return value;
}

function isNumericVector(vec) {
  if (Array.isArray(vec)) return true;
  if (!ArrayBuffer.isView(vec)) return false;
  return !(vec instanceof DataView) && !(vec instanceof BigInt64Array) && !(vec instanceof BigUint64Array);
}

function validateVector(vec, field = 'vector') {
  if (!isNumericVector(vec) || vec.length === 0) {
    throw invalid(`${field} must be a non-empty numeric vector`, { field });
  }
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const x = vec[i];
    if (typeof x !== 'number' || !Number.isFinite(x)) {
      throw invalid(`${field} element at index ${i} must be a finite number`, { field, index: i });
    }
    out[i] = Object.is(x, -0) ? 0 : x;
  }
  return out;
}

function sanitizeItems(items) {
  if (!Array.isArray(items)) throw invalid('items must be an array', { field: 'items' });
  return items.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw invalid(`items[${idx}] must be an object`, { field: 'items', index: idx });
    }
    const recordId = checkNonEmptyString(item.recordId, 'recordId');
    const vector = validateVector(item.vector, 'vector');
    return { recordId, vector };
  });
}

function validateRecordIds(recordIds) {
  if (!Array.isArray(recordIds)) throw invalid('recordIds must be an array', { field: 'recordIds' });
  return recordIds.map((id) => checkNonEmptyString(id, 'recordId'));
}

function sortAndSliceHits(pairs, topK) {
  const bestById = new Map();
  for (const [id, score] of pairs) {
    const prev = bestById.get(id);
    if (prev === undefined || score > prev) bestById.set(id, score);
  }
  const sorted = [...bestById.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sorted.slice(0, topK);
}

function normalizeToFloat32(vec) {
  const dim = vec.length;
  const out = new Float32Array(dim);
  let norm = 0;
  for (let i = 0; i < dim; i += 1) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) out[i] = vec[i] / norm;
  }
  return { vec: out, norm };
}

/**
 * Deterministic RFC-4122 v5-shaped UUID derived from sha256(scopeId + ':' + recordId).
 * Guarantees zero collision across scopes for Qdrant 128-bit UUID point IDs.
 */
export function recordIdToUuid(scopeId, recordId) {
  const s = checkNonEmptyString(scopeId, 'scopeId');
  const r = checkNonEmptyString(recordId, 'recordId');
  const digest = createHash('sha256').update(`${s}:${r}`, 'utf8').digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Strictly validates every element is a finite number and formats a pgvector literal '[x,y,...]'.
 * Prevents SQL injection in vector literals.
 */
export function formatPgVectorLiteral(vec) {
  const nums = validateVector(vec, 'vector');
  return `[${nums.map((n) => String(n)).join(',')}]`;
}

// ============================================================================
// 1. SqliteVectorBackend
// ============================================================================

export class SqliteVectorBackend {
  constructor({ db, index = null, now = Date.now, cacheMaxMB, cacheMaxEntries } = {}) {
    if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
      throw invalid('db (DatabaseSync) is required for SqliteVectorBackend', { field: 'db' });
    }
    this.db = db;
    this.index = index;
    this.now = typeof now === 'function' ? now : Date.now;
    this.type = 'sqlite';
    // Float matrices are LRU-bounded; a scope whose matrix alone would exceed the budget is never cached and is searched by streaming rows.
    this._cacheMaxBytes = positiveNumber(cacheMaxMB, 192) * 1024 * 1024;
    this._cache = new BoundedCache({
      maxEntries: positiveNumber(cacheMaxEntries, 16),
      maxBytes: this._cacheMaxBytes,
      sizeOf: (e) => { let n = 0; for (const m of e.matrices.values()) n += m.matrix.byteLength + m.ids.length * 96; return n; },
    });

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        record_id TEXT NOT NULL UNIQUE,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        invalid_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS vectors_scope ON vectors (scope_id, invalid_at);
      CREATE INDEX IF NOT EXISTS vectors_scope_model ON vectors (scope_id, model, invalid_at);
    `);

    const memTable = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_records'").get();
    this._hasMemoryRecords = Boolean(memTable);
  }

  _clearScopeCache(scopeId) {
    const prefix = `${scopeId}\0`;
    for (const key of [...this._cache.keys()]) {
      if (key.startsWith(prefix)) this._cache.delete(key);
    }
  }

  _loadModelMatrix(scopeId, model) {
    const cacheKey = `${scopeId}\0${model}`;
    const statSql = this._hasMemoryRecords
      ? `SELECT COUNT(*) AS n, COALESCE(MAX(v.rowid), 0) AS maxRowId, COALESCE(SUM(v.rowid), 0) AS sumRowId, COALESCE(MAX(v.updated_at), 0) AS maxUpdatedAt, COALESCE(MAX(v.dim), 0) AS maxDim
         FROM vectors v
         LEFT JOIN memory_records m ON m.id = v.record_id AND m.scope_id = v.scope_id
         WHERE v.scope_id = ? AND v.model = ? AND v.invalid_at IS NULL
           AND (m.id IS NULL OR (m.retracted_at IS NULL AND m.superseded_at IS NULL))`
      : `SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS maxRowId, COALESCE(SUM(rowid), 0) AS sumRowId, COALESCE(MAX(updated_at), 0) AS maxUpdatedAt, COALESCE(MAX(dim), 0) AS maxDim
         FROM vectors
         WHERE scope_id = ? AND model = ? AND invalid_at IS NULL`;

    const stats = this.db.prepare(statSql).get(scopeId, model);
    const cached = this._cache.get(cacheKey);
    if (
      cached
      && cached.count === stats.n
      && cached.maxRowId === stats.maxRowId
      && cached.sumRowId === stats.sumRowId
      && cached.maxUpdatedAt === stats.maxUpdatedAt
    ) {
      return cached;
    }

    const rowSql = this._hasMemoryRecords
      ? `SELECT v.record_id, v.dim, v.vec
         FROM vectors v
         LEFT JOIN memory_records m ON m.id = v.record_id AND m.scope_id = v.scope_id
         WHERE v.scope_id = ? AND v.model = ? AND v.invalid_at IS NULL
           AND (m.id IS NULL OR (m.retracted_at IS NULL AND m.superseded_at IS NULL))
         ORDER BY v.rowid ASC`
      : `SELECT record_id, dim, vec
         FROM vectors
         WHERE scope_id = ? AND model = ? AND invalid_at IS NULL
         ORDER BY rowid ASC`;

    if (stats.n * stats.maxDim * 4 > this._cacheMaxBytes) { this._cache.delete(cacheKey); return null; } // too big to hold: caller streams

    // Stream rows straight into one growable float matrix per dimension (no row array, no decoded-vector array).
    const byDim = new Map();
    for (const r of this.db.prepare(rowSql).iterate(scopeId, model)) {
      const vec = blobToVec(r.vec);
      const dim = vec.length;
      if (dim === 0) continue;
      let b = byDim.get(dim);
      if (!b) {
        b = { ids: [], matrix: new Float32Array(Math.max(16, Math.min(stats.n, 1 << 16)) * dim), dim };
        byDim.set(dim, b);
      }
      if ((b.ids.length + 1) * dim > b.matrix.length) {
        const grown = new Float32Array(Math.ceil(b.matrix.length * 1.5 / dim) * dim);
        grown.set(b.matrix);
        b.matrix = grown;
      }
      b.matrix.set(normalizeToFloat32(vec).vec, b.ids.length * dim);
      b.ids.push(r.record_id);
    }
    const matrices = new Map();
    for (const [dim, b] of byDim.entries()) {
      matrices.set(dim, { ids: b.ids, matrix: b.matrix.length === b.ids.length * dim ? b.matrix : b.matrix.slice(0, b.ids.length * dim), dim });
    }

    const entry = {
      count: stats.n,
      maxRowId: stats.maxRowId,
      sumRowId: stats.sumRowId,
      maxUpdatedAt: stats.maxUpdatedAt,
      matrices,
    };
    this._cache.set(cacheKey, entry);
    return entry;
  }

  async upsert(scopeId, model, items) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const clean = sanitizeItems(items);
    if (clean.length === 0) return { upserted: 0 };

    const t = this.now();
    const checkOwner = this.db.prepare('SELECT scope_id FROM vectors WHERE record_id = ?');
    const upsertStmt = this.db.prepare(`
      INSERT INTO vectors (id, scope_id, record_id, model, dim, vec, created_at, updated_at, invalid_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(record_id) DO UPDATE SET
        model = excluded.model,
        dim = excluded.dim,
        vec = excluded.vec,
        invalid_at = NULL,
        updated_at = excluded.updated_at
    `);

    tx(this.db, () => {
      for (const item of clean) {
        const existing = checkOwner.get(item.recordId);
        if (existing && existing.scope_id !== scopeId) {
          throw memoryError(4, 'cannot overwrite vector belonging to another scope', {
            scopeId,
            recordId: item.recordId,
          });
        }
        upsertStmt.run(
          randomId('vec'),
          scopeId,
          item.recordId,
          model,
          item.vector.length,
          vecToBlob(item.vector),
          t,
          t,
        );
      }
    });

    this._clearScopeCache(scopeId);
    if (this.index && typeof this.index.upsert === 'function') {
      await this.index.upsert(scopeId, model, clean);
    }
    return { upserted: clean.length };
  }

  async invalidate(scopeId, recordIds) {
    checkNonEmptyString(scopeId, 'scopeId');
    const ids = validateRecordIds(recordIds);
    if (ids.length === 0) return { invalidated: 0 };

    const t = this.now();
    const stmt = this.db.prepare(
      'UPDATE vectors SET invalid_at = ?, updated_at = ? WHERE scope_id = ? AND record_id = ? AND invalid_at IS NULL',
    );
    let invalidated = 0;
    tx(this.db, () => {
      for (const id of ids) {
        invalidated += stmt.run(t, t, scopeId, id).changes;
      }
    });

    this._clearScopeCache(scopeId);
    if (this.index) {
      if (typeof this.index.invalidate === 'function') await this.index.invalidate(scopeId, ids);
      else if (typeof this.index.remove === 'function') await this.index.remove(scopeId, ids);
    }
    return { invalidated };
  }

  async deleteScope(scopeId) {
    checkNonEmptyString(scopeId, 'scopeId');
    const res = this.db.prepare('DELETE FROM vectors WHERE scope_id = ?').run(scopeId);
    this._clearScopeCache(scopeId);
    if (this.index && typeof this.index.deleteScope === 'function') {
      await this.index.deleteScope(scopeId);
    }
    return { deleted: res.changes };
  }

  async search(scopeId, model, queryVector, { topK = 60, floor = 0.25 } = {}) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const validatedQuery = validateVector(queryVector, 'queryVector');
    const k = Math.trunc(Number(topK ?? 60));
    if (!Number.isFinite(k) || k <= 0) return [];
    const minScore = Number.isFinite(Number(floor)) ? Number(floor) : 0.25;

    const { vec: q, norm: qNorm } = normalizeToFloat32(validatedQuery);

    if (this.index && typeof this.index.search === 'function') {
      const raw = await this.index.search(scopeId, model, q, { topK: k, floor: minScore });
      const filtered = [];
      for (const entry of raw || []) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
        const score = Number(entry[1]);
        if (Number.isFinite(score) && score >= minScore) filtered.push([entry[0], score]);
      }
      return sortAndSliceHits(filtered, k);
    }

    const loaded = this._loadModelMatrix(scopeId, model);
    if (loaded === null) return this._streamSearch(scopeId, model, q, qNorm, k, minScore);
    const bucket = loaded.matrices.get(q.length);
    if (!bucket || bucket.ids.length === 0) return [];

    const { ids, matrix, dim } = bucket;
    const hits = [];
    for (let i = 0, off = 0; i < ids.length; i += 1, off += dim) {
      let dot = 0;
      if (qNorm > 0) {
        for (let j = 0; j < dim; j += 1) dot += q[j] * matrix[off + j];
        if (dot > 1) dot = 1;
        else if (dot < -1) dot = -1;
      }
      if (dot >= minScore) hits.push([ids[i], dot]);
    }
    return sortAndSliceHits(hits, k);
  }

  /** Constant-memory exact search used when the scope's matrix exceeds the cache budget: one row decoded at a time, top-k pruned as we go. */
  _streamSearch(scopeId, model, q, qNorm, k, minScore) {
    const rowSql = this._hasMemoryRecords
      ? `SELECT v.record_id, v.vec FROM vectors v
         LEFT JOIN memory_records m ON m.id = v.record_id AND m.scope_id = v.scope_id
         WHERE v.scope_id = ? AND v.model = ? AND v.invalid_at IS NULL
           AND (m.id IS NULL OR (m.retracted_at IS NULL AND m.superseded_at IS NULL))
         ORDER BY v.rowid ASC`
      : 'SELECT record_id, vec FROM vectors WHERE scope_id = ? AND model = ? AND invalid_at IS NULL ORDER BY rowid ASC';
    let hits = [];
    const prune = Math.max(256, k * 4);
    for (const r of this.db.prepare(rowSql).iterate(scopeId, model)) {
      const raw = blobToVec(r.vec);
      if (raw.length !== q.length) continue;
      const unit = normalizeToFloat32(raw).vec;
      let dot = 0;
      if (qNorm > 0) {
        for (let j = 0; j < unit.length; j += 1) dot += q[j] * unit[j];
        if (dot > 1) dot = 1;
        else if (dot < -1) dot = -1;
      }
      if (dot >= minScore) {
        hits.push([r.record_id, dot]);
        if (hits.length >= prune) hits = sortAndSliceHits(hits, k);
      }
    }
    return sortAndSliceHits(hits, k);
  }

  async health() {
    try {
      const sql = this._hasMemoryRecords
        ? `SELECT COUNT(*) AS n
           FROM vectors v
           LEFT JOIN memory_records m ON m.id = v.record_id AND m.scope_id = v.scope_id
           WHERE v.invalid_at IS NULL
             AND (m.id IS NULL OR (m.retracted_at IS NULL AND m.superseded_at IS NULL))`
        : 'SELECT COUNT(*) AS n FROM vectors WHERE invalid_at IS NULL';
      const row = this.db.prepare(sql).get();
      return { ok: true, backend: 'sqlite', vectorsCount: row?.n ?? 0 };
    } catch (err) {
      return { ok: false, backend: 'sqlite', vectorsCount: 0, error: redactErrorText(err?.message) };
    }
  }
}

// ============================================================================
// 2. QdrantVectorBackend
// ============================================================================

export class QdrantVectorBackend {
  constructor({
    endpoint = 'http://127.0.0.1:6333',
    collection = 'deepsea_vectors',
    apiKey = '',
    dim = 384,
    timeoutMs = 4000,
    allowRemote = false,
    fallbackBackend = null,
    breakerThreshold = 3,
    breakerCooldownMs = 30_000,
    fetchImpl = globalThis.fetch,
    now = Date.now,
  } = {}) {
    let parsedUrl;
    try {
      parsedUrl = new URL(String(endpoint));
    } catch {
      throw invalid('invalid qdrant endpoint URL', { field: 'endpoint' });
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw invalid('qdrant endpoint protocol must be http or https', { field: 'endpoint' });
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw invalid('qdrant endpoint must not contain embedded credentials', { field: 'endpoint' });
    }
    const isLoopback = LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase());
    if (!allowRemote && !isLoopback) {
      throw invalid('qdrant endpoint must be loopback unless allowRemote is true', {
        field: 'endpoint',
        hostname: parsedUrl.hostname,
      });
    }
    if (allowRemote && !isLoopback && parsedUrl.protocol !== 'https:') {
      throw invalid('remote qdrant endpoint must use https protocol', {
        field: 'endpoint',
        protocol: parsedUrl.protocol,
      });
    }
    if (typeof collection !== 'string' || !QDRANT_COLLECTION_RE.test(collection)) {
      throw invalid('invalid qdrant collection name', { field: 'collection' });
    }
    const parsedDim = Math.trunc(Number(dim));
    if (!Number.isInteger(parsedDim) || parsedDim < 1) {
      throw invalid('dim must be a positive integer', { field: 'dim' });
    }
    if (typeof fetchImpl !== 'function') {
      throw invalid('fetchImpl must be a function', { field: 'fetchImpl' });
    }

    this.type = 'qdrant';
    this.endpoint = parsedUrl.toString().replace(/\/+$/, '');
    this.collection = collection;
    this.apiKey = typeof apiKey === 'string' ? apiKey : '';
    this.dim = parsedDim;
    this.timeoutMs = Math.max(100, Math.trunc(Number(timeoutMs) || 4000));
    this.allowRemote = Boolean(allowRemote);
    this.fallbackBackend = fallbackBackend || null;
    this.breakerThreshold = Math.max(1, Math.trunc(Number(breakerThreshold) || 3));
    this.breakerCooldownMs = Math.max(1, Math.trunc(Number(breakerCooldownMs) || 30_000));
    this.fetchImpl = fetchImpl;
    this.now = typeof now === 'function' ? now : Date.now;

    this._breaker = {
      state: 'closed',
      failures: 0,
      openedAt: null,
      lastError: null,
    };
  }

  breakerStatus() {
    const nowTs = this.now();
    let state = this._breaker.state;
    let retryAfterMs = 0;
    if (state === 'open' && this._breaker.openedAt !== null) {
      const elapsed = nowTs - this._breaker.openedAt;
      if (elapsed >= this.breakerCooldownMs) {
        state = 'half-open';
      } else {
        retryAfterMs = Math.max(0, this.breakerCooldownMs - elapsed);
      }
    }
    return {
      state,
      failures: this._breaker.failures,
      threshold: this.breakerThreshold,
      cooldownMs: this.breakerCooldownMs,
      openedAt: this._breaker.openedAt,
      retryAfterMs,
      lastError: this._breaker.lastError,
    };
  }

  _recordSuccess() {
    this._breaker.state = 'closed';
    this._breaker.failures = 0;
    this._breaker.openedAt = null;
    this._breaker.lastError = null;
  }

  _sanitizeErr(err) {
    return redactErrorText(err?.message || 'qdrant request failed', [this.apiKey, this.endpoint]);
  }

  _recordFailure(err) {
    const status = this.breakerStatus();
    this._breaker.failures += 1;
    this._breaker.lastError = this._sanitizeErr(err);
    if (status.state === 'half-open' || this._breaker.failures >= this.breakerThreshold) {
      this._breaker.state = 'open';
      this._breaker.openedAt = this.now();
    }
  }

  _collectionPath(suffix = '') {
    return `${this.endpoint}/collections/${encodeURIComponent(this.collection)}${suffix}`;
  }

  async _request(method, path, body = undefined, { acceptStatuses = [], countFailure = true } = {}) {
    const status = this.breakerStatus();
    if (status.state === 'open') {
      throw memoryError(8, 'qdrant circuit breaker is open', {
        backend: 'qdrant',
        breaker: status,
      });
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);

    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.apiKey) headers['api-key'] = this.apiKey;

    try {
      const res = await this.fetchImpl(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        redirect: 'error',
      });

      const ok = res.ok || acceptStatuses.includes(res.status);
      if (!ok) {
        const err = new Error(`qdrant HTTP ${res.status} on ${method}`);
        err.httpStatus = res.status;
        const transient = res.status >= 500 || res.status === 429 || res.status === 408;
        if (countFailure && transient) this._recordFailure(err);
        throw err;
      }

      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      this._recordSuccess();
      return { status: res.status, data };
    } catch (err) {
      const safeErr = new Error(this._sanitizeErr(err));
      if (err?.httpStatus !== undefined) safeErr.httpStatus = err.httpStatus;
      if (err?.code !== undefined) safeErr.code = err.code;
      if (countFailure && err?.httpStatus === undefined) {
        this._recordFailure(safeErr);
      }
      throw safeErr;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureCollection(dim = this.dim) {
    const size = Math.trunc(Number(dim ?? this.dim));
    if (!Number.isInteger(size) || size < 1) {
      throw invalid('dim must be a positive integer', { field: 'dim' });
    }
    await this._request(
      'PUT',
      this._collectionPath(),
      { vectors: { size, distance: 'Cosine' } },
      { acceptStatuses: [409] },
    );
    await this._request(
      'PUT',
      this._collectionPath('/index?wait=true'),
      { field_name: 'scope_id', field_schema: 'keyword' },
      { acceptStatuses: [409] },
    );
    await this._request(
      'PUT',
      this._collectionPath('/index?wait=true'),
      { field_name: 'model', field_schema: 'keyword' },
      { acceptStatuses: [409] },
    );
    return { ok: true, collection: this.collection, dim: size };
  }

  async upsert(scopeId, model, items) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const clean = sanitizeItems(items);
    if (clean.length === 0) return { upserted: 0, mirrored: false, fallbackUsed: false };

    let mirrored = false;
    if (this.fallbackBackend) {
      await this.fallbackBackend.upsert(scopeId, model, clean);
      mirrored = true;
    }

    const points = clean.map(({ recordId, vector }) => ({
      id: recordIdToUuid(scopeId, recordId),
      vector,
      payload: {
        scope_id: scopeId,
        record_id: recordId,
        model,
      },
    }));

    try {
      for (let start = 0; start < points.length; start += QDRANT_UPSERT_BATCH_SIZE) {
        const batch = points.slice(start, start + QDRANT_UPSERT_BATCH_SIZE);
        await this._request('PUT', this._collectionPath('/points?wait=true'), { points: batch });
      }
      return { upserted: clean.length, mirrored, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = this._sanitizeErr(err);
      if (this.fallbackBackend) {
        return { upserted: clean.length, mirrored, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async invalidate(scopeId, recordIds, opts = {}) {
    checkNonEmptyString(scopeId, 'scopeId');
    const ids = validateRecordIds(recordIds);
    if (ids.length === 0) return { invalidated: 0, fallbackUsed: false };

    if (this.fallbackBackend) {
      await this.fallbackBackend.invalidate(scopeId, ids);
    }

    const uuids = ids.map((id) => recordIdToUuid(scopeId, id));
    const must = [{ key: 'scope_id', match: { value: scopeId } }];
    if (opts.model) {
      must.push({ key: 'model', match: { value: checkNonEmptyString(opts.model, 'model') } });
    }
    must.push({ has_id: uuids });

    try {
      await this._request('POST', this._collectionPath('/points/delete?wait=true'), {
        filter: { must },
      });
      return { invalidated: ids.length, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = this._sanitizeErr(err);
      if (this.fallbackBackend) {
        return { invalidated: ids.length, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async deleteScope(scopeId) {
    checkNonEmptyString(scopeId, 'scopeId');

    if (this.fallbackBackend) {
      await this.fallbackBackend.deleteScope(scopeId);
    }

    try {
      await this._request('POST', this._collectionPath('/points/delete?wait=true'), {
        filter: {
          must: [{ key: 'scope_id', match: { value: scopeId } }],
        },
      });
      return { deleted: true, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = this._sanitizeErr(err);
      if (this.fallbackBackend) {
        return { deleted: true, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async search(scopeId, model, queryVector, { topK = 60, floor = 0.25 } = {}) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const vector = validateVector(queryVector, 'queryVector');
    const limit = Math.trunc(Number(topK ?? 60));
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const minScore = Number.isFinite(Number(floor)) ? Number(floor) : 0.25;

    const breaker = this.breakerStatus();
    if (breaker.state === 'open') {
      if (this.fallbackBackend) {
        return this.fallbackBackend.search(scopeId, model, vector, { topK: limit, floor: minScore });
      }
      throw memoryError(8, 'qdrant circuit breaker is open', { backend: 'qdrant', breaker });
    }

    try {
      const { data } = await this._request('POST', this._collectionPath('/points/search'), {
        vector,
        limit,
        score_threshold: minScore,
        with_payload: true,
        with_vector: false,
        filter: {
          must: [
            { key: 'scope_id', match: { value: scopeId } },
            { key: 'model', match: { value: model } },
          ],
        },
      });

      if (!Array.isArray(data?.result)) {
        const malformedErr = new Error('qdrant search returned malformed result array');
        this._recordFailure(malformedErr);
        throw malformedErr;
      }
      const list = data.result;
      const hits = [];
      for (const pt of list) {
        const payload = pt?.payload;
        if (!payload || typeof payload !== 'object') continue;
        // Defense-in-depth: strictly enforce scope_id and model client-side even if remote server misbehaves.
        if (payload.scope_id !== scopeId || payload.model !== model) continue;
        if (typeof payload.record_id !== 'string' || !payload.record_id) continue;
        const score = Number(pt.score);
        if (!Number.isFinite(score) || score < minScore) continue;
        hits.push([payload.record_id, score]);
      }
      return sortAndSliceHits(hits, limit);
    } catch (err) {
      if (this.fallbackBackend) {
        return this.fallbackBackend.search(scopeId, model, vector, { topK: limit, floor: minScore });
      }
      throw err;
    }
  }

  async health() {
    const breaker = this.breakerStatus();
    const fallbackAvailable = Boolean(this.fallbackBackend);
    if (breaker.state === 'open') {
      return {
        ok: false,
        backend: 'qdrant',
        collection: this.collection,
        breaker,
        fallbackAvailable,
      };
    }

    try {
      const { data } = await this._request('GET', this._collectionPath(), undefined, {
        acceptStatuses: [],
        countFailure: true,
      });
      return {
        ok: true,
        backend: 'qdrant',
        collection: this.collection,
        pointsCount: data?.result?.points_count ?? null,
        breaker: this.breakerStatus(),
        fallbackAvailable,
      };
    } catch (err) {
      return {
        ok: false,
        backend: 'qdrant',
        collection: this.collection,
        status: err?.httpStatus ?? null,
        error: this._sanitizeErr(err),
        breaker: this.breakerStatus(),
        fallbackAvailable,
      };
    }
  }
}

// ============================================================================
// 3. PgVectorBackend
// ============================================================================

export class PgVectorBackend {
  constructor({
    queryFn,
    tableName = 'deepsea_vectors',
    dim = 384,
    fallbackBackend = null,
    now = Date.now,
  } = {}) {
    if (typeof queryFn !== 'function') {
      throw invalid('queryFn must be a function for PgVectorBackend', { field: 'queryFn' });
    }
    if (typeof tableName !== 'string' || !PG_TABLE_RE.test(tableName)) {
      throw invalid('invalid PostgreSQL tableName (must match /^[a-z_][a-z0-9_]{0,62}$/)', {
        field: 'tableName',
      });
    }
    const parsedDim = Math.trunc(Number(dim));
    if (!Number.isInteger(parsedDim) || parsedDim < 1 || parsedDim > 16_000) {
      throw invalid('dim must be an integer between 1 and 16000', { field: 'dim' });
    }

    this.type = 'pgvector';
    this.queryFn = queryFn;
    this.tableName = tableName;
    this.dim = parsedDim;
    this.fallbackBackend = fallbackBackend || null;
    this.now = typeof now === 'function' ? now : Date.now;
  }

  schemaSql() {
    const t = this.tableName;
    const scopeIdx = `${t.slice(0, 47)}_scope_model_idx`;
    const hnswIdx = `${t.slice(0, 44)}_embedding_hnsw_idx`;
    return [
      'CREATE EXTENSION IF NOT EXISTS vector',
      `CREATE TABLE IF NOT EXISTS ${t} (
  scope_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  embedding vector(${this.dim}) NOT NULL,
  invalid_at BIGINT,
  PRIMARY KEY (scope_id, record_id)
)`,
      `CREATE INDEX IF NOT EXISTS ${scopeIdx} ON ${t} (scope_id, model) WHERE invalid_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS ${hnswIdx} ON ${t} USING hnsw (embedding vector_cosine_ops)`,
    ];
  }

  async init() {
    const statements = this.schemaSql();
    for (const sql of statements) {
      await this.queryFn(sql, []);
    }
    return { ok: true, tableName: this.tableName, statements: statements.length };
  }

  async upsert(scopeId, model, items) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const clean = sanitizeItems(items);
    if (clean.length === 0) return { upserted: 0, mirrored: false, fallbackUsed: false };

    let mirrored = false;
    if (this.fallbackBackend) {
      await this.fallbackBackend.upsert(scopeId, model, clean);
      mirrored = true;
    }

    try {
      for (let start = 0; start < clean.length; start += PG_UPSERT_BATCH_SIZE) {
        const batch = clean.slice(start, start + PG_UPSERT_BATCH_SIZE);
        const valueClauses = [];
        const params = [];
        let p = 1;
        for (const item of batch) {
          const literal = formatPgVectorLiteral(item.vector);
          valueClauses.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}::vector, NULL)`);
          params.push(scopeId, item.recordId, model, item.vector.length, literal);
          p += 5;
        }
        const sql = `INSERT INTO ${this.tableName} (scope_id, record_id, model, dim, embedding, invalid_at)
VALUES ${valueClauses.join(', ')}
ON CONFLICT (scope_id, record_id) DO UPDATE SET
  model = EXCLUDED.model,
  dim = EXCLUDED.dim,
  embedding = EXCLUDED.embedding,
  invalid_at = NULL`;
        await this.queryFn(sql, params);
      }
      return { upserted: clean.length, mirrored, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = redactErrorText(err?.message);
      if (this.fallbackBackend) {
        return { upserted: clean.length, mirrored, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async invalidate(scopeId, recordIds) {
    checkNonEmptyString(scopeId, 'scopeId');
    const ids = validateRecordIds(recordIds);
    if (ids.length === 0) return { invalidated: 0, fallbackUsed: false };

    if (this.fallbackBackend) {
      await this.fallbackBackend.invalidate(scopeId, ids);
    }

    const sql = `UPDATE ${this.tableName} SET invalid_at = $1 WHERE scope_id = $2 AND record_id = ANY($3) AND invalid_at IS NULL`;
    const params = [this.now(), scopeId, ids];

    try {
      const res = await this.queryFn(sql, params);
      const invalidated = typeof res?.rowCount === 'number' ? res.rowCount : ids.length;
      return { invalidated, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = redactErrorText(err?.message);
      if (this.fallbackBackend) {
        return { invalidated: ids.length, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async deleteScope(scopeId) {
    checkNonEmptyString(scopeId, 'scopeId');

    if (this.fallbackBackend) {
      await this.fallbackBackend.deleteScope(scopeId);
    }

    const sql = `DELETE FROM ${this.tableName} WHERE scope_id = $1`;
    try {
      const res = await this.queryFn(sql, [scopeId]);
      const deleted = typeof res?.rowCount === 'number' ? res.rowCount : 0;
      return { deleted, fallbackUsed: false, degraded: false };
    } catch (err) {
      const safeMessage = redactErrorText(err?.message);
      if (this.fallbackBackend) {
        return { deleted: 0, fallbackUsed: true, degraded: true, error: safeMessage };
      }
      throw new Error(safeMessage);
    }
  }

  async search(scopeId, model, queryVector, { topK = 60, floor = 0.25 } = {}) {
    checkNonEmptyString(scopeId, 'scopeId');
    checkNonEmptyString(model, 'model');
    const vector = validateVector(queryVector, 'queryVector');
    const limit = Math.trunc(Number(topK ?? 60));
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const minScore = Number.isFinite(Number(floor)) ? Number(floor) : 0.25;
    const vecLiteral = formatPgVectorLiteral(vector);

    const sql = `SELECT scope_id, record_id, model, 1 - (embedding <=> $3::vector) AS score
FROM ${this.tableName}
WHERE scope_id = $1 AND model = $2 AND invalid_at IS NULL
ORDER BY embedding <=> $3::vector ASC, record_id ASC
LIMIT $4`;

    try {
      const res = await this.queryFn(sql, [scopeId, model, vecLiteral, limit]);
      const rows = Array.isArray(res) ? res : (Array.isArray(res?.rows) ? res.rows : []);
      const hits = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        // Defense-in-depth: strictly enforce scope_id and model client-side.
        if (row.scope_id !== scopeId) continue;
        if (row.model !== undefined && row.model !== model) continue;
        if (typeof row.record_id !== 'string' || !row.record_id) continue;
        const score = Number(row.score);
        if (!Number.isFinite(score) || score < minScore) continue;
        hits.push([row.record_id, score]);
      }
      return sortAndSliceHits(hits, limit);
    } catch (err) {
      if (this.fallbackBackend) {
        return this.fallbackBackend.search(scopeId, model, vector, { topK: limit, floor: minScore });
      }
      throw err;
    }
  }

  async health() {
    const fallbackAvailable = Boolean(this.fallbackBackend);
    try {
      const res = await this.queryFn(
        `SELECT COUNT(*)::int AS vectors_count FROM ${this.tableName} WHERE invalid_at IS NULL`,
        [],
      );
      const rows = Array.isArray(res) ? res : (Array.isArray(res?.rows) ? res.rows : []);
      const vectorsCount = Number(rows[0]?.vectors_count ?? rows[0]?.count ?? 0);
      return {
        ok: true,
        backend: 'pgvector',
        tableName: this.tableName,
        vectorsCount: Number.isFinite(vectorsCount) ? vectorsCount : 0,
        fallbackAvailable,
      };
    } catch (err) {
      return {
        ok: false,
        backend: 'pgvector',
        tableName: this.tableName,
        error: redactErrorText(err?.message),
        fallbackAvailable,
      };
    }
  }
}

// ============================================================================
// 4. Factory
// ============================================================================

export function createVectorBackend(config = {}) {
  const env = config.env ?? process.env ?? {};
  const rawType = config.type ?? config.backend ?? env.DEEPSEA_VECTOR_BACKEND ?? 'sqlite';
  const type = String(rawType).trim().toLowerCase();

  if (!VECTOR_BACKEND_TYPES.includes(type)) {
    throw invalid(`unsupported vector backend '${type}'; expected one of ${VECTOR_BACKEND_TYPES.join(', ')}`, {
      field: 'type',
      allowed: VECTOR_BACKEND_TYPES,
    });
  }

  if (type === 'sqlite') {
    return new SqliteVectorBackend({
      db: config.db,
      index: config.index ?? null,
      now: config.now,
      cacheMaxMB: config.cacheMaxMB ?? env.DEEPSEA_VECTOR_CACHE_MAX_MB,
      cacheMaxEntries: config.cacheMaxEntries ?? env.DEEPSEA_VECTOR_CACHE_MAX_ENTRIES,
    });
  }

  const resolveFallback = () => {
    if (config.fallbackBackend !== undefined) return config.fallbackBackend;
    if (config.db) {
      return new SqliteVectorBackend({
        db: config.db,
        index: config.index ?? null,
        now: config.now,
      });
    }
    return null;
  };

  if (type === 'qdrant') {
    const envAllowRemote = env.DEEPSEA_QDRANT_ALLOW_REMOTE === '1' || env.DEEPSEA_QDRANT_ALLOW_REMOTE === 'true';
    return new QdrantVectorBackend({
      endpoint: config.endpoint ?? env.DEEPSEA_QDRANT_URL ?? 'http://127.0.0.1:6333',
      collection: config.collection ?? env.DEEPSEA_QDRANT_COLLECTION ?? 'deepsea_vectors',
      apiKey: config.apiKey ?? env.DEEPSEA_QDRANT_API_KEY ?? '',
      dim: config.dim ?? (env.DEEPSEA_VECTOR_DIM ? Number(env.DEEPSEA_VECTOR_DIM) : 384),
      timeoutMs: config.timeoutMs ?? (env.DEEPSEA_QDRANT_TIMEOUT_MS ? Number(env.DEEPSEA_QDRANT_TIMEOUT_MS) : 4000),
      allowRemote: config.allowRemote ?? envAllowRemote,
      fallbackBackend: resolveFallback(),
      breakerThreshold: config.breakerThreshold ?? 3,
      breakerCooldownMs: config.breakerCooldownMs ?? 30_000,
      fetchImpl: config.fetchImpl ?? globalThis.fetch,
      now: config.now ?? Date.now,
    });
  }

  return new PgVectorBackend({
    queryFn: config.queryFn,
    tableName: config.tableName ?? env.DEEPSEA_PGVECTOR_TABLE ?? 'deepsea_vectors',
    dim: config.dim ?? (env.DEEPSEA_VECTOR_DIM ? Number(env.DEEPSEA_VECTOR_DIM) : 384),
    fallbackBackend: resolveFallback(),
    now: config.now ?? Date.now,
  });
}
