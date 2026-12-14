// Brand identity, licensing and open-source hygiene gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SELF = fileURLToPath(import.meta.url);

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  if (name === '.git' || name === 'node_modules') return [];
  const full = join(dir, name);
  return statSync(full).isDirectory() ? walk(full) : [full];
});
const read = (p) => readFileSync(p, 'utf8');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Derive third-party copyright holders and license files from THIRD_PARTY_NOTICES.md, combined with
// fragment-assembled external brand names so tests never embed literal brand strings while enforcing
// that holder names appear only in legal attribution headers and product names never appear in code.
const ALLOWED_URI_SCHEMES = new Set(['http', 'https', 'git+https', 'file', 'postgres', 'postgresql', 'ws', 'wss']);
const URI_SCHEME_RE = /\b([a-z][a-z0-9+.-]*):\/\//gi;
const NOTICE_ROW_RE = /^\|\s*`([^`]+)`\s*\|\s*Copyright\s+(?:\(c\)\s+)?(\d{4})\s+([^|]+?)\s*\|\s*(MIT|Apache-2\.0)\s*\|\s*`LICENSES\/([^`]+)`\s*\|/;
const NEUTRAL_ATTRIB_RE = /^\/\/ Portions derived from third-party code under the (?:MIT|Apache-2\.0) licence\. Copyright (?:\(c\) )?\d{4} .+\. See THIRD_PARTY_NOTICES\.md\.$/;
const EXTERNAL_BRAND_TERMS = [
  'hind' + 'sight', 'me' + 'm0', 'open' + 'vik' + 'ing', 'hon' + 'cho', 'de' + 'wee',
  'ja' + 'vis', 'aico' + 'worker', 'ags' + 'mem', 'volc' + 'engine', 'zu' + 'ey', 'agst' + 'rangden',
  'me' + 'mos-local-plugin',
];
const EXTERNAL_WORD_TERMS = ['me' + 'mos'];
const EXTERNAL_VENDOR_TERMS = ['mem' + 'tensor'];
const buildBrandRe = (literalTerms, wordTerms = []) => new RegExp(
  `(?:${[...literalTerms.map(escapeRe), ...wordTerms.map((w) => `\\b${escapeRe(w)}\\b`)].join('|')})`,
  'i',
);
const EXTERNAL_BRAND_RE = buildBrandRe(EXTERNAL_BRAND_TERMS, EXTERNAL_WORD_TERMS);

function loadNoticeAttribution() {
  const licenseFiles = new Set();
  const terms = new Set([...EXTERNAL_BRAND_TERMS, ...EXTERNAL_VENDOR_TERMS]);
  for (const line of read(join(ROOT, 'THIRD_PARTY_NOTICES.md')).split('\n')) {
    const m = NOTICE_ROW_RE.exec(line);
    if (!m) continue;
    const holder = m[3].replace(/,\s*Inc\.?$/i, '').trim();
    terms.add(holder);
    licenseFiles.add(m[5]);
  }
  assert.ok(licenseFiles.size >= 4, 'expected at least 4 attributed license files in THIRD_PARTY_NOTICES.md');
  return {
    licenseFiles: [...licenseFiles],
    pattern: buildBrandRe([...terms], EXTERNAL_WORD_TERMS),
  };
}

function findUnexpectedSchemes(line) {
  const bad = [];
  for (const m of line.matchAll(URI_SCHEME_RE)) {
    if (!ALLOWED_URI_SCHEMES.has(m[1].toLowerCase())) bad.push(m[0]);
  }
  return bad;
}

const { licenseFiles: NOTICE_LICENSE_FILES, pattern: THIRD_PARTY_RE } = loadNoticeAttribution();

// Private identifiers that must never ship in the public repository (assembled so this file does not match itself).
const PRIVATE_IDENTIFIERS = [
  'her' + 'mes', 'digi' + 'tax', 'ivf' + '108', 'poly' + 'form', 'la' + 'vie', 'founder' + '-club', 'vps' + '-cloud',
];
const PRIVATE_RE = new RegExp(`(?:${PRIVATE_IDENTIFIERS.join('|')})`, 'i');

test('package metadata matches the DeepSea Memory identity', () => {
  const pkg = JSON.parse(read(join(ROOT, 'package.json')));
  assert.equal(pkg.name, 'deepsea-memory');
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.author, 'AgentSea');
  assert.equal(pkg.bin?.deepsea, './bin/deepsea.mjs');
  assert.match(pkg.description, /DeepSea Memory/);
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('ai-agent-memory') && pkg.keywords.includes('mcp-server'));
  const serialized = JSON.stringify(pkg);
  assert.equal(THIRD_PARTY_RE.test(serialized), false, 'package.json must not reference third-party brands');
  assert.deepEqual(findUnexpectedSchemes(serialized), [], 'package.json must not contain non-standard URI schemes');
  for (const f of pkg.files) assert.ok(existsSync(join(ROOT, f)), `package.json "files" entry exists: ${f}`);
});

test('LICENSE is the full Apache-2.0 text and NOTICE names DeepSea Memory', () => {
  const license = read(join(ROOT, 'LICENSE'));
  assert.match(license, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(license, /END OF TERMS AND CONDITIONS/);
  assert.match(license, /Copyright 2026 AgentSea/);
  const notice = read(join(ROOT, 'NOTICE'));
  assert.match(notice, /^DeepSea Memory/);
  assert.match(notice, /^Copyright \(c\) 2026 AgentSea$/m);
  assert.match(read(join(ROOT, 'THIRD_PARTY_NOTICES.md')), /Apache-2\.0/);
});

test('shipped UI and bin contain zero third-party brand names', () => {
  const hits = [];
  for (const file of [...walk(join(ROOT, 'web')), ...walk(join(ROOT, 'bin'))]) {
    read(file).split('\n').forEach((line, idx) => {
      const m = line.match(THIRD_PARTY_RE);
      if (m) hits.push(`${relative(ROOT, file)}:${idx + 1}: ${m[0]}`);
      for (const scheme of findUnexpectedSchemes(line)) {
        hits.push(`${relative(ROOT, file)}:${idx + 1}: ${scheme}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test('src/ contains zero external product names and restricts holder names to legal attribution headers', () => {
  const hits = [];
  for (const file of walk(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    read(file).split('\n').forEach((line, idx) => {
      const brand = line.match(EXTERNAL_BRAND_RE);
      if (brand) hits.push(`${rel}:${idx + 1}: ${brand[0]}`);
      if (NEUTRAL_ATTRIB_RE.test(line)) return;
      const m = line.match(THIRD_PARTY_RE);
      if (m) hits.push(`${rel}:${idx + 1}: ${m[0]}`);
      for (const scheme of findUnexpectedSchemes(line)) {
        hits.push(`${rel}:${idx + 1}: ${scheme}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test('UI never spells the display name as Deepsea-Memory', () => {
  const hits = walk(join(ROOT, 'web')).filter((file) => read(file).includes('Deepsea-Memory')).map((f) => relative(ROOT, f));
  assert.deepEqual(hits, []);
});

test('THIRD_PARTY_NOTICES.md exists and every license it relies on ships in LICENSES/', () => {
  assert.equal(existsSync(join(ROOT, 'THIRD_PARTY_NOTICES.md')), true);
  const names = readdirSync(join(ROOT, 'LICENSES'));
  for (const licenseFile of NOTICE_LICENSE_FILES) {
    assert.ok(names.includes(licenseFile), `LICENSES/${licenseFile}`);
    assert.ok(read(join(ROOT, 'LICENSES', licenseFile)).trim().length > 0, `LICENSES/${licenseFile} is non-empty`);
  }
  for (const name of names) {
    assert.ok(NOTICE_LICENSE_FILES.includes(name), `LICENSES/${name} is referenced in THIRD_PARTY_NOTICES.md`);
  }
});

test('no private identifiers anywhere in the repository files', () => {
  const hits = [];
  for (const file of walk(ROOT)) {
    if (file === SELF) continue;
    let text;
    try { text = read(file); } catch { continue; }
    text.split('\n').forEach((line, idx) => {
      const m = line.match(PRIVATE_RE);
      if (m) hits.push(`${relative(ROOT, file)}:${idx + 1}: ${m[0]}`);
    });
  }
  assert.deepEqual(hits, []);
});
