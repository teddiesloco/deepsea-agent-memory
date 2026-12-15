// HTTP-backed engine adapter for the MCP stdio bridge (bin/deepsea-http-mcp.mjs): forwards tool calls to a live `deepsea serve`.
import { MemoryError, plainError } from './errors.js';

const INTERNAL_KEYS = new Set(['principalId', 'session', 'system', 'deviceLocal', 'now']);
const isPrimitive = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

/** Drops server-internal keys and undefined values; fills the default scope when none is given. */
export function stripInternal(args, defaultScope = '') {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (INTERNAL_KEYS.has(k)) continue;
    if (v !== undefined) out[k] = v;
  }
  if (!out.scopeId && !out.scopeIds && defaultScope) out.scopeId = defaultScope;
  return out;
}

/**
 * Query-string form of GET arguments. Primitives stay plain, arrays of primitives stay comma-separated
 * (the server accepts both), and objects or arrays holding objects travel as JSON: String() would corrupt them into "[object Object]".
 */
export function encodeQuery(args) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) qs.set(k, v.every(isPrimitive) ? v.join(',') : JSON.stringify(v));
    else if (typeof v === 'object') qs.set(k, JSON.stringify(v));
    else qs.set(k, String(v));
  }
  return qs.toString();
}

export function createHttpEngineAdapter({ baseUrl, getToken, defaultScope = '', timeoutMs = 30_000, fetchImpl = fetch }) {
  async function httpCall(method, path, args = {}) {
    const token = getToken();
    if (!token) throw plainError('UNAUTHORIZED', 'deepsea bearer token not configured');
    const clean = stripInternal(args, defaultScope);
    let url = `${baseUrl}/api/deepsea${path}`;
    const headers = { authorization: `Bearer ${token}` };
    let body;
    if (method === 'GET') {
      const qStr = encodeQuery(clean);
      if (qStr) url += `?${qStr}`;
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(clean);
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method, headers, body, redirect: 'error', signal: ac.signal });
      const text = await res.text();
      let parsed;
      try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text.slice(0, 300) }; }
      if (!res.ok) {
        const code = typeof parsed?.code === 'string' && parsed.code ? parsed.code : `HTTP_${res.status}`;
        const name = typeof parsed?.name === 'string' && parsed.name ? parsed.name : code;
        const message = typeof parsed?.message === 'string' && parsed.message ? parsed.message : `deepsea HTTP ${res.status}`;
        const retryable = typeof parsed?.retryable === 'boolean' ? parsed.retryable : (res.status === 429 || res.status >= 500);
        throw new MemoryError({ code, name, status: res.status, retryable, message, details: parsed?.details });
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ingestSource: (a) => httpCall('POST', '/sources/ingest', a),
    recall: (a) => httpCall('POST', '/recall', a),
    ask: (a) => httpCall('POST', '/ask', a),
    recordLesson: (a) => httpCall('POST', '/lessons/record', a),
    listLessons: (a) => httpCall('GET', '/lessons/list', a),
    recordLessonOutcome: (a) => httpCall('POST', '/lessons/outcome', a),
    traceProvenance: (a) => httpCall('GET', '/provenance/trace', a),
    retractSource: (a) => httpCall('POST', '/sources/retract', a),
    appendSource: (a) => httpCall('POST', '/sources/append', a),
    openEvidence: (a) => httpCall('GET', '/evidence/open', a),
    recallMultiScope: (a) => httpCall('POST', '/recall/multi', a),
    consolidateScope: (a) => httpCall('POST', '/consolidate', a),
    reflect: (a) => httpCall('POST', '/reflect', a),
    compileMentalModel: (a) => httpCall('POST', '/mental-models/compile', a),
    getMentalModel: (a) => httpCall('GET', '/mental-models/get', a),
    listMentalModels: (a) => httpCall('GET', '/mental-models/list', a),
    recallLayered: (a) => httpCall('POST', '/recall/layered', a),
    browseHierarchy: (a) => httpCall('GET', '/hierarchy/browse', a),
    drillDownSource: (a) => httpCall('GET', '/hierarchy/drill', a),
    recordFact: (a) => httpCall('POST', '/vault/fact', a),
    writeVaultRecord: (a) => httpCall('POST', '/vault/record', a),
    packVaultContext: (a) => httpCall('POST', '/vault/pack', a),
    runChatBatchDistill: (a) => httpCall('POST', '/distill/run', a),
    queryEntitiesAsOf: (a) => httpCall('GET', '/kg/as-of', a),
    ingestMedia: (a) => httpCall('POST', '/media/ingest', a),
    mediaStatus: (a) => httpCall('GET', '/media/status', a),
    setPersonConsent: (a) => httpCall('POST', '/persons/consent', a),
    getPersonProfile: (a) => httpCall('GET', '/persons/profile', a),
    listPersons: (a) => httpCall('GET', '/persons/list', a),
    getScopeSettings: (a) => httpCall('GET', '/settings/scope', a),
    setScopeSettings: (a) => httpCall('POST', '/settings/scope', a),
    saveContinuationHandoff: (a) => httpCall('POST', '/handoff/save', a),
    latestContinuationHandoff: (a) => httpCall('GET', '/handoff/latest', a),
    listContinuationHandoffs: (a) => httpCall('GET', '/handoff/list', a),
  };
}
