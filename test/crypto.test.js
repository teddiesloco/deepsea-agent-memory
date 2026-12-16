import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveKey } from '../src/crypto.js';
import { PRIVATE_BUILD } from '../src/legacy_compat.js';
import { tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));

test('deriveKey accepts 64-hex keys as-is and hashes passphrases of at least 32 characters deterministically', () => {
  const hex = 'ab'.repeat(32);
  assert.equal(deriveKey(hex).toString('hex'), hex);
  assert.equal(deriveKey(Buffer.alloc(32, 7)).length, 32);
  const pass = 'a long passphrase that is at least 32 chars';
  assert.equal(deriveKey(pass).length, 32);
  assert.deepEqual(deriveKey(pass), deriveKey(pass));
  assert.equal(deriveKey('correct-horse-battery-staple$ecret-passphrase-2026').length, 32, 'a $ inside a passphrase is not a variable reference');
});

test('deriveKey rejects unexpanded variable references, short keys and wrong-size buffers', () => {
  for (const bad of ['${DEEPSEA_ENCRYPTION_KEY}', '$DEEPSEA_ENCRYPTION_KEY', '${env:DEEPSEA_ENCRYPTION_KEY}', ' ${DEEPSEA_ENCRYPTION_KEY} ']) {
    assert.throws(() => deriveKey(bad), /unexpanded variable reference/, bad);
  }
  // The private build keeps accepting older short passphrases (test/private covers that); the public package is strict.
  if (!PRIVATE_BUILD) {
    assert.throws(() => deriveKey('short-key'), /64 hex characters/);
    assert.throws(() => deriveKey('x'.repeat(31)), /64 hex characters/);
  }
  assert.throws(() => deriveKey(''), /required/);
  assert.throws(() => deriveKey(Buffer.alloc(16)), /32 bytes/);
});

test('CLI fails fast with exit 1 and a clear message for a placeholder or short DEEPSEA_ENCRYPTION_KEY', (t) => {
  const db = join(tempDir(t), 'k.db');
  const cases = [['${DEEPSEA_ENCRYPTION_KEY}', /unexpanded variable reference/]];
  if (!PRIVATE_BUILD) cases.push(['tooshort', /64 hex characters/]);
  for (const [key, re] of cases) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'search-read', '--db', db, '--scope', 'acme', '--query', 'x'], {
      encoding: 'utf8', env: { ...process.env, DEEPSEA_ENCRYPTION_KEY: key },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /invalid DEEPSEA_ENCRYPTION_KEY/);
    assert.match(r.stderr, re);
  }
});

test('randomId never emits 9+ consecutive digits or trips purity gate in metadata', async () => {
  const { assertNoSensitive } = await import('../src/purity_gate.js');
  const { randomId } = await import('../src/crypto.js');
  for (let i = 0; i < 10000; i += 1) {
    const id = randomId('pci');
    assert.match(id, /^pci_[0-9a-f]{16}$/);
    assert.doesNotMatch(id, /\d{9}/);
    assert.doesNotThrow(() => assertNoSensitive({ passiveItemId: id }, 'meta'));
  }
});
