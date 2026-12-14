import test from 'node:test';
import assert from 'node:assert/strict';
import { caught, code, makeEngine } from './helpers.js';
import { reconcileFactCandidate } from '../src/features/vault.js';

function vault() {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'rw', carol: 'r' } } });
  e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'company', label: 'Công ty' });
  e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'sales', parentId: 'company', label: 'Kinh doanh' });
  e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'hr', parentId: 'company', label: 'Nhân sự' });
  return e;
}

test('records only on leaf branches; a parent with children is blocked', async () => {
  const e = vault();
  const err = await caught(() => e.writeVaultRecord({ scopeId: 'acme', principalId: 'alice', branchId: 'company', text: 'Quy trình chung của công ty.' }));
  assert.equal(err.code, code(12));
  assert.equal(err.status, 422);
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'alice', branchId: 'sales', text: 'Chiết khấu đại lý cấp 1 là 8%.' });
  const child = await caught(() => e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'sales-north', parentId: 'sales', label: 'Miền Bắc' }));
  assert.equal(child.code, code(12));
  const tree = e.vaultTree({ scopeId: 'acme', principalId: 'alice' }).nodes;
  assert.deepEqual(tree.find((n) => n.branchId === 'company'), { branchId: 'company', parentId: null, label: 'Công ty', isLeaf: false, records: 0, mode: 'rw' });
});

test('ACL flows from parent, child overrides, rw implies r', async () => {
  const e = vault();
  e.setVaultAcl({ scopeId: 'acme', principalId: 'owner', branchId: 'company', target: 'bob', mode: 'r' });
  e.setVaultAcl({ scopeId: 'acme', principalId: 'owner', branchId: 'sales', target: 'bob', mode: 'rw' });
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'bob', branchId: 'sales', text: 'Đại lý Hải Phòng được công nợ 30 ngày.' });
  assert.equal(e.listVaultRecords({ scopeId: 'acme', principalId: 'bob', branchId: 'sales' }).items.length, 1, 'rw implies r');
  assert.equal(e.listVaultRecords({ scopeId: 'acme', principalId: 'bob', branchId: 'hr' }).items.length, 0, 'inherits r from parent');
  const denied = await caught(() => e.writeVaultRecord({ scopeId: 'acme', principalId: 'bob', branchId: 'hr', text: 'Lịch nghỉ phép quý 1.' }));
  assert.equal(denied.code, code(4));
  const carol = await caught(() => e.writeVaultRecord({ scopeId: 'acme', principalId: 'carol', branchId: 'sales', text: 'Ghi chú của Carol về đại lý.' }));
  assert.equal(carol.code, code(4));
});

test('branch ACL grants cannot exceed the grantor ceiling', async () => {
  const e = vault();
  e.setVaultAcl({ scopeId: 'acme', principalId: 'owner', branchId: 'hr', target: 'alice', mode: 'r' });
  const err = await caught(() => e.setVaultAcl({ scopeId: 'acme', principalId: 'alice', branchId: 'hr', target: 'bob', mode: 'rw' }));
  assert.equal(err.code, code(9));
  assert.equal(err.status, 403);
  assert.equal(e.setVaultAcl({ scopeId: 'acme', principalId: 'alice', branchId: 'hr', target: 'bob', mode: 'r' }).mode, 'r');
});

test('snapshot diff/restore is non-destructive — restore makes new snapshots and archives instead of deleting', () => {
  const e = vault();
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'alice', branchId: 'sales', text: 'Chiết khấu đại lý cấp 1 là 8%.' });
  const snap = e.snapshotVault({ scopeId: 'acme', principalId: 'alice', branchId: 'company' });
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'alice', branchId: 'sales', text: 'Chiết khấu đại lý cấp 2 là 5%.' });
  const diff = e.diffVault({ scopeId: 'acme', principalId: 'alice', snapshotId: snap.snapshotId });
  assert.deepEqual(diff.added.map((x) => x.text), ['Chiết khấu đại lý cấp 2 là 5%.']);
  assert.equal(diff.unchanged, 1);
  const restored = e.restoreVault({ scopeId: 'acme', principalId: 'alice', snapshotId: snap.snapshotId });
  assert.notEqual(restored.snapshotId, snap.snapshotId);
  assert.ok(restored.preRestoreSnapshotId);
  assert.equal(restored.restored, 1);
  assert.equal(e.listVaultRecords({ scopeId: 'acme', principalId: 'alice', branchId: 'sales' }).items.length, 1);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vault_records').get().n, 3, 'archived rows kept');
  const back = e.diffVault({ scopeId: 'acme', principalId: 'alice', snapshotId: restored.preRestoreSnapshotId });
  assert.deepEqual(back.removed.map((x) => x.text), ['Chiết khấu đại lý cấp 2 là 5%.'], 'history still recoverable');
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vault_snapshots').get().n, 3);
});

test('reconcileFactCandidate is deterministic — supersede / dispute / append / skip', () => {
  const cur = [{ id: 'f1', valueHash: 'v285', authorityRank: 3, validFrom: null, validUntil: null }];
  assert.deepEqual(reconcileFactCandidate(cur, { valueHash: 'v290', authorityRank: 4 }), { verdict: 'supersede', against: ['f1'] });
  assert.deepEqual(reconcileFactCandidate(cur, { valueHash: 'v290', authorityRank: 2 }), { verdict: 'dispute', against: ['f1'] });
  assert.deepEqual(reconcileFactCandidate(cur, { valueHash: 'v290', authorityRank: 3 }), { verdict: 'supersede', against: ['f1'] });
  assert.deepEqual(reconcileFactCandidate(cur, { valueHash: 'v290', authorityRank: 3 }, { multiValued: true }), { verdict: 'append', against: [] });
  assert.deepEqual(reconcileFactCandidate(cur, { valueHash: 'v285', authorityRank: 1 }), { verdict: 'skip', against: ['f1'] });
  assert.deepEqual(reconcileFactCandidate([{ ...cur[0], validUntil: 100 }], { valueHash: 'v290', authorityRank: 1, validFrom: 100, validUntil: null }), { verdict: 'append', against: [] });
});

test('higher authority replaces, lower authority is queued as a dispute and resolvable', async () => {
  const e = vault();
  const base = { scopeId: 'acme', subject: 'Nước mắm loại 1', predicate: 'giá', };
  const a = e.recordFact({ ...base, principalId: 'alice', value: '285.000đ', authorityRank: 'member_confirmed' });
  assert.equal(a.verdict, 'append');
  const owner = e.recordFact({ ...base, principalId: 'owner', value: '290.000đ', authorityRank: 'owner_explicit' });
  assert.equal(owner.verdict, 'supersede');
  const err = await caught(() => e.recordFact({ ...base, principalId: 'bob', value: '280.000đ', authorityRank: 'passive_extracted' }));
  assert.equal(err.code, code(10));
  assert.equal(err.status, 409);
  const disputes = e.listDisputes({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.equal(disputes.length, 1);
  assert.equal(disputes[0].factId, err.details.factId);
  assert.equal(disputes[0].current[0].value, '290.000đ');
  const resolved = e.resolveFact({ scopeId: 'acme', principalId: 'alice', factId: err.details.factId, choice: 'reject' });
  assert.equal(resolved.value, '290.000đ');
  const active = e.listFacts({ scopeId: 'acme', principalId: 'alice', subject: 'nuoc mam loai 1', predicate: 'GIÁ' }).items;
  assert.deepEqual(active.map((f) => f.value), ['290.000đ'], 'subject/predicate keys are accent-folded');
  const err2 = await caught(() => e.recordFact({ ...base, principalId: 'bob', value: '300.000đ', authorityRank: 2 }));
  const rwOverride = await caught(() => e.resolveFact({ scopeId: 'acme', principalId: 'alice', factId: err2.details.factId, choice: 'accept' }));
  assert.equal(rwOverride.code, code(9), 'rw member cannot override owner_explicit active fact');
  const selfApprove = await caught(() => e.resolveFact({ scopeId: 'acme', principalId: 'bob', factId: err2.details.factId, choice: 'accept' }));
  assert.equal(selfApprove.code, code(9), 'proposer cannot self-approve own disputed fact');
  const accepted = e.resolveFact({ scopeId: 'acme', principalId: 'owner', factId: err2.details.factId, choice: 'accept' });
  assert.equal(accepted.value, '300.000đ');
  const rankErr = await caught(() => e.recordFact({ ...base, principalId: 'bob', value: '1đ', authorityRank: 4 }));
  assert.equal(rankErr.code, code(9));
});

test('restoreVault enforces rw ACL on every child branch; diffVault checks both snapshots and branch ACL', async () => {
  const e = vault();
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'owner', branchId: 'sales', text: 'Chính sách chiết khấu 8%.' });
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'owner', branchId: 'hr', text: 'Bảng lương quý 1 năm 2026.' });
  const companySnap = e.snapshotVault({ scopeId: 'acme', principalId: 'owner', branchId: 'company' });
  const salesSnap = e.snapshotVault({ scopeId: 'acme', principalId: 'owner', branchId: 'sales' });
  const hrSnap = e.snapshotVault({ scopeId: 'acme', principalId: 'owner', branchId: 'hr' });

  // The owner adds another record in hr and downgrades alice's hr child branch to 'r' (alice still has 'rw' in company & sales)
  e.writeVaultRecord({ scopeId: 'acme', principalId: 'owner', branchId: 'hr', text: 'Bảng thưởng ban giám đốc quý 2.' });
  e.setVaultAcl({ scopeId: 'acme', principalId: 'owner', branchId: 'hr', target: 'alice', mode: 'r' });

  const snapsBefore = e.db.prepare('SELECT COUNT(*) AS n FROM vault_snapshots').get().n;
  const restoreErr = await caught(() => e.restoreVault({ scopeId: 'acme', principalId: 'alice', snapshotId: companySnap.snapshotId }));
  assert.equal(restoreErr.code, code(4));
  assert.equal(restoreErr.status, 403);
  assert.equal(restoreErr.details.branchId, 'hr');
  // Make sure no record in hr is archived and no redundant snapshot is created
  assert.equal(e.listVaultRecords({ scopeId: 'acme', principalId: 'owner', branchId: 'hr' }).items.length, 2);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM vault_snapshots').get().n, snapsBefore);

  // diffVault: refuses to compare 2 different branches and refuses a snapshot not in the scope
  const crossBranchErr = await caught(() => e.diffVault({ scopeId: 'acme', principalId: 'alice', snapshotId: salesSnap.snapshotId, against: hrSnap.snapshotId }));
  assert.equal(crossBranchErr.code, 'INVALID_REQUEST');
  assert.equal(crossBranchErr.status, 400);

  const missingAgainstErr = await caught(() => e.diffVault({ scopeId: 'acme', principalId: 'alice', snapshotId: salesSnap.snapshotId, against: 'snap_nonexistent' }));
  assert.equal(missingAgainstErr.code, 'NOT_FOUND');
  assert.equal(missingAgainstErr.status, 404);

  // A snapshot from another scope also cannot be accessed via against -> 404
  e.grantScope({ scopeId: 'other_scope', target: 'owner', mode: 'admin', principalId: 'owner' });
  e.createVaultNode({ scopeId: 'other_scope', principalId: 'owner', branchId: 'sales', label: 'Other Sales' });
  const foreignSnap = e.snapshotVault({ scopeId: 'other_scope', principalId: 'owner', branchId: 'sales' });
  const foreignDiffErr = await caught(() => e.diffVault({ scopeId: 'acme', principalId: 'alice', snapshotId: salesSnap.snapshotId, against: foreignSnap.snapshotId }));
  assert.equal(foreignDiffErr.code, 'NOT_FOUND');
  assert.equal(foreignDiffErr.status, 404);

  // If the comparison branch (against) has no 'r' read permission, diffVault MUST return 403 before exposing cross-branch differences
  const origBranchMode = e.branchMode.bind(e);
  e.branchMode = (pid, sid, bid) => (pid === 'bob' && bid === 'hr' ? null : origBranchMode(pid, sid, bid));
  try {
    const denyDiffErr = await caught(() => e.diffVault({ scopeId: 'acme', principalId: 'bob', snapshotId: salesSnap.snapshotId, against: hrSnap.snapshotId }));
    assert.equal(denyDiffErr.code, code(4));
    assert.equal(denyDiffErr.status, 403);
    assert.equal(denyDiffErr.details.branchId, 'hr');
  } finally {
    e.branchMode = origBranchMode;
  }
});
