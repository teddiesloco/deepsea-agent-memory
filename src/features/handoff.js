// Versioned continuation handoffs built on encrypted CAS sources (zero DDL changes, SQLite + Postgres parity).
import { assertNoSensitive, assertPure } from '../purity_gate.js';
import { invalid } from '../errors.js';
import { checkId, checkText, clampLimit } from '../util.js';

const MAX_LIST_ITEMS = 50;
const MAX_ITEM_CHARS = 500;
const COMMIT_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

function handoffSourceId(taskId) {
  const safeTask = checkId(taskId, 'taskId');
  if (safeTask.length > 120) {
    throw invalid('taskId must be at most 120 characters', { field: 'taskId', max: 120 });
  }
  return `handoff_${safeTask}`;
}

function normalizeStringList(val, field) {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val)) throw invalid(`${field} must be an array of strings`, { field });
  if (val.length > MAX_LIST_ITEMS) {
    throw invalid(`${field} exceeds max ${MAX_LIST_ITEMS} items`, { field, max: MAX_LIST_ITEMS });
  }
  const out = [];
  for (let i = 0; i < val.length; i += 1) {
    const item = checkText(val[i], `${field}[${i}]`, MAX_ITEM_CHARS).trim();
    assertNoSensitive(item, `${field}[${i}]`);
    out.push(item);
  }
  return out;
}

function optionalShortString(val, field, maxLen = 128) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val !== 'string') throw invalid(`${field} must be a string`, { field });
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw invalid(`${field} is too long`, { field, max: maxLen });
  assertNoSensitive(trimmed, field);
  return trimmed;
}

function formatHandoffContent({ taskId, project, branch, commitSha, summary, completed, nextSteps, blockers, evidence }) {
  const lines = [
    `Handoff Task: ${taskId}`,
    ...(project ? [`Project: ${project}`] : []),
    ...(branch ? [`Branch: ${branch}`] : []),
    ...(commitSha ? [`Commit: ${commitSha}`] : []),
    `Summary: ${summary}`,
  ];
  const addSection = (title, items) => {
    if (!items.length) return;
    lines.push(`${title}:`);
    for (const item of items) lines.push(`- ${item}`);
  };
  addSection('Completed', completed);
  addSection('Next Steps', nextSteps);
  addSection('Blockers', blockers);
  addSection('Evidence', evidence);
  return lines.join('\n');
}

function readLatestChunkText(engine, scopeId, sourceId, revision) {
  for (const layer of ['L2', 'L1']) {
    const rows = engine.db.prepare(
      `SELECT id, text_cipher FROM source_chunks
       WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = ? AND retracted_at IS NULL
       ORDER BY ordinal ASC`,
    ).all(scopeId, sourceId, revision, layer);
    if (rows.length) {
      return rows.map((r) => engine.dec(scopeId, r.id, r.text_cipher)).join('\n\n');
    }
  }
  return '';
}

function decryptHandoffMeta(engine, scopeId, row) {
  if (!row.meta_cipher) return null;
  try {
    return JSON.parse(engine.dec(scopeId, row.id, row.meta_cipher));
  } catch {
    return null;
  }
}

export const handoffMethods = {
  /** Saves or revises a structured continuation handoff in encrypted versioned CAS storage. */
  saveContinuationHandoff(args = {}) {
    const { scopeId, principalId, session } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);

    const taskId = checkId(args.taskId, 'taskId');
    const sourceId = handoffSourceId(taskId);
    const summary = checkText(args.summary, 'summary', 8000).trim();
    assertPure(summary, { field: 'summary' });

    const project = optionalShortString(args.project, 'project', 128);
    const branch = optionalShortString(args.branch, 'branch', 128);
    const commitSha = optionalShortString(args.commitSha, 'commitSha', 64);
    if (commitSha && !COMMIT_SHA_RE.test(commitSha)) {
      throw invalid('commitSha must be 7..40 hex characters', { field: 'commitSha' });
    }

    const completed = normalizeStringList(args.completed, 'completed');
    const nextSteps = normalizeStringList(args.nextSteps, 'nextSteps');
    const blockers = normalizeStringList(args.blockers, 'blockers');
    const evidence = normalizeStringList(args.evidence, 'evidence');

    const content = formatHandoffContent({
      taskId, project, branch, commitSha, summary, completed, nextSteps, blockers, evidence,
    });
    assertPure(content, { field: 'content' });

    const savedAt = this.now();
    const meta = {
      handoffVersion: 1,
      taskId,
      ...(project ? { project } : {}),
      ...(branch ? { branch } : {}),
      ...(commitSha ? { commitSha } : {}),
      completed,
      nextSteps,
      blockers,
      evidence,
      savedAt,
    };

    const existing = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
    let ingestArgs = {
      scopeId,
      sourceId,
      kind: 'handoff',
      content,
      meta,
      principalId,
      session,
      extractLessons: false,
    };
    if (existing) {
      if (existing.kind !== 'handoff') {
        throw invalid('sourceId already exists with a different kind', { field: 'taskId', sourceId });
      }
      const existingMeta = decryptHandoffMeta(this, scopeId, existing);
      const { savedAt: _ignoredPrev, ...prevWithoutTime } = existingMeta || {};
      const { savedAt: _ignoredCurr, ...currWithoutTime } = meta;
      if (!existing.retracted_at
        && existing.content_hash === this.hash(content)
        && JSON.stringify(prevWithoutTime) === JSON.stringify(currWithoutTime)) {
        return {
          sourceId,
          taskId,
          revision: existing.revision,
          status: 'duplicate',
          savedAt: existingMeta?.savedAt ?? existing.updated_at,
        };
      }
      ingestArgs.revision = existing.revision + 1;
    }

    const res = this.ingestSource(ingestArgs);
    return {
      sourceId,
      taskId,
      revision: res.revision,
      status: res.status || 'ok',
      savedAt,
    };
  },

  /** Retrieves the latest continuation handoff for a scope (or a specific taskId). */
  latestContinuationHandoff({ scopeId, taskId, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    const privClause = deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')";
    let row;
    if (taskId !== undefined && taskId !== null && taskId !== '') {
      const sourceId = handoffSourceId(taskId);
      row = this.db.prepare(
        `SELECT * FROM sources WHERE scope_id = ? AND source_id = ? AND kind = 'handoff' AND retracted_at IS NULL${privClause} LIMIT 1`,
      ).get(scopeId, sourceId);
    } else {
      row = this.db.prepare(
        `SELECT * FROM sources WHERE scope_id = ? AND kind = 'handoff' AND retracted_at IS NULL${privClause} ORDER BY updated_at DESC, revision DESC, source_id ASC LIMIT 1`,
      ).get(scopeId);
    }
    if (!row) return { found: false, handoff: null };

    const meta = decryptHandoffMeta(this, scopeId, row);
    const content = readLatestChunkText(this, scopeId, row.source_id, row.revision);
    return {
      found: true,
      sourceId: row.source_id,
      taskId: meta?.taskId ?? row.source_id.replace(/^handoff_/, ''),
      revision: row.revision,
      updatedAt: row.updated_at,
      handoff: meta,
      content,
    };
  },

  /** Lists non-retracted continuation handoffs in a scope ordered by most recently updated. */
  listContinuationHandoffs({ scopeId, limit = 20, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    const lim = clampLimit(limit, 20);
    const privClause = deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')";
    const rows = this.db.prepare(
      `SELECT * FROM sources WHERE scope_id = ? AND kind = 'handoff' AND retracted_at IS NULL${privClause}
       ORDER BY updated_at DESC, revision DESC, source_id ASC LIMIT ?`,
    ).all(scopeId, lim);

    const items = rows.map((row) => {
      const meta = decryptHandoffMeta(this, scopeId, row);
      return {
        sourceId: row.source_id,
        taskId: meta?.taskId ?? row.source_id.replace(/^handoff_/, ''),
        revision: row.revision,
        updatedAt: row.updated_at,
        handoff: meta,
      };
    });
    return { items };
  },
};
