// Regression tests for the 2026-12-13 retrieval audit fixes (#2-#9 P1, #23 P2) and recency awareness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../src/text.js';
import { parseTimeWindow } from '../src/time_window.js';
import { extractIdentifiers, strictContentTerms } from '../src/features/recall.js';
import { caught, code, makeEngine } from './helpers.js';

test('#2 P1: conversational Vietnamese filler words do not cause false abstention', async (t) => {
  const e = makeEngine();
  t.after(() => e.close());
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'owner',
    sourceId: 'wifi-1',
    content: 'Wifi miễn phí tốc độ 100Mbps phủ toàn bộ homestay; mật mã kết nối ghi trên thẻ phòng.',
  });
  await e.drainQueue({});

  const res = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Anh ơi cho em hỏi xíu, mình muốn biết wifi ở homestay có mạnh không nhé ạ?',
  });
  assert.equal(res.abstained, false);
  assert.equal(res.items[0].source.sourceId, 'wifi-1');
});

test('#3 P1: calendar dates are excluded from extractIdentifiers while Unicode boundaries keep real codes', () => {
  assert.deepEqual(extractIdentifiers('Lịch giao ngày 2026-12-20 hoặc 20/12/2026'), []);
  assert.deepEqual(extractIdentifiers('Kiểm tra mã HD-2026-MP01 và ND-70 nhé'), ['hd-2026-mp01', 'nd-70']);
  // Adjacent Vietnamese diacritics must not break identifier detection.
  assert.deepEqual(extractIdentifiers('Hợp đồng mã INV-8842 đã thanh toán chưa?'), ['inv-8842']);
});

test('#4 P1: capitalized word starting a second sentence is not misclassified as an absent proper entity', async (t) => {
  const e = makeEngine();
  t.after(() => e.close());
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'owner',
    sourceId: 'rule-1',
    content: 'Mỗi xe máy chỉ được chở tối đa 2 người lớn theo quy định an toàn.',
  });
  await e.drainQueue({});

  const ok = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Gia đình đi ba người. Chúng tôi có được chở ba trên một xe máy không?',
  });
  assert.equal(ok.abstained, false);
  assert.equal(ok.items[0].source.sourceId, 'rule-1');

  // Genuine mid-sentence unknown proper name still triggers absent_entity abstention.
  const absent = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Chính sách chở người của Thiên Hà Xanh quy định thế nào?',
  });
  assert.equal(absent.abstained, true);
  assert.equal(absent.abstainReason, 'absent_entity');
});

test('#5 P1: accented content words (chó, chở, cửa, đồ, độ, mã, bơi, đăng) are preserved in indexing and unaccented queries', async (t) => {
  const toks = tokenize('Chó mèo không lên giường, cửa mở, bãi đỗ xe, giặt đồ, tốc độ, mã giảm giá, hồ bơi, đăng ký');
  const exacts = new Set(toks.map((x) => x.exact));
  for (const w of ['chó', 'cửa', 'đỗ', 'đồ', 'độ', 'mã', 'bơi', 'đăng']) {
    assert.ok(exacts.has(w), `tokenize must keep accented word "${w}"`);
  }
  const content = new Set(strictContentTerms('Hồ bơi và cửa hàng đăng ký mã giặt đồ có nhận chó không?').map((x) => x.exact));
  for (const w of ['bơi', 'cửa', 'đăng', 'mã', 'đồ', 'chó']) {
    assert.ok(content.has(w), `strictContentTerms must keep accented word "${w}"`);
  }

  const e = makeEngine();
  t.after(() => e.close());
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 's-open', content: 'Tiệm Cát Vàng mở cửa từ 7:00 đến 22:00 mỗi ngày.' });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 's-list', content: 'Nhóm Sao Biển gồm Nhà Gió, Hải Âu, Minh An và Tiệm Cát Vàng.' });
  await e.drainQueue({});

  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'tiem cat vang mo cua may gio' });
  assert.equal(r.abstained, false);
  assert.equal(r.items[0].source.sourceId, 's-open');
});

test('#6 P1: duration phrases like "3 ngày 2 đêm" are not time windows; time windows with unknown content still abstain', async (t) => {
  const now = Date.parse('2026-12-13T03:00:00Z');
  assert.equal(parseTimeWindow('Combo 3 ngày 2 đêm cho 2 người', now), null);
  assert.equal(parseTimeWindow('Hủy trước 7 ngày đầu được hoàn tiền', now), null);
  assert.ok(parseTimeWindow('3 ngày qua có đơn nào?', now));
  assert.ok(parseTimeWindow('last 5 days summary', now));

  const e = makeEngine();
  t.after(() => e.close());
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'today-1', content: 'Hôm nay kho Đà Nẵng nhập thêm 20 máy in nhiệt.', eventDate: now });
  await e.drainQueue({});

  const bad = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'Hôm nay công ty Thiên Hà Xanh chốt đơn gì?', now });
  assert.equal(bad.abstained, true);
});

test('#7 P1: same-authority facts supersede by default, listFacts orders newest first, and recall prefers newer updates', async (t) => {
  const e = makeEngine();
  t.after(() => e.close());

  const f1 = e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Phòng đôi', predicate: 'giá', value: '550.000đ' });
  assert.equal(f1.verdict, 'append');
  const f2 = e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Phòng đôi', predicate: 'giá', value: '620.000đ' });
  assert.equal(f2.verdict, 'supersede');
  const active = e.listFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Phòng đôi', predicate: 'giá' }).items;
  assert.deepEqual(active.map((x) => x.value), ['620.000đ']);

  // Multi-valued facts still keep both values when requested, ordered newest first.
  e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Kho', predicate: 'chi nhánh', value: 'Hà Nội', multiValued: true });
  e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Kho', predicate: 'chi nhánh', value: 'Đà Nẵng', multiValued: true });
  const multi = e.listFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Kho', predicate: 'chi nhánh' }).items;
  assert.equal(multi.length, 2);

  // Recall prefers newer dated update for recency queries.
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'price-jan', content: 'Bảng giá phòng Nhà Gió Homestay (ban hành ngày 05/01/2026): phòng đôi 550.000đ/đêm.' });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'price-oct', content: 'Thông báo ngày 20/09/2026: từ ngày 01/10/2026 giá phòng đôi của Nhà Gió Homestay điều chỉnh thành 620.000đ/đêm.' });
  await e.drainQueue({});

  const latest = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'Giá phòng đôi Nhà Gió Homestay hiện nay là bao nhiêu?' });
  assert.equal(latest.abstained, false);
  assert.equal(latest.items[0].source.sourceId, 'price-oct');
});

test('#8 P1: recallLayered preserves verifiedFacts, activeLessons, and vaultMatches when memory records match', async (t) => {
  const e = makeEngine();
  t.after(() => e.close());
  e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'pricing', label: 'Bảng giá' });
  e.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: 'doc-1', content: 'Chính sách chiết khấu đại lý cấp 1 áp dụng cho đơn hàng nước mắm Phú Quốc.' });
  e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Nước mắm Phú Quốc', predicate: 'chiết khấu đại lý cấp 1', value: '12%' });
  e.recordLesson({ scopeId: 'acme', principalId: 'owner', branch: 'directive', text: 'Luôn kiểm tra hạn mức chiết khấu nước mắm Phú Quốc trước khi báo giá đại lý.', sourceIds: ['doc-1'] });
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'owner', branchId: 'pricing', text: 'Chiết khấu đại lý cấp 1 nước mắm Phú Quốc niêm yết 12%.' });
  await e.drainQueue({});

  const layered = await e.recallLayered({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'chiết khấu đại lý cấp 1 nước mắm Phú Quốc',
    depth: 'auto',
  });
  assert.equal(layered.abstained, false);
  assert.ok(layered.items.length >= 1, 'should return matching memory records');
  assert.ok(layered.verifiedFacts.length >= 1, 'recallLayered must carry verifiedFacts');
  assert.ok(layered.activeLessons.length >= 1, 'recallLayered must carry activeLessons');
  assert.ok(layered.vaultMatches.length >= 1, 'recallLayered must carry vaultMatches');
  assert.match(layered.context, /<verified_facts>/);
});

test('#9 P1: resolveFact blocks self-approval, rw overriding owner facts, and bounded sessions', async (t) => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'rw' } } });
  t.after(() => e.close());
  e.recordFact({ scopeId: 'acme', principalId: 'owner', subject: 'Cước ship', predicate: 'phí', value: '30.000đ', authorityRank: 4 });
  const disp = await caught(() => e.recordFact({ scopeId: 'acme', principalId: 'bob', subject: 'Cước ship', predicate: 'phí', value: '10.000đ', authorityRank: 2 }));
  assert.equal(disp.code, code(10));
  const factId = disp.details.factId;

  const selfErr = await caught(() => e.resolveFact({ scopeId: 'acme', principalId: 'bob', factId, choice: 'accept' }));
  assert.equal(selfErr.code, code(9));

  const rankErr = await caught(() => e.resolveFact({ scopeId: 'acme', principalId: 'alice', factId, choice: 'accept' }));
  assert.equal(rankErr.code, code(9));

  const boundedErr = await caught(() => e.resolveFact({ scopeId: 'acme', principalId: 'owner', factId, choice: 'accept', session: { bounded: true } }));
  assert.equal(boundedErr.code, code(11));

  const ok = e.resolveFact({ scopeId: 'acme', principalId: 'owner', factId, choice: 'accept' });
  assert.equal(ok.status, 'active');
  assert.equal(ok.value, '10.000đ');
});

test('#23 P2: queryEntitiesAsOf finds entities directly via en: HMAC prefix', (t) => {
  const e = makeEngine();
  t.after(() => e.close());
  const now = e.now();
  e.upsertEntityVersion({
    scopeId: 'acme',
    principalId: 'owner',
    externalKey: 'partner-01',
    name: 'Công ty Logistics Sài Gòn',
    entityType: 'partner',
    attributes: { tier: 'gold' },
    validFrom: now - 1000,
  });

  // Verify the indexed HMAC lookup returns the exact entity without relying on fallback scan.
  const hit = e.db.prepare('SELECT id FROM kg_entities WHERE scope_id = ? AND name_hmac = ?')
    .get('acme', e.ik('en:cong ty logistics sai gon'));
  assert.ok(hit, 'stored name_hmac must use en: prefix');

  const res = e.queryEntitiesAsOf({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Công ty Logistics Sài Gòn',
    asOf: now,
  });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].externalKey, 'partner-01');
});
