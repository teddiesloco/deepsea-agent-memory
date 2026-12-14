import test from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLE, caught, code, fakeClock, makeEngine } from './helpers.js';
import { layerChunks } from '../src/text.js';

const ingest = (e, extra = {}) => e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01', kind: 'chat', revision: 1, content: SAMPLE, meta: { group: 'sales' }, ...extra });

test('versioned ingest writes L0/L1/L2 chunks, SHA-256 hash ledger and history', () => {
  const e = makeEngine();
  const out = ingest(e);
  assert.equal(out.status, 'ingested');
  assert.equal(out.revision, 1);
  const layers = e.db.prepare("SELECT layer, COUNT(*) AS n FROM source_chunks GROUP BY layer ORDER BY layer").all();
  assert.deepEqual(layers.map((l) => [l.layer, l.n]), [['L0', 2], ['L1', 1], ['L2', 1]]);
  const hash = e.db.prepare('SELECT content_hash FROM source_hashes').get().content_hash;
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM source_history').get().n, 1);
});

test('chunks cover 100% of content and never lose a sentence', () => {
  const docs = [SAMPLE, 'Một. Hai! Ba?\nBốn… Năm\n\nSáu 3.5 kg. Bảy', 'Không dấu kết câu', 'Giá 285.000đ/thùng. Hết.'];
  for (const doc of docs) {
    const { L0, L1, L2 } = layerChunks(doc);
    const strip = (s) => s.replace(/\s+/g, '');
    assert.equal(L0.map((c) => c.text).join(''), strip(doc).length ? L0.map((c) => c.text).join('') : '');
    assert.equal(strip(L0.map((c) => c.text).join('')), strip(doc));
    assert.equal(strip(L1.map((c) => c.text).join('')), strip(doc));
    assert.equal(strip(L2.map((c) => c.text).join('')), strip(doc));
    for (const c of L0) assert.equal(doc.slice(c.start, c.end), c.text);
  }
});

test('re-ingesting identical content returns duplicate (003, HTTP 200) and does not grow the source count', async () => {
  const e = makeEngine();
  ingest(e);
  const before = e.db.prepare('SELECT COUNT(*) AS n FROM memory_records').get().n;
  const dup = ingest(e);
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.code, code(3));
  const again = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01', content: SAMPLE });
  assert.equal(again.status, 'duplicate');
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM sources').get().n, 1);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM memory_records').get().n, before);
  const thrown = await caught(() => ingest(e, { onDuplicate: 'throw' }));
  assert.equal(thrown.code, code(3));
  assert.equal(thrown.status, 200);
});

test('revision CAS — stale revise returns 409 (007) and writes nothing', async () => {
  const e = makeEngine();
  ingest(e);
  const ok = e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01', revision: 1, content: 'Chị Lan chốt đơn 15 thùng, giao thứ Bảy.' });
  assert.equal(ok.revision, 2);
  const counts = () => ['sources', 'source_history', 'source_chunks', 'memory_records'].map((t) => e.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const before = counts();
  const err = await caught(() => e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01', revision: 1, content: 'Chị Lan huỷ đơn.' }));
  assert.equal(err.code, code(7));
  assert.equal(err.status, 409);
  assert.deepEqual(counts(), before);
  const gap = await caught(() => ingest(e, { revision: 5, content: 'Chị Lan chốt đơn 20 thùng.' }));
  assert.equal(gap.code, code(7));
  const old = e.traceProvenance({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01' });
  assert.deepEqual(old.revisions.map((r) => r.revision), [1, 2], 'old revision stays in source_history');
});

test('a revision supersedes old records so recall only sees the newest', async () => {
  const e = makeEngine();
  ingest(e);
  e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01', revision: 1, content: 'Chị Lan chốt đơn 15 thùng, giao thứ Bảy.' });
  await e.drainQueue({});
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'chị Lan chốt đơn bao nhiêu thùng' });
  assert.equal(r.items.length, 1);
  assert.match(r.items[0].text, /15 thùng/);
  assert.equal(r.items[0].source.revision, 2);
});

test('retract takes effect immediately; re-ingest with a newer revision restores; old revision is 409 SOURCE_INACTIVE', async () => {
  const e = makeEngine();
  ingest(e);
  await e.drainQueue({});
  assert.equal((await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'chị Lan chốt đơn' })).items.length, 1);
  const out = e.retractSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'chat-2026-11-22-01' });
  assert.ok(out.retractedAt > 0);
  assert.equal(out.affectedChunks, 4);
  assert.equal((await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'chị Lan chốt đơn' })).items.length, 0);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vectors WHERE invalid_at IS NULL').get().n, 0);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM ts_keys').get().n, 0);
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM source_history WHERE action = 'tombstone'").get().n, 1);
  const inactive = await caught(() => ingest(e));
  assert.equal(inactive.code, code(7));
  assert.equal(inactive.errorName, 'SOURCE_INACTIVE');
  const restored = ingest(e, { revision: 2 });
  assert.equal(restored.status, 'restored');
  assert.equal((await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'chị Lan chốt đơn' })).items.length, 1);
});

test('purgeExpired hard-deletes by scope retentionDays and audits before deleting', () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  e.ensureScope('acme', { retentionDays: 30 });
  ingest(e);
  clock.advance(10 * 86_400_000);
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'fresh', content: 'Kho Đà Nẵng nhập 20 can dầu.' });
  clock.advance(25 * 86_400_000);
  const out = e.purgeExpired();
  assert.deepEqual(out, { purgedSources: 1, purgedRecords: 1 });
  assert.deepEqual(e.listSources({ scopeId: 'acme', principalId: 'alice' }).items.map((s) => s.sourceId), ['fresh']);
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM governance_audit WHERE action = 'source.purge'").get().n, 1);
  assert.equal(e.db.prepare("SELECT COUNT(*) AS n FROM source_chunks WHERE source_id = 'chat-2026-11-22-01'").get().n, 0);
});

test('non-owner cannot set owner_explicit trustLevel=4 and channelType is strictly validated', async () => {
  const e = makeEngine();
  // Non-owner defaults to trustLevel = 2; trying to send trustLevel 4 or owner_explicit is blocked 009 (403)
  const defOut = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'def-alice', content: 'Ghi chú mặc định của Alice về kho.' });
  assert.equal(e.db.prepare('SELECT trust_level FROM sources WHERE source_id = ?').get(defOut.sourceId).trust_level, 2);

  for (const badTrust of [4, 'owner_explicit']) {
    const err = await caught(() => e.ingestSource({
      scopeId: 'acme', principalId: 'alice', sourceId: `forge-${badTrust}`, content: 'Cố mạo danh mức tin cậy chủ sở hữu.', trustLevel: badTrust,
    }));
    assert.equal(err.code, code(9));
    assert.equal(err.status, 403);
  }

  // Owner defaults to 4 and may specify 4 / owner_explicit
  const ownerDef = e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'def-owner', content: 'Quyết định chính thức từ chủ sở hữu.' });
  assert.equal(e.db.prepare('SELECT trust_level FROM sources WHERE source_id = ?').get(ownerDef.sourceId).trust_level, 4);

  // Valid channelType: public, paid, private, null, undefined
  for (const ch of ['public', 'paid', 'private', null, undefined]) {
    const ok = e.ingestSource({
      scopeId: 'acme', principalId: 'alice', sourceId: `ch-${String(ch)}`, content: `Nguồn hợp lệ kênh ${String(ch)} tại văn phòng.`, channelType: ch,
    });
    assert.equal(ok.status, 'ingested');
  }
  for (const badCh of ['dm', 'internal', '', 123]) {
    const err = await caught(() => e.ingestSource({
      scopeId: 'acme', principalId: 'alice', sourceId: `bad-ch-${String(badCh)}`, content: 'Nguồn chứa channelType sai định dạng.', channelType: badCh,
    }));
    assert.equal(err.code, 'INVALID_REQUEST');
    assert.equal(err.status, 400);
    assert.match(err.message, /invalid channelType/);
  }
});

test('Security X1: non-owner cannot revise an owner-trust (level 4) source to hijack authority', () => {
  const e = makeEngine({ owners: ['owner'], grants: { acme: { alice: 'rw' } } });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'policy_owner', content: 'Chính sách chính thức từ chủ sở hữu.' });
  assert.throws(
    () => e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'policy_owner', revision: 1, content: 'Nội dung bị thay thế bởi non-owner.' }),
    (err) => err.code === code(9),
  );
  // The owner can still edit their own source
  const ok = e.reviseSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'policy_owner', revision: 1, content: 'Chính sách chính thức bản cập nhật từ chủ sở hữu.' });
  assert.equal(ok.revision, 2);
});

test('Security X2: reviseSource preserves private channel_type so private notes never leak over HTTP recall', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'privnote', channelType: 'private', content: 'Ghi chú riêng tư mã ZEBRAPRIV bản một.' });
  const before = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRAPRIV', deviceLocal: false, allowAbstain: false });
  assert.equal(before.items.length, 0);

  const rev = e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'privnote', revision: 1, content: 'Ghi chú riêng tư mã ZEBRAPRIV bản hai đã sửa.' });
  assert.equal(rev.revision, 2);

  const afterHttp = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRAPRIV', deviceLocal: false, allowAbstain: false });
  assert.equal(afterHttp.items.length, 0, 'revised private source must remain invisible when deviceLocal=false');

  const afterLocal = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRAPRIV', deviceLocal: true, allowAbstain: false });
  assert.equal(afterLocal.items.length, 1);
  assert.match(afterLocal.items[0].text, /bản hai/);
});

test('Security X1b: non-owner cannot overwrite an owner-trust (level 4) source via ingestSource', () => {
  const e = makeEngine({ owners: ['owner'], grants: { acme: { alice: 'rw' } } });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'policy_owner_2', content: 'Quy định gốc của chủ sở hữu.' });
  assert.throws(
    () => e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'policy_owner_2', content: 'Ghi đè qua ingestSource.' }),
    (err) => err.code === code(9),
  );
});

test('Security X2b: private channel_type stays private even if prior revision had deduped records or re-ingested', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  const sharedPara = 'Đoạn trùng lặp dùng để kích hoạt dedup cho kiểm thử bảo mật kênh riêng tư.';
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'other_pub', content: sharedPara });
  // Rev 1 is private with its own passage
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_dedup', channelType: 'private', content: 'Bí mật riêng tư ZEBRADEDUP01.' });
  // Rev 2 has content duplicating an existing passage -> all records of rev 2 are deduped
  e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_dedup', revision: 1, content: sharedPara });
  // Rev 3 edits the secret content -> must still keep channel_type = private!
  e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_dedup', revision: 2, content: 'Bí mật riêng tư ZEBRADEDUP03 mới.' });
  const afterHttp = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRADEDUP03', deviceLocal: false, allowAbstain: false });
  assert.equal(afterHttp.items.length, 0);
  // Even when re-ingesting via ingestSource without passing channelType, it stays private
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_dedup', content: 'Bí mật riêng tư ZEBRADEDUP04 qua ingest.' });
  const afterIngestHttp = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRADEDUP04', deviceLocal: false, allowAbstain: false });
  assert.equal(afterIngestHttp.items.length, 0);
});

test('Security X2c: rev 1 private duplicating public content keeps its own private record and stays private on rev 2 (ZEBRAEDGE77), and trust-4 blocks non-owner even on duplicate content', async () => {
  const e = makeEngine({ owners: ['owner'], grants: { acme: { alice: 'rw' } } });
  const sharedP = 'Đoạn văn công khai trùng khớp hoàn toàn để dedup 100% bản ghi revision một.';
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'pub_seed', content: sharedP });
  const r1 = e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_all_dedup', channelType: 'private', content: `${sharedP}\n\n${sharedP}` });
  assert.equal(r1.records, 1);
  assert.equal(r1.deduped, 1);
  assert.equal(e.db.prepare("SELECT channel_type FROM sources WHERE scope_id = 'acme' AND source_id = 'priv_all_dedup'").get().channel_type, 'private');

  e.reviseSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'priv_all_dedup', revision: 1, content: 'Bí mật tuyệt đối ZEBRAEDGE77 không được lộ qua HTTP.' });
  const httpRes = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRAEDGE77', deviceLocal: false, allowAbstain: false });
  assert.equal(httpRes.items.length, 0);
  const localRes = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'ZEBRAEDGE77', deviceLocal: true, allowAbstain: false });
  assert.equal(localRes.items.length, 1);

  // A non-owner sending the same content into the owner's trust-4 source is also blocked 403 instead of returning a duplicate
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'owner_locked', content: 'Quy tắc gốc không được mạo danh.' });
  assert.throws(
    () => e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'owner_locked', content: 'Quy tắc gốc không được mạo danh.' }),
    (err) => err.code === code(9),
  );
});
