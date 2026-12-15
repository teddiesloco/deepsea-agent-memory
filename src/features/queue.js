// Portions derived from third-party code under the Apache-2.0 licence. Copyright (c) 2025 MemTensor Research. See THIRD_PARTY_NOTICES.md.
//
// Changes: rewritten from TypeScript to JavaScript (ESM, standard library only); the retry queue is merged into the engine's
// encrypted job table (AES-256-GCM payloads, scope-aware, leases, exponential backoff, dead-letter and delivery receipts).
// Two-phase write: phase one commits the record + the job to the queue in the same transaction and only then acks;
// phase two a worker takes the job with a lease, exponential backoff, dead-letter after retries are exhausted, receipts prevent duplicate delivery.
// The job payload is AES-256-GCM encrypted like every other record. Expired leases are reclaimed when the DB opens.
import { randomId } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { vecToBlob } from '../encoder.js';
import { checkId } from '../util.js';
import { setTimeout as delay } from 'node:timers/promises';

const TABLES = new Set(['embedding_retry_queue', 'memory_queue']);
const QUEUE_STMTS = new WeakMap();

function table(name) {
  if (!TABLES.has(name)) throw new RangeError(`unknown queue ${name}`);
  return name;
}

function getQueueStmts(db) {
  let s = QUEUE_STMTS.get(db);
  if (s) return s;
  s = {
    insEmbedding: db.prepare(`INSERT INTO embedding_retry_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`),
    insMemory: db.prepare(`INSERT INTO memory_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`),
    countPending: db.prepare(`SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status IN ('pending','leased')`),
  };
  QUEUE_STMTS.set(db, s);
  return s;
}

export const queueMethods = {
  enqueue(queue, scopeId, kind, payload) {
    const q = table(queue);
    const t = this.now();
    const id = randomId('job');
    const stmts = getQueueStmts(this.db);
    const stmt = q === 'embedding_retry_queue' ? stmts.insEmbedding : stmts.insMemory;
    stmt.run(id, scopeId, kind, this.enc(scopeId, id, JSON.stringify(payload)), t, t, t);
    return id;
  },

  /** Over the pending-job ceiling → 005 (no memory bloat). */
  assertBackpressure(scopeId) {
    const n = getQueueStmts(this.db).countPending.get().n;
    if (n >= this.cfg.maxPendingJobs) throw memoryError(5, 'write queue is full, retry later', { scopeId, pending: n, cap: this.cfg.maxPendingJobs });
  },

  /** Reclaims expired leases (runs at DB open and before each drain pass). */
  recoverLeases() {
    const t = this.now();
    let n = 0;
    for (const q of TABLES) {
      n += this.db.prepare(`UPDATE ${q} SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE status = 'leased' AND lease_expires_at < ?`).run(t, t).changes;
    }
    return n;
  },

  /** `kind` takes only one job kind; `notKind` skips one kind (media jobs have their own worker, drain must not complete them by mistake). */
  leaseJobs(queue, { scopeId, batch = 25, owner = this.workerId, kind, notKind } = {}) {
    const q = table(queue);
    const t = this.now();
    return this.tx(() => {
      const where = ["status = 'pending'", 'next_attempt_at <= ?'];
      const args = [t];
      if (scopeId) { where.push('scope_id = ?'); args.push(scopeId); }
      if (kind) { where.push('kind = ?'); args.push(kind); }
      if (notKind) { where.push('kind <> ?'); args.push(notKind); }
      const rows = this.db.prepare(`SELECT * FROM ${q} WHERE ${where.join(' AND ')} ORDER BY created_at, id LIMIT ?`).all(...args, batch);
      const leased = [];
      for (const r of rows) {
        const ok = this.db.prepare(`UPDATE ${q} SET status = 'leased', lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
          .run(owner, t + this.cfg.leaseMs, t, r.id).changes;
        if (ok) leased.push({ ...r, payload: JSON.parse(this.dec(r.scope_id, r.id, r.payload_cipher)) });
      }
      return leased;
    });
  },

  /** Completes with a receipt: once delivered, never written twice. Returns false when a receipt already exists. */
  completeJob(queue, job, target, apply) {
    const q = table(queue);
    return this.tx(() => {
      const t = this.now();
      const seen = this.db.prepare('SELECT 1 FROM sync_receipts WHERE job_id = ?').get(job.id);
      if (!seen) {
        if (apply) apply();
        this.db.prepare('INSERT INTO sync_receipts (id, scope_id, job_id, target, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(randomId('rcp'), job.scope_id, job.id, target, t, t);
      }
      this.db.prepare(`UPDATE ${q} SET status = 'done', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`).run(t, job.id);
      return !seen;
    });
  },

  failJob(queue, job, err) {
    const q = table(queue);
    const t = this.now();
    const attempts = job.attempts + 1;
    const dead = attempts >= this.cfg.maxAttempts;
    const delay = Math.min(this.cfg.maxBackoffMs, this.cfg.baseBackoffMs * 2 ** (attempts - 1));
    this.db.prepare(`UPDATE ${q} SET status = ?, attempts = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(dead ? 'dead' : 'pending', attempts, t + delay, String(err?.code || err?.message || 'error').slice(0, 120), t, job.id);
    return { dead, attempts, nextAttemptAt: t + delay };
  },

  /** Phase two: embeds vectors for the committed record, then handles the background distillation job. */
  async drainQueue({ scopeId, principalId, batch = 25 } = {}) {
    if (principalId !== undefined) this.acl(principalId, scopeId, 'rw');
    const size = Math.min(200, Math.max(1, Number(batch) || 25));
    this.recoverLeases();
    let processed = 0;
    let failed = 0;
    let degraded = false;
    const jobs = this.leaseJobs('embedding_retry_queue', { scopeId, batch: size });
    if (jobs.length) {
      if (!this.encoder) {
        degraded = true;
        const err = memoryError(8, 'encoder unavailable');
        for (const j of jobs) {
          this.failJob('embedding_retry_queue', j, err);
          failed += 1;
        }
      } else {
        const live = [];
        for (const j of jobs) {
          const r = this.db.prepare('SELECT * FROM memory_records WHERE id = ? AND scope_id = ?').get(j.payload.recordId, j.scope_id);
          if (!r || r.retracted_at || r.superseded_at) {
            this.completeJob('embedding_retry_queue', j, 'skip', null);
            processed += 1;
          } else live.push({ job: j, record: r, text: this.dec(r.scope_id, r.id, r.text_cipher) });
        }
        if (live.length) {
          let vectors = null;
          try {
            vectors = await this.encoder.embed(live.map((x) => x.text), { kind: 'passage' });
          } catch (err) {
            degraded = true;
            for (const x of live) {
              this.failJob('embedding_retry_queue', x.job, memoryError(8, err.message));
              failed += 1;
            }
          }
          if (vectors) {
            const embedModel = (typeof vectors.model === 'string' && vectors.model) || this.encoder.model;
            const touched = new Set();
            const mirrorByScope = new Map();
            live.forEach((x, i) => {
              const v = vectors[i];
              const applied = this.completeJob('embedding_retry_queue', x.job, 'vector', () => {
                const t = this.now();
                this.db.prepare(`INSERT INTO vectors (id, scope_id, record_id, model, dim, vec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(record_id) DO UPDATE SET vec = excluded.vec, model = excluded.model, dim = excluded.dim, invalid_at = NULL, updated_at = excluded.updated_at`)
                  .run(randomId('vec'), x.record.scope_id, x.record.id, embedModel, v.length, vecToBlob(v), t, t);
              });
              if (applied) {
                let bucket = mirrorByScope.get(x.record.scope_id);
                if (!bucket) {
                  bucket = [];
                  mirrorByScope.set(x.record.scope_id, bucket);
                }
                bucket.push({ recordId: x.record.id, vector: v });
              }
              touched.add(x.record.scope_id);
              processed += 1;
            });
            for (const s of touched) this.bumpVersion(s);
            if (this.vectorBackend && typeof this.vectorBackend.upsert === 'function') {
              for (const [s, items] of mirrorByScope) {
                try {
                  const upsertRes = await this.vectorBackend.upsert(s, embedModel, items);
                  if (upsertRes?.degraded || upsertRes?.fallbackUsed) {
                    this._vectorMirrorErrors = (this._vectorMirrorErrors || 0) + 1;
                    this._lastVectorMirrorError = String(upsertRes.error || 'vector backend degraded').slice(0, 200);
                  }
                } catch (err) {
                  // fail-open: local SQLite vector write is already committed; record telemetry metric instead of dropping silently
                  this._vectorMirrorErrors = (this._vectorMirrorErrors || 0) + 1;
                  this._lastVectorMirrorError = String(err?.message || 'vector backend mirror upsert failed').slice(0, 200);
                }
              }
            }
          }
        }
      }
    }
    for (const j of this.leaseJobs('memory_queue', { scopeId, batch: size, notKind: 'media' })) {
      try {
        this.completeJob('memory_queue', j, j.kind, () => {
          if (j.kind === 'distill') this.distillGroup(j.scope_id, j.payload.groupId, 'system:distill');
        });
        processed += 1;
      } catch (err) {
        this.failJob('memory_queue', j, err);
        failed += 1;
      }
    }
    return { processed, failed, degraded };
  },

  queueStatus({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    const t = this.now();
    const out = { pending: 0, leased: 0, dead: 0, oldestAgeMs: 0 };
    for (const q of TABLES) {
      for (const r of this.db.prepare(`SELECT status, COUNT(*) AS n, MIN(created_at) AS oldest FROM ${q} WHERE scope_id = ? AND status IN ('pending','leased','dead') GROUP BY status`).all(scopeId)) {
        out[r.status] += r.n;
        if (r.status !== 'dead' && r.oldest !== null) out.oldestAgeMs = Math.max(out.oldestAgeMs, t - r.oldest);
      }
    }
    return out;
  },

  /** Puts a job (including dead-letter) back in the queue immediately. */
  retryJob({ scopeId, jobId, principalId } = {}) {
    this.acl(principalId, scopeId, 'rw');
    checkId(jobId, 'jobId');
    const t = this.now();
    for (const q of TABLES) {
      const job = this.db.prepare(`SELECT * FROM ${q} WHERE id = ? AND scope_id = ?`).get(jobId, scopeId);
      if (!job) continue;
      if (job.status === 'done') throw invalid('job already delivered', { jobId });
      if (job.status === 'leased' && job.lease_expires_at > t) throw memoryError(7, 'job is leased by a worker', { jobId });
      const attempts = job.status === 'dead' ? 0 : job.attempts;
      this.db.prepare(`UPDATE ${q} SET status = 'pending', attempts = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
        .run(attempts, t, t, jobId);
      this.audit(scopeId, principalId, 'queue.retry', jobId);
      return { jobId, attempts, nextAttemptAt: t };
    }
    throw plainError('NOT_FOUND', 'job not found', { jobId });
  },

  /** Bounded batch cleanup of completed queue rows older than ttlDays (epoch ms). Safe for WAL & SQLITE_BUSY. */
  async gcDoneJobs({ ttlDays = 7, batchSize = 1000, maxBatches = 20, pauseMs = 25, dryRun = false } = {}) {
    const parsedTtl = Number(ttlDays);
    const days = Number.isFinite(parsedTtl) ? Math.max(0, parsedTtl) : 7;
    if (days <= 0) {
      return {
        dryRun: Boolean(dryRun),
        ttlDays: 0,
        skipped: true,
        reason: 'disabled',
        eligible: { embedding_retry_queue: 0, memory_queue: 0 },
        deleted: { embedding_retry_queue: 0, memory_queue: 0 },
        batches: 0,
        busy: false,
      };
    }
    const capBatch = Math.max(1, Math.min(5000, Math.trunc(Number(batchSize) || 1000)));
    const capRuns = Math.max(1, Math.min(200, Math.trunc(Number(maxBatches) || 20)));
    const pause = Math.max(0, Math.min(5000, Math.trunc(Number(pauseMs) || 0)));
    const cutoff = this.now() - Math.floor(days * 86_400_000);
    const eligible = { embedding_retry_queue: 0, memory_queue: 0 };
    const deleted = { embedding_retry_queue: 0, memory_queue: 0 };
    let batches = 0;
    let busy = false;

    for (const q of ['embedding_retry_queue', 'memory_queue']) {
      if (dryRun) {
        const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${q} WHERE status = 'done' AND updated_at < ?`).get(cutoff);
        eligible[q] = Number(row?.n || 0);
        continue;
      }
      let tableBatches = 0;
      while (tableBatches < capRuns) {
        let changes = 0;
        try {
          changes = this.tx(() => this.db.prepare(
            `DELETE FROM ${q} WHERE id IN (
              SELECT id FROM ${q} WHERE status = 'done' AND updated_at < ? ORDER BY updated_at ASC, id ASC LIMIT ?
            )`,
          ).run(cutoff, capBatch).changes);
        } catch (err) {
          if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || err?.code || ''))) {
            busy = true;
            break;
          }
          throw err;
        }
        tableBatches += 1;
        batches += 1;
        deleted[q] += changes;
        if (changes < capBatch) break;
        if (pause > 0 && tableBatches < capRuns) await delay(pause);
      }
      if (busy) break;
    }

    const totalDeleted = deleted.embedding_retry_queue + deleted.memory_queue;
    if (!dryRun && totalDeleted > 0 && typeof this.db?.exec === 'function') {
      try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch { /* ignore non-SQLite adapters */ }
    }

    return {
      dryRun: Boolean(dryRun),
      ttlDays: days,
      cutoff,
      skipped: false,
      eligible,
      deleted,
      batches,
      busy,
    };
  },

  /** Background worker in the serve process. */
  startWorker({ intervalMs = 1000 } = {}) {
    if (this.timer) return;
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await this.drainQueue({ batch: 200 });
      } catch {
        // an error in one pass does not stop the worker; the failed job was already recorded by failJob
      } finally {
        busy = false;
      }
    }, intervalMs);
    this.timer.unref?.();
  },
};
