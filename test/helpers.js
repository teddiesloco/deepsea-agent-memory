import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../src/engine.js';

export const KEY = '7f'.repeat(32);

/** Controllable fake clock. */
export function fakeClock(start = Date.parse('2026-11-23T03:00:00Z')) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; return t; };
  now.set = (ms) => { t = ms; };
  return now;
}

export function makeEngine(opts = {}) {
  const engine = createEngine({ encryptionKey: KEY, owners: ['owner'], ...opts });
  for (const [scopeId, grants] of Object.entries(opts.grants || { acme: { alice: 'rw' } })) {
    for (const [target, mode] of Object.entries(grants)) engine.grantScope({ scopeId, target, mode, system: true });
  }
  return engine;
}

export function tempDir(t, prefix = 'deepsea-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Catches an engine error and returns it (like assert.rejects/throws but keeping the error object). */
export async function caught(fn) {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected an error');
}

export const code = (n) => `E-deepsea-memory-js-${String(n).padStart(3, '0')}`;

export function rowCounts(engine) {
  const out = {};
  for (const { name } of engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    out[name] = engine.db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
  }
  return out;
}

export const SAMPLE = 'Chị Lan chốt đơn 12 thùng, giao thứ Sáu. Giá 285.000đ/thùng.';
