import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHttpHandler, PAYLOAD_LIMITS } from '../src/http_server.js';
import { generateSigningKeyPair, signClientKey } from '../src/crypto.js';
import { readZip } from '../src/zip.js';
import { SAMPLE, code, makeEngine } from './helpers.js';

async function serve(t, opts = {}) {
  const engine = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' }, hr: { hana: 'rw' } } });
  const logs = [];
  const handler = createHttpHandler(engine, {
    tokens: { 'tok-owner': 'owner', 'tok-alice': { principalId: 'alice', kind: 'internal' }, 'tok-bob': { principalId: 'bob', kind: 'client' },
      'tok-public': { principalId: 'alice', kind: 'public' } },
    ratePerMinute: 100, log: (l) => logs.push(l), ...opts,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/deepsea`;
  const call = async (method, path, { token = 'tok-alice', body, query, raw } = {}) => {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const res = await fetch(`${base}${path}${qs}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { engine, call, logs, base };
}

test('HTTP 401 without token, 403 (004) on a foreign scope, 409 on revision drift', async (t) => {
  const { call } = await serve(t);
  assert.equal((await call('POST', '/recall', { token: null, body: { scopeId: 'acme', query: 'x' } })).status, 401);
  assert.equal((await call('POST', '/recall', { token: 'wrong', body: { scopeId: 'acme', query: 'x' } })).body.code, 'UNAUTHORIZED');
  const foreign = await call('POST', '/recall', { body: { scopeId: 'hr', query: 'lương' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.code, code(4));
  assert.equal(foreign.body.retryable, false);
  await call('POST', '/sources/ingest', { body: { scopeId: 'acme', sourceId: 'chat-1', kind: 'chat', revision: 1, content: SAMPLE } });
  const drift = await call('POST', '/sources/revise', { body: { scopeId: 'acme', sourceId: 'chat-1', revision: 7, content: 'Chị Lan đổi đơn.' } });
  assert.equal(drift.status, 409);
  assert.equal(drift.body.code, code(7));
});

test('ingest + duplicate over HTTP (200, status duplicate); actor comes from the token, never the body', async (t) => {
  const { call, engine } = await serve(t);
  const first = await call('POST', '/sources/ingest', { body: { scopeId: 'acme', sourceId: 'chat-1', kind: 'chat', revision: 1, content: SAMPLE, principalId: 'owner' } });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), ['chunks', 'deduped', 'lessons', 'records', 'revision', 'sourceId', 'status'].sort());
  const dup = await call('POST', '/sources/ingest', { body: { scopeId: 'acme', sourceId: 'chat-1', kind: 'chat', revision: 1, content: SAMPLE } });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.status, 'duplicate');
  assert.equal(engine.db.prepare('SELECT created_by FROM sources').get().created_by, 'alice');
  const list = await call('GET', '/sources/list', { query: { scopeId: 'acme', limit: '9999' } });
  assert.equal(list.body.items[0].sourceId, 'chat-1');
});

test('recall/ask/trace/lessons/queue over HTTP return the contract shapes', async (t) => {
  const { call } = await serve(t);
  await call('POST', '/sources/ingest', { body: { scopeId: 'acme', sourceId: 'chat-1', revision: 1, content: SAMPLE } });
  await call('POST', '/queue/drain', { body: { scopeId: 'acme' } });
  const r = await call('POST', '/recall', { body: { scopeId: 'acme', query: 'đơn hàng của chị Lan', budget: 'mid', limit: 12 } });
  assert.equal(r.status, 200);
  for (const k of ['items', 'framing', 'usage', 'truncated', 'degraded']) assert.ok(k in r.body, k);
  assert.deepEqual(Object.keys(r.body.items[0]).filter((k) => ['recordId', 'text', 'score', 'source', 'eventDate'].includes(k)).length, 5);
  const ask = await call('POST', '/ask', { body: { scopeId: 'acme', question: 'chị Lan chốt bao nhiêu thùng?' } });
  assert.ok(ask.body.answer.includes('12 thùng'));
  assert.ok(Array.isArray(ask.body.citations));
  const trace = await call('GET', '/provenance/trace', { query: { scopeId: 'acme', sourceId: 'chat-1' } });
  assert.equal(trace.body.revisions.length, 1);
  assert.ok(trace.body.chunks.length >= 3);
  const q = await call('GET', '/queue/status', { query: { scopeId: 'acme' } });
  assert.deepEqual(Object.keys(q.body).sort(), ['dead', 'leased', 'oldestAgeMs', 'pending']);
  const lesson = await call('POST', '/lessons/record', { body: { scopeId: 'acme', branch: 'context', text: 'Chị Lan là khách sỉ.', sourceIds: ['chat-1'] } });
  assert.equal(lesson.body.revision, 1);
  assert.equal((await call('GET', '/lessons/list', { query: { scopeId: 'acme', branch: 'context' } })).body.items.length, 1);
  const scopes = await call('GET', '/scopes/list');
  assert.deepEqual(scopes.body.items, [{ scopeId: 'acme', label: 'acme', mode: 'rw' }]);
});

test('vault, facts, quicknote and groups over HTTP', async (t) => {
  const { call } = await serve(t);
  assert.equal((await call('POST', '/vault/node', { token: 'tok-owner', body: { scopeId: 'acme', branchId: 'root', label: 'Gốc' } })).status, 200);
  await call('POST', '/vault/node', { token: 'tok-owner', body: { scopeId: 'acme', branchId: 'leaf', parentId: 'root', label: 'Lá' } });
  assert.equal((await call('POST', '/vault/record', { body: { scopeId: 'acme', branchId: 'root', text: 'Ghi lên nhánh cha.' } })).body.code, code(12));
  assert.ok((await call('POST', '/vault/record', { body: { scopeId: 'acme', branchId: 'leaf', text: 'Quy định đổi trả trong 7 ngày.' } })).body.recordId);
  const acl = await call('PUT', '/vault/acl', { token: 'tok-bob', body: { scopeId: 'acme', branchId: 'leaf', principalId: 'carol', mode: 'rw' } });
  assert.equal(acl.status, 403);
  assert.equal((await call('GET', '/vault/tree', { query: { scopeId: 'acme' } })).body.nodes.length, 2);
  await call('POST', '/vault/fact', { token: 'tok-owner', body: { scopeId: 'acme', subject: 'Bia', predicate: 'giá', value: '320.000đ', authorityRank: 4 } });
  const dispute = await call('POST', '/vault/fact', { body: { scopeId: 'acme', subject: 'Bia', predicate: 'giá', value: '300.000đ', authorityRank: 2 } });
  assert.equal(dispute.status, 409);
  assert.equal(dispute.body.code, code(10));
  const resolved = await call('POST', '/vault/fact/resolve', { body: { scopeId: 'acme', factId: dispute.body.details.factId, choice: 'reject' } });
  assert.equal(resolved.body.value, '320.000đ');
  const s1 = await call('POST', '/vault/quicknote/rotate', { body: { scopeId: 'acme' } });
  assert.equal(s1.body.expiresInMs, 4000);
  const s2 = await call('POST', '/vault/quicknote/rotate', { body: { scopeId: 'acme', confirmToken: s1.body.confirmToken } });
  assert.equal(s2.body.keyLast4, s1.body.key.slice(-4));
  await call('POST', '/groups/upsert', { body: { scopeId: 'acme', groupId: 'g', channelType: 'public' } });
  const buf = await call('POST', '/groups/buffer', { body: { scopeId: 'acme', groupId: 'g', messages: [{ author: 'Hà', text: 'Giá phân bón tuần này tăng 5%.' }] } });
  assert.equal(buf.body.cap, 20);
  const flush = await call('POST', '/groups/flush', { body: { scopeId: 'acme', groupId: 'g' } });
  assert.ok(flush.body.digestId);
  const dig = await call('GET', '/groups/digest', { query: { scopeId: 'acme', groupId: 'g' } });
  assert.match(dig.body.digest, /phân bón/);
  assert.equal(typeof dig.body.cursor, 'number');
});

test('a public-kind token is a bounded session', async (t) => {
  const { call } = await serve(t);
  const r = await call('POST', '/sources/ingest', { token: 'tok-public', body: { scopeId: 'acme', content: 'Ghi từ phiên công khai vào bộ nhớ.' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, code(11));
});

test('payload cap 262.144 B for client keys, 1.048.576 B for internal tokens → 413', async (t) => {
  const { call } = await serve(t);
  const big = JSON.stringify({ scopeId: 'acme', content: 'a'.repeat(PAYLOAD_LIMITS.client) });
  assert.equal((await call('POST', '/sources/ingest', { token: 'tok-bob', raw: big })).status, 413);
  const huge = JSON.stringify({ scopeId: 'acme', content: 'a'.repeat(PAYLOAD_LIMITS.internal) });
  const r = await call('POST', '/sources/ingest', { token: 'tok-alice', raw: huge });
  assert.equal(r.status, 413);
  assert.equal(r.body.code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await call('POST', '/recall', { raw: '{bad json' })).status, 400);
});

test('rate limit 60 req/min/principal clamped to 30–100 → 429', async (t) => {
  const { call } = await serve(t, { ratePerMinute: 5 });
  const statuses = [];
  for (let i = 0; i < 31; i += 1) statuses.push((await call('GET', '/health')).status);
  assert.equal(statuses.filter((s) => s === 200).length, 30, 'clamped up to 30');
  assert.equal(statuses[30], 429);
});

test('Inspector needs no token, sends noindex/no-store/strict CSP, and is limited to 5 req/s', async (t) => {
  const { call } = await serve(t);
  const page = await call('GET', '/inspector', { token: null });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
  assert.match(page.body.toString(), /data-testid="memory-results"/);
  assert.equal((await call('GET', '/inspector/app.js', { token: null })).status, 200);
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await call('GET', '/inspector/styles.css', { token: null })).status);
  assert.ok(statuses.includes(429));
});

test('cli.mjs and install-kit.zip need a token; the kit unpacks with package.json and sources', async (t) => {
  const { call } = await serve(t);
  assert.equal((await call('GET', '/cli.mjs', { token: null })).status, 401);
  const cli = await call('GET', '/cli.mjs');
  assert.match(cli.body.toString(), /deepsea <command>/);
  assert.equal((await call('GET', '/install-kit.zip', { token: null })).status, 401);
  const kit = await call('GET', '/install-kit.zip');
  const names = readZip(kit.body).map((f) => f.name);
  for (const n of ['deepsea-memory/package.json', 'deepsea-memory/src/engine.js', 'deepsea-memory/bin/deepsea.mjs', 'deepsea-memory/web/inspector/index.html']) assert.ok(names.includes(n), n);
  assert.ok(readZip(kit.body).every((f) => f.crcOk));
});

test('access-grants/issue is admin-only; issued tokens authenticate; stateless-compute stores nothing', async (t) => {
  const { call, engine } = await serve(t);
  const denied = await call('POST', '/access-grants/issue', { body: { scopeId: 'acme', principalId: 'dan', mode: 'r' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'ADMIN_REQUIRED');
  const issued = await call('POST', '/access-grants/issue', { token: 'tok-owner', body: { scopeId: 'acme', principalId: 'dan', mode: 'r' } });
  assert.match(issued.body.token, /^dsc_/);
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM access_tokens WHERE token_hash = ?').get(issued.body.token).n, 0, 'only the hash is stored');
  assert.equal((await call('GET', '/sources/list', { token: issued.body.token, query: { scopeId: 'acme' } })).status, 200);
  const before = engine.db.prepare('SELECT COUNT(*) AS n FROM sources').get().n;
  const sc = await call('POST', '/stateless-compute', { body: { scopeId: 'acme', op: 'inspect', text: 'gọi 0912345678' } });
  assert.deepEqual(sc.body, { op: 'inspect', ok: false, code: 1, category: 'phone' });
  assert.equal((await call('POST', '/stateless-compute', { body: { scopeId: 'acme', op: 'timeWindow', text: 'tuần trước' } })).body.window.matched, 'tuan truoc');
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM sources').get().n, before);
  assert.equal((await call('POST', '/stateless-compute', { body: { scopeId: 'hr', op: 'tokens', text: 'x' } })).status, 403);
});

test('Ed25519 customer keys verify against the configured public key', async (t) => {
  const pair = generateSigningKeyPair();
  const { call } = await serve(t, { publicKey: pair.publicKey });
  const key = signClientKey(pair.privateKey, { client: 'acme', scopeId: 'trial', mode: 'rw', iat: Date.now(), exp: Date.now() + 60_000 });
  assert.equal((await call('POST', '/sources/ingest', { token: key, body: { scopeId: 'trial', content: 'Khách dùng thử nhập 10 thùng hàng mẫu.' } })).status, 200);
  assert.equal((await call('POST', '/recall', { token: key, body: { scopeId: 'acme', query: 'x y z' } })).status, 403);
  const other = generateSigningKeyPair();
  const forged = signClientKey(other.privateKey, { client: 'acme', scopeId: 'trial', iat: Date.now(), exp: Date.now() + 60_000 });
  assert.equal((await call('GET', '/health', { token: forged })).status, 401);
  const expired = signClientKey(pair.privateKey, { client: 'acme', scopeId: 'trial', iat: 1, exp: 2 });
  assert.equal((await call('GET', '/health', { token: expired })).status, 401);
});

test('unknown routes are 404; logs carry no bodies', async (t) => {
  const { call, logs } = await serve(t);
  assert.equal((await call('POST', '/nope')).status, 404);
  await call('POST', '/sources/ingest', { body: { scopeId: 'acme', content: 'Nội dung bí mật LOGMARKER01 về kho.' } });
  assert.ok(logs.length > 0);
  assert.ok(!JSON.stringify(logs).includes('LOGMARKER01'));
  assert.deepEqual(Object.keys(logs[0]).sort(), ['method', 'ms', 'path', 'principal', 'status']);
});

test('B1 security: HTTP strips system/deviceLocal/session so non-admin cannot escalate or read private records', async (t) => {
  const { call, engine } = await serve(t);

  // bob only has 'r' on acme; injecting system:true into /scopes/grant MUST be blocked with 403
  const esc = await call('POST', '/scopes/grant', {
    token: 'tok-bob',
    body: { scopeId: 'hr', target: 'bob', mode: 'admin', system: true },
  });
  assert.equal(esc.status, 403);
  assert.equal(esc.body.code, code(9));

  // Both variants using principalId and mode rw are also blocked with 403
  const escRw = await call('POST', '/scopes/grant', {
    token: 'tok-bob',
    body: { scopeId: 'hr', principalId: 'bob', mode: 'rw', system: true },
  });
  assert.equal(escRw.status, 403);
  assert.equal(escRw.body.code, code(4));

  // Check that bob still CANNOT read scope hr after the escalation attempt
  const hrRecall = await call('POST', '/recall', {
    token: 'tok-bob',
    body: { scopeId: 'hr', query: 'lương thưởng', system: true },
  });
  assert.equal(hrRecall.status, 403);
  assert.equal(hrRecall.body.code, code(4));

  // A private-channel record is never exposed over HTTP even if the client tries to send deviceLocal:true
  engine.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'priv-device-1',
    content: 'Ghi chú cục bộ thiết bị riêng tư PRIV_LOCAL_TOKEN_8899.',
    channelType: 'private',
  });
  await engine.drainQueue({});

  const privRecall = await call('POST', '/recall', {
    token: 'tok-bob',
    body: { scopeId: 'acme', query: 'PRIV_LOCAL_TOKEN_8899 thiết bị riêng tư', deviceLocal: true },
  });
  assert.equal(privRecall.status, 200);
  assert.ok(!JSON.stringify(privRecall.body).includes('PRIV_LOCAL_TOKEN_8899'));

  const privGet = await call('GET', '/sources/get', {
    token: 'tok-alice',
    query: { scopeId: 'acme', sourceId: 'priv-device-1', deviceLocal: 'true' },
  });
  assert.equal(privGet.status, 404);
  assert.ok(!JSON.stringify(privGet.body).includes('PRIV_LOCAL_TOKEN_8899'));

  // A public token (bounded session) cannot break out with session:{bounded:false}
  const boundedBypass = await call('POST', '/sources/ingest', {
    token: 'tok-public',
    body: { scopeId: 'acme', content: 'Cố ghi bộ nhớ chung từ phiên công khai.', session: { bounded: false }, system: true },
  });
  assert.equal(boundedBypass.status, 403);
  assert.equal(boundedBypass.body.code, code(11));
});
