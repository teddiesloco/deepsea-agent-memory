// Regression tests for E5 + Cross-Encoder rerank calibration and post-rerank recency tie-breaking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HashingEncoder } from '../src/encoder.js';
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
