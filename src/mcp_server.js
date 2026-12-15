// MCP bridge over stdio: JSON-RPC 2.0, one message per line. Tools call the engine with the configured principal.
import { createInterface } from 'node:readline';
import { errorBody, invalid } from './errors.js';
import { clampLimit } from './util.js';
import { DEFAULT_BRIDGE_URL } from './legacy_compat.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
export const LATEST_MCP_PROTOCOL_VERSION = '2026-07-28';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Negotiates MCP protocol version; omitted or unknown non-date requests fall back to legacy '2024-11-05'. */
export function negotiateProtocolVersion(requested) {
  if (typeof requested !== 'string') return MCP_PROTOCOL_VERSIONS[0];
  const clean = requested.trim();
  if (!clean) return MCP_PROTOCOL_VERSIONS[0];
  if (MCP_PROTOCOL_VERSIONS.includes(clean)) return clean;
  if (!ISO_DATE_RE.test(clean)) return MCP_PROTOCOL_VERSIONS[0];
  let chosen = MCP_PROTOCOL_VERSIONS[0];
  for (const v of MCP_PROTOCOL_VERSIONS) {
    if (v <= clean) chosen = v;
  }
  return chosen;
}

/** Base URL of the live `deepsea serve` that bin/deepsea-http-mcp.mjs forwards to. Loopback only. */
export function resolveBridgeBaseUrl(env = process.env) {
  const raw = (env.DEEPSEA_URL || env.DEEPSEA_CLOUD_URL || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, '');
  const u = new URL(raw);
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    throw new Error('DEEPSEA_URL must be loopback');
  }
  return u.origin;
}

export const MCP_TOOLS = Object.freeze([
  {
    name: 'memory_ingest',
    description: 'Ingest a text source into a scope (through the purity gate).',
    inputSchema: { type: 'object', required: ['scopeId', 'content'], properties: { scopeId: { type: 'string' }, sourceId: { type: 'string' }, kind: { type: 'string' }, content: { type: 'string' }, revision: { type: 'integer' } } },
    call: (e, a, ctx) => e.ingestSource({ ...a, ...ctx }),
  },
  {
    name: 'memory_recall',
    description: 'Recall memories in a scope, with a trusted frame and budget.',
    inputSchema: { type: 'object', required: ['scopeId', 'query'], properties: { scopeId: { type: 'string' }, query: { type: 'string' }, budget: { type: 'string', enum: ['low', 'mid', 'high'] }, limit: { type: 'integer' }, personKey: { type: 'string' }, headroom: { description: 'Optional deterministic context compression (boolean or options object).' } } },
    call: (e, a, ctx) => e.recall({ ...a, ...ctx }),
  },
  {
    name: 'memory_ask',
    description: 'Single-turn Q&A: an extractive answer with citations.',
    inputSchema: { type: 'object', required: ['scopeId', 'question'], properties: { scopeId: { type: 'string' }, question: { type: 'string' }, budget: { type: 'string' }, personKey: { type: 'string' } } },
    call: (e, a, ctx) => e.ask({ ...a, ...ctx }),
  },
  {
    name: 'memory_lesson_record',
    description: 'Record or revise a lesson (directive/preference/correction/context) with optional structured fields (context, mistake, fix, reason) and supersession.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'branch', 'sourceIds'],
      properties: {
        scopeId: { type: 'string' },
        lessonId: { type: 'string' },
        revision: { type: 'integer' },
        branch: { type: 'string', enum: ['directive', 'preference', 'correction', 'context'] },
        text: { type: 'string' },
        context: { type: 'string' },
        mistake: { type: 'string' },
        fix: { type: 'string' },
        reason: { type: 'string' },
        supersedesLessonId: { type: 'string' },
        supersededBy: { type: 'string' },
        sourceIds: { type: 'array', items: { type: 'string' } },
      },
    },
    call: (e, a, ctx) => e.recordLesson({ ...a, ...ctx }),
  },
  {
    name: 'memory_lesson_list',
    description: 'List active lessons in a scope (optionally filtered by branch or including superseded lessons).',
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: {
        scopeId: { type: 'string' },
        branch: { type: 'string', enum: ['directive', 'preference', 'correction', 'context'] },
        limit: { type: 'integer' },
        cursor: { type: 'string' },
        includeSuperseded: { type: 'boolean' },
        sortBy: { type: 'string', enum: ['recent', 'recurrence'] },
        needsEscalationOnly: { type: 'boolean' },
        minRecurrence: { type: 'integer', minimum: 0 },
        escalationThreshold: { type: 'integer', minimum: 1 },
      },
    },
    call: (e, a, ctx) => e.listLessons({
      scopeId: a.scopeId,
      branch: a.branch,
      limit: a.limit,
      cursor: a.cursor,
      includeSuperseded: a.includeSuperseded,
      sortBy: a.sortBy,
      needsEscalationOnly: a.needsEscalationOnly,
      minRecurrence: a.minRecurrence,
      escalationThreshold: a.escalationThreshold,
      ...ctx,
    }),
  },
  {
    name: 'memory_lesson_outcome',
    description: 'Record the outcome of applying a lesson (applied | improved | still_failing) and optionally mark it supersededBy another lesson.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'lessonId', 'outcome'],
      properties: {
        scopeId: { type: 'string' },
        lessonId: { type: 'string' },
        outcome: { type: 'string', enum: ['applied', 'improved', 'still_failing'] },
        supersededBy: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.recordLessonOutcome({ ...a, ...ctx }),
  },
  {
    name: 'memory_trace',
    description: 'Trace source → revision → chunk.',
    inputSchema: { type: 'object', required: ['scopeId', 'sourceId'], properties: { scopeId: { type: 'string' }, sourceId: { type: 'string' } } },
    call: (e, a, ctx) => e.traceProvenance({ ...a, ...ctx }),
  },
  {
    name: 'memory_retract',
    description: 'Revoke a source; its memories vanish from results immediately.',
    inputSchema: { type: 'object', required: ['scopeId', 'sourceId'], properties: { scopeId: { type: 'string' }, sourceId: { type: 'string' } } },
    call: (e, a, ctx) => e.retractSource({ ...a, ...ctx }),
  },
  {
    name: 'memory_append',
    description: 'Incrementally append content to a live source while keeping the previous chunks and vectors intact.',
    inputSchema: { type: 'object', required: ['scopeId', 'sourceId', 'content'], properties: { scopeId: { type: 'string' }, sourceId: { type: 'string' }, content: { type: 'string' }, revision: { type: 'integer' } } },
    call: (e, a, ctx) => e.appendSource({ ...a, ...ctx }),
  },
  {
    name: 'memory_open_evidence',
    description: 'Open a citation by its ev1_* handle, re-checking ACL, revision freshness and neighbouring passages.',
    inputSchema: { type: 'object', required: ['handle'], properties: { handle: { type: 'string' }, context: { type: 'integer', minimum: 0, maximum: 3 } } },
    call: (e, a, ctx) => e.openEvidence({ ...a, ...ctx }),
  },
  {
    name: 'memory_recall_multi',
    description: 'Multi-scope recall with the token budget split evenly and ACL checked per scope.',
    inputSchema: { type: 'object', required: ['scopeIds', 'query'], properties: { scopeIds: { type: 'array', items: { type: 'string' } }, query: { type: 'string' }, budget: { type: 'string', enum: ['low', 'mid', 'high'] }, limit: { type: 'integer' } } },
    call: (e, a, ctx) => e.recallMultiScope({ ...a, ...ctx }),
  },
  {
    name: 'memory_consolidate',
    description: 'Run loss-proof 4-step long-term knowledge consolidation (Digest -> Store -> Index -> Promote).',
    inputSchema: { type: 'object', required: ['scopeId'], properties: { scopeId: { type: 'string' }, maxRecords: { type: 'integer' }, minRecords: { type: 'integer' } } },
    call: (e, a, ctx) => e.consolidateScope({ ...a, ...ctx }),
  },
  {
    name: 'memory_reflect',
    description: 'Knowledge synthesis with contradiction detection, ev1_* citations and optional saving of a Living Mental Model.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'query'],
      properties: {
        scopeId: { type: 'string' },
        query: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'deterministic', 'llm'] },
        budget: { type: 'string', enum: ['low', 'mid', 'high'] },
        limit: { type: 'integer' },
        saveAsModelKey: { type: 'string' },
        title: { type: 'string' },
        branchId: { type: 'string' },
        recordContradictionsAsDisputes: { type: 'boolean' },
      },
    },
    call: (e, a, ctx) => e.reflect({ ...a, ...ctx }),
  },
  {
    name: 'memory_mental_model',
    description: 'Compile, read or list Living Mental Models in a scope (action: compile | get | list).',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'action'],
      properties: {
        scopeId: { type: 'string' },
        action: { type: 'string', enum: ['compile', 'get', 'list'] },
        modelKey: { type: 'string' },
        topic: { type: 'string' },
        title: { type: 'string' },
        branchId: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'deterministic', 'llm'] },
        limit: { type: 'integer' },
        budget: { type: 'string', enum: ['low', 'mid', 'high'] },
        includeStale: { type: 'boolean' },
      },
    },
    call: (e, a, ctx) => {
      if (a.action === 'compile') return e.compileMentalModel({ ...a, ...ctx });
      if (a.action === 'get') return e.getMentalModel({ ...a, ...ctx });
      if (a.action === 'list') return e.listMentalModels({ ...a, ...ctx });
      throw invalid("action must be 'compile' | 'get' | 'list'", { field: 'action' });
    },
  },
  {
    name: 'memory_recall_layered',
    description: 'Hierarchical L0/L1/L2 recall within a token budget (auto | L0 | L1 | L2).',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'query'],
      properties: {
        scopeId: { type: 'string' },
        query: { type: 'string' },
        depth: { type: 'string', enum: ['auto', 'L0', 'L1', 'L2'] },
        budget: { type: 'string', enum: ['low', 'mid', 'high'] },
        limit: { type: 'integer' },
        maxTokens: { type: 'integer' },
        maxChars: { type: 'integer' },
        headroom: { description: 'Optional deterministic context compression (boolean or options object).' },
        withProbes: { type: 'boolean', description: 'When true, evaluates compression fidelity probes across dates, numbers, identifiers, decisions, and entities.' },
      },
    },
    call: (e, a, ctx) => e.recallLayered({ ...a, ...ctx }),
  },
  {
    name: 'memory_browse',
    description: 'Browse the hierarchical knowledge tree (sources, lessons, facts, Vault branches) in a scope.',
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: {
        scopeId: { type: 'string' },
        prefix: { type: 'string' },
        kind: { type: 'string' },
        limit: { type: 'integer' },
        cursor: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.browseHierarchy({ ...a, ...ctx }),
  },
  {
    name: 'memory_drill_down',
    description: 'Drill down into the L0/L1/L2 chunk layers of a specific source.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'sourceId'],
      properties: {
        scopeId: { type: 'string' },
        sourceId: { type: 'string' },
        layer: { type: 'string', enum: ['L0', 'L1', 'L2'] },
        ordinals: { type: 'array', items: { type: 'integer' } },
      },
    },
    call: (e, a, ctx) => e.drillDownSource({ ...a, ...ctx }),
  },
  {
    name: 'memory_fact_record',
    description: 'Record a verified fact with authority rank and temporal validity.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'subject', 'predicate', 'value'],
      properties: {
        scopeId: { type: 'string' },
        subject: { type: 'string' },
        predicate: { type: 'string' },
        value: { type: 'string' },
        authorityRank: { type: ['integer', 'string'] },
        validFrom: { type: ['integer', 'string'] },
        validUntil: { type: ['integer', 'string'] },
        eventDate: { type: ['integer', 'string'] },
      },
    },
    call: (e, a, ctx) => e.recordFact({ ...a, ...ctx }),
  },
  {
    name: 'memory_vault_write',
    description: 'Write an encrypted record into a Vault leaf branch under branch ACL control.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'branchId', 'text'],
      properties: {
        scopeId: { type: 'string' },
        branchId: { type: 'string' },
        text: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.writeVaultRecord({ ...a, ...ctx }),
  },
  {
    name: 'memory_vault_pack',
    description: 'Pack Vault context (SNAP + record window) with 0 extra tool calls.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'branchIds'],
      properties: {
        scopeId: { type: 'string' },
        branchIds: { type: 'array', items: { type: 'string' } },
        snapMode: { type: 'string' },
        recordsWindow: { type: 'string' },
        keyword: { type: 'string' },
        maxChars: { type: 'integer' },
      },
    },
    call: (e, a, ctx) => e.packVaultContext({ ...a, ...ctx }),
  },
  {
    name: 'memory_distill_batch',
    description: 'Run batch conversation distillation into a leaf Vault branch and update the live SNAP.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'threadId'],
      properties: {
        scopeId: { type: 'string' },
        threadId: { type: 'string' },
        targetBranchId: { type: 'string' },
        maxTurns: { type: 'integer' },
      },
    },
    call: (e, a, ctx) => e.runChatBatchDistill({ ...a, ...ctx }),
  },
  {
    name: 'memory_kg_as_of',
    description: 'Query entities and relations of the versioned knowledge graph as of the asOf instant.',
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: {
        scopeId: { type: 'string' },
        asOf: { type: ['integer', 'string'] },
        query: { type: 'string' },
        entityType: { type: 'string' },
        limit: { type: 'integer' },
      },
    },
    call: (e, a, ctx) => e.queryEntitiesAsOf({ ...a, ...ctx }),
  },
  {
    name: 'memory_person_consent',
    description: 'Set the consent state (owner|staff|consented|none) for a person; owner only. none deletes that person\'s profile.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'personKey', 'consent'],
      properties: {
        scopeId: { type: 'string' },
        personKey: { type: 'string' },
        consent: { type: 'string', enum: ['owner', 'staff', 'consented', 'none'] },
        consentRef: { type: 'string' },
        displayName: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.setPersonConsent({ ...a, ...ctx }),
  },
  {
    name: 'memory_person_profile',
    description: 'Read the living profile of a person (with citations); an empty personKey lists people with a consent decision.',
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: { scopeId: { type: 'string' }, personKey: { type: 'string' } },
    },
    call: (e, a, ctx) => (a.personKey ? e.getPersonProfile({ ...a, ...ctx }) : e.listPersons({ ...a, ...ctx })),
  },
  {
    name: 'memory_ingest_media',
    description: 'Remember an image (jpeg/png/webp) or short video (mp4/quicktime/webm) sent as base64; returns a jobId, the content is read in the background and becomes a source of kind media.',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'mime', 'dataBase64'],
      properties: {
        scopeId: { type: 'string' },
        mime: { type: 'string', enum: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm'] },
        dataBase64: { type: 'string' },
        caption: { type: 'string' },
        personKeys: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        sourceId: { type: 'string' },
        eventDate: { type: ['integer', 'string'] },
      },
    },
    call: (e, a, ctx) => e.ingestMedia({ ...a, ...ctx }),
  },
  {
    name: 'memory_media_status',
    description: 'Check the processing progress of a submitted image/video (queued | processing | done | failed).',
    inputSchema: { type: 'object', required: ['scopeId', 'jobId'], properties: { scopeId: { type: 'string' }, jobId: { type: 'string' } } },
    call: (e, a, ctx) => e.mediaStatus({ ...a, ...ctx }),
  },
  {
    name: 'memory_scope_settings',
    description: 'Read the effective settings of a scope (mediaEnabled, mediaStoreRaw, ...) or, when a patch is given and the caller is the owner, override settings (null value = back to default).',
    inputSchema: { type: 'object', required: ['scopeId'], properties: { scopeId: { type: 'string' }, patch: { type: 'object' } } },
    call: (e, a, ctx) => (a.patch === undefined ? e.getScopeSettings({ ...a, ...ctx }) : e.setScopeSettings({ ...a, ...ctx })),
  },
  {
    name: 'memory_handoff_save',
    description: 'Save or revise a structured continuation handoff for seamless multi-session resume (encrypted CAS source, kind=handoff).',
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'taskId', 'summary'],
      properties: {
        scopeId: { type: 'string' },
        taskId: { type: 'string' },
        project: { type: 'string' },
        summary: { type: 'string' },
        completed: { type: 'array', items: { type: 'string' } },
        nextSteps: { type: 'array', items: { type: 'string' } },
        blockers: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'array', items: { type: 'string' } },
        branch: { type: 'string' },
        commitSha: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.saveContinuationHandoff({
      scopeId: a.scopeId,
      taskId: a.taskId,
      project: a.project,
      summary: a.summary,
      completed: a.completed,
      nextSteps: a.nextSteps,
      blockers: a.blockers,
      evidence: a.evidence,
      branch: a.branch,
      commitSha: a.commitSha,
      ...ctx,
    }),
  },
  {
    name: 'memory_handoff_latest',
    description: 'Fetch the latest continuation handoff for a scope or a specific taskId.',
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: {
        scopeId: { type: 'string' },
        taskId: { type: 'string' },
      },
    },
    call: (e, a, ctx) => e.latestContinuationHandoff({ scopeId: a.scopeId, taskId: a.taskId, ...ctx }),
  },
]);

/** Handles one JSON-RPC message; returns the response, or null for a notification. */
export async function handleMcpMessage(engine, msg, { principalId, session, deviceLocal = true } = {}) {
  const hasId = Boolean(msg && typeof msg === 'object' && !Array.isArray(msg));
  const msgId = hasId ? msg.id : undefined;
  const reply = (result) => ({ jsonrpc: '2.0', id: msgId, result });
  const fail = (code, message, data) => ({ jsonrpc: '2.0', id: msgId ?? null, error: { code, message, ...(data ? { data } : {}) } });
  if (!hasId || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
  if (msg.id === undefined) return null;
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: negotiateProtocolVersion(msg.params?.protocolVersion),
        serverInfo: { name: 'deepsea-memory', version: '1.1.0-dev' },
        capabilities: { tools: { listChanged: false } },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: MCP_TOOLS.map(({ call, ...t }) => t) });
    case 'tools/call': {
      const tool = MCP_TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, 'unknown tool');
      const rawArgs = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
      const args = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        if (k.startsWith('_')) continue;
        if (k === 'principalId' || k === 'system' || k === 'deviceLocal' || k === 'session' || k === 'stripPatterns' || k === 'now') continue;
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        args[k] = v;
      }
      if (args.limit !== undefined) args.limit = clampLimit(args.limit);
      try {
        const out = await tool.call(engine, args, { principalId, session, deviceLocal: Boolean(deviceLocal), system: false });
        return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: JSON.stringify(errorBody(err)) }], isError: true });
      }
    }
    default:
      return fail(-32601, 'method not found');
  }
}

/** Handles either one JSON-RPC message or a JSON-RPC batch array. Returns null if only notifications were sent. */
export const MAX_MCP_BATCH_ITEMS = 32;

export async function handleMcpPayload(engine, payload, ctx = {}) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    if (payload.length > MAX_MCP_BATCH_ITEMS) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch size exceeds limit' } };
    const replies = [];
    for (const item of payload) {
      const res = await handleMcpMessage(engine, item, ctx);
      if (res !== null) replies.push(res);
    }
    return replies.length ? replies : null;
  }
  return handleMcpMessage(engine, payload, ctx);
}

export function runMcpServer(engine, { input = process.stdin, output = process.stdout, principalId, session } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
        return;
      }
      try {
        const res = await handleMcpMessage(engine, msg, { principalId, session });
        if (res) output.write(`${JSON.stringify(res)}\n`);
      } catch {
        const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? (msg.id ?? null) : null;
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } })}\n`);
      }
    }).catch(() => undefined);
  });
  return new Promise((resolve) => rl.on('close', () => chain.then(resolve, resolve)));
}

/** Resolves to the promise's value, or to undefined once `ms` have passed. The timer never keeps the process alive. */
function withDeadline(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, ms)); timer.unref?.(); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * `deepsea mcp` runtime: serves MCP over stdio like runMcpServer, and also runs the background workers that turn
 * writes into searchable vectors (embedding queue) and process media jobs. Without them a stdio-only server would
 * leave every write in the queue. Jobs are claimed atomically (BEGIN IMMEDIATE + UPDATE ... WHERE status = 'pending'),
 * so these workers can share one database file with `deepsea serve`. On exit the final drain and the media-worker stop
 * together get at most `exitBudgetMs`: a slow embedding or vision call must not keep the agent's MCP client waiting;
 * whatever is left stays queued (or leased, then reclaimed after the lease) for the next process.
 */
export async function runMcpServerWithWorkers(engine, { workerIntervalMs = 1000, mediaIntervalMs = 5000, finalDrainPasses = 20, exitBudgetMs = 3000, ...options } = {}) {
  engine.startWorker({ intervalMs: workerIntervalMs });
  const mediaWorker = engine.mediaClient ? engine.startMediaWorker({ intervalMs: mediaIntervalMs }) : null;
  try {
    await runMcpServer(engine, options);
  } finally {
    clearInterval(engine.timer);
    engine.timer = null;
    const deadline = Date.now() + exitBudgetMs;
    const drain = async () => {
      for (let i = 0; i < finalDrainPasses && Date.now() < deadline; i += 1) {
        let out;
        try { out = await engine.drainQueue({}); } catch { break; }
        if (!out.processed) break;
      }
    };
    await withDeadline(Promise.all([mediaWorker?.stop(), drain()]), exitBudgetMs);
  }
}
