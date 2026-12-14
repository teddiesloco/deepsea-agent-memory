// Asymmetric read-side memory admission gate + fail-open circuit breaker + per-scope overrides that can only tighten.
// Asymmetric principle: a candidate is dropped only when usefulness score < threshold AND confidence >= trust threshold;
// every uncertain case, timeout or open breaker fails open to the original recall set (ACLs are never loosened).
import { invalid, memoryError, plainError } from '../errors.js';
import { clampLimit } from '../util.js';

export const ADMISSION_MODES = Object.freeze(['off', 'shadow', 'gate']);
const MODE_ORDER = Object.freeze({ off: 0, shadow: 1, gate: 2 });
const DECISION_LOG_CAP = 200;

export const DEFAULT_ADMISSION_CONFIG = Object.freeze({
  enabled: false,
  mode: 'off',
  admitThreshold: 0.5,
  minConfidence: 0.5,
  timeoutMs: 1500,
  maxCandidates: 10,
  breakerThreshold: 5,
  breakerCooldownMs: 30_000,
});

function validateMode(mode) {
  if (!ADMISSION_MODES.includes(mode)) throw invalid("mode must be 'off' | 'shadow' | 'gate'", { field: 'mode' });
  return mode;
}

function validateUnit(v, field) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw invalid(`${field} must be in [0, 1]`, { field });
  return n;
}

function validateBoundedInt(v, min, max, field) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw invalid(`${field} must be integer ${min}..${max}`, { field });
  return n;
}

/**
 * Built-in deterministic evaluator (0 LLM, 0 network) based on coverage, entity matches and the aggregate score.
 * Only flags high confidence (>= 0.5) when the evidence is genuinely clear (very strong or very weak).
 */
export function defaultAdmissionEvaluator({ candidates }) {
  return candidates.map((c) => {
    const score = Math.max(0, Math.min(1, Number(c.score || 0)));
    const cov = Math.max(0, Math.min(1, Number(c.cov || 0)));
    const entity = Math.max(0, Math.min(1, Number(c.arms?.entity || 0)));
    const usefulness = Math.max(0, Math.min(1, 0.55 * score + 0.30 * cov + 0.15 * entity));
    const confidence = usefulness <= 0.20 || usefulness >= 0.70 ? 0.85 : 0.35;
    return { recordId: c.r.id, score: round6(usefulness), confidence };
  });
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

/** Computes the effective configuration of a scope: a child scope can only tighten (never looser). */
export function resolveEffectiveAdmission(instanceCfg, overrideCfg) {
  if (!overrideCfg) return { ...instanceCfg };
  const enabled = Boolean(instanceCfg.enabled && (overrideCfg.enabled !== undefined ? overrideCfg.enabled : true));
  const mode = MODE_ORDER[overrideCfg.mode ?? instanceCfg.mode] <= MODE_ORDER[instanceCfg.mode]
    ? (overrideCfg.mode ?? instanceCfg.mode)
    : instanceCfg.mode;
  const admitThreshold = Math.max(instanceCfg.admitThreshold, overrideCfg.admitThreshold ?? instanceCfg.admitThreshold);
  const minConfidence = Math.max(instanceCfg.minConfidence, overrideCfg.minConfidence ?? instanceCfg.minConfidence);
  const timeoutMs = Math.min(instanceCfg.timeoutMs, overrideCfg.timeoutMs ?? instanceCfg.timeoutMs);
  const maxCandidates = Math.min(instanceCfg.maxCandidates, overrideCfg.maxCandidates ?? instanceCfg.maxCandidates);
  return {
    ...instanceCfg,
    enabled,
    mode: enabled ? mode : 'off',
    admitThreshold,
    minConfidence,
    timeoutMs,
    maxCandidates,
  };
}

export const admissionMethods = {
  initAdmissionState(opts = {}) {
    this._admissionConfig = { ...DEFAULT_ADMISSION_CONFIG };
    if (opts.admission && typeof opts.admission === 'object') {
      Object.assign(this._admissionConfig, opts.admission);
    }
    this._admissionOverrides = new Map();
    this._admissionDecisions = [];
    this._admissionBreakers = new Map();
    this.admissionEvaluator = typeof opts.admissionEvaluator === 'function' ? opts.admissionEvaluator : defaultAdmissionEvaluator;
  },

  breakerFor(scopeId) {
    const key = scopeId || '*';
    let b = this._admissionBreakers.get(key);
    if (!b) {
      b = { consecutiveFailures: 0, openedUntil: 0, totalEvaluations: 0, totalRejected: 0, totalFailOpen: 0 };
      this._admissionBreakers.set(key, b);
    }
    return b;
  },

  /** System-wide admission gate configuration (owner only). */
  setAdmissionConfig({ principalId, enabled, mode, admitThreshold, minConfidence, timeoutMs, maxCandidates, breakerThreshold, breakerCooldownMs } = {}) {
    if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only owners update instance admission config');
    const next = { ...this._admissionConfig };
    if (enabled !== undefined) next.enabled = Boolean(enabled);
    if (mode !== undefined) {
      next.mode = validateMode(mode);
      if (next.mode !== 'off' && enabled === undefined) next.enabled = true;
    }
    if (admitThreshold !== undefined) next.admitThreshold = validateUnit(admitThreshold, 'admitThreshold');
    if (minConfidence !== undefined) next.minConfidence = validateUnit(minConfidence, 'minConfidence');
    if (timeoutMs !== undefined) next.timeoutMs = validateBoundedInt(timeoutMs, 50, 5000, 'timeoutMs');
    if (maxCandidates !== undefined) next.maxCandidates = validateBoundedInt(maxCandidates, 1, 50, 'maxCandidates');
    if (breakerThreshold !== undefined) next.breakerThreshold = validateBoundedInt(breakerThreshold, 1, 50, 'breakerThreshold');
    if (breakerCooldownMs !== undefined) next.breakerCooldownMs = validateBoundedInt(breakerCooldownMs, 1000, 600_000, 'breakerCooldownMs');
    this._admissionConfig = next;
    this.audit('*', principalId, 'admission.config', null, { enabled: next.enabled, mode: next.mode, admitThreshold: next.admitThreshold, minConfidence: next.minConfidence });
    return { ...next };
  },

  /** Scope-level override: rejected if it tries to loosen the system-wide policy. */
  setScopeAdmissionOverride({ scopeId, principalId, enabled, mode, admitThreshold, minConfidence, timeoutMs, maxCandidates } = {}) {
    this.acl(principalId, scopeId, 'admin');
    const inst = this._admissionConfig;
    const patch = {};
    if (enabled !== undefined) {
      if (Boolean(enabled) && !inst.enabled) {
        throw memoryError(9, 'scope override cannot enable admission while instance admission is off', { field: 'enabled' });
      }
      patch.enabled = Boolean(enabled);
    }
    if (mode !== undefined) {
      validateMode(mode);
      if (MODE_ORDER[mode] > MODE_ORDER[inst.mode]) {
        throw memoryError(9, 'scope override cannot use a looser mode than instance config', { field: 'mode', instance: inst.mode, requested: mode });
      }
      patch.mode = mode;
    }
    if (admitThreshold !== undefined) {
      const val = validateUnit(admitThreshold, 'admitThreshold');
      if (val < inst.admitThreshold) {
        throw memoryError(9, 'scope admitThreshold cannot be lower than instance floor', { field: 'admitThreshold', instance: inst.admitThreshold, requested: val });
      }
      patch.admitThreshold = val;
    }
    if (minConfidence !== undefined) {
      const val = validateUnit(minConfidence, 'minConfidence');
      if (val < inst.minConfidence) {
        throw memoryError(9, 'scope minConfidence cannot be lower than instance floor', { field: 'minConfidence', instance: inst.minConfidence, requested: val });
      }
      patch.minConfidence = val;
    }
    if (timeoutMs !== undefined) {
      const val = validateBoundedInt(timeoutMs, 50, 5000, 'timeoutMs');
      if (val > inst.timeoutMs) {
        throw memoryError(9, 'scope timeoutMs cannot exceed instance limit', { field: 'timeoutMs', instance: inst.timeoutMs, requested: val });
      }
      patch.timeoutMs = val;
    }
    if (maxCandidates !== undefined) {
      const val = validateBoundedInt(maxCandidates, 1, 50, 'maxCandidates');
      if (val > inst.maxCandidates) {
        throw memoryError(9, 'scope maxCandidates cannot exceed instance limit', { field: 'maxCandidates', instance: inst.maxCandidates, requested: val });
      }
      patch.maxCandidates = val;
    }
    const merged = { ...(this._admissionOverrides.get(scopeId) || {}), ...patch };
    this._admissionOverrides.set(scopeId, merged);
    this.audit(scopeId, principalId, 'admission.override', scopeId, merged);
    return {
      scopeId,
      instance: { ...inst },
      override: { ...merged },
      effective: resolveEffectiveAdmission(inst, merged),
    };
  },

  admissionStatus({ scopeId, principalId } = {}) {
    if (scopeId) this.acl(principalId, scopeId, 'r');
    else if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'scopeId or owner principal required');
    const now = this.now();
    const b = scopeId ? this.breakerFor(scopeId) : (() => {
      const agg = { consecutiveFailures: 0, openedUntil: 0, totalEvaluations: 0, totalRejected: 0, totalFailOpen: 0 };
      for (const cur of this._admissionBreakers.values()) {
        agg.consecutiveFailures = Math.max(agg.consecutiveFailures, cur.consecutiveFailures);
        agg.openedUntil = Math.max(agg.openedUntil, cur.openedUntil);
        agg.totalEvaluations += cur.totalEvaluations;
        agg.totalRejected += cur.totalRejected;
        agg.totalFailOpen += cur.totalFailOpen;
      }
      return agg;
    })();
    const override = scopeId ? (this._admissionOverrides.get(scopeId) || null) : null;
    const effective = resolveEffectiveAdmission(this._admissionConfig, override);
    const breakerOpen = b.openedUntil > now;
    return {
      state: !effective.enabled || effective.mode === 'off' ? 'off' : (breakerOpen ? 'degraded' : 'ok'),
      instance: { ...this._admissionConfig },
      override,
      effective,
      breaker: {
        state: breakerOpen ? 'open' : 'closed',
        consecutiveFailures: b.consecutiveFailures,
        openedUntil: breakerOpen ? b.openedUntil : null,
        totalEvaluations: b.totalEvaluations,
        totalRejected: b.totalRejected,
        totalFailOpen: b.totalFailOpen,
      },
    };
  },

  /** Most recent decisions (does not contain the memory text itself). */
  listAdmissionDecisions({ scopeId, principalId, limit = 25 } = {}) {
    this.acl(principalId, scopeId, 'r');
    const cap = clampLimit(limit, 25);
    const items = [];
    for (let i = this._admissionDecisions.length - 1; i >= 0 && items.length < cap; i -= 1) {
      if (this._admissionDecisions[i].scopeId === scopeId) items.push(this._admissionDecisions[i]);
    }
    return { items };
  },

  recordAdmissionDecision(entry) {
    this._admissionDecisions.push(entry);
    if (this._admissionDecisions.length > DECISION_LOG_CAP) {
      this._admissionDecisions.splice(0, this._admissionDecisions.length - DECISION_LOG_CAP);
    }
  },

  /**
   * Runs the asymmetric evaluation step over ranked candidates.
   * Never throws in a way that breaks a recall turn: timeout or error → fail-open + breaker update.
   */
  async evaluateRecallAdmission({ scopeId, query, candidates, now = this.now() }) {
    const policy = resolveEffectiveAdmission(this._admissionConfig, this._admissionOverrides.get(scopeId));
    if (!policy.enabled || policy.mode === 'off' || !candidates.length) {
      return { candidates, telemetry: { mode: 'off', evaluated: 0, admitted: candidates.length, rejected: 0, outcome: 'bypassed', breaker: 'closed' } };
    }
    const b = this.breakerFor(scopeId);
    if (b.openedUntil > now) {
      b.totalFailOpen += 1;
      const entry = { scopeId, at: now, mode: policy.mode, evaluated: 0, admitted: candidates.length, rejected: 0, outcome: 'fail_open_breaker', ms: 0 };
      this.recordAdmissionDecision(entry);
      return { candidates, telemetry: { ...entry, breaker: 'open' } };
    }

    const head = candidates.slice(0, policy.maxCandidates);
    const tail = candidates.slice(policy.maxCandidates);
    const started = Date.now();
    let timer = null;
    try {
      const verdictPromise = Promise.resolve(this.admissionEvaluator({ scopeId, query, candidates: head, policy }));
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('admission_timeout')), policy.timeoutMs);
        timer.unref?.();
      });
      const verdicts = await Promise.race([verdictPromise, timeoutPromise]);
      if (!Array.isArray(verdicts) || verdicts.length !== head.length) {
        throw new Error('admission_invalid_shape');
      }
      b.consecutiveFailures = 0;
      b.totalEvaluations += 1;

      const admittedHead = [];
      let rejectedCount = 0;
      for (let i = 0; i < head.length; i += 1) {
        const v = verdicts[i] || {};
        const score = Number(v.score);
        const confidence = Number(v.confidence);
        const confidentLow = Number.isFinite(score) && Number.isFinite(confidence)
          && score < policy.admitThreshold && confidence >= policy.minConfidence;
        if (confidentLow) rejectedCount += 1;
        else admittedHead.push(head[i]);
      }

      const finalList = policy.mode === 'gate' ? [...admittedHead, ...tail] : candidates;
      if (policy.mode === 'gate') b.totalRejected += rejectedCount;
      const entry = {
        scopeId,
        at: now,
        mode: policy.mode,
        evaluated: head.length,
        admitted: policy.mode === 'gate' ? admittedHead.length : head.length,
        rejected: rejectedCount,
        outcome: policy.mode === 'shadow' ? 'shadow_observed' : (rejectedCount > 0 ? 'gated' : 'admitted_all'),
        ms: Date.now() - started,
      };
      this.recordAdmissionDecision(entry);
      return { candidates: finalList, telemetry: { ...entry, breaker: 'closed' } };
    } catch (err) {
      b.consecutiveFailures += 1;
      b.totalFailOpen += 1;
      let breakerState = 'closed';
      if (b.consecutiveFailures >= policy.breakerThreshold) {
        b.openedUntil = now + policy.breakerCooldownMs;
        breakerState = 'open';
      }
      const entry = {
        scopeId,
        at: now,
        mode: policy.mode,
        evaluated: head.length,
        admitted: candidates.length,
        rejected: 0,
        outcome: err?.message === 'admission_timeout' ? 'fail_open_timeout' : 'fail_open_error',
        ms: Date.now() - started,
      };
      this.recordAdmissionDecision(entry);
      return { candidates, telemetry: { ...entry, breaker: breakerState } };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
};
