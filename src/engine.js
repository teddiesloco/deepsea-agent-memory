// DeepSea Memory engine: one process, one DB file. Combines the JS side (purity gate, algorithm ports,
// Inspector) with the Go-side design (time windows, budget matching, two-phase writes, lease recovery).
import { afterCommit, openDatabase, SCHEMA_VERSION, tx } from './db.js';
import { openPostgresAdapter } from './storage/pg_adapter.js';
import { PG_SCHEMA_STATEMENTS } from './storage/pg_ddl.js';
import { aadOf, decrypt, decryptBytes, deriveKey, encrypt, encryptBytes, indexKey, randomId, sha256 } from './crypto.js';
import { invalid, memoryError, plainError } from './errors.js';
import { HashingEncoder } from './encoder.js';
import { DEFAULT_TZ_OFFSET_HOURS } from './time_window.js';
import { sourceMethods } from './features/sources.js';
import { recallMethods } from './features/recall.js';
import { queueMethods } from './features/queue.js';
import { lessonMethods } from './features/lessons.js';
import { groupMethods } from './features/groups.js';
import { vaultMethods } from './features/vault.js';
import { governanceMethods } from './features/governance.js';
import { captureMethods } from './features/capture.js';
import { studioMethods } from './features/studio.js';
import { evidenceMethods } from './features/evidence.js';
import { admissionMethods } from './features/admission.js';
import { consolidationMethods } from './features/consolidation.js';
import { unifiedRecallMethods } from './features/unified_recall.js';
import { rerankerMethods } from './features/reranker.js';
import { graphMethods } from './features/graph.js';
import { hierarchyMethods } from './features/hierarchy.js';
import { reflectMethods } from './features/reflect.js';
import { studioUpgradeMethods } from './features/studio_upgrade.js';
import { distillerMethods } from './features/distiller.js';
import { episodicMethods } from './features/episodic.js';
import { kgVersioningMethods } from './features/kg_versioning.js';
import { decisionPolicyMethods } from './features/decision_policy.js';
import { backupSchedulerMethods } from './features/backup_scheduler.js';
import { PERSON_PROFILE_POLICIES, personMethods } from './features/persons.js';
import { mediaMethods } from './features/media.js';
import { scopeSettingsMethods } from './features/scope_settings.js';
import { handoffMethods } from './features/handoff.js';
import { DEFAULT_ANN_THRESHOLD } from './vector_index.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { BoundedCache, positiveNumber } from './bounded_cache.js';

import { MODE_RANK, clampLimit } from './util.js';

export { MODE_RANK, clampLimit };
export const DEFAULT_VECTOR_CACHE_ENTRIES = 16;
export const DEFAULT_VECTOR_CACHE_MB = 192;
export const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const DEFAULTS = Object.freeze({
  leaseMs: 30_000,
  maxAttempts: 5,
  baseBackoffMs: 1_000,
  maxBackoffMs: 5 * 60_000,
  maxPendingJobs: 10_000,
  groupCap: 20,
  dedupWindow: 50,
});

export class DeepseaMemoryEngine {
  /**
   * @param {object} o
   * @param {string} [o.dbPath=':memory:']
   * @param {string|Buffer} o.encryptionKey AES-256-GCM key (64 hex chars or a secret string)
   * @param {string} [o.scopeKey] HMAC key for the index; defaults to a value derived from encryptionKey
   * @param {string[]} [o.owners] owner principals (wildcard scope:admin)
   * @param {object|null} [o.encoder] encoder; null → degraded mode (008)
   */
  constructor(o = {}) {
    if (!o.encryptionKey) throw invalid('encryptionKey is required');
    const storageKind = String(o.storage || (o.pgUrl || o.pgExecutor ? 'postgres' : 'sqlite')).trim().toLowerCase();
    if (storageKind !== 'sqlite' && storageKind !== 'postgres') {
      throw invalid("storage must be 'sqlite' or 'postgres'", { field: 'storage' });
    }
    this.storage = storageKind;
    this.dbPath = o.dbPath || ':memory:';
    if (storageKind === 'postgres') {
      this.db = openPostgresAdapter({
        pgUrl: o.pgUrl,
        executor: o.pgExecutor,
        timeoutMs: o.pgTimeoutMs,
        pgModule: o.pgModule,
      });
      try {
        tx(this.db, () => {
          for (const stmt of PG_SCHEMA_STATEMENTS) this.db.exec(stmt);
          this.db.prepare("INSERT INTO schema_meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO NOTHING").run(String(SCHEMA_VERSION));
        });
      } catch (err) {
        this.db.close();
        throw err;
      }
    } else {
      this.db = openDatabase(this.dbPath);
    }
    this.key = deriveKey(o.encryptionKey);
    this.indexSecret = o.scopeKey ? deriveKey(o.scopeKey) : deriveKey(`index:${this.key.toString('hex')}`);
    this.owners = new Set(o.owners || []);
    this.encoder = o.encoder === undefined ? new HashingEncoder() : o.encoder;
    this.clock = typeof o.now === 'function' ? o.now : Date.now;
    this.tzHours = o.tzHours ?? DEFAULT_TZ_OFFSET_HOURS;
    this.cfg = { ...DEFAULTS, ...(o.queue || {}) };
    for (const k of Object.keys(DEFAULTS)) if (o[k] !== undefined) this.cfg[k] = o[k];
    this.autoDistill = Boolean(o.autoDistill);
    this.workerId = o.workerId || randomId('worker', 4);
    this.spoolDir = o.spoolDir || null;
    // Per-(scope, model) vector indexes are LRU-bounded by count and by bytes so many/large scopes cannot grow RSS without limit.
    this.vectorCache = new BoundedCache({
      maxEntries: positiveNumber(o.vectorCacheMaxEntries, DEFAULT_VECTOR_CACHE_ENTRIES),
      maxBytes: positiveNumber(o.vectorCacheMaxMB, DEFAULT_VECTOR_CACHE_MB) * 1024 * 1024,
      sizeOf: (idx) => (idx?.byteLength || 0) + (idx?.ids?.length || 0) * 96,
    });
    this._ikCache = new Map();
    const rawAnn = o.annThreshold === undefined ? DEFAULT_ANN_THRESHOLD : Number(o.annThreshold);
    this.annThreshold = Number.isFinite(rawAnn) && rawAnn >= 1 ? Math.floor(rawAnn) : DEFAULT_ANN_THRESHOLD;
    // Test hook: lowers the incremental-append row limit so the bulk-change rebuild path is reachable with a few rows.
    this.maxIncrementalDelta = Number.isFinite(Number(o.maxIncrementalDelta)) && Number(o.maxIncrementalDelta) >= 0 ? Math.floor(Number(o.maxIncrementalDelta)) : undefined;
    this.vectorBackend = o.vectorBackend || null;
    const rawCardChars = Number(o.personCardChars);
    if (o.personProfilePolicy !== undefined && !PERSON_PROFILE_POLICIES.includes(o.personProfilePolicy)) {
      throw invalid(`personProfilePolicy must be one of ${PERSON_PROFILE_POLICIES.join('|')}`, { field: 'personProfilePolicy' });
    }
    this.personProfilePolicy = o.personProfilePolicy ?? 'consent';
    this.personCardChars = Number.isInteger(rawCardChars) && rawCardChars >= 100 && rawCardChars <= 4000 ? rawCardChars : 600;
    this.reflector = null;
    if (o.reflector !== undefined && o.reflector !== null) this.setReflector(o.reflector);
    if (o.associativeConfig && typeof o.associativeConfig === 'object') {
      this._associativeConfig = { ...this._getAssociativeConfig(), ...o.associativeConfig };
    }
    this.initAdmissionState(o);
    this.initRerankState(o);
    this.initMediaState(o);
    this.recovered = this.recoverLeases();
  }

  now() {
    return this.clock();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.db.close();
  }

  tx(fn) {
    return tx(this.db, fn);
  }

  afterCommit(fn) {
    return afterCommit(this.db, fn);
  }

  // ---- encryption ----
  enc(scopeId, id, text) {
    return encrypt(this.key, text, aadOf(scopeId, id));
  }

  dec(scopeId, id, cipher) {
    return decrypt(this.key, cipher, aadOf(scopeId, id));
  }

  encBytes(scopeId, id, bytes) {
    return encryptBytes(this.key, bytes, aadOf(scopeId, id));
  }

  decBytes(scopeId, id, blob) {
    return decryptBytes(this.key, blob, aadOf(scopeId, id));
  }

  ik(s) {
    const key = String(s);
    const cached = this._ikCache.get(key);
    if (cached !== undefined) return cached;
    const out = indexKey(this.indexSecret, key);
    if (this._ikCache.size >= 16_384) this._ikCache.clear();
    this._ikCache.set(key, out);
    return out;
  }

  // ---- domains ----
  checkScopeId(scopeId) {
    if (typeof scopeId !== 'string' || !SCOPE_ID_RE.test(scopeId)) throw invalid('scopeId is required and must match [A-Za-z0-9._:-]{1,128}');
    return scopeId;
  }

  ensureScope(scopeId, { label, retentionDays, policy } = {}) {
    this.checkScopeId(scopeId);
    const t = this.now();
    const existing = this.db.prepare('SELECT * FROM scopes WHERE scope_id = ?').get(scopeId);
    if (!existing) {
      this.db.prepare(`INSERT INTO scopes (id, scope_id, label, retention_days, policy, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomId('scp'), scopeId, label || scopeId, retentionDays ?? null, JSON.stringify(policy || {}), t, t);
      this.db.prepare(`INSERT INTO scope_data_versions (id, scope_id, version, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`)
        .run(randomId('sdv'), scopeId, t, t);
    } else if (label !== undefined || retentionDays !== undefined || policy !== undefined) {
      this.db.prepare('UPDATE scopes SET label = ?, retention_days = ?, policy = ?, updated_at = ? WHERE scope_id = ?')
        .run(label ?? existing.label, retentionDays === undefined ? existing.retention_days : retentionDays,
          policy === undefined ? existing.policy : JSON.stringify(policy), t, scopeId);
    }
    if (policy !== undefined) {
      this.db.prepare(`INSERT INTO scope_policies (id, scope_id, policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(scope_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`)
        .run(randomId('spl'), scopeId, JSON.stringify(policy), t, t);
    }
    return this.db.prepare('SELECT scope_id AS scopeId, label, retention_days AS retentionDays, policy FROM scopes WHERE scope_id = ?').get(scopeId);
  }

  scopeVersion(scopeId) {
    return this.db.prepare('SELECT version FROM scope_data_versions WHERE scope_id = ?').get(scopeId)?.version ?? 0;
  }

  clearVectorCache(scopeId) {
    for (const k of [...this.vectorCache.keys()]) if (k === scopeId || k.startsWith(`${scopeId}\0`)) this.vectorCache.delete(k);
  }

  tombstoneVectorCache(scopeId, ids, revBefore, revAfter) {
    if (!this.vectorCache || !Array.isArray(ids) || !ids.length) return;
    for (const k of [...this.vectorCache.keys()]) {
      if (k !== scopeId && !k.startsWith(`${scopeId}\0`)) continue;
      const entry = this.vectorCache.get(k);
      const beforeTombs = entry?.ann?.tombstoneCount ?? 0;
      if (
        entry
        && entry.mode === 'ivf-int8'
        && entry.ann
        && typeof entry.ann.removeIds === 'function'
        && entry.invRev === revBefore
        && entry.ann.removeIds(ids)
      ) {
        entry.invRev = revAfter;
        if ((entry.ann.tombstoneCount ?? 0) > beforeTombs) {
          entry.incrementalUpdates = (entry.incrementalUpdates || 0) + 1;
        }
      } else {
        this.vectorCache.delete(k);
      }
    }
  }

  bumpVersion(scopeId, { invalidateVectors = false } = {}) {
    this.db.prepare('UPDATE scope_data_versions SET version = version + 1, updated_at = ? WHERE scope_id = ?').run(this.now(), scopeId);
    if (invalidateVectors) this.clearVectorCache(scopeId);
    this.dfCaches?.delete(scopeId);
    this._scopeMetaCache?.delete(scopeId);
    this._postingCaches?.delete(scopeId);
    this._entityPostingCaches?.delete(scopeId);
  }

  isOwner(principalId) {
    return this.owners.has(principalId);
  }

  principalState(principalId) {
    return this.db.prepare('SELECT status, bounded FROM principal_status WHERE principal_id = ?').get(principalId) || { status: 'active', bounded: 0 };
  }

  /**
   * ACL runs before every read/write. Returns the effective mode. Wrong scope → 004.
   * @param {string} principalId
   * @param {string} scopeId
   * @param {'r'|'rw'|'admin'} need
   */
  acl(principalId, scopeId, need = 'r') {
    if (typeof principalId !== 'string' || !principalId) throw plainError('UNAUTHORIZED', 'principal is required');
    this.checkScopeId(scopeId);
    const state = this.principalState(principalId);
    if (state.status === 'suspended') throw memoryError(4, 'principal is suspended', { scopeId, reason: 'suspended' });
    let mode = null;
    if (this.isOwner(principalId)) mode = 'admin';
    else mode = this.db.prepare('SELECT mode FROM scope_grants WHERE scope_id = ? AND principal_id = ?').get(scopeId, principalId)?.mode || null;
    if (!mode) throw memoryError(4, 'scope not granted to principal', { scopeId });
    if (MODE_RANK[mode] < MODE_RANK[need]) {
      if (need === 'admin') throw plainError('ADMIN_REQUIRED', 'scope admin required', { scopeId });
      throw memoryError(4, `scope access '${need}' required`, { scopeId, mode });
    }
    if (!this.db.prepare('SELECT 1 FROM scopes WHERE scope_id = ?').get(scopeId)) this.ensureScope(scopeId);
    return mode;
  }

  /** Public/restricted sessions must not write shared memory. */
  assertSharedWrite(principalId, session) {
    if (session?.bounded || this.principalState(principalId).bounded) {
      throw memoryError(11, 'bounded session cannot write shared memory', { principalId });
    }
  }

  audit(scopeId, principalId, action, target, details) {
    const t = this.now();
    this.db.prepare(`INSERT INTO governance_audit (id, scope_id, principal_id, action, target, details, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomId('aud'), scopeId, principalId || null, action, target || null,
      details ? JSON.stringify(details) : null, t, t);
  }

  listAudit({ scopeId, principalId, limit = 100, cursor } = {}) {
    this.acl(principalId, scopeId, 'admin');
    const pageLimit = clampLimit(limit);
    let rows;
    if (cursor) {
      const c = decodeCursor(this.indexSecret, cursor, 'audit', scopeId);
      rows = this.db.prepare(`SELECT id, principal_id AS principalId, action, target, details, created_at AS createdAt
        FROM governance_audit WHERE scope_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, Number(c.sortValue), Number(c.sortValue), c.tieId, pageLimit + 1);
    } else {
      rows = this.db.prepare(`SELECT id, principal_id AS principalId, action, target, details, created_at AS createdAt
        FROM governance_audit WHERE scope_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, pageLimit + 1);
    }
    const hasMore = rows.length > pageLimit;
    const sliced = hasMore ? rows.slice(0, pageLimit) : rows;
    const last = sliced[sliced.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(this.indexSecret, 'audit', scopeId, last.createdAt, last.id) : null;
    return {
      items: sliced.map((r) => ({ ...r, details: r.details ? JSON.parse(r.details) : null })),
      nextCursor,
      hasMore,
    };
  }

  status() {
    const count = (sql) => this.db.prepare(sql).get().n;
    const vectorBackendName = this.vectorBackend
      ? String(this.vectorBackend.type || this.vectorBackend.backend || 'custom')
      : 'sqlite';
    return {
      ok: true,
      storage: this.storage || 'sqlite',
      encoder: this.encoder ? this.encoder.model : null,
      degraded: !this.encoder,
      scopes: count('SELECT COUNT(*) AS n FROM scopes'),
      records: count('SELECT COUNT(*) AS n FROM memory_records WHERE retracted_at IS NULL AND superseded_at IS NULL'),
      recoveredLeases: this.recovered,
      vectorBackend: vectorBackendName,
      vectorMirrorErrors: this._vectorMirrorErrors || 0,
      lastVectorMirrorError: this._lastVectorMirrorError || null,
      capabilities: {
        unifiedIslands: true,
        crossEncoderRerank: Boolean(this.rerankFn || (typeof this.encoder?.rerank === 'function' && this.encoder?.supportsRerank !== false)),
        multiHopGraph: true,
        adaptiveAnn: true,
        hierarchy: true,
        reflect: true,
        llmReflector: Boolean(this.reflector),
        distiller: true,
        episodic: true,
        kgVersioning: true,
        decisionPolicy: true,
        backupScheduler: true,
      },
    };
  }

  hash(s) {
    return sha256(s);
  }
}

for (const methods of [
  sourceMethods, recallMethods, queueMethods, lessonMethods, groupMethods,
  vaultMethods, governanceMethods, captureMethods, studioMethods,
  evidenceMethods, admissionMethods, consolidationMethods,
  unifiedRecallMethods, rerankerMethods, graphMethods, hierarchyMethods,
  reflectMethods, studioUpgradeMethods, distillerMethods, episodicMethods,
  kgVersioningMethods, decisionPolicyMethods, backupSchedulerMethods,
  personMethods,
]) {
  Object.assign(DeepseaMemoryEngine.prototype, methods);
}
// Image/video memory: separate block so it does not touch the mixin list above.
Object.assign(DeepseaMemoryEngine.prototype, mediaMethods);
Object.assign(DeepseaMemoryEngine.prototype, scopeSettingsMethods);
Object.assign(DeepseaMemoryEngine.prototype, handoffMethods);

export function createEngine(options) {
  return new DeepseaMemoryEngine(options);
}
