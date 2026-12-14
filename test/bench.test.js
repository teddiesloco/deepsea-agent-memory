import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BM25 } from '../bench/bm25.js';
import { hitAt, reciprocalRank, summarize, dedupe, runSuite, viSuiteFromFixture } from '../bench/runner.js';
import { locomoSuite, sessionDate } from '../bench/locomo.js';

const fixture = JSON.parse(readFileSync(new URL('../bench/fixtures/vi-sme-v1.json', import.meta.url), 'utf8'));
const ANSWERABLE = ['formal', 'conversational', 'no_diacritics', 'paraphrase', 'date_time', 'multi_sentence', 'latest_value'];

test('BM25 ranks the obvious document first, folds diacritics and never abstains', () => {
  const idx = new BM25()
    .add('a', 'Giá thuê xe máy Vision là 170.000đ mỗi ngày.')
    .add('b', 'Homestay nhận phòng lúc 14:00 và trả phòng lúc 12:00.')
    .add('c', 'Tiệm bán mực một nắng và cá khô.');
  assert.equal(idx.search('giá thuê xe Vision')[0].id, 'a');
  assert.equal(idx.search('nhan phong luc may gio')[0].id, 'b');
  const none = idx.search('zzz qqq', 2);
  assert.equal(none.length, 2);
  assert.ok(none.every((h) => h.score === 0));
});

test('hit@k, MRR, dedupe and abstain metrics on hand-made inputs', () => {
  assert.equal(hitAt(['x', 'g'], ['g'], 1), false);
  assert.equal(hitAt(['x', 'g'], ['g'], 2), true);
  assert.equal(reciprocalRank(['x', 'y', 'g'], ['g']), 1 / 3);
  assert.equal(reciprocalRank(['x'], ['g']), 0);
  assert.deepEqual(dedupe(['a', 'b', 'a', 'c']), ['a', 'b', 'c']);
  const m = summarize([
    { category: 'c', answerable: true, gold: ['g'], ranked: ['g'], empty: false, abstained: false, ms: 1 },
    { category: 'c', answerable: true, gold: ['g'], ranked: ['x', 'g'], empty: false, abstained: false, ms: 2 },
    { category: 'c', answerable: true, gold: ['g'], ranked: [], empty: true, abstained: true, ms: 3 },
    { category: 'u', answerable: false, gold: [], ranked: [], empty: true, abstained: true, ms: 4 },
    { category: 'u', answerable: false, gold: [], ranked: ['x'], empty: false, abstained: true, ms: 5 },
    { category: 'u', answerable: false, gold: [], ranked: ['x'], empty: false, abstained: false, ms: 6 },
  ]);
  assert.equal(m['hit@1'], 0.3333);
  assert.equal(m['hit@5'], 0.6667);
  assert.equal(m['mrr@10'], 0.5);
  assert.equal(m.abstainRateAnswerable, 0.3333);
  assert.equal(m.correctAbstainRate, 0.6667);
  assert.equal(m.p50Ms, 3);
  assert.equal(m.p95Ms, 6);
});

test('vi-sme-v1 fixture is complete and consistent', () => {
  const ids = new Set(fixture.documents.map((d) => d.id));
  assert.equal(ids.size, fixture.documents.length, 'duplicate document ids');
  assert.ok(fixture.documents.length >= 70 && fixture.documents.length <= 100);
  assert.ok(fixture.questions.length >= 320);
  const texts = new Set();
  const counts = {};
  for (const q of fixture.questions) {
    assert.ok(!texts.has(q.question.toLowerCase()), `duplicate question: ${q.question}`);
    texts.add(q.question.toLowerCase());
    counts[q.category] = (counts[q.category] || 0) + 1;
    if (q.category === 'unanswerable') assert.deepEqual(q.gold, []);
    else {
      assert.ok(ANSWERABLE.includes(q.category), `unknown category ${q.category}`);
      assert.ok(q.gold.length > 0);
      for (const g of q.gold) assert.ok(ids.has(g), `unknown gold ${g}`);
    }
  }
  for (const c of ANSWERABLE) assert.ok(counts[c] >= 30, `${c}: ${counts[c]}`);
  assert.ok(counts.unanswerable >= 60);
  assert.ok(fixture.questions.length - counts.unanswerable >= 250);
  for (const q of fixture.questions.filter((x) => x.category === 'no_diacritics')) {
    assert.equal(q.question, q.question.normalize('NFD').replace(/[̀-ͯ]/g, ''), q.question);
  }
});

test('LoCoMo conversion: one document per turn, dated, adversarial is unanswerable', () => {
  assert.equal(sessionDate('1:56 pm on 8 May, 2023'), '2023-05-08');
  const s = locomoSuite([{
    sample_id: 'conv-x',
    conversation: {
      speaker_a: 'A', speaker_b: 'B', session_1_date_time: '1:00 pm on 3 June, 2023',
      session_1: [{ speaker: 'A', dia_id: 'D1:1', text: 'I adopted a cat.' }, { speaker: 'B', dia_id: 'D1:2', text: 'Nice!', blip_caption: 'a cat' }],
    },
    qa: [
      { question: 'What did A adopt?', evidence: ['D1:1'], category: 4 },
      { question: 'What did B adopt?', evidence: ['D1:2'], category: 5 },
      { question: 'Broken?', evidence: ['D9:9'], category: 1 },
    ],
  }]);
  const sc = s.scopes[0];
  assert.equal(sc.documents[0].text, '[2023-06-03] A: I adopted a cat.');
  assert.match(sc.documents[1].text, /shares a photo: a cat/);
  assert.equal(sc.questions.length, 2);
  assert.deepEqual(sc.questions.map((q) => q.answerable), [true, false]);
  assert.equal(s.notes.length, 1);
});

test('runner end-to-end on 10 vi questions with a fresh temp DB', async () => {
  const suite = viSuiteFromFixture(fixture, { limit: 10 });
  const r = await runSuite(suite);
  assert.equal(r.ingest.documents, fixture.documents.length);
  assert.equal(r.ingest.rejected, 0);
  for (const sys of ['deepsea', 'bm25']) {
    const m = r.systems[sys].overall;
    assert.equal(m.questions, 10);
    assert.ok(m['hit@10'] >= 0 && m['hit@10'] <= 1);
  }
  assert.ok(r.systems.bm25.overall['hit@10'] >= 0.8);
  assert.equal(r.systems.bm25.overall.abstainRateAnswerable, 0);
});

test('runSuite forwards custom encoder and rerank config into the engine', async () => {
  let embedCalls = 0;
  let rerankCalls = 0;
  const customEncoder = {
    model: 'test-custom-encoder',
    supportsRerank: true,
    async embed(texts) {
      embedCalls += texts.length;
      return texts.map(() => [1, 0, 0, 0]);
    },
    async rerank(_q, docs) {
      rerankCalls += 1;
      return docs.map((_d, index) => ({ index, relevance_score: 0.9 - index * 0.05 }));
    },
  };
  const suite = viSuiteFromFixture(fixture, { limit: 3 });
  const r = await runSuite(suite, { encoder: customEncoder, rerank: { mode: 'auto', topK: 5 } });
  assert.equal(r.systems.deepsea.overall.questions, 3);
  assert.ok(embedCalls >= fixture.documents.length + 3, 'custom encoder must be used for ingest and recall');
  assert.ok(rerankCalls >= 1, 'rerank config must be active when custom encoder supports rerank');
});
