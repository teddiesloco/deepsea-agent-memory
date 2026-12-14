// Portions derived from third-party code under the Apache-2.0 licence. Copyright (c) 2026 Rohit Ghumare. See THIRD_PARTY_NOTICES.md.
// Modified: rewritten in pure ESM (stdlib only) merging event ID derivation, bounded spooling, privacy redaction, and capture filtering.

/**
 * session_capture — ESM port of the session event capture hook (see THIRD_PARTY_NOTICES.md).
 *
 * The four components are merged into one pure module, stdlib only:
 *
 *  1. Event IDs        → `EVENT_ID_RE`, `isValidEventId`, `stableStringify`,
 *                        `hasHostIdentity`, `deriveEventId`. Immutable event id:
 *                        the same (hookType, sessionId, host, content) always yields the same string.
 *                        A host with a stable id (tool_use_id, message_id, ...) gets the id
 *                        `evh_<32hex>`; without one the whole content is hashed, giving `evc_<32hex>`.
 *  2. Offline spool    → `createSpool`: JSONL offline buffer, default ceiling 5 MB,
 *                        when full the oldest record is evicted (FIFO), `drain()` returns in
 *                        chronological order and clears the buffer.
 *  3. Privacy guards   → `redactSecrets`, `stripPrivateBlocks`: redact secrets/Vietnamese
 *                        identifiers and strip `<private>...</private>` blocks.
 *  4. Capture pipeline → `createSessionCapture`: checks `type`, strips private + redacts
 *                        secrets across the whole payload, derives `eventId`, writes the spool.
 *
 * Invariants:
 *  - Same input → same `eventId` (independent of the clock).
 *  - A payload containing `<private>` never enters the spool; secrets are redacted before entering the spool.
 *  - An unknown `type` throws `RangeError`.
 *  - `size()` never exceeds `maxBytes` after any `append`.
 *
 * Intentional differences from the original: the original uses a lock file + child process to drain over HTTP;
 * this module is purely in-memory/local-disk, single-process, no network. `fs` is injected
 * so tests need no real disk, but the default is still the real `node:fs`.
 *
 * Stdlib only: node:crypto, node:fs, node:path. No external libraries, no network.
 */

import { createHash } from 'node:crypto';
import * as realFs from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Event IDs
// ---------------------------------------------------------------------------

/** Valid event id: 8..128 characters, starting with a letter/digit. */
export const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;

/** Fields a host uses to identify an event itself. */
const HOST_ID_FIELDS = [
  'event_id',
  'eventId',
  'tool_use_id',
  'toolUseId',
  'tool_call_id',
  'toolCallId',
  'call_id',
  'callId',
  'prompt_id',
  'promptId',
  'message_id',
  'messageId',
];

/** Host time fields; used as an anchor when the host has no id. */
const HOST_TIME_FIELDS = ['timestamp', 'ts', 'created_at', 'createdAt', 'event_time'];

/** The four hook kinds allowed for capture. */
export const HOOK_TYPES = Object.freeze([
  'session_start',
  'tool_result',
  'pre_compact',
  'session_end',
]);

/**
 * Checks whether a value is a valid event id.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidEventId(value) {
  return typeof value === 'string' && EVENT_ID_RE.test(value);
}

/**
 * Stable JSON: object keys sorted ascending, `undefined` keys dropped,
 * arrays keep their order (`undefined` elements become `null` as in the original).
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/**
 * Takes the first scalar value present in the field list.
 * @param {Record<string, unknown>} host
 * @param {string[]} fields
 * @returns {string | undefined}
 */
function hostScalar(host, fields) {
  for (const field of fields) {
    const value = host[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/**
 * sha256 of the parts joined with a NUL character, cut to the first 32 hex — same as the original.
 * @param {string[]} parts
 * @returns {string}
 */
function digest(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

/**
 * Whether the host can identify itself (has an id or a timestamp).
 * @param {Record<string, unknown> | null | undefined} host
 * @returns {boolean}
 */
export function hasHostIdentity(host) {
  const source = host && typeof host === 'object' ? host : {};
  return hostScalar(source, HOST_ID_FIELDS) !== undefined || hostScalar(source, HOST_TIME_FIELDS) !== undefined;
}

/**
 * Derives the immutable event id.
 *
 * - Host with an id → `evh_` + sha256('host'|sessionId|hookType|hostId) cut to 32 hex.
 * - Host without an id → `evc_` + sha256('content'|sessionId|hookType|hostTime|stableStringify(content)).
 *
 * @param {string} hookType
 * @param {string} sessionId
 * @param {Record<string, unknown> | null | undefined} host
 * @param {unknown} content
 * @returns {string}
 */
export function deriveEventId(hookType, sessionId, host, content) {
  const source = host && typeof host === 'object' ? host : {};
  const hostId = hostScalar(source, HOST_ID_FIELDS);
  if (hostId) return `evh_${digest(['host', sessionId, hookType, hostId])}`;
  const hostTime = hostScalar(source, HOST_TIME_FIELDS) ?? '';
  return `evc_${digest(['content', sessionId, hookType, hostTime, stableStringify(content)])}`;
}

// ---------------------------------------------------------------------------
// Privacy and redaction
// ---------------------------------------------------------------------------

/** Opening tag `<private ...>` or closing tag `</private>`; case-insensitive. */
const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)[^>]*>|<\/private\s*>/gi;

/**
 * Drops everything inside `<private>...</private>`, including multi-line.
 * A block with no closing tag drops the rest of the text.
 *
 * @param {string} text
 * @returns {{ text: string, removed: number }} `removed` is the number of blocks dropped.
 */
export function stripPrivateBlocks(text) {
  if (typeof text !== 'string') throw new TypeError('stripPrivateBlocks requires a string');
  if (!text) return { text: '', removed: 0 };

  let out = '';
  let cursor = 0;
  let depth = 0;
  let removed = 0;
  const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, 'gi');

  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const closing = match[0].startsWith('</');
    if (depth === 0) {
      // Stray closing tag at level 0: ignore, keep the text as-is.
      if (closing) continue;
      out += text.slice(cursor, match.index);
      depth = 1;
    } else if (closing) {
      depth -= 1;
      if (depth === 0) {
        removed += 1;
        cursor = match.index + match[0].length;
      }
    } else {
      depth += 1;
    }
  }

  if (depth > 0) {
    // Unclosed block: drop the whole tail.
    removed += 1;
    return { text: out, removed };
  }
  return { text: out + text.slice(cursor), removed };
}

/**
 * Secret redaction rule table, run in order. Each element:
 * `{ label, re, to }`, `to` may contain `$1` to keep the capture group.
 * Order matters: private key / URL credential / Bearer / `password=` run first
 * so the numeric rules (phone, national ID, account) do not eat their identifying part.
 */
const SECRET_RULES = [
  {
    label: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    to: '[REDACTED_SECRET]',
  },
  {
    label: 'url-credentials',
    re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi,
    to: '$1[REDACTED_SECRET]@',
  },
  {
    label: 'bearer',
    re: /Bearer\s+[A-Za-z0-9._\-+/=]{8,}/g,
    to: 'Bearer [REDACTED_SECRET]',
  },
  {
    label: 'assigned-secret',
    re: /((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|credential|authorization)\s*[=:]\s*)["'`]?[^\s"'`&;,]{4,}["'`]?/gi,
    to: '$1[REDACTED_SECRET]',
  },
  {
    label: 'openai-key',
    re: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{16,}/g,
    to: '[REDACTED_SECRET]',
  },
  {
    label: 'github-token',
    re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    to: '[REDACTED_SECRET]',
  },
  {
    label: 'aws-access-key',
    re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    to: '[REDACTED_SECRET]',
  },
  {
    label: 'jwt',
    re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    to: '[REDACTED_SECRET]',
  },
  {
    label: 'vn-phone',
    re: /(?<![\d+])(?:\+84|0)(?:3|5|7|8|9)\d{8}(?!\d)/g,
    to: '[REDACTED_PHONE]',
  },
  {
    label: 'vn-cccd',
    re: /(?<!\d)\d{12}(?!\d)/g,
    to: '[REDACTED_ID]',
  },
  {
    label: 'bank-account',
    re: /(?<![\d.\-/])\d{8,16}(?![\d.\-/])/g,
    to: '[REDACTED_ACCOUNT]',
  },
];

/**
 * Replaces and counts the matches of one rule.
 * @param {string} input
 * @param {{ re: RegExp, to: string }} rule
 * @returns {{ text: string, count: number }}
 */
function applyRule(input, rule) {
  let count = 0;
  const text = input.replace(rule.re, (...args) => {
    count += 1;
    const groups = args.slice(1, -2);
    return rule.to.replace(/\$(\d)/g, (_whole, index) => groups[Number(index) - 1] ?? '');
  });
  return { text, count };
}

/**
 * Redacts secrets and sensitive identifiers in a string.
 *
 * Che: `sk-...`, `ghp_...`, `AKIA...`, `Bearer <token>`, `password=...`,
 * 10-digit Vietnamese phone numbers, 12-digit national IDs, 8–16-digit account numbers.
 *
 * @param {string} text
 * @returns {{ text: string, redacted: number }} `redacted` is the total number of redactions.
 */
export function redactSecrets(text) {
  if (typeof text !== 'string') throw new TypeError('redactSecrets requires a string');
  let current = text;
  let redacted = 0;
  for (const rule of SECRET_RULES) {
    const result = applyRule(current, rule);
    current = result.text;
    redacted += result.count;
  }
  return { text: current, redacted };
}

/**
 * Strips private then redacts secrets in a string.
 * @param {string} text
 * @returns {{ text: string, removed: number, redacted: number }}
 */
export function scrubText(text) {
  const stripped = stripPrivateBlocks(text);
  const secrets = redactSecrets(stripped.text);
  return { text: secrets.text, removed: stripped.removed, redacted: secrets.redacted };
}

// ---------------------------------------------------------------------------
// Offline spool
// ---------------------------------------------------------------------------

/** Default ceiling of the offline buffer: 5 MB. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** Default buffer file name in `dir`. */
const SPOOL_FILE_NAME = 'session-capture.jsonl';
/** fs functions that must be present (real or fake). */
const REQUIRED_FS = ['mkdirSync', 'readFileSync', 'writeFileSync', 'renameSync'];

/**
 * JSONL offline buffer, FIFO by bytes.
 *
 * Each record is one JSON line. When total bytes exceed `maxBytes`, the oldest record
 * is evicted first. A single record larger than `maxBytes` is rejected (`dropped: 'too-large'`).
 *
 * @param {object} [options]
 * @param {string} options.dir Directory holding the buffer file (required).
 * @param {number} [options.maxBytes=5242880] Byte ceiling.
 * @param {object} [options.fs=node:fs] fs module; may be an in-memory fake fs.
 * @param {string} [options.file] Buffer file name, default `session-capture.jsonl`.
 * @returns {{ append: (event: object) => {spooled: boolean, bytes: number, evicted: number, dropped?: string}, drain: () => object[], size: () => number, path: string, maxBytes: number }}
 */
export function createSpool({ dir, maxBytes = DEFAULT_MAX_BYTES, fs = realFs, file = SPOOL_FILE_NAME } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) throw new TypeError('createSpool requires dir to be a non-empty string');
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError('createSpool: maxBytes must be a positive number');
  }
  for (const name of REQUIRED_FS) {
    if (typeof fs?.[name] !== 'function') throw new TypeError(`createSpool: fs is missing ${name}()`);
  }

  const filePath = join(dir, file);
  const writeTmpPath = `${filePath}.tmp`;
  const canAppend = typeof fs.appendFileSync === 'function';
  /** @type {{ line: string, bytes: number }[]} */
  const entries = [];
  let bytes = 0;

  /** Re-reads the buffer file if present; corrupt lines are skipped. */
  function load() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') return;
      return;
    }
    if (typeof raw !== 'string' || !raw) return;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      const normalized = `${JSON.stringify(record)}\n`;
      const size = Buffer.byteLength(normalized);
      entries.push({ line: normalized, bytes: size });
      bytes += size;
    }
    let trimmed = false;
    while (entries.length > 0 && bytes > maxBytes) {
      bytes -= entries.shift().bytes;
      trimmed = true;
    }
    if (trimmed) rewrite();
  }

  /** Rewrites the whole buffer via a temp file then rename (atomic within the same directory). */
  function rewrite() {
    fs.mkdirSync(dir, { recursive: true });
    const body = entries.map((entry) => entry.line).join('');
    fs.writeFileSync(writeTmpPath, body, 'utf8');
    fs.renameSync(writeTmpPath, filePath);
  }

  load();

  return {
    path: filePath,
    maxBytes,

    /**
     * Appends an event to the buffer; evicts the oldest record if the byte ceiling is exceeded.
     * @param {object} event
     */
    append(event) {
      if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        throw new TypeError('spool.append requires an object');
      }
      const line = `${JSON.stringify(event)}\n`;
      const lineBytes = Buffer.byteLength(line);
      if (lineBytes > maxBytes) {
        return { spooled: false, bytes: lineBytes, evicted: 0, dropped: 'too-large' };
      }
      let evicted = 0;
      while (entries.length > 0 && bytes + lineBytes > maxBytes) {
        bytes -= entries.shift().bytes;
        evicted += 1;
      }
      entries.push({ line, bytes: lineBytes });
      bytes += lineBytes;
      if (evicted === 0 && canAppend) {
        // Fast path: append only, do not rewrite the whole file.
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(filePath, line, 'utf8');
      } else {
        rewrite();
      }
      return { spooled: true, bytes: lineBytes, evicted };
    },

    /**
     * Takes every record in chronological order (old → new) then empties the buffer.
     * @returns {object[]}
     */
    drain() {
      const records = entries.map((entry) => JSON.parse(entry.line));
      entries.length = 0;
      bytes = 0;
      rewrite();
      return records;
    },

    /** Total bytes currently in the buffer. */
    size() {
      return bytes;
    },
  };
}

// ---------------------------------------------------------------------------
// Capture pipeline
// ---------------------------------------------------------------------------

/**
 * Strips private + redacts secrets recursively over the payload.
 * Only descends into arrays and plain objects (prototype is Object.prototype or null),
 * same as the original `scrubRecord`.
 *
 * @param {unknown} value
 * @param {{ secrets: number, blocks: number }} tally
 * @returns {unknown}
 */
function sanitizeValue(value, tally) {
  if (typeof value === 'string') {
    const scrubbed = scrubText(value);
    tally.secrets += scrubbed.redacted;
    tally.blocks += scrubbed.removed;
    return scrubbed.text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, tally));
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const cleanKey = sanitizeValue(key, tally);
      out[cleanKey] = sanitizeValue(item, tally);
    }
    return out;
  }
  return value;
}

/**
 * Session event collector: checks `type`, sanitizes the payload, derives `eventId`, writes the spool.
 *
 * @param {object} options
 * @param {{ append: (event: object) => unknown }} options.spool Target buffer.
 * @param {() => number} [options.clock=Date.now] Millisecond clock (injected for tests).
 * @returns {{ capture: (request: {type: string, sessionId: string, host?: object|null, payload?: unknown}) => {eventId: string, type: string, sessionId: string, capturedAt: string, payload: unknown, redacted: number} }}
 */
export function createSessionCapture({ spool, clock = Date.now } = {}) {
  if (!spool || typeof spool.append !== 'function') {
    throw new TypeError('createSessionCapture requires a spool with append()');
  }
  if (typeof clock !== 'function') throw new TypeError('createSessionCapture: clock must be a function');

  return {
    /**
     * Captures an event.
     * @param {{ type: string, sessionId: string, host?: Record<string, unknown> | null, payload?: unknown }} request
     */
    capture(request) {
      const { type, sessionId, host = null, payload = null } = request ?? {};
      if (!HOOK_TYPES.includes(type)) {
        throw new RangeError(`invalid hook type: ${JSON.stringify(type)}`);
      }
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new TypeError('sessionId must be a non-empty string');
      }

      const tally = { secrets: 0, blocks: 0 };
      const cleanPayload = sanitizeValue(payload, tally);
      const capturedAt = new Date(clock()).toISOString();
      const eventId = deriveEventId(type, sessionId, host, cleanPayload);

      const record = {
        eventId,
        type,
        sessionId,
        capturedAt,
        payload: cleanPayload,
        redacted: tally.secrets + tally.blocks,
      };
      spool.append(record);
      return record;
    },
  };
}
