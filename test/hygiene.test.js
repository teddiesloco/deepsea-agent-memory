// Hygiene gates: no unfinished-work markers, no external URLs, zero dependencies, port source lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLES } from '../src/db.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const read = (p) => readFileSync(p, 'utf8');
const productFiles = ['src', 'bin', 'web'].flatMap((d) => walk(join(ROOT, d)));

test('no unfinished-work markers, empty functions or "not implemented" branches in product code', () => {
  const words = ['TO' + 'DO', 'FIX' + 'ME', 'X' + 'XX', 'T' + 'BD', 'HA' + 'CK', 'not ' + 'implemented', 'unimple' + 'mented', 'chưa ' + 'cài', 'làm ' + 'sau', 'place' + 'holder'];
  const re = new RegExp(`(?:${words.join('|')})`, 'i');
  const empty = /(?:\(\s*\)|\b\w+)\s*=>\s*\{\s*\}|function\s*\w*\s*\([^)]*\)\s*\{\s*\}/;
  const hits = [];
  for (const f of productFiles) {
    read(f).split('\n').forEach((line, i) => {
      if (re.test(line) || empty.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('no external URLs in shipped UI code or the CLI', () => {
  const files = [...walk(join(ROOT, 'web')), join(ROOT, 'bin', 'deepsea.mjs')];
  const hits = [];
  for (const f of files) {
    for (const m of read(f).matchAll(/https?:\/\/[^\s'"`)<]+/g)) {
      if (/\.svg$/i.test(f) && m[0] === 'http://www.w3.org/2000/svg') continue;
      if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\$\{)/.test(m[0])) hits.push(`${relative(ROOT, f)}: ${m[0]}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('every derived file keeps its neutral attribution header and is listed in THIRD_PARTY_NOTICES.md', () => {
  const notices = read(join(ROOT, 'THIRD_PARTY_NOTICES.md'));
  const neutralRe = /^\/\/ Portions derived from third-party code under the (?:MIT|Apache-2\.0) licence\. Copyright (?:\(c\) )?\d{4} .+\. See THIRD_PARTY_NOTICES\.md\.$/;
  const attributed = productFiles.filter((f) => {
    const first = read(f).split('\n', 1)[0] ?? '';
    return first.startsWith('// Portions derived from third-party code ') || first.startsWith('// Ported from ');
  });
  assert.ok(attributed.length >= 6);
  for (const f of walk(join(ROOT, 'src', 'ports'))) {
    const first = read(f).split('\n', 1)[0] ?? '';
    assert.match(first, neutralRe, `${relative(ROOT, f)} must use the neutral attribution header`);
  }
  for (const f of attributed) {
    const rel = relative(ROOT, f);
    assert.ok(notices.includes(`\`${rel}\``), `${rel} listed in notices`);
    const first = read(f).split('\n', 1)[0] ?? '';
    assert.match(first, neutralRe, `${rel} must use the neutral attribution header`);
  }
});

test('the contract table names exist in the schema', () => {
  const required = ['scopes', 'scope_grants', 'scope_revocations', 'scope_policies', 'scope_data_versions', 'sources', 'source_history', 'source_hashes',
    'source_chunks', 'source_trust', 'digest_sources', 'memory_records', 'vectors', 'facts', 'entity_facts', 'ts_keys', 'deepsea_lessons', 'groups',
    'group_buffers', 'group_digests', 'vault_nodes', 'vault_records', 'vault_branch_acl', 'vault_snapshots', 'memory_queue', 'embedding_retry_queue',
    'sync_receipts', 'encrypted_backups', 'governance_audit', 'principal_status', 'quicknote_keys', 'quicknote_confirmations', 'proposal_reviews'];
  for (const t of required) assert.ok(TABLES.includes(t), t);
});

test('zero runtime dependencies', () => {
  const pkg = JSON.parse(read(join(ROOT, 'package.json')));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  for (const f of productFiles.filter((p) => p.endsWith('.js') || p.endsWith('.mjs'))) {
    for (const m of read(f).matchAll(/from '([^']+)'/g)) assert.ok(m[1].startsWith('node:') || m[1].startsWith('.'), `${relative(ROOT, f)} imports ${m[1]}`);
  }
});
