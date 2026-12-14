// Image/video memory as text sources of kind `media`.
// The entry path only validates, hashes, writes an encrypted job and returns at once; heavy work (vision model, ffmpeg) runs in the background in processMediaJobs.
// Raw bytes stay binary-encrypted in media_items.pending_cipher (no base64 in the payload) until done or the job dies;
// the job payload keeps metadata only and afterwards just {mediaSha256, mime, size}.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomId } from '../crypto.js';
import { MemoryError, codeOf, invalid, memoryError, plainError } from '../errors.js';
import { assertNoSensitive, assertPure } from '../purity_gate.js';
import { checkId, toMs } from '../util.js';

const execFileAsync = promisify(execFile);
const ensuredDbs = new WeakSet();

export const MEDIA_ERRORS = Object.freeze({
  forbidden: 'E-media-person-memory-001',
  invalid: 'E-media-person-memory-002',
  tooLarge: 'E-media-person-memory-003',
  unavailable: 'E-media-person-memory-004',
  sensitive: 'E-media-person-memory-005',
  notFound: 'E-media-person-memory-006',
  disabled: 'E-media-person-memory-007',
});

export const MEDIA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS media_items (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, media_sha256_hmac TEXT NOT NULL, job_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','processing','done','failed')),
  source_id TEXT, error_code TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL, raw_cipher TEXT, pending_cipher BLOB,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, media_sha256_hmac));
CREATE INDEX IF NOT EXISTS media_items_job ON media_items (scope_id, job_id);
`;

// `fmt` = fixed demuxer for ffmpeg/ffprobe (never let the tool sniff the format of an untrusted file).
const MIME_SPECS = Object.freeze({
  'image/jpeg': { kind: 'image', ext: 'jpg' },
  'image/png': { kind: 'image', ext: 'png' },
  'image/webp': { kind: 'image', ext: 'webp' },
  'video/mp4': { kind: 'video', ext: 'mp4', fmt: 'mov' },
  'video/quicktime': { kind: 'video', ext: 'mov', fmt: 'mov' },
  'video/webm': { kind: 'video', ext: 'webm', fmt: 'matroska' },
});

const ISO_BOX_TYPES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free']);

/** The file header signature must match the declared mime (blocks files of another type from reaching ffmpeg). */
function matchesMagic(mime, b) {
  const at = (i, s) => b.length >= i + s.length && b.toString('latin1', i, i + s.length) === s;
  switch (mime) {
    case 'image/png': return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg': return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/webp': return at(0, 'RIFF') && at(8, 'WEBP');
    case 'video/mp4':
    case 'video/quicktime': return b.length >= 8 && ISO_BOX_TYPES.has(b.toString('latin1', 4, 8));
    case 'video/webm': return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    default: return false;
  }
}

const MEDIA_LEASE_MS = 15 * 60_000;
const MEDIA_JOB_BUDGET_MS = 14 * 60_000;
const MAX_TEXT_PART = 4000;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_MAX_BYTES = 10_485_760;

const positiveInt = (v, fallback, max) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
};

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_PART);

const stamp = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** Permanent failure of a media job: no retry, error code recorded in media_items. */
function permanent(code, message) {
  const err = new Error(message);
  err.mediaCode = code;
  return err;
}

const mediaInvalid = (field, message) => invalid(message || `invalid ${field}`, { field, code: MEDIA_ERRORS.invalid });

function unavailableError(jobId) {
  return new MemoryError({
    code: MEDIA_ERRORS.unavailable,
    name: 'MEDIA_READER_UNAVAILABLE',
    status: 503,
    retryable: true,
    message: 'media reader is not ready; the file is still queued',
    details: { status: 'queued', jobId },
  });
}

/** Classifies a processing error: transient (retry with backoff) or permanent (with an E-media-person-memory-NNN code). */
function classify(err) {
  if (err?.mediaCode) return { permanent: true, code: err.mediaCode };
  if (err instanceof MemoryError) {
    if (err.code === codeOf(1)) return { permanent: true, code: MEDIA_ERRORS.sensitive };
    if (err.code === codeOf(2)) return { permanent: true, code: MEDIA_ERRORS.invalid };
    if (err.code === codeOf(4) || err.code === codeOf(9) || err.code === codeOf(11) || err.errorName === 'UNAUTHORIZED' || err.errorName === 'ADMIN_REQUIRED') {
      return { permanent: true, code: MEDIA_ERRORS.forbidden };
    }
    if (err.retryable) return { permanent: false };
    return { permanent: true, code: MEDIA_ERRORS.invalid };
  }
  if (typeof err?.transient === 'boolean') return err.transient ? { permanent: false } : { permanent: true, code: MEDIA_ERRORS.invalid };
  const status = Number(err?.status);
  if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) return { permanent: true, code: MEDIA_ERRORS.invalid };
  return { permanent: false };
}

async function runTool(bin, args, timeoutMs) {
  try {
    return await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });
  } catch (err) {
    err.toolFailed = typeof err.code === 'number';
    throw err;
  }
}

function asDescription(res) {
  if (typeof res === 'string') return { description: oneLine(res), visibleText: '' };
  return { description: oneLine(res?.description), visibleText: oneLine(res?.visibleText) };
}

export const mediaMethods = {
  initMediaState(o = {}) {
    this.mediaClient = o.mediaClient ?? null;
    this.mediaCfg = {
      maxBytes: positiveInt(o.mediaMaxBytes, DEFAULT_MAX_BYTES, 200 * 1024 * 1024),
      maxSeconds: positiveInt(o.mediaMaxSeconds, 600, 86_400),
      maxFrames: positiveInt(o.mediaMaxFrames, 12, 60),
      ffmpegBin: o.ffmpegBin || 'ffmpeg',
      ffprobeBin: o.ffprobeBin || 'ffprobe',
      tmpDir: o.mediaTmpDir || tmpdir(),
      toolTimeoutMs: positiveInt(o.mediaToolTimeoutMs, 120_000, 600_000),
      enabled: o.mediaEnabled === undefined ? Boolean(o.mediaClient) : Boolean(o.mediaEnabled),
      storeRaw: Boolean(o.mediaStoreRaw),
    };
  },

  ensureMediaSchema() {
    if (ensuredDbs.has(this.db)) return;
    this.db.exec(MEDIA_SCHEMA_SQL);
    if (!this.db.prepare('PRAGMA table_info(media_items)').all().some((c) => c.name === 'pending_cipher')) {
      this.db.exec('ALTER TABLE media_items ADD COLUMN pending_cipher BLOB');
    }
    ensuredDbs.add(this.db);
  },

  /**
   * Whether to accept a large body for POST /media/ingest (called before reading the body): needs a media client, not a public token,
   * and if the scope is known (query) it needs write access + media enabled for that scope. Unknown scope: needs write access somewhere.
   */
  mediaIngestAllowed({ principalId, kind, scopeId } = {}) {
    if (!this.mediaReady() || kind === 'public' || typeof principalId !== 'string') return false;
    if (scopeId !== undefined) {
      try {
        this.acl(principalId, scopeId, 'rw');
      } catch {
        return false;
      }
      return Boolean(this.scopeSetting(scopeId, 'mediaEnabled'));
    }
    if (!this.mediaCfg.enabled) return false;
    return this.isOwner(principalId)
      || Boolean(this.db.prepare("SELECT 1 FROM scope_grants WHERE principal_id = ? AND mode IN ('rw','admin') LIMIT 1").get(principalId));
  },

  /** Separate body limit for POST /media/ingest: the base64 of the max file plus 64 KB for the rest. */
  mediaBodyLimit() {
    return Math.ceil((this.mediaCfg.maxBytes * 4) / 3) + 65_536;
  },

  mediaReady() {
    const c = this.mediaClient;
    return Boolean(c) && typeof c.describeImage === 'function' && c.canDescribe !== false;
  },

  mediaAcl(principalId, scopeId, need) {
    try {
      return this.acl(principalId, scopeId, need);
    } catch (err) {
      if (err instanceof MemoryError && (err.code === codeOf(4) || err.errorName === 'ADMIN_REQUIRED')) {
        err.details = { ...err.details, code: MEDIA_ERRORS.forbidden };
      }
      throw err;
    }
  },

  ingestMedia(args = {}) {
    const { scopeId, principalId, session, mime, dataBase64, caption, personKeys, eventDate } = args;
    this.mediaAcl(principalId, scopeId, 'rw');
    if (!this.scopeSetting(scopeId, 'mediaEnabled')) {
      throw memoryError(4, 'media memory is turned off for this scope', { scopeId, code: MEDIA_ERRORS.disabled });
    }
    this.assertSharedWrite(principalId, session);
    const cfg = this.mediaCfg;

    const normMime = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
    if (!Object.hasOwn(MIME_SPECS, normMime)) throw mediaInvalid('mime', 'mime must be one of image/jpeg, image/png, image/webp, video/mp4, video/quicktime, video/webm');
    if (typeof dataBase64 !== 'string' || !dataBase64) throw mediaInvalid('dataBase64', 'dataBase64 is required');
    if (caption !== undefined && caption !== null && (typeof caption !== 'string' || caption.length > 2000)) throw mediaInvalid('caption', 'caption must be a string of at most 2000 characters');
    let keys;
    if (personKeys !== undefined && personKeys !== null) {
      keys = this.checkPersonKeys(personKeys);
      try { assertNoSensitive(keys, 'personKeys'); } catch { throw mediaInvalid('personKeys', 'personKeys entries must not look like sensitive data'); }
    }
    if (eventDate !== undefined && eventDate !== null && eventDate !== '' && toMs(eventDate) === null) throw mediaInvalid('eventDate', 'eventDate must be a date or timestamp');
    let sourceId;
    if (args.sourceId !== undefined && args.sourceId !== null) {
      try { sourceId = checkId(args.sourceId, 'sourceId'); } catch { throw mediaInvalid('sourceId', 'sourceId must be a safe identifier'); }
    }

    const tooLarge = () => plainError('PAYLOAD_TOO_LARGE', 'media file is too large to remember', { code: MEDIA_ERRORS.tooLarge, limit: cfg.maxBytes });
    let b64 = dataBase64;
    if (b64.length > Math.ceil(cfg.maxBytes / 3) * 4 + 1024) throw tooLarge();
    if (/\s/.test(b64)) b64 = b64.replace(/\s+/g, '');
    if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) throw mediaInvalid('dataBase64', 'dataBase64 is not valid base64');
    const bytes = Buffer.from(b64, 'base64');
    if (!bytes.length) throw mediaInvalid('dataBase64', 'dataBase64 decodes to no data');
    if (bytes.length > cfg.maxBytes) throw tooLarge();
    if (!matchesMagic(normMime, bytes)) throw mediaInvalid('dataBase64', 'file content does not match the declared mime');

    this.ensureMediaSchema();
    this.assertBackpressure(scopeId);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const hmac = this.ik(`media|${scopeId}|${sha}`);
    const dupNow = this.liveMediaDuplicate(scopeId, hmac);
    if (dupNow) return { status: 'duplicate', jobId: dupNow.job_id, mediaSha256: sha, sourceId: dupNow.source_id ?? null };
    const itemId = randomId('med');
    const pendingCipher = this.encBytes(scopeId, itemId, bytes);
    const payload = {
      mediaSha256: sha,
      mime: normMime,
      size: bytes.length,
      principalId,
      caption: caption || undefined,
      personKeys: keys && keys.length ? keys : undefined,
      sourceId: sourceId ?? `media_${hmac}`,
      eventDate: eventDate === '' ? undefined : eventDate ?? undefined,
    };
    const out = this.tx(() => {
      const duplicate = this.liveMediaDuplicate(scopeId, hmac);
      if (duplicate) return { duplicate };
      this.db.prepare('DELETE FROM media_items WHERE scope_id = ? AND media_sha256_hmac = ?').run(scopeId, hmac);
      const jobId = this.enqueue('memory_queue', scopeId, 'media', payload);
      const t = this.now();
      this.db.prepare(`INSERT INTO media_items (id, scope_id, media_sha256_hmac, job_id, status, source_id, error_code, mime, size, pending_cipher, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', NULL, NULL, ?, ?, ?, ?, ?)`).run(itemId, scopeId, hmac, jobId, normMime, bytes.length, pendingCipher, t, t);
      return { jobId };
    });
    if (out.duplicate) {
      return { status: 'duplicate', jobId: out.duplicate.job_id, mediaSha256: sha, sourceId: out.duplicate.source_id ?? null };
    }
    return { jobId: out.jobId, mediaSha256: sha, status: 'queued' };
  },

  /** media_items rows still in effect for the same file: excludes failed jobs, or finished ones whose source was revoked/deleted. */
  liveMediaDuplicate(scopeId, hmac) {
    const existing = this.db.prepare('SELECT * FROM media_items WHERE scope_id = ? AND media_sha256_hmac = ?').get(scopeId, hmac);
    if (!existing || existing.status === 'failed') return null;
    if (existing.status === 'done' && existing.source_id) {
      const src = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, existing.source_id);
      if (!src || src.retracted_at) return null;
    }
    return existing;
  },

  mediaStatus(args = {}) {
    const { scopeId, principalId, jobId } = args;
    this.mediaAcl(principalId, scopeId, 'r');
    if (typeof jobId !== 'string' || !jobId) throw mediaInvalid('jobId', 'jobId is required');
    this.ensureMediaSchema();
    const row = this.db.prepare('SELECT * FROM media_items WHERE scope_id = ? AND job_id = ?').get(scopeId, jobId);
    if (!row) throw plainError('NOT_FOUND', 'media job not found in this scope', { code: MEDIA_ERRORS.notFound });
    if (row.status === 'queued' && (!this.mediaReady() || row.error_code === MEDIA_ERRORS.unavailable)) throw unavailableError(jobId);
    const out = { jobId, status: row.status };
    if (row.source_id) out.sourceId = row.source_id;
    if (row.error_code) out.errorCode = row.error_code;
    return out;
  },

  /** Leases at most `limit` media jobs (default 1) and processes them sequentially. Without a vision client, jobs stay in the queue. */
  async processMediaJobs({ limit = 1 } = {}) {
    this.ensureMediaSchema();
    const out = { ready: this.mediaReady(), processed: 0, done: 0, failed: 0, retried: 0 };
    if (!out.ready) return out;
    const n = positiveInt(limit, 1, 10);
    this.recoverLeases();
    const jobs = this.leaseJobs('memory_queue', { batch: n, kind: 'media' });
    for (const job of jobs) {
      this.extendMediaLease(job);
      const result = await this.runMediaJob(job);
      out.processed += 1;
      out[result] += 1;
    }
    return out;
  },

  setMediaItem(jobId, scopeId, fields) {
    const t = this.now();
    this.db.prepare(`UPDATE media_items SET status = ?, source_id = ?, error_code = ?, updated_at = ? WHERE scope_id = ? AND job_id = ?`)
      .run(fields.status, fields.sourceId ?? null, fields.errorCode ?? null, t, scopeId, jobId);
  },

  extendMediaLease(job) {
    this.db.prepare('UPDATE memory_queue SET lease_expires_at = ? WHERE id = ?').run(this.now() + MEDIA_LEASE_MS, job.id);
  },

  /** Removes pending bytes and sensitive metadata from the job: the payload keeps only {mediaSha256, mime, size}. */
  scrubMediaPayload(job, p) {
    const slim = { mediaSha256: p.mediaSha256, mime: p.mime, size: p.size };
    this.db.prepare('UPDATE memory_queue SET payload_cipher = ? WHERE id = ?').run(this.enc(job.scope_id, job.id, JSON.stringify(slim)), job.id);
    this.db.prepare('UPDATE media_items SET pending_cipher = NULL WHERE scope_id = ? AND job_id = ?').run(job.scope_id, job.id);
  },

  /** Owner disabled media for the scope: unfinished jobs are dropped, bytes and payload erased, status failed E-media-person-memory-007. */
  failPendingMedia(scopeId) {
    this.ensureMediaSchema();
    const jobs = this.db.prepare("SELECT * FROM memory_queue WHERE scope_id = ? AND kind = 'media' AND status IN ('pending','leased')").all(scopeId);
    for (const row of jobs) {
      const p = JSON.parse(this.dec(scopeId, row.id, row.payload_cipher));
      this.scrubMediaPayload(row, p);
      this.setMediaItem(row.id, scopeId, { status: 'failed', errorCode: MEDIA_ERRORS.disabled });
      this.db.prepare(`UPDATE memory_queue SET status = 'dead', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`)
        .run(MEDIA_ERRORS.disabled, this.now(), row.id);
    }
    return jobs.length;
  },

  /** Deletes all retained raw bytes of a scope (owner only). Called automatically when the owner turns off mediaStoreRaw. */
  purgeMediaRaw({ scopeId, principalId } = {}) {
    this.mediaAcl(principalId, scopeId, 'r');
    if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'only the owner can purge stored media', { scopeId, code: MEDIA_ERRORS.forbidden });
    }
    this.ensureMediaSchema();
    return this.tx(() => {
      const purged = this.db.prepare('UPDATE media_items SET raw_cipher = NULL, updated_at = ? WHERE scope_id = ? AND raw_cipher IS NOT NULL').run(this.now(), scopeId).changes;
      this.audit(scopeId, principalId, 'media.raw.purge', null, { purged });
      return { scopeId, purged };
    });
  },

  /** Called when a source is revoked or its retention expires: the raw bytes of that media must not silently remain. */
  purgeMediaRawBySource(scopeId, sourceId) {
    this.ensureMediaSchema();
    return this.db.prepare('UPDATE media_items SET raw_cipher = NULL, updated_at = ? WHERE scope_id = ? AND source_id = ? AND raw_cipher IS NOT NULL')
      .run(this.now(), scopeId, sourceId).changes;
  },

  /** Returns 'done' | 'failed' | 'retried'. */
  async runMediaJob(job) {
    const p = job.payload || {};
    this.setMediaItem(job.id, job.scope_id, { status: 'processing' });
    try {
      if (!this.scopeSetting(job.scope_id, 'mediaEnabled')) throw permanent(MEDIA_ERRORS.disabled, 'media memory was turned off for this scope');
      const item = this.db.prepare('SELECT id, pending_cipher FROM media_items WHERE scope_id = ? AND job_id = ?').get(job.scope_id, job.id);
      const spec = MIME_SPECS[p.mime];
      if (!item?.pending_cipher || !spec) throw permanent(MEDIA_ERRORS.invalid, 'media bytes are no longer available');
      const bytes = this.decBytes(job.scope_id, item.id, item.pending_cipher);
      const ctx = { job, deadline: this.now() + MEDIA_JOB_BUDGET_MS };
      const read = spec.kind === 'image'
        ? await this.readImageMedia({ bytes, mime: p.mime, caption: p.caption })
        : await this.readVideoMedia({ bytes, ext: spec.ext, fmt: spec.fmt, caption: p.caption, ctx });
      assertPure(read.content);
      if (!this.scopeSetting(job.scope_id, 'mediaEnabled')) throw permanent(MEDIA_ERRORS.disabled, 'media memory was turned off for this scope');
      // base64url instead of hex: a 64-char hex string has ~1.5% chance of matching the purity gate's phone/card patterns.
      const meta = {
        mediaSha256: Buffer.from(p.mediaSha256, 'hex').toString('base64url'),
        mime: p.mime,
        durationSec: read.durationSec,
        frames: read.frames,
        personKeys: p.personKeys ?? [],
      };
      const res = this.ingestSource({
        scopeId: job.scope_id,
        principalId: p.principalId,
        kind: 'media',
        content: read.content,
        meta,
        sourceId: p.sourceId,
        eventDate: p.eventDate,
        personKeys: p.personKeys,
      });
      const sourceId = res.sourceId ?? p.sourceId;
      this.completeJob('memory_queue', job, 'media', () => {
        this.setMediaItem(job.id, job.scope_id, { status: 'done', sourceId });
        if (this.scopeSetting(job.scope_id, 'mediaStoreRaw')) {
          // Only when the scope owner enables it: keep the AES-256-GCM-encrypted byte block, AAD scopeId|mediaItemId (erased via purgeMediaRaw).
          this.db.prepare('UPDATE media_items SET raw_cipher = pending_cipher WHERE scope_id = ? AND job_id = ?').run(job.scope_id, job.id);
        }
        this.scrubMediaPayload(job, p);
      });
      return 'done';
    } catch (err) {
      const verdict = classify(err);
      if (verdict.permanent) {
        // Permanent failure: the job is done (no retry), media_items keeps the error code, bytes are erased from the payload.
        this.completeJob('memory_queue', job, 'media-failed', () => {
          this.setMediaItem(job.id, job.scope_id, { status: 'failed', errorCode: verdict.code });
          this.scrubMediaPayload(job, p);
        });
        this.db.prepare('UPDATE memory_queue SET last_error = ? WHERE id = ?').run(verdict.code, job.id);
        return 'failed';
      }
      // Retries exhausted (dead): bytes and payload must be erased within the same transaction, leaving no sensitive data behind.
      const dead = this.tx(() => {
        const res = this.failJob('memory_queue', job, err);
        if (res.dead) {
          this.scrubMediaPayload(job, p);
          this.setMediaItem(job.id, job.scope_id, { status: 'failed', errorCode: MEDIA_ERRORS.unavailable });
        } else {
          this.setMediaItem(job.id, job.scope_id, { status: 'queued', errorCode: MEDIA_ERRORS.unavailable });
        }
        return res.dead;
      });
      return dead ? 'failed' : 'retried';
    }
  },

  async readImageMedia({ bytes, mime, caption }) {
    const d = asDescription(await this.mediaClient.describeImage({ mime, bytes, hint: caption || '' }));
    const lines = [];
    if (d.description) lines.push(`Image: ${d.description}`);
    if (d.visibleText) lines.push(`Visible text: ${d.visibleText}`);
    if (caption) lines.push(`Caption: ${oneLine(caption)}`);
    return { content: lines.join('\n'), frames: 1, durationSec: null };
  },

  async probeDuration(file, fmt) {
    let stdout;
    try {
      ({ stdout } = await runTool(this.mediaCfg.ffprobeBin, ['-v', 'error', '-protocol_whitelist', 'file', '-f', fmt, '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], this.mediaCfg.toolTimeoutMs));
    } catch (err) {
      if (err.toolFailed) throw permanent(MEDIA_ERRORS.invalid, 'video could not be read');
      throw err;
    }
    const sec = Number.parseFloat(String(stdout).trim());
    if (!Number.isFinite(sec) || sec <= 0) throw permanent(MEDIA_ERRORS.invalid, 'video has no readable duration');
    if (sec > this.mediaCfg.maxSeconds) throw permanent(MEDIA_ERRORS.tooLarge, 'video is too long to remember');
    return sec;
  },

  /** Video: ffprobe gets the duration, ffmpeg cuts evenly spaced frames + extracts audio, a private temp dir per job removed in finally. */
  async readVideoMedia({ bytes, ext, fmt, caption, ctx }) {
    const cfg = this.mediaCfg;
    // Each step: extend the lease and bound the total job time (< lease) so it is not reclaimed mid-run and then run twice.
    const step = () => {
      if (!ctx) return;
      if (this.now() > ctx.deadline) throw permanent(MEDIA_ERRORS.tooLarge, 'video took too long to read');
      this.extendMediaLease(ctx.job);
    };
    const inFmt = ['-protocol_whitelist', 'file', '-f', fmt];
    const dir = await mkdtemp(join(cfg.tmpDir, 'deepsea-media-'));
    try {
      const input = join(dir, `input.${ext}`);
      await writeFile(input, bytes);
      step();
      const durationSec = await this.probeDuration(input, fmt);
      const frames = Math.min(cfg.maxFrames, Math.max(1, Math.ceil(durationSec / 10)));
      const lines = [];
      if (caption) lines.push(`Caption: ${oneLine(caption)}`);
      let extracted = 0;
      for (let i = 0; i < frames; i += 1) {
        const at = (durationSec * i) / frames;
        const out = join(dir, `frame_${i}.jpg`);
        try {
          step();
          await runTool(cfg.ffmpegBin, ['-v', 'error', ...inFmt, '-ss', at.toFixed(3), '-i', input, '-frames:v', '1', '-q:v', '3', '-y', out], cfg.toolTimeoutMs);
        } catch (err) {
          if (err.toolFailed) continue;
          throw err;
        }
        extracted += 1;
        step();
        const d = asDescription(await this.mediaClient.describeImage({ mime: 'image/jpeg', bytes: await readFile(out), hint: `Frame at [${stamp(at)}] of a video` }));
        const text = d.visibleText ? `${d.description} (${d.visibleText})`.trim() : d.description;
        if (text) lines.push(`[${stamp(at)}] ${text}`);
      }
      if (!extracted) throw permanent(MEDIA_ERRORS.invalid, 'no frames could be read from the video');
      const client = this.mediaClient;
      if (typeof client.transcribe === 'function' && client.canTranscribe !== false) {
        const wav = join(dir, 'audio.wav');
        let hasAudio = true;
        try {
          step();
          await runTool(cfg.ffmpegBin, ['-v', 'error', ...inFmt, '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', '-y', wav], cfg.toolTimeoutMs);
        } catch (err) {
          if (!err.toolFailed) throw err;
          hasAudio = false;
        }
        if (hasAudio) {
          step();
          const res = await client.transcribe({ bytes: await readFile(wav), mime: 'audio/wav' });
          const speech = oneLine(typeof res === 'string' ? res : res?.text);
          if (speech) lines.push(`Speech: ${speech}`);
        }
      }
      return { content: lines.join('\n'), frames: extracted, durationSec };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },

  /** Background loop for `serve`: processes media jobs every `intervalMs`, without overlapping runs. */
  startMediaWorker({ intervalMs = 5000, log } = {}) {
    let inflight = null;
    let stopped = false;
    const emit = typeof log === 'function' ? log : null;
    const timer = setInterval(() => {
      if (inflight || stopped) return;
      inflight = this.processMediaJobs()
        .then((r) => { if (r.processed) emit?.({ event: 'media', ok: true, ...r }); })
        .catch((err) => { emit?.({ event: 'media', ok: false, error: err?.message ?? String(err) }); })
        .finally(() => { inflight = null; });
    }, intervalMs);
    timer.unref?.();
    return {
      stop() {
        stopped = true;
        clearInterval(timer);
        return inflight ?? Promise.resolve();
      },
    };
  },
};
