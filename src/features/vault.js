// Leaf-Only Vault, authority-based fact resolution, QuickNote key.
import { assertNoSensitive, assertPure } from '../purity_gate.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { randomId, randomSecret, sha256 } from '../crypto.js';
import { fold } from '../text.js';
import { normalizeConflictMode } from '../legacy_compat.js';
import { MODE_RANK, checkId, checkText, clampLimit, toMs } from '../util.js';

export const AUTHORITY = Object.freeze({ owner_explicit: 4, member_confirmed: 3, agent_derived: 2, passive_extracted: 1 });
export const QUICKNOTE_CONFIRM_MS = 4_000;

export function authorityOf(v) {
  if (typeof v === 'string' && AUTHORITY[v]) return AUTHORITY[v];
  const n = Number(v);
  if (Number.isInteger(n) && n >= 1 && n <= 4) return n;
  throw invalid('authorityRank must be 1..4 or owner_explicit | member_confirmed | agent_derived | passive_extracted');
}

const overlaps = (a, b) => (a.validFrom ?? -Infinity) < (b.validUntil ?? Infinity) && (b.validFrom ?? -Infinity) < (a.validUntil ?? Infinity);

/**
 * Deterministically resolves a candidate fact against live facts with the same subject+predicate.
 * Single-valued predicates (default) supersede same-authority overlapping facts with a new value;
 * pass `{ multiValued: true }` to keep multiple equal-authority values alongside each other.
 * Returns {verdict: 'append'|'supersede'|'dispute'|'skip', against: id[]}.
 */
export function reconcileFactCandidate(existing, candidate, { multiValued = false } = {}) {
  const live = existing.filter((f) => overlaps(f, candidate));
  if (!live.length) return { verdict: 'append', against: [] };
  const same = live.filter((f) => f.valueHash === candidate.valueHash);
  if (same.some((f) => f.authorityRank >= candidate.authorityRank)) return { verdict: 'skip', against: same.map((f) => f.id) };
  const top = Math.max(...live.map((f) => f.authorityRank));
  if (candidate.authorityRank > top) return { verdict: 'supersede', against: live.map((f) => f.id) };
  if (candidate.authorityRank < top) return { verdict: 'dispute', against: live.filter((f) => f.authorityRank === top).map((f) => f.id) };
  if (!multiValued) return { verdict: 'supersede', against: live.map((f) => f.id) };
  return { verdict: 'append', against: [] };
}

export const vaultMethods = {
  node(scopeId, branchId) {
    const n = this.db.prepare('SELECT * FROM vault_nodes WHERE scope_id = ? AND branch_id = ?').get(scopeId, branchId);
    if (!n) throw plainError('NOT_FOUND', 'vault branch not found', { branchId });
    return n;
  },

  hasChildren(scopeId, branchId) {
    return Boolean(this.db.prepare('SELECT 1 FROM vault_nodes WHERE scope_id = ? AND parent_id = ?').get(scopeId, branchId));
  },

  /** Effective permission on a branch: the nearest ACL on the path to the root wins (child overrides parent); otherwise follows the scope grant. */
  branchMode(principalId, scopeId, branchId) {
    if (this.isOwner(principalId)) return 'rw';
    let cur = branchId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const acl = this.db.prepare('SELECT mode FROM vault_branch_acl WHERE scope_id = ? AND branch_id = ? AND principal_id = ?').get(scopeId, cur, principalId);
      if (acl) return acl.mode;
      cur = this.db.prepare('SELECT parent_id FROM vault_nodes WHERE scope_id = ? AND branch_id = ?').get(scopeId, cur)?.parent_id || null;
    }
    const g = this.db.prepare('SELECT mode FROM scope_grants WHERE scope_id = ? AND principal_id = ?').get(scopeId, principalId)?.mode;
    if (!g) return null;
    return g === 'r' ? 'r' : 'rw';
  },

  assertBranch(principalId, scopeId, branchId, need) {
    const mode = this.branchMode(principalId, scopeId, branchId);
    if (!mode || !(MODE_RANK[mode] >= MODE_RANK[need])) throw memoryError(4, `branch access '${need}' required`, { branchId, mode });
    return mode;
  },

  createVaultNode({ scopeId, branchId, parentId, label, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(branchId, 'branchId');
    const text = checkText(label ?? branchId, 'label', 200);
    assertNoSensitive(text, 'label');
    if (parentId !== undefined && parentId !== null) {
      checkId(parentId, 'parentId');
      this.node(scopeId, parentId);
      this.assertBranch(principalId, scopeId, parentId, 'rw');
      if (this.db.prepare('SELECT 1 FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL').get(scopeId, parentId)) {
        throw memoryError(12, 'parent branch holds records; only leaves may hold records', { parentId });
      }
    }
    if (this.db.prepare('SELECT 1 FROM vault_nodes WHERE scope_id = ? AND branch_id = ?').get(scopeId, branchId)) throw memoryError(7, 'branch already exists', { branchId });
    const t = this.now();
    this.db.prepare('INSERT INTO vault_nodes (id, scope_id, branch_id, parent_id, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(randomId('vn'), scopeId, branchId, parentId ?? null, text, t, t);
    this.audit(scopeId, principalId, 'vault.node', branchId, { parentId: parentId ?? null });
    return { branchId };
  },

  vaultTree({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    const nodes = this.db.prepare('SELECT branch_id, parent_id, label FROM vault_nodes WHERE scope_id = ? ORDER BY branch_id').all(scopeId);
    const counts = new Map(this.db.prepare('SELECT branch_id, COUNT(*) AS n FROM vault_records WHERE scope_id = ? AND archived_at IS NULL GROUP BY branch_id').all(scopeId).map((r) => [r.branch_id, r.n]));
    const parents = new Set(nodes.map((n) => n.parent_id).filter(Boolean));
    return {
      nodes: nodes.map((n) => ({ branchId: n.branch_id, parentId: n.parent_id, label: n.label, isLeaf: !parents.has(n.branch_id),
        records: counts.get(n.branch_id) || 0, mode: this.branchMode(principalId, scopeId, n.branch_id) })),
    };
  },

  /** Sets a branch ACL. The grantor cannot exceed the permission ceiling they hold on that branch → 009. */
  setVaultAcl({ scopeId, branchId, target, mode, principalId } = {}) {
    this.acl(principalId, scopeId, 'rw');
    checkId(branchId, 'branchId');
    checkId(target, 'principalId');
    if (!['r', 'rw'].includes(mode)) throw invalid("mode must be 'r' or 'rw'");
    this.node(scopeId, branchId);
    const mine = this.branchMode(principalId, scopeId, branchId);
    if (!mine || MODE_RANK[mine] < MODE_RANK[mode]) throw memoryError(9, 'grant exceeds the grantor ceiling', { branchId, ceiling: mine, requested: mode });
    const t = this.now();
    this.db.prepare(`INSERT INTO vault_branch_acl (id, scope_id, branch_id, principal_id, mode, granted_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, branch_id, principal_id) DO UPDATE SET mode = excluded.mode, granted_by = excluded.granted_by, updated_at = excluded.updated_at`)
      .run(randomId('acl'), scopeId, branchId, target, mode, principalId, t, t);
    this.audit(scopeId, principalId, 'vault.acl', branchId, { target, mode });
    return { branchId, principalId: target, mode };
  },

  writeVaultRecord({ scopeId, branchId, text, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.assertSharedWrite(principalId, session);
    checkId(branchId, 'branchId');
    const body = checkText(text, 'text', 65_536);
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'rw');
    if (this.hasChildren(scopeId, branchId)) throw memoryError(12, 'records may only be written to leaf branches', { branchId });
    assertPure(body, { field: 'text' });
    return this.tx(() => {
      const t = this.now();
      const id = randomId('vr');
      this.db.prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, scopeId, branchId, this.enc(scopeId, id, body), this.hash(body), principalId, t, t);
      if (typeof this.indexIslandItem === 'function') {
        this.indexIslandItem(scopeId, 'vault', id, body, { branchId });
      }
      this.audit(scopeId, principalId, 'vault.record', branchId, { recordId: id });
      this.bumpVersion(scopeId);
      return { recordId: id };
    });
  },

  listVaultRecords({ scopeId, branchId, principalId, limit } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(branchId, 'branchId');
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'r');
    return {
      items: this.db.prepare('SELECT * FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at, id LIMIT ?')
        .all(scopeId, branchId, clampLimit(limit, 500)).map((r) => ({ recordId: r.id, text: this.dec(scopeId, r.id, r.text_cipher), createdAt: r.created_at })),
    };
  },

  subtree(scopeId, branchId) {
    const out = [branchId];
    for (let i = 0; i < out.length; i += 1) {
      for (const c of this.db.prepare('SELECT branch_id FROM vault_nodes WHERE scope_id = ? AND parent_id = ?').all(scopeId, out[i])) out.push(c.branch_id);
    }
    return out;
  },

  captureBranch(scopeId, branchId) {
    const records = [];
    for (const b of this.subtree(scopeId, branchId)) {
      for (const r of this.db.prepare('SELECT * FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at, id').all(scopeId, b)) {
        records.push({ branchId: b, text: this.dec(scopeId, r.id, r.text_cipher), hash: r.text_hash });
      }
    }
    return records;
  },

  snapshotVault({ scopeId, branchId, principalId, reason = 'manual', conflictMode: requestedMode = 'merge' } = {}) {
    const conflictMode = normalizeConflictMode(requestedMode);
    this.acl(principalId, scopeId, 'r');
    checkId(branchId, 'branchId');
    if (!['keep_latest', 'merge', 'ask_user'].includes(conflictMode)) throw invalid("conflictMode must be 'keep_latest' | 'merge' | 'ask_user'");
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'r');
    return this.tx(() => this.writeSnapshot(scopeId, branchId, reason, principalId, conflictMode));
  },

  writeSnapshot(scopeId, branchId, reason, principalId, conflictMode = 'merge') {
    const records = this.captureBranch(scopeId, branchId);
    const id = randomId('snap');
    const t = this.now();
    const snapPayload = { conflictMode, records };
    this.db.prepare('INSERT INTO vault_snapshots (id, scope_id, branch_id, payload_cipher, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, scopeId, branchId, this.enc(scopeId, id, JSON.stringify(snapPayload)), String(reason).slice(0, 40), t, t);
    this.audit(scopeId, principalId, 'vault.snapshot', branchId, { snapshotId: id, records: records.length, conflictMode });
    return { snapshotId: id, records: records.length, conflictMode, createdAt: t };
  },

  readSnapshot(scopeId, snapshotId) {
    checkId(snapshotId, 'snapshotId');
    const s = this.db.prepare('SELECT * FROM vault_snapshots WHERE scope_id = ? AND id = ?').get(scopeId, snapshotId);
    if (!s) throw plainError('NOT_FOUND', 'snapshot not found', { snapshotId });
    const parsed = JSON.parse(this.dec(scopeId, s.id, s.payload_cipher));
    const records = Array.isArray(parsed) ? parsed : (parsed.records || []);
    const conflictMode = Array.isArray(parsed) ? 'merge' : normalizeConflictMode(parsed.conflictMode || 'merge');
    return { ...s, records, conflictMode };
  },

  listVaultSnapshots({ scopeId, branchId, principalId, limit = 20 } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(branchId, 'branchId');
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'r');
    const rows = this.db.prepare('SELECT id, reason, payload_cipher, created_at FROM vault_snapshots WHERE scope_id = ? AND branch_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(scopeId, branchId, clampLimit(limit, 20));
    return {
      branchId,
      snapshots: rows.map((row) => {
        const parsed = JSON.parse(this.dec(scopeId, row.id, row.payload_cipher));
        const records = Array.isArray(parsed) ? parsed : (parsed.records || []);
        const conflictMode = Array.isArray(parsed) ? 'merge' : normalizeConflictMode(parsed.conflictMode || 'merge');
        return { snapshotId: row.id, reason: row.reason, conflictMode, recordCount: records.length, createdAt: row.created_at };
      }),
    };
  },

  /** Diff between a snapshot and another snapshot (or the current state). */
  diffVault({ scopeId, snapshotId, against, fromId, toId, principalId } = {}) {
    snapshotId = snapshotId ?? fromId;
    against = against ?? toId;
    this.acl(principalId, scopeId, 'r');
    const a = this.readSnapshot(scopeId, snapshotId);
    this.assertBranch(principalId, scopeId, a.branch_id, 'r');
    for (const b of this.subtree(scopeId, a.branch_id)) this.assertBranch(principalId, scopeId, b, 'r');
    let bSnap = null;
    if (against !== undefined && against !== null && against !== '') {
      bSnap = this.readSnapshot(scopeId, against);
      this.assertBranch(principalId, scopeId, bSnap.branch_id, 'r');
      for (const b of this.subtree(scopeId, bSnap.branch_id)) this.assertBranch(principalId, scopeId, b, 'r');
      for (const rec of bSnap.records) this.assertBranch(principalId, scopeId, rec.branchId, 'r');
      if (bSnap.branch_id !== a.branch_id) {
        throw invalid('cannot diff snapshots from different branches', { branchId: a.branch_id, againstBranchId: bSnap.branch_id });
      }
    }
    const bRecords = bSnap ? bSnap.records : this.captureBranch(scopeId, a.branch_id);
    const key = (r) => `${r.branchId}|${r.hash}`;
    const aKeys = new Set(a.records.map(key));
    const bKeys = new Set(bRecords.map(key));
    return {
      branchId: a.branch_id,
      added: bRecords.filter((r) => !aKeys.has(key(r))).map(({ branchId, text }) => ({ branchId, text })),
      removed: a.records.filter((r) => !bKeys.has(key(r))).map(({ branchId, text }) => ({ branchId, text })),
      unchanged: a.records.filter((r) => bKeys.has(key(r))).length,
    };
  },

  /** Non-destructive restore: snapshots the current state, archives existing records, copies back the snapshot's records. */
  restoreVault({ scopeId, snapshotId, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.assertSharedWrite(principalId, session);
    const snap = this.readSnapshot(scopeId, snapshotId);
    this.assertBranch(principalId, scopeId, snap.branch_id, 'rw');
    const sub = this.subtree(scopeId, snap.branch_id);
    for (const b of sub) this.assertBranch(principalId, scopeId, b, 'rw');
    for (const b of new Set(snap.records.map((r) => r.branchId))) {
      this.assertBranch(principalId, scopeId, b, 'rw');
    }
    return this.tx(() => {
      const before = this.writeSnapshot(scopeId, snap.branch_id, 'pre-restore', principalId);
      const t = this.now();
      let archived = 0;
      for (const b of sub) {
        const toArchive = this.db.prepare('SELECT id FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL').all(scopeId, b).map((r) => r.id);
        archived += this.db.prepare('UPDATE vault_records SET archived_at = ?, updated_at = ? WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL').run(t, t, scopeId, b).changes;
        if (typeof this.unindexIslandItem === 'function') {
          for (const oldId of toArchive) this.unindexIslandItem(scopeId, 'vault', oldId);
        }
      }
      let restored = 0;
      for (const r of snap.records) {
        this.assertBranch(principalId, scopeId, r.branchId, 'rw');
        if (!this.db.prepare('SELECT 1 FROM vault_nodes WHERE scope_id = ? AND branch_id = ?').get(scopeId, r.branchId)) continue;
        if (this.hasChildren(scopeId, r.branchId)) continue;
        const id = randomId('vr');
        this.db.prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, scopeId, r.branchId, this.enc(scopeId, id, r.text), r.hash, principalId, t, t);
        if (typeof this.indexIslandItem === 'function') {
          this.indexIslandItem(scopeId, 'vault', id, r.text, { branchId: r.branchId });
        }
        restored += 1;
      }
      const after = this.writeSnapshot(scopeId, snap.branch_id, 'post-restore', principalId);
      this.bumpVersion(scopeId);
      return { snapshotId: after.snapshotId, preRestoreSnapshotId: before.snapshotId, restoredFrom: snapshotId, restored, archived };
    });
  },

  // ---- fact ----
  factRow(scopeId, r) {
    const p = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
    return {
      factId: r.id, subject: p.subject, predicate: p.predicate, value: p.value, authorityRank: r.authority_rank,
      validFrom: r.valid_from, validUntil: r.valid_until, eventDate: r.event_date, status: r.status, supersededBy: r.superseded_by,
    };
  },

  /** Writes a fact: higher supersedes, lower becomes disputed (throws 010 after recording into the dispute queue), equal appends. */
  recordFact(args = {}) {
    const { scopeId, principalId, session } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    const subject = checkText(args.subject, 'subject', 500);
    const predicate = checkText(args.predicate, 'predicate', 200);
    if (args.value === undefined || args.value === null || String(args.value).length > 4000) throw invalid('value is required (≤ 4000 chars)');
    const value = String(args.value);
    assertNoSensitive({ subject, predicate, value }, 'fact');
    const rank = authorityOf(args.authorityRank ?? (this.isOwner(principalId) ? 4 : 3));
    if (rank === 4 && !this.isOwner(principalId) && this.acl(principalId, scopeId, 'rw') !== 'admin') {
      throw memoryError(9, 'owner_explicit authority requires the owner', { requested: rank });
    }
    const cand = {
      subjectKey: this.ik(`s:${fold(subject).trim()}`), predicateKey: this.ik(`p:${fold(predicate).trim()}`),
      valueHash: this.hash(fold(value).trim()), authorityRank: rank,
      validFrom: toMs(args.validFrom), validUntil: toMs(args.validUntil),
    };
    if (cand.validFrom !== null && cand.validUntil !== null && cand.validUntil <= cand.validFrom) throw invalid('validUntil must be after validFrom');
    const out = this.tx(() => {
      const existing = this.db.prepare(`SELECT * FROM facts WHERE scope_id = ? AND subject_key = ? AND predicate_key = ? AND status = 'active'`)
        .all(scopeId, cand.subjectKey, cand.predicateKey).map((r) => ({ id: r.id, valueHash: r.value_hash, authorityRank: r.authority_rank, validFrom: r.valid_from, validUntil: r.valid_until }));
      const { verdict, against } = reconcileFactCandidate(existing, cand, { multiValued: Boolean(args.multiValued) });
      if (verdict === 'skip') return { factId: against[0], verdict };
      const id = randomId('fact');
      const t = this.now();
      this.db.prepare(`INSERT INTO facts (id, scope_id, subject_key, predicate_key, value_hash, payload_cipher, authority_rank, valid_from, valid_until, event_date, status, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, scopeId, cand.subjectKey, cand.predicateKey, cand.valueHash,
        this.enc(scopeId, id, JSON.stringify({ subject, predicate, value })), rank, cand.validFrom, cand.validUntil, toMs(args.eventDate),
        verdict === 'dispute' ? 'disputed' : 'active', principalId, t, t);
      if (verdict !== 'dispute' && typeof this.indexIslandItem === 'function') {
        this.indexIslandItem(scopeId, 'fact', id, `${subject} ${predicate} ${value}`);
      }
      if (verdict === 'supersede') {
        for (const old of against) {
          this.db.prepare(`UPDATE facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`).run(id, t, old);
          if (typeof this.unindexIslandItem === 'function') this.unindexIslandItem(scopeId, 'fact', old);
        }
      }
      this.audit(scopeId, principalId, 'fact.record', id, { verdict, against });
      this.bumpVersion(scopeId);
      return { factId: id, verdict, against };
    });
    if (out.verdict === 'dispute') throw memoryError(10, 'lower-authority fact queued as dispute', { factId: out.factId, verdict: 'dispute', against: out.against });
    return { factId: out.factId, verdict: out.verdict };
  },

  listFacts({ scopeId, principalId, subject, predicate, status = 'active', limit } = {}) {
    this.acl(principalId, scopeId, 'r');
    const where = ['scope_id = ?', 'status = ?'];
    const params = [scopeId, status];
    if (subject) { where.push('subject_key = ?'); params.push(this.ik(`s:${fold(subject).trim()}`)); }
    if (predicate) { where.push('predicate_key = ?'); params.push(this.ik(`p:${fold(predicate).trim()}`)); }
    params.push(clampLimit(limit));
    return {
      items: this.db.prepare(`SELECT * FROM facts WHERE ${where.join(' AND ')} ORDER BY subject_key, predicate_key, authority_rank DESC, created_at DESC, id DESC LIMIT ?`)
        .all(...params).map((r) => this.factRow(scopeId, r)),
    };
  },

  listDisputes({ scopeId, principalId, limit } = {}) {
    this.acl(principalId, scopeId, 'r');
    const items = this.db.prepare(`SELECT * FROM facts WHERE scope_id = ? AND status = 'disputed' ORDER BY created_at, id LIMIT ?`).all(scopeId, clampLimit(limit)).map((r) => {
      const current = this.db.prepare(`SELECT * FROM facts WHERE scope_id = ? AND subject_key = ? AND predicate_key = ? AND status = 'active' ORDER BY authority_rank DESC, created_at`)
        .all(scopeId, r.subject_key, r.predicate_key).map((x) => this.factRow(scopeId, x));
      return { ...this.factRow(scopeId, r), current };
    });
    return { items };
  },

  /** Resolves a dispute: accept → fact becomes effective, replacing the existing one; reject → dropped. */
  resolveFact({ scopeId, factId, choice, principalId, session } = {}) {
    const mode = this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(factId, 'factId');
    if (!['accept', 'reject'].includes(choice)) throw invalid("choice must be 'accept' or 'reject'");
    return this.tx(() => {
      const f = this.db.prepare('SELECT * FROM facts WHERE scope_id = ? AND id = ?').get(scopeId, factId);
      if (!f) throw plainError('NOT_FOUND', 'fact not found', { factId });
      if (f.status !== 'disputed') throw memoryError(7, 'fact is not in the dispute queue', { factId, status: f.status });
      const t = this.now();
      const live = this.db.prepare(`SELECT * FROM facts WHERE scope_id = ? AND subject_key = ? AND predicate_key = ? AND status = 'active'`).all(scopeId, f.subject_key, f.predicate_key);
      const overlappingLive = live.filter((x) => overlaps({ validFrom: x.valid_from, validUntil: x.valid_until }, { validFrom: f.valid_from, validUntil: f.valid_until }));
      let winner;
      if (choice === 'accept') {
        if (!this.isOwner(principalId) && f.created_by === principalId) {
          throw memoryError(9, 'cannot self-approve own disputed fact', { factId });
        }
        const maxLiveRank = overlappingLive.reduce((m, x) => Math.max(m, x.authority_rank), 0);
        const reviewerRank = this.isOwner(principalId) ? 4 : (mode === 'admin' ? 3 : 2);
        if (reviewerRank < maxLiveRank) {
          throw memoryError(9, 'insufficient authority to override higher-rank active fact', { factId, maxLiveRank, reviewerRank });
        }
        this.db.prepare(`UPDATE facts SET status = 'active', updated_at = ? WHERE id = ?`).run(t, factId);
        for (const x of overlappingLive) {
          this.db.prepare(`UPDATE facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`).run(factId, t, x.id);
          if (typeof this.unindexIslandItem === 'function') this.unindexIslandItem(scopeId, 'fact', x.id);
        }
        winner = this.factRow(scopeId, { ...f, status: 'active' });
        if (typeof this.indexIslandItem === 'function') {
          this.indexIslandItem(scopeId, 'fact', factId, `${winner.subject} ${winner.predicate} ${winner.value}`);
        }
      } else {
        this.db.prepare(`UPDATE facts SET status = 'rejected', updated_at = ? WHERE id = ?`).run(t, factId);
        if (typeof this.unindexIslandItem === 'function') this.unindexIslandItem(scopeId, 'fact', factId);
        const top = live.sort((a, b) => b.authority_rank - a.authority_rank || b.created_at - a.created_at)[0];
        winner = top ? this.factRow(scopeId, top) : null;
      }
      this.db.prepare('INSERT INTO proposal_reviews (id, scope_id, fact_id, choice, reviewer, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(randomId('rev'), scopeId, factId, choice, principalId, t, t);
      this.audit(scopeId, principalId, 'fact.resolve', factId, { choice });
      this.bumpVersion(scopeId);
      return { factId: winner?.factId ?? factId, value: winner?.value ?? null, status: choice === 'accept' ? 'active' : 'rejected' };
    });
  },

  // ---- QuickNote ----
  /**
   * Step 1 (no confirmToken): issues a key + confirmToken, 4-second expiry. Step 2: matches the unexpired token, activates the key.
   * Stores only the hash + last 4 characters.
   */
  rotateQuickNote({ scopeId, target, confirmToken, principalId } = {}) {
    const mode = this.acl(principalId, scopeId, 'rw');
    const who = target ?? principalId;
    checkId(who, 'principalId');
    if (who !== principalId && mode !== 'admin') throw plainError('ADMIN_REQUIRED', 'only scope admins rotate keys for others');
    const t = this.now();
    if (confirmToken === undefined || confirmToken === null) {
      const key = randomSecret('qn', 24);
      const token = randomSecret('qc', 18);
      this.db.prepare(`INSERT INTO quicknote_confirmations (id, scope_id, principal_id, confirm_hash, key_hash, key_last4, expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomId('qnc'), scopeId, who, sha256(token), sha256(key), key.slice(-4), t + QUICKNOTE_CONFIRM_MS, t, t);
      this.audit(scopeId, principalId, 'quicknote.issue', who, { keyLast4: key.slice(-4) });
      return { key, confirmToken: token, expiresInMs: QUICKNOTE_CONFIRM_MS };
    }
    return this.tx(() => {
      const c = this.db.prepare('SELECT * FROM quicknote_confirmations WHERE confirm_hash = ? AND scope_id = ? AND principal_id = ?').get(sha256(String(confirmToken)), scopeId, who);
      if (!c || c.used_at) throw invalid('unknown or used confirmToken', { reason: 'confirm_invalid' });
      if (t > c.expires_at) throw invalid('confirmToken expired; start rotation again', { reason: 'confirm_expired' });
      this.db.prepare('UPDATE quicknote_confirmations SET used_at = ?, updated_at = ? WHERE id = ?').run(t, t, c.id);
      this.db.prepare(`INSERT INTO quicknote_keys (id, scope_id, principal_id, key_hash, key_last4, rotated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_id, principal_id) DO UPDATE SET key_hash = excluded.key_hash, key_last4 = excluded.key_last4, rotated_at = excluded.rotated_at, updated_at = excluded.updated_at`)
        .run(randomId('qnk'), scopeId, who, c.key_hash, c.key_last4, t, t, t);
      this.audit(scopeId, principalId, 'quicknote.rotate', who, { keyLast4: c.key_last4 });
      return { keyLast4: c.key_last4, rotatedAt: t };
    });
  },

  /** Matches a QuickNote key; returns principalId or null. */
  verifyQuickNoteKey({ scopeId, key }) {
    const row = this.db.prepare('SELECT principal_id FROM quicknote_keys WHERE scope_id = ? AND key_hash = ?').get(scopeId, sha256(String(key ?? '')));
    return row ? row.principal_id : null;
  },

  quickNoteStatus({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    const row = this.db.prepare('SELECT key_last4, rotated_at FROM quicknote_keys WHERE scope_id = ? AND principal_id = ?').get(scopeId, principalId);
    return row ? { keyLast4: row.key_last4, rotatedAt: row.rotated_at } : { keyLast4: null, rotatedAt: null };
  },
};
