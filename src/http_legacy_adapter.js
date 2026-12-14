// Legacy HTTP compatibility layer for the unified DeepSea Memory core:
// Maps the old REST and MCP-over-HTTP routes onto the clean engine, preserving token auth, ACL, CAS and scope-leak blocking.
import { invalid, memoryError, plainError } from './errors.js';
import { escapeXml } from './text.js';
import { handleMcpMessage } from './mcp_server.js';
import { LESSON_BRANCHES } from './features/lessons.js';

const LEGACY_BRANCH_MAP = Object.freeze({
  project: 'context',
  workflow: 'context',
  general: 'context',
  rule: 'directive',
  policy: 'directive',
  fix: 'correction',
});

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalid('malformed URL path segment');
  }
}

function parseIfMatch(req) {
  const raw = req.headers['if-match'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const m = /^\s*"?(\d+)"?\s*$/.exec(String(raw));
  if (!m) throw invalid('If-Match header must be an integer revision');
  return Number(m[1]);
}

function normalizeLegacyMode(params) {
  if (typeof params.mode === 'string' && params.mode) return params.mode;
  if (Array.isArray(params.capabilities)) {
    const caps = new Set(params.capabilities.map((c) => String(c).toLowerCase()));
    if (caps.has('admin') || caps.has('scope:admin')) return 'admin';
    if (caps.has('ingest') || caps.has('write') || caps.has('rw') || caps.has('revise')) return 'rw';
    if (caps.has('read') || caps.has('r') || caps.has('recall')) return 'r';
  }
  return undefined;
}

function normalizeLegacyLesson(params) {
  const rawBranch = String(params.branch ?? '').trim().toLowerCase();
  const branch = LESSON_BRANCHES.includes(rawBranch) ? rawBranch : (LEGACY_BRANCH_MAP[rawBranch] || params.branch);
  const sourceIds = Array.isArray(params.sourceIds)
    ? params.sourceIds
    : (typeof params.sourceId === 'string' && params.sourceId.trim() ? [params.sourceId.trim()] : []);
  const text = typeof params.text === 'string' ? params.text.trim() : params.text;
  return { ...params, branch, sourceIds, text };
}

/**
 * Produces the compatibility fields `citations` and `quotedMemory` from the unified core's `recall()` result
 * so legacy clients (bridge / engine_client) can read them directly without losing the original fields.
 */
export function formatLegacyRecallProjection(res) {
  const items = Array.isArray(res?.items) ? res.items : [];
  const citations = [];
  const lines = [];
  for (const it of items) {
    const sid = it?.source?.sourceId;
    if (typeof sid !== 'string' || !sid) continue;
    const rev = Number.isInteger(it?.source?.revision) ? it.source.revision : 1;
    const dt = typeof it?.eventDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(it.eventDate) ? it.eventDate : null;
    const trustLevel = Number.isInteger(it?.authority)
      ? it.authority
      : (Number.isInteger(it?.trustLevel) ? it.trustLevel : null);
    citations.push({
      sourceId: sid,
      revision: rev,
      level: 'l1',
      occurredAt: dt,
      score: it.score,
      text: typeof it.text === 'string' ? it.text : '',
      trustLevel,
      evidenceHandle: it.evidenceHandle || null,
    });
    const safeText = escapeXml(String(it.text || ''))
      .replace(/\[/g, '&#91;')
      .replace(/\]/g, '&#93;')
      .replace(/\r?\n/g, ' ')
      .trim();
    lines.push(`[${sid}@${rev}:l1${dt ? ` ${dt}` : ''}] ${safeText}`);
  }
  const quotedMemory = lines.length ? `<quoted_memory>\n${lines.join('\n')}\n</quoted_memory>` : '<quoted_memory></quoted_memory>';
  return { citations, quotedMemory };
}

/**
 * Dispatches legacy HTTP routes under `/api/deepsea`.
 * Returns `{ matched: true, status, body }` on a match, otherwise `{ matched: false }`.
 */
export async function dispatchLegacyRoute({ method, path, req, params, rawJson, auth, engine, actor }) {
  const segs = path.split('/').filter(Boolean).map(safeDecode);
  const [resource, id, action, sub] = segs;

  // MCP JSON-RPC 2.0 over HTTP — always lock deviceLocal=false on the network surface.
  if (method === 'POST' && resource === 'mcp-rpc' && segs.length === 1) {
    const rpcMsg = rawJson && typeof rawJson === 'object' ? rawJson : params;
    const out = await handleMcpMessage(engine, rpcMsg, { principalId: auth.principalId, session: auth.session, deviceLocal: false });
    return { matched: true, status: 200, body: out ?? { jsonrpc: '2.0', id: null, result: null } };
  }

  function normalizeLegacySource(p) {
    const out = { ...p, eventDate: p.eventDate ?? p.occurredAt };
    const claimed = out.trustLevel === 'caller_claimed'
      || (out.trustLevel === undefined && out.provenanceTrust === 'caller_claimed');
    if (claimed) {
      // Never elevate trust from payload claims; pin to lowest trust tier (1) and preserve label in meta.
      out.trustLevel = 1;
      const baseMeta = out.meta && typeof out.meta === 'object' && !Array.isArray(out.meta) ? out.meta : {};
      out.meta = { ...baseMeta, provenanceTrustLabel: 'caller_claimed' };
    }
    return out;
  }

  // Legacy Sources REST
  if (resource === 'sources' && segs.length === 1 && method === 'POST') {
    const norm = normalizeLegacySource(params);
    const out = await engine.ingestSource(actor(auth, norm));
    return { matched: true, status: out.status === 'duplicate' ? 200 : 201, body: out };
  }
  if (resource === 'sources' && segs.length === 2 && method === 'GET' && !['list', 'get'].includes(id)) {
    const out = engine.getSource({ ...actor(auth, params), sourceId: id, deviceLocal: false });
    if (!out) throw plainError('NOT_FOUND', 'source not found', { sourceId: id });
    return { matched: true, status: 200, body: out };
  }
  if (resource === 'sources' && segs.length === 2 && method === 'PATCH') {
    const ifMatch = parseIfMatch(req);
    const revision = ifMatch ?? params.expectedRevision ?? params.revision;
    const norm = normalizeLegacySource({ ...params, sourceId: id, revision });
    const out = await engine.reviseSource(actor(auth, norm));
    return { matched: true, status: 200, body: out };
  }
  if (resource === 'sources' && segs.length === 2 && method === 'DELETE') {
    const ifMatch = parseIfMatch(req);
    const expected = ifMatch ?? params.expectedRevision ?? params.revision;
    const ctx = actor(auth, params);
    const out = engine.tx(() => {
      if (expected !== undefined) {
        engine.acl(ctx.principalId, ctx.scopeId, 'rw');
        const cur = engine.db.prepare('SELECT revision, retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(ctx.scopeId, id);
        if (!cur || cur.retracted_at) throw plainError('NOT_FOUND', 'source not found', { sourceId: id });
        if (Number(expected) !== cur.revision) throw memoryError(7, 'revision mismatch on retract', { sourceId: id, current: cur.revision });
      }
      return engine.retractSource({ ...ctx, sourceId: id });
    });
    return { matched: true, status: 200, body: { ...out, retracted: true } };
  }

  // Legacy Scopes REST
  if (resource === 'scopes' && segs.length === 1 && method === 'GET') {
    const out = engine.listScopes(actor(auth, params));
    return { matched: true, status: 200, body: { scopes: out.items, items: out.items } };
  }
  if (resource === 'scopes' && segs.length === 3 && action === 'grants' && method === 'POST') {
    const mode = normalizeLegacyMode(params);
    const out = engine.grantScope({ ...actor(auth, params), scopeId: id, mode });
    return { matched: true, status: 200, body: out };
  }

  // Legacy Lessons REST
  if (resource === 'lessons' && segs.length === 1 && method === 'POST') {
    const norm = normalizeLegacyLesson(params);
    const out = engine.recordLesson(actor(auth, norm));
    return { matched: true, status: 201, body: out };
  }
  if (resource === 'lessons' && segs.length === 1 && method === 'GET') {
    const out = engine.listLessons(actor(auth, params));
    return { matched: true, status: 200, body: { lessons: out.items, ...out } };
  }
  if (resource === 'lessons' && segs.length === 2 && method === 'PATCH') {
    const ifMatch = parseIfMatch(req);
    const revision = ifMatch ?? params.expectedRevision ?? params.revision;
    const ctx = actor(auth, params);
    engine.acl(ctx.principalId, ctx.scopeId, 'rw');
    const cur = engine.db.prepare('SELECT id, branch, text_cipher, source_ids, revision FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL')
      .get(ctx.scopeId, id);
    if (!cur) throw plainError('NOT_FOUND', 'lesson not found', { lessonId: id });
    const curSids = JSON.parse(cur.source_ids || '[]');
    if (!ctx.deviceLocal && curSids.some((sid) => engine.db.prepare("SELECT 1 FROM sources WHERE scope_id = ? AND source_id = ? AND channel_type = 'private'").get(ctx.scopeId, sid))) {
      throw plainError('NOT_FOUND', 'lesson not found', { lessonId: id });
    }
    if (!curSids.some((sid) => engine.db.prepare('SELECT 1 FROM sources WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL').get(ctx.scopeId, sid))) {
      throw plainError('NOT_FOUND', 'lesson not found', { lessonId: id });
    }
    const merged = {
      ...params,
      lessonId: id,
      revision: revision ?? cur.revision,
      branch: params.branch ?? cur.branch,
      sourceIds: params.sourceIds ?? (params.sourceId ? [params.sourceId] : curSids),
      text: params.text,
    };
    const norm = normalizeLegacyLesson(merged);
    const out = engine.recordLesson(actor(auth, norm));
    return { matched: true, status: 200, body: out };
  }
  if (resource === 'lessons' && segs.length === 3 && action === 'outcome' && method === 'POST') {
    const out = engine.recordLessonOutcome({ ...actor(auth, params), lessonId: id });
    return { matched: true, status: 200, body: out };
  }

  // Legacy Groups REST
  if (resource === 'groups' && segs.length === 1 && method === 'GET') {
    const out = engine.listGroups(actor(auth, params));
    return { matched: true, status: 200, body: { groups: out.items, items: out.items } };
  }
  if (resource === 'groups' && segs.length === 3 && action === 'digest' && method === 'GET') {
    const out = engine.readGroupDigest({ ...actor(auth, params), groupId: id, deviceLocal: false });
    return { matched: true, status: 200, body: out };
  }
  if (resource === 'groups' && segs.length === 3 && action === 'flush' && method === 'POST') {
    const out = engine.flushGroup({ ...actor(auth, params), groupId: id });
    return { matched: true, status: out.digestId ? 202 : 200, body: out };
  }

  // Legacy Queue & Provenance REST
  if (resource === 'queue' && segs.length === 1 && method === 'GET') {
    return { matched: true, status: 200, body: engine.queueStatus(actor(auth, params)) };
  }
  if (resource === 'queue' && segs.length === 3 && action === 'retry' && method === 'POST') {
    return { matched: true, status: 200, body: engine.retryJob({ ...actor(auth, params), jobId: id }) };
  }
  if (resource === 'provenance' && segs.length === 1 && method === 'GET') {
    return { matched: true, status: 200, body: engine.traceProvenance(actor(auth, params)) };
  }

  // Legacy Facts & Vault REST
  if (resource === 'facts' && segs.length === 1 && method === 'POST') {
    return { matched: true, status: 201, body: engine.recordFact(actor(auth, params)) };
  }
  if (resource === 'facts' && segs.length === 2 && id === 'disputes' && method === 'GET') {
    const out = engine.listDisputes(actor(auth, params));
    return { matched: true, status: 200, body: { disputes: out.items, ...out } };
  }
  if (resource === 'facts' && segs.length === 2 && id === 'disputes' && method === 'POST') {
    return { matched: true, status: 200, body: engine.resolveFact(actor(auth, params)) };
  }
  if (resource === 'vault' && segs.length === 2 && id === 'branches' && method === 'POST') {
    return { matched: true, status: 201, body: engine.createVaultNode(actor(auth, params)) };
  }
  if (resource === 'vault' && segs.length === 4 && id === 'branches' && sub === 'records' && method === 'POST') {
    return { matched: true, status: 201, body: engine.writeVaultRecord({ ...actor(auth, params), branchId: action }) };
  }
  if (resource === 'vault' && segs.length === 4 && id === 'branches' && sub === 'records' && method === 'GET') {
    const out = engine.listVaultRecords({ ...actor(auth, params), branchId: action });
    return { matched: true, status: 200, body: { records: out.items, ...out } };
  }
  if (resource === 'vault' && segs.length === 2 && id === 'branch-acl' && method === 'POST') {
    const target = params.targetPrincipalId ?? params.target ?? params.principalId;
    return { matched: true, status: 200, body: engine.setVaultAcl({ ...actor(auth, params), target }) };
  }

  return { matched: false };
}
