// Scheduled consolidation/dreaming must keep making progress and recover from half-finished batches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock, makeEngine } from './helpers.js';

const MIN_MS = 60_000;

function ingestMany(engine, n, prefix = 'rec') {
  for (let i = 0; i < n; i += 1) {
    engine.ingestSource({
      scopeId: 'acme',
      sourceId: `${prefix}-${i}`,
      kind: 'note',
      content: `Ghi chú ${prefix} số ${i}: khách hàng ${i} chốt đơn ${i + 3} thùng, giao ngày ${(i % 27) + 1}.`,
      principalId: 'alice',
    });
  }
}

test('consolidateScope keeps promoting past the first 80 records', async () => {
  const e = makeEngine();
  ingestMany(e, 110);
  const seen = new Set();
  for (let pass = 1; pass <= 5; pass += 1) {
    const r = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
    assert.equal(r.status, 'promoted', `pass ${pass}: ${JSON.stringify(r)}`);
    assert.equal(r.recordCount, 20);
    assert.ok(!seen.has(r.batchId), 'each pass consolidates a new batch');
    seen.add(r.batchId);
  }
  const used = e.db.prepare("SELECT record_ids_json FROM consolidation_batches WHERE status = 'promoted'").all()
    .flatMap((b) => JSON.parse(b.record_ids_json));
  assert.equal(new Set(used).size, 100, 'no record is consolidated twice');
  e.close();
});

test('consolidateScope reclaims a stale stored batch but leaves a fresh one alone', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  ingestMany(e, 3);
  const first = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(first.status, 'promoted');
  // Simulate a crash after Store: the batch row is `stored` and its records are not yet excluded.
  e.db.prepare("UPDATE consolidation_batches SET status = 'stored', updated_at = ? WHERE id = ?").run(clock(), first.batchId);

  clock.advance(MIN_MS);
  const fresh = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(fresh.status, 'stored');
  assert.equal(fresh.reused, true);

  clock.advance(10 * MIN_MS);
  const recovered = await e.consolidateScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(recovered.status, 'promoted');
  assert.equal(recovered.batchId, first.batchId);
  const sources = e.db.prepare("SELECT COUNT(*) AS n FROM sources WHERE kind = 'consolidation' AND retracted_at IS NULL").get().n;
  assert.equal(sources, 1, 'recovery does not duplicate the consolidation source');
  e.close();
});

test('dreamScope reclaims a stale stored batch but leaves a fresh one alone', async () => {
  const clock = fakeClock(Date.parse('2026-12-01T00:00:00Z'));
  const e = makeEngine({ now: clock });
  for (let i = 1; i <= 5; i += 1) {
    e.recordEpisode({
      scopeId: 'acme',
      sessionId: `dream-${i}`,
      abstract: `Phiên ${i} tối ưu chỉ mục và sao lưu kho miền Nam.`,
      fullSummary: `Tóm tắt phiên ${i}: nhóm kỹ thuật kiểm thử khôi phục dữ liệu thành công.`,
      topics: ['sao lưu'],
      principalId: 'alice',
    });
    clock.advance(1000);
  }
  const first = await e.dreamScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(first.status, 'promoted');
  e.db.prepare("UPDATE episodic_dream_batches SET status = 'stored', updated_at = ? WHERE id = ?").run(clock(), first.batchId);
  e.db.prepare('UPDATE episodic_summaries SET promoted_at = NULL, dream_digest = NULL').run();

  clock.advance(MIN_MS);
  const fresh = await e.dreamScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(fresh.status, 'stored');
  assert.equal(fresh.reused, true);

  clock.advance(10 * MIN_MS);
  const recovered = await e.dreamScope({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(recovered.status, 'promoted');
  assert.equal(recovered.batchId, first.batchId);
  assert.equal(recovered.promotedCount, 5);
  e.close();
});
