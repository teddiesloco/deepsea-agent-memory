import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { readZip } from '../src/zip.js';
import { KEY, tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));

function cli(args, env = {}, cwd) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, ...args], {
    encoding: 'utf8', cwd, env: { ...process.env, DEEPSEA_ENCRYPTION_KEY: KEY, DEEPSEA_PRINCIPAL_ID: 'owner', DEEPSEA_OWNERS: 'owner', ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test('CLI: exit codes 0 / 1 (bad arguments) / 2 (runtime) / 3 (auth)', (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'cli.db');
  assert.equal(cli([]).code, 1);
  assert.equal(cli(['help']).code, 0);
  assert.equal(cli(['frobnicate']).code, 1);
  assert.equal(cli(['search-read', '--scope', 'acme']).code, 1, 'missing --query');
  assert.equal(cli(['search-read', '--db', db, '--scope', 'acme', '--query', 'x'], { DEEPSEA_ENCRYPTION_KEY: '' }).code, 1, 'file DB needs a key');
  assert.equal(cli(['search-read', '--db', db, '--scope', 'acme', '--query', 'kho'], { DEEPSEA_PRINCIPAL_ID: 'stranger' }).code, 3);
  const bad = join(dir, 'bad.txt');
  writeFileSync(bad, 'Liên hệ lan@example.com ngay.');
  assert.equal(cli(['ingest-file', '--db', db, '--scope', 'acme', '--file', bad]).code, 2);
});

test('CLI: ingest-file → search-read → ask → trace → import-bundle → read-group on one DB', (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'cli.db');
  const file = join(dir, 'don-hang.txt');
  writeFileSync(file, 'Chị Lan chốt đơn 12 thùng, giao thứ Sáu. Giá 285.000đ/thùng.');
  const ing = cli(['ingest-file', '--db', db, '--scope', 'acme', '--file', file, '--kind', 'note']);
  assert.equal(ing.code, 0, ing.stderr);
  assert.equal(ing.json.sourceId, 'don-hang.txt');
  const sr = cli(['search-read', '--db', db, '--scope', 'acme', '--query', 'đơn hàng chị Lan', '--limit', '5']);
  assert.equal(sr.code, 0, sr.stderr);
  assert.match(sr.json.items[0].text, /12 thùng/);
  const ask = cli(['ask', '--db', db, '--scope', 'acme', '--question', 'chị Lan chốt bao nhiêu thùng', '--budget', 'low']);
  assert.match(ask.json.answer, /12 thùng/);
  const tr = cli(['trace', '--db', db, '--scope', 'acme', '--source', 'don-hang.txt']);
  assert.equal(tr.json.revisions[0].revision, 1);
  const bundle = join(dir, 'bundle.json');
  writeFileSync(bundle, JSON.stringify({ scopeId: 'acme', sources: [
    { sourceId: 'b1', kind: 'note', content: 'Kho Đà Nẵng nhập 20 can dầu.' },
    { sourceId: 'b2', kind: 'note', content: 'Mật khẩu là abc12345' },
    { sourceId: 'don-hang.txt', revision: 1, content: 'Chị Lan chốt đơn 12 thùng, giao thứ Sáu. Giá 285.000đ/thùng.' },
  ] }));
  const imp = cli(['import-bundle', '--db', db, '--file', bundle]);
  assert.equal(imp.code, 0, imp.stderr);
  assert.deepEqual(imp.json, { scopeId: 'acme', ingested: 1, duplicate: 1, rejected: [{ sourceId: 'b2', code: 'E-deepsea-memory-js-001' }] });
  const rg = cli(['read-group', '--db', db, '--scope', 'acme', '--group', 'none']);
  assert.equal(rg.code, 1, 'unknown group is NOT_FOUND → argument error');
});

test('CLI: export-kit, issue-batch, issue-client-key, bench', (t) => {
  const dir = tempDir(t);
  const db = join(dir, 'cli.db');
  const out = join(dir, 'kit.zip');
  const kit = cli(['export-kit', '--out', out]);
  assert.equal(kit.code, 0, kit.stderr);
  assert.ok(readZip(readFileSync(out)).some((f) => f.name === 'deepsea-memory/package.json'));
  const batch = cli(['issue-batch', '--db', db, '--count', '3', '--scope', 'acme']);
  assert.equal(batch.json.items.length, 3);
  assert.ok(batch.json.items.every((x) => /^dsc_/.test(x.token)));
  assert.equal(cli(['issue-client-key', '--client', 'acme', '--scope', 'trial'], { DEEPSEA_SIGNING_KEY: '' }).code, 1);
  const beta = cli(['issue-client-key', '--client', 'acme', '--scope', 'trial', '--generate-key', join(dir, 'sig')], { DEEPSEA_SIGNING_KEY: '' });
  assert.equal(beta.code, 0, beta.stderr);
  assert.match(beta.json.key, /^dsk1\./);
  assert.ok(existsSync(join(dir, 'sig.key')) && existsSync(join(dir, 'sig.pub')));
  const again = cli(['issue-client-key', '--client', 'acme', '--scope', 'trial', '--key-file', join(dir, 'sig.key')], { DEEPSEA_SIGNING_KEY: '' });
  assert.equal(again.code, 0);
  const bench = cli(['bench', '--queries', '20', '--concurrency', '4', '--chunks', '200']);
  assert.equal(bench.code, 0, bench.stderr);
  assert.ok(bench.json.p95Ms >= bench.json.p50Ms);
});

test('CLI: serve starts the HTTP API with a token file and answers /health', async (t) => {
  const dir = tempDir(t);
  const tokens = join(dir, 'tokens.json');
  writeFileSync(tokens, JSON.stringify({ 'tok-serve': 'owner' }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'serve', '--port', '0', '--db', join(dir, 's.db'), '--tokens', tokens, '--quiet'], {
    env: { ...process.env, DEEPSEA_ENCRYPTION_KEY: KEY, DEEPSEA_PRINCIPAL_ID: 'owner', DEEPSEA_SCOPES: 'acme' },
  });
  t.after(() => child.kill('SIGTERM'));
  const line = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(buf); });
    child.once('exit', (c) => reject(new Error(`serve exited ${c}`)));
  });
  const base = line.match(/http:\/\/\S+/)[0];
  const health = await fetch(`${base}/health`, { headers: { authorization: 'Bearer tok-serve' } });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const scopes = await (await fetch(`${base}/scopes/list`, { headers: { authorization: 'Bearer tok-serve' } })).json();
  assert.ok(scopes.items.some((s) => s.scopeId === 'acme'));
  const exit = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  assert.equal(await exit, 0);
});

test('CLI: DEEPSEA_MAX_PENDING_JOBS configures write-queue cap within [1000..500000] and ignores invalid values', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'cap.db');
  const db = openDatabase(dbPath);
  const now = Date.now();
  db.exec('BEGIN');
  const ins = db.prepare(`INSERT INTO embedding_retry_queue (id, scope_id, kind, payload_cipher, status, attempts, next_attempt_at, created_at, updated_at)
    VALUES (?, 'other-scope', 'embed_chunk', 'dummy', 'pending', 0, ?, ?, ?)`);
  for (let i = 0; i < 1000; i += 1) ins.run(`job_seed_${i}`, now + 3_600_000, now, now);
  db.exec('COMMIT');
  db.close();

  const f1 = join(dir, 'note-1.txt');
  writeFileSync(f1, 'Chốt lịch họp dự án vào sáng thứ Ba lúc 9 giờ.');
  const capped = cli(['ingest-file', '--db', dbPath, '--scope', 'acme', '--file', f1, '--kind', 'note'], {
    DEEPSEA_MAX_PENDING_JOBS: '1000',
  });
  assert.equal(capped.code, 2, capped.stderr);
  const errBody = JSON.parse(capped.stderr.trim());
  assert.equal(errBody.code, 'E-deepsea-memory-js-005');
  assert.equal(errBody.details.cap, 1000);

  const raised = cli(['ingest-file', '--db', dbPath, '--scope', 'acme', '--file', f1, '--kind', 'note'], {
    DEEPSEA_MAX_PENDING_JOBS: '2500',
  });
  assert.equal(raised.code, 0, raised.stderr);

  const f2 = join(dir, 'note-2.txt');
  writeFileSync(f2, 'Xác nhận địa điểm giao hàng tại kho trung tâm quận 7.');
  for (const invalidVal of ['500', '999999', '1500.5', 'not-a-number']) {
    const fallback = cli(['ingest-file', '--db', dbPath, '--scope', 'acme', '--file', f2, '--kind', 'note'], {
      DEEPSEA_MAX_PENDING_JOBS: invalidVal,
    });
    assert.equal(fallback.code, 0, `expected default fallback for ${invalidVal}: ${fallback.stderr}`);
  }
});
