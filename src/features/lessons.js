// 4-branch lessons with provenance: directive / preference / correction / context.
import { assertPure } from '../purity_gate.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { randomId } from '../crypto.js';
import { checkId, checkText, clampLimit } from '../util.js';
import { decodeCursor, encodeCursor } from '../cursor.js';

export const LESSON_BRANCHES = Object.freeze(['directive', 'preference', 'correction', 'context']);
export const LESSON_OUTCOMES = Object.freeze(['applied', 'improved', 'still_failing']);
export const LESSON_SORT_MODES = Object.freeze(['recent', 'recurrence']);

const DETAIL_FIELDS = Object.freeze(['context', 'mistake', 'fix', 'reason']);
const DETAIL_MAX_CHARS = 4000;

const RULES = [
  ['correction', /(?:^|[\s,.;:])(?:đính chính|sửa lại|nhầm rồi|không phải .{1,40} mà là|correction|actually)(?=$|[\s,.;:])/u],
  ['directive', /(?:^|[\s,.;:])(?:luôn luôn|luôn|không được|cấm|đừng|hãy|từ nay|bắt buộc|always|never|must|do not)(?=$|[\s,.;:])/u],
  ['preference', /(?:^|[\s,.;:])(?:thích|ưu tiên|muốn|prefers?|likes?)(?=$|[\s,.;:])/u],
];

/** Lesson branch of a sentence, or null if it is not an actionable instruction. */
export function detectLessonBranch(sentence) {
  const s = String(sentence ?? '').normalize('NFC').toLowerCase();
  for (const [branch, re] of RULES) if (re.test(s)) return branch;
  return null;
}

/** Canonical text form used for HMAC-keyed lesson deduplication. */
export function normalizeLessonText(text) {
  return String(text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Synthesizes a readable summary line when structured fields are given without an explicit `text`. */
export function composeLessonText({ context, mistake, fix, reason } = {}) {
  const parts = [
    context ? `Context: ${context}` : '',
    mistake ? `Mistake: ${mistake}` : '',
    fix ? `Fix: ${fix}` : '',
    reason ? `Reason: ${reason}` : '',
  ].filter(Boolean);
  return parts.join(' | ');
}

/** Full searchable text indexed into island_keys for a lesson. */
export function formatLessonIndexText({ text, context, mistake, fix, reason } = {}) {
  const parts = [];
  const seen = new Set();
  for (const v of [text, context, mistake, fix, reason]) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    const norm = normalizeLessonText(trimmed);
    if (seen.has(norm)) continue;
    seen.add(norm);
    parts.push(trimmed);
  }
  return parts.join('\n');
}

function parseOptionalDetailField(args, field) {
  if (!Object.hasOwn(args, field) || args[field] === undefined) return { provided: false, value: null };
  const raw = args[field];
  if (raw === null) return { provided: true, value: null };
  if (typeof raw !== 'string') throw invalid(`${field} must be a string`, { field });
  const trimmed = raw.trim();
  if (!trimmed) return { provided: true, value: null };
  const checked = checkText(trimmed, field, DETAIL_MAX_CHARS);
  assertPure(checked, { field });
  return { provided: true, value: checked };
}

function encLessonDetail(engine, scopeId, rowId, field, value) {
  if (!value) return null;
  return engine.enc(scopeId, `${rowId}:${field}`, value);
}

export function decLessonDetail(engine, scopeId, rowId, field, cipher) {
  if (!cipher) return null;
  return engine.dec(scopeId, `${rowId}:${field}`, cipher);
}

function hashOfLessonRow(engine, scopeId, row) {
  if (row.text_hash) return row.text_hash;
  return engine.hash(normalizeLessonText(engine.dec(scopeId, row.id, row.text_cipher)));
}

function findActiveLessonByBranchHash(engine, scopeId, branch, textHash) {
  const fast = engine.db.prepare(`SELECT * FROM deepsea_lessons
    WHERE scope_id = ? AND branch = ? AND text_hash = ? AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL
    ORDER BY created_at DESC, id DESC LIMIT 1`).get(scopeId, branch, textHash);
  if (fast) return fast;
  // Backwards compatibility for pre-migration rows whose text_hash is NULL.
  const legacy = engine.db.prepare(`SELECT * FROM deepsea_lessons
    WHERE scope_id = ? AND branch = ? AND text_hash IS NULL AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL
    ORDER BY created_at DESC, id DESC`).all(scopeId, branch);
  for (const row of legacy) {
    if (hashOfLessonRow(engine, scopeId, row) === textHash) return row;
  }
  return null;
}

function findPriorAutoLessonForSource(engine, scopeId, sourceId, branch, textHash) {
  return engine.db.prepare(`SELECT l.lesson_id, MAX(l.revision) AS max_rev
    FROM deepsea_lessons l
    WHERE l.scope_id = ? AND l.auto_extracted = 1 AND l.branch = ? AND l.text_hash = ? AND l.retracted_at IS NULL
      AND EXISTS (SELECT 1 FROM json_each(l.source_ids) je WHERE je.value = ?)
    GROUP BY l.lesson_id
    ORDER BY MAX(l.updated_at) DESC, l.lesson_id DESC
    LIMIT 1`).get(scopeId, branch, textHash, sourceId);
}

function extractUniqueAutoCandidates(engine, sentences) {
  const candidates = new Map();
  for (const sentence of sentences || []) {
    const raw = typeof sentence === 'string' ? sentence : sentence?.text;
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const branch = detectLessonBranch(text);
    if (!branch) continue;
    const textHash = engine.hash(normalizeLessonText(text));
    const key = `${branch}\0${textHash}`;
    if (!candidates.has(key)) candidates.set(key, { key, branch, text, textHash });
  }
  return candidates;
}

export const lessonMethods = {
  insertLesson({
    scopeId,
    lessonId,
    branch,
    text,
    sourceIds,
    revision,
    context = null,
    mistake = null,
    fix = null,
    reason = null,
    supersededBy = null,
    autoExtracted = false,
  }) {
    const t = this.now();
    const id = randomId('lsr');
    const isCurrent = supersededBy ? 0 : 1;
    const prior = this.db.prepare('SELECT id FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1').all(scopeId, lessonId);
    this.db.prepare('UPDATE deepsea_lessons SET is_current = 0, updated_at = ? WHERE scope_id = ? AND lesson_id = ? AND is_current = 1').run(t, scopeId, lessonId);
    if (typeof this.unindexIslandItem === 'function') {
      this.unindexIslandItem(scopeId, 'lesson', lessonId);
      for (const prev of prior) this.unindexIslandItem(scopeId, 'lesson', prev.id);
    }
    const textHash = this.hash(normalizeLessonText(text));
    this.db.prepare(`INSERT INTO deepsea_lessons (
      id, scope_id, lesson_id, branch, revision, text_cipher, source_ids, is_current,
      context_cipher, mistake_cipher, fix_cipher, reason_cipher, superseded_by,
      text_hash, auto_extracted, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      scopeId,
      lessonId,
      branch,
      revision,
      this.enc(scopeId, id, text),
      JSON.stringify(sourceIds),
      isCurrent,
      encLessonDetail(this, scopeId, id, 'context', context),
      encLessonDetail(this, scopeId, id, 'mistake', mistake),
      encLessonDetail(this, scopeId, id, 'fix', fix),
      encLessonDetail(this, scopeId, id, 'reason', reason),
      supersededBy ?? null,
      textHash,
      autoExtracted ? 1 : 0,
      t,
      t,
    );
    if (isCurrent === 1 && typeof this.indexIslandItem === 'function') {
      const idxText = formatLessonIndexText({ text, context, mistake, fix, reason });
      this.indexIslandItem(scopeId, 'lesson', lessonId, idxText, { branchId: branch });
    }
    return { lessonId, revision, ...(supersededBy ? { supersededBy } : {}) };
  },

  /** Marks a live lesson as superseded and removes it from the island search index. Runs inside caller tx. */
  supersedeLessonRow(scopeId, lessonId, supersededBy, now = this.now()) {
    const prior = this.db.prepare('SELECT id FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1').all(scopeId, lessonId);
    if (!prior.length) return 0;
    const changes = this.db.prepare('UPDATE deepsea_lessons SET is_current = 0, superseded_by = ?, updated_at = ? WHERE scope_id = ? AND lesson_id = ? AND is_current = 1')
      .run(supersededBy, now, scopeId, lessonId).changes;
    if (typeof this.unindexIslandItem === 'function') {
      this.unindexIslandItem(scopeId, 'lesson', lessonId);
      for (const prev of prior) this.unindexIslandItem(scopeId, 'lesson', prev.id);
    }
    return changes;
  },

  /**
   * Synchronizes auto-extracted lessons when a source revision is written (ingest/revise/restore):
   * - Keeps unchanged auto-extracted lessons from prior revisions (no duplicates).
   * - Deduplicates against existing active lessons in the scope (linking provenance for auto-extracted ones).
   * - Revives a previously superseded auto-lesson from this source instead of minting duplicates when text returns.
   * - Supersedes stale auto-extracted lessons whose sentences were removed or edited in the new revision.
   */
  syncSourceAutoLessons({ scopeId, sourceId, revision, sentences, allowExtract }) {
    const t = this.now();
    const candidates = allowExtract ? extractUniqueAutoCandidates(this, sentences) : new Map();

    const prevAuto = this.db.prepare(`SELECT l.* FROM deepsea_lessons l
      WHERE l.scope_id = ? AND l.auto_extracted = 1 AND l.is_current = 1 AND l.retracted_at IS NULL AND l.superseded_by IS NULL
        AND EXISTS (SELECT 1 FROM json_each(l.source_ids) je WHERE je.value = ?)`).all(scopeId, sourceId);

    const retainedKeys = new Set();
    const stalePrev = [];
    for (const row of prevAuto) {
      const h = hashOfLessonRow(this, scopeId, row);
      const key = `${row.branch}\0${h}`;
      if (candidates.has(key)) retainedKeys.add(key);
      else stalePrev.push(row);
    }

    let lessons = 0;
    const createdIds = [];
    for (const cand of candidates.values()) {
      if (retainedKeys.has(cand.key)) continue;
      const active = findActiveLessonByBranchHash(this, scopeId, cand.branch, cand.textHash);
      if (active) {
        if (active.auto_extracted === 1) {
          const sids = JSON.parse(active.source_ids || '[]');
          if (!sids.includes(sourceId)) {
            this.insertLesson({
              scopeId,
              lessonId: active.lesson_id,
              branch: active.branch,
              text: this.dec(scopeId, active.id, active.text_cipher),
              sourceIds: [...sids, sourceId],
              revision: active.revision + 1,
              context: decLessonDetail(this, scopeId, active.id, 'context', active.context_cipher),
              mistake: decLessonDetail(this, scopeId, active.id, 'mistake', active.mistake_cipher),
              fix: decLessonDetail(this, scopeId, active.id, 'fix', active.fix_cipher),
              reason: decLessonDetail(this, scopeId, active.id, 'reason', active.reason_cipher),
              autoExtracted: true,
            });
          }
        }
        createdIds.push(active.lesson_id);
        continue;
      }
      const priorSame = findPriorAutoLessonForSource(this, scopeId, sourceId, cand.branch, cand.textHash);
      if (priorSame) {
        const revived = this.insertLesson({
          scopeId,
          lessonId: priorSame.lesson_id,
          branch: cand.branch,
          text: cand.text,
          sourceIds: [sourceId],
          revision: priorSame.max_rev + 1,
          autoExtracted: true,
        });
        createdIds.push(revived.lessonId);
        lessons += 1;
      } else {
        const created = this.insertLesson({
          scopeId,
          lessonId: randomId('les'),
          branch: cand.branch,
          text: cand.text,
          sourceIds: [sourceId],
          revision: 1,
          autoExtracted: true,
        });
        createdIds.push(created.lessonId);
        lessons += 1;
      }
    }

    const replacementRef = createdIds[0] || `source_revision:${sourceId}@${revision}`;
    for (const prev of stalePrev) {
      const remaining = JSON.parse(prev.source_ids || '[]').filter((s) => s !== sourceId);
      if (remaining.length > 0) {
        this.insertLesson({
          scopeId,
          lessonId: prev.lesson_id,
          branch: prev.branch,
          text: this.dec(scopeId, prev.id, prev.text_cipher),
          sourceIds: remaining,
          revision: prev.revision + 1,
          context: decLessonDetail(this, scopeId, prev.id, 'context', prev.context_cipher),
          mistake: decLessonDetail(this, scopeId, prev.id, 'mistake', prev.mistake_cipher),
          fix: decLessonDetail(this, scopeId, prev.id, 'fix', prev.fix_cipher),
          reason: decLessonDetail(this, scopeId, prev.id, 'reason', prev.reason_cipher),
          autoExtracted: true,
        });
      } else {
        this.supersedeLessonRow(scopeId, prev.lesson_id, replacementRef, t);
      }
    }

    return lessons;
  },

  /** Extracts deduplicated auto-lessons from newly appended source sentences. Runs inside caller tx. */
  appendSourceAutoLessons({ scopeId, sourceId, sentences }) {
    const candidates = extractUniqueAutoCandidates(this, sentences);
    let lessons = 0;
    for (const cand of candidates.values()) {
      const active = findActiveLessonByBranchHash(this, scopeId, cand.branch, cand.textHash);
      if (active) {
        if (active.auto_extracted === 1) {
          const sids = JSON.parse(active.source_ids || '[]');
          if (!sids.includes(sourceId)) {
            this.insertLesson({
              scopeId,
              lessonId: active.lesson_id,
              branch: active.branch,
              text: this.dec(scopeId, active.id, active.text_cipher),
              sourceIds: [...sids, sourceId],
              revision: active.revision + 1,
              context: decLessonDetail(this, scopeId, active.id, 'context', active.context_cipher),
              mistake: decLessonDetail(this, scopeId, active.id, 'mistake', active.mistake_cipher),
              fix: decLessonDetail(this, scopeId, active.id, 'fix', active.fix_cipher),
              reason: decLessonDetail(this, scopeId, active.id, 'reason', active.reason_cipher),
              autoExtracted: true,
            });
          }
        }
        continue;
      }
      const priorSame = findPriorAutoLessonForSource(this, scopeId, sourceId, cand.branch, cand.textHash);
      if (priorSame) {
        this.insertLesson({
          scopeId,
          lessonId: priorSame.lesson_id,
          branch: cand.branch,
          text: cand.text,
          sourceIds: [sourceId],
          revision: priorSame.max_rev + 1,
          autoExtracted: true,
        });
      } else {
        this.insertLesson({
          scopeId,
          lessonId: randomId('les'),
          branch: cand.branch,
          text: cand.text,
          sourceIds: [sourceId],
          revision: 1,
          autoExtracted: true,
        });
      }
      lessons += 1;
    }
    return lessons;
  },

  /** Writes or edits a lesson. Editing needs the current `lessonId` + `revision` (CAS) and creates a new revision. */
  recordLesson(args = {}) {
    const { scopeId, principalId, session } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    if (!LESSON_BRANCHES.includes(args.branch)) throw invalid(`branch must be one of ${LESSON_BRANCHES.join(', ')}`);

    const details = {};
    for (const field of DETAIL_FIELDS) details[field] = parseOptionalDetailField(args, field);

    const hasExplicitText = args.text !== undefined && args.text !== null && String(args.text).trim() !== '';
    let explicitText = null;
    if (hasExplicitText) {
      explicitText = checkText(args.text, 'text', 8000);
      assertPure(explicitText, { field: 'text' });
    } else if (args.text !== undefined && args.text !== null && typeof args.text !== 'string') {
      throw invalid('text must be a string', { field: 'text' });
    }

    const supersedesLessonId = args.supersedesLessonId !== undefined && args.supersedesLessonId !== null && args.supersedesLessonId !== ''
      ? checkId(args.supersedesLessonId, 'supersedesLessonId')
      : null;
    const supersededBy = args.supersededBy !== undefined && args.supersededBy !== null && args.supersededBy !== ''
      ? checkId(args.supersededBy, 'supersededBy')
      : null;

    const sourceIds = Array.isArray(args.sourceIds) ? [...new Set(args.sourceIds)] : [];
    if (!sourceIds.length) throw invalid('a lesson needs at least one sourceId', { field: 'sourceIds' });
    for (const s of sourceIds) {
      checkId(s, 'sourceIds[]');
      const row = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, s);
      if (!row || row.retracted_at) throw invalid('every sourceId must name an active source in this scope', { sourceId: s });
    }

    return this.tx(() => {
      if (supersededBy) {
        const target = this.db.prepare('SELECT 1 FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND retracted_at IS NULL LIMIT 1')
          .get(scopeId, supersededBy);
        if (!target) throw invalid('supersededBy must name a lesson in this scope', { field: 'supersededBy', supersededBy });
      }
      if (supersedesLessonId) {
        const old = this.db.prepare('SELECT 1 FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1 AND retracted_at IS NULL')
          .get(scopeId, supersedesLessonId);
        if (!old) throw plainError('NOT_FOUND', 'superseded lesson not found', { supersedesLessonId });
      }

      let out;
      if (args.lessonId !== undefined) {
        checkId(args.lessonId, 'lessonId');
        if (supersededBy && supersededBy === args.lessonId) throw invalid('a lesson cannot supersede itself', { field: 'supersededBy' });
        if (supersedesLessonId && supersedesLessonId === args.lessonId) throw invalid('a lesson cannot supersede itself', { field: 'supersedesLessonId' });
        const cur = this.db.prepare('SELECT * FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1 AND retracted_at IS NULL')
          .get(scopeId, args.lessonId);
        if (!cur) throw plainError('NOT_FOUND', 'lesson not found', { lessonId: args.lessonId });
        if (Number(args.revision) !== cur.revision) throw memoryError(7, 'lesson revision conflict', { lessonId: args.lessonId, current: cur.revision });

        const resolved = {
          context: details.context.provided ? details.context.value : decLessonDetail(this, scopeId, cur.id, 'context', cur.context_cipher),
          mistake: details.mistake.provided ? details.mistake.value : decLessonDetail(this, scopeId, cur.id, 'mistake', cur.mistake_cipher),
          fix: details.fix.provided ? details.fix.value : decLessonDetail(this, scopeId, cur.id, 'fix', cur.fix_cipher),
          reason: details.reason.provided ? details.reason.value : decLessonDetail(this, scopeId, cur.id, 'reason', cur.reason_cipher),
        };
        const anyDetailProvided = DETAIL_FIELDS.some((f) => details[f].provided);
        let text = explicitText;
        if (!text) {
          const composed = anyDetailProvided ? composeLessonText(resolved) : '';
          text = composed || this.dec(scopeId, cur.id, cur.text_cipher);
        }
        out = this.insertLesson({
          scopeId,
          lessonId: args.lessonId,
          branch: args.branch,
          text,
          sourceIds,
          revision: cur.revision + 1,
          ...resolved,
          supersededBy,
          autoExtracted: Boolean(cur.auto_extracted),
        });
      } else {
        const resolved = {
          context: details.context.value,
          mistake: details.mistake.value,
          fix: details.fix.value,
          reason: details.reason.value,
        };
        let text = explicitText;
        if (!text) {
          const composed = composeLessonText(resolved);
          if (!composed) throw invalid('text or at least one of context/mistake/fix/reason is required', { field: 'text' });
          text = checkText(composed, 'text', 8000);
          assertPure(text, { field: 'text' });
        }
        out = this.insertLesson({
          scopeId,
          lessonId: randomId('les'),
          branch: args.branch,
          text,
          sourceIds,
          revision: 1,
          ...resolved,
          supersededBy,
          autoExtracted: false,
        });
      }

      if (supersedesLessonId) {
        this.supersedeLessonRow(scopeId, supersedesLessonId, out.lessonId, this.now());
        out.supersededLessonId = supersedesLessonId;
      }

      this.audit(scopeId, principalId, 'lesson.record', out.lessonId, {
        revision: out.revision,
        branch: args.branch,
        ...(supersedesLessonId ? { supersedesLessonId } : {}),
        ...(supersededBy ? { supersededBy } : {}),
      });
      this.bumpVersion(scopeId);
      return out;
    });
  },

  /** Current lessons (keyset pagination + recurrence telemetry); hides lessons whose source was revoked or comes from a private channel when not deviceLocal. */
  listLessons({
    scopeId,
    principalId,
    branch,
    limit,
    cursor,
    deviceLocal = false,
    includeSuperseded = false,
    sortBy = 'recent',
    needsEscalationOnly = false,
    minRecurrence = 0,
    escalationThreshold = 3,
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    if (branch !== undefined && !LESSON_BRANCHES.includes(branch)) throw invalid('unknown branch');
    if (!LESSON_SORT_MODES.includes(sortBy)) {
      throw invalid("sortBy must be 'recent' | 'recurrence'", { field: 'sortBy' });
    }
    const minRec = Number(minRecurrence ?? 0);
    if (!Number.isInteger(minRec) || minRec < 0) {
      throw invalid('minRecurrence must be a non-negative integer', { field: 'minRecurrence' });
    }
    const escThreshold = Number(escalationThreshold ?? 3);
    if (!Number.isInteger(escThreshold) || escThreshold < 1) {
      throw invalid('escalationThreshold must be a positive integer', { field: 'escalationThreshold' });
    }
    const escOnly = Boolean(needsEscalationOnly);
    const useRecurrenceMode = sortBy === 'recurrence' || escOnly || minRec > 0;
    if (useRecurrenceMode && cursor) {
      throw invalid('cursor pagination is only supported for recent sort without recurrence filters', { field: 'cursor' });
    }

    const pageLimit = clampLimit(limit);
    const params = [scopeId];
    const conds = includeSuperseded
      ? ['l.scope_id = ?', 'l.retracted_at IS NULL', '(l.is_current = 1 OR l.superseded_by IS NOT NULL)']
      : ['l.scope_id = ?', 'l.is_current = 1', 'l.retracted_at IS NULL', 'l.superseded_by IS NULL'];
    if (branch) {
      conds.push('l.branch = ?');
      params.push(branch);
    }
    if (!useRecurrenceMode && cursor) {
      const c = decodeCursor(this.indexSecret, cursor, 'lessons', scopeId);
      conds.push('(l.created_at < ? OR (l.created_at = ? AND l.id < ?))');
      params.push(Number(c.sortValue), Number(c.sortValue), c.tieId);
    }
    const privateGuard = deviceLocal ? '' : `
        AND NOT EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je_priv
          CROSS JOIN sources s_priv ON s_priv.scope_id = l.scope_id AND s_priv.source_id = je_priv.value
          WHERE s_priv.channel_type = 'private'
        )`;

    const buildOutcomeMap = (lessonIds) => {
      const map = new Map();
      let outcomeRows;
      if (lessonIds) {
        if (!lessonIds.length) return map;
        const marks = lessonIds.map(() => '?').join(', ');
        outcomeRows = this.db.prepare(
          `SELECT lesson_id, outcome, COUNT(*) AS cnt FROM lesson_outcomes
           WHERE scope_id = ? AND lesson_id IN (${marks})
           GROUP BY lesson_id, outcome`,
        ).all(scopeId, ...lessonIds);
      } else {
        outcomeRows = this.db.prepare(
          `SELECT lesson_id, outcome, COUNT(*) AS cnt FROM lesson_outcomes
           WHERE scope_id = ?
           GROUP BY lesson_id, outcome`,
        ).all(scopeId);
      }
      for (const orow of outcomeRows) {
        let entry = map.get(orow.lesson_id);
        if (!entry) {
          entry = { applied: 0, improved: 0, still_failing: 0 };
          map.set(orow.lesson_id, entry);
        }
        if (Object.prototype.hasOwnProperty.call(entry, orow.outcome)) {
          entry[orow.outcome] = Number(orow.cnt) || 0;
        }
      }
      return map;
    };

    const parseSourceIds = (rawJson) => {
      try {
        const parsed = JSON.parse(rawJson);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const computeTelemetry = (r, outcomeMap) => {
      const sourceIds = parseSourceIds(r.source_ids);
      const activeCnt = Number(r.active_source_count);
      const sourceCount = Number.isFinite(activeCnt) && activeCnt >= 0
        ? activeCnt
        : new Set(sourceIds).size;
      const oc = outcomeMap.get(r.lesson_id) || { applied: 0, improved: 0, still_failing: 0 };
      const outcomeCounts = { applied: oc.applied, improved: oc.improved, still_failing: oc.still_failing };
      const recurrenceCount = sourceCount + outcomeCounts.still_failing;
      return {
        sourceIds,
        sourceCount,
        outcomeCounts,
        recurrenceCount,
        needsEscalation: recurrenceCount >= escThreshold,
      };
    };

    const decryptRow = (r, telemetry) => ({
      lessonId: r.lesson_id,
      branch: r.branch,
      revision: r.revision,
      text: this.dec(scopeId, r.id, r.text_cipher),
      context: decLessonDetail(this, scopeId, r.id, 'context', r.context_cipher),
      mistake: decLessonDetail(this, scopeId, r.id, 'mistake', r.mistake_cipher),
      fix: decLessonDetail(this, scopeId, r.id, 'fix', r.fix_cipher),
      reason: decLessonDetail(this, scopeId, r.id, 'reason', r.reason_cipher),
      supersededBy: r.superseded_by ?? null,
      sourceIds: telemetry.sourceIds,
      sourceCount: telemetry.sourceCount,
      outcomeCounts: telemetry.outcomeCounts,
      recurrenceCount: telemetry.recurrenceCount,
      needsEscalation: telemetry.needsEscalation,
      createdAt: r.created_at,
    });

    const activeCountExpr = `(
      SELECT COUNT(DISTINCT je_cnt.value) FROM json_each(l.source_ids) je_cnt
      CROSS JOIN sources s_cnt ON s_cnt.scope_id = l.scope_id AND s_cnt.source_id = je_cnt.value AND s_cnt.retracted_at IS NULL
    ) AS active_source_count`;

    if (!useRecurrenceMode) {
      const rows = this.db.prepare(`SELECT l.*, ${activeCountExpr} FROM deepsea_lessons l
        WHERE ${conds.join(' AND ')}
          AND EXISTS (
            SELECT 1 FROM json_each(l.source_ids) je
            CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
          )${privateGuard}
        ORDER BY l.created_at DESC, l.id DESC LIMIT ?`).all(...params, pageLimit + 1);
      const hasMore = rows.length > pageLimit;
      const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
      const outcomeMap = buildOutcomeMap([...new Set(pageRows.map((r) => r.lesson_id))]);
      const items = pageRows.map((r) => decryptRow(r, computeTelemetry(r, outcomeMap)));
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && lastRow ? encodeCursor(this.indexSecret, 'lessons', scopeId, lastRow.created_at, lastRow.id) : null;
      return { items, nextCursor, hasMore };
    }

    const rows = this.db.prepare(`SELECT l.*, ${activeCountExpr} FROM deepsea_lessons l
      WHERE ${conds.join(' AND ')}
        AND EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je
          CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
        )${privateGuard}
      ORDER BY l.created_at DESC, l.id DESC`).all(...params);
    const outcomeMap = buildOutcomeMap(null);
    let scored = rows.map((r) => ({ row: r, telemetry: computeTelemetry(r, outcomeMap) }));
    if (escOnly) scored = scored.filter((entry) => entry.telemetry.needsEscalation);
    if (minRec > 0) scored = scored.filter((entry) => entry.telemetry.recurrenceCount >= minRec);
    if (sortBy === 'recurrence') {
      scored.sort((a, b) => (
        b.telemetry.recurrenceCount - a.telemetry.recurrenceCount
        || b.telemetry.outcomeCounts.still_failing - a.telemetry.outcomeCounts.still_failing
        || b.row.created_at - a.row.created_at
        || b.row.revision - a.row.revision
        || a.row.lesson_id.localeCompare(b.row.lesson_id)
      ));
    }
    const hasMore = scored.length > pageLimit;
    const pageEntries = scored.slice(0, pageLimit);
    return {
      items: pageEntries.map((entry) => decryptRow(entry.row, entry.telemetry)),
      nextCursor: null,
      hasMore,
    };
  },

  /** Records a lesson application result (applied / improved / still_failing), with ACL check, optional supersede, and audit log. */
  recordLessonOutcome({ scopeId, lessonId, outcome, supersededBy, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(lessonId, 'lessonId');
    if (!LESSON_OUTCOMES.includes(outcome)) throw invalid(`outcome must be one of ${LESSON_OUTCOMES.join(', ')}`);
    const nextSupersededBy = supersededBy !== undefined && supersededBy !== null && supersededBy !== ''
      ? checkId(supersededBy, 'supersededBy')
      : null;
    if (nextSupersededBy && nextSupersededBy === lessonId) {
      throw invalid('a lesson cannot supersede itself', { field: 'supersededBy' });
    }
    const cur = this.db.prepare('SELECT revision FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL')
      .get(scopeId, lessonId);
    if (!cur) throw plainError('NOT_FOUND', 'lesson not found', { lessonId });
    return this.tx(() => {
      if (nextSupersededBy) {
        const target = this.db.prepare('SELECT 1 FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND retracted_at IS NULL LIMIT 1')
          .get(scopeId, nextSupersededBy);
        if (!target) throw invalid('supersededBy must name a lesson in this scope', { field: 'supersededBy', supersededBy: nextSupersededBy });
      }
      const t = this.now();
      const id = randomId('lso');
      this.db.prepare('INSERT INTO lesson_outcomes (id, scope_id, lesson_id, outcome, principal_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, scopeId, lessonId, outcome, principalId, t);
      if (nextSupersededBy) {
        this.supersedeLessonRow(scopeId, lessonId, nextSupersededBy, t);
        this.bumpVersion(scopeId);
      }
      this.audit(scopeId, principalId, 'lesson.outcome', lessonId, {
        outcome,
        revision: cur.revision,
        ...(nextSupersededBy ? { supersededBy: nextSupersededBy } : {}),
      });
      return {
        id,
        lessonId,
        scopeId,
        outcome,
        revision: cur.revision,
        ...(nextSupersededBy ? { supersededBy: nextSupersededBy } : {}),
        createdAt: t,
      };
    });
  },
};
