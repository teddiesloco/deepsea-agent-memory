// HTTP API /api/deepsea. Guardrails in order: authentication → rate limit → payload ceiling → parameter sanitizing → dispatch.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorBody, invalid, plainError, statusCode } from './errors.js';
import { safeEqual, verifyClientKey } from './crypto.js';
import { inspect, redactSensitiveOutput } from './purity_gate.js';
import { estimateTokens, layerChunks } from './text.js';
import { parseTimeWindow, ymd } from './time_window.js';
import { buildInstallKit, PACKAGE_ROOT } from './install_kit.js';
import { assertNotBusinessDomain, clientIdentity, normalizeRoutePath } from './legacy_compat.js';
import { clampLimit } from './util.js';
import { dispatchLegacyRoute, formatLegacyRecallProjection } from './http_legacy_adapter.js';
import { extractDocument } from './doc_extractor.js';
import { compressTextHeadroom } from './features/headroom.js';
import { evaluateCompressionProbes } from './features/compression_probes.js';
import { handleMcpPayload, LATEST_MCP_PROTOCOL_VERSION, negotiateProtocolVersion } from './mcp_server.js';

export const BASE = '/api/deepsea';
export const PAYLOAD_LIMITS = Object.freeze({ client: 262_144, internal: 1_048_576 });
const MEDIA_UPLOAD_TIMEOUT_MS = 120_000;

const INSPECTOR_HEADERS = {
  'x-robots-tag': 'noindex, nofollow',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Simple sliding-window rate limit per key. */
export class RateLimiter {
  constructor({ limit, windowMs, now = Date.now }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.hits = new Map();
  }

  take(key) {
    const t = this.now();
    const list = (this.hits.get(key) || []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const k of this.hits.keys()) { this.hits.delete(k); if (this.hits.size < 5_000) break; }
    return true;
  }
}

/** Safely extracts the actor from the authenticated token; always discards client-side system/deviceLocal/session/now. */
function makeActor(a, p) {
  const { system: _sys, deviceLocal: _dl, session: _sess, stripPatterns: _sp, now: _now, principalId: bodyPrincipalId, target: bodyTarget, ...rest } = p;
  return {
    ...rest,
    target: bodyTarget ?? bodyPrincipalId,
    principalId: a.principalId,
    session: a.session,
    system: false,
    deviceLocal: false,
  };
}

/**
 * Routing table: "METHOD path" → (engine, params, auth) => result.
 * `params.principalId` in the body/query is always the TARGET principal; the acting principal comes from the token.
 */
function routes(engine, opts) {
  const actor = makeActor;
  return {
    'POST /sources/ingest': (p, a) => engine.ingestSource(actor(a, p)),
    'POST /sources/append': (p, a) => engine.appendSource(actor(a, p)),
    'POST /sources/revise': (p, a) => engine.reviseSource(actor(a, p)),
    'POST /sources/retract': (p, a) => engine.retractSource(actor(a, p)),
    'GET /sources/list': (p, a) => engine.listSources(actor(a, p)),
    'GET /sources/get': (p, a) => engine.getSource({ ...actor(a, p), deviceLocal: false }),
    'GET /evidence/open': (p, a) => engine.openEvidence({ ...actor(a, p), deviceLocal: false }),
    'GET /studio/graph': (p, a) => engine.studioGraph({ ...actor(a, p), deviceLocal: false }),
    'GET /studio/timeline': (p, a) => engine.studioTimeline({ ...actor(a, p), deviceLocal: false }),
    'POST /recall': async (p, a) => {
      const out = await engine.recall({ ...actor(a, p), deviceLocal: false });
      const merged = { ...out, ...formatLegacyRecallProjection(out) };
      if (out && out._timings) Object.defineProperty(merged, '_timings', { value: out._timings, enumerable: false, configurable: true });
      return merged;
    },
    'POST /recall/multi': (p, a) => engine.recallMultiScope({ ...actor(a, p), deviceLocal: false }),
    'POST /recall/layered': (p, a) => engine.recallLayered({ ...actor(a, p), deviceLocal: false }),
    'GET /hierarchy/browse': (p, a) => engine.browseHierarchy({ ...actor(a, p), deviceLocal: false }),
    'GET /hierarchy/drill': (p, a) => {
      const args = { ...actor(a, p), deviceLocal: false };
      if (typeof args.ordinals === 'string') {
        const trimmed = args.ordinals.trim();
        if (trimmed.startsWith('[')) {
          try { args.ordinals = JSON.parse(trimmed); } catch { throw invalid('ordinals must be a JSON array or comma-separated integers', { field: 'ordinals' }); }
        } else {
          args.ordinals = trimmed ? trimmed.split(',').map((s) => Number(s.trim())) : [];
        }
      }
      return engine.drillDownSource(args);
    },
    'POST /reflect': (p, a) => engine.reflect({ ...actor(a, p), deviceLocal: false }),
    'POST /mental-models/compile': (p, a) => engine.compileMentalModel({ ...actor(a, p), deviceLocal: false }),
    'GET /mental-models/list': (p, a) => engine.listMentalModels({
      ...actor(a, p),
      includeStale: p.includeStale === true || p.includeStale === 'true' || p.includeStale === '1',
    }),
    'GET /mental-models/get': (p, a) => engine.getMentalModel({
      ...actor(a, p),
      includeStale: p.includeStale === true || p.includeStale === 'true' || p.includeStale === '1',
    }),
    'GET /graph/stats': (p, a) => engine.graphStats(actor(a, p)),
    'POST /graph/backfill': (p, a) => engine.backfillScopeGraph(actor(a, p)),
    'GET /rerank/status': (p, a) => engine.rerankStatus(actor(a, p)),
    'POST /rerank/config': (p, a) => engine.setRerankConfig(actor(a, p)),
    'GET /studio/overview': (p, a) => engine.studioOverview({ ...actor(a, p), deviceLocal: false }),
    'POST /ask': (p, a) => engine.ask({ ...actor(a, p), deviceLocal: false }),
    'GET /admission/status': (p, a) => engine.admissionStatus(actor(a, p)),
    'POST /admission/config': (p, a) => engine.setAdmissionConfig(actor(a, p)),
    'PUT /admission/override': (p, a) => engine.setScopeAdmissionOverride(actor(a, p)),
    'GET /admission/decisions': (p, a) => engine.listAdmissionDecisions(actor(a, p)),
    'POST /consolidate': (p, a) => engine.consolidateScope({ ...actor(a, p), deviceLocal: false }),
    'GET /consolidations': (p, a) => engine.listConsolidations(actor(a, p)),
    'POST /lessons/record': (p, a) => engine.recordLesson(actor(a, p)),
    'GET /lessons/list': (p, a) => engine.listLessons({
      ...actor(a, p),
      includeSuperseded: p.includeSuperseded === true || p.includeSuperseded === 'true' || p.includeSuperseded === '1',
      sortBy: p.sortBy !== undefined && p.sortBy !== '' ? String(p.sortBy) : undefined,
      needsEscalationOnly: p.needsEscalationOnly !== undefined && p.needsEscalationOnly !== ''
        ? (p.needsEscalationOnly === true || p.needsEscalationOnly === 'true' || p.needsEscalationOnly === '1')
        : undefined,
      minRecurrence: p.minRecurrence !== undefined && p.minRecurrence !== '' ? Number(p.minRecurrence) : undefined,
      escalationThreshold: p.escalationThreshold !== undefined && p.escalationThreshold !== '' ? Number(p.escalationThreshold) : undefined,
    }),
    'POST /lessons/outcome': (p, a) => engine.recordLessonOutcome(actor(a, p)),
    'POST /handoff/save': (p, a) => engine.saveContinuationHandoff(actor(a, p)),
    'GET /handoff/latest': (p, a) => engine.latestContinuationHandoff({ ...actor(a, p), deviceLocal: false }),
    'GET /handoff/list': (p, a) => engine.listContinuationHandoffs({ ...actor(a, p), deviceLocal: false }),
    'POST /groups/upsert': (p, a) => engine.upsertGroup(actor(a, p)),
    'POST /groups/buffer': (p, a) => engine.bufferGroupMessages(actor(a, p)),
    'POST /groups/flush': (p, a) => engine.flushGroup(actor(a, p)),
    'GET /groups/digest': (p, a) => engine.readGroupDigest({ ...actor(a, p), deviceLocal: false }),
    'GET /queue/status': (p, a) => engine.queueStatus(actor(a, p)),
    'POST /queue/drain': (p, a) => engine.drainQueue(actor(a, p)),
    'POST /queue/retry': (p, a) => engine.retryJob(actor(a, p)),
    'GET /provenance/trace': (p, a) => engine.traceProvenance(actor(a, p)),
    'GET /scopes/list': (p, a) => engine.listScopes(actor(a, p)),
    'POST /scopes/grant': (p, a) => engine.grantScope(actor(a, p)),
    'POST /scopes/revoke': (p, a) => engine.revokeScope(actor(a, p)),
    'POST /vault/node': (p, a) => engine.createVaultNode(actor(a, p)),
    'GET /vault/tree': (p, a) => engine.vaultTree(actor(a, p)),
    'PUT /vault/acl': (p, a) => engine.setVaultAcl(actor(a, p)),
    'POST /vault/record': (p, a) => engine.writeVaultRecord(actor(a, p)),
    'GET /vault/records': (p, a) => engine.listVaultRecords(actor(a, p)),
    'POST /vault/snapshot': (p, a) => engine.snapshotVault(actor(a, p)),
    'GET /vault/snapshots': (p, a) => engine.listVaultSnapshots(actor(a, p)),
    'GET /vault/diff': (p, a) => engine.diffVault(actor(a, p)),
    'POST /vault/restore': (p, a) => engine.restoreVault(actor(a, p)),
    'POST /vault/fact': (p, a) => engine.recordFact(actor(a, p)),
    'GET /vault/facts': (p, a) => engine.listFacts(actor(a, p)),
    'GET /vault/disputes': (p, a) => engine.listDisputes(actor(a, p)),
    'POST /vault/fact/resolve': (p, a) => engine.resolveFact(actor(a, p)),
    'POST /vault/quicknote/rotate': (p, a) => engine.rotateQuickNote(actor(a, p)),
    'GET /vault/quicknote/status': (p, a) => engine.quickNoteStatus(actor(a, p)),
    'PUT /vault/branch-policy': (p, a) => engine.configureBranchPolicy(actor(a, p)),
    'GET /vault/branch-policy': (p, a) => engine.getBranchPolicy(actor(a, p)),
    'POST /vault/trash': (p, a) => engine.trashBranch(actor(a, p)),
    'POST /vault/pack': (p, a) => engine.packVaultContext({ ...actor(a, p), deviceLocal: false }),
    'GET /vault/conflicts': (p, a) => engine.listVaultConflicts(actor(a, p)),
    'POST /vault/conflicts/resolve': (p, a) => engine.resolveVaultConflict(actor(a, p)),
    'POST /distill/turn': (p, a) => engine.recordChatTurn(actor(a, p)),
    'POST /persons/consent': (p, a) => engine.setPersonConsent(actor(a, p)),
    'GET /persons/profile': (p, a) => engine.getPersonProfile(actor(a, p)),
    'GET /persons/list': (p, a) => engine.listPersons(actor(a, p)),
    'POST /persons/purge': (p, a) => engine.purgePersonProfiles(actor(a, p)),
    'GET /distill/status': (p, a) => engine.listDistillStatus(actor(a, p)),
    'POST /distill/run': (p, a) => engine.runChatBatchDistill(actor(a, p)),
    'POST /distill/cancel': (p, a) => engine.cancelDistillRun(actor(a, p)),
    'POST /episodic/record': (p, a) => engine.recordEpisode(actor(a, p)),
    'POST /episodic/inject': (p, a) => engine.autoInjectEpisodic({ ...actor(a, p), deviceLocal: false }),
    'GET /episodic/expand': (p, a) => engine.expandEpisode({ ...actor(a, p), deviceLocal: false }),
    'POST /episodic/prune': (p, a) => engine.pruneExpiredEpisodes(actor(a, p)),
    'POST /episodic/dream': (p, a) => engine.dreamScope(actor(a, p)),
    'POST /associative/config': (p, a) => engine.setAssociativeConfig(actor(a, p)),
    'POST /associative/run': (p, a) => engine.runAssociativeRecall({ ...actor(a, p), deviceLocal: false }),
    'GET /associative/traces': (p, a) => engine.listAssociativeTraces(actor(a, p)),
    'POST /passive/config': (p, a) => engine.configurePassiveChannel(actor(a, p)),
    'POST /passive/ingest': (p, a) => engine.ingestPassiveChannelMessages(actor(a, p)),
    'GET /passive/queue': (p, a) => engine.listPassiveQueue(actor(a, p)),
    'POST /passive/review': (p, a) => engine.reviewPassiveItem(actor(a, p)),
    'POST /passive/delete': (p, a) => engine.deletePassiveItem(actor(a, p)),
    'POST /kg/entity': (p, a) => engine.upsertEntityVersion(actor(a, p)),
    'POST /kg/relation': (p, a) => engine.addEntityRelation(actor(a, p)),
    'GET /kg/as-of': (p, a) => engine.queryEntitiesAsOf(actor(a, p)),
    'POST /kg/dedup/scan': (p, a) => engine.scanEntityDuplicates(actor(a, p)),
    'POST /kg/dedup/resolve': (p, a) => engine.resolveEntityDuplicate(actor(a, p)),
    'POST /facts/extended': (p, a) => engine.recordExtendedFact(actor(a, p)),
    'GET /facts/extended': (p, a) => engine.listExtendedFacts({
      ...actor(a, p),
      includeExpired: p.includeExpired === true || p.includeExpired === 'true' || p.includeExpired === '1',
    }),
    'POST /policies/draft': (p, a) => engine.draftDecisionPolicy(actor(a, p)),
    'POST /policies/replay': (p, a) => engine.runPolicyReplay(actor(a, p)),
    'POST /policies/activate': (p, a) => engine.activateDecisionPolicy(actor(a, p)),
    'POST /policies/evaluate': (p, a) => engine.evaluateOrOpenCase(actor(a, p)),
    'POST /policies/cases/transition': (p, a) => engine.transitionInteractionCase(actor(a, p)),
    'POST /backup/bundle': (p, a) => engine.createEncryptedScopeBundle({ ...actor(a, p), deviceLocal: false }),
    'POST /backup/verify': (p, a) => engine.verifyBackupBundle(actor(a, p)),
    'POST /media/ingest': (p, a) => engine.ingestMedia(actor(a, p)),
    'GET /media/status': (p, a) => engine.mediaStatus(actor(a, p)),
    'POST /media/purge-raw': (p, a) => engine.purgeMediaRaw(actor(a, p)),
    'GET /settings/scope': (p, a) => engine.getScopeSettings(actor(a, p)),
    'POST /settings/scope': (p, a) => engine.setScopeSettings(actor(a, p)),
    'POST /documents/extract': (p, a) => {
      engine.acl(a.principalId, p.scopeId, 'r');
      if (typeof p.contentBase64 !== 'string' || !p.contentBase64.trim()) {
        throw invalid('contentBase64 is required', { field: 'contentBase64' });
      }
      const buf = Buffer.from(p.contentBase64, 'base64');
      return extractDocument(buf, { filename: p.filename, mimeType: p.mimeType });
    },
    'POST /principals/suspend': (p, a) => engine.suspendPrincipal(actor(a, p)),
    'POST /principals/reinstate': (p, a) => engine.reinstatePrincipal(actor(a, p)),
    'POST /principals/bounded': (p, a) => engine.setBoundedSession(actor(a, p)),
    'POST /capture/hook': (p, a) => engine.captureHookEvent(actor(a, p)),
    'POST /capture/ingest': (p, a) => engine.ingestCaptured(actor(a, p)),
    'GET /audit/list': (p, a) => engine.listAudit(actor(a, p)),
    'GET /health': (_p, a) => {
      const s = engine.status();
      if (engine.isOwner(a.principalId) || opts.admins.has(a.principalId)) return s;
      if (a.kind === 'internal') {
        return { ok: s.ok, degraded: s.degraded, vectorBackend: s.vectorBackend, capabilities: s.capabilities };
      }
      return { ok: s.ok, degraded: s.degraded };
    },
    'POST /access-grants/issue': (p, a) => {
      if (!opts.admins.has(a.principalId)) throw plainError('ADMIN_REQUIRED', 'access grants are issued by admin principals only');
      return engine.issueAccessToken(actor(a, p));
    },
    'POST /stateless-compute': (p, a) => {
      engine.acl(a.principalId, p.scopeId, 'r');
      const text = typeof p.text === 'string' ? p.text : '';
      switch (p.op) {
        case 'inspect': return { op: p.op, ...inspect(text) };
        case 'tokens': return { op: p.op, tokens: estimateTokens(text), chars: text.length };
        case 'chunks': {
          const l = layerChunks(text);
          return { op: p.op, L0: l.L0.length, L1: l.L1.length, L2: l.L2.length };
        }
        case 'timeWindow': {
          const w = parseTimeWindow(text, engine.now(), engine.tzHours);
          return { op: p.op, window: w ? { start: ymd(w.start, engine.tzHours), end: ymd(w.end - 1, engine.tzHours), matched: w.matched } : null };
        }
        case 'headroom':
          return { op: p.op, ...compressTextHeadroom(text, p) };
        case 'redact':
          return { op: p.op, ...redactSensitiveOutput(text) };
        case 'compressionProbes':
          if (typeof p.compressedText !== 'string') {
            throw invalid('compressedText must be a string', { field: 'compressedText' });
          }
          return { op: p.op, ...evaluateCompressionProbes(text, p.compressedText, { ...(p.maxProbes !== undefined ? { maxProbes: Number(p.maxProbes) } : {}) }) };
        default: throw invalid("op must be 'inspect' | 'tokens' | 'chunks' | 'timeWindow' | 'headroom' | 'redact' | 'compressionProbes'");
      }
    },
  };
}

function send(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store', ...headers });
  res.end(data);
}

function sendRaw(res, status, type, data, headers = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  res.writeHead(status, { 'content-type': type, 'content-length': buf.length, ...headers });
  res.end(buf);
}

function readBody(req, limit, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    let timer = null;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      reject(err);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(invalid('upload timed out', { timeoutMs }));
        req.destroy();
      }, timeoutMs);
      timer.unref?.();
    }
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) {
      fail(plainError('PAYLOAD_TOO_LARGE', 'payload too large', { limit }));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        fail(plainError('PAYLOAD_TOO_LARGE', 'payload too large', { limit }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
  });
}

const STRIPPED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'system', 'deviceLocal', 'session', 'stripPatterns', 'now']);

/** Sanitizes parameters: only valid flat keys, clamps limit, drops dangerous keys and server-internal keys. */
function sanitize(params) {
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    if (STRIPPED_KEYS.has(k)) continue;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) throw invalid('invalid parameter name', { field: k });
    out[k] = v;
  }
  if (out.limit !== undefined) out.limit = clampLimit(out.limit);
  for (const k of ['revision', 'expectedRevision', 'authorityRank', 'batch', 'maxChars', 'maxTokens', 'context', 'maxRecords', 'minRecords', 'timeoutMs', 'maxCandidates', 'entityPostingCap', 'maxHops', 'topK', 'ttlDays', 'maxTurns', 'maxItems', 'keepLast', 'asOf']) {
    if (typeof out[k] === 'string' && /^\d+$/.test(out[k])) out[k] = Number(out[k]);
  }
  if (typeof out.threshold === 'string' && /^\d+(?:\.\d+)?$/.test(out.threshold)) {
    out.threshold = Number(out.threshold);
  }
  return out;
}

/**
 * @param {import('./engine.js').DeepseaMemoryEngine} engine
 * @param {object} o
 * @param {Record<string, string|{principalId:string, kind?:'internal'|'client'|'public'}>} [o.tokens] static tokens → principal
 * @param {string[]} [o.admins] principals allowed to issue access grants (default: the engine owners)
 * @param {string} [o.publicKey] Ed25519 public key (PEM) verifying client keys dsk1.*
 * @param {number} [o.ratePerMinute=60] clamped to 30–100
 * @param {(entry: object) => void} [o.log] log: only method, path, status, principal, duration — never the body
 */
export function createHttpHandler(engine, o = {}) {
  const tokens = Object.entries(o.tokens || {}).map(([token, v]) => ({ token, ...(typeof v === 'string' ? { principalId: v } : v) }));
  const opts = { admins: new Set(o.admins || [...engine.owners]) };
  const table = routes(engine, opts);
  const rate = new RateLimiter({ limit: Math.min(100, Math.max(30, Number(o.ratePerMinute) || 60)), windowMs: 60_000, now: o.now || Date.now });
  const inspectorRate = new RateLimiter({ limit: 5, windowMs: 1_000, now: o.now || Date.now });
  const log = typeof o.log === 'function' ? o.log : null;
  const webRoot = join(PACKAGE_ROOT, 'web', 'inspector');
  const asset = (name) => readFileSync(join(webRoot, name));

  function authenticate(req) {
    const h = String(req.headers.authorization || '');
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) return null;
    const presented = m[1];
    for (const t of tokens) {
      if (safeEqual(t.token, presented)) return { principalId: t.principalId, kind: t.kind || 'internal', session: t.kind === 'public' ? { bounded: true } : undefined };
    }
    const issued = engine.resolveAccessToken(presented);
    if (issued) return { principalId: issued.principalId, kind: issued.kind, session: undefined };
    if (o.publicKey && presented.startsWith('dsk1.')) {
      const claims = verifyClientKey(o.publicKey, presented, engine.now());
      const identity = claims && typeof claims.scopeId === 'string' ? clientIdentity(claims) : null;
      if (identity) {
        const principalId = `${identity.prefix}:${identity.name}`;
        const has = engine.db.prepare('SELECT 1 FROM scope_grants WHERE scope_id = ? AND principal_id = ?').get(claims.scopeId, principalId);
        if (!has && !engine.db.prepare('SELECT 1 FROM scope_revocations WHERE scope_id = ? AND principal_id = ?').get(claims.scopeId, principalId)) {
          engine.grantScope({ scopeId: claims.scopeId, target: principalId, mode: claims.mode === 'r' ? 'r' : 'rw', system: true });
        }
        return { principalId, kind: 'client', session: undefined };
      }
    }
    return null;
  }

  const MCP_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  const MAX_MCP_SESSIONS = 256;
  const MCP_SESSION_TTL_MS = 30 * 60 * 1000;
  const mcpClock = o.now || Date.now;
  const allowedMcpOrigins = new Set(Array.isArray(o.allowedMcpOrigins) ? o.allowedMcpOrigins : []);
  const mcpSessions = new Map();

  function isAllowedMcpOrigin(originHeader) {
    if (originHeader === undefined || originHeader === '') return true;
    let parsed;
    try { parsed = new URL(String(originHeader)); } catch { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (allowedMcpOrigins.has(parsed.origin)) return true;
    const host = parsed.hostname.toLowerCase();
    return MCP_LOOPBACK_HOSTS.has(host);
  }

  function evictExpiredMcpSessions(nowMs) {
    for (const [sid, meta] of mcpSessions) {
      if (nowMs - meta.lastSeenAt > MCP_SESSION_TTL_MS) mcpSessions.delete(sid);
    }
  }

  function enforceMcpSessionCapacity() {
    while (mcpSessions.size >= MAX_MCP_SESSIONS) {
      let oldestKey = null;
      let oldestSeen = Infinity;
      for (const [sid, meta] of mcpSessions) {
        if (meta.lastSeenAt < oldestSeen) {
          oldestSeen = meta.lastSeenAt;
          oldestKey = sid;
        }
      }
      if (oldestKey === null) break;
      mcpSessions.delete(oldestKey);
    }
  }

  async function handleStreamableMcp(req, res, auth, limit) {
    const originHeader = req.headers.origin;
    if (!isAllowedMcpOrigin(originHeader)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ code: 'FORBIDDEN_ORIGIN', error: 'FORBIDDEN_ORIGIN', message: 'origin not allowed' }));
      return 403;
    }

    const nowMs = mcpClock();
    evictExpiredMcpSessions(nowMs);
    const reqSidRaw = req.headers['mcp-session-id'];
    const reqSid = typeof reqSidRaw === 'string' && reqSidRaw.trim() ? reqSidRaw.trim() : null;

    if (req.method === 'DELETE') {
      if (!reqSid) throw plainError('NOT_FOUND', 'mcp session not found');
      const existing = mcpSessions.get(reqSid);
      if (!existing || existing.principalId !== auth.principalId) throw plainError('NOT_FOUND', 'mcp session not found');
      mcpSessions.delete(reqSid);
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return 204;
    }

    if (req.method !== 'POST') {
      const payload = { code: 'METHOD_NOT_ALLOWED', error: 'METHOD_NOT_ALLOWED', message: 'use POST or DELETE for MCP requests' };
      const data = Buffer.from(JSON.stringify(payload));
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, allow: 'POST, DELETE', 'cache-control': 'no-store' });
      res.end(data);
      return 405;
    }

    const raw = await readBody(req, limit, 0);
    if (!raw.length) throw invalid('body must be JSON-RPC payload');
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { throw invalid('body must be JSON'); }
    if (!payload || typeof payload !== 'object') throw invalid('body must be a JSON-RPC object or array');

    const msgs = Array.isArray(payload) ? payload : [payload];
    const hasInitialize = msgs.some((m) => m && typeof m === 'object' && m.method === 'initialize');

    let activeSession = null;
    if (reqSid) {
      activeSession = mcpSessions.get(reqSid) || null;
      if (!activeSession || activeSession.principalId !== auth.principalId) {
        throw plainError('NOT_FOUND', 'unknown or expired mcp session');
      }
      activeSession.lastSeenAt = nowMs;
    }

    const mcpOut = await handleMcpPayload(engine, payload, {
      principalId: auth.principalId,
      session: auth.session,
      deviceLocal: false,
    });

    let responseSid = reqSid;
    let negotiatedVersion = activeSession?.protocolVersion || LATEST_MCP_PROTOCOL_VERSION;
    const reqProto = req.headers['mcp-protocol-version'];
    if (typeof reqProto === 'string' && reqProto.trim() && !activeSession) {
      negotiatedVersion = negotiateProtocolVersion(reqProto);
    }
    if (hasInitialize && mcpOut) {
      const replyArr = Array.isArray(mcpOut) ? mcpOut : [mcpOut];
      const initReply = replyArr.find((r) => r && r.result && typeof r.result.protocolVersion === 'string');
      if (initReply) {
        negotiatedVersion = initReply.result.protocolVersion;
        if (!responseSid) {
          evictExpiredMcpSessions(nowMs);
          enforceMcpSessionCapacity();
          responseSid = randomBytes(16).toString('hex');
        }
        mcpSessions.set(responseSid, {
          principalId: auth.principalId,
          protocolVersion: negotiatedVersion,
          createdAt: nowMs,
          lastSeenAt: nowMs,
        });
      }
    }

    const extraHeaders = { 'mcp-protocol-version': negotiatedVersion, 'cache-control': 'no-store' };
    if (responseSid) extraHeaders['mcp-session-id'] = responseSid;

    if (mcpOut === null) {
      res.writeHead(202, extraHeaders);
      res.end();
      return 202;
    }

    const accept = String(req.headers.accept || '').toLowerCase();
    const wantsSse = accept.includes('text/event-stream') && !accept.includes('application/json');
    if (wantsSse) {
      const sseBody = Buffer.from(`event: message\ndata: ${JSON.stringify(mcpOut)}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'content-length': sseBody.length, ...extraHeaders });
      res.end(sseBody);
      return 200;
    }

    send(res, 200, mcpOut, extraHeaders);
    return 200;
  }

  let mediaIngestBusy = false;

  return async function handler(req, res) {
    const started = Date.now();
    let releaseMedia = null;
    let pathname = '/';
    let status = 500;
    let principal = null;
    let reqTimings = null;
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://local');
      } catch {
        throw invalid('malformed request URL');
      }
      pathname = url.pathname;
      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === `${BASE}/healthz`)) {
        status = 200;
        send(res, 200, { ok: true, service: 'deepsea-memory' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/favicon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', ...INSPECTOR_HEADERS });
        res.end(asset('favicon.svg'));
        status = 200;
        return;
      }
      if (!url.pathname.startsWith(BASE)) throw plainError('NOT_FOUND', 'not found');
      const path = normalizeRoutePath(url.pathname.slice(BASE.length) || '/');

      // Inspector: no token needed, noindex, no-store, strict CSP, 5 req/s.
      const inspectorAssets = { '/inspector': ['index.html', 'text/html; charset=utf-8'], '/inspector/': ['index.html', 'text/html; charset=utf-8'],
        '/inspector/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/inspector/styles.css': ['styles.css', 'text/css; charset=utf-8'],
        '/inspector/logo.svg': ['logo.svg', 'image/svg+xml; charset=utf-8'], '/inspector/favicon.svg': ['favicon.svg', 'image/svg+xml; charset=utf-8'],
        '/favicon.svg': ['favicon.svg', 'image/svg+xml; charset=utf-8'] };
      if (req.method === 'GET' && inspectorAssets[path]) {
        const ip = req.socket.remoteAddress || 'local';
        if (!path.endsWith('.svg') && !inspectorRate.take(ip)) throw plainError('RATE_LIMITED', 'inspector rate limit');
        status = 200;
        sendRaw(res, 200, inspectorAssets[path][1], asset(inspectorAssets[path][0]), INSPECTOR_HEADERS);
        return;
      }

      const auth = authenticate(req);
      if (!auth) throw plainError('UNAUTHORIZED', 'bearer token required');
      principal = auth.principalId;
      if (!rate.take(auth.principalId)) throw plainError('RATE_LIMITED', 'rate limit exceeded', { perMinute: rate.limit });

      if (req.method === 'GET' && path === '/cli.mjs') {
        status = 200;
        sendRaw(res, 200, 'text/javascript; charset=utf-8', readFileSync(join(PACKAGE_ROOT, 'bin', 'deepsea.mjs')), { 'cache-control': 'no-store' });
        return;
      }
      if (req.method === 'GET' && path === '/install-kit.zip') {
        status = 200;
        sendRaw(res, 200, 'application/zip', buildInstallKit(), { 'content-disposition': 'attachment; filename="deepsea-memory-kit.zip"', 'cache-control': 'no-store' });
        return;
      }

      if (path === '/mcp') {
        assertNotBusinessDomain(path);
        const mcpLimit = PAYLOAD_LIMITS[auth.kind === 'internal' ? 'internal' : 'client'];
        status = await handleStreamableMcp(req, res, auth, mcpLimit);
        return;
      }

      const isMediaIngest = req.method === 'POST' && path === '/media/ingest';
      const largeMedia = isMediaIngest
        && engine.mediaIngestAllowed({ principalId: auth.principalId, kind: auth.kind, scopeId: url.searchParams.get('scopeId') ?? undefined });
      if (largeMedia) {
        // Only callers allowed a large body take a slot (large body + base64 sit in RAM): one request at a time,
        // claimed BEFORE reading the body. Public/read-only tokens use the normal limit and do not take the slot from authorized callers.
        if (mediaIngestBusy) throw plainError('RATE_LIMITED', 'another media upload is in progress; retry shortly');
        mediaIngestBusy = true;
        releaseMedia = () => { mediaIngestBusy = false; };
      }
      const limit = largeMedia ? engine.mediaBodyLimit() : PAYLOAD_LIMITS[auth.kind === 'internal' ? 'internal' : 'client'];
      let params = Object.fromEntries(url.searchParams);
      let rawJson = null;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
        const raw = await readBody(req, limit, largeMedia ? MEDIA_UPLOAD_TIMEOUT_MS : 0);
        if (raw.length) {
          let body;
          try { body = JSON.parse(raw.toString('utf8')); } catch { throw invalid('body must be JSON'); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('body must be a JSON object');
          rawJson = body;
          params = { ...params, ...body };
        }
      }
      params = sanitize(params);

      assertNotBusinessDomain(path);
      const fn = table[`${req.method} ${path}`];
      if (fn) {
        const out = await fn(params, auth);
        if (out && out._timings) reqTimings = out._timings;
        status = 200;
        send(res, 200, out);
        return;
      }
      const legacy = await dispatchLegacyRoute({ method: req.method, path, req, params, rawJson, auth, engine, actor: makeActor });
      if (!legacy.matched) throw plainError('NOT_FOUND', 'unknown route', { method: req.method, path });
      status = legacy.status;
      send(res, legacy.status, legacy.body);
    } catch (err) {
      status = statusCode(err);
      send(res, status, errorBody(err), status === 429 ? { 'retry-after': '1' } : {});
    } finally {
      if (releaseMedia) releaseMedia();
      if (log) {
        const elapsed = Date.now() - started;
        const slowMs = Number(process.env.DEEPSEA_LOG_SLOW_RECALL_MS || 0);
        const entry = { method: req.method, path: pathname, status, principal, ms: elapsed };
        if (reqTimings && ((slowMs > 0 && elapsed >= slowMs) || process.env.DEEPSEA_LOG_TIMINGS === '1')) {
          entry.timings = reqTimings;
        }
        log(entry);
      }
    }
  };
}

export function startHttpServer(engine, { host = '127.0.0.1', port = 8788, ...o } = {}) {
  const handler = createHttpHandler(engine, o);
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) send(res, 500, errorBody(null));
      else if (!res.writableEnded) res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
