import test from 'node:test';
import assert from 'node:assert/strict';
import { caught, fakeClock, makeEngine } from './helpers.js';

test('two-step QuickNote rotation — issue, then confirm within 4 seconds', () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  const step1 = e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice' });
  assert.match(step1.key, /^qn_[A-Za-z0-9_-]{32}$/);
  assert.equal(step1.expiresInMs, 4000);
  assert.equal(e.verifyQuickNoteKey({ scopeId: 'acme', key: step1.key }), null, 'not active before confirmation');
  clock.advance(3999);
  const step2 = e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice', confirmToken: step1.confirmToken });
  assert.equal(step2.keyLast4, step1.key.slice(-4));
  assert.equal(step2.rotatedAt, clock());
  assert.equal(e.verifyQuickNoteKey({ scopeId: 'acme', key: step1.key }), 'alice');
  assert.deepEqual(e.quickNoteStatus({ scopeId: 'acme', principalId: 'alice' }), { keyLast4: step1.key.slice(-4), rotatedAt: clock() });
});

test('expired or reused confirmation is refused; only hash + last 4 are stored', async () => {
  const clock = fakeClock();
  const e = makeEngine({ now: clock });
  const step1 = e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice' });
  clock.advance(4001);
  const late = await caught(() => e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice', confirmToken: step1.confirmToken }));
  assert.equal(late.code, 'INVALID_REQUEST');
  assert.equal(late.details.reason, 'confirm_expired');
  const again = e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice' });
  e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice', confirmToken: again.confirmToken });
  const reuse = await caught(() => e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice', confirmToken: again.confirmToken }));
  assert.equal(reuse.details.reason, 'confirm_invalid');
  const dump = JSON.stringify([
    ...e.db.prepare('SELECT * FROM quicknote_keys').all(),
    ...e.db.prepare('SELECT * FROM quicknote_confirmations').all(),
    ...e.db.prepare('SELECT * FROM governance_audit').all(),
  ]);
  for (const secret of [step1.key, again.key, step1.confirmToken, again.confirmToken]) assert.ok(!dump.includes(secret));
  assert.ok(dump.includes(again.key.slice(-4)));
  const other = await caught(() => e.rotateQuickNote({ scopeId: 'acme', principalId: 'alice', target: 'bob' }));
  assert.equal(other.code, 'ADMIN_REQUIRED');
});
