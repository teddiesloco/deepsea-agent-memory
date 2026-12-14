import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEngine } from './helpers.js';

test('Incremental vectorIndex appends new vectors without full rebuild and safely rebuilds on retract/revise', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });

  // 1. Ingest the first batch of 20 sources and embed vectors -> first cache build (rebuilds=1, incremental=0)
  for (let i = 0; i < 20; i += 1) {
    e.ingestSource({
      scopeId: 'acme',
      sourceId: `doc-${i}`,
      content: `Tài liệu vận hành hệ thống Acme số ${i} về quy trình kiểm định chất lượng.`,
      principalId: 'alice',
    });
  }
  await e.drainQueue({ scopeId: 'acme', batch: 100 });
  const idx1 = e.vectorIndex('acme');
  assert.equal(idx1.ids.length, 20);
  assert.equal(idx1.rebuilds, 1);
  assert.equal(idx1.incrementalUpdates, 0);

  // 2. Ingest 12 more sources (exceeding the initial capacity to also cover the Float32Array grow branch) -> MUST be incremental, not a full rebuild
  for (let i = 20; i < 32; i += 1) {
    e.ingestSource({
      scopeId: 'acme',
      sourceId: `doc-${i}`,
      content: i === 31
        ? 'Cổng riêng biệt dành cho trợ lý phòng khám CLINIC108 và lịch trực bác sĩ chuyên khoa.'
        : `Hướng dẫn triển khai dịch vụ DeepSea Memory số ${i} với bộ nhúng cục bộ đa ngữ.`,
      principalId: 'alice',
    });
  }
  await e.drainQueue({ scopeId: 'acme', batch: 100 });
  const idx2 = e.vectorIndex('acme');
  assert.equal(idx2.ids.length, 32);
  assert.equal(idx2.rebuilds, 1, 'appending new vectors must not trigger full rebuild');
  assert.equal(idx2.incrementalUpdates, 1, 'should record incremental update');
  assert.ok(idx2.capacity >= 32);

  // Check recall finds the newly added document through the semantic branch
  const recNew = await e.recall({ scopeId: 'acme', query: 'phòng khám CLINIC108 lịch trực bác sĩ', principalId: 'alice', allowAbstain: false });
  assert.ok(recNew.items.some((x) => x.text.includes('CLINIC108')));

  // 3. Compare the incremental matrix element by element against a clean full rebuild
  const snapMatrix = Float32Array.from(idx2.matrix.subarray(0, idx2.ids.length * idx2.dim));
  const snapIds = [...idx2.ids];
  e.clearVectorCache('acme');
  const idxFresh = e.vectorIndex('acme');
  assert.deepEqual(idxFresh.ids, snapIds);
  for (let k = 0; k < snapMatrix.length; k += 1) {
    assert.ok(Math.abs(idxFresh.matrix[k] - snapMatrix[k]) < 1e-6, `mismatch at offset ${k}`);
  }

  // 4. Revoke doc-31 -> vectorIndex must drop doc-31 cleanly and never return the revoked vector
  const removedRecId = e.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ?').get('acme', 'doc-31').id;
  e.retractSource({ scopeId: 'acme', sourceId: 'doc-31', principalId: 'alice' });
  const idxAfterRetract = e.vectorIndex('acme');
  assert.equal(idxAfterRetract.ids.length, 31);
  assert.equal(idxAfterRetract.pos.has(removedRecId), false, 'retracted record must be purged from vectorIndex');

  // 5. Revise doc-30 -> the old superseded vector is dropped, the new vector is present
  e.reviseSource({
    scopeId: 'acme',
    sourceId: 'doc-30',
    revision: 1,
    content: 'Phiên bản cập nhật hoàn toàn mới về kiến trúc tách cổng riêng cho từng trợ lý.',
    principalId: 'alice',
  });
  await e.drainQueue({ scopeId: 'acme', batch: 20 });
  const idxAfterRevise = e.vectorIndex('acme');
  assert.equal(idxAfterRevise.ids.length, 31);
  const recRev = await e.recall({ scopeId: 'acme', query: 'kiến trúc tách cổng riêng cho từng trợ lý', principalId: 'alice', allowAbstain: false });
  assert.ok(recRev.items.some((x) => x.text.includes('tách cổng riêng')));
});
