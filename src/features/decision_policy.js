// Compiled decision policies, mandatory replay gate, append-only human interaction cases,
// and live scheduled-job creator re-verification.
import { randomId, sha256 } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { MODE_RANK, checkId, clampLimit } from '../util.js';
import { authorityOf } from './vault.js';

export const DECISION_POLICY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS decision_policies (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('off','shadow','active')),
  authority_rank INTEGER NOT NULL DEFAULT 2 CHECK (authority_rank BETWEEN 1 AND 4),
  compiled_hash TEXT NOT NULL,
  spec_cipher TEXT NOT NULL,
  created_by TEXT,
  activated_by TEXT,
  activated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, policy_key, revision)
);
CREATE INDEX IF NOT EXISTS decision_policies_scope_key
  ON decision_policies (scope_id, policy_key, mode, revision DESC);
CREATE INDEX IF NOT EXISTS decision_policies_hash
  ON decision_policies (scope_id, policy_key, compiled_hash);

CREATE TABLE IF NOT EXISTS decision_replays (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  compiled_hash TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  passed_count INTEGER NOT NULL,
  total_count INTEGER NOT NULL,
  report_cipher TEXT NOT NULL,
  run_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decision_replays_lookup
  ON decision_replays (scope_id, policy_key, revision, compiled_hash, passed);

CREATE TABLE IF NOT EXISTS human_interaction_cases (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  policy_revision INTEGER NOT NULL,
  policy_hash TEXT NOT NULL,
  case_kind TEXT NOT NULL CHECK (case_kind IN ('consultation','approval','takeover')),
  status TEXT NOT NULL CHECK (status IN ('open','approved','rejected','taken_over','closed')),
  decision TEXT NOT NULL CHECK (decision IN ('allow','require_approval','consult','deny')),
  action_hash TEXT NOT NULL,
  action_facts_cipher TEXT NOT NULL,
  opened_by TEXT,
  resolved_by TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS human_interaction_cases_scope
  ON human_interaction_cases (scope_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS human_interaction_case_events (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('opened','approved','rejected','taken_over','commented')),
  actor_principal_id TEXT NOT NULL,
  note_cipher TEXT NOT NULL,
  prev_event_hash TEXT,
  event_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (scope_id, case_id, seq)
);
CREATE INDEX IF NOT EXISTS human_interaction_case_events_case
  ON human_interaction_case_events (scope_id, case_id, seq ASC);

CREATE TRIGGER IF NOT EXISTS human_interaction_case_events_no_update
  BEFORE UPDATE ON human_interaction_case_events
  BEGIN
    SELECT RAISE(ABORT, 'human_interaction_case_events is append-only');
  END;

CREATE TRIGGER IF NOT EXISTS human_interaction_case_events_no_delete
  BEFORE DELETE ON human_interaction_case_events
  BEGIN
    SELECT RAISE(ABORT, 'human_interaction_case_events is append-only');
  END;

CREATE TABLE IF NOT EXISTS scheduled_memory_jobs (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  job_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  interval_ms INTEGER NOT NULL CHECK (interval_ms > 0),
  required_mode TEXT NOT NULL DEFAULT 'rw' CHECK (required_mode IN ('r','rw','admin')),
  creator_principal_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config_cipher TEXT,
  last_verified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, job_key)
);
CREATE INDEX IF NOT EXISTS scheduled_memory_jobs_scope
  ON scheduled_memory_jobs (scope_id, enabled, job_key);
`;

const VALID_MODES = new Set(['off', 'shadow', 'active']);
const VALID_DECISIONS = new Set(['allow', 'require_approval', 'consult', 'deny']);
const VALID_EVENT_TYPES = new Set(['approved', 'rejected', 'taken_over', 'commented']);
const TERMINAL_CASE_STATUSES = new Set(['approved', 'rejected', 'closed']);

const initializedDbs = new WeakSet();

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Deterministic canonical JSON serialization with sorted keys and undefined properties omitted. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw invalid('canonical JSON does not allow non-finite numbers');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function normalizeStringList(raw, field) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' || !item.trim()) {
      throw invalid(`${field} entries must be non-empty strings`, { field });
    }
    seen.add(item.trim().toLowerCase());
  }
  return [...seen].sort();
}

function normalizeOptionalAmount(val, field) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw invalid(`${field} must be a finite non-negative number`, { field });
  }
  return val;
}

/** Linear-time wildcard matcher supporting '*' segments without regex backtracking. */
function matchPattern(pattern, candidate) {
  const pat = String(pattern || '').toLowerCase();
  const str = String(candidate || '').toLowerCase();
  if (!pat || !str) return false;
  if (!pat.includes('*')) return pat === str;
  const parts = pat.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (i === 0) {
      if (!str.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      if (!str.endsWith(part) || str.length - part.length < pos) return false;
      pos = str.length;
    } else {
      const idx = str.indexOf(part, pos);
      if (idx === -1) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

function normalizeRoutingRule(raw, bucket, idx) {
  if (typeof raw === 'string') {
    const token = raw.trim().toLowerCase();
    if (!token) throw invalid(`${bucket}[${idx}] must be a non-empty string`, { bucket, idx });
    return {
      id: `${bucket}:${token}`,
      matchAnyToken: token,
      actions: [],
      channels: [],
      keywords: [],
      sensitivities: [],
      tags: [],
      minAmountVnd: null,
      maxAmountVnd: null,
      matchAll: false,
      priority: 0,
      reason: '',
    };
  }
  if (!isPlainObject(raw)) {
    throw invalid(`${bucket}[${idx}] must be a string or rule object`, { bucket, idx });
  }
  const actions = normalizeStringList(
    [
      ...(Array.isArray(raw.actions) ? raw.actions : (raw.actions ? [raw.actions] : [])),
      ...(raw.action ? [raw.action] : []),
      ...(raw.actionType ? [raw.actionType] : []),
    ],
    `${bucket}[${idx}].actions`,
  );
  const channels = normalizeStringList(
    [
      ...(Array.isArray(raw.channels) ? raw.channels : (raw.channels ? [raw.channels] : [])),
      ...(raw.channel ? [raw.channel] : []),
    ],
    `${bucket}[${idx}].channels`,
  );
  const keywords = normalizeStringList(
    [
      ...(Array.isArray(raw.keywords) ? raw.keywords : (raw.keywords ? [raw.keywords] : [])),
      ...(raw.keyword ? [raw.keyword] : []),
      ...(raw.pattern ? [raw.pattern] : []),
    ],
    `${bucket}[${idx}].keywords`,
  );
  const sensitivities = normalizeStringList(
    raw.sensitivities ?? raw.sensitivity ?? [],
    `${bucket}[${idx}].sensitivity`,
  );
  const tags = normalizeStringList(raw.tags ?? [], `${bucket}[${idx}].tags`);
  const minAmountVnd = normalizeOptionalAmount(raw.minAmountVnd, `${bucket}[${idx}].minAmountVnd`);
  const maxAmountVnd = normalizeOptionalAmount(raw.maxAmountVnd, `${bucket}[${idx}].maxAmountVnd`);
  if (minAmountVnd !== null && maxAmountVnd !== null && minAmountVnd > maxAmountVnd) {
    throw invalid(`${bucket}[${idx}].minAmountVnd cannot exceed maxAmountVnd`, { bucket, idx });
  }
  const matchAnyToken = typeof raw.matchAnyToken === 'string' && raw.matchAnyToken.trim()
    ? raw.matchAnyToken.trim().toLowerCase()
    : null;
  const matchAll = Boolean(raw.matchAll);
  const hasPredicate = Boolean(
    matchAll
    || matchAnyToken
    || actions.length
    || channels.length
    || keywords.length
    || sensitivities.length
    || tags.length
    || minAmountVnd !== null
    || maxAmountVnd !== null,
  );
  if (!hasPredicate) {
    throw invalid(`${bucket}[${idx}] must specify at least one match predicate`, { bucket, idx });
  }
  const priority = raw.priority === undefined ? 0 : Number(raw.priority);
  if (!Number.isFinite(priority)) {
    throw invalid(`${bucket}[${idx}].priority must be a finite number`, { bucket, idx });
  }
  const reason = raw.reason === undefined || raw.reason === null ? '' : String(raw.reason).trim();
  if (reason.length > 500) {
    throw invalid(`${bucket}[${idx}].reason exceeds 500 characters`, { bucket, idx });
  }
  const explicitId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  const normalized = {
    id: explicitId,
    matchAnyToken,
    actions,
    channels,
    keywords,
    sensitivities,
    tags,
    minAmountVnd,
    maxAmountVnd,
    matchAll,
    priority: Math.trunc(priority),
    reason,
  };
  if (!normalized.id) {
    normalized.id = `${bucket}:${sha256(canonicalJson(normalized)).slice(0, 12)}`;
  }
  return normalized;
}

function normalizeRuleBucket(raw, bucket) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(`routing.${bucket} must be an array`, { bucket });
  const normalized = raw.map((item, idx) => normalizeRoutingRule(item, bucket, idx));
  // Sort deterministically: higher priority first, then canonical JSON lexicographically.
  return normalized.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const ca = canonicalJson(a);
    const cb = canonicalJson(b);
    return ca < cb ? -1 : (ca > cb ? 1 : 0);
  });
}

/**
 * Validates and normalizes a structured decision policy spec and computes its deterministic
 * compiledHash = sha256(canonicalJson).
 */
export function compileDecisionPolicy(spec) {
  if (!isPlainObject(spec)) throw invalid('policy spec must be an object');
  const routingIn = spec.routing === undefined ? {} : spec.routing;
  const authorityIn = spec.authority === undefined ? {} : spec.authority;
  if (!isPlainObject(routingIn)) throw invalid('spec.routing must be an object');
  if (!isPlainObject(authorityIn)) throw invalid('spec.authority must be an object');

  const defaultDecision = spec.defaultDecision === undefined ? 'allow' : String(spec.defaultDecision).trim();
  if (!VALID_DECISIONS.has(defaultDecision)) {
    throw invalid("defaultDecision must be 'allow', 'require_approval', 'consult' or 'deny'");
  }

  const normalizedCore = {
    version: 1,
    defaultDecision,
    routing: {
      silenceRules: normalizeRuleBucket(routingIn.silenceRules, 'silenceRules'),
      askRules: normalizeRuleBucket(routingIn.askRules, 'askRules'),
      autoRules: normalizeRuleBucket(routingIn.autoRules, 'autoRules'),
    },
    authority: {
      maxAmountVnd: normalizeOptionalAmount(authorityIn.maxAmountVnd, 'authority.maxAmountVnd'),
      requireApprovalActions: normalizeStringList(authorityIn.requireApprovalActions, 'authority.requireApprovalActions'),
      blockedActions: normalizeStringList(authorityIn.blockedActions, 'authority.blockedActions'),
      consultActions: normalizeStringList(authorityIn.consultActions, 'authority.consultActions'),
      takeoverActions: normalizeStringList(authorityIn.takeoverActions, 'authority.takeoverActions'),
    },
  };

  if (spec.description !== undefined && spec.description !== null) {
    const desc = String(spec.description).trim();
    if (desc.length > 1000) throw invalid('spec.description exceeds 1000 characters');
    if (desc) normalizedCore.description = desc;
  }

  const canonical = canonicalJson(normalizedCore);
  const compiledHash = sha256(canonical);
  return {
    ...normalizedCore,
    canonicalJson: canonical,
    compiledHash,
  };
}

function normalizeActionContext(action) {
  if (!isPlainObject(action)) throw invalid('action must be an object');
  const rawType = action.type ?? action.action ?? action.kind ?? action.name ?? '';
  const actionType = String(rawType).trim().toLowerCase();
  const rawAmount = action.amountVnd ?? action.amount ?? null;
  let amountVnd = null;
  if (rawAmount !== null && rawAmount !== undefined && rawAmount !== '') {
    if (typeof rawAmount !== 'number' || !Number.isFinite(rawAmount) || rawAmount < 0) {
      throw invalid('action.amountVnd must be a finite non-negative number');
    }
    amountVnd = rawAmount;
  }
  const channel = String(action.channel ?? action.channelType ?? '').trim().toLowerCase();
  const sensitivity = String(action.sensitivity ?? '').trim().toLowerCase();
  const tags = Array.isArray(action.tags)
    ? action.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : [];
  const textParts = [
    actionType,
    action.summary,
    action.text,
    action.description,
    action.resource,
    action.target,
    ...tags,
  ].filter((v) => v !== undefined && v !== null && String(v).trim().length > 0);
  const textBlob = textParts.map((v) => String(v).toLowerCase()).join(' ');
  return { actionType, amountVnd, channel, sensitivity, tags, textBlob };
}

function matchesRule(rule, ctx) {
  if (rule.matchAll) return true;
  if (rule.matchAnyToken) {
    const matchedAction = ctx.actionType && matchPattern(rule.matchAnyToken, ctx.actionType);
    const matchedTag = ctx.tags.some((t) => matchPattern(rule.matchAnyToken, t));
    const matchedText = !rule.matchAnyToken.includes('*') && ctx.textBlob.includes(rule.matchAnyToken);
    if (!matchedAction && !matchedTag && !matchedText) return false;
  }
  if (rule.actions.length) {
    if (!ctx.actionType || !rule.actions.some((pat) => matchPattern(pat, ctx.actionType))) return false;
  }
  if (rule.channels.length) {
    if (!ctx.channel || !rule.channels.includes(ctx.channel)) return false;
  }
  if (rule.sensitivities.length) {
    if (!ctx.sensitivity || !rule.sensitivities.includes(ctx.sensitivity)) return false;
  }
  if (rule.tags.length) {
    if (!rule.tags.some((t) => ctx.tags.includes(t))) return false;
  }
  if (rule.keywords.length) {
    const hit = rule.keywords.some((kw) => (
      kw.includes('*') ? matchPattern(kw, ctx.textBlob) : ctx.textBlob.includes(kw)
    ));
    if (!hit) return false;
  }
  if (rule.minAmountVnd !== null) {
    if (ctx.amountVnd === null || ctx.amountVnd < rule.minAmountVnd) return false;
  }
  if (rule.maxAmountVnd !== null) {
    if (ctx.amountVnd === null || ctx.amountVnd > rule.maxAmountVnd) return false;
  }
  return true;
}

/**
 * Deterministic policy evaluator.
 * Precedence (fail-closed):
 *   1. authority.blockedActions -> 'deny'
 *   2. authority.takeoverActions -> 'require_approval' (caseKind: 'takeover')
 *   3. authority.requireApprovalActions -> 'require_approval'
 *   4. authority.maxAmountVnd exceeded -> 'require_approval'
 *   5. authority.consultActions -> 'consult'
 *   6. routing.silenceRules -> 'deny'
 *   7. routing.askRules -> 'consult'
 *   8. routing.autoRules -> 'allow'
 *   9. compiledPolicy.defaultDecision (default 'allow')
 */
export function evaluatePolicyAction(compiledPolicy, action) {
  const compiled = (isPlainObject(compiledPolicy) && compiledPolicy.compiledHash && compiledPolicy.routing && compiledPolicy.authority)
    ? compiledPolicy
    : compileDecisionPolicy(compiledPolicy);
  const ctx = normalizeActionContext(action);
  const { authority, routing } = compiled;

  // 1. Hard-blocked actions
  if (ctx.actionType && authority.blockedActions.length) {
    const hit = authority.blockedActions.find((pat) => matchPattern(pat, ctx.actionType));
    if (hit) {
      return {
        decision: 'deny',
        reason: `action '${ctx.actionType}' is blocked by policy authority`,
        matchedRule: { section: 'authority.blockedActions', pattern: hit },
      };
    }
  }

  // 2. Takeover actions
  if (ctx.actionType && authority.takeoverActions?.length) {
    const hit = authority.takeoverActions.find((pat) => matchPattern(pat, ctx.actionType));
    if (hit) {
      return {
        decision: 'require_approval',
        reason: `action '${ctx.actionType}' requires human takeover`,
        matchedRule: { section: 'authority.takeoverActions', pattern: hit },
      };
    }
  }

  // 3. Explicit approval-required actions
  if (ctx.actionType && authority.requireApprovalActions.length) {
    const hit = authority.requireApprovalActions.find((pat) => matchPattern(pat, ctx.actionType));
    if (hit) {
      return {
        decision: 'require_approval',
        reason: `action '${ctx.actionType}' requires human approval`,
        matchedRule: { section: 'authority.requireApprovalActions', pattern: hit },
      };
    }
  }

  // 4. Monetary authority limit
  if (authority.maxAmountVnd !== null && ctx.amountVnd !== null && ctx.amountVnd > authority.maxAmountVnd) {
    return {
      decision: 'require_approval',
      reason: `amount ${ctx.amountVnd} VND exceeds authority maxAmountVnd ${authority.maxAmountVnd}`,
      matchedRule: {
        section: 'authority.maxAmountVnd',
        maxAmountVnd: authority.maxAmountVnd,
        amountVnd: ctx.amountVnd,
      },
    };
  }

  // 5. Explicit consult actions
  if (ctx.actionType && authority.consultActions?.length) {
    const hit = authority.consultActions.find((pat) => matchPattern(pat, ctx.actionType));
    if (hit) {
      return {
        decision: 'consult',
        reason: `action '${ctx.actionType}' requires human consultation`,
        matchedRule: { section: 'authority.consultActions', pattern: hit },
      };
    }
  }

  // 6. Routing silence rules (suppress / deny automated action)
  for (const rule of routing.silenceRules) {
    if (matchesRule(rule, ctx)) {
      return {
        decision: 'deny',
        reason: rule.reason || `suppressed by silence rule '${rule.id}'`,
        matchedRule: { section: 'routing.silenceRules', ruleId: rule.id, rule },
      };
    }
  }

  // 7. Routing ask rules (escalate for consultation)
  for (const rule of routing.askRules) {
    if (matchesRule(rule, ctx)) {
      return {
        decision: 'consult',
        reason: rule.reason || `escalated by ask rule '${rule.id}'`,
        matchedRule: { section: 'routing.askRules', ruleId: rule.id, rule },
      };
    }
  }

  // 8. Routing auto rules (allow automatic execution)
  for (const rule of routing.autoRules) {
    if (matchesRule(rule, ctx)) {
      return {
        decision: 'allow',
        reason: rule.reason || `approved by auto rule '${rule.id}'`,
        matchedRule: { section: 'routing.autoRules', ruleId: rule.id, rule },
      };
    }
  }

  // 9. Policy default decision
  const fallback = compiled.defaultDecision || 'allow';
  return {
    decision: fallback,
    reason: fallback === 'allow' ? 'within policy authority' : `default policy decision '${fallback}'`,
    matchedRule: null,
  };
}

function computeCaseEventHash({ prevEventHash, scopeId, caseId, seq, eventType, actorPrincipalId, createdAt, noteHash }) {
  return sha256(`${prevEventHash || 'genesis'}|${scopeId}|${caseId}|${seq}|${eventType}|${actorPrincipalId}|${createdAt}|${noteHash}`);
}

function ensureSchema(engine) {
  if (!initializedDbs.has(engine.db)) {
    engine.db.exec(DECISION_POLICY_SCHEMA_SQL);
    const cols = engine.db.prepare('PRAGMA table_info(decision_policies)').all().map((c) => c.name);
    if (!cols.includes('authority_rank')) {
      engine.db.exec('ALTER TABLE decision_policies ADD COLUMN authority_rank INTEGER NOT NULL DEFAULT 2');
    }
    initializedDbs.add(engine.db);
  }
}

export const decisionPolicyMethods = {
  ensureDecisionPolicySchema() {
    this.db.exec(DECISION_POLICY_SCHEMA_SQL);
    const cols = this.db.prepare('PRAGMA table_info(decision_policies)').all().map((c) => c.name);
    if (!cols.includes('authority_rank')) {
      this.db.exec('ALTER TABLE decision_policies ADD COLUMN authority_rank INTEGER NOT NULL DEFAULT 2');
    }
    initializedDbs.add(this.db);
    return { ok: true };
  },

  /** Compiles, encrypts, and stores a new draft policy revision in mode='off'. */
  draftDecisionPolicy({ scopeId, policyKey, spec, authorityRank, principalId, session } = {}) {
    ensureSchema(this);
    const callerMode = this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(policyKey, 'policyKey');
    const compiled = compileDecisionPolicy(spec);
    const callerCeiling = this.isOwner(principalId) ? 4 : (callerMode === 'admin' ? 3 : 2);
    const rawRank = authorityRank ?? spec?.authorityRank;
    const rank = rawRank !== undefined && rawRank !== null ? authorityOf(rawRank) : callerCeiling;
    if (rank > callerCeiling) {
      throw memoryError(9, 'requested policy authorityRank exceeds caller ceiling', {
        requested: rank,
        ceiling: callerCeiling,
      });
    }

    return this.tx(() => {
      const next = this.db.prepare(
        'SELECT COALESCE(MAX(revision), 0) + 1 AS rev FROM decision_policies WHERE scope_id = ? AND policy_key = ?',
      ).get(scopeId, policyKey).rev;
      const id = randomId('dpol');
      const t = this.now();
      const specCipher = this.enc(scopeId, id, JSON.stringify({ spec, compiled }));
      this.db.prepare(`INSERT INTO decision_policies
        (id, scope_id, policy_key, revision, mode, authority_rank, compiled_hash, spec_cipher, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'off', ?, ?, ?, ?, ?, ?)`)
        .run(id, scopeId, policyKey, next, rank, compiled.compiledHash, specCipher, principalId, t, t);
      this.audit(scopeId, principalId, 'decision_policy.draft', policyKey, {
        policyId: id,
        revision: next,
        authorityRank: rank,
        compiledHash: compiled.compiledHash,
        mode: 'off',
      });
      return {
        policyId: id,
        scopeId,
        policyKey,
        revision: next,
        mode: 'off',
        authorityRank: rank,
        compiledHash: compiled.compiledHash,
        compiled,
        createdAt: t,
      };
    });
  },

  /** Reads a policy revision (or the current active revision when revision is omitted). */
  getDecisionPolicy({ scopeId, policyKey, revision, principalId } = {}) {
    ensureSchema(this);
    this.acl(principalId, scopeId, 'r');
    checkId(policyKey, 'policyKey');
    let row;
    if (revision !== undefined && revision !== null) {
      if (!Number.isInteger(revision) || revision < 1) throw invalid('revision must be a positive integer');
      row = this.db.prepare(
        'SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND revision = ?',
      ).get(scopeId, policyKey, revision);
    } else {
      row = this.db.prepare(
        `SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND mode = 'active'
         ORDER BY revision DESC LIMIT 1`,
      ).get(scopeId, policyKey);
    }
    if (!row) throw plainError('NOT_FOUND', 'decision policy revision not found', { policyKey, revision: revision ?? null });
    const decrypted = JSON.parse(this.dec(scopeId, row.id, row.spec_cipher));
    const latestReplay = this.db.prepare(
      `SELECT id, passed, passed_count, total_count, compiled_hash, run_by, created_at
       FROM decision_replays
       WHERE scope_id = ? AND policy_key = ? AND revision = ? AND compiled_hash = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get(scopeId, policyKey, row.revision, row.compiled_hash);

    return {
      policyId: row.id,
      scopeId: row.scope_id,
      policyKey: row.policy_key,
      revision: row.revision,
      mode: row.mode,
      compiledHash: row.compiled_hash,
      compiled: decrypted.compiled,
      createdBy: row.created_by,
      activatedBy: row.activated_by,
      activatedAt: row.activated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      latestReplay: latestReplay
        ? {
          replayId: latestReplay.id,
          passed: latestReplay.passed === 1,
          passedCount: latestReplay.passed_count,
          totalCount: latestReplay.total_count,
          compiledHash: latestReplay.compiled_hash,
          runBy: latestReplay.run_by,
          createdAt: latestReplay.created_at,
        }
        : null,
    };
  },

  /**
   * Executes every { action, expectedDecision } replay case against the compiled policy revision,
   * records an encrypted decision_replays row bound to the exact compiled_hash, and returns the report.
   */
  runPolicyReplay({ scopeId, policyKey, revision, testCases = [], principalId, session } = {}) {
    ensureSchema(this);
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(policyKey, 'policyKey');
    if (!Number.isInteger(revision) || revision < 1) throw invalid('revision must be a positive integer');
    if (!Array.isArray(testCases)) throw invalid('testCases must be an array');

    for (let i = 0; i < testCases.length; i += 1) {
      const tc = testCases[i];
      if (!isPlainObject(tc) || !isPlainObject(tc.action)) {
        throw invalid(`testCases[${i}].action must be an object`, { index: i });
      }
      if (!VALID_DECISIONS.has(tc.expectedDecision)) {
        throw invalid(`testCases[${i}].expectedDecision must be 'allow', 'require_approval', 'consult' or 'deny'`, { index: i });
      }
    }

    const row = this.db.prepare(
      'SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND revision = ?',
    ).get(scopeId, policyKey, revision);
    if (!row) throw plainError('NOT_FOUND', 'decision policy revision not found', { policyKey, revision });

    const { compiled } = JSON.parse(this.dec(scopeId, row.id, row.spec_cipher));
    if (!compiled || compiled.compiledHash !== row.compiled_hash) {
      throw plainError('INTERNAL', 'stored policy compiled hash integrity check failed', { policyKey, revision });
    }

    const results = testCases.map((tc, index) => {
      const evaluation = evaluatePolicyAction(compiled, tc.action);
      const passed = evaluation.decision === tc.expectedDecision;
      return {
        index,
        name: tc.name ? String(tc.name) : `case-${index + 1}`,
        expectedDecision: tc.expectedDecision,
        actualDecision: evaluation.decision,
        passed,
        reason: evaluation.reason,
        matchedRule: evaluation.matchedRule,
      };
    });

    const totalCount = results.length;
    const passedCount = results.filter((r) => r.passed).length;
    // Fail-closed: empty replay suite never passes the mandatory replay gate.
    const passed = totalCount > 0 && passedCount === totalCount;

    return this.tx(() => {
      const id = randomId('drep');
      const t = this.now();
      const reportCipher = this.enc(scopeId, id, JSON.stringify({
        policyKey,
        revision,
        compiledHash: row.compiled_hash,
        results,
      }));
      this.db.prepare(`INSERT INTO decision_replays
        (id, scope_id, policy_key, revision, compiled_hash, passed, passed_count, total_count, report_cipher, run_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, scopeId, policyKey, revision, row.compiled_hash, passed ? 1 : 0, passedCount, totalCount, reportCipher, principalId, t, t);
      this.audit(scopeId, principalId, 'decision_policy.replay', policyKey, {
        replayId: id,
        revision,
        compiledHash: row.compiled_hash,
        passed,
        passedCount,
        totalCount,
      });
      return {
        replayId: id,
        scopeId,
        policyKey,
        revision,
        compiledHash: row.compiled_hash,
        passed,
        passedCount,
        failedCount: totalCount - passedCount,
        totalCount,
        results,
        createdAt: t,
      };
    });
  },

  /**
   * Transitions a policy revision to 'off' | 'shadow' | 'active'.
   * Mandatory Replay Gate: mode='active' HARD-BLOCKS unless a passing decision_replays row exists
   * for the EXACT (scopeId, policyKey, revision, compiledHash) with passed >= 1 && failed === 0.
   * Enforces authority ceiling when replacing or disabling a higher-authority active policy revision.
   */
  activateDecisionPolicy({ scopeId, policyKey, revision, mode = 'active', principalId, session } = {}) {
    ensureSchema(this);
    const callerMode = this.acl(principalId, scopeId, 'admin');
    this.assertSharedWrite(principalId, session);
    checkId(policyKey, 'policyKey');
    if (!Number.isInteger(revision) || revision < 1) throw invalid('revision must be a positive integer');
    if (!VALID_MODES.has(mode)) throw invalid("mode must be 'off', 'shadow' or 'active'");

    return this.tx(() => {
      const row = this.db.prepare(
        'SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND revision = ?',
      ).get(scopeId, policyKey, revision);
      if (!row) throw plainError('NOT_FOUND', 'decision policy revision not found', { policyKey, revision });

      const callerCeiling = this.isOwner(principalId) ? 4 : (callerMode === 'admin' ? 3 : 2);
      const targetRank = Number(row.authority_rank ?? (this.isOwner(row.created_by) ? 4 : 2));
      const currentActive = this.db.prepare(
        `SELECT id, revision, authority_rank, created_by FROM decision_policies
         WHERE scope_id = ? AND policy_key = ? AND mode = 'active'
         ORDER BY revision DESC LIMIT 1`,
      ).get(scopeId, policyKey);

      if (mode === 'active' && callerCeiling < targetRank) {
        throw memoryError(9, 'caller lacks authority ceiling to activate target policy revision', {
          policyKey,
          targetRevision: revision,
          targetAuthorityRank: targetRank,
          callerCeiling,
        });
      }
      if (currentActive) {
        const activeRank = Number(currentActive.authority_rank ?? (this.isOwner(currentActive.created_by) ? 4 : 2));
        if (mode === 'active' && currentActive.revision !== revision && activeRank > targetRank && callerCeiling < activeRank) {
          throw memoryError(9, 'cannot override higher-authority active policy revision without owner authority', {
            policyKey,
            activeRevision: currentActive.revision,
            activeAuthorityRank: activeRank,
            targetRevision: revision,
            targetAuthorityRank: targetRank,
          });
        }
        if (mode !== 'active' && currentActive.revision === revision && callerCeiling < activeRank) {
          throw memoryError(9, 'cannot deactivate or demote higher-authority active policy revision without owner authority', {
            policyKey,
            activeRevision: currentActive.revision,
            activeAuthorityRank: activeRank,
            requestedMode: mode,
          });
        }
      }

      let passingReplay = null;
      if (mode === 'active') {
        passingReplay = this.db.prepare(
          `SELECT id, compiled_hash, passed_count, total_count, created_at
           FROM decision_replays
           WHERE scope_id = ? AND policy_key = ? AND revision = ? AND compiled_hash = ?
             AND passed = 1 AND passed_count >= 1 AND passed_count = total_count AND total_count > 0
           ORDER BY created_at DESC, id DESC LIMIT 1`,
        ).get(scopeId, policyKey, revision, row.compiled_hash);
        if (!passingReplay || passingReplay.passed_count < 1 || (passingReplay.total_count - passingReplay.passed_count) !== 0) {
          throw memoryError(
            7,
            'cannot activate policy without a passing replay for this compiled hash',
            { code: 'REPLAY_REQUIRED', scopeId, policyKey, revision, compiledHash: row.compiled_hash },
            'REPLAY_REQUIRED',
          );
        }
      }

      const t = this.now();
      if (mode === 'active' || mode === 'shadow') {
        // Ensure at most one active revision (and at most one shadow revision) per (scopeId, policyKey).
        this.db.prepare(
          `UPDATE decision_policies SET mode = 'off', updated_at = ?
           WHERE scope_id = ? AND policy_key = ? AND mode = ? AND revision != ?`,
        ).run(t, scopeId, policyKey, mode, revision);
      }

      const activatedBy = mode === 'off' ? row.activated_by : principalId;
      const activatedAt = mode === 'off' ? row.activated_at : t;
      this.db.prepare(
        `UPDATE decision_policies SET mode = ?, activated_by = ?, activated_at = ?, updated_at = ?
         WHERE id = ? AND scope_id = ?`,
      ).run(mode, activatedBy, activatedAt, t, row.id, scopeId);

      this.audit(scopeId, principalId, 'decision_policy.activate', policyKey, {
        policyId: row.id,
        revision,
        mode,
        compiledHash: row.compiled_hash,
        replayId: passingReplay?.id ?? null,
      });

      return {
        policyId: row.id,
        scopeId,
        policyKey,
        revision,
        mode,
        compiledHash: row.compiled_hash,
        replayId: passingReplay?.id ?? null,
        activatedBy,
        activatedAt,
      };
    });
  },

  /**
   * Evaluates an action against the active policy for (scopeId, policyKey).
   * When decision is 'require_approval' or 'consult', opens an encrypted human interaction case
   * with un-truncated action facts and appends an immutable 'opened' event.
   */
  evaluateOrOpenCase({ scopeId, policyKey, action, principalId, session } = {}) {
    ensureSchema(this);
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(policyKey, 'policyKey');
    if (!isPlainObject(action)) throw invalid('action must be an object');

    const activeRow = this.db.prepare(
      `SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND mode = 'active'
       ORDER BY revision DESC LIMIT 1`,
    ).get(scopeId, policyKey);

    const shadowRow = this.db.prepare(
      `SELECT * FROM decision_policies WHERE scope_id = ? AND policy_key = ? AND mode = 'shadow'
       ORDER BY revision DESC LIMIT 1`,
    ).get(scopeId, policyKey);

    const actionHash = sha256(canonicalJson(action));

    let shadowEvaluation = null;
    if (shadowRow) {
      const { compiled: shadowCompiled } = JSON.parse(this.dec(scopeId, shadowRow.id, shadowRow.spec_cipher));
      if (!shadowCompiled || shadowCompiled.compiledHash !== shadowRow.compiled_hash) {
        throw plainError('INTERNAL', 'shadow policy compiled hash integrity check failed', { policyKey, revision: shadowRow.revision });
      }
      const shadowEval = evaluatePolicyAction(shadowCompiled, action);
      shadowEvaluation = {
        revision: shadowRow.revision,
        compiledHash: shadowRow.compiled_hash,
        ...shadowEval,
      };
    }

    if (!activeRow) {
      if (shadowEvaluation) {
        this.audit(scopeId, principalId, 'decision_policy.shadow_evaluate', policyKey, {
          revision: shadowEvaluation.revision,
          compiledHash: shadowEvaluation.compiledHash,
          decision: shadowEvaluation.decision,
          actionHash,
        });
      }
      return {
        decision: 'allow',
        reason: shadowEvaluation ? 'shadow_mode_only' : 'no_active_policy',
        matchedRule: null,
        policyRevision: null,
        policyHash: null,
        actionHash,
        caseId: null,
        shadowEvaluation,
      };
    }

    const { compiled } = JSON.parse(this.dec(scopeId, activeRow.id, activeRow.spec_cipher));
    if (!compiled || compiled.compiledHash !== activeRow.compiled_hash) {
      throw plainError('INTERNAL', 'active policy compiled hash integrity check failed', { policyKey, revision: activeRow.revision });
    }

    const evaluation = evaluatePolicyAction(compiled, action);

    if (evaluation.decision === 'require_approval' || evaluation.decision === 'consult') {
      let caseKind = evaluation.decision === 'consult' ? 'consultation' : 'approval';
      if (action.takeover === true || evaluation.matchedRule?.section === 'authority.takeoverActions') {
        caseKind = 'takeover';
      }

      return this.tx(() => {
        const caseId = randomId('hcase');
        const eventId = randomId('hcevt');
        const t = this.now();

        // Store full un-truncated action facts encrypted with AES-256-GCM + AAD(scopeId, caseId).
        const actionFacts = {
          action,
          decision: evaluation.decision,
          reason: evaluation.reason,
          matchedRule: evaluation.matchedRule,
          policyKey,
          policyRevision: activeRow.revision,
          policyHash: activeRow.compiled_hash,
          actionHash,
          openedBy: principalId,
          openedAt: t,
        };
        const actionFactsCipher = this.enc(scopeId, caseId, JSON.stringify(actionFacts));

        this.db.prepare(`INSERT INTO human_interaction_cases
          (id, scope_id, policy_key, policy_revision, policy_hash, case_kind, status, decision, action_hash, action_facts_cipher, opened_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`)
          .run(
            caseId,
            scopeId,
            policyKey,
            activeRow.revision,
            activeRow.compiled_hash,
            caseKind,
            evaluation.decision,
            actionHash,
            actionFactsCipher,
            principalId,
            t,
            t,
          );

        const openNote = evaluation.reason || 'case opened';
        const noteCipher = this.enc(scopeId, eventId, JSON.stringify({ note: openNote, fromStatus: null, toStatus: 'open' }));
        const eventHash = computeCaseEventHash({
          prevEventHash: null,
          scopeId,
          caseId,
          seq: 1,
          eventType: 'opened',
          actorPrincipalId: principalId,
          createdAt: t,
          noteHash: sha256(openNote),
        });

        this.db.prepare(`INSERT INTO human_interaction_case_events
          (id, scope_id, case_id, seq, event_type, actor_principal_id, note_cipher, prev_event_hash, event_hash, created_at)
          VALUES (?, ?, ?, 1, 'opened', ?, ?, NULL, ?, ?)`)
          .run(eventId, scopeId, caseId, principalId, noteCipher, eventHash, t);

        this.audit(scopeId, principalId, 'decision_case.open', caseId, {
          policyKey,
          policyRevision: activeRow.revision,
          policyHash: activeRow.compiled_hash,
          caseKind,
          decision: evaluation.decision,
          actionHash,
        });

        return {
          decision: evaluation.decision,
          reason: evaluation.reason,
          matchedRule: evaluation.matchedRule,
          policyRevision: activeRow.revision,
          policyHash: activeRow.compiled_hash,
          actionHash,
          caseId,
          caseKind,
          status: 'open',
          eventId,
          shadowEvaluation,
        };
      });
    }

    this.audit(scopeId, principalId, 'decision_policy.evaluate', policyKey, {
      policyRevision: activeRow.revision,
      policyHash: activeRow.compiled_hash,
      decision: evaluation.decision,
      actionHash,
    });

    return {
      decision: evaluation.decision,
      reason: evaluation.reason,
      matchedRule: evaluation.matchedRule,
      policyRevision: activeRow.revision,
      policyHash: activeRow.compiled_hash,
      actionHash,
      caseId: null,
      shadowEvaluation,
    };
  },

  /**
   * Appends an immutable lifecycle event to a human interaction case and updates case status.
   * Requires 'admin' for 'approved'; requires 'rw' for 'rejected', 'taken_over', and 'commented'.
   */
  transitionInteractionCase({ scopeId, caseId, eventType, note = '', principalId, session } = {}) {
    ensureSchema(this);
    if (!VALID_EVENT_TYPES.has(eventType)) {
      throw invalid("eventType must be 'approved', 'rejected', 'taken_over' or 'commented'");
    }
    const need = eventType === 'approved' ? 'admin' : 'rw';
    this.acl(principalId, scopeId, need);
    this.assertSharedWrite(principalId, session);
    checkId(caseId, 'caseId');
    const noteText = note === undefined || note === null ? '' : String(note);
    if (noteText.length > 65_536) throw invalid('note exceeds 65536 characters');

    return this.tx(() => {
      const row = this.db.prepare(
        'SELECT * FROM human_interaction_cases WHERE scope_id = ? AND id = ?',
      ).get(scopeId, caseId);
      if (!row) throw plainError('NOT_FOUND', 'human interaction case not found', { caseId });

      if (eventType !== 'commented' && TERMINAL_CASE_STATUSES.has(row.status)) {
        throw memoryError(7, `interaction case is already ${row.status}`, {
          caseId,
          status: row.status,
          eventType,
        });
      }

      if (eventType === 'approved' && row.opened_by && row.opened_by === principalId) {
        throw memoryError(9, 'four-eyes required: opener cannot self-approve case', {
          caseId,
          openedBy: row.opened_by,
          principalId,
        });
      }

      const nextStatus = eventType === 'commented' ? row.status : eventType;
      const last = this.db.prepare(
        'SELECT seq, event_hash FROM human_interaction_case_events WHERE scope_id = ? AND case_id = ? ORDER BY seq DESC LIMIT 1',
      ).get(scopeId, caseId);
      const nextSeq = (last?.seq ?? 0) + 1;
      const prevEventHash = last?.event_hash ?? null;
      const eventId = randomId('hcevt');
      const t = this.now();

      const noteCipher = this.enc(scopeId, eventId, JSON.stringify({
        note: noteText,
        fromStatus: row.status,
        toStatus: nextStatus,
      }));
      const eventHash = computeCaseEventHash({
        prevEventHash,
        scopeId,
        caseId,
        seq: nextSeq,
        eventType,
        actorPrincipalId: principalId,
        createdAt: t,
        noteHash: sha256(noteText),
      });

      this.db.prepare(`INSERT INTO human_interaction_case_events
        (id, scope_id, case_id, seq, event_type, actor_principal_id, note_cipher, prev_event_hash, event_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(eventId, scopeId, caseId, nextSeq, eventType, principalId, noteCipher, prevEventHash, eventHash, t);

      const isResolution = eventType === 'approved' || eventType === 'rejected';
      this.db.prepare(`UPDATE human_interaction_cases
        SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE id = ? AND scope_id = ?`)
        .run(
          nextStatus,
          isResolution ? principalId : row.resolved_by,
          isResolution ? t : row.resolved_at,
          t,
          caseId,
          scopeId,
        );

      this.audit(scopeId, principalId, `decision_case.${eventType}`, caseId, {
        eventId,
        seq: nextSeq,
        fromStatus: row.status,
        toStatus: nextStatus,
      });

      return {
        caseId,
        eventId,
        seq: nextSeq,
        eventType,
        previousStatus: row.status,
        status: nextStatus,
        eventHash,
        prevEventHash,
        createdAt: t,
      };
    });
  },

  /** Decrypts a human interaction case together with its full append-only event audit trail. */
  getInteractionCase({ scopeId, caseId, principalId } = {}) {
    ensureSchema(this);
    this.acl(principalId, scopeId, 'r');
    checkId(caseId, 'caseId');
    const row = this.db.prepare(
      'SELECT * FROM human_interaction_cases WHERE scope_id = ? AND id = ?',
    ).get(scopeId, caseId);
    if (!row) throw plainError('NOT_FOUND', 'human interaction case not found', { caseId });

    const actionFacts = JSON.parse(this.dec(scopeId, row.id, row.action_facts_cipher));
    const eventRows = this.db.prepare(
      'SELECT * FROM human_interaction_case_events WHERE scope_id = ? AND case_id = ? ORDER BY seq ASC',
    ).all(scopeId, caseId);

    let prevHash = null;
    let chainValid = true;
    const events = eventRows.map((ev) => {
      const payload = JSON.parse(this.dec(scopeId, ev.id, ev.note_cipher));
      const expectedHash = computeCaseEventHash({
        prevEventHash: prevHash,
        scopeId,
        caseId,
        seq: ev.seq,
        eventType: ev.event_type,
        actorPrincipalId: ev.actor_principal_id,
        createdAt: ev.created_at,
        noteHash: sha256(String(payload.note ?? '')),
      });
      if (ev.prev_event_hash !== prevHash || ev.event_hash !== expectedHash) {
        chainValid = false;
      }
      prevHash = ev.event_hash;
      return {
        eventId: ev.id,
        seq: ev.seq,
        eventType: ev.event_type,
        actorPrincipalId: ev.actor_principal_id,
        note: payload.note,
        fromStatus: payload.fromStatus,
        toStatus: payload.toStatus,
        prevEventHash: ev.prev_event_hash,
        eventHash: ev.event_hash,
        createdAt: ev.created_at,
      };
    });

    return {
      caseId: row.id,
      scopeId: row.scope_id,
      policyKey: row.policy_key,
      policyRevision: row.policy_revision,
      policyHash: row.policy_hash,
      caseKind: row.case_kind,
      status: row.status,
      decision: row.decision,
      actionHash: row.action_hash,
      actionFacts,
      openedBy: row.opened_by,
      resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      events,
      chainValid,
    };
  },

  /** Lists human interaction cases in a scope (optional status filter). */
  listInteractionCases({ scopeId, status, limit = 50, principalId } = {}) {
    ensureSchema(this);
    this.acl(principalId, scopeId, 'r');
    const max = clampLimit(limit, 50);
    let rows;
    if (status !== undefined && status !== null && status !== '') {
      rows = this.db.prepare(
        `SELECT * FROM human_interaction_cases WHERE scope_id = ? AND status = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      ).all(scopeId, String(status), max);
    } else {
      rows = this.db.prepare(
        `SELECT * FROM human_interaction_cases WHERE scope_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      ).all(scopeId, max);
    }
    return {
      scopeId,
      items: rows.map((row) => ({
        caseId: row.id,
        policyKey: row.policy_key,
        policyRevision: row.policy_revision,
        policyHash: row.policy_hash,
        caseKind: row.case_kind,
        status: row.status,
        decision: row.decision,
        actionHash: row.action_hash,
        actionFacts: JSON.parse(this.dec(scopeId, row.id, row.action_facts_cipher)),
        openedBy: row.opened_by,
        resolvedBy: row.resolved_by,
        resolvedAt: row.resolved_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  },

  /** Registers a scheduled background memory job bound to its creator principal and required access mode. */
  registerScheduledJob({ scopeId, jobKey, kind, intervalMs, requiredMode = 'rw', config = null, principalId, session } = {}) {
    ensureSchema(this);
    const callerMode = this.acl(principalId, scopeId, requiredMode === 'admin' ? 'admin' : 'rw');
    this.assertSharedWrite(principalId, session);
    if (requiredMode !== 'rw' && requiredMode !== 'admin') {
      throw invalid("requiredMode must be 'rw' or 'admin'", { field: 'requiredMode' });
    }
    checkId(jobKey, 'jobKey');
    checkId(kind, 'kind');
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw invalid('intervalMs must be a positive finite number');
    }
    const cleanInterval = Math.trunc(intervalMs);
    if (cleanInterval < 1) throw invalid('intervalMs must be at least 1 ms');

    return this.tx(() => {
      const existing = this.db.prepare(
        'SELECT id, creator_principal_id, required_mode FROM scheduled_memory_jobs WHERE scope_id = ? AND job_key = ?',
      ).get(scopeId, jobKey);
      if (existing) {
        this.acl(principalId, scopeId, existing.required_mode || 'rw');
        if (existing.creator_principal_id !== principalId) {
          if (this.isOwner(existing.creator_principal_id) && !this.isOwner(principalId)) {
            throw memoryError(9, 'only an owner can modify an owner-created scheduled job', {
              scopeId,
              jobKey,
              creatorPrincipalId: existing.creator_principal_id,
            });
          }
          if (!this.isOwner(principalId) && callerMode !== 'admin') {
            throw memoryError(9, 'only job creator, scope admin, or owner can modify an existing scheduled job', {
              scopeId,
              jobKey,
              creatorPrincipalId: existing.creator_principal_id,
            });
          }
        }
      }
      const id = existing ? existing.id : randomId('sjob');
      // Re-bind creator to the modifying principal so a modified job never executes under another principal's authority.
      const creatorPrincipalId = principalId;
      const t = this.now();
      const configCipher = config === null || config === undefined
        ? null
        : this.enc(scopeId, id, JSON.stringify(config));

      if (existing) {
        this.db.prepare(`UPDATE scheduled_memory_jobs
          SET kind = ?, interval_ms = ?, required_mode = ?, creator_principal_id = ?, enabled = 1, config_cipher = ?, updated_at = ?
          WHERE id = ? AND scope_id = ?`)
          .run(kind, cleanInterval, requiredMode, creatorPrincipalId, configCipher, t, id, scopeId);
      } else {
        this.db.prepare(`INSERT INTO scheduled_memory_jobs
          (id, scope_id, job_key, kind, interval_ms, required_mode, creator_principal_id, enabled, config_cipher, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
          .run(id, scopeId, jobKey, kind, cleanInterval, requiredMode, creatorPrincipalId, configCipher, t, t);
      }

      this.audit(scopeId, principalId, 'scheduled_job.register', jobKey, {
        jobId: id,
        kind,
        intervalMs: cleanInterval,
        requiredMode,
      });

      return {
        jobId: id,
        scopeId,
        jobKey,
        kind,
        intervalMs: cleanInterval,
        requiredMode,
        creatorPrincipalId,
        enabled: true,
        createdAt: t,
      };
    });
  },

  /**
   * Re-verifies live principal_status and live scope_grants for a scheduled job creator BEFORE execution.
   * Supports lookup by { scopeId, jobKey } or direct verification via { scopeId, creatorPrincipalId, requiredMode }.
   * Fails closed immediately on suspension, scope revocation, mode downgrade, or bounded write session.
   */
  verifyScheduledJobCreator({ scopeId, jobKey, creatorPrincipalId, requiredMode } = {}) {
    ensureSchema(this);
    this.checkScopeId(scopeId);
    if (requiredMode !== undefined && !MODE_RANK[requiredMode]) {
      throw invalid("requiredMode must be 'r', 'rw' or 'admin'");
    }

    let job = null;
    let creator = null;
    let needMode = requiredMode ?? 'rw';

    if (jobKey !== undefined && jobKey !== null) {
      checkId(jobKey, 'jobKey');
      job = this.db.prepare(
        'SELECT * FROM scheduled_memory_jobs WHERE scope_id = ? AND job_key = ?',
      ).get(scopeId, jobKey);
      if (!job) {
        return {
          allowed: false,
          reason: 'job_not_found',
          scopeId,
          jobKey,
          creatorPrincipalId: creatorPrincipalId ?? null,
          requiredMode: needMode,
          currentMode: null,
        };
      }
      if (job.enabled !== 1) {
        return {
          allowed: false,
          reason: 'job_disabled',
          scopeId,
          jobKey,
          creatorPrincipalId: job.creator_principal_id,
          requiredMode: requiredMode ?? job.required_mode ?? 'rw',
          currentMode: null,
        };
      }
      if (creatorPrincipalId !== undefined && creatorPrincipalId !== null && creatorPrincipalId !== job.creator_principal_id) {
        return {
          allowed: false,
          reason: 'creator_mismatch',
          scopeId,
          jobKey,
          creatorPrincipalId: job.creator_principal_id,
          requiredMode: requiredMode ?? job.required_mode ?? 'rw',
          currentMode: null,
        };
      }
      creator = job.creator_principal_id;
      needMode = requiredMode ?? job.required_mode ?? 'rw';
    } else if (creatorPrincipalId !== undefined && creatorPrincipalId !== null) {
      checkId(creatorPrincipalId, 'creatorPrincipalId');
      creator = creatorPrincipalId;
    } else {
      throw invalid('jobKey or creatorPrincipalId is required');
    }

    const deny = (reason, currentMode = null, detail = null) => {
      this.audit(scopeId, creator, 'scheduled_job.blocked', jobKey ?? creator, {
        reason,
        requiredMode: needMode,
        currentMode,
        ...(detail ? { detail } : {}),
      });
      return {
        allowed: false,
        reason,
        ...(detail ? { detail } : {}),
        scopeId,
        jobKey: jobKey ?? null,
        creatorPrincipalId: creator,
        requiredMode: needMode,
        currentMode,
      };
    };

    const state = this.principalState(creator);
    if (state.status === 'suspended') {
      return deny('creator_suspended', null);
    }

    const liveMode = this.isOwner(creator)
      ? 'admin'
      : (this.db.prepare('SELECT mode FROM scope_grants WHERE scope_id = ? AND principal_id = ?').get(scopeId, creator)?.mode || null);

    if (!liveMode) {
      return deny('creator_revoked', null);
    }
    if (MODE_RANK[liveMode] < MODE_RANK[needMode]) {
      return deny('insufficient_mode', liveMode);
    }
    if (state.bounded && MODE_RANK[needMode] >= MODE_RANK.rw) {
      return deny('insufficient_mode', liveMode, 'creator_bounded');
    }

    const t = this.now();
    if (job) {
      this.db.prepare('UPDATE scheduled_memory_jobs SET last_verified_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?')
        .run(t, t, job.id, scopeId);
    }

    return {
      allowed: true,
      reason: 'ok',
      scopeId,
      jobKey: jobKey ?? null,
      creatorPrincipalId: creator,
      requiredMode: needMode,
      currentMode: liveMode,
      verifiedAt: t,
    };
  },
};
