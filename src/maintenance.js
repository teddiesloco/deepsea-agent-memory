// Env-driven feature flags and the scheduled consolidation + dreaming pass for `deepsea serve`.
import { ADMISSION_MODES } from './features/admission.js';
import { ASSOCIATIVE_MODES } from './features/episodic.js';
import { PERSON_PROFILE_POLICIES } from './features/persons.js';

const MIN_MAINTENANCE_INTERVAL_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647; // setInterval clamps larger delays to 1 ms

function modeFromEnv(env, name, allowed) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return null;
  const mode = String(raw).trim().toLowerCase();
  if (!allowed.includes(mode)) throw new Error(`${name} must be one of ${allowed.join('|')} (got '${raw}')`);
  return mode;
}

/** Engine options derived from env; unset variables leave the engine defaults untouched. */
export function featureConfigFromEnv(env = process.env) {
  const out = {};
  const admission = modeFromEnv(env, 'DEEPSEA_ADMISSION_MODE', ADMISSION_MODES);
  if (admission) out.admission = { enabled: admission !== 'off', mode: admission };
  const associative = modeFromEnv(env, 'DEEPSEA_ASSOCIATIVE_MODE', ASSOCIATIVE_MODES);
  if (associative) out.associativeConfig = { enabled: associative !== 'off', mode: associative };
  const personProfiles = modeFromEnv(env, 'DEEPSEA_PERSON_PROFILES', PERSON_PROFILE_POLICIES);
  if (personProfiles) out.personProfilePolicy = personProfiles;
  return out;
}

/** 0 = queue done-row GC disabled; default 7 days. */
export function gcDoneTtlDaysFromEnv(env = process.env) {
  const raw = env.DEEPSEA_GC_DONE_TTL_DAYS;
  if (raw === undefined || String(raw).trim() === '') return 7;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 0 || n > 3650) {
    throw new Error(`DEEPSEA_GC_DONE_TTL_DAYS must be an integer in 0..3650 (got '${raw}')`);
  }
  return n;
}

/** 0 = scheduled maintenance disabled. */
export function maintenanceIntervalFromEnv(env = process.env) {
  const raw = env.DEEPSEA_MAINTENANCE_INTERVAL_MS;
  if (raw === undefined || String(raw).trim() === '' || String(raw).trim() === '0') return 0;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < MIN_MAINTENANCE_INTERVAL_MS || n > MAX_TIMER_MS) {
    throw new Error(`DEEPSEA_MAINTENANCE_INTERVAL_MS must be 0 (disabled) or an integer in ${MIN_MAINTENANCE_INTERVAL_MS}..${MAX_TIMER_MS} (got '${raw}')`);
  }
  return n;
}

/**
 * Every `intervalMs`, run consolidateScope, dreamScope then refreshPersonProfiles for each scope, sequentially.
 * A failing step is logged and never stops the remaining steps or scopes; overlapping passes are skipped.
 * `stop()` cancels the timer and resolves once any in-flight pass has finished.
 */
function shouldWarmVectorScope(engine, scopeId, prewarmSet, model) {
  if (prewarmSet.size === 0) return false;
  if (prewarmSet.has(scopeId)) return true;
  if (!prewarmSet.has('auto')) return false;
  if (!engine.db || typeof engine.db.prepare !== 'function') return true;
  try {
    const rows = engine.db.prepare(
      'SELECT scope_id FROM vectors WHERE invalid_at IS NULL AND model = ? GROUP BY scope_id ORDER BY COUNT(*) DESC LIMIT 8'
    ).all(model);
    return rows.some((r) => r.scope_id === scopeId);
  } catch {
    return false;
  }
}

export function startMaintenance(engine, { scopes, principalId, intervalMs, log, prewarmScopes = [], gcDoneTtlDays = 0 }) {
  const emit = typeof log === 'function' ? log : null;
  const prewarmSet = new Set(
    Array.isArray(prewarmScopes)
      ? prewarmScopes.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
  );
  let inflight = null;
  let stopped = false;
  const pass = async () => {
    for (const scopeId of scopes) {
      let mutated = false;
      for (const [step, method] of [['consolidate', 'consolidateScope'], ['dream', 'dreamScope'], ['person_profiles', 'refreshPersonProfiles']]) {
        if (stopped) return;
        try {
          const res = await engine[method]({ scopeId, principalId });
          if ((step === 'consolidate' || step === 'dream') && res?.status === 'promoted' && !res?.reused) {
            mutated = true;
          }
          emit?.({ event: 'maintenance', scopeId, step, ok: res?.ok !== false, status: res?.status, reason: res?.reason });
        } catch (err) {
          emit?.({ event: 'maintenance', scopeId, step, ok: false, error: err?.message ?? String(err) });
        }
      }
      if (stopped || !mutated) continue;
      if (typeof engine.warmIslandStats === 'function') {
        const t0 = Date.now();
        try {
          engine.warmIslandStats(scopeId);
          emit?.({ event: 'maintenance_warm', scopeId, step: 'islands', ok: true, ms: Date.now() - t0 });
        } catch (err) {
          emit?.({ event: 'maintenance_warm', scopeId, step: 'islands', ok: false, error: err?.message ?? String(err), ms: Date.now() - t0 });
        }
      }
      const model = engine.encoder?.model || null;
      if (!stopped && typeof engine.vectorIndexAsync === 'function' && model && shouldWarmVectorScope(engine, scopeId, prewarmSet, model)) {
        const t0 = Date.now();
        try {
          if (typeof engine.drainQueue === 'function') {
            await engine.drainQueue({ scopeId, batch: 20 });
          }
          if (stopped) return;
          const idx = await engine.vectorIndexAsync(scopeId, model);
          emit?.({ event: 'maintenance_warm', scopeId, step: 'vectors', ok: true, mode: idx?.mode ?? 'none', ms: Date.now() - t0 });
        } catch (err) {
          emit?.({ event: 'maintenance_warm', scopeId, step: 'vectors', ok: false, error: err?.message ?? String(err), ms: Date.now() - t0 });
        }
      }
    }
    if (!stopped && gcDoneTtlDays > 0 && typeof engine.gcDoneJobs === 'function') {
      const t0 = Date.now();
      try {
        const gcRes = await engine.gcDoneJobs({ ttlDays: gcDoneTtlDays, batchSize: 1000, maxBatches: 20, pauseMs: 25 });
        const totalDeleted = (gcRes.deleted?.embedding_retry_queue || 0) + (gcRes.deleted?.memory_queue || 0);
        if (totalDeleted > 0 || gcRes.busy) {
          emit?.({ event: 'maintenance_gc', ok: true, deleted: gcRes.deleted, batches: gcRes.batches, busy: gcRes.busy, ms: Date.now() - t0 });
        }
      } catch (err) {
        emit?.({ event: 'maintenance_gc', ok: false, error: err?.message ?? String(err), ms: Date.now() - t0 });
      }
    }
  };
  const timer = setInterval(() => {
    if (inflight || stopped) return;
    inflight = pass().finally(() => { inflight = null; });
  }, intervalMs);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      return inflight ?? Promise.resolve();
    },
  };
}
