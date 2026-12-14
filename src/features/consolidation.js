// Loss-proof long-term knowledge consolidation in 4 steps (Digest -> Store -> Index -> Promote) + duplicate prevention.
// Uses the deterministic observation merge in ports/observation_consolidator.js (0 LLM, cosine check >= 0.97).
import { randomId } from '../crypto.js';
import { invalid } from '../errors.js';
import { blobToVec, HashingEncoder } from '../encoder.js';
import { consolidate } from '../ports/observation_consolidator.js';
import { ymd } from '../time_window.js';
import { clampLimit } from '../util.js';

const STALE_STORED_MS = 10 * 60 * 1000;
// The resume cursor trails the newest consolidated record by this much, so a record committed slightly out of order
// (clock step, concurrent writer) is still seen; the window rescanned per pass stays tiny.
const CURSOR_MARGIN_MS = 60_000;
const NO_CURSOR = Number.MIN_SAFE_INTEGER;

export const consolidationMethods = {
  /**
   * Runs one safe 4-step consolidation pass for the scope:
   *  1. Gather live, not-yet-consolidated records → compute an immutable entrySetDigest (SHA-256).
   *  2. If the digest is already `promoted` → idempotent no-op (no overwrite, no duplicate).
   *  3. If the digest is `indexed` → jump straight to step 4 `Promote` without repeating Store/Index.
   *  4. Store -> Index -> Promote; if Index fails, discard the unindexed records and mark `degraded`.
   */
  async consolidateScope({ scopeId, principalId, session, maxRecords = 20, minRecords = 2, deviceLocal = false, _failAt = null } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    const cap = clampLimit(maxRecords, 20);
    const min = Math.max(1, Math.min(cap, Number(minRecords) || 2));

    // If an `indexed` pass is waiting to finish Promote (even when new records appeared), finish it first.
    const pendingIndexed = this.db.prepare(`SELECT cb.* FROM consolidation_batches cb
      JOIN sources s ON s.scope_id = cb.scope_id AND s.source_id = cb.source_id
      WHERE cb.scope_id = ? AND cb.status = 'indexed' AND s.retracted_at IS NULL
      ORDER BY cb.created_at ASC, cb.id ASC LIMIT 1`).get(scopeId);
    if (pendingIndexed) {
      const pendingIds = JSON.parse(pendingIndexed.record_ids_json || '[]');
      if (_failAt === 'promote') {
        return {
          scopeId,
          batchId: pendingIndexed.id,
          digest: pendingIndexed.digest,
          sourceId: pendingIndexed.source_id,
          status: 'indexed',
          reused: true,
          degraded: true,
          degradedReason: 'promote_failed',
        };
      }
      const tNow = this.now();
      this.db.prepare(`UPDATE consolidation_batches SET status = 'promoted', updated_at = ? WHERE id = ?`).run(tNow, pendingIndexed.id);
      this.audit(scopeId, principalId, 'consolidation.promote', pendingIndexed.source_id, { batchId: pendingIndexed.id, digest: pendingIndexed.digest, reused: true });
      return {
        scopeId,
        batchId: pendingIndexed.id,
        digest: pendingIndexed.digest,
        sourceId: pendingIndexed.source_id,
        status: 'promoted',
        reused: true,
        recordCount: pendingIds.length,
        summaryCount: pendingIndexed.summary_count,
        verdicts: JSON.parse(pendingIndexed.verdict_counts_json || '{}'),
        degraded: false,
      };
    }

    // Never let `private` channel records into shared consolidation (even with deviceLocal=true) to avoid leaking into public sources.
    // Exclude records already in a `promoted`/`indexed` batch directly in SQL so LIMIT only applies to unconsolidated records.
    // Keyset resume: start at the cursor instead of re-walking every already-consolidated record, and only read batches that
    // can contain a candidate (a batch is created after its records). The result equals the full scan while the cursor holds.
    const cursorAt = this.db.prepare('SELECT created_at FROM consolidation_cursor WHERE scope_id = ?').get(scopeId)?.created_at ?? NO_CURSOR;
    const batchFloor = cursorAt === NO_CURSOR ? NO_CURSOR : cursorAt - CURSOR_MARGIN_MS;
    const eligible = this.db.prepare(`SELECT m.id, m.source_id, m.revision, m.text_cipher, m.event_date, m.trust_level, m.channel_type, m.created_at, s.kind
      FROM memory_records m JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.scope_id = ? AND m.created_at >= ? AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL AND s.kind != 'consolidation'
        AND (m.channel_type IS NULL OR m.channel_type != 'private')
        AND (s.channel_type IS NULL OR s.channel_type != 'private')
        AND m.id NOT IN (SELECT j.value FROM consolidation_batches cb CROSS JOIN json_each(cb.record_ids_json) j
          WHERE cb.scope_id = ? AND cb.created_at >= ? AND cb.status IN ('promoted', 'indexed') AND json_valid(cb.record_ids_json))
      ORDER BY m.created_at ASC, m.id ASC LIMIT ?`).all(scopeId, cursorAt, scopeId, batchFloor, cap);

    if (eligible.length < min) {
      return {
        scopeId,
        status: 'skipped',
        reason: 'below_min_records',
        eligible: eligible.length,
        minRecords: min,
        degraded: false,
      };
    }

    const sortedIds = eligible.map((r) => r.id).sort();
    const digest = this.hash(sortedIds.join('|'));
    const existingBatch = this.db.prepare('SELECT * FROM consolidation_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);

    if (existingBatch && existingBatch.status === 'promoted') {
      return {
        scopeId,
        batchId: existingBatch.id,
        digest,
        sourceId: existingBatch.source_id,
        status: 'promoted',
        reused: true,
        recordCount: sortedIds.length,
        summaryCount: existingBatch.summary_count,
        verdicts: JSON.parse(existingBatch.verdict_counts_json || '{}'),
        degraded: false,
      };
    }

    // If the previous attempt succeeded at Store + Index but failed at Promote: only finish Promote.
    if (existingBatch && existingBatch.status === 'indexed' && existingBatch.source_id) {
      if (_failAt === 'promote') {
        return {
          scopeId,
          batchId: existingBatch.id,
          digest,
          sourceId: existingBatch.source_id,
          status: 'indexed',
          reused: true,
          degraded: true,
          degradedReason: 'promote_failed',
        };
      }
      const t = this.now();
      this.db.prepare(`UPDATE consolidation_batches SET status = 'promoted', updated_at = ? WHERE id = ?`).run(t, existingBatch.id);
      this.advanceConsolidationCursor(scopeId, eligible);
      this.audit(scopeId, principalId, 'consolidation.promote', existingBatch.source_id, { batchId: existingBatch.id, digest, reused: true });
      return {
        scopeId,
        batchId: existingBatch.id,
        digest,
        sourceId: existingBatch.source_id,
        status: 'promoted',
        reused: true,
        recordCount: sortedIds.length,
        summaryCount: existingBatch.summary_count,
        verdicts: JSON.parse(existingBatch.verdict_counts_json || '{}'),
        degraded: false,
      };
    }

    // Prepare stored facts + vectors (internal HashingEncoder fallback if no vector yet) to run the deterministic merger (repeats/changes/ends/unrelated, cosine >= 0.97)
    const vecStmt = this.db.prepare('SELECT vec FROM vectors WHERE record_id = ? AND invalid_at IS NULL');
    const fallbackEnc = new HashingEncoder();
    const vecByText = new Map();
    const facts = eligible.map((r) => {
      const text = this.dec(scopeId, r.id, r.text_cipher);
      const vr = vecStmt.get(r.id);
      if (vr) vecByText.set(text, Array.from(blobToVec(vr.vec)));
      return {
        id: r.id,
        text,
        date: r.event_date ? ymd(r.event_date, this.tzHours) : ymd(r.created_at, this.tzHours),
      };
    });

    const embed = async (text) => {
      if (vecByText.has(text)) return vecByText.get(text);
      const [v] = await fallbackEnc.embed([text], { kind: 'passage' });
      return Array.from(v);
    };

    const result = await consolidate([], facts, { embed });
    const verdictCounts = {
      unrelated: result.report.unrelated || 0,
      repeats: result.report.repeats || 0,
      changes: result.report.changes || 0,
      ends: result.report.ends || 0,
    };

    const lines = result.observations.map((obs) => {
      const stateTag = obs.status === 'ended' ? '[ended] ' : '';
      return `${stateTag}${obs.text}`;
    });
    const body = lines.join('\n\n');
    const consSourceId = `cons_${digest.slice(0, 12)}`;
    const batchId = existingBatch?.id || randomId('cb');
    const t = this.now();

    // Steps 1 + 2: Record the batch in `stored` state, safe under concurrent runs (INSERT OR IGNORE)
    const claimed = this.tx(() => {
      const latest = this.db.prepare('SELECT * FROM consolidation_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);
      if (latest) {
        // `degraded` or abandoned `stored` (process died between Store and Index) → pick it up again; ingestSource is idempotent on identical content.
        if (latest.status === 'degraded' || (latest.status === 'stored' && t - latest.updated_at > STALE_STORED_MS)) {
          this.db.prepare(`UPDATE consolidation_batches SET status = 'stored', source_id = ?, summary_count = ?, verdict_counts_json = ?, updated_at = ? WHERE id = ?`)
            .run(consSourceId, result.observations.length, JSON.stringify(verdictCounts), t, latest.id);
          return { won: true, batchId: latest.id, existing: null };
        }
        return { won: false, batchId: latest.id, existing: latest };
      }
      const ins = this.db.prepare(`INSERT OR IGNORE INTO consolidation_batches (id, scope_id, digest, status, source_id, record_ids_json, summary_count, verdict_counts_json, created_at, updated_at)
        VALUES (?, ?, ?, 'stored', ?, ?, ?, ?, ?, ?)`).run(
        batchId, scopeId, digest, consSourceId, JSON.stringify(sortedIds),
        result.observations.length, JSON.stringify(verdictCounts), t, t,
      );
      if (ins.changes === 0) {
        const winner = this.db.prepare('SELECT * FROM consolidation_batches WHERE scope_id = ? AND digest = ?').get(scopeId, digest);
        return { won: false, batchId: winner.id, existing: winner };
      }
      return { won: true, batchId, existing: null };
    });

    if (!claimed.won && claimed.existing) {
      const ex = claimed.existing;
      return {
        scopeId,
        batchId: ex.id,
        digest,
        sourceId: ex.source_id,
        status: ex.status,
        reused: true,
        recordCount: sortedIds.length,
        summaryCount: ex.summary_count,
        verdicts: JSON.parse(ex.verdict_counts_json || '{}'),
        degraded: ex.status === 'degraded',
      };
    }
    const activeBatchId = claimed.batchId;

    // Step 3: Store + Index the consolidated source; on error → clean up fully and mark degraded (no promote)
    try {
      if (_failAt === 'index') throw new Error('simulated_index_failure');
      this.ingestSource({
        scopeId,
        sourceId: consSourceId,
        kind: 'consolidation',
        content: body,
        trustLevel: 2,
        principalId,
        session,
        extractLessons: false,
        meta: { digestPrefix: digest.slice(0, 8), sourceRecords: sortedIds.length, verdicts: verdictCounts },
      });
      this.db.prepare(`UPDATE consolidation_batches SET status = 'indexed', updated_at = ? WHERE id = ?`).run(this.now(), activeBatchId);
    } catch {
      // Clean up unindexed records (if any) and mark the batch degraded
      const maybeSrc = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, consSourceId);
      if (maybeSrc && !maybeSrc.retracted_at) {
        this.retractSource({ scopeId, sourceId: consSourceId, principalId, session });
      }
      this.db.prepare(`UPDATE consolidation_batches SET status = 'degraded', updated_at = ? WHERE id = ?`).run(this.now(), activeBatchId);
      this.audit(scopeId, principalId, 'consolidation.degraded', consSourceId, { batchId: activeBatchId, digest, step: 'index' });
      return {
        scopeId,
        batchId: activeBatchId,
        digest,
        sourceId: consSourceId,
        status: 'degraded',
        degraded: true,
        degradedReason: 'index_failed',
        recordCount: sortedIds.length,
        summaryCount: result.observations.length,
      };
    }

    // Step 4: Promote once Store + Index are durable
    if (_failAt === 'promote') {
      return {
        scopeId,
        batchId: activeBatchId,
        digest,
        sourceId: consSourceId,
        status: 'indexed',
        reused: false,
        degraded: true,
        degradedReason: 'promote_failed',
        recordCount: sortedIds.length,
        summaryCount: result.observations.length,
        verdicts: verdictCounts,
      };
    }

    this.db.prepare(`UPDATE consolidation_batches SET status = 'promoted', updated_at = ? WHERE id = ?`).run(this.now(), activeBatchId);
    this.advanceConsolidationCursor(scopeId, eligible);
    this.audit(scopeId, principalId, 'consolidation.promote', consSourceId, { batchId: activeBatchId, digest, records: sortedIds.length, summaries: result.observations.length });
    return {
      scopeId,
      batchId: activeBatchId,
      digest,
      sourceId: consSourceId,
      status: 'promoted',
      reused: false,
      recordCount: sortedIds.length,
      summaryCount: result.observations.length,
      verdicts: verdictCounts,
      degraded: false,
    };
  },

  /** Moves the resume cursor past a promoted batch: `eligible` was the oldest-first run of candidates, so everything before its last record is settled. */
  advanceConsolidationCursor(scopeId, eligible) {
    if (!eligible.length) return;
    const to = eligible[eligible.length - 1].created_at - CURSOR_MARGIN_MS;
    this.db.prepare(`INSERT INTO consolidation_cursor (scope_id, created_at, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope_id) DO UPDATE SET created_at = MAX(created_at, excluded.created_at), updated_at = excluded.updated_at`).run(scopeId, to, this.now());
  },

  /** Cascade-revokes every consolidated `cons_*` source that cites record_ids just revoked/deleted. */
  retractConsolidationsForRecords(scopeId, recordIds, principalId, session) {
    if (!Array.isArray(recordIds) || !recordIds.length) return 0;
    const idSet = new Set(recordIds);
    const rows = this.db.prepare(`SELECT id, source_id, record_ids_json FROM consolidation_batches
      WHERE scope_id = ? AND status IN ('stored', 'indexed', 'promoted') AND source_id IS NOT NULL`).all(scopeId);
    let retracted = 0;
    for (const row of rows) {
      let refs;
      try { refs = JSON.parse(row.record_ids_json || '[]'); } catch { continue; }
      if (!Array.isArray(refs) || !refs.some((rid) => idSet.has(rid))) continue;
      this.db.prepare(`UPDATE consolidation_batches SET status = 'degraded', updated_at = ? WHERE id = ?`).run(this.now(), row.id);
      // The batch's other records are eligible again, possibly behind the cursor: rescan this scope from the start.
      this.db.prepare('DELETE FROM consolidation_cursor WHERE scope_id = ?').run(scopeId);
      const src = this.db.prepare('SELECT id, retracted_at, revision FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, row.source_id);
      if (src && !src.retracted_at) {
        const t = this.now();
        this.db.prepare('UPDATE sources SET retracted_at = ?, updated_at = ? WHERE id = ?').run(t, t, src.id);
        this.db.prepare(`INSERT INTO source_history (id, scope_id, source_id, revision, action, content_hash, principal_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'tombstone', NULL, ?, ?, ?)`).run(randomId('sht'), scopeId, row.source_id, src.revision, principalId || 'system:cascade', t, t);
        const consRecs = this.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL').all(scopeId, row.source_id).map((r) => r.id);
        this.unindexRecords(scopeId, consRecs, 'retracted_at');
        this.db.prepare('UPDATE source_chunks SET retracted_at = ?, updated_at = ? WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL')
          .run(t, t, scopeId, row.source_id);
        this.audit(scopeId, principalId || 'system:cascade', 'consolidation.cascade_retract', row.source_id, { batchId: row.id, reason: 'source_retracted' });
        retracted += 1;
      }
    }
    return retracted;
  },

  listConsolidations({ scopeId, principalId, limit = 20 } = {}) {
    this.acl(principalId, scopeId, 'r');
    const rows = this.db.prepare(`SELECT id, digest, status, source_id, record_ids_json, summary_count, verdict_counts_json, created_at, updated_at
      FROM consolidation_batches WHERE scope_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, clampLimit(limit, 20));
    return {
      items: rows.map((r) => ({
        batchId: r.id,
        digest: r.digest,
        status: r.status,
        sourceId: r.source_id,
        recordCount: JSON.parse(r.record_ids_json || '[]').length,
        summaryCount: r.summary_count,
        verdicts: JSON.parse(r.verdict_counts_json || '{}'),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  },
};

export function validateConsolidationMin(minRecords) {
  const n = Number(minRecords);
  if (!Number.isInteger(n) || n < 1) throw invalid('minRecords must be >= 1');
  return n;
}
