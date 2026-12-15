// Image/video memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { createHttpHandler } from '../src/http_server.js';
import { HttpMediaClient } from '../src/features/media_client.js';
import { MCP_TOOLS, handleMcpMessage } from '../src/mcp_server.js';
import { fakeClock, makeEngine, tempDir } from './helpers.js';

const FAKE_FFMPEG = fileURLToPath(new URL('./fixtures/fake_ffmpeg.mjs', import.meta.url));
const FAKE_FFPROBE = fileURLToPath(new URL('./fixtures/fake_ffprobe.mjs', import.meta.url));
for (const f of [FAKE_FFMPEG, FAKE_FFPROBE]) chmodSync(f, 0o755);

const SCOPE = 'acme';
const MILK = 'Hộp sữa Vinamilk 1L, nhãn xanh';
const E = {
  forbidden: 'E-media-person-memory-001',
  invalid: 'E-media-person-memory-002',
  tooLarge: 'E-media-person-memory-003',
  unavailable: 'E-media-person-memory-004',
  sensitive: 'E-media-person-memory-005',
  notFound: 'E-media-person-memory-006',
};

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Valid 1×1 PNG; `shade` changes the pixel color so files differ. */
function makePng(shade = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.from([0, shade, 0, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ISO_HEAD = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const EBML_HEAD = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const fakeVideo = (seconds, extra = '', head = ISO_HEAD) => Buffer.concat([head, Buffer.from(` FAKEVIDEO duration=${seconds} ${extra}`, 'latin1')]);
/** PNG with a valid signature, padded to exactly `size` bytes. */
const pngOfSize = (size, fill = 1) => Buffer.concat([makePng(0).subarray(0, 8), Buffer.alloc(size - 8, fill)]);
const b64 = (buf) => buf.toString('base64');

/** Fake client: records every call; description/speech/error are adjustable per round. */
function fakeClient({ describe, speech = 'Em chốt hai mươi thùng sữa nhé' } = {}) {
  const calls = { describe: [], transcribe: [] };
  return {
    calls,
    canTranscribe: Boolean(speech),
    async describeImage(args) {
      calls.describe.push(args);
      if (describe) return describe(args, calls.describe.length);
      return { description: MILK, visibleText: '' };
    },
    async transcribe(args) {
      calls.transcribe.push(args);
      return { text: speech };
    },
  };
}

function mediaEngine(t, { client = fakeClient(), ...opts } = {}) {
  const tmp = tempDir(t, 'deepsea-media-test-');
  const engine = makeEngine({
    mediaClient: client,
    ffmpegBin: FAKE_FFMPEG,
    ffprobeBin: FAKE_FFPROBE,
    mediaTmpDir: tmp,
    grants: { [SCOPE]: { alice: 'rw', bob: 'r' } },
    ...opts,
  });
  t.after(() => engine.close());
  return { engine, client, tmp };
}

const send = (engine, mime, buf, extra = {}) => engine.ingestMedia({ scopeId: SCOPE, principalId: 'alice', mime, dataBase64: b64(buf), ...extra });
const jobRow = (engine, jobId) => engine.db.prepare('SELECT * FROM memory_queue WHERE id = ?').get(jobId);
const payloadOf = (engine, row) => JSON.parse(engine.dec(row.scope_id, row.id, row.payload_cipher));
const mediaSources = (engine) => engine.db.prepare("SELECT source_id FROM sources WHERE kind = 'media'").all();

async function serve(t, opts = {}) {
  const { engine, client, tmp } = mediaEngine(t, opts);
  const handler = createHttpHandler(engine, {
    tokens: { 'tok-owner': 'owner', 'tok-alice': { principalId: 'alice', kind: 'internal' }, 'tok-bob': { principalId: 'bob', kind: 'client' } },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/deepsea`;
  const call = async (method, path, { token = 'tok-alice', body, query } = {}) => {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const res = await fetch(`${base}${path}${qs}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { engine, client, tmp, call };
}

test('an image is queued encrypted, read in the background, found by recall, and its bytes are dropped', async (t) => {
  const { engine, client } = mediaEngine(t);
  const png = makePng(1);
  const queued = send(engine, 'image/png', png, { caption: 'khách gửi hôm qua', personKeys: ['zalo:123'] });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.mediaSha256, createHash('sha256').update(png).digest('hex'));

  const row = jobRow(engine, queued.jobId);
  assert.equal(row.kind, 'media');
  assert.match(row.payload_cipher, /^v1:/);
  const stored = payloadOf(engine, row);
  assert.equal(stored.dataBase64, undefined, 'the job payload carries metadata only, never the file');
  assert.equal(stored.size, png.length);
  const item = engine.db.prepare('SELECT id, scope_id, pending_cipher FROM media_items WHERE job_id = ?').get(queued.jobId);
  assert.ok(Buffer.isBuffer(item.pending_cipher) || item.pending_cipher instanceof Uint8Array);
  assert.ok(engine.decBytes(item.scope_id, item.id, item.pending_cipher).equals(png), 'bytes wait encrypted as a binary blob');
  assert.deepEqual(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }), { jobId: queued.jobId, status: 'queued' });

  // The shared queue must not mistakenly complete a media job as an empty job.
  await engine.drainQueue({ scopeId: SCOPE });
  assert.equal(jobRow(engine, queued.jobId).status, 'pending');
  assert.equal(client.calls.describe.length, 0);

  const run = await engine.processMediaJobs();
  assert.deepEqual([run.processed, run.done, run.failed, run.retried], [1, 1, 0, 0]);
  assert.equal(client.calls.describe[0].mime, 'image/png');
  assert.equal(client.calls.describe[0].hint, 'khách gửi hôm qua');
  assert.ok(Buffer.from(client.calls.describe[0].bytes).equals(png));

  const status = engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId });
  assert.equal(status.status, 'done');
  assert.ok(status.sourceId);
  assert.equal(engine.db.prepare('SELECT kind FROM sources WHERE source_id = ?').get(status.sourceId).kind, 'media');

  await engine.drainQueue({ scopeId: SCOPE });
  const recall = await engine.recall({ scopeId: SCOPE, principalId: 'alice', query: 'sữa Vinamilk' });
  assert.ok(recall.items.slice(0, 5).some((i) => i.source.sourceId === status.sourceId), 'media source is in the top 5');

  const src = engine.getSource({ scopeId: SCOPE, sourceId: status.sourceId, principalId: 'alice' });
  assert.match(src.text, /Vinamilk/);
  assert.match(src.text, /khách gửi hôm qua/);
  assert.equal(src.meta.mime, 'image/png');
  assert.deepEqual(src.meta.personKeys, ['zalo:123']);

  const after = jobRow(engine, queued.jobId);
  assert.equal(after.status, 'done');
  assert.deepEqual(payloadOf(engine, after), { mediaSha256: queued.mediaSha256, mime: 'image/png', size: png.length });
});

test('the file hash recorded in source meta never trips the purity gate, whatever the bytes', async (t) => {
  const { engine } = mediaEngine(t);
  for (let shade = 0; shade < 60; shade += 1) {
    send(engine, 'image/png', makePng(shade));
    const run = await engine.processMediaJobs();
    assert.equal(run.done, 1, `shade ${shade}`);
  }
  assert.equal(mediaSources(engine).length, 60, 'each distinct file is its own source');
});

test('a video becomes timestamped frame lines plus speech, with its temp dir removed', async (t) => {
  const { engine, client, tmp } = mediaEngine(t, { client: fakeClient({ describe: (_a, n) => ({ description: `Khung ${n}: kệ để thùng sữa`, visibleText: n === 2 ? 'GIẢM GIÁ' : '' }) }) });
  const queued = send(engine, 'video/mp4', fakeVideo(35));
  const run = await engine.processMediaJobs();
  assert.equal(run.done, 1);
  const { sourceId } = engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId });
  const src = engine.getSource({ scopeId: SCOPE, sourceId, principalId: 'alice' });
  const stamps = [...src.text.matchAll(/\[(\d\d:\d\d)\]/g)].map((m) => m[1]);
  assert.deepEqual(stamps, ['00:00', '00:08', '00:17', '00:26']);
  assert.match(src.text, /\[00:08\] Khung 2: kệ để thùng sữa \(GIẢM GIÁ\)/);
  assert.match(src.text, /Speech: Em chốt hai mươi thùng sữa nhé/);
  assert.equal(src.meta.frames, 4);
  assert.equal(src.meta.durationSec, 35);
  assert.equal(client.calls.describe.length, 4);
  assert.equal(client.calls.transcribe[0].mime, 'audio/wav');
  assert.deepEqual(readdirSync(tmp), [], 'per-job temp dir is removed');
});

test('frame count is capped, silent videos skip speech, and the temp dir is removed on failure too', async (t) => {
  const { engine, client, tmp } = mediaEngine(t, { mediaMaxFrames: 5 });
  const long = send(engine, 'video/webm', fakeVideo(500, 'noaudio', EBML_HEAD));
  await engine.processMediaJobs();
  const { sourceId } = engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: long.jobId });
  const src = engine.getSource({ scopeId: SCOPE, sourceId, principalId: 'alice' });
  assert.equal(src.meta.frames, 5);
  assert.equal(client.calls.transcribe.length, 0);
  assert.doesNotMatch(src.text, /Speech:/);

  const broken = send(engine, 'video/quicktime', fakeVideo(0, 'no marker', ISO_HEAD).subarray(0, 12));
  const run = await engine.processMediaJobs();
  assert.equal(run.failed, 1);
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: broken.jobId }).errorCode, E.invalid);
  assert.deepEqual(readdirSync(tmp), []);
});

test('sensitive text read from an image is blocked, nothing is stored, and the job is not retried', async (t) => {
  const { engine } = mediaEngine(t, { client: fakeClient({ describe: () => ({ description: 'Ảnh chụp màn hình chuyển khoản, số tài khoản ngân hàng 0123456789012 của khách', visibleText: '' }) }) });
  const png = makePng(7);
  const queued = send(engine, 'image/png', png);
  const run = await engine.processMediaJobs();
  assert.deepEqual([run.done, run.failed, run.retried], [0, 1, 0]);
  assert.deepEqual(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }), { jobId: queued.jobId, status: 'failed', errorCode: E.sensitive });
  assert.equal(mediaSources(engine).length, 0);
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM memory_records').get().n, 0);
  const row = jobRow(engine, queued.jobId);
  assert.equal(row.status, 'done');
  assert.equal(row.last_error, E.sensitive);
  assert.deepEqual(payloadOf(engine, row), { mediaSha256: queued.mediaSha256, mime: 'image/png', size: png.length });
  assert.equal((await engine.processMediaJobs()).processed, 0);

  // Re-sending after a permanent failure is a fresh attempt, not a duplicate.
  const again = send(engine, 'image/png', png);
  assert.equal(again.status, 'queued');
  assert.notEqual(again.jobId, queued.jobId);
});

test('bad mime, bad base64, oversized files, foreign principals and duplicates', async (t) => {
  const { engine } = mediaEngine(t, { mediaMaxBytes: 2048 });
  const bad = (args) => {
    try {
      engine.ingestMedia({ scopeId: SCOPE, principalId: 'alice', ...args });
    } catch (err) {
      return err;
    }
    return assert.fail('expected an error');
  };
  const pdf = bad({ mime: 'application/pdf', dataBase64: b64(makePng()) });
  assert.equal(pdf.status, 400);
  assert.equal(pdf.details.code, E.invalid);
  assert.equal(pdf.details.field, 'mime');
  assert.equal(bad({ mime: 'image/png', dataBase64: 'not base64!!' }).details.code, E.invalid);
  assert.equal(bad({ mime: 'image/png', dataBase64: b64(makePng()), personKeys: ['ok', 'bad key with spaces'] }).details.field, 'personKeys');
  assert.equal(bad({ mime: 'image/png', dataBase64: b64(makePng()), personKeys: Array.from({ length: 21 }, (_, i) => `p${i}`) }).details.field, 'personKeys');

  const big = bad({ mime: 'image/png', dataBase64: b64(pngOfSize(2049)) });
  assert.equal(big.status, 413);
  assert.equal(big.details.code, E.tooLarge);
  assert.equal(engine.ingestMedia({ scopeId: SCOPE, principalId: 'alice', mime: 'image/png', dataBase64: b64(pngOfSize(2048)) }).status, 'queued', 'exactly at the limit is accepted');
});

test('read-only and unknown principals get 403 with E-media-person-memory-001; duplicates create no second job', async (t) => {
  const { engine } = mediaEngine(t);
  const png = makePng(3);
  for (const principalId of ['bob', 'mallory']) {
    let err;
    try { engine.ingestMedia({ scopeId: SCOPE, principalId, mime: 'image/png', dataBase64: b64(png) }); } catch (e) { err = e; }
    assert.equal(err.status, 403, principalId);
    assert.equal(err.details.code, E.forbidden, principalId);
  }
  const first = send(engine, 'image/png', png);
  const queuedAgain = send(engine, 'image/png', png);
  assert.equal(queuedAgain.status, 'duplicate');
  assert.equal(queuedAgain.jobId, first.jobId);
  assert.equal(queuedAgain.sourceId, null);
  await engine.processMediaJobs();
  const done = engine.mediaStatus({ scopeId: SCOPE, principalId: 'bob', jobId: first.jobId });
  const dup = send(engine, 'image/png', png);
  assert.deepEqual([dup.status, dup.sourceId], ['duplicate', done.sourceId]);
  assert.equal(engine.db.prepare("SELECT COUNT(*) AS n FROM memory_queue WHERE kind = 'media'").get().n, 1);
});

test('a flaky vision endpoint is retried with backoff and the job ends done', async (t) => {
  const clock = fakeClock();
  let calls = 0;
  const { engine } = mediaEngine(t, {
    now: clock,
    client: fakeClient({
      describe: () => {
        calls += 1;
        if (calls <= 2) throw Object.assign(new Error('upstream'), { status: 503 });
        return { description: MILK, visibleText: '' };
      },
    }),
  });
  const queued = send(engine, 'image/png', makePng(4));
  const status = () => {
    try {
      return engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId });
    } catch (err) {
      return err;
    }
  };
  assert.deepEqual((await engine.processMediaJobs()).retried, 1);
  assert.equal(status().status, 503);
  assert.equal(status().code, E.unavailable);
  assert.equal((await engine.processMediaJobs()).processed, 0, 'not retried before the backoff elapses');
  clock.advance(60_000);
  assert.equal((await engine.processMediaJobs()).retried, 1);
  assert.equal(jobRow(engine, queued.jobId).attempts, 2);
  clock.advance(60_000);
  assert.equal((await engine.processMediaJobs()).done, 1);
  assert.equal(status().status, 'done');
});

test('after 5 transient failures the job is dead, its bytes and payload are scrubbed, and sending the file again starts a fresh job', async (t) => {
  const clock = fakeClock();
  let healthy = false;
  const { engine } = mediaEngine(t, {
    now: clock,
    client: fakeClient({
      describe: () => {
        if (!healthy) throw Object.assign(new Error('timeout'), { transient: true });
        return { description: MILK, visibleText: '' };
      },
    }),
  });
  const png = makePng(5);
  const queued = send(engine, 'image/png', png, { caption: 'ảnh khách gửi', personKeys: ['zalo:1'] });
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    results.push(await engine.processMediaJobs());
    clock.advance(10 * 60_000);
  }
  assert.deepEqual(results.map((r) => [r.retried, r.failed]), [[1, 0], [1, 0], [1, 0], [1, 0], [0, 1]]);
  assert.equal(jobRow(engine, queued.jobId).status, 'dead');
  assert.deepEqual(Object.keys(payloadOf(engine, jobRow(engine, queued.jobId))).sort(), ['mediaSha256', 'mime', 'size'], 'no file, caption or person keys left on a dead job');
  assert.equal(engine.db.prepare('SELECT pending_cipher FROM media_items WHERE job_id = ?').get(queued.jobId).pending_cipher, null);
  assert.deepEqual(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }), { jobId: queued.jobId, status: 'failed', errorCode: E.unavailable });

  healthy = true;
  const again = send(engine, 'image/png', png);
  assert.equal(again.status, 'queued');
  assert.notEqual(again.jobId, queued.jobId);
  assert.equal((await engine.processMediaJobs()).done, 1);
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: again.jobId }).status, 'done');
});

test('without a vision client the job stays queued, nothing is leased, and status is 503', async (t) => {
  const { engine } = mediaEngine(t, { client: null, mediaEnabled: true });
  const queued = send(engine, 'image/png', makePng(6));
  const run = await engine.processMediaJobs();
  assert.deepEqual([run.ready, run.processed], [false, 0]);
  assert.equal(jobRow(engine, queued.jobId).status, 'pending');
  assert.throws(() => engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }), (err) => err.status === 503 && err.code === E.unavailable && err.details.status === 'queued');
});

test('a video longer than the limit fails with E-media-person-memory-003 before any frame is read', async (t) => {
  const { engine, client, tmp } = mediaEngine(t);
  const queued = send(engine, 'video/mp4', fakeVideo(601));
  const run = await engine.processMediaJobs();
  assert.equal(run.failed, 1);
  assert.deepEqual(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }), { jobId: queued.jobId, status: 'failed', errorCode: E.tooLarge });
  assert.equal(client.calls.describe.length, 0);
  assert.deepEqual(readdirSync(tmp), []);
  const boundary = send(engine, 'video/mp4', fakeVideo(600));
  assert.equal((await engine.processMediaJobs()).done, 1);
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: boundary.jobId }).status, 'done');
});

test('status is scoped; a job id from another scope is 404 E-media-person-memory-006', async (t) => {
  const { engine } = mediaEngine(t, { grants: { [SCOPE]: { alice: 'rw' }, other: { alice: 'rw' } } });
  const queued = send(engine, 'image/png', makePng(8));
  assert.throws(() => engine.mediaStatus({ scopeId: 'other', principalId: 'alice', jobId: queued.jobId }), (err) => err.status === 404 && err.details.code === E.notFound);
  assert.throws(() => engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: 'job_nope' }), (err) => err.status === 404 && err.details.code === E.notFound);
});

test('HTTP ingest/status round trip with a route-specific body limit', async (t) => {
  const { call, engine } = await serve(t, { mediaMaxBytes: 300_000 });
  const png = makePng(9);
  const posted = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(png), principalId: 'owner' } });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.status, 'queued');
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM media_items').get().n, 1);

  const body = { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(pngOfSize(280_000, 2)) };
  assert.ok(JSON.stringify(body).length > 262_144, 'bigger than the default client limit');
  const ok = await call('POST', '/media/ingest', { token: 'tok-alice', body });
  assert.equal(ok.status, 200, 'internal token accepted under the media limit');
  const forbidden = await call('POST', '/media/ingest', { token: 'tok-bob', body: { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(png) } });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.details.code, E.forbidden);

  const huge = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(pngOfSize(320_000, 3)) } });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.details.code, E.tooLarge);
  const absurd = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'image/png', dataBase64: 'A'.repeat(600_000) } });
  assert.equal(absurd.status, 413);

  const pdf = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'application/pdf', dataBase64: b64(png) } });
  assert.deepEqual([pdf.status, pdf.body.details.code], [400, E.invalid]);

  const pending = await call('GET', '/media/status', { query: { scopeId: SCOPE, jobId: posted.body.jobId } });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.status, 'queued');
  await engine.processMediaJobs({ limit: 2 });
  const done = await call('GET', '/media/status', { query: { scopeId: SCOPE, jobId: posted.body.jobId } });
  assert.equal(done.body.status, 'done');
  assert.ok(done.body.sourceId);
  const missing = await call('GET', '/media/status', { query: { scopeId: SCOPE, jobId: 'job_nope' } });
  assert.deepEqual([missing.status, missing.body.details.code], [404, E.notFound]);
});

test('HTTP status is 503 E-media-person-memory-004 while no media client is configured', async (t) => {
  const { call } = await serve(t, { client: null, mediaEnabled: true });
  const posted = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(makePng(10)) } });
  assert.equal(posted.status, 200);
  const status = await call('GET', '/media/status', { query: { scopeId: SCOPE, jobId: posted.body.jobId } });
  assert.equal(status.status, 503);
  assert.equal(status.body.code, E.unavailable);
  assert.equal(status.body.details.status, 'queued');
});

test('MCP tools memory_ingest_media and memory_media_status work end to end', async (t) => {
  const { engine } = mediaEngine(t);
  assert.ok(MCP_TOOLS.some((x) => x.name === 'memory_ingest_media'));
  assert.ok(MCP_TOOLS.some((x) => x.name === 'memory_media_status'));
  const rpc = async (name, args, id) => JSON.parse((await handleMcpMessage(engine, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, { principalId: 'alice' })).result.content[0].text);
  const queued = await rpc('memory_ingest_media', { scopeId: SCOPE, mime: 'image/jpeg', dataBase64: b64(Buffer.concat([JPEG_HEAD, Buffer.from('jpeg-ish bytes')])) }, 1);
  assert.equal(queued.status, 'queued');
  await engine.processMediaJobs();
  assert.equal((await rpc('memory_media_status', { scopeId: SCOPE, jobId: queued.jobId }, 2)).status, 'done');
});

test('HttpMediaClient is loopback-only unless allowRemote, and remote requires https', () => {
  assert.throws(() => new HttpMediaClient({ endpoint: 'http://example.org:8080', visionModel: 'v' }), /loopback/);
  assert.throws(() => new HttpMediaClient({ endpoint: 'http://example.org:8080', visionModel: 'v', allowRemote: true }), /https/);
  assert.throws(() => new HttpMediaClient({ endpoint: 'http://user:pw@127.0.0.1:8080', visionModel: 'v' }), /credentials/);
  assert.throws(() => new HttpMediaClient({ endpoint: 'ftp://127.0.0.1', visionModel: 'v' }), /http or https/);
  assert.ok(new HttpMediaClient({ endpoint: 'https://example.org', visionModel: 'v', allowRemote: true }));
  assert.equal(new HttpMediaClient({ endpoint: 'http://127.0.0.1:8080', visionModel: 'v' }).canTranscribe, false);
});

test('HttpMediaClient speaks OpenAI-compatible vision and transcription endpoints', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      seen.push({ url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], raw });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({ description: 'Bao gạo ST25', visibleText: '5kg' })}\n\`\`\`` } }] }));
      } else if (req.url === '/v1/audio/transcriptions') {
        res.end(JSON.stringify({ text: ' Giao thứ Sáu nhé ' }));
      } else {
        res.statusCode = 503;
        res.end('{}');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const client = new HttpMediaClient({ endpoint, apiKey: 'k-test', visionModel: 'vision-x', transcribeModel: 'speech-x' });

  const img = await client.describeImage({ mime: 'image/png', bytes: makePng(), hint: 'kho' });
  assert.deepEqual(img, { description: 'Bao gạo ST25', visibleText: '5kg' });
  const chat = JSON.parse(seen[0].raw.toString('utf8'));
  assert.equal(seen[0].auth, 'Bearer k-test');
  assert.equal(chat.model, 'vision-x');
  const part = chat.messages[1].content.find((c) => c.type === 'image_url');
  assert.match(part.image_url.url, /^data:image\/png;base64,/);

  const speech = await client.transcribe({ bytes: Buffer.from('RIFFxxxx'), mime: 'audio/wav' });
  assert.deepEqual(speech, { text: 'Giao thứ Sáu nhé' });
  assert.match(seen[1].type, /^multipart\/form-data; boundary=/);
  const form = seen[1].raw.toString('latin1');
  assert.match(form, /name="model"\r\n\r\nspeech-x/);
  assert.match(form, /name="file"; filename="audio\.wav"/);

  const down = new HttpMediaClient({ endpoint: `${endpoint}/`, visionModel: 'v', timeoutMs: 500 });
  server.removeAllListeners('request');
  server.on('request', (_req, res) => { res.statusCode = 429; res.end('{}'); });
  await assert.rejects(down.describeImage({ mime: 'image/png', bytes: makePng() }), (err) => err.status === 429 && err.transient === true);
  server.removeAllListeners('request');
  server.on('request', (_req, res) => { res.statusCode = 400; res.end('{}'); });
  await assert.rejects(down.describeImage({ mime: 'image/png', bytes: makePng() }), (err) => err.status === 400 && err.transient === false);
});

const rawOf = (engine, jobId) => engine.db.prepare('SELECT id, scope_id, raw_cipher FROM media_items WHERE job_id = ?').get(jobId);
const forbiddenWith = (code) => (err) => err.status === 403 && err.details.code === code;

test('media settings: install default is off without a media client and on with one; the install switch overrides both', (t) => {
  const without = mediaEngine(t, { client: null });
  assert.throws(() => send(without.engine, 'image/png', makePng()), forbiddenWith('E-media-person-memory-007'));
  assert.equal(without.engine.getScopeSettings({ scopeId: SCOPE, principalId: 'alice' }).effective.mediaEnabled, false);
  assert.equal(send(mediaEngine(t, { client: null, mediaEnabled: true }).engine, 'image/png', makePng()).status, 'queued');
  assert.equal(send(mediaEngine(t).engine, 'image/png', makePng()).status, 'queued');
  assert.throws(() => send(mediaEngine(t, { mediaEnabled: false }).engine, 'image/png', makePng()), forbiddenWith('E-media-person-memory-007'));
});

test('media settings: an owner override wins in both directions and null returns to the install default', (t) => {
  const { engine } = mediaEngine(t);
  const set = (patch) => engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch });
  const off = set({ mediaEnabled: false });
  assert.deepEqual([off.settings, off.effective.mediaEnabled, off.defaults.mediaEnabled], [{ mediaEnabled: false }, false, true]);
  assert.throws(() => send(engine, 'image/png', makePng(1)), forbiddenWith('E-media-person-memory-007'));
  assert.equal(set({ mediaEnabled: true }).effective.mediaEnabled, true);
  assert.equal(send(engine, 'image/png', makePng(1)).status, 'queued');
  assert.deepEqual(set({ mediaEnabled: null }).settings, {});
  assert.equal(send(engine, 'image/png', makePng(2)).status, 'queued', 'back to the install default (on)');
});

test('media settings: scope override can enable media on a disabled install, and other scopes keep the install default', async (t) => {
  const { engine } = mediaEngine(t, { mediaEnabled: false, grants: { [SCOPE]: { alice: 'rw' }, other: { alice: 'rw' } } });
  engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaEnabled: true } });
  assert.equal(send(engine, 'image/png', makePng(2)).status, 'queued');
  assert.throws(() => engine.ingestMedia({ scopeId: 'other', principalId: 'alice', mime: 'image/png', dataBase64: b64(makePng(2)) }), forbiddenWith('E-media-person-memory-007'));
  const reset = engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaEnabled: null } });
  assert.deepEqual([reset.settings, reset.effective.mediaEnabled], [{}, false]);
  assert.throws(() => send(engine, 'image/png', makePng(3)), forbiddenWith('E-media-person-memory-007'));
  const audit = engine.listAudit({ scopeId: SCOPE, principalId: 'owner' }).items.filter((a) => a.action === 'scope.settings');
  assert.equal(audit.length, 2);
  assert.deepEqual(audit.map((a) => a.details.patch.mediaEnabled).sort(), [null, true]);
});

test('media settings: only the owner may change settings; unknown keys and wrong types are rejected', (t) => {
  const { engine } = mediaEngine(t);
  const attempt = (principalId, patch) => () => engine.setScopeSettings({ scopeId: SCOPE, principalId, patch });
  assert.throws(attempt('alice', { mediaEnabled: false }), (err) => err.status === 403 && err.details.code === 'E-media-person-memory-001');
  assert.throws(attempt('bob', { mediaEnabled: false }), (err) => err.status === 403);
  assert.throws(attempt('owner', { mediaEnabled: 'no' }), (err) => err.status === 400 && err.details.field === 'patch.mediaEnabled');
  assert.throws(attempt('owner', { colour: true }), (err) => err.status === 400 && err.details.field === 'patch.colour');
  assert.throws(attempt('owner', {}), (err) => err.status === 400);
  assert.throws(attempt('owner', undefined), (err) => err.status === 400);
  assert.equal(engine.getScopeSettings({ scopeId: SCOPE, principalId: 'bob' }).effective.mediaStoreRaw, false, 'readers can see the effective settings');
  assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM scope_settings').get().n, 0, 'rejected patches write nothing');
});

test('media settings: turning media off after a file was queued fails that job with E-media-person-memory-007 and drops its bytes', async (t) => {
  const { engine, client } = mediaEngine(t);
  const queued = send(engine, 'image/png', makePng(11));
  engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaEnabled: false } });
  assert.equal(jobRow(engine, queued.jobId).status, 'dead', 'the pending job is dropped as soon as media is turned off');
  assert.equal(engine.db.prepare('SELECT pending_cipher FROM media_items WHERE job_id = ?').get(queued.jobId).pending_cipher, null);
  assert.equal((await engine.processMediaJobs()).processed, 0);
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }).errorCode, 'E-media-person-memory-007');
  assert.equal(client.calls.describe.length, 0);
  assert.deepEqual(Object.keys(payloadOf(engine, jobRow(engine, queued.jobId))).sort(), ['mediaSha256', 'mime', 'size']);
});

test('media raw storage: off by default; when the scope turns it on the bytes stay encrypted and decryptable', async (t) => {
  const { engine } = mediaEngine(t);
  const png = makePng(12);
  const plain = send(engine, 'image/png', png);
  await engine.processMediaJobs();
  assert.equal(rawOf(engine, plain.jobId).raw_cipher, null);

  engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaStoreRaw: true } });
  const kept = send(engine, 'image/png', makePng(13));
  await engine.processMediaJobs();
  const row = rawOf(engine, kept.jobId);
  assert.ok(Buffer.from(row.raw_cipher).length > makePng(13).length, 'nonce and tag are stored with the ciphertext');
  assert.ok(!Buffer.from(row.raw_cipher).includes(makePng(13).subarray(0, 8)), 'ciphertext does not contain the file');
  assert.ok(engine.decBytes(SCOPE, row.id, row.raw_cipher).equals(makePng(13)));
  assert.throws(() => engine.decBytes(SCOPE, 'med_other', row.raw_cipher), 'AAD binds the blob to its media item');
  assert.equal(payloadOf(engine, jobRow(engine, kept.jobId)).dataBase64, undefined, 'job payload still drops the bytes');
});

test('media raw storage: switching it off purges every stored blob in that scope only, and is audited', async (t) => {
  const { engine } = mediaEngine(t, { mediaStoreRaw: true, grants: { [SCOPE]: { alice: 'rw' }, other: { alice: 'rw' } } });
  const a = send(engine, 'image/png', makePng(14));
  const b = engine.ingestMedia({ scopeId: 'other', principalId: 'alice', mime: 'image/png', dataBase64: b64(makePng(15)) });
  await engine.processMediaJobs({ limit: 5 });
  assert.ok(rawOf(engine, a.jobId).raw_cipher && rawOf(engine, b.jobId).raw_cipher, 'install default keeps raw bytes');

  const off = engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaStoreRaw: false } });
  assert.equal(off.effective.mediaStoreRaw, false);
  assert.equal(rawOf(engine, a.jobId).raw_cipher, null);
  assert.ok(rawOf(engine, b.jobId).raw_cipher, 'other scope is untouched');
  const purge = engine.listAudit({ scopeId: SCOPE, principalId: 'owner' }).items.find((x) => x.action === 'media.raw.purge');
  assert.deepEqual(purge.details, { purged: 1 });
  assert.equal(engine.setScopeSettings({ scopeId: SCOPE, principalId: 'owner', patch: { mediaStoreRaw: false } }).effective.mediaStoreRaw, false, 'no-op change is fine');
});

test('media raw storage: purgeMediaRaw is owner-only, and retracting a media source erases its stored bytes', async (t) => {
  const { engine } = mediaEngine(t, { mediaStoreRaw: true });
  const first = send(engine, 'image/png', makePng(16));
  const second = send(engine, 'image/png', makePng(17));
  await engine.processMediaJobs({ limit: 2 });
  assert.throws(() => engine.purgeMediaRaw({ scopeId: SCOPE, principalId: 'alice' }), (err) => err.status === 403 && err.details.code === 'E-media-person-memory-001');
  assert.ok(rawOf(engine, first.jobId).raw_cipher);

  const { sourceId } = engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: first.jobId });
  engine.retractSource({ scopeId: SCOPE, sourceId, principalId: 'alice' });
  assert.equal(rawOf(engine, first.jobId).raw_cipher, null);
  assert.ok(rawOf(engine, second.jobId).raw_cipher, 'only the retracted source loses its bytes');

  assert.deepEqual(engine.purgeMediaRaw({ scopeId: SCOPE, principalId: 'owner' }), { scopeId: SCOPE, purged: 1 });
  assert.equal(rawOf(engine, second.jobId).raw_cipher, null);
});

test('media settings over HTTP and MCP: owner-only writes, effective values on read, 403 E-media-person-memory-007 when off', async (t) => {
  const { call, engine } = await serve(t);
  const read = await call('GET', '/settings/scope', { token: 'tok-bob', query: { scopeId: SCOPE } });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.effective, { mediaEnabled: true, mediaStoreRaw: false, personProfiles: 'consent' });
  const denied = await call('POST', '/settings/scope', { token: 'tok-alice', body: { scopeId: SCOPE, patch: { mediaEnabled: false } } });
  assert.deepEqual([denied.status, denied.body.details.code], [403, 'E-media-person-memory-001']);
  const written = await call('POST', '/settings/scope', { token: 'tok-owner', body: { scopeId: SCOPE, patch: { mediaEnabled: false } } });
  assert.deepEqual([written.status, written.body.effective.mediaEnabled], [200, false]);
  const blocked = await call('POST', '/media/ingest', { body: { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(makePng(18)) } });
  assert.deepEqual([blocked.status, blocked.body.details.code], [403, 'E-media-person-memory-007']);
  assert.equal((await call('POST', '/media/purge-raw', { token: 'tok-owner', body: { scopeId: SCOPE } })).body.purged, 0);

  const rpc = async (principalId, args) => JSON.parse((await handleMcpMessage(engine, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_scope_settings', arguments: args } }, { principalId })).result.content[0].text);
  assert.equal((await rpc('alice', { scopeId: SCOPE })).effective.mediaEnabled, false);
  assert.equal((await rpc('owner', { scopeId: SCOPE, patch: { mediaEnabled: true, mediaStoreRaw: true } })).effective.mediaStoreRaw, true);
  assert.equal((await rpc('alice', { scopeId: SCOPE, patch: { mediaEnabled: false } })).details.code, 'E-media-person-memory-001');
});

test('the file signature must match the declared mime, so a renamed file never reaches ffmpeg', async (t) => {
  const { engine } = mediaEngine(t);
  const bad = (mime, buf) => {
    try { send(engine, mime, buf); } catch (e) { return e; }
    return null;
  };
  for (const [mime, buf] of [
    ['image/png', JPEG_HEAD], ['image/jpeg', makePng(1)], ['image/webp', makePng(1)],
    ['video/mp4', EBML_HEAD], ['video/webm', ISO_HEAD], ['video/quicktime', Buffer.from('#EXTM3U\nhttp://x/')],
  ]) {
    const err = bad(mime, Buffer.concat([buf, Buffer.alloc(32)]));
    assert.equal(err?.details?.code, E.invalid, mime);
    assert.equal(err.details.field, 'dataBase64');
  }
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  for (const [mime, buf] of [['image/webp', webp], ['image/jpeg', JPEG_HEAD], ['video/webm', fakeVideo(5, '', EBML_HEAD)], ['video/quicktime', fakeVideo(5)]]) {
    assert.equal(send(engine, mime, buf).status, 'queued', mime);
  }
  assert.equal(engine.db.prepare("SELECT COUNT(*) AS n FROM memory_queue WHERE kind = 'media'").get().n, 4, 'rejected files created no job');
});

test('ffprobe and ffmpeg run with a file-only protocol whitelist and a fixed demuxer before -i', async (t) => {
  const { engine, tmp } = mediaEngine(t);
  const log = join(tmp, '..', `tool-log-${process.pid}-${Date.now()}.jsonl`);
  process.env.FAKE_TOOL_LOG = log;
  t.after(() => { delete process.env.FAKE_TOOL_LOG; });
  send(engine, 'video/mp4', fakeVideo(12));
  send(engine, 'video/webm', fakeVideo(12, '', EBML_HEAD));
  assert.equal((await engine.processMediaJobs({ limit: 2 })).done, 2);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  rmSync(log, { force: true });
  assert.ok(calls.length >= 6);
  const fmts = new Set();
  for (const [tool, ...args] of calls) {
    const i = args.indexOf('-i');
    const head = i === -1 ? args : args.slice(0, i);
    const w = head.indexOf('-protocol_whitelist');
    assert.ok(w !== -1 && head[w + 1] === 'file', `${tool} limits protocols to file`);
    const f = head.indexOf('-f');
    assert.ok(f !== -1 && ['mov', 'matroska'].includes(head[f + 1]), `${tool} fixes the input format`);
    fmts.add(head[f + 1]);
  }
  assert.deepEqual([...fmts].sort(), ['matroska', 'mov']);
});

test('media jobs extend their lease at every step and give up past the 14-minute job budget', async (t) => {
  const clock = fakeClock();
  const { engine } = mediaEngine(t, {
    now: clock,
    client: fakeClient({ describe: () => { clock.advance(5 * 60_000); return { description: MILK, visibleText: '' }; } }),
  });
  const queued = send(engine, 'video/mp4', fakeVideo(35));
  const run = await engine.processMediaJobs();
  assert.equal(run.failed, 1);
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: queued.jobId }).errorCode, E.tooLarge);
  const job = jobRow(engine, queued.jobId);
  assert.equal(job.status, 'done');
  assert.deepEqual(Object.keys(payloadOf(engine, job)).sort(), ['mediaSha256', 'mime', 'size']);
});

test('sending a file whose earlier source was retracted starts a new job instead of answering duplicate', async (t) => {
  const { engine } = mediaEngine(t);
  const png = makePng(21);
  const first = send(engine, 'image/png', png);
  await engine.processMediaJobs();
  const done = engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: first.jobId });
  assert.equal(send(engine, 'image/png', png).status, 'duplicate');
  engine.retractSource({ scopeId: SCOPE, principalId: 'alice', sourceId: done.sourceId });
  const again = send(engine, 'image/png', png);
  assert.equal(again.status, 'queued');
  assert.notEqual(again.jobId, first.jobId);
  await engine.processMediaJobs();
  assert.equal(engine.mediaStatus({ scopeId: SCOPE, principalId: 'alice', jobId: again.jobId }).status, 'done');
  assert.equal(engine.listSources({ scopeId: SCOPE, principalId: 'alice' }).items.filter((x) => x.kind === 'media' && !x.retractedAt).length, 1);
});

test('an oversized or endless endpoint response is cut off at 1 MB instead of being buffered', async (t) => {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.write('{"choices":[{"message":{"content":"');
    const timer = setInterval(() => res.write('x'.repeat(65_536)), 1);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const client = new HttpMediaClient({ endpoint: `http://127.0.0.1:${server.address().port}`, visionModel: 'v', timeoutMs: 20_000 });
  await assert.rejects(client.describeImage({ mime: 'image/png', bytes: makePng() }), (err) => /too large/.test(err.message) && err.transient === false);
});

test('only one media upload is accepted at a time, and public or read-only tokens never get the large body limit', async (t) => {
  const { engine } = mediaEngine(t, { mediaMaxBytes: 300_000 });
  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
      'tok-pub': { principalId: 'alice', kind: 'public' },
    },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const port = server.address().port;
  const post = (token, body) => fetch(`http://127.0.0.1:${port}/api/deepsea/media/ingest`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const bigBody = { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(pngOfSize(280_000, 2)) };

  const pub = await post('tok-pub', bigBody);
  assert.equal(pub.status, 413, 'public tokens keep the small limit');
  const reader = await post('tok-bob', bigBody);
  assert.equal(reader.status, 413, 'a read-only principal keeps the small limit');

  // Hold the slot with an unfinished upload, then try a second upload.
  const { request } = await import('node:http');
  const slow = request({ host: '127.0.0.1', port, path: '/api/deepsea/media/ingest', method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json', 'content-length': 100_000 } });
  slow.on('error', () => {});
  slow.write('{"scopeId":');
  await new Promise((r) => setTimeout(r, 100));
  const second = await post('tok-alice', { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(makePng(30)) });
  assert.equal(second.status, 429);
  assert.equal(second.headers.get('retry-after'), '1');
  slow.destroy();
  await new Promise((r) => setTimeout(r, 100));
  const third = await post('tok-alice', { scopeId: SCOPE, mime: 'image/png', dataBase64: b64(makePng(31)) });
  assert.equal(third.status, 200, 'the slot is released when the first upload ends');
});

test('a public or read-only caller sending slowly never takes the upload slot from an allowed caller', async (t) => {
  const { engine } = mediaEngine(t, { mediaMaxBytes: 300_000 });
  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
      'tok-pub': { principalId: 'alice', kind: 'public' },
    },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const port = server.address().port;
  const { request } = await import('node:http');
  const slowSend = (token) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/deepsea/media/ingest', method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': 100_000 } });
    req.on('error', () => {});
    req.write('{"scopeId":');
    return req;
  };
  const slow = [slowSend('tok-pub'), slowSend('tok-bob')];
  await new Promise((r) => setTimeout(r, 100));
  const res = await fetch(`http://127.0.0.1:${port}/api/deepsea/media/ingest`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: SCOPE, mime: 'image/png', dataBase64: b64(makePng(40)) }),
  });
  assert.equal(res.status, 200, 'slow public/read-only senders do not hold the slot');
  for (const r of slow) r.destroy();
});

test('HttpMediaClient omits reasoning_effort when unset, sends it when set, and clamps timeoutMs', async (t) => {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ description: 'img', visibleText: '' }) } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const c1 = new HttpMediaClient({ endpoint, visionModel: 'v1', timeoutMs: 10 });
  assert.equal(c1.timeoutMs, 50);
  await c1.describeImage({ mime: 'image/png', bytes: makePng() });
  assert.equal(Object.hasOwn(bodies[0], 'reasoning_effort'), false);

  const c2 = new HttpMediaClient({ endpoint, visionModel: 'v1', reasoningEffort: 'medium', timeoutMs: 999_999 });
  assert.equal(c2.timeoutMs, 300_000);
  await c2.describeImage({ mime: 'image/png', bytes: makePng() });
  assert.equal(bodies[1].reasoning_effort, 'medium');
});
