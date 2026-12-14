import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEngine, tempDir } from './helpers.js';
import { isValidEventId } from '../src/ports/session_capture.js';

test('step 11: session hook capture strips <private> and secrets, derives event_id, spools, then ingests through the gate', async (t) => {
  const e = makeEngine({ spoolDir: tempDir(t) });
  const ok = e.captureHookEvent({ scopeId: 'acme', principalId: 'alice', type: 'tool_result', sessionId: 'sess-1',
    payload: { text: 'Đã cập nhật tồn kho: kho Hà Nội còn 120 bao gạo. <private>ghi chú riêng XPRIV</private>' } });
  assert.ok(isValidEventId(ok.eventId));
  assert.equal(ok.redacted, 1);
  e.captureHookEvent({ scopeId: 'acme', principalId: 'alice', type: 'tool_result', sessionId: 'sess-1',
    payload: { text: 'Đã cập nhật tồn kho: kho Hà Nội còn 120 bao gạo. <private>ghi chú riêng XPRIV</private>' } });
  e.captureHookEvent({ scopeId: 'acme', principalId: 'alice', type: 'session_end', sessionId: 'sess-1', payload: { text: 'ok' } });
  const out = e.ingestCaptured({ scopeId: 'acme', principalId: 'alice' });
  assert.deepEqual(out, { ingested: 1, blocked: 1, duplicate: 1 });
  const r = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'tồn kho Hà Nội' });
  assert.equal(r.items.length, 1);
  assert.ok(!r.items[0].text.includes('XPRIV'));
  assert.equal(r.items[0].source.sourceId, ok.eventId);
});
