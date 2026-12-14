// Signed citation handle (ev1_*) and evidence opening that re-checks ACL + live revision on every access.
import { indexKey, safeEqual } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { ymd } from '../time_window.js';

const HANDLE_PREFIX = 'ev1_';
const MAX_CONTEXT_NEIGHBORS = 3;

/**
 * Creates an immutable evidence handle bound to (scopeId, sourceId, revision, recordId, ordinal) and HMAC-signed.
 */
export function signEvidenceHandle(secret, { scopeId, sourceId, revision, recordId, ordinal }) {
  const payload = Buffer.from(JSON.stringify({
    s: scopeId,
    src: sourceId,
    r: revision,
    id: recordId,
    o: ordinal,
  }), 'utf8').toString('base64url');
  const sig = indexKey(secret, `${HANDLE_PREFIX}${payload}`);
  return `${HANDLE_PREFIX}${payload}.${sig}`;
}

/**
 * Verifies the format and signature of an evidence handle.
 */
export function verifyEvidenceHandle(secret, handle) {
  if (typeof handle !== 'string' || !handle.startsWith(HANDLE_PREFIX)) {
    throw invalid('invalid evidence handle format', { status: 'invalid', field: 'handle' });
  }
  const rest = handle.slice(HANDLE_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1 || rest.indexOf('.', dot + 1) !== -1) {
    throw invalid('malformed evidence handle', { status: 'invalid', field: 'handle' });
  }
  const payload = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = indexKey(secret, `${HANDLE_PREFIX}${payload}`);
  if (!safeEqual(sig, expected)) {
    throw invalid('evidence handle signature rejected', { status: 'invalid', field: 'handle' });
  }
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw invalid('corrupted evidence handle payload', { status: 'invalid', field: 'handle' });
  }
  if (!data || typeof data.s !== 'string' || typeof data.src !== 'string' || !Number.isInteger(data.r)
    || typeof data.id !== 'string' || !Number.isInteger(data.o) || data.o < 0) {
    throw invalid('incomplete evidence handle payload', { status: 'invalid', field: 'handle' });
  }
  return {
    scopeId: data.s,
    sourceId: data.src,
    revision: data.r,
    recordId: data.id,
    ordinal: data.o,
  };
}

export const evidenceMethods = {
  issueEvidenceHandle(scopeId, info) {
    return signEvidenceHandle(this.indexSecret, { scopeId, ...info });
  },

  /**
   * Opens a citation by its ev1_* handle; always re-checks ACL, private channel, revocation state
   * and revision freshness at read time. Also returns up to 3 neighbouring passages on each side (default 1).
   */
  openEvidence({ handle, context = 1, principalId, deviceLocal = false } = {}) {
    const ref = verifyEvidenceHandle(this.indexSecret, handle);
    this.acl(principalId, ref.scopeId, 'r');

    const parsedCtx = context === undefined ? 1 : Number(context);
    if (!Number.isInteger(parsedCtx) || parsedCtx < 0 || parsedCtx > MAX_CONTEXT_NEIGHBORS) {
      throw invalid(`context must be an integer 0..${MAX_CONTEXT_NEIGHBORS}`, { field: 'context' });
    }

    const src = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(ref.scopeId, ref.sourceId);
    if (!src || src.retracted_at) {
      throw plainError('NOT_FOUND', 'evidence source not found or retracted', { status: 'not_found', sourceId: ref.sourceId });
    }

    const targetRec = this.db.prepare(`SELECT id, channel_type, event_date, trust_level, ordinal, revision, retracted_at, superseded_at, text_cipher
      FROM memory_records WHERE scope_id = ? AND id = ? AND source_id = ?`).get(ref.scopeId, ref.recordId, ref.sourceId);

    if (targetRec?.channel_type === 'private' && !deviceLocal) {
      throw plainError('NOT_FOUND', 'evidence not available on remote channel', { status: 'not_found', sourceId: ref.sourceId });
    }
    if (src.channel_type === 'private' && !deviceLocal) {
      throw plainError('NOT_FOUND', 'evidence not available on remote channel', { status: 'not_found', sourceId: ref.sourceId });
    }

    if (src.revision !== ref.revision) {
      throw memoryError(7, 'evidence citation is stale; re-search for current revision', {
        status: 'stale',
        sourceId: ref.sourceId,
        citedRevision: ref.revision,
        currentRevision: src.revision,
      }, 'EVIDENCE_STALE');
    }

    if (!targetRec || targetRec.retracted_at || targetRec.superseded_at) {
      throw plainError('NOT_FOUND', 'evidence record is no longer active', { status: 'not_found', recordId: ref.recordId });
    }

    const l1Chunks = this.db.prepare(`SELECT id, ordinal, start_offset, end_offset, text_cipher, record_id
      FROM source_chunks WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L1' AND retracted_at IS NULL
      ORDER BY ordinal`).all(ref.scopeId, ref.sourceId, src.revision);

    const targetIdx = l1Chunks.findIndex((c) => c.record_id === ref.recordId || c.ordinal === ref.ordinal);
    const decodeChunk = (c) => ({
      chunkId: c.id,
      ordinal: c.ordinal,
      recordId: c.record_id,
      start: c.start_offset,
      end: c.end_offset,
      text: this.dec(ref.scopeId, c.id, c.text_cipher),
    });

    const before = [];
    const after = [];
    if (targetIdx !== -1 && parsedCtx > 0) {
      const startIdx = Math.max(0, targetIdx - parsedCtx);
      for (let i = startIdx; i < targetIdx; i += 1) before.push(decodeChunk(l1Chunks[i]));
      const endIdx = Math.min(l1Chunks.length - 1, targetIdx + parsedCtx);
      for (let i = targetIdx + 1; i <= endIdx; i += 1) after.push(decodeChunk(l1Chunks[i]));
    }

    const text = this.dec(ref.scopeId, targetRec.id, targetRec.text_cipher);
    this.audit(ref.scopeId, principalId, 'evidence.open', ref.recordId, { sourceId: ref.sourceId, revision: src.revision, context: parsedCtx });

    return {
      status: 'resolved',
      handle,
      scopeId: ref.scopeId,
      sourceId: ref.sourceId,
      revision: src.revision,
      recordId: targetRec.id,
      ordinal: targetRec.ordinal,
      trustLevel: targetRec.trust_level,
      eventDate: targetRec.event_date ? ymd(targetRec.event_date, this.tzHours) : null,
      text,
      before,
      after,
    };
  },
};
