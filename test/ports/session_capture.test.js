// Behavior tests for session_capture.js (event IDs, privacy redaction, and FIFO spool).
// Run: node --test test/ports/session_capture.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EVENT_ID_RE,
  HOOK_TYPES,
  createSessionCapture,
  createSpool,
  deriveEventId,
  hasHostIdentity,
  isValidEventId,
  redactSecrets,
  stableStringify,
  stripPrivateBlocks,
} from '../../src/ports/session_capture.js';

// ---------------------------------------------------------------------------
// Test utilities
// ---------------------------------------------------------------------------

/**
 * In-memory fake fs: enough of the API that createSpool uses, never touches the real disk.
 * `writeFileSync` overwrites; the append branch uses `appendFileSync`.
 */
function makeMemFs() {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  return {
    files,
    dirs,
    existsSync: (path) => files.has(path) || dirs.has(path),
    mkdirSync: (path) => {
      dirs.add(path);
      return path;
    },
    readFileSync: (path) => {
      if (!files.has(path)) {
        const err = new Error(`ENOENT: ${path}`);
        err.code = 'ENOENT';
        throw err;
      }
      return files.get(path);
    },
    writeFileSync: (path, data) => {
      files.set(path, String(data));
    },
    appendFileSync: (path, data) => {
      files.set(path, `${files.get(path) ?? ''}${String(data)}`);
    },
    renameSync: (from, to) => {
      if (!files.has(from)) {
        const err = new Error(`ENOENT: ${from}`);
        err.code = 'ENOENT';
        throw err;
      }
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}

/** First 32 hex of sha256(join('\u0000')) — built independently for cross-checking. */
function digest32(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

const T0 = 1_760_000_000_000;

/** Fake millisecond clock: a function returning ms, with `set`/`add` to control it. */
function makeClock(start = T0) {
  let value = start;
  const clock = () => value;
  clock.set = (next) => {
    value = next;
  };
  clock.add = (ms) => {
    value += ms;
  };
  return clock;
}

// ---------------------------------------------------------------------------
// event-id
// ---------------------------------------------------------------------------

test('deriveEventId produces a stable evh_ id when the host has an id', () => {
  const first = deriveEventId('tool_result', 's1', { tool_use_id: 't1' }, null);
  const second = deriveEventId('tool_result', 's1', { tool_use_id: 't1' }, null);
  assert.match(first, /^evh_[0-9a-f]{32}$/);
  assert.equal(first, second, 'the same input must yield the same id');
  const expected = `evh_${digest32(['host', 's1', 'tool_result', 't1'])}`;
  assert.equal(first, expected, 'must match sha256(join NUL) cut to 32 hex');
  assert.equal(first.length, 4 + 32);
  assert.ok(isValidEventId(first));
});

test('deriveEventId falls back to an evc_ id when the host has no id', () => {
  const none = deriveEventId('session_start', 's1', null, { a: 1 });
  assert.match(none, /^evc_[0-9a-f]{32}$/);
  assert.equal(none, deriveEventId('session_start', 's1', null, { a: 1 }));
  assert.notEqual(none, deriveEventId('session_start', 's1', null, { a: 2 }), 'changed content changes the id');
  const expected = `evc_${digest32(['content', 's1', 'session_start', '', stableStringify({ a: 1 })])}`;
  assert.equal(none, expected);
  assert.equal(hasHostIdentity({ tool_use_id: 't1' }), true);
  assert.equal(hasHostIdentity({}), false);
  assert.equal(hasHostIdentity(null), false);
});

test('stableStringify sorts keys, drops undefined, keeps array order', () => {
  assert.equal(stableStringify({ b: 1, a: undefined, c: [3, 1, 2] }), '{"b":1,"c":[3,1,2]}');
  assert.equal(stableStringify([1, undefined, 3]), '[1,null,3]');
  assert.equal(stableStringify(undefined), 'null');
  assert.equal(stableStringify({ z: { y: 2, x: 1 }, a: 'q' }), '{"a":"q","z":{"x":1,"y":2}}');
});

test('isValidEventId accepts a well-formed id and rejects a malformed one', () => {
  assert.ok(EVENT_ID_RE.test('evh_0123456789abcdef0123456789abcdef'));
  assert.equal(isValidEventId('evh_0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidEventId('short'), false);
  assert.equal(isValidEventId('có dấu cách trong mã'), false);
  assert.equal(isValidEventId(''), false);
  assert.equal(isValidEventId(null), false);
  assert.equal(isValidEventId(12345678), false);
});

test('HOOK_TYPES are exactly the four hook kinds of the original', () => {
  assert.deepEqual([...HOOK_TYPES], ['session_start', 'tool_result', 'pre_compact', 'session_end']);
});

// ---------------------------------------------------------------------------
// privacy
// ---------------------------------------------------------------------------

test('redactSecrets redacts an sk- token and a phone number, redacted === 2', () => {
  const out = redactSecrets('mã: sk-abcdefghijklmnopqrstuv và hotline 0912345678 nhé');
  assert.equal(out.redacted, 2);
  assert.ok(!out.text.includes('sk-abcdefghijklmnopqrstuv'), 'the token must be redacted');
  assert.ok(!out.text.includes('0912345678'), 'the phone number must be redacted');
  assert.ok(out.text.includes('[REDACTED_SECRET]'));
  assert.ok(out.text.includes('[REDACTED_PHONE]'));
});

test('redactSecrets redacts ghp_, AKIA, Bearer, password= and an account number', () => {
  const ghp = `ghp_${'a'.repeat(36)}`;
  const aws = 'AKIAIOSFODNN7EXAMPLE';
  const out = redactSecrets(`token ${ghp} aws ${aws} header Bearer abcdefghijklmnop password=hunter2pass stk 12345678901`);
  assert.equal(out.redacted, 5);
  for (const raw of [ghp, aws, 'abcdefghijklmnop', 'hunter2pass', '12345678901']) {
    assert.ok(!out.text.includes(raw), `must redact: ${raw}`);
  }
  assert.ok(out.text.includes('Bearer [REDACTED_SECRET]'));
  assert.ok(out.text.includes('password=[REDACTED_SECRET]'));
});

test('stripPrivateBlocks drops private blocks and counts them', () => {
  const one = stripPrivateBlocks('a<private>x</private>b');
  assert.equal(one.text, 'ab');
  assert.equal(one.removed, 1);

  const multi = stripPrivateBlocks('trước\n<private>\ndòng 1\ndòng 2\n</private>\nsau');
  assert.equal(multi.text, 'trước\n\nsau');
  assert.equal(multi.removed, 1);

  const two = stripPrivateBlocks('<private>1</private>giữa<private>2</private>');
  assert.equal(two.text, 'giữa');
  assert.equal(two.removed, 2);

  assert.deepEqual(stripPrivateBlocks('không có gì'), { text: 'không có gì', removed: 0 });
  const open = stripPrivateBlocks('giữ<private>phần bí mật');
  assert.equal(open.text, 'giữ');
  assert.equal(open.removed, 1);
});

// ---------------------------------------------------------------------------
// spool
// ---------------------------------------------------------------------------

test('FIFO spool keeps size under maxBytes and drains in chronological order', () => {
  const fs = makeMemFs();
  const spool = createSpool({ dir: '/gia/spool', maxBytes: 200, fs });
  assert.equal(spool.maxBytes, 200);

  for (let i = 1; i <= 5; i += 1) {
    const result = spool.append({ eventId: `evt-000${i}`, type: 'session_start', at: i, note: 'x'.repeat(10) });
    assert.equal(result.spooled, true);
    assert.ok(spool.size() <= 200, `size() must be <= 200, got ${spool.size()}`);
  }

  const drained = spool.drain();
  assert.ok(drained.length < 5, 'old records must be evicted');
  assert.ok(drained.length >= 1);
  const stamps = drained.map((record) => record.at);
  assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), 'drain returns in chronological order');
  assert.equal(stamps.at(-1), 5, 'the newest record is always kept');
  assert.ok(!stamps.includes(1), 'the oldest record is evicted first');
  assert.equal(spool.size(), 0);
  assert.equal(spool.drain().length, 0, 'a second drain is empty');
});

test('spool rejects a record larger than the byte ceiling', () => {
  const fs = makeMemFs();
  const spool = createSpool({ dir: '/gia/spool', maxBytes: 64, fs });
  const result = spool.append({ eventId: 'evt-lon', body: 'y'.repeat(200) });
  assert.equal(result.spooled, false);
  assert.equal(result.dropped, 'too-large');
  assert.equal(spool.size(), 0);
});

test('spool works with the real fs in os.tmpdir()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsc-'));
  try {
    const spool = createSpool({ dir });
    assert.equal(spool.maxBytes, 5 * 1024 * 1024);
    spool.append({ eventId: 'evt-a', at: 1 });
    spool.append({ eventId: 'evt-b', at: 2 });
    assert.ok(spool.size() > 0);
    assert.ok(existsSync(spool.path));
    assert.equal(readFileSync(spool.path, 'utf8').trim().split('\n').length, 2);

    const drained = spool.drain();
    assert.deepEqual(drained.map((record) => record.eventId), ['evt-a', 'evt-b']);
    assert.equal(spool.size(), 0);
    assert.equal(readFileSync(spool.path, 'utf8'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spool re-reads the old file when reopened on the same directory', () => {
  const fs = makeMemFs();
  const first = createSpool({ dir: '/gia/spool', maxBytes: 4096, fs });
  first.append({ eventId: 'evt-cu', at: 1 });
  const second = createSpool({ dir: '/gia/spool', maxBytes: 4096, fs });
  assert.ok(second.size() > 0);
  assert.deepEqual(second.drain().map((record) => record.eventId), ['evt-cu']);
});

// ---------------------------------------------------------------------------
// session capture
// ---------------------------------------------------------------------------

test('capture strips private and redacts secrets before they enter the spool', () => {
  const fs = makeMemFs();
  const spool = createSpool({ dir: '/gia/spool', fs });
  const clock = makeClock();
  const capture = createSessionCapture({ spool, clock });

  const record = capture.capture({
    type: 'tool_result',
    sessionId: 'sess-1',
    host: { tool_use_id: 't1' },
    payload: {
      prompt: 'a<private>bí mật nội bộ</private>b',
      env: { token: 'sk-abcdefghijklmnopqrstuv' },
      phone: '0912345678',
      list: ['giữ', '<private>x</private>'],
    },
  });

  assert.match(record.eventId, /^evh_[0-9a-f]{32}$/);
  assert.equal(record.type, 'tool_result');
  assert.equal(record.sessionId, 'sess-1');
  assert.equal(record.capturedAt, new Date(T0).toISOString());
  assert.equal(record.payload.prompt, 'ab');
  assert.deepEqual(record.payload.list, ['giữ', '']);
  assert.equal(record.redacted, 4, 'two private blocks + two secrets');

  const dump = JSON.stringify(spool.drain());
  assert.ok(!dump.includes('<private>'), 'no private tag remains in the spool');
  assert.ok(!dump.includes('bí mật nội bộ'));
  assert.ok(!dump.includes('sk-abcdefghijklmnopqrstuv'), 'secrets are redacted before entering the spool');
  assert.ok(!dump.includes('0912345678'), 'the phone number is redacted before entering the spool');
  assert.ok(dump.includes('[REDACTED_SECRET]'));
  assert.ok(dump.includes('[REDACTED_PHONE]'));
});

test('capture throws RangeError for an unknown type', () => {
  const spool = createSpool({ dir: '/gia/spool', fs: makeMemFs() });
  const capture = createSessionCapture({ spool, clock: makeClock() });
  assert.throws(() => capture.capture({ type: 'bogus', sessionId: 's1' }), RangeError);
  assert.throws(() => capture.capture({ type: 'TOOL_RESULT', sessionId: 's1' }), RangeError);
  assert.throws(() => capture.capture({ sessionId: 's1' }), RangeError);
  assert.equal(spool.size(), 0, 'nothing is written for a wrong type');
});

test('capture derives an immutable eventId even when the clock changes', () => {
  const spool = createSpool({ dir: '/gia/spool', fs: makeMemFs() });
  const clock = makeClock();
  const capture = createSessionCapture({ spool, clock });
  const request = {
    type: 'pre_compact',
    sessionId: 'sess-9',
    host: { tool_use_id: 't9' },
    payload: { note: 'cùng nội dung' },
  };

  const first = capture.capture(request);
  clock.add(60_000);

  const second = capture.capture(request);

  assert.equal(first.eventId, second.eventId);
  assert.notEqual(first.capturedAt, second.capturedAt);
  assert.equal(first.eventId, deriveEventId('pre_compact', 'sess-9', { tool_use_id: 't9' }, first.payload));
  assert.equal(spool.drain().length, 2);
});
