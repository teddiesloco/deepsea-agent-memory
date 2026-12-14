// Fail-open Cross-Encoder reranking + protection of Vietnamese diacritics & identifiers + per-scope circuit breaker.
// Any network problem, 404 (sidecar only supports embed), timeout or open breaker fails open to the original order (ACLs are never loosened).
import { invalid, plainError } from '../errors.js';
import { hasDiacritics } from '../text.js';
import { accentExactRatio, extractIdentifiers } from './recall.js';

export const RERANK_MODES = Object.freeze(['off', 'auto', 'on']);

export const DEFAULT_RERANK_CONFIG = Object.freeze({
  mode: 'auto',
  topK: 24,
  timeoutMs: 1200,
  alphaRerank: 0.55,
  alphaBase: 0.45,
  accentGuardWeight: 0.12,
  identifierGuardWeight: 0.10,
  breakerThreshold: 4,
  breakerCooldownMs: 30_000,
  maxDocChars: 1600,
});

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function toStrictNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

function validateMode(mode) {
  if (!RERANK_MODES.includes(mode)) {
    throw invalid("mode must be 'off' | 'auto' | 'on'", { field: 'mode' });
  }
  return mode;
}

function validateUnit(v, field) {
  const n = toStrictNumber(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw invalid(`${field} must be in [0, 1]`, { field });
  }
  return n;
}

function validateBoundedInt(v, min, max, field) {
  const n = toStrictNumber(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalid(`${field} must be integer ${min}..${max}`, { field });
  }
  return n;
}

function applyConfigPatch(base, patch) {
  const next = { ...base };
  if (patch.mode !== undefined) next.mode = validateMode(patch.mode);
  if (patch.topK !== undefined) next.topK = validateBoundedInt(patch.topK, 1, 100, 'topK');
  if (patch.timeoutMs !== undefined) next.timeoutMs = validateBoundedInt(patch.timeoutMs, 50, 30_000, 'timeoutMs');
  if (patch.alphaRerank !== undefined) next.alphaRerank = validateUnit(patch.alphaRerank, 'alphaRerank');
  if (patch.alphaBase !== undefined) next.alphaBase = validateUnit(patch.alphaBase, 'alphaBase');
  if (next.alphaRerank + next.alphaBase <= 0) {
    throw invalid('alphaRerank + alphaBase must be greater than 0', { field: 'alphaRerank' });
  }
  if (patch.accentGuardWeight !== undefined) {
    next.accentGuardWeight = validateUnit(patch.accentGuardWeight, 'accentGuardWeight');
  }
  if (patch.identifierGuardWeight !== undefined) {
    next.identifierGuardWeight = validateUnit(patch.identifierGuardWeight, 'identifierGuardWeight');
  }
  if (patch.breakerThreshold !== undefined) {
    next.breakerThreshold = validateBoundedInt(patch.breakerThreshold, 1, 50, 'breakerThreshold');
  }
  if (patch.breakerCooldownMs !== undefined) {
    next.breakerCooldownMs = validateBoundedInt(patch.breakerCooldownMs, 1000, 600_000, 'breakerCooldownMs');
  }
  if (patch.maxDocChars !== undefined) {
    next.maxDocChars = validateBoundedInt(patch.maxDocChars, 100, 16_000, 'maxDocChars');
  }
  return next;
}

/**
 * Calibrates the cross-encoder score into the range [0, 1].
 * - Values already in [0, 1] (sigmoid probability from an ONNX sidecar): kept as-is (clamped to [0, 1]).
 * - Values outside [0, 1] (raw logits): apply the logistic sigmoid 1 / (1 + exp(-x)).
 * - Non-finite or wrong type: returns null.
 */
export function calibrateRerankScore(rawScore) {
  const n = toStrictNumber(rawScore);
  if (!Number.isFinite(n)) return null;
  if (n >= 0 && n <= 1) {
    return n === 0 ? 0 : Math.max(0, Math.min(1, n));
  }
  if (n > 700) return 1;
  if (n < -700) return 0;
  const sig = 1 / (1 + Math.exp(-n));
  return Math.max(0, Math.min(1, sig));
}

function candidateText(c) {
  return String(c?.r?.text ?? c?.text ?? '');
}

function candidateBaseScore(c) {
  const s = Number(c?.score);
  return Number.isFinite(s) && s > 0 ? s : 0;
}

function candidateTrust(c) {
  const t = Number(c?.r?.trust_level ?? c?.trust_level ?? c?.authority ?? 0);
  return Number.isFinite(t) ? t : 0;
}

function candidateCreatedAt(c) {
  const t = Number(c?.r?.created_at ?? c?.created_at ?? 0);
  return Number.isFinite(t) ? t : 0;
}

function candidateId(c, idx) {
  const raw = c?.r?.id ?? c?.id ?? c?.recordId;
  return raw !== undefined && raw !== null ? String(raw) : String(idx);
}


/**
 * Strips pure leading/trailing conversational polite wrappers (Vietnamese & English)
 * before sending the query to a search-trained Cross-Encoder (e.g. mMARCO),
 * without mutating the caller's query or altering lexical/diacritic/entity guards.
 */
export function cleanQueryForRerank(rawQuery) {
  const orig = String(rawQuery ?? '').trim();
  if (orig.length < 12) return orig;
  let s = orig;
  // Leading Vietnamese polite vocatives & question lead-ins
  s = s.replace(
    /^(?:(?:dạ|vâng|chào|alo|bạn|anh|chị|em|cô|chú)\s+)*(?:ơi|ạ|nhé|nha|với)(?:[\s,.:!-]+|$)/iu,
    ''
  );
  s = s.replace(
    /^(?:cho\s+(?:em|mình|tôi|anh|chị)\s+hỏi(?:\s+(?:xíu|chút|một\s+chút|nhờ|với))?[\s,.:!-]*)/iu,
    ''
  );
  s = s.replace(/^(?:bên\s+(?:mình|bạn|shop|anh|chị)\s+)/iu, '');
  // Trailing Vietnamese polite particles
  s = s.replace(
    /[\s,]*(?:vậy\s+ạ|vậy\s+(?:bạn|anh|chị|em|shop)|ạ|nhé|nhỉ|nha|vậy)\s*(\??)$/iu,
    '$1'
  );
  // Leading English conversational wrappers
  s = s.replace(
    /^(?:(?:hi|hello|hey|excuse\s+me|sorry)[,\s!]+)?(?:could|can|would)\s+you\s+(?:please\s+)?(?:tell|remind|let)\s+(?:me|us)\s+(?:know\s+)?/i,
    ''
  );
  s = s.replace(/^[\s,.:!-]+/, '').trim();
  return s.length >= 8 ? s : orig;
}

function truncateDoc(text, maxChars) {
  const s = String(text ?? '');
  return s.length <= maxChars ? s : s.slice(0, maxChars);
}

function normalizeIdentifiers(rawIds, query) {
  const source = Array.isArray(rawIds) && rawIds.length > 0
    ? rawIds
    : (typeof query === 'string' && query.trim() ? extractIdentifiers(query) : []);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const norm = item.trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Blends the cross-encoder score with the Phase-2 base score plus two Vietnamese safeguards (exact diacritics + identifiers).
 * Never mutates input candidate objects and keeps tie order deterministic.
 */
export function blendRerankScores(candidates, rerankResults, config = DEFAULT_RERANK_CONFIG, opts = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const cfg = { ...DEFAULT_RERANK_CONFIG, ...(config && typeof config === 'object' ? config : {}) };
  const query = typeof opts?.query === 'string'
    ? opts.query
    : (typeof config?.query === 'string' ? config.query : '');
  const queryIdentifiers = normalizeIdentifiers(
    opts?.queryIdentifiers ?? config?.queryIdentifiers,
    query,
  );

  const rerankByIdx = new Map();
  if (Array.isArray(rerankResults)) {
    for (const item of rerankResults) {
      if (!item || typeof item !== 'object') continue;
      const idx = item.index;
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) continue;
      const raw = item.relevance_score !== undefined ? item.relevance_score : item.score;
      const calibrated = calibrateRerankScore(raw);
      if (calibrated !== null) rerankByIdx.set(idx, calibrated);
    }
  }

  let maxBase = 0;
  let anyCandAccented = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const s = candidateBaseScore(candidates[i]);
    if (s > maxBase) maxBase = s;
    if (!anyCandAccented && hasDiacritics(candidateText(candidates[i]))) anyCandAccented = true;
  }
  // When an unaccented Vietnamese query is scored against accented documents, mMARCO cross-encoders
  // under-score unaccented queries relative to folded lexical/E5 recall; keep balanced base authority.
  const unaccentedViQuery = Boolean(query) && !hasDiacritics(query) && anyCandAccented;
  const effAlphaRerank = unaccentedViQuery ? Math.min(cfg.alphaRerank, 0.35) : cfg.alphaRerank;
  const effAlphaBase = unaccentedViQuery ? Math.max(cfg.alphaBase, 1 - effAlphaRerank) : cfg.alphaBase;

  const rrVals = [...rerankByIdx.values()].sort((a, b) => a - b);
  const maxRR = rrVals.length ? rrVals[rrVals.length - 1] : 0;
  const minRR = rrVals.length ? rrVals[0] : 0;
  const medianRR = rrVals.length ? rrVals[Math.floor((rrVals.length - 1) / 2)] : 0;
  // Local-cluster competitor baseline (#3 highest score) avoids multi-domain median distortion on unanswerable queries
  const clusterBaseRR = rrVals.length >= 3 ? rrVals[rrVals.length - 3] : medianRR;
  const sepRatio = rrVals.length >= 3 && maxRR >= 0.02 && maxRR > minRR + 0.01
    ? maxRR / Math.max(medianRR, 0.0015)
    : 1;
  const relConf = !unaccentedViQuery && sepRatio > 2.2
    ? Math.min(1, Math.max(0, (Math.log10(sepRatio) - 0.35) / 1.15))
    : 0;

  const wrapped = candidates.map((c, idx) => {
    const text = candidateText(c);
    const baseScore = candidateBaseScore(c);
    const baseNorm = maxBase > 0 ? Math.max(0, Math.min(1, baseScore / maxBase)) : 0;
    const calibrated = rerankByIdx.has(idx) ? rerankByIdx.get(idx) : null;
    const rerankNorm = calibrated !== null ? calibrated : 0;
    const relNorm = relConf > 0 && maxRR > minRR ? (rerankNorm - minRR) / (maxRR - minRR) : 0;
    const effRerankNorm = relConf > 0
      ? Math.min(1, rerankNorm + (1 - rerankNorm) * 0.52 * relNorm * relConf)
      : rerankNorm;
    const rerankContrast = calibrated !== null && rrVals.length >= 3
      ? round6(calibrated / Math.max(clusterBaseRR, 0.002))
      : null;

    const accExact = c?.accExact ?? (query ? accentExactRatio(text, query) : null);
    let accentGuard = 0;
    if (accExact && Number.isFinite(accExact.ratio) && accExact.ratio > 0) {
      accentGuard += cfg.accentGuardWeight * Math.min(1, accExact.ratio);
    }
    if (accExact && Number.isFinite(accExact.mismatchRatio) && accExact.mismatchRatio > 0) {
      accentGuard -= cfg.accentGuardWeight * Math.min(1, accExact.mismatchRatio);
    }

    let idGuard = 0;
    if (queryIdentifiers.length > 0) {
      const lowerText = text.toLowerCase();
      let hits = 0;
      for (const id of queryIdentifiers) {
        if (lowerText.includes(id)) hits += 1;
      }
      if (hits > 0) {
        idGuard = cfg.identifierGuardWeight * (hits / queryIdentifiers.length);
      }
    }

    const rawBlended = effAlphaRerank * effRerankNorm + effAlphaBase * baseNorm + accentGuard + idGuard;
    const blended = round6(Math.max(0.000001, rawBlended));

    return {
      out: {
        ...c,
        score: blended,
        rerankScore: calibrated,
        ...(rerankContrast !== null ? { rerankContrast } : {}),
      },
      score: blended,
      trust: candidateTrust(c),
      createdAt: candidateCreatedAt(c),
      id: candidateId(c, idx),
      idx,
    };
  });

  wrapped.sort((a, b) => (
    b.score - a.score
    || b.trust - a.trust
    || b.createdAt - a.createdAt
    || (a.id < b.id ? -1 : (a.id > b.id ? 1 : a.idx - b.idx))
  ));

  return wrapped.map((w) => w.out);
}

function validateRerankResults(results, expectedLen) {
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error('rerank_invalid_shape');
  }
  const seen = new Set();
  for (const item of results) {
    if (!item || typeof item !== 'object') throw new Error('rerank_invalid_shape');
    const idx = item.index;
    if (!Number.isInteger(idx) || idx < 0 || idx >= expectedLen || seen.has(idx)) {
      throw new Error('rerank_invalid_shape');
    }
    const raw = item.relevance_score !== undefined ? item.relevance_score : item.score;
    if (calibrateRerankScore(raw) === null) {
      throw new Error('rerank_invalid_shape');
    }
    seen.add(idx);
  }
  return results;
}

function is404Error(err) {
  if (!err) return false;
  if (err.status === 404 || err.statusCode === 404) return true;
  const msg = String(err.message ?? err);
  return /(?:^|[^\d])404(?:$|[^\d])/.test(msg);
}

function isTimeoutError(err) {
  if (!err) return false;
  return err.code === 'RERANK_TIMEOUT'
    || err.message === 'rerank_timeout'
    || err.name === 'AbortError'
    || err.name === 'TimeoutError';
}

function classifyErrorCode(err) {
  if (!err) return 'RERANK_ERROR';
  const msg = String(err.message ?? '');
  const statusMatch = msg.match(/\bstatus\s+(\d{3})\b/i);
  if (statusMatch) return `HTTP_${statusMatch[1]}`;
  if (Number.isInteger(err.status) && err.status >= 400) return `HTTP_${err.status}`;
  if (msg === 'rerank_invalid_shape' || msg === 'rerank shape mismatch') return 'INVALID_SHAPE';
  if (typeof err.code === 'string' && err.code) return err.code.slice(0, 40);
  return 'RERANK_ERROR';
}

function ensureInitialized(engine) {
  if (!engine._rerankConfig || !engine._rerankBreakers || !engine._rerankStats) {
    engine.initRerankState();
  }
}

export const rerankerMethods = {
  initRerankState(opts = {}) {
    let cfg = { ...DEFAULT_RERANK_CONFIG };
    const cfgPatch = opts.rerankConfig && typeof opts.rerankConfig === 'object'
      ? opts.rerankConfig
      : (opts.rerank && typeof opts.rerank === 'object' ? opts.rerank : null);
    if (cfgPatch) cfg = applyConfigPatch(cfg, cfgPatch);
    this._rerankConfig = cfg;
    this._rerankBreakers = new Map();
    this._rerankStats = {
      totalCalls: 0,
      totalApplied: 0,
      totalBypassed: 0,
      totalFailOpen: 0,
      total404: 0,
      totalTimeouts: 0,
      totalErrors: 0,
      lastOutcome: null,
      lastMs: 0,
    };
    this.rerankFn = typeof opts.rerank === 'function' ? opts.rerank : null;
  },

  rerankBreakerFor(scopeId) {
    ensureInitialized(this);
    const key = scopeId || '*';
    let b = this._rerankBreakers.get(key);
    if (!b) {
      b = {
        consecutiveFailures: 0,
        openedUntil: 0,
        totalCalls: 0,
        totalApplied: 0,
        totalFailOpen: 0,
        lastOutcome: null,
        lastErrorCode: null,
      };
      this._rerankBreakers.set(key, b);
    }
    return b;
  },

  /** System-wide Cross-Encoder reranker configuration (owner only). */
  setRerankConfig({
    principalId,
    mode,
    topK,
    timeoutMs,
    alphaRerank,
    alphaBase,
    accentGuardWeight,
    identifierGuardWeight,
    breakerThreshold,
    breakerCooldownMs,
    maxDocChars,
  } = {}) {
    if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'only owners update rerank config');
    }
    ensureInitialized(this);
    const next = applyConfigPatch(this._rerankConfig, {
      mode,
      topK,
      timeoutMs,
      alphaRerank,
      alphaBase,
      accentGuardWeight,
      identifierGuardWeight,
      breakerThreshold,
      breakerCooldownMs,
      maxDocChars,
    });
    this._rerankConfig = next;
    this.audit('*', principalId, 'rerank.config', null, { ...next });
    return { ...next };
  },

  /** Breaker state & Cross-Encoder configuration (ACL checked per scope or owner). */
  rerankStatus({ scopeId, principalId } = {}) {
    if (scopeId) this.acl(principalId, scopeId, 'r');
    else if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'scopeId or owner principal required');
    }
    ensureInitialized(this);
    const cfg = this._rerankConfig;
    const now = typeof this.now === 'function' ? this.now() : Date.now();
    const b = scopeId ? this.rerankBreakerFor(scopeId) : (() => {
      const agg = {
        consecutiveFailures: 0,
        openedUntil: 0,
        totalCalls: 0,
        totalApplied: 0,
        totalFailOpen: 0,
        lastOutcome: this._rerankStats.lastOutcome,
        lastErrorCode: null,
      };
      for (const cur of this._rerankBreakers.values()) {
        agg.consecutiveFailures = Math.max(agg.consecutiveFailures, cur.consecutiveFailures);
        if (cur.openedUntil >= agg.openedUntil && cur.openedUntil > 0) {
          agg.openedUntil = cur.openedUntil;
          if (cur.lastErrorCode) agg.lastErrorCode = cur.lastErrorCode;
        }
        agg.totalCalls += cur.totalCalls;
        agg.totalApplied += cur.totalApplied;
        agg.totalFailOpen += cur.totalFailOpen;
        if (!agg.lastErrorCode && cur.lastErrorCode) agg.lastErrorCode = cur.lastErrorCode;
      }
      return agg;
    })();

    const hasCallable = Boolean(this.rerankFn || typeof this.encoder?.rerank === 'function');
    const encoderCapable = hasCallable && (Boolean(this.rerankFn) || this.encoder?.supportsRerank !== false);
    const effectiveUsable = cfg.mode === 'on' ? hasCallable : encoderCapable;
    const breakerOpen = b.openedUntil > now;

    let state;
    if (cfg.mode === 'off') state = 'off';
    else if (breakerOpen) state = 'degraded';
    else if (!effectiveUsable) state = 'unavailable';
    else state = 'ready';

    return {
      state,
      config: { ...cfg },
      encoderCapable,
      breaker: {
        state: breakerOpen ? 'open' : 'closed',
        consecutiveFailures: b.consecutiveFailures,
        openedUntil: breakerOpen ? b.openedUntil : null,
        totalCalls: b.totalCalls,
        totalApplied: b.totalApplied,
        totalFailOpen: b.totalFailOpen,
        lastOutcome: b.lastOutcome,
        lastErrorCode: b.lastErrorCode,
      },
    };
  },

  /**
   * Reranks the top-K Phase-2 candidates with the Cross-Encoder, with a time fence and a fail-open breaker.
   * Must never throw in a way that interrupts the recall flow.
   */
  async evaluateCrossEncoderRerank({
    scopeId,
    query,
    candidates,
    queryIdentifiers = [],
    now = (typeof this.now === 'function' ? this.now() : Date.now()),
  } = {}) {
    ensureInitialized(this);
    const cfg = this._rerankConfig;
    const list = Array.isArray(candidates) ? candidates : [];

    // 1. 0 ms shortcut when disabled, too few candidates, or no usable reranker
    if (cfg.mode === 'off') {
      this._rerankStats.totalBypassed += 1;
      this._rerankStats.lastOutcome = 'bypassed_off';
      this._rerankStats.lastMs = 0;
      return {
        candidates: list,
        telemetry: { outcome: 'bypassed_off', breaker: 'closed', ms: 0, evaluated: 0 },
      };
    }

    if (list.length <= 1) {
      this._rerankStats.totalBypassed += 1;
      this._rerankStats.lastOutcome = 'bypassed_insufficient';
      this._rerankStats.lastMs = 0;
      return {
        candidates: list,
        telemetry: { outcome: 'bypassed_insufficient', breaker: 'closed', ms: 0, evaluated: 0 },
      };
    }

    const hasCallable = Boolean(this.rerankFn || typeof this.encoder?.rerank === 'function');
    if (!hasCallable) {
      this._rerankStats.totalBypassed += 1;
      this._rerankStats.lastOutcome = 'bypassed_no_reranker';
      this._rerankStats.lastMs = 0;
      return {
        candidates: list,
        telemetry: { outcome: 'bypassed_no_reranker', breaker: 'closed', ms: 0, evaluated: 0 },
      };
    }

    // 2. Per-scope breaker: open → fail-open immediately in 0 ms (checked before the supportsRerank flag so fail_open_breaker is reported correctly during cooldown)
    const b = this.rerankBreakerFor(scopeId);
    if (b.openedUntil > now) {
      b.totalCalls += 1;
      b.totalFailOpen += 1;
      b.lastOutcome = 'fail_open_breaker';
      this._rerankStats.totalCalls += 1;
      this._rerankStats.totalFailOpen += 1;
      this._rerankStats.lastOutcome = 'fail_open_breaker';
      this._rerankStats.lastMs = 0;
      return {
        candidates: list,
        telemetry: { outcome: 'fail_open_breaker', breaker: 'open', ms: 0, evaluated: 0 },
      };
    }

    if (cfg.mode === 'auto' && !this.rerankFn && this.encoder?.supportsRerank === false) {
      this._rerankStats.totalBypassed += 1;
      this._rerankStats.lastOutcome = 'bypassed_unsupported';
      this._rerankStats.lastMs = 0;
      return {
        candidates: list,
        telemetry: { outcome: 'bypassed_unsupported', breaker: 'closed', ms: 0, evaluated: 0 },
      };
    }

    // 3. Cut head/tail by topK, trim text to <= maxDocChars and run with a time bound
    const head = list.slice(0, cfg.topK);
    const tail = list.slice(cfg.topK);
    const docs = head.map((c) => truncateDoc(candidateText(c), cfg.maxDocChars));
    const started = Date.now();
    let timer = null;

    try {
      const rerankQuery = this.rerankFn ? query : cleanQueryForRerank(query);
      const callPromise = Promise.resolve().then(() => (
        this.rerankFn
          ? this.rerankFn(rerankQuery, docs, { scopeId, timeoutMs: cfg.timeoutMs })
          : this.encoder.rerank(rerankQuery, docs)
      ));
      // Prevent UnhandledPromiseRejection if the timeout wins before the network call finishes
      callPromise.catch(() => null);

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('rerank_timeout');
          timeoutErr.code = 'RERANK_TIMEOUT';
          reject(timeoutErr);
        }, cfg.timeoutMs);
        timer.unref?.();
      });

      const rawResults = await Promise.race([callPromise, timeoutPromise]);
      const validated = validateRerankResults(rawResults, head.length);

      const effectiveIds = normalizeIdentifiers(queryIdentifiers, query);
      const rerankedHead = blendRerankScores(head, validated, cfg, {
        queryIdentifiers: effectiveIds,
        query,
      });
      const merged = tail.length ? [...rerankedHead, ...tail] : rerankedHead;
      const ms = Math.max(0, Date.now() - started);

      b.consecutiveFailures = 0;
      b.openedUntil = 0;
      b.totalCalls += 1;
      b.totalApplied += 1;
      b.lastOutcome = 'applied';
      b.lastErrorCode = null;

      this._rerankStats.totalCalls += 1;
      this._rerankStats.totalApplied += 1;
      this._rerankStats.lastOutcome = 'applied';
      this._rerankStats.lastMs = ms;

      return {
        candidates: merged,
        telemetry: { outcome: 'applied', evaluated: head.length, ms, breaker: 'closed' },
      };
    } catch (err) {
      const ms = Math.max(0, Date.now() - started);
      b.totalCalls += 1;
      b.consecutiveFailures += 1;
      b.totalFailOpen += 1;
      this._rerankStats.totalCalls += 1;
      this._rerankStats.totalFailOpen += 1;
      this._rerankStats.lastMs = ms;

      if (is404Error(err)) {
        b.openedUntil = now + cfg.breakerCooldownMs;
        b.lastOutcome = 'fail_open_404';
        b.lastErrorCode = 'HTTP_404';
        this._rerankStats.total404 += 1;
        this._rerankStats.lastOutcome = 'fail_open_404';
        return {
          candidates: list,
          telemetry: { outcome: 'fail_open_404', breaker: 'open', ms, evaluated: head.length },
        };
      }

      const timedOut = isTimeoutError(err);
      const outcome = timedOut ? 'fail_open_timeout' : 'fail_open_error';
      let breakerState = 'closed';
      if (b.consecutiveFailures >= cfg.breakerThreshold) {
        b.openedUntil = now + cfg.breakerCooldownMs;
        breakerState = 'open';
      }
      b.lastOutcome = outcome;
      b.lastErrorCode = timedOut ? 'TIMEOUT' : classifyErrorCode(err);

      if (timedOut) this._rerankStats.totalTimeouts += 1;
      else this._rerankStats.totalErrors += 1;
      this._rerankStats.lastOutcome = outcome;

      return {
        candidates: list,
        telemetry: { outcome, breaker: breakerState, ms, evaluated: head.length },
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
};
