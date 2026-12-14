// Batch conversation distillation that does not interrupt the main flow, leaf-branch live SNAP,
// 3-mode safe trash and 0-tool-call context packing straight from the encrypted DB.
import { randomId } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { assertPure } from '../purity_gate.js';
import { escapeXml, fold, splitSentences } from '../text.js';
import { MODE_RANK, checkId, checkText } from '../util.js';

export const DISTILLER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS distill_threads (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  target_branch_id TEXT,
  threshold INTEGER NOT NULL DEFAULT 20,
  trigger_mode TEXT NOT NULL DEFAULT 'remind' CHECK (trigger_mode IN ('remind','auto')),
  pending_turns INTEGER NOT NULL DEFAULT 0,
  active_run_id TEXT,
  last_distilled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, thread_id)
);
CREATE TABLE IF NOT EXISTS distill_turns (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  turn_cipher TEXT NOT NULL,
  distilled_run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS distill_turns_thread ON distill_turns (scope_id, thread_id, distilled_run_id, seq);
CREATE TABLE IF NOT EXISTS distill_runs (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  target_branch_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','done','cancelled','failed')),
  turn_ids_json TEXT NOT NULL,
  mode TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  summary_cipher TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS distill_runs_thread ON distill_runs (scope_id, thread_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS vault_branch_policies (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  snap_enabled INTEGER NOT NULL DEFAULT 1,
  snap_max_chars INTEGER NOT NULL DEFAULT 2400,
  record_conflict_mode TEXT NOT NULL DEFAULT 'append' CHECK (record_conflict_mode IN ('append','ask')),
  snap_conflict_mode TEXT NOT NULL DEFAULT 'merge' CHECK (snap_conflict_mode IN ('keep_latest','merge','ask_user')),
  snap_cipher TEXT,
  snap_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, branch_id)
);
CREATE TABLE IF NOT EXISTS vault_conflict_queue (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('record','snap')),
  existing_cipher TEXT NOT NULL,
  incoming_cipher TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected')),
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vault_conflict_queue_scope ON vault_conflict_queue (scope_id, branch_id, status, created_at);
`;

const ensuredDbs = new WeakSet();
const BRANCH_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._:@/-]{0,255}$/;
const RECORD_CONFLICT_MODES = Object.freeze(['append', 'ask']);
const SNAP_CONFLICT_MODES = Object.freeze(['keep_latest', 'merge', 'ask_user']);
const TRIGGER_MODES = Object.freeze(['remind', 'auto']);
const TRASH_MODES = Object.freeze(['to_trash', 'move_subtree', 'merge_into']);
const SNAP_PACK_MODES = Object.freeze(['none', 'summary', 'full']);
const RECORD_WINDOWS = Object.freeze({ none: null, '1d': 1, '3d': 3, '7d': 7, all: Infinity });
const DAY_MS = 24 * 60 * 60 * 1000;
const TRASH_BRANCH_ID = '_trash';

function checkBranchId(value, field = 'branchId') {
  if (typeof value !== 'string' || !BRANCH_ID_RE.test(value)) {
    throw invalid(`${field} is required and must be a safe branch identifier`, { field });
  }
  return value;
}

function normalizeKey(text) {
  return fold(String(text ?? '')).replace(/\s+/g, ' ').trim();
}

function normalizeValue(text) {
  return fold(String(text ?? '')).replace(/[.!?;,\s]+$/g, '').replace(/\s+/g, ' ').trim();
}

function stripBullet(line) {
  return String(line ?? '').trim().replace(/^[-•*]\s+/, '').trim();
}

function extractSubjectValue(input) {
  let rawText = '';
  let explicitSubject = null;
  let explicitValue = null;

  if (typeof input === 'string') {
    rawText = input.trim();
  } else if (input && typeof input === 'object') {
    if (typeof input.subject === 'string' && input.subject.trim()) explicitSubject = input.subject.trim();
    if (input.value !== undefined && input.value !== null && String(input.value).trim()) explicitValue = String(input.value).trim();
    if (typeof input.text === 'string' && input.text.trim()) {
      rawText = input.text.trim();
    } else if (explicitSubject && explicitValue) {
      rawText = `${explicitSubject}: ${explicitValue}`;
    }
  }

  const text = rawText.trim();
  const core = stripBullet(text);
  let subject = explicitSubject;
  let value = explicitValue;

  if (!subject || !value) {
    const delim = core.match(/^([^:=\n→–—-]{2,120}?)\s*(?::|=|→|->|\s+[-–—]\s+)\s*(.+)$/);
    if (delim) {
      subject = subject || delim[1].trim();
      value = value || delim[2].trim();
    } else {
      const copula = core.match(/^(.{2,100}?)\s+(?:là|la|is|are|bằng|bang)\s+(.+)$/i);
      if (copula) {
        subject = subject || copula[1].trim();
        value = value || copula[2].trim();
      }
    }
  }

  return {
    text,
    subject: subject || null,
    value: value || null,
    subjectKey: subject ? normalizeKey(subject) : null,
    valueNorm: value ? normalizeValue(value) : null,
    normText: normalizeKey(core),
  };
}

function truncateText(text, maxChars) {
  const s = String(text ?? '').trim();
  if (s.length <= maxChars) return s;
  if (maxChars <= 1) return s.slice(0, Math.max(0, maxChars));
  const slice = s.slice(0, maxChars - 1);
  const floor = Math.floor(maxChars * 0.65);
  const nl = slice.lastIndexOf('\n');
  if (nl >= floor) return `${slice.slice(0, nl).trimEnd()}…`;
  const sp = slice.lastIndexOf(' ');
  if (sp >= floor) return `${slice.slice(0, sp).trimEnd()}…`;
  return `${slice.trimEnd()}…`;
}

function truncateEscapedToFit(raw, maxEscapedLen) {
  const s = String(raw ?? '').trim();
  if (maxEscapedLen <= 0) return { text: '', truncated: s.length > 0 };
  const fullEsc = escapeXml(s);
  if (fullEsc.length <= maxEscapedLen) return { text: fullEsc, truncated: false };
  if (maxEscapedLen === 1) return { text: '…', truncated: true };

  let lo = 0;
  let hi = s.length;
  let best = '…';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = `${s.slice(0, mid).trimEnd()}…`;
    const esc = escapeXml(cand);
    if (esc.length <= maxEscapedLen) {
      best = esc;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { text: best, truncated: true };
}

function mergeSnapText(existingSnap, incomingSnap, maxChars) {
  const entries = [];
  const seenNorm = new Set();
  const bySubject = new Map();

  const pushLines = (block, replaceSubject) => {
    for (const rawLine of String(block ?? '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const normCore = normalizeKey(stripBullet(line));
      if (!normCore) continue;
      if (seenNorm.has(normCore)) continue;
      const parsed = extractSubjectValue(line);
      if (replaceSubject && parsed.subjectKey && bySubject.has(parsed.subjectKey)) {
        const idx = bySubject.get(parsed.subjectKey);
        seenNorm.delete(entries[idx].normCore);
        entries[idx] = { line, normCore, subjectKey: parsed.subjectKey };
        seenNorm.add(normCore);
        continue;
      }
      const idx = entries.length;
      entries.push({ line, normCore, subjectKey: parsed.subjectKey });
      seenNorm.add(normCore);
      if (parsed.subjectKey && !bySubject.has(parsed.subjectKey)) bySubject.set(parsed.subjectKey, idx);
    }
  };

  pushLines(existingSnap, false);
  pushLines(incomingSnap, true);

  const lines = entries.map((e) => e.line);
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  const kept = [];
  let len = 0;
  for (const line of lines) {
    const addLen = kept.length ? line.length + 1 : line.length;
    if (len + addLen <= maxChars) {
      kept.push(line);
      len += addLen;
    } else {
      const rem = maxChars - len - (kept.length ? 1 : 0);
      if (rem >= 16) kept.push(truncateText(line, rem));
      break;
    }
  }
  if (!kept.length && lines.length) return truncateText(lines[0], maxChars);
  return kept.join('\n');
}

function deterministicDistill({ turns, policy }) {
  const seen = new Set();
  const records = [];

  const addPoint = (sentence) => {
    const trimmed = String(sentence ?? '').trim();
    if (trimmed.length < 4) return;
    const norm = normalizeKey(stripBullet(trimmed));
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    records.push(extractSubjectValue(trimmed));
  };

  for (const turn of turns) {
    const before = records.length;
    for (const s of splitSentences(turn.assistantText)) {
      if (!s.text.endsWith('?')) addPoint(s.text);
    }
    for (const s of splitSentences(turn.userText)) {
      if (!s.text.endsWith('?') && (s.text.includes(':') || s.text.includes('=') || s.text.length >= 16)) {
        addPoint(s.text);
      }
    }
    if (records.length === before) {
      addPoint(`Q: ${turn.userText.trim()} | A: ${turn.assistantText.trim()}`);
    }
  }

  const snapLines = records.map((r) => (r.text.startsWith('- ') ? r.text : `- ${r.text}`));
  const snap = snapLines.length ? truncateText(snapLines.join('\n'), policy.snapMaxChars) : null;
  return { records, snap };
}

function policyRowToPublic(engine, scopeId, branchId, row) {
  if (!row) {
    return {
      scopeId,
      branchId,
      snapEnabled: true,
      snapMaxChars: 2400,
      recordConflictMode: 'append',
      snapConflictMode: 'merge',
      snap: null,
      snapRevision: 0,
      updatedAt: null,
    };
  }
  return {
    scopeId,
    branchId,
    snapEnabled: Boolean(row.snap_enabled),
    snapMaxChars: row.snap_max_chars,
    recordConflictMode: row.record_conflict_mode,
    snapConflictMode: row.snap_conflict_mode,
    snap: row.snap_cipher ? engine.dec(scopeId, row.id, row.snap_cipher) : null,
    snapRevision: row.snap_revision,
    updatedAt: row.updated_at,
  };
}

export const distillerMethods = {
  ensureDistillerSchema() {
    if (ensuredDbs.has(this.db)) return;
    this.db.exec(DISTILLER_SCHEMA_SQL);
    ensuredDbs.add(this.db);
  },

  configureBranchPolicy({
    scopeId,
    branchId,
    snapEnabled,
    snapMaxChars,
    recordConflictMode,
    snapConflictMode,
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.assertSharedWrite(principalId, session);
    checkBranchId(branchId, 'branchId');
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'rw');
    this.ensureDistillerSchema();

    const existing = this.db
      .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
      .get(scopeId, branchId);

    const nextEnabled = snapEnabled === undefined ? (existing ? Boolean(existing.snap_enabled) : true) : snapEnabled;
    if (typeof nextEnabled !== 'boolean') throw invalid('snapEnabled must be a boolean', { field: 'snapEnabled' });

    const nextMaxChars = snapMaxChars === undefined ? (existing ? existing.snap_max_chars : 2400) : Number(snapMaxChars);
    if (!Number.isInteger(nextMaxChars) || nextMaxChars < 200 || nextMaxChars > 16000) {
      throw invalid('snapMaxChars must be an integer between 200 and 16000', { field: 'snapMaxChars' });
    }

    const nextRecordMode = recordConflictMode === undefined ? (existing ? existing.record_conflict_mode : 'append') : recordConflictMode;
    if (!RECORD_CONFLICT_MODES.includes(nextRecordMode)) {
      throw invalid("recordConflictMode must be 'append' or 'ask'", { field: 'recordConflictMode' });
    }

    const nextSnapMode = snapConflictMode === undefined ? (existing ? existing.snap_conflict_mode : 'merge') : snapConflictMode;
    if (!SNAP_CONFLICT_MODES.includes(nextSnapMode)) {
      throw invalid("snapConflictMode must be 'keep_latest' | 'merge' | 'ask_user'", { field: 'snapConflictMode' });
    }

    const t = this.now();
    if (existing) {
      this.db
        .prepare(`UPDATE vault_branch_policies
          SET snap_enabled = ?, snap_max_chars = ?, record_conflict_mode = ?, snap_conflict_mode = ?, updated_at = ?
          WHERE id = ?`)
        .run(nextEnabled ? 1 : 0, nextMaxChars, nextRecordMode, nextSnapMode, t, existing.id);
    } else {
      this.db
        .prepare(`INSERT INTO vault_branch_policies
          (id, scope_id, branch_id, snap_enabled, snap_max_chars, record_conflict_mode, snap_conflict_mode, snap_cipher, snap_revision, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`)
        .run(randomId('vbp'), scopeId, branchId, nextEnabled ? 1 : 0, nextMaxChars, nextRecordMode, nextSnapMode, t);
    }

    this.audit(scopeId, principalId, 'vault.branch_policy', branchId, {
      snapEnabled: nextEnabled,
      snapMaxChars: nextMaxChars,
      recordConflictMode: nextRecordMode,
      snapConflictMode: nextSnapMode,
    });

    const saved = this.db
      .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
      .get(scopeId, branchId);
    return policyRowToPublic(this, scopeId, branchId, saved);
  },

  getBranchPolicy({ scopeId, branchId, principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkBranchId(branchId, 'branchId');
    this.node(scopeId, branchId);
    this.assertBranch(principalId, scopeId, branchId, 'r');
    this.ensureDistillerSchema();

    const row = this.db
      .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
      .get(scopeId, branchId);
    return policyRowToPublic(this, scopeId, branchId, row);
  },

  recordChatTurn({
    scopeId,
    threadId,
    userText,
    assistantText,
    targetBranchId,
    threshold,
    triggerMode,
    personKey,
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this.ensureDistillerSchema();
    const personKeys = personKey === undefined || personKey === null ? [] : this.checkPersonKeys([personKey]);
    if (personKeys.length) this.ensurePersonSchema();
    checkId(threadId, 'threadId');
    const cleanUser = checkText(userText, 'userText', 32_768);
    const cleanAssistant = checkText(assistantText, 'assistantText', 65_536);

    assertPure(cleanUser, { field: 'userText' });
    assertPure(cleanAssistant, { field: 'assistantText' });

    if (targetBranchId !== undefined && targetBranchId !== null) {
      checkBranchId(targetBranchId, 'targetBranchId');
      this.node(scopeId, targetBranchId);
      this.assertBranch(principalId, scopeId, targetBranchId, 'rw');
    }

    return this.tx(() => {
      const existing = this.db
        .prepare('SELECT * FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
        .get(scopeId, threadId);

      const effThreshold = threshold === undefined ? (existing ? existing.threshold : 20) : Number(threshold);
      if (!Number.isInteger(effThreshold) || effThreshold < 1 || effThreshold > 500) {
        throw invalid('threshold must be an integer between 1 and 500', { field: 'threshold' });
      }

      const effTriggerMode = triggerMode === undefined ? (existing ? existing.trigger_mode : 'remind') : triggerMode;
      if (!TRIGGER_MODES.includes(effTriggerMode)) {
        throw invalid("triggerMode must be 'remind' or 'auto'", { field: 'triggerMode' });
      }

      const effBranchId = targetBranchId === undefined ? (existing ? existing.target_branch_id : null) : targetBranchId;
      const t = this.now();

      if (!existing) {
        this.db
          .prepare(`INSERT INTO distill_threads
            (id, scope_id, thread_id, target_branch_id, threshold, trigger_mode, pending_turns, active_run_id, last_distilled_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?)`)
          .run(randomId('dth'), scopeId, threadId, effBranchId, effThreshold, effTriggerMode, t, t);
      } else {
        this.db
          .prepare(`UPDATE distill_threads
            SET target_branch_id = ?, threshold = ?, trigger_mode = ?, pending_turns = pending_turns + 1, updated_at = ?
            WHERE id = ?`)
          .run(effBranchId, effThreshold, effTriggerMode, t, existing.id);
      }

      const seq = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM distill_turns WHERE scope_id = ? AND thread_id = ?')
        .get(scopeId, threadId).s + 1;
      const turnId = randomId('dtn');
      const cipher = this.enc(scopeId, turnId, JSON.stringify({
        userText: cleanUser,
        assistantText: cleanAssistant,
        recordedBy: principalId,
        recordedAt: t,
      }));
      this.db
        .prepare(`INSERT INTO distill_turns (id, scope_id, thread_id, seq, turn_cipher, distilled_run_id, created_at)
          VALUES (?, ?, ?, ?, ?, NULL, ?)`)
        .run(turnId, scopeId, threadId, seq, cipher, t);
      if (personKeys.length) this.linkPersonEvidence(scopeId, personKeys, 'turn', turnId);

      const pendingTurns = this.db
        .prepare('SELECT pending_turns FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
        .get(scopeId, threadId).pending_turns;

      return {
        turnId,
        threadId,
        seq,
        pendingTurns,
        threshold: effThreshold,
        due: pendingTurns >= effThreshold,
        triggerMode: effTriggerMode,
        targetBranchId: effBranchId,
      };
    });
  },

  listDistillStatus({ scopeId, principalId, threadId = null } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.ensureDistillerSchema();
    let rows;
    if (threadId !== null && threadId !== undefined) {
      checkId(threadId, 'threadId');
      rows = this.db
        .prepare('SELECT * FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
        .all(scopeId, threadId);
    } else {
      rows = this.db
        .prepare('SELECT * FROM distill_threads WHERE scope_id = ? ORDER BY updated_at DESC, thread_id ASC')
        .all(scopeId);
    }
    return {
      items: rows.map((r) => ({
        threadId: r.thread_id,
        targetBranchId: r.target_branch_id,
        pendingTurns: r.pending_turns,
        threshold: r.threshold,
        due: r.pending_turns >= r.threshold,
        activeRunId: r.active_run_id,
        triggerMode: r.trigger_mode,
        lastDistilledAt: r.last_distilled_at,
        updatedAt: r.updated_at,
      })),
    };
  },

  async runChatBatchDistill({
    scopeId,
    threadId,
    targetBranchId = null,
    maxTurns = 20,
    workerId = this.workerId,
    distillerFn = null,
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this.ensureDistillerSchema();
    checkId(threadId, 'threadId');

    const reqTurns = Number(maxTurns);
    if (!Number.isInteger(reqTurns) || reqTurns < 1) {
      throw invalid('maxTurns must be a positive integer', { field: 'maxTurns' });
    }
    const batchCap = Math.min(20, reqTurns);

    if (distillerFn !== null && distillerFn !== undefined && typeof distillerFn !== 'function') {
      throw invalid('distillerFn must be a function', { field: 'distillerFn' });
    }

    const threadMeta = this.db
      .prepare('SELECT * FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
      .get(scopeId, threadId);
    if (!threadMeta) throw plainError('NOT_FOUND', 'distill thread not found', { threadId });

    const effBranchId = targetBranchId ?? threadMeta.target_branch_id;
    if (!effBranchId) throw invalid('targetBranchId is required', { field: 'targetBranchId' });
    checkBranchId(effBranchId, 'targetBranchId');
    this.node(scopeId, effBranchId);
    this.assertBranch(principalId, scopeId, effBranchId, 'rw');
    if (this.hasChildren(scopeId, effBranchId)) {
      throw memoryError(12, 'distillation target must be a leaf branch', { branchId: effBranchId });
    }

    const ownerWorker = String(workerId || this.workerId || 'worker');
    const mode = distillerFn ? 'custom' : 'deterministic';

    // Phase 1: Atomically acquire non-overlapping lease and snapshot the undistilled turn batch.
    const leased = this.tx(() => {
      const t = this.now();
      const thread = this.db
        .prepare('SELECT * FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
        .get(scopeId, threadId);
      if (!thread) throw plainError('NOT_FOUND', 'distill thread not found', { threadId });

      if (thread.active_run_id) {
        const activeRun = this.db
          .prepare('SELECT * FROM distill_runs WHERE scope_id = ? AND id = ?')
          .get(scopeId, thread.active_run_id);
        if (activeRun && activeRun.status === 'running') {
          if (activeRun.lease_expires_at === null || activeRun.lease_expires_at > t) {
            throw memoryError(7, 'distill run already active', {
              threadId,
              activeRunId: activeRun.id,
              leaseOwner: activeRun.lease_owner,
              leaseExpiresAt: activeRun.lease_expires_at,
            });
          }
          // Expired lease: mark old run failed while preserving all undistilled turns intact.
          this.db
            .prepare("UPDATE distill_runs SET status = 'failed', updated_at = ? WHERE id = ? AND scope_id = ?")
            .run(t, activeRun.id, scopeId);
        }
        this.db
          .prepare('UPDATE distill_threads SET active_run_id = NULL, updated_at = ? WHERE id = ?')
          .run(t, thread.id);
      }

      const turnRows = this.db
        .prepare(`SELECT * FROM distill_turns
          WHERE scope_id = ? AND thread_id = ? AND distilled_run_id IS NULL
          ORDER BY seq ASC, id ASC LIMIT ?`)
        .all(scopeId, threadId, batchCap);

      if (!turnRows.length) {
        return { skipped: true, pendingTurns: 0 };
      }

      const runId = randomId('drun');
      const turnIds = turnRows.map((r) => r.id);
      const leaseMs = Number(this.cfg?.leaseMs) > 0 ? Number(this.cfg.leaseMs) : 30_000;
      const leaseExpiresAt = t + leaseMs;

      this.db
        .prepare(`INSERT INTO distill_runs
          (id, scope_id, thread_id, target_branch_id, status, turn_ids_json, mode, lease_owner, lease_expires_at, summary_cipher, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, NULL, ?, ?, ?)`)
        .run(runId, scopeId, threadId, effBranchId, JSON.stringify(turnIds), mode, ownerWorker, leaseExpiresAt, principalId, t, t);

      this.db
        .prepare(`UPDATE distill_threads
          SET active_run_id = ?, target_branch_id = COALESCE(target_branch_id, ?), updated_at = ?
          WHERE id = ?`)
        .run(runId, effBranchId, t, thread.id);

      return { skipped: false, runId, turnRows, turnIds };
    });

    if (leased.skipped) {
      return {
        runId: null,
        threadId,
        branchId: effBranchId,
        mode,
        status: 'skipped',
        reason: 'no_pending_turns',
        processedTurns: 0,
        pendingTurns: 0,
        recordsWritten: 0,
        conflictsQueued: 0,
        snapUpdated: false,
      };
    }

    const { runId, turnRows, turnIds } = leased;

    // Phase 2: Decrypt turns & run custom distillerFn or 0-LLM deterministic distiller outside DB tx.
    let extractedRecords = [];
    let incomingSnap = null;
    try {
      const policyRow = this.db
        .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
        .get(scopeId, effBranchId);
      const policy = policyRowToPublic(this, scopeId, effBranchId, policyRow);
      const existingSnap = policy.snap;

      const turns = turnRows.map((r) => {
        const payload = JSON.parse(this.dec(scopeId, r.id, r.turn_cipher));
        return {
          turnId: r.id,
          seq: r.seq,
          userText: payload.userText,
          assistantText: payload.assistantText,
          createdAt: r.created_at,
        };
      });

      const rawOutput = distillerFn
        ? await distillerFn({ turns, existingSnap, policy, scopeId, threadId, branchId: effBranchId })
        : deterministicDistill({ turns, policy });

      const rawList = Array.isArray(rawOutput?.records) ? rawOutput.records : [];
      for (const item of rawList) {
        const parsed = extractSubjectValue(item);
        if (!parsed.text) continue;
        assertPure(parsed.text, { field: 'distilledRecord' });
        extractedRecords.push(parsed);
      }

      const rawSnap = rawOutput?.snap ?? rawOutput?.summary ?? null;
      if (typeof rawSnap === 'string' && rawSnap.trim()) {
        assertPure(rawSnap.trim(), { field: 'snap' });
        incomingSnap = rawSnap.trim();
      }
    } catch (err) {
      this.tx(() => {
        const current = this.db
          .prepare('SELECT status FROM distill_runs WHERE scope_id = ? AND id = ?')
          .get(scopeId, runId);
        if (current && current.status === 'running') {
          const tErr = this.now();
          this.db
            .prepare("UPDATE distill_runs SET status = 'failed', updated_at = ? WHERE scope_id = ? AND id = ?")
            .run(tErr, scopeId, runId);
          this.db
            .prepare('UPDATE distill_threads SET active_run_id = CASE WHEN active_run_id = ? THEN NULL ELSE active_run_id END, updated_at = ? WHERE scope_id = ? AND thread_id = ?')
            .run(runId, tErr, scopeId, threadId);
          this.audit(scopeId, principalId, 'distill.failed', effBranchId, { runId, threadId, mode });
        }
      });
      throw err;
    }

    // Phase 3: Atomically verify run is still 'running', apply conflict rules, snapshots, SNAP, and mark turns.
    return this.tx(() => {
      const runRow = this.db
        .prepare('SELECT * FROM distill_runs WHERE scope_id = ? AND id = ?')
        .get(scopeId, runId);
      if (!runRow || runRow.status !== 'running') {
        const remaining = this.db
          .prepare('SELECT COUNT(*) AS n FROM distill_turns WHERE scope_id = ? AND thread_id = ? AND distilled_run_id IS NULL')
          .get(scopeId, threadId).n;
        return {
          runId,
          threadId,
          branchId: effBranchId,
          mode,
          status: runRow ? runRow.status : 'cancelled',
          cancelled: runRow?.status === 'cancelled',
          processedTurns: 0,
          pendingTurns: remaining,
          recordsWritten: 0,
          conflictsQueued: 0,
          snapUpdated: false,
        };
      }

      if (this.hasChildren(scopeId, effBranchId)) {
        throw memoryError(12, 'distillation target must be a leaf branch', { branchId: effBranchId });
      }

      const t = this.now();
      let policyRow = this.db
        .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
        .get(scopeId, effBranchId);
      if (!policyRow) {
        const policyId = randomId('vbp');
        this.db
          .prepare(`INSERT INTO vault_branch_policies
            (id, scope_id, branch_id, snap_enabled, snap_max_chars, record_conflict_mode, snap_conflict_mode, snap_cipher, snap_revision, updated_at)
            VALUES (?, ?, ?, 1, 2400, 'append', 'merge', NULL, 0, ?)`)
          .run(policyId, scopeId, effBranchId, t);
        policyRow = this.db
          .prepare('SELECT * FROM vault_branch_policies WHERE id = ?')
          .get(policyId);
      }
      const policy = policyRowToPublic(this, scopeId, effBranchId, policyRow);

      // Load active existing vault records for deduplication and subject-conflict checks
      const existingActive = this.db
        .prepare('SELECT id, text_cipher, text_hash FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at ASC, id ASC')
        .all(scopeId, effBranchId)
        .map((r) => {
          const text = this.dec(scopeId, r.id, r.text_cipher);
          return { id: r.id, ...extractSubjectValue(text) };
        });

      const recordsToWrite = [];
      const recordConflicts = [];
      const seenBatchNorm = new Set(existingActive.map((r) => r.normText));
      const subjectIndex = new Map();
      for (const rec of existingActive) {
        if (rec.subjectKey) subjectIndex.set(rec.subjectKey, rec);
      }

      for (const cand of extractedRecords) {
        if (seenBatchNorm.has(cand.normText)) continue;
        if (policy.recordConflictMode === 'ask' && cand.subjectKey && subjectIndex.has(cand.subjectKey)) {
          const existing = subjectIndex.get(cand.subjectKey);
          if (existing.valueNorm !== cand.valueNorm) {
            recordConflicts.push({ existing, incoming: cand });
            continue;
          }
          continue;
        }
        seenBatchNorm.add(cand.normText);
        const plannedId = randomId('vr');
        recordsToWrite.push({ ...cand, plannedId });
        if (cand.subjectKey) subjectIndex.set(cand.subjectKey, { id: plannedId, ...cand });
      }

      let preSnapshotId = null;
      let postSnapshotId = null;
      const writtenRecordIds = [];
      const vaultConflictTag = policy.snapConflictMode;

      if (recordsToWrite.length > 0) {
        preSnapshotId = this.writeSnapshot(scopeId, effBranchId, 'pre-distill', principalId, vaultConflictTag).snapshotId;
        for (const rec of recordsToWrite) {
          const recId = rec.plannedId;
          this.db
            .prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(recId, scopeId, effBranchId, this.enc(scopeId, recId, rec.text), this.hash(rec.text), principalId, t, t);
          if (effBranchId !== TRASH_BRANCH_ID && typeof this.indexIslandItem === 'function') {
            this.indexIslandItem(scopeId, 'vault', recId, rec.text, { branchId: effBranchId });
          }
          writtenRecordIds.push(recId);
        }
        postSnapshotId = this.writeSnapshot(scopeId, effBranchId, 'post-distill', principalId, vaultConflictTag).snapshotId;
        this.bumpVersion(scopeId);
      }

      let conflictsQueued = 0;
      for (const pair of recordConflicts) {
        const conflictId = randomId('vcq');
        const existingCipher = this.enc(scopeId, conflictId, JSON.stringify({
          recordId: pair.existing.id,
          text: pair.existing.text,
          subject: pair.existing.subject,
          value: pair.existing.value,
        }));
        const incomingCipher = this.enc(scopeId, conflictId, JSON.stringify({
          text: pair.incoming.text,
          subject: pair.incoming.subject,
          value: pair.incoming.value,
          runId,
          threadId,
        }));
        this.db
          .prepare(`INSERT INTO vault_conflict_queue
            (id, scope_id, branch_id, kind, existing_cipher, incoming_cipher, status, resolved_by, created_at, updated_at)
            VALUES (?, ?, ?, 'record', ?, ?, 'pending', NULL, ?, ?)`)
          .run(conflictId, scopeId, effBranchId, existingCipher, incomingCipher, t, t);
        conflictsQueued += 1;
      }

      // Apply living SNAP policy
      let snapUpdated = false;
      let nextSnapRevision = policy.snapRevision;
      let nextSnapText = policy.snap;

      if (policy.snapEnabled && incomingSnap) {
        const trimmedIncoming = truncateText(incomingSnap, policy.snapMaxChars);
        if (policy.snapConflictMode === 'keep_latest') {
          nextSnapText = trimmedIncoming;
          nextSnapRevision = policy.snapRevision + 1;
          this.db
            .prepare('UPDATE vault_branch_policies SET snap_cipher = ?, snap_revision = ?, updated_at = ? WHERE id = ?')
            .run(this.enc(scopeId, policyRow.id, nextSnapText), nextSnapRevision, t, policyRow.id);
          snapUpdated = true;
        } else if (policy.snapConflictMode === 'merge') {
          const merged = policy.snap
            ? mergeSnapText(policy.snap, trimmedIncoming, policy.snapMaxChars)
            : trimmedIncoming;
          if (!policy.snap || normalizeKey(merged) !== normalizeKey(policy.snap)) {
            nextSnapText = merged;
            nextSnapRevision = policy.snapRevision + 1;
            this.db
              .prepare('UPDATE vault_branch_policies SET snap_cipher = ?, snap_revision = ?, updated_at = ? WHERE id = ?')
              .run(this.enc(scopeId, policyRow.id, nextSnapText), nextSnapRevision, t, policyRow.id);
            snapUpdated = true;
          }
        } else if (policy.snapConflictMode === 'ask_user') {
          if (!policy.snap) {
            nextSnapText = trimmedIncoming;
            nextSnapRevision = policy.snapRevision + 1;
            this.db
              .prepare('UPDATE vault_branch_policies SET snap_cipher = ?, snap_revision = ?, updated_at = ? WHERE id = ?')
              .run(this.enc(scopeId, policyRow.id, nextSnapText), nextSnapRevision, t, policyRow.id);
            snapUpdated = true;
          } else if (normalizeKey(policy.snap) !== normalizeKey(trimmedIncoming)) {
            const conflictId = randomId('vcq');
            const existingCipher = this.enc(scopeId, conflictId, JSON.stringify({
              snap: policy.snap,
              snapRevision: policy.snapRevision,
            }));
            const incomingCipher = this.enc(scopeId, conflictId, JSON.stringify({
              snap: trimmedIncoming,
              mergedPreview: mergeSnapText(policy.snap, trimmedIncoming, policy.snapMaxChars),
              runId,
              threadId,
            }));
            this.db
              .prepare(`INSERT INTO vault_conflict_queue
                (id, scope_id, branch_id, kind, existing_cipher, incoming_cipher, status, resolved_by, created_at, updated_at)
                VALUES (?, ?, ?, 'snap', ?, ?, 'pending', NULL, ?, ?)`)
              .run(conflictId, scopeId, effBranchId, existingCipher, incomingCipher, t, t);
            conflictsQueued += 1;
          }
        }
      }

      // Mark ONLY the processed turn_ids with distilled_run_id and refresh pending_turns accurately
      const markStmt = this.db.prepare(
        'UPDATE distill_turns SET distilled_run_id = ? WHERE id = ? AND scope_id = ? AND distilled_run_id IS NULL',
      );
      for (const tid of turnIds) markStmt.run(runId, tid, scopeId);

      const remainingPending = this.db
        .prepare('SELECT COUNT(*) AS n FROM distill_turns WHERE scope_id = ? AND thread_id = ? AND distilled_run_id IS NULL')
        .get(scopeId, threadId).n;

      this.db
        .prepare(`UPDATE distill_threads
          SET pending_turns = ?, active_run_id = CASE WHEN active_run_id = ? THEN NULL ELSE active_run_id END,
              last_distilled_at = ?, updated_at = ?
          WHERE scope_id = ? AND thread_id = ?`)
        .run(remainingPending, runId, t, t, scopeId, threadId);

      const summaryCipher = this.enc(scopeId, runId, JSON.stringify({
        branchId: effBranchId,
        processedTurns: turnIds.length,
        recordsWritten: writtenRecordIds.length,
        conflictsQueued,
        snapUpdated,
        snapRevision: nextSnapRevision,
        preSnapshotId,
        postSnapshotId,
      }));
      this.db
        .prepare("UPDATE distill_runs SET status = 'done', summary_cipher = ?, updated_at = ? WHERE scope_id = ? AND id = ?")
        .run(summaryCipher, t, scopeId, runId);

      this.audit(scopeId, principalId, 'distill.batch', effBranchId, {
        runId,
        threadId,
        mode,
        processedTurns: turnIds.length,
        recordsWritten: writtenRecordIds.length,
        conflictsQueued,
        snapUpdated,
      });

      return {
        runId,
        threadId,
        branchId: effBranchId,
        mode,
        status: 'done',
        processedTurns: turnIds.length,
        pendingTurns: remainingPending,
        recordsWritten: writtenRecordIds.length,
        recordIds: writtenRecordIds,
        conflictsQueued,
        snapUpdated,
        snapRevision: nextSnapRevision,
        preSnapshotId,
        postSnapshotId,
      };
    });
  },

  cancelDistillRun({ scopeId, threadId, runId = null, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this.ensureDistillerSchema();
    checkId(threadId, 'threadId');
    if (runId !== null && runId !== undefined) checkId(runId, 'runId');

    return this.tx(() => {
      const thread = this.db
        .prepare('SELECT * FROM distill_threads WHERE scope_id = ? AND thread_id = ?')
        .get(scopeId, threadId);
      if (!thread) throw plainError('NOT_FOUND', 'distill thread not found', { threadId });

      const targetRunId = runId ?? thread.active_run_id;
      if (!targetRunId) {
        const pendingCount = this.db
          .prepare('SELECT COUNT(*) AS n FROM distill_turns WHERE scope_id = ? AND thread_id = ? AND distilled_run_id IS NULL')
          .get(scopeId, threadId).n;
        return { cancelled: false, threadId, runId: null, status: 'idle', pendingTurns: pendingCount };
      }

      const run = this.db
        .prepare('SELECT * FROM distill_runs WHERE scope_id = ? AND thread_id = ? AND id = ?')
        .get(scopeId, threadId, targetRunId);
      if (!run) throw plainError('NOT_FOUND', 'distill run not found', { runId: targetRunId, threadId });

      const branchToCheck = run.target_branch_id || thread.target_branch_id;
      if (branchToCheck && this.db.prepare('SELECT 1 FROM vault_nodes WHERE scope_id = ? AND branch_id = ?').get(scopeId, branchToCheck)) {
        this.assertBranch(principalId, scopeId, branchToCheck, 'rw');
      }

      const t = this.now();
      const pendingCount = this.db
        .prepare('SELECT COUNT(*) AS n FROM distill_turns WHERE scope_id = ? AND thread_id = ? AND distilled_run_id IS NULL')
        .get(scopeId, threadId).n;

      if (run.status !== 'running') {
        if (thread.active_run_id === run.id) {
          this.db
            .prepare('UPDATE distill_threads SET active_run_id = NULL, updated_at = ? WHERE id = ?')
            .run(t, thread.id);
        }
        return { cancelled: false, threadId, runId: run.id, status: run.status, pendingTurns: pendingCount };
      }

      this.db
        .prepare("UPDATE distill_runs SET status = 'cancelled', lease_expires_at = ?, updated_at = ? WHERE scope_id = ? AND id = ?")
        .run(t, t, scopeId, run.id);
      this.db
        .prepare('UPDATE distill_threads SET active_run_id = CASE WHEN active_run_id = ? THEN NULL ELSE active_run_id END, updated_at = ? WHERE id = ?')
        .run(run.id, t, thread.id);

      this.audit(scopeId, principalId, 'distill.cancel', threadId, { runId: run.id, pendingTurns: pendingCount });
      return {
        cancelled: true,
        threadId,
        runId: run.id,
        status: 'cancelled',
        pendingTurns: pendingCount,
      };
    });
  },

  listVaultConflicts({ scopeId, branchId = null, status = 'pending', principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.ensureDistillerSchema();

    const where = ['scope_id = ?'];
    const params = [scopeId];

    if (branchId !== null && branchId !== undefined) {
      checkBranchId(branchId, 'branchId');
      this.node(scopeId, branchId);
      this.assertBranch(principalId, scopeId, branchId, 'r');
      where.push('branch_id = ?');
      params.push(branchId);
    }

    if (status !== null && status !== undefined && status !== 'all') {
      if (!['pending', 'accepted', 'rejected'].includes(status)) {
        throw invalid("status must be 'pending' | 'accepted' | 'rejected' | 'all'", { field: 'status' });
      }
      where.push('status = ?');
      params.push(status);
    }

    const rows = this.db
      .prepare(`SELECT * FROM vault_conflict_queue WHERE ${where.join(' AND ')} ORDER BY created_at ASC, id ASC`)
      .all(...params);

    const items = [];
    for (const r of rows) {
      const mode = this.branchMode(principalId, scopeId, r.branch_id);
      if (!mode || !(MODE_RANK[mode] >= MODE_RANK.r)) continue;
      items.push({
        conflictId: r.id,
        scopeId: r.scope_id,
        branchId: r.branch_id,
        kind: r.kind,
        status: r.status,
        existing: JSON.parse(this.dec(scopeId, r.id, r.existing_cipher)),
        incoming: JSON.parse(this.dec(scopeId, r.id, r.incoming_cipher)),
        resolvedBy: r.resolved_by,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      });
    }
    return { items };
  },

  resolveVaultConflict({ scopeId, conflictId, choice, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.assertSharedWrite(principalId, session);
    this.ensureDistillerSchema();
    checkId(conflictId, 'conflictId');
    if (!['accept', 'reject'].includes(choice)) {
      throw invalid("choice must be 'accept' or 'reject'", { field: 'choice' });
    }

    return this.tx(() => {
      const row = this.db
        .prepare('SELECT * FROM vault_conflict_queue WHERE scope_id = ? AND id = ?')
        .get(scopeId, conflictId);
      if (!row) throw plainError('NOT_FOUND', 'vault conflict not found', { conflictId });

      this.assertBranch(principalId, scopeId, row.branch_id, 'rw');
      if (row.status !== 'pending') {
        throw memoryError(7, 'vault conflict already resolved', { conflictId, status: row.status });
      }

      const existing = JSON.parse(this.dec(scopeId, row.id, row.existing_cipher));
      const incoming = JSON.parse(this.dec(scopeId, row.id, row.incoming_cipher));
      const t = this.now();

      if (choice === 'reject') {
        this.db
          .prepare("UPDATE vault_conflict_queue SET status = 'rejected', resolved_by = ?, updated_at = ? WHERE id = ?")
          .run(principalId, t, row.id);
        this.audit(scopeId, principalId, 'vault.conflict_resolve', row.branch_id, {
          conflictId,
          kind: row.kind,
          choice,
        });
        return { conflictId, branchId: row.branch_id, kind: row.kind, status: 'rejected' };
      }

      if (row.kind === 'record') {
        this.node(scopeId, row.branch_id);
        if (this.hasChildren(scopeId, row.branch_id)) {
          throw memoryError(12, 'records may only be written to leaf branches', { branchId: row.branch_id });
        }
        const cleanText = checkText(incoming.text, 'text', 65_536);
        assertPure(cleanText, { field: 'text' });

        const preSnap = this.writeSnapshot(scopeId, row.branch_id, 'pre-conflict-accept', principalId);
        let archivedRecordId = null;
        if (existing.recordId) {
          const upd = this.db
            .prepare('UPDATE vault_records SET archived_at = ?, updated_at = ? WHERE id = ? AND scope_id = ? AND archived_at IS NULL')
            .run(t, t, existing.recordId, scopeId);
          if (upd.changes > 0) {
            archivedRecordId = existing.recordId;
            if (typeof this.unindexIslandItem === 'function') {
              this.unindexIslandItem(scopeId, 'vault', archivedRecordId);
            }
          }
        }
        const newRecId = randomId('vr');
        this.db
          .prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(newRecId, scopeId, row.branch_id, this.enc(scopeId, newRecId, cleanText), this.hash(cleanText), principalId, t, t);
        if (row.branch_id !== TRASH_BRANCH_ID && typeof this.indexIslandItem === 'function') {
          this.indexIslandItem(scopeId, 'vault', newRecId, cleanText, { branchId: row.branch_id });
        }
        const postSnap = this.writeSnapshot(scopeId, row.branch_id, 'post-conflict-accept', principalId);
        this.bumpVersion(scopeId);

        this.db
          .prepare("UPDATE vault_conflict_queue SET status = 'accepted', resolved_by = ?, updated_at = ? WHERE id = ?")
          .run(principalId, t, row.id);
        this.audit(scopeId, principalId, 'vault.conflict_resolve', row.branch_id, {
          conflictId,
          kind: 'record',
          choice,
          recordId: newRecId,
        });
        return {
          conflictId,
          branchId: row.branch_id,
          kind: 'record',
          status: 'accepted',
          recordId: newRecId,
          archivedRecordId,
          preSnapshotId: preSnap.snapshotId,
          postSnapshotId: postSnap.snapshotId,
        };
      }

      // kind === 'snap'
      this.node(scopeId, row.branch_id);
      let policyRow = this.db
        .prepare('SELECT * FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
        .get(scopeId, row.branch_id);
      if (!policyRow) {
        const pid = randomId('vbp');
        this.db
          .prepare(`INSERT INTO vault_branch_policies
            (id, scope_id, branch_id, snap_enabled, snap_max_chars, record_conflict_mode, snap_conflict_mode, snap_cipher, snap_revision, updated_at)
            VALUES (?, ?, ?, 1, 2400, 'append', 'ask_user', NULL, 0, ?)`)
          .run(pid, scopeId, row.branch_id, t);
        policyRow = this.db.prepare('SELECT * FROM vault_branch_policies WHERE id = ?').get(pid);
      }
      const nextSnap = truncateText(checkText(incoming.snap, 'snap', 32_768), policyRow.snap_max_chars);
      assertPure(nextSnap, { field: 'snap' });
      const nextRevision = policyRow.snap_revision + 1;
      this.db
        .prepare('UPDATE vault_branch_policies SET snap_cipher = ?, snap_revision = ?, updated_at = ? WHERE id = ?')
        .run(this.enc(scopeId, policyRow.id, nextSnap), nextRevision, t, policyRow.id);
      this.db
        .prepare("UPDATE vault_conflict_queue SET status = 'accepted', resolved_by = ?, updated_at = ? WHERE id = ?")
        .run(principalId, t, row.id);
      this.audit(scopeId, principalId, 'vault.conflict_resolve', row.branch_id, {
        conflictId,
        kind: 'snap',
        choice,
        snapRevision: nextRevision,
      });
      return {
        conflictId,
        branchId: row.branch_id,
        kind: 'snap',
        status: 'accepted',
        snap: nextSnap,
        snapRevision: nextRevision,
      };
    });
  },

  trashBranch({ scopeId, branchId, mode = 'to_trash', targetBranchId = null, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this.ensureDistillerSchema();
    checkBranchId(branchId, 'branchId');
    if (!TRASH_MODES.includes(mode)) {
      throw invalid("mode must be 'to_trash' | 'move_subtree' | 'merge_into'", { field: 'mode' });
    }
    if (branchId === TRASH_BRANCH_ID) {
      throw invalid('cannot trash protected _trash branch', { branchId });
    }

    const sourceNode = this.node(scopeId, branchId);
    const sub = this.subtree(scopeId, branchId);
    for (const b of sub) this.assertBranch(principalId, scopeId, b, 'rw');

    if (mode === 'to_trash') {
      return this.tx(() => {
        const t = this.now();
        let trashNode = this.db
          .prepare('SELECT * FROM vault_nodes WHERE scope_id = ? AND branch_id = ?')
          .get(scopeId, TRASH_BRANCH_ID);
        if (!trashNode) {
          this.db
            .prepare('INSERT INTO vault_nodes (id, scope_id, branch_id, parent_id, label, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)')
            .run(randomId('vn'), scopeId, TRASH_BRANCH_ID, 'Trash', t, t);
          trashNode = this.db
            .prepare('SELECT * FROM vault_nodes WHERE scope_id = ? AND branch_id = ?')
            .get(scopeId, TRASH_BRANCH_ID);
        }
        this.assertBranch(principalId, scopeId, TRASH_BRANCH_ID, 'rw');
        if (this.hasChildren(scopeId, TRASH_BRANCH_ID)) {
          throw memoryError(12, 'protected _trash branch must remain a leaf branch', { branchId: TRASH_BRANCH_ID });
        }

        const preSnap = this.writeSnapshot(scopeId, branchId, 'pre-trash', principalId);
        const movedIds = [];
        let archivedCount = 0;

        for (const b of sub) {
          const active = this.db
            .prepare('SELECT * FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at ASC, id ASC')
            .all(scopeId, b);
          for (const r of active) {
            const origText = this.dec(scopeId, r.id, r.text_cipher);
            const taggedText = `[trash from:${r.branch_id} rec:${r.id}] ${origText}`;
            const copyId = randomId('vr');
            this.db
              .prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(copyId, scopeId, TRASH_BRANCH_ID, this.enc(scopeId, copyId, taggedText), this.hash(taggedText), principalId, t, t);
            this.db
              .prepare('UPDATE vault_records SET archived_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?')
              .run(t, t, r.id, scopeId);
            if (typeof this.unindexIslandItem === 'function') {
              this.unindexIslandItem(scopeId, 'vault', r.id);
            }
            movedIds.push(copyId);
            archivedCount += 1;
          }
        }

        this.bumpVersion(scopeId);
        this.audit(scopeId, principalId, 'vault.trash', branchId, {
          mode: 'to_trash',
          targetBranchId: TRASH_BRANCH_ID,
          movedRecords: movedIds.length,
          archivedRecords: archivedCount,
          subtreeCount: sub.length,
        });
        return {
          mode: 'to_trash',
          branchId,
          targetBranchId: TRASH_BRANCH_ID,
          movedRecords: movedIds.length,
          archivedRecords: archivedCount,
          recordIds: movedIds,
          preSnapshotId: preSnap.snapshotId,
        };
      });
    }

    if (mode === 'move_subtree') {
      checkBranchId(targetBranchId, 'targetBranchId');
      if (targetBranchId === TRASH_BRANCH_ID) {
        throw invalid('cannot move subtree under protected _trash branch', { targetBranchId });
      }
      this.node(scopeId, targetBranchId);
      this.assertBranch(principalId, scopeId, targetBranchId, 'rw');
      if (sub.includes(targetBranchId)) {
        throw invalid('cannot move branch into its own subtree', { branchId, targetBranchId });
      }
      if (this.db.prepare('SELECT 1 FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL').get(scopeId, targetBranchId)) {
        throw memoryError(12, 'target branch holds active records; only empty parent branches may accept child subtrees', { targetBranchId });
      }

      return this.tx(() => {
        const t = this.now();
        this.db
          .prepare('UPDATE vault_nodes SET parent_id = ?, updated_at = ? WHERE scope_id = ? AND branch_id = ?')
          .run(targetBranchId, t, scopeId, branchId);
        this.bumpVersion(scopeId);
        this.audit(scopeId, principalId, 'vault.trash', branchId, {
          mode: 'move_subtree',
          targetBranchId,
          previousParentId: sourceNode.parent_id,
          subtreeCount: sub.length,
        });
        return {
          mode: 'move_subtree',
          branchId,
          targetBranchId,
          previousParentId: sourceNode.parent_id,
          subtree: sub,
        };
      });
    }

    // mode === 'merge_into'
    checkBranchId(targetBranchId, 'targetBranchId');
    this.node(scopeId, targetBranchId);
    if (targetBranchId === branchId || sub.includes(targetBranchId)) {
      throw invalid('targetBranchId must be distinct from source branch and its subtree', { branchId, targetBranchId });
    }
    this.assertBranch(principalId, scopeId, targetBranchId, 'rw');
    if (this.hasChildren(scopeId, targetBranchId)) {
      throw memoryError(12, 'merge target must be a leaf branch', { targetBranchId });
    }

    return this.tx(() => {
      const t = this.now();
      const preSourceSnap = this.writeSnapshot(scopeId, branchId, 'pre-merge-src', principalId);
      const preTargetSnap = this.writeSnapshot(scopeId, targetBranchId, 'pre-merge-dst', principalId);
      const copiedIds = [];
      let archivedCount = 0;

      for (const b of sub) {
        const active = this.db
          .prepare('SELECT * FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at ASC, id ASC')
          .all(scopeId, b);
        for (const r of active) {
          const origText = this.dec(scopeId, r.id, r.text_cipher);
          const copyId = randomId('vr');
          this.db
            .prepare('INSERT INTO vault_records (id, scope_id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(copyId, scopeId, targetBranchId, this.enc(scopeId, copyId, origText), this.hash(origText), principalId, t, t);
          this.db
            .prepare('UPDATE vault_records SET archived_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?')
            .run(t, t, r.id, scopeId);
          if (typeof this.unindexIslandItem === 'function') {
            this.unindexIslandItem(scopeId, 'vault', r.id);
          }
          if (targetBranchId !== TRASH_BRANCH_ID && typeof this.indexIslandItem === 'function') {
            this.indexIslandItem(scopeId, 'vault', copyId, origText, { branchId: targetBranchId });
          }
          copiedIds.push(copyId);
          archivedCount += 1;
        }
      }

      const postTargetSnap = this.writeSnapshot(scopeId, targetBranchId, 'post-merge-dst', principalId);
      this.bumpVersion(scopeId);
      this.audit(scopeId, principalId, 'vault.trash', branchId, {
        mode: 'merge_into',
        targetBranchId,
        movedRecords: copiedIds.length,
        archivedRecords: archivedCount,
        subtreeCount: sub.length,
      });

      return {
        mode: 'merge_into',
        branchId,
        targetBranchId,
        movedRecords: copiedIds.length,
        archivedRecords: archivedCount,
        recordIds: copiedIds,
        preSourceSnapshotId: preSourceSnap.snapshotId,
        preSnapshotId: preTargetSnap.snapshotId,
        postSnapshotId: postTargetSnap.snapshotId,
      };
    });
  },

  packVaultContext({
    scopeId,
    branchIds,
    principalId,
    snapMode = 'summary',
    recordsWindow = '3d',
    keyword = '',
    maxChars = 4000,
    now = this.now(),
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.ensureDistillerSchema();

    if (!Array.isArray(branchIds)) throw invalid('branchIds must be an array', { field: 'branchIds' });
    const uniqueIds = [];
    const seenIds = new Set();
    for (const rawId of branchIds) {
      const bid = checkBranchId(rawId, 'branchIds[]');
      if (!seenIds.has(bid)) {
        seenIds.add(bid);
        uniqueIds.push(bid);
      }
    }

    if (!SNAP_PACK_MODES.includes(snapMode)) {
      throw invalid("snapMode must be 'none' | 'summary' | 'full'", { field: 'snapMode' });
    }
    if (!Object.prototype.hasOwnProperty.call(RECORD_WINDOWS, recordsWindow)) {
      throw invalid("recordsWindow must be 'none' | '1d' | '3d' | '7d' | 'all'", { field: 'recordsWindow' });
    }
    const charCap = Number(maxChars);
    if (!Number.isInteger(charCap) || charCap < 128 || charCap > 64_000) {
      throw invalid('maxChars must be an integer between 128 and 64000', { field: 'maxChars' });
    }
    const nowMs = Number(now);
    if (!Number.isFinite(nowMs)) throw invalid('now must be a finite timestamp', { field: 'now' });

    const kwFolded = fold(String(keyword ?? '')).replace(/\s+/g, ' ').trim();
    const kwTerms = kwFolded ? kwFolded.split(' ').filter(Boolean) : [];
    const windowDays = RECORD_WINDOWS[recordsWindow];
    const sinceMs = windowDays === null || windowDays === Infinity ? null : nowMs - windowDays * DAY_MS;

    const allowedBranches = [];
    const skippedBranches = [];
    for (const bid of uniqueIds) {
      const nodeRow = this.db
        .prepare('SELECT branch_id, label FROM vault_nodes WHERE scope_id = ? AND branch_id = ?')
        .get(scopeId, bid);
      const mode = nodeRow ? this.branchMode(principalId, scopeId, bid) : null;
      if (!nodeRow || !mode || !(MODE_RANK[mode] >= MODE_RANK.r)) {
        skippedBranches.push(bid);
        continue;
      }
      allowedBranches.push({ branchId: nodeRow.branch_id, label: nodeRow.label, mode });
    }

    const openTag = `<vault_pack scope="${escapeXml(scopeId)}" snap_mode="${escapeXml(snapMode)}" window="${escapeXml(recordsWindow)}">`;
    const closeTag = '</vault_pack>';
    let usedChars = openTag.length + closeTag.length;
    if (usedChars > charCap) {
      throw memoryError(6, 'maxChars too small for vault_pack wrapper', { maxChars: charCap, minimum: usedChars });
    }
    const branchParts = [];
    const includedBranches = [];
    let truncated = false;
    let recordCount = 0;
    let snapCount = 0;

    for (const branch of allowedBranches) {
      const bOpen = `<branch id="${escapeXml(branch.branchId)}" label="${escapeXml(branch.label)}">`;
      const bClose = '</branch>';
      const remaining = charCap - usedChars;
      if (remaining < bOpen.length + bClose.length) {
        truncated = true;
        break;
      }

      let innerBudget = remaining - bOpen.length - bClose.length;
      let inner = '';

      // Read encrypted SNAP if requested
      let snapText = null;
      let snapRevision = 0;
      if (snapMode !== 'none') {
        const pRow = this.db
          .prepare('SELECT id, snap_enabled, snap_cipher, snap_revision FROM vault_branch_policies WHERE scope_id = ? AND branch_id = ?')
          .get(scopeId, branch.branchId);
        if (pRow && pRow.snap_enabled && pRow.snap_cipher) {
          snapText = this.dec(scopeId, pRow.id, pRow.snap_cipher);
          snapRevision = pRow.snap_revision;
        }
      }

      // Read and filter active records if requested
      const matchedRecords = [];
      if (recordsWindow !== 'none') {
        const rows = sinceMs === null
          ? this.db
            .prepare('SELECT id, text_cipher, created_at FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL ORDER BY created_at DESC, id DESC')
            .all(scopeId, branch.branchId)
          : this.db
            .prepare('SELECT id, text_cipher, created_at FROM vault_records WHERE scope_id = ? AND branch_id = ? AND archived_at IS NULL AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC')
            .all(scopeId, branch.branchId, sinceMs, nowMs);

        for (const r of rows) {
          const text = this.dec(scopeId, r.id, r.text_cipher);
          if (kwTerms.length) {
            const f = fold(text);
            if (!f.includes(kwFolded) && !kwTerms.every((term) => f.includes(term))) continue;
          }
          matchedRecords.push({ id: r.id, text, createdAt: r.created_at });
        }
      }

      if (snapText) {
        const sOpen = `<snap revision="${snapRevision}">`;
        const sClose = '</snap>';
        const sOverhead = sOpen.length + sClose.length;
        if (innerBudget > sOverhead + 8) {
          const rawAvail = innerBudget - sOverhead;
          let targetAvail = rawAvail;
          if (snapMode === 'summary') {
            targetAvail = Math.min(rawAvail, 600, Math.max(80, Math.floor(charCap * 0.35)));
          } else if (matchedRecords.length > 0 && rawAvail > 120) {
            targetAvail = Math.min(rawAvail, Math.max(80, Math.floor(innerBudget * 0.65)));
          }
          const fitted = truncateEscapedToFit(snapText, targetAvail);
          if (fitted.truncated) truncated = true;
          const sBlock = `${sOpen}${fitted.text}${sClose}`;
          inner += sBlock;
          innerBudget -= sBlock.length;
          snapCount += 1;
        } else {
          truncated = true;
        }
      }

      if (matchedRecords.length > 0) {
        const rWrapOpen = '<records>';
        const rWrapClose = '</records>';
        const wrapOverhead = rWrapOpen.length + rWrapClose.length;
        if (innerBudget > wrapOverhead + 24) {
          let recBudget = innerBudget - wrapOverhead;
          const recTags = [];
          for (const rec of matchedRecords) {
            const rOpen = `<record id="${escapeXml(rec.id)}" ts="${rec.createdAt}">`;
            const rClose = '</record>';
            const rOverhead = rOpen.length + rClose.length;
            if (recBudget < rOverhead + 8) {
              truncated = true;
              break;
            }
            const fitted = truncateEscapedToFit(rec.text, recBudget - rOverhead);
            if (fitted.truncated) truncated = true;
            const tag = `${rOpen}${fitted.text}${rClose}`;
            recTags.push(tag);
            recBudget -= tag.length;
            recordCount += 1;
            if (fitted.truncated) break;
          }
          if (recTags.length) {
            const rBlock = `${rWrapOpen}${recTags.join('')}${rWrapClose}`;
            inner += rBlock;
            innerBudget -= rBlock.length;
          }
        } else {
          truncated = true;
        }
      }

      const bBlock = `${bOpen}${inner}${bClose}`;
      branchParts.push(bBlock);
      usedChars += bBlock.length;
      includedBranches.push(branch.branchId);
    }

    const xml = `${openTag}${branchParts.join('')}${closeTag}`;
    return {
      scopeId,
      xml,
      charCount: xml.length,
      maxChars: charCap,
      truncated,
      snapMode,
      recordsWindow,
      includedBranches,
      skippedBranches,
      recordCount,
      snapCount,
      toolCalls: 0,
    };
  },
};
