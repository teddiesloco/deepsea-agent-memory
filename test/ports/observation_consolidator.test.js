import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  VERDICTS,
  DEDUP_THRESHOLD,
  DEDUP_TOP_K,
  cosine,
  classifyVerdict,
  pickDedupCandidate,
  applyVerdict,
  consolidate,
} from '../../src/ports/observation_consolidator.js';

// Vector whose cosine with [1, 0, 0] is exactly the desired value.
function unitLike(value) {
  return [value, Math.sqrt(1 - value * value), 0];
}

test('cosine: vector trung huong bang 1, vuong goc bang 0, rong hoac khac do dai bang 0', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([], [1, 0]), 0);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0);
  assert.equal(cosine([0, 0], [0, 0]), 0);
  assert.equal(cosine([3, 4], [6, 8]), 1);
  assert.ok(Math.abs(cosine([1, 0, 0], unitLike(0.98)) - 0.98) < 1e-12);
});

test('hang so: VERDICTS dong bang, nguong 0.97 va topK 5', () => {
  assert.deepEqual(VERDICTS, ['unrelated', 'repeats', 'changes', 'ends']);
  assert.equal(Object.isFrozen(VERDICTS), true);
  assert.equal(DEDUP_THRESHOLD, 0.97);
  assert.equal(DEDUP_TOP_K, 5);
});

test('classifyVerdict: khac chu the (ledger-sink so voi ledger-sync) ra unrelated', () => {
  const observation = { text: 'The ledger-sink service is owned by team Nimbus.' };
  const verdict = classifyVerdict({
    factText: 'The ledger-sync service is owned by team Nimbus.',
    observation,
    similarity: 0.99,
  });
  assert.equal(verdict, 'unrelated');
});

test('classifyVerdict: cung chu the nhung khac don vi so ra unrelated', () => {
  const observation = { subject: 'dung luong vault', aspect: 'capacity', text: 'Dung luong vault la 500 GB.' };
  assert.equal(
    classifyVerdict({ factText: 'Dung luong vault la 2 TB.', observation, similarity: 0.99 }),
    'unrelated',
  );
});

test('classifyVerdict: cung noi dung sau chuan hoa ra repeats', () => {
  const observation = { text: 'The billing-gateway service is owned by team Nimbus.' };
  assert.equal(
    classifyVerdict({
      factText: 'the billing-gateway service is owned by team nimbus.',
      observation,
      similarity: 1,
    }),
    'repeats',
  );
});

test('classifyVerdict: tin hieu ket thuc ra ends (ca tieng Anh lan tieng Viet)', () => {
  const english = { subject: 'vault token rotation', text: 'The vault token rotation is Ana, Ben and Cleo.' };
  assert.equal(
    classifyVerdict({
      factText: 'The vault token rotation ended on 4 November 2026.',
      observation: english,
      similarity: 0.99,
    }),
    'ends',
  );

  const vietnamese = { subject: 'ca truc', text: 'Ca truc gom Ana, Ben, Cleo va Dev.' };
  assert.equal(
    classifyVerdict({
      factText: 'Ca trực đã kết thúc vào 3/5/2025.',
      factDate: '2025-05-03',
      observation: vietnamese,
      similarity: 0.99,
    }),
    'ends',
  );

  assert.equal(
    classifyVerdict({ factText: 'The build job for release 9 is done.', observation: { subject: 'release 9', text: 'The build job for release 9 runs nightly.' }, similarity: 0.99 }),
    'ends',
  );
});

test('classifyVerdict: cung chu de nhung khac gia tri ra changes', () => {
  const observation = { subject: 'billing-gateway service', aspect: 'owner', text: 'The billing-gateway service is owned by team Atlas.' };
  assert.equal(
    classifyVerdict({
      factText: 'The billing-gateway service is owned by team Nimbus.',
      observation,
      similarity: 0.98,
    }),
    'changes',
  );
});

test('pickDedupCandidate: nguong 0.97, bo excludeId, topK 5 bo dung ung vien yeu nhat', () => {
  const candidates = [
    { id: 'c1', similarity: 0.99 },
    { id: 'c2', similarity: 0.985 },
    { id: 'c3', similarity: 0.98 },
    { id: 'c4', similarity: 0.975 },
    { id: 'c5', similarity: 0.972 },
    { id: 'c6', similarity: 0.9 },
  ];
  const best = pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 5 });
  assert.deepEqual(best, { id: 'c1', similarity: 0.99 });
  assert.notEqual(best.id, 'c6');

  const next = pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 5, excludeId: 'c1' });
  assert.equal(next.id, 'c2');
  assert.equal(next.similarity, 0.985);

  // c6 (0.90) is below the threshold so it is always dropped, even when it is the only one left.
  assert.equal(pickDedupCandidate([1, 0], [{ id: 'c6', similarity: 0.9 }], { threshold: 0.97, topK: 5 }), null);
  assert.equal(pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 5, excludeId: 'c1' }).id, 'c2');
  assert.equal(candidates.length, 6, 'khong duoc sua mang ung vien');

  // topK really truncates: topK 1 only considers c1, topK 0 considers nobody.
  assert.equal(pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 1 }).id, 'c1');
  assert.equal(pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 0 }), null);

  // Without a similarity, it is computed with cosine over the embedding.
  const byEmbedding = [
    { id: 'e1', embedding: [1, 0] },
    { id: 'e2', embedding: unitLike(0.5) },
  ];
  assert.deepEqual(pickDedupCandidate([1, 0], byEmbedding, { threshold: 0.97 }), { id: 'e1', similarity: 1 });
});

test('pickDedupCandidate: nguong dung bang diem thi van nhan', () => {
  const candidates = [{ id: 'x1', similarity: 0.97 }];
  assert.deepEqual(pickDedupCandidate([1, 0], candidates, { threshold: 0.97, topK: 5 }), { id: 'x1', similarity: 0.97 });
  assert.equal(pickDedupCandidate([1, 0], candidates, { threshold: 0.9700001, topK: 5 }), null);
});

test('applyVerdict repeats: them fact vao factIds va khong nhan doi id', () => {
  const observation = Object.freeze({
    id: 'o1',
    text: 'The billing-gateway service is owned by team Nimbus.',
    factIds: Object.freeze(['f1']),
    revision: 2,
    status: 'active',
  });
  const first = applyVerdict(observation, 'repeats', { id: 'f9', text: 'same fact' });
  assert.equal(first.touched, true);
  assert.deepEqual(first.observation.factIds, ['f1', 'f9']);
  assert.equal(first.observation.text, observation.text);
  assert.equal(first.observation.revision, 2);

  const again = applyVerdict(first.observation, 'repeats', { id: 'f9', text: 'same fact' });
  assert.deepEqual(again.observation.factIds, ['f1', 'f9']);
  assert.deepEqual(observation.factIds, ['f1'], 'observation goc khong bi sua');
});

test('applyVerdict changes: tang revision dung 1 va giu previousText', () => {
  const observation = {
    id: 'o2',
    text: 'The billing-gateway service is owned by team Atlas.',
    factIds: ['f0'],
    revision: 3,
  };
  const { observation: next, touched } = applyVerdict(observation, 'changes', {
    id: 'f7',
    text: 'The billing-gateway service is owned by team Nimbus.',
    date: '2026-11-20',
  });
  assert.equal(touched, true);
  assert.equal(next.revision, 4);
  assert.equal(next.text, 'The billing-gateway service is owned by team Nimbus.');
  assert.equal(next.previousText, 'The billing-gateway service is owned by team Atlas.');
  assert.deepEqual(next.factIds, ['f0', 'f7']);
  assert.equal(observation.revision, 3);
  assert.equal(observation.previousText, undefined);
});

test('applyVerdict ends: status ended, endedAt lay ngay cua fact, giu text', () => {
  const observation = { id: 'o3', text: 'The on-call rotation is Ana, Ben, Cleo and Dev.', factIds: ['f2'], status: 'active' };
  const { observation: next, touched } = applyVerdict(observation, 'ends', {
    id: 'f8',
    text: 'The on-call rotation ended on 3 May 2025.',
    date: '2025-05-03',
  });
  assert.equal(touched, true);
  assert.equal(next.status, 'ended');
  assert.equal(next.endedAt, '2025-05-03');
  assert.equal(next.text, observation.text);
  assert.equal(observation.status, 'active');
});

test('applyVerdict unrelated: touched false va sau bang ban goc', () => {
  const observation = Object.freeze({
    id: 'o4',
    subject: 'ledger-sink',
    text: 'The ledger-sink service is owned by team Nimbus.',
    factIds: Object.freeze(['f3']),
    revision: 1,
    status: 'active',
  });
  const snapshot = JSON.parse(JSON.stringify(observation));
  const result = applyVerdict(observation, 'unrelated', { id: 'f10', text: 'The ledger-sync service is owned by team Nimbus.' });
  assert.equal(result.touched, false);
  assert.deepEqual(result.observation, snapshot);
  assert.deepEqual(observation, snapshot);
  assert.equal(result.observation.factIds.length, 1);
});

test('applyVerdict: verdict la thi nem TypeError', () => {
  assert.throws(() => applyVerdict({ text: 'x' }, 'merge', { id: 'f1', text: 'x' }), TypeError);
});

test('consolidate: cosine 0.98 bi chan gop, khong tao observation moi', async () => {
  const observations = [
    {
      id: 'o1',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'The billing-gateway service is owned by team Atlas.',
      factIds: ['f0'],
      revision: 0,
      status: 'active',
    },
  ];
  const snapshot = JSON.parse(JSON.stringify(observations));
  const facts = [
    {
      id: 'f1',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'The billing-gateway service is owned by team Nimbus.',
      date: '2026-11-20',
    },
  ];
  const embed = (text) => (String(text).includes('Atlas') ? [1, 0, 0] : unitLike(0.98));

  assert.ok(Math.abs(cosine([1, 0, 0], unitLike(0.98)) - 0.98) < 1e-12, 'cosine phai la 0.98');

  const result = await consolidate(observations, facts, { embed });
  assert.equal(result.observations.length, 1, 'bi chan gop nen khong tao observation moi');
  assert.deepEqual(result.report, { repeats: 0, changes: 1, ends: 0, unrelated: 0, merged: 0 });
  assert.equal(result.observations[0].text, facts[0].text);
  assert.equal(result.observations[0].revision, 1);
  assert.equal(result.observations[0].previousText, snapshot[0].text);
  assert.deepEqual(result.observations[0].factIds, ['f0', 'f1']);
  assert.deepEqual(observations, snapshot, 'input khong bi sua');
});

test('consolidate: cosine 0.5 khong bi chan, tao observation moi va dem vao merged', async () => {
  const observations = [
    {
      id: 'o1',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'The billing-gateway service is owned by team Atlas.',
      factIds: ['f0'],
    },
  ];
  const facts = [
    {
      id: 'f1',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'The billing-gateway service is owned by team Nimbus.',
    },
  ];
  const embed = (text) => (String(text).includes('Atlas') ? [1, 0, 0] : unitLike(0.5));

  assert.ok(Math.abs(cosine([1, 0, 0], unitLike(0.5)) - 0.5) < 1e-12, 'cosine phai la 0.5');

  const result = await consolidate(observations, facts, { embed });
  assert.equal(result.observations.length, 2);
  assert.deepEqual(result.report, { repeats: 0, changes: 0, ends: 0, unrelated: 0, merged: 1 });
  const created = result.observations[1];
  assert.equal(created.text, facts[0].text);
  assert.deepEqual(created.factIds, ['f1']);
  assert.equal(created.status, 'active');
  assert.equal(result.observations[0].revision ?? 0, 0);
});

test('consolidate: fact trung noi dung dem vao repeats, khong nhan doi factIds', async () => {
  const observations = [
    {
      id: 'o1',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'The billing-gateway service is owned by team Nimbus.',
      factIds: ['f1'],
    },
  ];
  const facts = [
    {
      id: 'f2',
      subject: 'billing-gateway service',
      aspect: 'owner',
      text: 'the billing-gateway service is owned by team nimbus.',
    },
  ];
  const result = await consolidate(observations, facts, { embed: () => [1, 0, 0] });
  assert.deepEqual(result.report, { repeats: 1, changes: 0, ends: 0, unrelated: 0, merged: 0 });
  assert.deepEqual(result.observations[0].factIds, ['f1', 'f2']);
  assert.equal(result.observations.length, 1);
});

test('consolidate: gom fact theo (subject, aspect) khac nhom thi khong gop', async () => {
  const observations = [];
  const facts = [
    { id: 'f1', subject: 'billing-gateway service', aspect: 'owner', text: 'The billing-gateway service is owned by team Atlas.' },
    { id: 'f2', subject: 'billing-gateway service', aspect: 'port', text: 'The billing-gateway service listens on port 8080.' },
  ];
  const result = await consolidate(observations, facts, { embed: () => [1, 0, 0] });
  assert.equal(result.observations.length, 2);
  assert.equal(result.report.merged, 2);
  assert.deepEqual(result.observations.map((o) => o.aspect), ['owner', 'port']);
});
