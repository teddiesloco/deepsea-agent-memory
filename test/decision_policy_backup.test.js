import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caught, code, fakeClock, makeEngine, rowCounts, tempDir } from './helpers.js';
import {
  DECISION_POLICY_SCHEMA_SQL,
  canonicalJson,
  compileDecisionPolicy,
  decisionPolicyMethods,
  evaluatePolicyAction,
} from '../src/features/decision_policy.js';
import {
  BACKUP_FORMAT,
  backupSchedulerMethods,
  computeBundleSha256,
} from '../src/features/backup_scheduler.js';

function makeEnterpriseEngine(opts = {}) {
  const engine = makeEngine(opts);
  Object.assign(engine, decisionPolicyMethods, backupSchedulerMethods);
  engine.ensureDecisionPolicySchema();
  return engine;
}

const BASE_POLICY_SPEC = {
  description: 'Finance & export authority policy v1',
  routing: {
    silenceRules: [
      { id: 'mute-public-chatter', channel: 'public', keywords: ['ping_chatter', 'bot_echo'], reason: 'silence public bot chatter' },
    ],
    askRules: [
      { id: 'ask-bulk-export', actions: ['export_*'], sensitivity: 'high', reason: 'consult human before sensitive export' },
    ],
    autoRules: [
      { id: 'auto-small-invoice', action: 'send_invoice', maxAmountVnd: 5_000_000, reason: 'small invoice auto-allowed' },
    ],
  },
  authority: {
    maxAmountVnd: 10_000_000,
    requireApprovalActions: ['wire_transfer', 'delete_customer'],
    blockedActions: ['drop_scope', 'disable_encryption'],
  },
};

test('compileDecisionPolicy: deterministic canonical compiledHash and evaluator precedence', () => {
  const specA = {
    authority: {
      blockedActions: ['drop_scope', 'DISABLE_ENCRYPTION', 'drop_scope'],
      requireApprovalActions: ['delete_customer', 'wire_transfer'],
      maxAmountVnd: 10_000_000,
    },
    routing: {
      autoRules: [{ maxAmountVnd: 5_000_000, action: 'send_invoice', id: 'auto-1' }],
      askRules: [{ sensitivity: 'high', actions: ['export_csv', 'export_json'], id: 'ask-1' }],
      silenceRules: ['bot_noise'],
    },
  };
  const specB = {
    routing: {
      silenceRules: ['BOT_NOISE'],
      askRules: [{ id: 'ask-1', actions: ['EXPORT_JSON', 'export_csv'], sensitivity: 'HIGH' }],
      autoRules: [{ id: 'auto-1', action: 'SEND_INVOICE', maxAmountVnd: 5_000_000 }],
    },
    authority: {
      maxAmountVnd: 10_000_000,
      requireApprovalActions: ['WIRE_TRANSFER', 'delete_customer'],
      blockedActions: ['disable_encryption', 'drop_scope'],
    },
  };

  const cA = compileDecisionPolicy(specA);
  const cB = compileDecisionPolicy(specB);
  assert.equal(cA.compiledHash, cB.compiledHash, 'semantically identical specs must yield identical compiledHash');
  assert.equal(cA.canonicalJson, cB.canonicalJson);
  assert.equal(compileDecisionPolicy(cA).compiledHash, cA.compiledHash, 're-compiling compiled policy is idempotent');

  const cModified = compileDecisionPolicy({
    ...specA,
    authority: { ...specA.authority, maxAmountVnd: 15_000_000 },
  });
  assert.notEqual(cModified.compiledHash, cA.compiledHash, 'changing maxAmountVnd must change compiledHash');

  // Evaluator deterministic checks
  assert.equal(evaluatePolicyAction(cA, { type: 'drop_scope', amountVnd: 1 }).decision, 'deny');
  assert.equal(evaluatePolicyAction(cA, { type: 'wire_transfer', amountVnd: 100 }).decision, 'require_approval');
  assert.equal(evaluatePolicyAction(cA, { type: 'send_invoice', amountVnd: 12_000_000 }).decision, 'require_approval');
  assert.equal(evaluatePolicyAction(cA, { type: 'export_csv', sensitivity: 'high' }).decision, 'consult');
  assert.equal(evaluatePolicyAction(cA, { type: 'bot_noise' }).decision, 'deny');
  assert.equal(evaluatePolicyAction(cA, { type: 'send_invoice', amountVnd: 2_000_000 }).decision, 'allow');
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.match(DECISION_POLICY_SCHEMA_SQL, /decision_policies/);
  assert.match(DECISION_POLICY_SCHEMA_SQL, /human_interaction_case_events/);
});

test('Mandatory Replay Gate: blocks activation before replay, after empty/failing replay, and after new revision', async () => {
  const clock = fakeClock();
  const engine = makeEnterpriseEngine({
    now: clock,
    grants: { finance: { alice: 'rw', viewer: 'r' } },
  });

  // Draft revision 1 (mode='off')
  const rev1 = engine.draftDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    spec: BASE_POLICY_SPEC,
    principalId: 'alice',
  });
  assert.equal(rev1.revision, 1);
  assert.equal(rev1.mode, 'off');
  assert.equal(rev1.compiledHash.length, 64);

  // Non-admin cannot activate even to shadow
  const notAdmin = await caught(() => engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'active',
    principalId: 'alice',
  }));
  assert.equal(notAdmin.code, 'ADMIN_REQUIRED');
  assert.equal(notAdmin.status, 403);

  // 1. Admin activating BEFORE any replay -> HARD-BLOCKED with E-007 REPLAY_REQUIRED
  const beforeReplay = await caught(() => engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'active',
    principalId: 'owner',
  }));
  assert.equal(beforeReplay.code, code(7));
  assert.equal(beforeReplay.status, 409);
  assert.equal(beforeReplay.details.code, 'REPLAY_REQUIRED');

  // 2. Empty replay suite fails closed and still blocks activation
  const emptyReplay = engine.runPolicyReplay({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    testCases: [],
    principalId: 'owner',
  });
  assert.equal(emptyReplay.passed, false);
  assert.equal(emptyReplay.totalCount, 0);
  const afterEmpty = await caught(() => engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'active',
    principalId: 'owner',
  }));
  assert.equal(afterEmpty.code, code(7));
  assert.equal(afterEmpty.details.code, 'REPLAY_REQUIRED');

  // 3. Failing replay still blocks activation
  const failingReplay = engine.runPolicyReplay({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    testCases: [
      { name: 'small-ok', action: { type: 'send_invoice', amountVnd: 2_000_000 }, expectedDecision: 'allow' },
      { name: 'wrong-expectation', action: { type: 'send_invoice', amountVnd: 25_000_000 }, expectedDecision: 'allow' },
    ],
    principalId: 'owner',
  });
  assert.equal(failingReplay.passed, false);
  assert.equal(failingReplay.passedCount, 1);
  assert.equal(failingReplay.failedCount, 1);
  assert.equal(failingReplay.totalCount, 2);

  const afterFail = await caught(() => engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'active',
    principalId: 'owner',
  }));
  assert.equal(afterFail.code, code(7));
  assert.equal(afterFail.details.code, 'REPLAY_REQUIRED');

  // Shadow mode is permitted before activation (observes without blocking)
  const shadowAct = engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'shadow',
    principalId: 'owner',
  });
  assert.equal(shadowAct.mode, 'shadow');
  const shadowEval = engine.evaluateOrOpenCase({
    scopeId: 'finance',
    policyKey: 'payments',
    action: { type: 'send_invoice', amountVnd: 25_000_000 },
    principalId: 'alice',
  });
  assert.equal(shadowEval.decision, 'allow');
  assert.equal(shadowEval.caseId, null);
  assert.equal(shadowEval.shadowEvaluation.decision, 'require_approval');

  // 4. Passing replay unlocks activation for revision 1
  const passingReplay = engine.runPolicyReplay({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    testCases: [
      { name: 'small-ok', action: { type: 'send_invoice', amountVnd: 2_000_000 }, expectedDecision: 'allow' },
      { name: 'high-amount', action: { type: 'send_invoice', amountVnd: 25_000_000 }, expectedDecision: 'require_approval' },
      { name: 'blocked', action: { type: 'drop_scope' }, expectedDecision: 'deny' },
      { name: 'consult-export', action: { type: 'export_ledger', sensitivity: 'high' }, expectedDecision: 'consult' },
    ],
    principalId: 'owner',
  });
  assert.equal(passingReplay.passed, true);
  assert.equal(passingReplay.passedCount, 4);
  assert.equal(passingReplay.compiledHash, rev1.compiledHash);

  const activated1 = engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 1,
    mode: 'active',
    principalId: 'owner',
  });
  assert.equal(activated1.mode, 'active');
  assert.equal(activated1.replayId, passingReplay.replayId);

  // 5. Editing spec creates revision 2 with a NEW compiledHash -> REQUIRES a new passing replay!
  const rev2 = engine.draftDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    spec: {
      ...BASE_POLICY_SPEC,
      authority: { ...BASE_POLICY_SPEC.authority, maxAmountVnd: 5_000_000 },
    },
    principalId: 'alice',
  });
  assert.equal(rev2.revision, 2);
  assert.notEqual(rev2.compiledHash, rev1.compiledHash);

  const rev2Blocked = await caught(() => engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 2,
    mode: 'active',
    principalId: 'owner',
  }));
  assert.equal(rev2Blocked.code, code(7));
  assert.equal(rev2Blocked.details.code, 'REPLAY_REQUIRED');

  // Run passing replay for revision 2 -> unlocks activation and demotes revision 1 to 'off'
  const rev2Replay = engine.runPolicyReplay({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 2,
    testCases: [
      { action: { type: 'send_invoice', amountVnd: 6_000_000 }, expectedDecision: 'require_approval' },
    ],
    principalId: 'owner',
  });
  assert.equal(rev2Replay.passed, true);
  const activated2 = engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    revision: 2,
    mode: 'active',
    principalId: 'owner',
  });
  assert.equal(activated2.mode, 'active');
  assert.equal(engine.getDecisionPolicy({ scopeId: 'finance', policyKey: 'payments', revision: 1, principalId: 'owner' }).mode, 'off');
  assert.equal(engine.getDecisionPolicy({ scopeId: 'finance', policyKey: 'payments', principalId: 'owner' }).revision, 2);

  // Bounded session cannot draft policies
  const boundedErr = await caught(() => engine.draftDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'payments',
    spec: BASE_POLICY_SPEC,
    principalId: 'alice',
    session: { bounded: true },
  }));
  assert.equal(boundedErr.code, code(11));
});

test('Human Interaction Cases: high-amount opens encrypted un-truncated case, append-only lifecycle, zero plaintext in SQLite', async () => {
  const clock = fakeClock();
  const engine = makeEnterpriseEngine({
    now: clock,
    grants: { finance: { alice: 'rw', reviewer: 'rw' } },
  });

  const rev = engine.draftDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'treasury',
    spec: BASE_POLICY_SPEC,
    principalId: 'owner',
  });
  engine.runPolicyReplay({
    scopeId: 'finance',
    policyKey: 'treasury',
    revision: rev.revision,
    testCases: [
      { action: { type: 'supplier_payout', amountVnd: 50_000_000 }, expectedDecision: 'require_approval' },
      { action: { type: 'export_customer_db', sensitivity: 'high' }, expectedDecision: 'consult' },
      { action: { type: 'send_invoice', amountVnd: 1_000_000 }, expectedDecision: 'allow' },
    ],
    principalId: 'owner',
  });
  engine.activateDecisionPolicy({
    scopeId: 'finance',
    policyKey: 'treasury',
    revision: rev.revision,
    mode: 'active',
    principalId: 'owner',
  });

  // Un-truncated high-value action payload (> 8KB) with distinct sensitive marker
  const secretMarker = 'CONFIDENTIAL_SUPPLIER_PAYOUT_XYZ_998877';
  const longJustification = `${secretMarker} | ${'chi tiet hop dong giao hang quy 4 '.repeat(300)}END_MARKER_42`;
  const bigAction = {
    type: 'supplier_payout',
    amountVnd: 85_000_000,
    vendorCode: 'VND-HN-771',
    justification: longJustification,
    lineItems: Array.from({ length: 40 }, (_, i) => ({ sku: `SKU-${i}`, qty: i + 1, unitPriceVnd: 500_000 })),
  };

  const evalRes = engine.evaluateOrOpenCase({
    scopeId: 'finance',
    policyKey: 'treasury',
    action: bigAction,
    principalId: 'alice',
  });
  assert.equal(evalRes.decision, 'require_approval');
  assert.equal(evalRes.caseKind, 'approval');
  assert.equal(evalRes.status, 'open');
  assert.ok(evalRes.caseId);
  assert.equal(evalRes.policyRevision, 1);
  assert.equal(evalRes.policyHash, rev.compiledHash);

  // Consultation case via askRules
  const consultRes = engine.evaluateOrOpenCase({
    scopeId: 'finance',
    policyKey: 'treasury',
    action: { type: 'export_crm_snapshot', sensitivity: 'high', summary: 'EXPORT_SECRET_DATASET' },
    principalId: 'alice',
  });
  assert.equal(consultRes.decision, 'consult');
  assert.equal(consultRes.caseKind, 'consultation');
  assert.ok(consultRes.caseId);

  // Within-authority action does not open a case
  const allowRes = engine.evaluateOrOpenCase({
    scopeId: 'finance',
    policyKey: 'treasury',
    action: { type: 'send_invoice', amountVnd: 2_000_000 },
    principalId: 'alice',
  });
  assert.equal(allowRes.decision, 'allow');
  assert.equal(allowRes.caseId, null);

  // Transition lifecycle: commented (rw) -> taken_over (rw) -> approve blocked for rw -> approved (admin)
  clock.advance(1_000);
  const commentNote = 'SECRET_REVIEW_NOTE_VERIFIED_INVOICE_DOC';
  const ev2 = engine.transitionInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    eventType: 'commented',
    note: commentNote,
    principalId: 'reviewer',
  });
  assert.equal(ev2.seq, 2);
  assert.equal(ev2.status, 'open');

  clock.advance(1_000);
  const ev3 = engine.transitionInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    eventType: 'taken_over',
    note: 'Reviewer taking manual control',
    principalId: 'reviewer',
  });
  assert.equal(ev3.seq, 3);
  assert.equal(ev3.status, 'taken_over');

  // Non-admin rw cannot approve
  const approveDenied = await caught(() => engine.transitionInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    eventType: 'approved',
    note: 'Attempting self-approval',
    principalId: 'reviewer',
  }));
  assert.equal(approveDenied.code, 'ADMIN_REQUIRED');
  assert.equal(approveDenied.status, 403);

  // Admin approves
  clock.advance(1_000);
  const approvalNote = 'CEO_FINAL_APPROVAL_CODE_ALPHA9';
  const ev4 = engine.transitionInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    eventType: 'approved',
    note: approvalNote,
    principalId: 'owner',
  });
  assert.equal(ev4.seq, 4);
  assert.equal(ev4.status, 'approved');

  // Double-approval is rejected (409)
  const doubleApprove = await caught(() => engine.transitionInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    eventType: 'rejected',
    note: 'Too late',
    principalId: 'owner',
  }));
  assert.equal(doubleApprove.code, code(7));
  assert.equal(doubleApprove.status, 409);

  // Verify decrypted case has 100% un-truncated action facts & valid append-only hash chain
  const fullCase = engine.getInteractionCase({
    scopeId: 'finance',
    caseId: evalRes.caseId,
    principalId: 'alice',
  });
  assert.equal(fullCase.status, 'approved');
  assert.equal(fullCase.chainValid, true);
  assert.equal(fullCase.actionFacts.action.justification, longJustification, 'action facts must not be truncated');
  assert.equal(fullCase.actionFacts.action.lineItems.length, 40);
  assert.deepEqual(fullCase.events.map((e) => e.eventType), ['opened', 'commented', 'taken_over', 'approved']);
  assert.equal(fullCase.events[1].note, commentNote);
  assert.equal(fullCase.events[3].note, approvalNote);

  // Database-level append-only immutability on human_interaction_case_events
  assert.throws(
    () => engine.db.prepare("UPDATE human_interaction_case_events SET event_type = 'rejected' WHERE case_id = ?").run(evalRes.caseId),
    /append-only/,
  );
  assert.throws(
    () => engine.db.prepare('DELETE FROM human_interaction_case_events WHERE case_id = ?').run(evalRes.caseId),
    /append-only/,
  );

  // Zero-plaintext verification across all raw SQLite tables
  const rawDump = JSON.stringify({
    policies: engine.db.prepare('SELECT * FROM decision_policies').all(),
    replays: engine.db.prepare('SELECT * FROM decision_replays').all(),
    cases: engine.db.prepare('SELECT * FROM human_interaction_cases').all(),
    events: engine.db.prepare('SELECT * FROM human_interaction_case_events').all(),
    audit: engine.db.prepare('SELECT * FROM governance_audit').all(),
  });
  assert.equal(rawDump.includes(secretMarker), false, 'raw SQLite must contain zero action fact plaintext');
  assert.equal(rawDump.includes('END_MARKER_42'), false, 'raw SQLite must contain zero un-truncated payload plaintext');
  assert.equal(rawDump.includes(commentNote), false, 'raw SQLite must contain zero case comment plaintext');
  assert.equal(rawDump.includes(approvalNote), false, 'raw SQLite must contain zero approval note plaintext');
  assert.equal(rawDump.includes('EXPORT_SECRET_DATASET'), false, 'raw SQLite must contain zero consult payload plaintext');
  assert.equal(rawDump.includes('mute-public-chatter'), false, 'raw SQLite must contain zero policy rule plaintext');
});

test('Scheduled Job Creator Re-Verification: passes while active, immediately fails closed after suspend, downgrade, or revoke', () => {
  const clock = fakeClock();
  const engine = makeEnterpriseEngine({
    now: clock,
    grants: { ops: { alice: 'rw', readonly: 'r' } },
  });

  // Read-only user cannot register an 'rw' scheduled job
  assert.throws(
    () => engine.registerScheduledJob({
      scopeId: 'ops',
      jobKey: 'nightly-consolidate',
      kind: 'consolidate',
      intervalMs: 60_000,
      principalId: 'readonly',
    }),
    (err) => err.code === code(4),
  );

  // Active rw creator registers job
  const reg = engine.registerScheduledJob({
    scopeId: 'ops',
    jobKey: 'nightly-consolidate',
    kind: 'consolidate',
    intervalMs: 3_600_000,
    principalId: 'alice',
  });
  assert.equal(reg.creatorPrincipalId, 'alice');
  assert.equal(reg.enabled, true);

  // Passes while alice is active with 'rw'
  const okByJob = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' });
  assert.equal(okByJob.allowed, true);
  assert.equal(okByJob.reason, 'ok');
  assert.equal(okByJob.currentMode, 'rw');

  const okDirect = engine.verifyScheduledJobCreator({
    scopeId: 'ops',
    creatorPrincipalId: 'alice',
    requiredMode: 'rw',
  });
  assert.equal(okDirect.allowed, true);

  // 1. Suspend creator -> IMMEDIATELY fails closed with 'creator_suspended'
  engine.suspendPrincipal({ target: 'alice', principalId: 'owner' });
  const afterSuspend = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' });
  assert.equal(afterSuspend.allowed, false);
  assert.equal(afterSuspend.reason, 'creator_suspended');

  const afterSuspendDirect = engine.verifyScheduledJobCreator({
    scopeId: 'ops',
    creatorPrincipalId: 'alice',
    requiredMode: 'rw',
  });
  assert.equal(afterSuspendDirect.allowed, false);
  assert.equal(afterSuspendDirect.reason, 'creator_suspended');

  // Reinstate creator -> allowed again
  engine.reinstatePrincipal({ target: 'alice', principalId: 'owner' });
  assert.equal(engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' }).allowed, true);

  // 2. Downgrade grant from 'rw' to 'r' -> IMMEDIATELY fails closed with 'insufficient_mode'
  engine.grantScope({ scopeId: 'ops', target: 'alice', mode: 'r', principalId: 'owner' });
  const afterDowngrade = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' });
  assert.equal(afterDowngrade.allowed, false);
  assert.equal(afterDowngrade.reason, 'insufficient_mode');
  assert.equal(afterDowngrade.currentMode, 'r');

  // Re-grant 'rw' -> allowed again; mark bounded -> fails closed for 'rw' job
  engine.grantScope({ scopeId: 'ops', target: 'alice', mode: 'rw', principalId: 'owner' });
  engine.setBoundedSession({ target: 'alice', bounded: true, principalId: 'owner' });
  const afterBounded = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' });
  assert.equal(afterBounded.allowed, false);
  assert.equal(afterBounded.reason, 'insufficient_mode');
  engine.setBoundedSession({ target: 'alice', bounded: false, principalId: 'owner' });
  assert.equal(engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' }).allowed, true);

  // 3. Revoke scope grant -> IMMEDIATELY fails closed with 'creator_revoked'
  engine.revokeScope({ scopeId: 'ops', target: 'alice', principalId: 'owner' });
  const afterRevoke = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nightly-consolidate' });
  assert.equal(afterRevoke.allowed, false);
  assert.equal(afterRevoke.reason, 'creator_revoked');

  // Unknown job fails closed
  const missingJob = engine.verifyScheduledJobCreator({ scopeId: 'ops', jobKey: 'nonexistent-job' });
  assert.equal(missingJob.allowed, false);
  assert.equal(missingJob.reason, 'job_not_found');
});

test('Backup Scheduler: disk retention rotation (keepLast=2 across 4 runs), tamper & cross-scope verify, dry-run restore, and encrypted loopback HTTP delivery', async (t) => {
  const clock = fakeClock();
  const engine = makeEnterpriseEngine({
    now: clock,
    grants: {
      alpha: { alice: 'rw', adminA: 'admin' },
      beta: { bob: 'rw' },
    },
  });

  // Seed scope 'alpha' with live records, retracted record, private record, fact, lesson, vault node/record, decision policy
  const liveSecret = 'Đơn hàng đặc biệt ALPHA_SECRET_WATERMARK_1122';
  const retractedSecret = 'RETRACTED_SHOULD_NOT_BE_IN_BACKUP_3344';
  const privateSecret = 'PRIVATE_DEVICE_ONLY_SECRET_5566';
  const factSecret = 'FACT_VALUE_SECRET_7788';
  const lessonSecret = 'LESSON_DIRECTIVE_SECRET_9900';
  const vaultSecret = 'VAULT_LEAF_SECRET_ABCD';

  engine.ingestSource({ scopeId: 'alpha', principalId: 'alice', sourceId: 'src-live', content: liveSecret });
  engine.ingestSource({ scopeId: 'alpha', principalId: 'alice', sourceId: 'src-retracted', content: retractedSecret });
  engine.retractSource({ scopeId: 'alpha', principalId: 'owner', sourceId: 'src-retracted' });
  engine.ingestSource({
    scopeId: 'alpha',
    principalId: 'owner',
    sourceId: 'src-priv',
    channelType: 'private',
    content: privateSecret,
  });
  engine.recordFact({
    scopeId: 'alpha',
    principalId: 'owner',
    subject: 'Khách hàng Lan',
    predicate: 'hạn mức công nợ',
    value: factSecret,
  });
  engine.recordLesson({
    scopeId: 'alpha',
    principalId: 'alice',
    branch: 'directive',
    text: lessonSecret,
    sourceIds: ['src-live'],
  });
  engine.createVaultNode({ scopeId: 'alpha', branchId: 'contracts', label: 'Hợp đồng', principalId: 'owner' });
  engine.writeVaultRecord({ scopeId: 'alpha', branchId: 'contracts', text: vaultSecret, principalId: 'owner' });
  engine.draftDecisionPolicy({ scopeId: 'alpha', policyKey: 'default', spec: BASE_POLICY_SPEC, principalId: 'owner' });

  // Seed a second scope 'beta'
  engine.ingestSource({ scopeId: 'beta', principalId: 'bob', sourceId: 'beta-1', content: 'Dữ liệu riêng của miền beta.' });

  // Non-admin (alice has 'rw') is rejected from backup operations
  const nonAdminErr = await caught(() => engine.createEncryptedScopeBundle({ scopeId: 'alpha', principalId: 'alice' }));
  assert.equal(nonAdminErr.code, 'ADMIN_REQUIRED');

  // 1. Disk backup with retention rotation: keepLast = 2 across 4 runs
  const dir = tempDir(t, 'deepsea-bak-');
  const sentinelPath = join(dir, 'unrelated-note.txt');
  writeFileSync(sentinelPath, 'do-not-delete', 'utf8');

  // Also create 1 backup for 'beta' in the same directory to verify rotation is strictly per-scope
  const betaBak = await engine.runBackupToDisk({ scopeId: 'beta', backupDir: dir, keepLast: 2, principalId: 'owner' });
  assert.ok(existsSync(betaBak.filePath));

  const runs = [];
  for (let i = 0; i < 4; i += 1) {
    clock.advance(5_000);
    const r = await engine.runBackupToDisk({ scopeId: 'alpha', backupDir: dir, keepLast: 2, principalId: 'owner' });
    runs.push(r);
  }

  // Verify exact 2 newest alpha files kept, 2 oldest pruned, beta + sentinel untouched
  const allFiles = readdirSync(dir);
  const alphaFiles = allFiles.filter((f) => f.includes('alpha') && f.endsWith('.dsbak.json'));
  assert.equal(alphaFiles.length, 2, 'must keep exact 2 newest backup files for alpha');
  assert.equal(existsSync(runs[0].filePath), false, 'oldest backup #1 must be pruned');
  assert.equal(existsSync(runs[1].filePath), false, 'second oldest backup #2 must be pruned');
  assert.equal(existsSync(runs[2].filePath), true, 'backup #3 must be kept');
  assert.equal(existsSync(runs[3].filePath), true, 'newest backup #4 must be kept');
  assert.equal(existsSync(betaBak.filePath), true, 'other scope backup must not be pruned');
  assert.equal(existsSync(sentinelPath), true, 'unrelated non-backup file must not be pruned');
  assert.equal(runs[3].keptCount, 2);
  assert.equal(runs[3].prunedCount, 1);

  // Verify zero plaintext on disk in newest backup file
  const rawDiskContent = readFileSync(runs[3].filePath, 'utf8');
  for (const secret of [liveSecret, retractedSecret, privateSecret, factSecret, lessonSecret, vaultSecret, 'mute-public-chatter']) {
    assert.equal(rawDiskContent.includes(secret), false, `disk backup must contain zero plaintext (${secret})`);
  }

  // 2. verifyBackupBundle: valid passes; tampered & cross-scope replay rejected
  const diskBundle = JSON.parse(rawDiskContent);
  assert.equal(diskBundle.format, BACKUP_FORMAT);
  const verified = engine.verifyBackupBundle({ scopeId: 'alpha', bundle: diskBundle, principalId: 'owner' });
  assert.equal(verified.valid, true);
  assert.equal(verified.counts.records, 1, 'only live non-private record included');
  assert.equal(verified.counts.facts, 1);
  assert.equal(verified.counts.lessons, 1);
  assert.equal(verified.counts.vaultNodes, 1);
  assert.equal(verified.counts.vaultRecords, 1);
  assert.equal(verified.counts.policies, 1);
  assert.equal(verified.includesPrivate, false);

  // Tampered ciphertext (character mutation) -> rejected by SHA-256 check
  const tamperedCipher = { ...diskBundle, cipher: `${diskBundle.cipher.slice(0, -4)}AAAA` };
  const tamperErr = await caught(() => engine.verifyBackupBundle({ scopeId: 'alpha', bundle: tamperedCipher, principalId: 'owner' }));
  assert.equal(tamperErr.code, 'INVALID_REQUEST');
  assert.equal(tamperErr.details.code, 'BACKUP_TAMPERED');

  // Tampered ciphertext WITH recomputed outer sha256 -> STILL rejected by AES-256-GCM auth tag!
  const forgedCipherBundle = { ...tamperedCipher, sha256: computeBundleSha256(tamperedCipher) };
  const gcmErr = await caught(() => engine.verifyBackupBundle({ scopeId: 'alpha', bundle: forgedCipherBundle, principalId: 'owner' }));
  assert.equal(gcmErr.code, 'INTERNAL');

  // Tampered counts -> rejected
  const tamperedCounts = { ...diskBundle, counts: { ...diskBundle.counts, records: 999 } };
  const countErr = await caught(() => engine.verifyBackupBundle({ scopeId: 'alpha', bundle: tamperedCounts, principalId: 'owner' }));
  assert.equal(countErr.details.code, 'BACKUP_TAMPERED');

  // Cross-scope replay (alpha bundle verified under beta) -> rejected with E-004
  const crossScopeErr = await caught(() => engine.verifyBackupBundle({ scopeId: 'beta', bundle: diskBundle, principalId: 'owner' }));
  assert.equal(crossScopeErr.code, code(4));

  // Cross-scope forgery (attacker rewrites scopeId='beta' AND recomputes sha256) -> rejected by AES-256-GCM AAD!
  const forgedCrossBase = { ...diskBundle, scopeId: 'beta' };
  const forgedCross = { ...forgedCrossBase, sha256: computeBundleSha256(forgedCrossBase) };
  const aadErr = await caught(() => engine.verifyBackupBundle({ scopeId: 'beta', bundle: forgedCross, principalId: 'owner' }));
  assert.equal(aadErr.code, 'INTERNAL');

  // Wrong encryption key rejects decryption
  const wrongKeyEngine = makeEnterpriseEngine({
    encryptionKey: 'ab'.repeat(32),
    grants: { alpha: { adminA: 'admin' } },
  });
  const wrongKeyErr = await caught(() => wrongKeyEngine.verifyBackupBundle({ scopeId: 'alpha', bundle: diskBundle, principalId: 'owner' }));
  assert.equal(wrongKeyErr.code, 'INTERNAL');
  wrongKeyEngine.close();

  // Explicit deviceLocal:true includes private records for local-device admin backup
  const localBundle = engine.createEncryptedScopeBundle({ scopeId: 'alpha', principalId: 'owner', deviceLocal: true });
  const localVerified = engine.verifyBackupBundle({ scopeId: 'alpha', bundle: localBundle, principalId: 'owner' });
  assert.equal(localVerified.counts.records, 2, 'deviceLocal backup includes live + private records');
  assert.equal(localVerified.includesPrivate, true);
  assert.equal(JSON.stringify(localBundle).includes(privateSecret), false, 'deviceLocal bundle still has zero plaintext');

  // 3. Non-destructive restoreBackupDryRun
  const countsBeforeDryRun = rowCounts(engine);
  const dryRunSame = engine.restoreBackupDryRun({ scopeId: 'alpha', bundle: diskBundle, principalId: 'owner' });
  assert.equal(dryRunSame.dryRun, true);
  assert.equal(dryRunSame.applied, false);
  assert.equal(dryRunSame.valid, true);
  assert.equal(dryRunSame.totalWouldCreate, 0);
  assert.deepEqual(rowCounts(engine), countsBeforeDryRun, 'dry-run must not mutate any SQLite table');

  // Dry-run against a fresh engine with the same key reports every backed-up item as wouldCreate without mutating DB
  const freshEngine = makeEnterpriseEngine({ grants: { alpha: { adminA: 'admin' } } });
  const freshCountsBefore = rowCounts(freshEngine);
  const dryRunFresh = freshEngine.restoreBackupDryRun({ scopeId: 'alpha', bundle: diskBundle, principalId: 'owner' });
  assert.equal(dryRunFresh.dryRun, true);
  assert.equal(dryRunFresh.applied, false);
  assert.equal(dryRunFresh.plan.records.wouldCreate, 1);
  assert.equal(dryRunFresh.plan.facts.wouldCreate, 1);
  assert.equal(dryRunFresh.plan.lessons.wouldCreate, 1);
  assert.equal(dryRunFresh.plan.vaultNodes.wouldCreate, 1);
  assert.equal(dryRunFresh.plan.vaultRecords.wouldCreate, 1);
  assert.equal(dryRunFresh.plan.policies.wouldCreate, 1);
  assert.equal(dryRunFresh.totalWouldCreate, 6);
  assert.deepEqual(rowCounts(freshEngine), freshCountsBefore, 'fresh engine DB must remain untouched by dry-run');
  freshEngine.close();

  // 4. runBackupToHttp: blocks non-loopback unless allowRemote:true; delivers encrypted bundle to loopback server
  const remoteBlocked = await caught(() => engine.runBackupToHttp({
    scopeId: 'alpha',
    endpoint: 'https://backup.invalid/v1/upload',
    principalId: 'owner',
  }));
  assert.equal(remoteBlocked.code, 'INVALID_REQUEST');
  assert.equal(remoteBlocked.details.code, 'REMOTE_TARGET_BLOCKED');

  // Allow remote via explicit opt-in with injected mock fetchImpl (no real network call)
  let remoteCaptured = null;
  const remoteOk = await engine.runBackupToHttp({
    scopeId: 'alpha',
    endpoint: 'https://backup.invalid/v1/upload',
    allowRemote: true,
    headers: { Authorization: 'Bearer super-secret-upload-token' },
    fetchImpl: async (url, init) => {
      remoteCaptured = { url, init };
      return { status: 201, ok: true, headers: new Headers({ etag: '"etag-remote-1"' }) };
    },
    principalId: 'owner',
  });
  assert.equal(remoteOk.status, 201);
  assert.equal(remoteOk.etag, '"etag-remote-1"');
  assert.equal(remoteCaptured.init.redirect, 'error');
  assert.equal(remoteCaptured.init.body.includes(liveSecret), false);

  // Real loopback HTTP server verification
  const receivedRequests = [];
  let serverStatus = 201;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(serverStatus, { 'content-type': 'application/json', etag: '"sha-receipt-01"' });
      res.end(JSON.stringify({ ok: serverStatus >= 200 && serverStatus < 300 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const { port } = server.address();

  const httpRes = await engine.runBackupToHttp({
    scopeId: 'alpha',
    endpoint: `http://127.0.0.1:${port}/backups/alpha`,
    headers: { 'X-Custom-Target': 'vault-archive' },
    principalId: 'owner',
  });
  assert.equal(httpRes.target, 'http');
  assert.equal(httpRes.status, 201);
  assert.equal(httpRes.etag, '"sha-receipt-01"');
  assert.equal(receivedRequests.length, 1);

  const wire = receivedRequests[0];
  assert.equal(wire.method, 'POST');
  assert.equal(wire.headers['x-deepsea-backup-format'], BACKUP_FORMAT);
  assert.equal(wire.headers['x-deepsea-backup-sha256'], httpRes.sha256);
  assert.equal(wire.headers['x-custom-target'], 'vault-archive');
  for (const secret of [liveSecret, retractedSecret, privateSecret, factSecret, lessonSecret, vaultSecret]) {
    assert.equal(wire.rawBody.includes(secret), false, `wire payload must contain zero plaintext (${secret})`);
  }
  const wireBundle = JSON.parse(wire.rawBody);
  assert.equal(engine.verifyBackupBundle({ scopeId: 'alpha', bundle: wireBundle, principalId: 'owner' }).valid, true);

  // Non-2xx HTTP receipt throws error
  serverStatus = 503;
  const httpFail = await caught(() => engine.runBackupToHttp({
    scopeId: 'alpha',
    endpoint: `http://127.0.0.1:${port}/backups/alpha`,
    principalId: 'owner',
  }));
  assert.equal(httpFail.code, 'INTERNAL');
  assert.equal(httpFail.details.code, 'BACKUP_HTTP_REJECTED');

  // Audit trail contains backup.disk and backup.http with zero secrets or auth tokens
  const auditItems = engine.listAudit({ scopeId: 'alpha', principalId: 'owner' }).items;
  assert.ok(auditItems.some((a) => a.action === 'backup.disk'));
  assert.ok(auditItems.some((a) => a.action === 'backup.http'));
  const auditText = JSON.stringify(auditItems);
  assert.equal(auditText.includes(liveSecret), false);
  assert.equal(auditText.includes('super-secret-upload-token'), false);
});
