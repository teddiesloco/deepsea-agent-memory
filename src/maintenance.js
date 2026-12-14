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
export function startMaintenance(engine, { scopes, principalId, intervalMs, log }) {
  const emit = typeof log === 'function' ? log : null;
  let inflight = null;
  let stopped = false;
  const pass = async () => {
    for (const scopeId of scopes) {
      for (const [step, method] of [['consolidate', 'consolidateScope'], ['dream', 'dreamScope'], ['person_profiles', 'refreshPersonProfiles']]) {
        if (stopped) return;
        try {
          const res = await engine[method]({ scopeId, principalId });
          emit?.({ event: 'maintenance', scopeId, step, ok: res?.ok !== false, status: res?.status, reason: res?.reason });
        } catch (err) {
          emit?.({ event: 'maintenance', scopeId, step, ok: false, error: err?.message ?? String(err) });
        }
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
