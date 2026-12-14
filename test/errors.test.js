// Every error code 001–012 has a reachable path, verified by really throwing through the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES, errorBody, memoryError, statusCode } from '../src/errors.js';
import { caught, code, fakeClock, makeEngine } from './helpers.js';

const HTTP = { 1: 422, 2: 422, 3: 200, 4: 403, 5: 429, 6: 422, 7: 409, 8: 503, 9: 403, 10: 409, 11: 403, 12: 422 };

test('error table — 12 codes with names, HTTP status and {code, message, retryable, details?} body', () => {
  assert.equal(Object.keys(ERROR_CODES).length, 12);
  for (const [n, status] of Object.entries(HTTP)) {
    const err = memoryError(Number(n), 'm', { a: 1 });
    assert.equal(err.code, code(n));
    assert.equal(statusCode(err), status);
    const body = errorBody(err);
    assert.deepEqual(Object.keys(body).sort(), ['code', 'details', 'message', 'name', 'retryable']);
  }
  assert.equal(memoryError(7, 'x', null, 'INSUFFICIENT_STOCK').errorName, 'INSUFFICIENT_STOCK');
});

test('every code 001–012 is reachable through a real engine call', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock, maxPendingJobs: 3, grants: { acme: { alice: 'rw', reader: 'r' }, hr: { hana: 'rw' } } });
  const p = { scopeId: 'acme', principalId: 'alice' };
  const seen = {};
  const hit = async (n, fn) => {
    const err = await caught(fn);
    assert.equal(err.code, code(n), `expected ${code(n)}, got ${err.code}: ${err.message}`);
    assert.equal(err.status, HTTP[n]);
    seen[n] = true;
  };
  await hit(1, () => e.ingestSource({ ...p, content: 'email lan@example.com' }));
  await hit(2, () => e.ingestSource({ ...p, content: 'ok ok' }));
  e.ingestSource({ ...p, sourceId: 'a', revision: 1, content: 'Kho Hà Nội nhập 40 bao gạo.' });
  await hit(3, () => e.ingestSource({ ...p, sourceId: 'a', revision: 1, content: 'Kho Hà Nội nhập 40 bao gạo.', onDuplicate: 'throw' }));
  await hit(4, () => e.recall({ scopeId: 'hr', principalId: 'alice', query: 'lương' }));
  e.ingestSource({ ...p, sourceId: 'b', content: 'Kho Đà Nẵng nhập 10 can dầu.' });
  e.ingestSource({ ...p, sourceId: 'c', content: 'Kho Cần Thơ nhập 5 kiện vải.' });
  await hit(5, () => e.ingestSource({ ...p, sourceId: 'd', content: 'Kho Huế nhập 7 két bia.' }));
  await e.drainQueue({});
  await hit(6, () => e.recall({ ...p, query: 'kho', maxChars: 40 }));
  await hit(7, () => e.reviseSource({ ...p, sourceId: 'a', revision: 9, content: 'Kho Hà Nội nhập 41 bao gạo.' }));
  const offline = makeEngine({ encoder: null });
  await hit(8, () => offline.recall({ scopeId: 'acme', principalId: 'alice', query: 'kho', requireEncoder: true }));
  await hit(9, () => e.grantScope({ scopeId: 'acme', principalId: 'reader', target: 'x', mode: 'rw' }));
  e.recordFact({ ...p, subject: 'Gạo', predicate: 'giá', value: '18.000đ', authorityRank: 3 });
  await hit(10, () => e.recordFact({ ...p, subject: 'Gạo', predicate: 'giá', value: '17.000đ', authorityRank: 1 }));
  await hit(11, () => e.ingestSource({ ...p, session: { bounded: true }, content: 'Ghi từ phiên công khai.' }));
  e.createVaultNode({ ...p, branchId: 'root' });
  e.createVaultNode({ ...p, branchId: 'leaf', parentId: 'root' });
  await hit(12, () => e.writeVaultRecord({ ...p, branchId: 'root', text: 'Ghi vào nhánh cha.' }));
  assert.equal(Object.keys(seen).length, 12);
});
