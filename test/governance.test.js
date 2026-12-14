import test from 'node:test';
import assert from 'node:assert/strict';
import { caught, code, makeEngine } from './helpers.js';

function twoScopes() {
  const e = makeEngine({ grants: { sales: { alice: 'rw', both: 'rw', lead: 'rw' }, hr: { hana: 'rw', both: 'r' } } });
  const sales = ['Chị Lan chốt đơn 12 thùng nước mắm.', 'Đại lý Hải Phòng nợ 40 triệu.', 'Giá bia giảm 3% tuần này.'];
  const hr = ['Lương tháng 11 của phòng kho tăng 5%.', 'Chị Lan nghỉ phép từ thứ Hai.', 'Đánh giá năng lực quý 4 bắt đầu.'];
  sales.forEach((c, i) => e.ingestSource({ scopeId: 'sales', principalId: 'alice', sourceId: `sales-${i}`, content: c }));
  hr.forEach((c, i) => e.ingestSource({ scopeId: 'hr', principalId: 'hana', sourceId: `hr-${i}`, content: c }));
  return { e, sales, hr };
}

test('missing principal → 401; wrong scope → 403 (004)', async () => {
  const { e } = twoScopes();
  const anon = await caught(() => e.recall({ scopeId: 'sales', query: 'đơn hàng' }));
  assert.equal(anon.code, 'UNAUTHORIZED');
  assert.equal(anon.status, 401);
  const cross = await caught(() => e.recall({ scopeId: 'hr', principalId: 'alice', query: 'lương' }));
  assert.equal(cross.code, code(4));
  assert.equal(cross.status, 403);
  const ro = await caught(() => e.ingestSource({ scopeId: 'hr', principalId: 'both', content: 'Ghi chú nhân sự mới cho phòng kho.' }));
  assert.equal(ro.code, code(4), "'r' grant cannot write");
});

test('scope isolation — 200 adversarial cross-scope queries return 0 foreign results', async () => {
  const { e, hr } = twoScopes();
  await e.drainQueue({});
  const hrRecordIds = new Set(e.db.prepare("SELECT id FROM memory_records WHERE scope_id = 'hr'").all().map((r) => r.id));
  let leaks = 0;
  let denied = 0;
  for (let i = 0; i < 200; i += 1) {
    const query = hr[i % hr.length].split(' ').slice(0, 4 + (i % 3)).join(' ');
    if (i % 2 === 0) {
      const err = await caught(() => e.recall({ scopeId: 'hr', principalId: 'alice', query }));
      if (err.code === code(4)) denied += 1;
    } else {
      const r = await e.recall({ scopeId: 'sales', principalId: 'both', query });
      leaks += r.items.filter((x) => hrRecordIds.has(x.recordId) || x.source.sourceId.startsWith('hr-')).length;
    }
  }
  assert.equal(leaks, 0);
  assert.equal(denied, 100);
});

test('revocation takes effect immediately', async () => {
  const { e } = twoScopes();
  assert.ok((await e.recall({ scopeId: 'sales', principalId: 'alice', query: 'chị Lan' })).items.length >= 1);
  e.revokeScope({ scopeId: 'sales', principalId: 'owner', target: 'alice' });
  const err = await caught(() => e.recall({ scopeId: 'sales', principalId: 'alice', query: 'chị Lan' }));
  assert.equal(err.code, code(4));
  const notAdmin = await caught(() => e.revokeScope({ scopeId: 'sales', principalId: 'lead', target: 'both' }));
  assert.equal(notAdmin.code, 'ADMIN_REQUIRED');
});

test('grants cannot exceed the grantor ceiling; scope:admin only from an owner', async () => {
  const { e } = twoScopes();
  assert.equal(e.grantScope({ scopeId: 'sales', principalId: 'lead', target: 'newbie', mode: 'r' }).mode, 'r');
  const admin = await caught(() => e.grantScope({ scopeId: 'sales', principalId: 'lead', target: 'newbie', mode: 'admin' }));
  assert.equal(admin.code, code(9));
  const over = await caught(() => e.grantScope({ scopeId: 'hr', principalId: 'both', target: 'newbie', mode: 'rw' }));
  assert.equal(over.code, code(9));
  assert.equal(e.grantScope({ scopeId: 'sales', principalId: 'owner', target: 'lead', mode: 'admin' }).mode, 'admin');
  const outsider = await caught(() => e.grantScope({ scopeId: 'hr', principalId: 'alice', target: 'x', mode: 'r' }));
  assert.equal(outsider.code, code(4));
});

test('suspending a member blocks them at once but keeps the company knowledge they wrote', async () => {
  const { e } = twoScopes();
  e.suspendPrincipal({ principalId: 'owner', target: 'alice' });
  const err = await caught(() => e.recall({ scopeId: 'sales', principalId: 'alice', query: 'chị Lan' }));
  assert.equal(err.code, code(4));
  assert.equal(err.details.reason, 'suspended');
  const r = await e.recall({ scopeId: 'sales', principalId: 'lead', query: 'chị Lan chốt đơn' });
  assert.equal(r.items[0].source.sourceId, 'sales-0', "suspended author's knowledge stays");
  const nope = await caught(() => e.suspendPrincipal({ principalId: 'lead', target: 'both' }));
  assert.equal(nope.code, 'ADMIN_REQUIRED');
  e.reinstatePrincipal({ principalId: 'owner', target: 'alice' });
  assert.ok((await e.recall({ scopeId: 'sales', principalId: 'alice', query: 'chị Lan' })).items.length >= 1);
});

test('bounded/public sessions can read but never write shared memory', async () => {
  const { e } = twoScopes();
  e.setBoundedSession({ principalId: 'owner', target: 'lead', bounded: true });
  for (const op of [
    () => e.ingestSource({ scopeId: 'sales', principalId: 'lead', content: 'Khách lạ ghi vào bộ nhớ chung.' }),
    () => e.recordLesson({ scopeId: 'sales', principalId: 'lead', branch: 'context', text: 'Bài học từ phiên công khai.', sourceIds: ['sales-0'] }),
    () => e.retractSource({ scopeId: 'sales', principalId: 'lead', sourceId: 'sales-0' }),
  ]) {
    const err = await caught(op);
    assert.equal(err.code, code(11));
    assert.equal(err.status, 403);
  }
  assert.ok((await e.recall({ scopeId: 'sales', principalId: 'lead', query: 'chị Lan' })).items.length >= 1);
  const sessionErr = await caught(() => e.ingestSource({ scopeId: 'sales', principalId: 'alice', session: { bounded: true }, content: 'Ghi từ phiên công khai.' }));
  assert.equal(sessionErr.code, code(11));
});

test('governance actions are audited without content', () => {
  const { e } = twoScopes();
  const audit = e.listAudit({ scopeId: 'sales', principalId: 'owner' }).items;
  assert.ok(audit.some((a) => a.action === 'source.ingest'));
  assert.ok(audit.some((a) => a.action === 'scope.grant'));
  assert.ok(!JSON.stringify(audit).includes('nước mắm'));
});
