// Regression tests for E5 + Cross-Encoder rerank calibration and post-rerank recency tie-breaking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HashingEncoder } from '../src/encoder.js';
import { blendRerankScores, cleanQueryForRerank, DEFAULT_RERANK_CONFIG } from '../src/features/reranker.js';
import { rerankWithMMR } from '../src/features/recall.js';
import { makeEngine } from './helpers.js';

class MockE5WithRerank {
  constructor(rerankScoresFn) {
    this.model = 'intfloat/multilingual-e5-small';
    this.supportsRerank = true;
    this._base = new HashingEncoder({ dim: 64 });
    this._rerankScoresFn = rerankScoresFn;
  }

  async embed(texts) {
    const b = 0.87;
    const s = Math.sqrt(1 - b * b);
    return texts.map((t) => {
      const h = this._base.embedOne(t);
      return [b, ...h.map((x) => x * s)];
    });
  }

  async rerank(query, docs) {
    return this._rerankScoresFn(query, docs);
  }
}

test('neural E5 + cross-encoder abstains on low-confidence unanswerable queries while keeping strong paraphrases', async () => {
  const encoder = new MockE5WithRerank((query, docs) => {
    const isUnans = query.includes('bãi đỗ trực thăng');
    return docs.map((d, index) => ({
      index,
      relevance_score: isUnans ? 0.02 : (d.includes('170.000đ') ? 0.88 : 0.05),
    }));
  });
  const e = makeEngine({ encoder, rerank: { mode: 'auto', topK: 10 } });
  const docs = [
    ['d1', 'Giá thuê xe máy Vision tại cửa hàng là 170.000đ mỗi ngày.'],
    ['d2', 'Homestay nhận phòng lúc 14 giờ chiều và trả phòng trước 12 giờ trưa.'],
    ['d3', 'Cửa hàng nhận giao hàng nội thành Hà Nội trong 2 giờ.'],
    ['d4', 'Phí gửi hành lý tại quầy lễ tân hoàn toàn miễn phí cho khách lưu trú.'],
    ['d5', 'Nhà hàng phục vụ bữa sáng từ 6 giờ 30 đến 9 giờ 30 hàng ngày.'],
    ['d6', 'Chính sách hủy phòng miễn phí nếu báo trước 48 giờ.'],
  ];
  for (const [id, content] of docs) {
    e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: id, content });
  }
  await e.drainQueue({});

  // Same-domain unanswerable question with low cross-encoder relevance must abstain.
  const unans = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Phí bãi đỗ trực thăng sân thượng là bao nhiêu?',
  });
  assert.equal(unans.abstained, true);
  assert.equal(unans.abstainReason, 'insufficient_evidence');

  // Paraphrase question backed by strong cross-encoder relevance must succeed.
  const para = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Chi phí mượn xe ga đi lại một hôm hết bao nhiêu?',
  });
  assert.equal(para.abstained, false);
  assert.equal(para.items[0].source.sourceId, 'd1');
});

test('post-rerank recency tie-breaking keeps newer price update #1 even when cross-encoder scores both equally', async () => {
  const encoder = new MockE5WithRerank((_query, docs) => docs.map((d, index) => ({
    index,
    // Cross-encoder slightly favors the older wording over the newer update by 0.02.
    relevance_score: d.includes('150.000đ') ? 0.90 : (d.includes('170.000đ') ? 0.88 : 0.05),
  })));
  const e = makeEngine({ encoder, rerank: { mode: 'auto', topK: 10 } });
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'price-jan',
    content: 'Tháng 1/2026: Giá thuê xe máy Vision là 150.000đ mỗi ngày.',
    eventDate: '2026-01-10',
  });
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'price-nov',
    content: 'Cập nhật tháng 11/2026: Giá thuê xe máy Vision mới là 170.000đ mỗi ngày.',
    eventDate: '2026-11-15',
  });
  await e.drainQueue({});

  const res = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Giá thuê xe máy Vision hiện tại là bao nhiêu?',
  });
  assert.equal(res.abstained, false);
  assert.equal(res.items[0].source.sourceId, 'price-nov', 'newer update must rank #1 after cross-encoder rerank');
});

test('V6 regression: cleanQueryForRerank strips polite conversational wrappers while preserving formal queries', () => {
  assert.equal(
    cleanQueryForRerank('Chị ơi bên mình ăn sáng có những món gì vậy ạ?'),
    'ăn sáng có những món gì?'
  );
  assert.equal(
    cleanQueryForRerank('Cho em hỏi xíu, xe máy của khách thì gửi ở đâu ạ?'),
    'xe máy của khách thì gửi ở đâu?'
  );
  assert.equal(
    cleanQueryForRerank('Could you please tell me when the contract expires?'),
    'when the contract expires?'
  );
  const formal = 'Hợp đồng HD-2026-MP01 quy định mức phạt chậm bàn giao thế nào?';
  assert.equal(cleanQueryForRerank(formal), formal);
});

test('V6 regression: blendRerankScores relative+absolute calibration promotes sharp paraphrase winner over low-rerank lexical decoy', () => {
  const cands = [
    { r: { id: 'd1', text: 'Decoy lexical overlap', trust_level: 2, created_at: 1 }, score: 1.0 },
    { r: { id: 'd2', text: 'Another unrelated note', trust_level: 2, created_at: 1 }, score: 0.6 },
    { r: { id: 'd3', text: 'True paraphrase answer', trust_level: 2, created_at: 1 }, score: 0.35 },
    { r: { id: 'd4', text: 'Noise passage', trust_level: 2, created_at: 1 }, score: 0.25 },
  ];
  const blended = blendRerankScores(
    cands,
    [
      { index: 0, relevance_score: 0.0005 },
      { index: 1, relevance_score: 0.0008 },
      { index: 2, relevance_score: 0.22 },
      { index: 3, relevance_score: 0.0003 },
    ],
    DEFAULT_RERANK_CONFIG,
    { query: 'Internet speed check?' }
  );
  assert.equal(blended[0].r.id, 'd3');
  assert.equal(blended[0].rerankScore, 0.22);
  assert.ok(blended[0].rerankContrast > 100);
});

test('V6 regression: semantic dedup preserves distinct-source newer-dated policy updates and recency tie-breaker ranks them #1', async () => {
  const encoder = new MockE5WithRerank((_q, docs) => docs.map((d, index) => ({
    index,
    relevance_score: d.includes('1.500.000đ') ? 0.92 : (d.includes('1.800.000đ') ? 0.45 : 0.02),
  })));
  const e = makeEngine({ encoder, rerank: { mode: 'auto', topK: 10 } });
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'fee-old',
    content: 'Bảng phí kế toán trọn gói (ban hành ngày 02/01/2026): doanh nghiệp nhỏ 1.500.000đ/tháng.',
    eventDate: '2026-01-02',
  });
  e.ingestSource({
    scopeId: 'acme',
    principalId: 'alice',
    sourceId: 'fee-new',
    content: 'Thông báo ngày 01/11/2026: từ nay phí kế toán trọn gói doanh nghiệp nhỏ là 1.800.000đ/tháng.',
    eventDate: '2026-11-01',
  });
  await e.drainQueue({});
  const res = await e.recall({
    scopeId: 'acme',
    principalId: 'alice',
    query: 'Phí kế toán trọn gói hiện áp dụng mức nào?',
  });
  assert.equal(res.abstained, false);
  assert.equal(res.items[0].source.sourceId, 'fee-new');
  assert.ok(res.items.some((x) => x.source.sourceId === 'fee-old'), 'older dated policy should not be dropped by semantic dedup');
});

test('V6 regression: rerankWithMMR diversifies multi-chunk results across distinct sources', () => {
  const cands = [
    { r: { id: 'c1', source_id: 's1', text: 'alpha topic detail one' }, score: 1.0 },
    { r: { id: 'c2', source_id: 's1', text: 'completely different paragraph two' }, score: 0.92 },
    { r: { id: 'c3', source_id: 's2', text: 'distinct session evidence three' }, score: 0.88 },
  ];
  const ranked = rerankWithMMR(cands, { lambda: 0.7, limit: 2 });
  assert.deepEqual(ranked.map((x) => x.r.source_id), ['s1', 's2']);
});
