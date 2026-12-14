// Session capture (step 11): non-blocking hook → scrub <private> and secrets → event_id = sha256(...) → 5 MB spool
// → ingested as a source of kind 'session' through the same purity gate as every other source.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionCapture, createSpool } from '../ports/session_capture.js';
import { memoryError } from '../errors.js';

function textOf(payload) {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    for (const k of ['text', 'content', 'message', 'prompt', 'output']) if (typeof payload[k] === 'string') return payload[k];
    return JSON.stringify(payload);
  }
  return '';
}

export const captureMethods = {
  spoolFor(scopeId) {
    this.spools ||= new Map();
    if (!this.spools.has(scopeId)) {
      const base = this.spoolDir || (this.dbPath === ':memory:' ? mkdtempSync(join(tmpdir(), 'deepsea-spool-')) : `${this.dbPath}.spool`);
      this.spoolDir = base;
      const spool = createSpool({ dir: join(base, scopeId.replace(/[^A-Za-z0-9._-]/g, '_')) });
      this.spools.set(scopeId, { spool, capture: createSessionCapture({ spool, clock: () => this.now() }) });
    }
    return this.spools.get(scopeId);
  },

  /** Writes a hook event to the spool; never blocks the hook because of an ingest error. */
  captureHookEvent({ scopeId, type, sessionId, host, payload, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    const { capture } = this.spoolFor(scopeId);
    const rec = capture.capture({ type, sessionId, host, payload });
    return { eventId: rec.eventId, redacted: rec.redacted, spooled: true };
  },

  /** Drains the spool into sources. Events blocked by the purity gate are counted, not written. */
  ingestCaptured({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'rw');
    const { spool } = this.spoolFor(scopeId);
    let ingested = 0;
    let blocked = 0;
    let duplicate = 0;
    for (const ev of spool.drain()) {
      const content = textOf(ev.payload);
      try {
        const r = this.ingestSource({ scopeId, principalId, sourceId: ev.eventId, kind: 'session', content, revision: 1, eventDate: ev.capturedAt });
        if (r.status === 'duplicate') duplicate += 1;
        else ingested += 1;
      } catch (err) {
        if (err.code?.endsWith('-001') || err.code?.endsWith('-002') || err.code === 'INVALID_REQUEST') blocked += 1;
        else if (err.code?.endsWith('-007')) duplicate += 1;
        else throw err.code ? err : memoryError(5, 'capture ingest failed');
      }
    }
    return { ingested, blocked, duplicate };
  },
};
