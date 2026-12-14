// Entity - time - causality graph with no raw text (0-LLM, 0-dep) and multi-step 1–2 hop candidate expansion.
import { randomId } from '../crypto.js';
import { extractEntities, fold, ngrams, splitSentences } from '../text.js';
import { entityCountWeight } from '../ports/entity_query_scoring.js';
import { clampLimit, toMs } from '../util.js';
import { extractIdentifiers } from './recall.js';

export const GRAPH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entity_edges (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  src_entity_key TEXT NOT NULL,
  dst_entity_key TEXT NOT NULL,
  relation_type TEXT NOT NULL CHECK (relation_type IN ('co_occurs','temporal_next','causal','references')),
  record_id TEXT NOT NULL,
  target_record_id TEXT,
  event_date INTEGER,
  weight REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entity_edges_src ON entity_edges (scope_id, src_entity_key, weight DESC, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS entity_edges_src_rec ON entity_edges (scope_id, src_entity_key, created_at DESC, record_id);
CREATE INDEX IF NOT EXISTS entity_edges_rec ON entity_edges (scope_id, record_id, src_entity_key);
CREATE INDEX IF NOT EXISTS entity_edges_trec ON entity_edges (scope_id, target_record_id);
`;

export const RELATION_WEIGHTS = Object.freeze({
  causal: 1.5,
  references: 1.4,
  temporal_next: 1.25,
  co_occurs: 1.0,
});

const MAX_ENTITIES_PER_CHUNK = 16;
const HOP_DECAY = 0.65;
const MAX_SEED_RECORDS = 5;
const MAX_ENTITIES_PER_SEED_RECORD = 16;
const MAX_FRONTIER_KEYS = 256;
const MAX_HOP2_FRONTIER_KEYS = 32;
const SQL_BATCH_SIZE = 256;

const INITIALIZED_DBS = new WeakSet();
const GRAPH_STMTS = new WeakMap();
const LATEST_ENTITY_HINTS = new WeakMap();
const SCOPE_DEGREE_CACHES = new WeakMap();
const MAX_SCOPE_HINTS = 100_000;

function getScopeHintsState(db, scopeId, excludeRecordId = '') {
  let byScope = LATEST_ENTITY_HINTS.get(db);
  if (!byScope) {
    byScope = new Map();
    LATEST_ENTITY_HINTS.set(db, byScope);
  }
  let state = byScope.get(scopeId);
  if (!state) {
    const hasAny = db.prepare(
      `SELECT EXISTS(SELECT 1 FROM entity_facts WHERE scope_id = ? AND record_id != ? LIMIT 1) AS f,
              EXISTS(SELECT 1 FROM entity_edges WHERE scope_id = ? AND record_id != ? LIMIT 1) AS e`,
    ).get(scopeId, excludeRecordId, scopeId, excludeRecordId);
    state = { hints: new Map(), complete: Boolean(hasAny && !hasAny.f && !hasAny.e) };
    byScope.set(scopeId, state);
  }
  return state;
}

function clearScopeHints(db, scopeId) {
  LATEST_ENTITY_HINTS.get(db)?.delete(scopeId);
}

function getDegreeCache(db, scopeId, version) {
  let byScope = SCOPE_DEGREE_CACHES.get(db);
  if (!byScope) {
    byScope = new Map();
    SCOPE_DEGREE_CACHES.set(db, byScope);
  }
  let entry = byScope.get(scopeId);
  if (!entry || entry.version !== version) {
    entry = { version, map: new Map() };
    byScope.set(scopeId, entry);
  }
  return entry.map;
}

function clearDegreeCache(db, scopeId) {
  SCOPE_DEGREE_CACHES.get(db)?.delete(scopeId);
}

function getGraphStmts(db) {
  let s = GRAPH_STMTS.get(db);
  if (s) return s;
  const makeEdgeBatch = (n) => db.prepare(
    `INSERT INTO entity_edges (id, scope_id, src_entity_key, dst_entity_key, relation_type, record_id, target_record_id, event_date, weight, created_at, updated_at)
     VALUES ${Array(n).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
  );
  s = {
    getRec: db.prepare('SELECT rowid AS rid, event_date, created_at, channel_type FROM memory_records WHERE scope_id = ? AND id = ?'),
    checkLive: db.prepare(`SELECT m.id FROM memory_records m
      LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.scope_id = ? AND m.id = ? AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
        AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))`),
    delRec: db.prepare('DELETE FROM entity_edges WHERE scope_id = ? AND record_id = ?'),
    seedFactKeys: db.prepare('SELECT DISTINCT entity_key FROM entity_facts WHERE scope_id = ? AND record_id = ? LIMIT ?'),
    seedEdgeKeys: db.prepare('SELECT DISTINCT src_entity_key FROM entity_edges WHERE scope_id = ? AND record_id = ? LIMIT ?'),
    countSrcEdges: db.prepare('SELECT COUNT(*) AS deg FROM entity_edges WHERE scope_id = ? AND src_entity_key = ?'),
    topSrcEdges: db.prepare(`SELECT src_entity_key, dst_entity_key, relation_type, record_id, target_record_id, weight, updated_at, id
      FROM entity_edges
      WHERE scope_id = ? AND src_entity_key = ?
      ORDER BY weight DESC, updated_at DESC, id ASC
      LIMIT ?`),
    insEdge: makeEdgeBatch(1),
    insEdge2: makeEdgeBatch(2),
    insEdge4: makeEdgeBatch(4),
    visBySize: new Map(),
    findPriorFactWithRec: db.prepare(`SELECT m.id AS recordId, COALESCE(m.event_date, m.created_at) AS sortDate, m.created_at AS createdAt, m.rowid AS rid
      FROM (
        SELECT record_id
        FROM entity_facts INDEXED BY entity_facts_key_rec
        WHERE scope_id = ? AND entity_key = ? AND record_id != ?
        ORDER BY created_at DESC
        LIMIT 32
      ) ef
      JOIN memory_records m ON m.id = ef.record_id AND m.scope_id = ?
      LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
        AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))
        AND (COALESCE(m.event_date, m.created_at) < ?
          OR (COALESCE(m.event_date, m.created_at) = ? AND (m.created_at < ? OR (m.created_at = ? AND m.rowid < ?))))
      ORDER BY COALESCE(m.event_date, m.created_at) DESC, m.created_at DESC, m.rowid DESC
      LIMIT 1`),
    findPriorFactRaw: db.prepare(`SELECT ef.record_id AS recordId, ef.created_at AS sortDate, ef.created_at AS createdAt, ef.rowid AS rid
      FROM entity_facts ef INDEXED BY entity_facts_key_rec
      WHERE ef.scope_id = ? AND ef.entity_key = ? AND ef.record_id != ?
      ORDER BY ef.created_at DESC, ef.record_id DESC
      LIMIT 1`),
    findPriorEdgeWithRec: db.prepare(`SELECT m.id AS recordId, COALESCE(m.event_date, m.created_at) AS sortDate, m.created_at AS createdAt, m.rowid AS rid
      FROM (
        SELECT record_id
        FROM entity_edges INDEXED BY entity_edges_src_rec
        WHERE scope_id = ? AND src_entity_key = ? AND record_id != ?
        ORDER BY created_at DESC
        LIMIT 64
      ) e
      JOIN memory_records m ON m.id = e.record_id AND m.scope_id = ?
      LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
        AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))
        AND (COALESCE(m.event_date, m.created_at) < ?
          OR (COALESCE(m.event_date, m.created_at) = ? AND (m.created_at < ? OR (m.created_at = ? AND m.rowid < ?))))
      ORDER BY COALESCE(m.event_date, m.created_at) DESC, m.created_at DESC, m.rowid DESC
      LIMIT 1`),
    findPriorEdgeRaw: db.prepare(`SELECT e.record_id AS recordId, e.created_at AS sortDate, e.created_at AS createdAt, e.rowid AS rid
      FROM entity_edges e INDEXED BY entity_edges_src_rec
      WHERE e.scope_id = ? AND e.src_entity_key = ? AND e.record_id != ?
      ORDER BY e.created_at DESC, e.record_id DESC
      LIMIT 1`),
  };
  GRAPH_STMTS.set(db, s);
  return s;
}

// Common single words that are often capitalized at the start of Vietnamese/English noun phrases; filtered separately when standing alone to avoid wrongly linking the graph.
const GENERIC_SINGLE_ENTITIES = new Set([
  'cho', 'trong', 'theo', 'hien', 'muc', 'gia', 'chinh', 'quy', 'hop', 'bao',
  'trang', 'thoi', 'so', 'ngay', 'thang', 'nam', 'goi', 'tau', 'cang', 'kho',
  'doi', 'phong', 'he', 'bo', 'luat', 'nghi', 'dinh', 'hoa', 'don', 'ho', 'khach',
  'anh', 'chi', 'em', 'cong', 'ty', 'du', 'an', 'san', 'pham', 'dich', 'vu',
  'tai', 'lieu', 'ban', 'ghi', 'cau', 'hoi', 'thong', 'tu', 'tri', 'thuc',
  'nhu', 'the', 'nao', 'nhieu', 'khi', 'dau', 'ai', 'la', 'gi', 'danh', 'muc',
  'this', 'that', 'with', 'from', 'into', 'for', 'and', 'not', 'but', 'was', 'were', 'are',
]);

const WIKILINK_RE = /\[\[([^\[\]\n|]{1,120})(?:\|[^\[\]\n]{0,120})?\]\]/g;
const HASH_REF_RE = /(?<![\p{L}\p{N}])((?:PR|MR|ISSUE|TICKET|BUG|CR|RFC|ADR)\s*#\s*\d{1,10})(?![\p{L}\p{N}])/giu;
const CODE_REF_RE = /(?<![\p{L}\p{N}])((?:[\p{Lu}][\p{L}]{0,7}|[\p{L}]{2,8})[-_](?=[\p{L}\p{N}_/-]*\d)[\p{L}\p{N}]+(?:[-_/][\p{L}\p{N}]+)*)(?![\p{L}\p{N}])/gu;
const COMPACT_CODE_RE = /(?<![\p{L}\p{N}])([\p{Lu}]{2,6}\d{2,}[\p{L}\p{N}]*)(?![\p{L}\p{N}])/gu;

// Causal connectives in Vietnamese (with exact diacritics so "đơn vị"/"ví dụ" are not mistaken) and English.
const CAUSAL_EXACT_RE = /(?<![\p{L}\p{N}])(bởi\s+vì|do\s+đó|dẫn\s+đến|gây\s+ra|kết\s+quả\s+là|cho\s+nên|vì|because|therefore|caused\s+by|leads\s+to|results\s+in)(?![\p{L}\p{N}])/giu;
const CAUSAL_FOLDED_MULTI_RE = /(?<![\p{L}\p{N}])(boi\s+vi|dan\s+den|gay\s+ra|ket\s+qua\s+la|cho\s+nen)(?![\p{L}\p{N}])/giu;
const REVERSE_CAUSAL_RE = /^(?:bởi\s+vì|boi\s+vi|vì|because|caused\s+by)$/iu;

function normalizeSpaces(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePadded(s) {
  const expanded = String(s ?? '').replace(WIKILINK_RE, ' $1 ');
  const folded = fold(expanded).replace(/\s*#\s*/g, ' #').replace(/[^\p{L}\p{N}#_-]+/gu, ' ').trim();
  return folded ? ` ${folded} ` : ' ';
}

function extractWikilinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(WIKILINK_RE)) {
    const target = normalizeSpaces(fold(m[1]));
    if (target.length < 2 || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

function extractReferenceCodes(text) {
  const out = [];
  const seen = new Set();
  const s = String(text ?? '').normalize('NFC').replace(WIKILINK_RE, ' ');
  for (const m of s.matchAll(HASH_REF_RE)) {
    const code = normalizeSpaces(fold(m[1])).replace(/\s*#\s*/, ' #');
    if (code.length >= 2 && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  for (const m of s.matchAll(CODE_REF_RE)) {
    const code = fold(m[1]).trim();
    if (code.length >= 2 && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  for (const m of s.matchAll(COMPACT_CODE_RE)) {
    const code = fold(m[1]).trim();
    if (code.length >= 2 && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function maskStructuredRefs(text) {
  return String(text ?? '')
    .normalize('NFC')
    .replace(WIKILINK_RE, ' ref ')
    .replace(HASH_REF_RE, ' ref ')
    .replace(CODE_REF_RE, ' ref ')
    .replace(COMPACT_CODE_RE, ' ref ');
}

function isKeepableEntity(name) {
  if (!name || name.length < 2) return false;
  if (!name.includes(' ') && GENERIC_SINGLE_ENTITIES.has(name)) return false;
  return true;
}

function detectCausalConnector(sentence) {
  const nfc = String(sentence ?? '').normalize('NFC');
  CAUSAL_EXACT_RE.lastIndex = 0;
  const exact = CAUSAL_EXACT_RE.exec(nfc);
  if (exact) {
    return {
      index: exact.index,
      end: exact.index + exact[0].length,
      reverse: REVERSE_CAUSAL_RE.test(exact[1]),
      source: nfc,
    };
  }
  const folded = fold(nfc);
  CAUSAL_FOLDED_MULTI_RE.lastIndex = 0;
  const fallback = CAUSAL_FOLDED_MULTI_RE.exec(folded);
  if (fallback) {
    return {
      index: fallback.index,
      end: fallback.index + fallback[0].length,
      reverse: REVERSE_CAUSAL_RE.test(fallback[1]),
      source: folded,
    };
  }
  return null;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function qmarks(n) {
  return Array(n).fill('?').join(',');
}

/**
 * Sorts and normalizes the deterministic list of graph candidates.
 * Returns an array [{ recordId, score, minHop, relationTypes }].
 */
export function rankGraphCandidates(candidateMap, limit = 30) {
  const maxResults = clampLimit(limit, 30);
  const raw = [];
  let maxScore = 0;
  for (const [recordId, info] of candidateMap.entries()) {
    const score = Number(info?.score ?? 0);
    if (!Number.isFinite(score) || score <= 0) continue;
    if (score > maxScore) maxScore = score;
    const rels = info.relationTypes instanceof Set
      ? [...info.relationTypes].sort()
      : (Array.isArray(info.relationTypes) ? [...new Set(info.relationTypes)].sort() : []);
    raw.push({
      recordId,
      rawScore: score,
      minHop: Number.isFinite(info?.minHop) ? info.minHop : 1,
      relationTypes: rels,
    });
  }
  if (!raw.length || maxScore <= 0) return [];
  const normalized = raw.map((item) => ({
    recordId: item.recordId,
    score: Math.min(1, Math.max(0, round6(item.rawScore / maxScore))),
    minHop: item.minHop,
    relationTypes: item.relationTypes,
  }));
  normalized.sort((a, b) =>
    b.score - a.score
    || a.minHop - b.minHop
    || (a.recordId < b.recordId ? -1 : (a.recordId > b.recordId ? 1 : 0)));
  return normalized.slice(0, maxResults);
}

/**
 * Pure deterministic function (0-LLM): extracts entities, reference codes (HD-2026-..., ND-70, INV-..., PR #...),
 * [[wikilink]]s and relation edges (causal, references, co_occurs) with a per-passage entity cap.
 */
export function extractGraphRelations(text) {
  const rawText = String(text ?? '').normalize('NFC');
  if (!rawText.trim()) return { entities: [], references: [], edges: [] };

  const sentences = splitSentences(rawText);
  const effectiveSentences = sentences.length ? sentences : [{ text: rawText }];

  const nodeMeta = new Map();
  let orderCounter = 0;
  const registerNode = (name, isRef) => {
    const existing = nodeMeta.get(name);
    if (existing) {
      existing.count += 1;
      if (isRef) existing.isRef = true;
      return;
    }
    nodeMeta.set(name, {
      name,
      isRef: Boolean(isRef),
      count: 1,
      wordCount: name.split(/\s+/).length,
      order: orderCounter,
    });
    orderCounter += 1;
  };

  const sentenceRecords = [];
  for (const seg of effectiveSentences) {
    const sent = seg.text;
    const refs = [];
    const refSet = new Set();
    for (const wl of extractWikilinks(sent)) {
      if (!refSet.has(wl)) {
        refSet.add(wl);
        refs.push(wl);
      }
      registerNode(wl, true);
    }
    for (const code of extractReferenceCodes(sent)) {
      if (!refSet.has(code)) {
        refSet.add(code);
        refs.push(code);
      }
      registerNode(code, true);
    }
    const masked = maskStructuredRefs(sent);
    const ents = [];
    const entSet = new Set();
    for (const ent of extractEntities(masked)) {
      if (!isKeepableEntity(ent) || refSet.has(ent) || entSet.has(ent)) continue;
      entSet.add(ent);
      ents.push(ent);
      registerNode(ent, false);
    }
    sentenceRecords.push({ text: sent, nodes: [...refs, ...ents] });
  }

  // Keep at most MAX_ENTITIES_PER_CHUNK of the most representative entities to prevent O(n^2) edge explosion.
  const rankedNodes = [...nodeMeta.values()].sort((a, b) =>
    Number(b.isRef) - Number(a.isRef)
    || b.count - a.count
    || b.wordCount - a.wordCount
    || a.order - b.order);

  const keptNodes = rankedNodes.slice(0, MAX_ENTITIES_PER_CHUNK);
  const keptSet = new Set(keptNodes.map((n) => n.name));
  const entities = keptNodes.map((n) => n.name);
  const references = keptNodes.filter((n) => n.isRef).map((n) => n.name);
  const nonRefs = keptNodes.filter((n) => !n.isRef).map((n) => n.name);

  const edgeMap = new Map();
  const upsertEdge = (src, dst, relationType) => {
    if (!src || !dst || src === dst) return;
    if (!keptSet.has(src) || !keptSet.has(dst)) return;
    const weight = RELATION_WEIGHTS[relationType];
    const pairKey = src < dst ? `${src}\0${dst}` : `${dst}\0${src}`;
    const prev = edgeMap.get(pairKey);
    if (!prev || weight > prev.weight) {
      edgeMap.set(pairKey, { src, dst, relationType, weight });
    }
  };

  // Step 1: Causal & co-occurrence relations within each sentence.
  for (const srec of sentenceRecords) {
    const nodes = srec.nodes.filter((n) => keptSet.has(n));
    if (nodes.length < 2) continue;
    const causal = detectCausalConnector(srec.text);
    if (causal) {
      const leftPad = normalizePadded(causal.source.slice(0, causal.index));
      const rightPad = normalizePadded(causal.source.slice(causal.end));
      const leftNodes = [];
      const rightNodes = [];
      for (const n of nodes) {
        const needle = ` ${n} `;
        const inLeft = leftPad.includes(needle);
        const inRight = rightPad.includes(needle);
        if (inLeft && !inRight) leftNodes.push(n);
        else if (inRight && !inLeft) rightNodes.push(n);
        else if (inLeft && inRight) {
          leftNodes.push(n);
          rightNodes.push(n);
        }
      }
      if (leftNodes.length > 0 && rightNodes.length > 0) {
        for (const l of leftNodes) {
          for (const r of rightNodes) {
            if (l === r) continue;
            if (causal.reverse) upsertEdge(r, l, 'causal');
            else upsertEdge(l, r, 'causal');
          }
        }
        for (let i = 0; i < leftNodes.length; i += 1) {
          for (let j = i + 1; j < leftNodes.length; j += 1) upsertEdge(leftNodes[i], leftNodes[j], 'co_occurs');
        }
        for (let i = 0; i < rightNodes.length; i += 1) {
          for (let j = i + 1; j < rightNodes.length; j += 1) upsertEdge(rightNodes[i], rightNodes[j], 'co_occurs');
        }
      } else {
        for (let i = 0; i < nodes.length; i += 1) {
          for (let j = i + 1; j < nodes.length; j += 1) upsertEdge(nodes[i], nodes[j], 'causal');
        }
      }
    } else {
      for (let i = 0; i < nodes.length; i += 1) {
        for (let j = i + 1; j < nodes.length; j += 1) upsertEdge(nodes[i], nodes[j], 'co_occurs');
      }
    }
  }

  // Step 2: Reference relations between entities and codes / [[wikilink]]s in the same passage.
  for (const ent of nonRefs) {
    for (const ref of references) upsertEdge(ent, ref, 'references');
  }
  for (let i = 0; i < references.length; i += 1) {
    for (let j = i + 1; j < references.length; j += 1) upsertEdge(references[i], references[j], 'references');
  }

  // Step 3: Co-occurrence between entities in the same text passage (does not downgrade causal/references).
  for (let i = 0; i < entities.length; i += 1) {
    for (let j = i + 1; j < entities.length; j += 1) upsertEdge(entities[i], entities[j], 'co_occurs');
  }

  const edges = [...edgeMap.values()].sort((a, b) =>
    b.weight - a.weight
    || (a.src < b.src ? -1 : (a.src > b.src ? 1 : 0))
    || (a.dst < b.dst ? -1 : (a.dst > b.dst ? 1 : 0)));

  return { entities, references, edges };
}

function compareRecency(a, b) {
  if (!a) return -1;
  if (!b) return 1;
  if (a.sortDate !== b.sortDate) return a.sortDate - b.sortDate;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.rid - b.rid;
}

export const graphMethods = {
  /** Initializes the entity_edges table schema and covering index exactly once per DB object (cached via WeakSet). */
  ensureGraphSchema() {
    if (!INITIALIZED_DBS.has(this.db)) {
      this.db.exec(GRAPH_SCHEMA_SQL);
      const hasEntFacts = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entity_facts'").get());
      if (hasEntFacts) {
        this.db.exec('CREATE INDEX IF NOT EXISTS entity_facts_key_rec ON entity_facts (scope_id, entity_key, created_at DESC, record_id)');
      }
      INITIALIZED_DBS.add(this.db);
    }
  },

  /**
   * Indexes graph edges (100% HMAC, no raw text) for a memory record,
   * including bidirectional edges (causal/references/co_occurs) and temporal progression edges (temporal_next).
   */
  indexRecordGraph(scopeId, recordId, text, eventDate = null, opts = null) {
    this.ensureGraphSchema();
    const rel = extractGraphRelations(text);
    const t = this.now();
    const stmts = getGraphStmts(this.db);
    const isNewRecord = Boolean(opts?.isNewRecord);
    const rec = opts?.recMeta || stmts.getRec.get(scopeId, recordId);

    const parsedDate = toMs(eventDate);
    const resolvedEventDate = parsedDate ?? rec?.event_date ?? null;
    const isPrivateRec = rec?.channel_type === 'private';

    const body = () => {
      if (!isNewRecord) stmts.delRec.run(scopeId, recordId);
      if (!rel.entities.length) return { recordId, entities: 0, edgesInserted: 0 };

      const keyCache = new Map();
      const keyOf = (name) => {
        let k = keyCache.get(name);
        if (!k) {
          k = this.ik(`n:${name}`);
          keyCache.set(name, k);
        }
        return k;
      };

      const pendingEdges = [];
      for (const edge of rel.edges) {
        const srcKey = keyOf(edge.src);
        const dstKey = keyOf(edge.dst);
        pendingEdges.push(
          [randomId('edg'), scopeId, srcKey, dstKey, edge.relationType, recordId, null, resolvedEventDate, edge.weight, t, t],
          [randomId('edg'), scopeId, dstKey, srcKey, edge.relationType, recordId, null, resolvedEventDate, edge.weight, t, t],
        );
      }

      // Link the temporal_next chain to the immediately preceding active record of each main entity.
      const allowPrivatePrior = isPrivateRec ? 1 : 0;
      const curSortDate = resolvedEventDate ?? rec?.created_at ?? t;
      const curCreatedAt = rec?.created_at ?? t;
      const curRid = rec?.rid ?? Number.MAX_SAFE_INTEGER;

      const findPriorFact = rec ? stmts.findPriorFactWithRec : stmts.findPriorFactRaw;
      const findPriorEdge = rec ? stmts.findPriorEdgeWithRec : stmts.findPriorEdgeRaw;
      const hintState = rec ? getScopeHintsState(this.db, scopeId, recordId) : null;
      const hints = hintState?.hints || null;
      const curMeta = { recordId, sortDate: curSortDate, createdAt: curCreatedAt, rid: curRid };

      for (const name of rel.entities) {
        const entityKey = keyOf(name);
        let prior = null;
        const hint = hints && !isPrivateRec ? hints.get(entityKey) : null;
        if (hint && hint.recordId !== recordId && compareRecency(curMeta, hint) > 0) {
          if (hintState.complete || stmts.checkLive.get(scopeId, hint.recordId, allowPrivatePrior)) {
            prior = hint;
          }
        }
        if (!prior && !(hintState && hintState.complete && !isPrivateRec && !hint)) {
          const priorFact = rec
            ? findPriorFact.get(scopeId, entityKey, recordId, scopeId, allowPrivatePrior, curSortDate, curSortDate, curCreatedAt, curCreatedAt, curRid)
            : findPriorFact.get(scopeId, entityKey, recordId);
          const priorEdge = rec
            ? findPriorEdge.get(scopeId, entityKey, recordId, scopeId, allowPrivatePrior, curSortDate, curSortDate, curCreatedAt, curCreatedAt, curRid)
            : findPriorEdge.get(scopeId, entityKey, recordId);

          prior = priorFact || null;
          if (priorEdge && (!prior || compareRecency(priorEdge, prior) > 0)) prior = priorEdge;
        }
        if (prior?.recordId) {
          pendingEdges.push([
            randomId('edg'),
            scopeId,
            entityKey,
            entityKey,
            'temporal_next',
            recordId,
            prior.recordId,
            resolvedEventDate,
            RELATION_WEIGHTS.temporal_next,
            t,
            t,
          ]);
        }
        if (hints && !isPrivateRec) {
          if (!hint || compareRecency(curMeta, hint) > 0) {
            if (hints.size >= MAX_SCOPE_HINTS && !hints.has(entityKey)) {
              const firstKey = hints.keys().next().value;
              if (firstKey !== undefined) hints.delete(firstKey);
              hintState.complete = false;
            }
            hints.set(entityKey, curMeta);
          }
        }
      }

      const edgesInserted = pendingEdges.length;
      let ei = 0;
      while (ei + 4 <= edgesInserted) {
        stmts.insEdge4.run(...pendingEdges[ei], ...pendingEdges[ei + 1], ...pendingEdges[ei + 2], ...pendingEdges[ei + 3]);
        ei += 4;
      }
      while (ei + 2 <= edgesInserted) {
        stmts.insEdge2.run(...pendingEdges[ei], ...pendingEdges[ei + 1]);
        ei += 2;
      }
      while (ei < edgesInserted) {
        stmts.insEdge.run(...pendingEdges[ei]);
        ei += 1;
      }

      if (edgesInserted > 0) {
        clearDegreeCache(this.db, scopeId);
        this._scopeMetaCache?.delete(scopeId);
      }

      return { recordId, entities: rel.entities.length, edgesInserted };
    };

    return isNewRecord ? body() : this.tx(body);
  },

  /** Removes every graph edge related to a list of revoked/replaced records. */
  unindexRecordGraph(scopeId, recordIds) {
    this.ensureGraphSchema();
    const ids = Array.isArray(recordIds) ? recordIds : (recordIds ? [recordIds] : []);
    if (!ids.length) return 0;
    clearScopeHints(this.db, scopeId);
    clearDegreeCache(this.db, scopeId);
    this._scopeMetaCache?.delete(scopeId);
    return this.tx(() => {
      const del = this.db.prepare('DELETE FROM entity_edges WHERE scope_id = ? AND (record_id = ? OR target_record_id = ?)');
      let deleted = 0;
      for (const id of ids) {
        if (typeof id !== 'string' || !id) continue;
        deleted += del.run(scopeId, id, id).changes;
      }
      return deleted;
    });
  },

  /**
   * Multi-step 1–2 hop candidate expansion bounded by ACL, private channel and revocation state.
   * Returns Map<recordId, { score, minHop, relationTypes }> (scores normalized to [0, 1])
   * with an .items property that is a deterministically sorted array.
   */
  expandGraphCandidates({
    scopeId,
    principalId,
    query = '',
    seedRecordIds = [],
    maxHops = 2,
    limit = 30,
    edgeCap = 200,
    deviceLocal = false,
  } = {}) {
    if (principalId !== undefined) this.acl(principalId, scopeId, 'r');
    else this.checkScopeId(scopeId);
    this.ensureGraphSchema();

    const rawHops = maxHops === undefined || maxHops === null ? 2 : Number(maxHops);
    const hops = Number.isFinite(rawHops) ? Math.min(2, Math.max(1, Math.trunc(rawHops))) : 2;
    const maxResults = clampLimit(limit, 30);
    const rawCap = edgeCap === undefined || edgeCap === null ? 200 : Number(edgeCap);
    const hopEdgeCap = Number.isFinite(rawCap) ? Math.min(5000, Math.max(1, Math.trunc(rawCap))) : 200;
    const allowPrivate = deviceLocal ? 1 : 0;

    // Step 1: Build the seed entity key set from the query and at most 5 valid seedRecordIds in the same scope.
    const seedKeys = new Set();
    const qText = typeof query === 'string' ? query.trim() : '';
    if (qText) {
      for (const gram of ngrams(qText, 3)) {
        if (gram.length >= 2) seedKeys.add(this.ik(`n:${gram}`));
      }
      for (const ent of extractEntities(qText)) {
        if (isKeepableEntity(ent)) seedKeys.add(this.ik(`n:${ent}`));
      }
      for (const ident of extractIdentifiers(qText)) {
        const foldedIdent = fold(ident).trim();
        if (foldedIdent.length >= 2) seedKeys.add(this.ik(`n:${foldedIdent}`));
      }
      for (const ref of extractReferenceCodes(qText)) {
        seedKeys.add(this.ik(`n:${ref}`));
      }
      for (const wl of extractWikilinks(qText)) {
        seedKeys.add(this.ik(`n:${wl}`));
      }
    }

    if (Array.isArray(seedRecordIds) && seedRecordIds.length) {
      const topSeeds = [];
      const seenSeed = new Set();
      for (const rid of seedRecordIds) {
        if (typeof rid !== 'string' || !rid || seenSeed.has(rid)) continue;
        seenSeed.add(rid);
        topSeeds.push(rid);
        if (topSeeds.length >= MAX_SEED_RECORDS) break;
      }
      if (topSeeds.length) {
        const allowedSeeds = this.db.prepare(
          `SELECT m.id FROM memory_records m
           LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
           WHERE m.id IN (${qmarks(topSeeds.length)}) AND COALESCE(m.scope_id, '') = ?
             AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
             AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))`,
        ).all(...topSeeds, scopeId, allowPrivate).map((r) => r.id);

        const gStmts = getGraphStmts(this.db);
        for (const sid of allowedSeeds) {
          for (const r of gStmts.seedFactKeys.all(scopeId, sid, MAX_ENTITIES_PER_SEED_RECORD)) seedKeys.add(r.entity_key);
          for (const r of gStmts.seedEdgeKeys.all(scopeId, sid, MAX_ENTITIES_PER_SEED_RECORD)) seedKeys.add(r.src_entity_key);
        }
      }
    }

    const emptyOut = new Map();
    Object.defineProperty(emptyOut, 'items', { value: [], enumerable: false, writable: false, configurable: false });
    if (!seedKeys.size) return emptyOut;

    // Step 2: Bounded 1..2 hop BFS using the entity_edges_src covering index + node degree cache per (scopeId, version),
    // strictly checking live state & private channel in batches BEFORE adding score or expanding to hop 2.
    const gStmts = getGraphStmts(this.db);
    const scopeVer = typeof this.scopeVersion === 'function' ? this.scopeVersion(scopeId) : -1;
    const degCache = getDegreeCache(this.db, scopeId, scopeVer);
    const visCache = new Map();

    const checkVisibilityBatch = (idsIterable) => {
      const unknown = [];
      for (const id of idsIterable) {
        if (id && !visCache.has(id)) {
          visCache.set(id, false);
          unknown.push(id);
        }
      }
      if (!unknown.length) return;
      for (let i = 0; i < unknown.length; i += SQL_BATCH_SIZE) {
        const batch = unknown.slice(i, i + SQL_BATCH_SIZE);
        let stmt = gStmts.visBySize.get(batch.length);
        if (!stmt) {
          stmt = this.db.prepare(
            `SELECT m.id FROM memory_records m
             LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
             WHERE m.id IN (${qmarks(batch.length)}) AND COALESCE(m.scope_id, '') = ?
               AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL
               AND (? = 1 OR ((m.channel_type IS NULL OR m.channel_type != 'private') AND (s.channel_type IS NULL OR s.channel_type != 'private')))`,
          );
          if (gStmts.visBySize.size < 128) gStmts.visBySize.set(batch.length, stmt);
        }
        const rows = stmt.all(...batch, scopeId, allowPrivate);
        for (const r of rows) visCache.set(r.id, true);
      }
    };

    const accum = new Map();
    const visitedEntities = new Set(seedKeys);
    const visitedEdges = new Set();
    let frontier = [...seedKeys].slice(0, MAX_FRONTIER_KEYS);

    const addCandidate = (recId, delta, hop, relationType) => {
      if (!recId || delta <= 0) return;
      let cur = accum.get(recId);
      if (!cur) {
        cur = { score: 0, minHop: hop, relationTypes: new Set() };
        accum.set(recId, cur);
      }
      cur.score += delta;
      if (hop < cur.minHop) cur.minHop = hop;
      cur.relationTypes.add(relationType);
    };

    for (let hop = 1; hop <= hops && frontier.length > 0; hop += 1) {
      const hopDecay = Math.pow(HOP_DECAY, hop);
      const degreeMap = new Map();
      for (const k of frontier) {
        let deg = degCache.get(k);
        if (deg === undefined) {
          deg = gStmts.countSrcEdges.get(scopeId, k).deg;
          degCache.set(k, deg);
        }
        if (deg > 0) degreeMap.set(k, deg);
      }

      const activeFrontier = frontier.filter((k) => degreeMap.has(k));
      if (!activeFrontier.length) break;

      const perKeyCap = Math.min(
        hopEdgeCap,
        Math.max(4, Math.ceil((hopEdgeCap * 1.5) / Math.max(1, activeFrontier.length))),
      );
      const initialSlice = perKeyCap;

      const rawByKey = new Map();
      const idsToCheck = new Set();
      for (const key of activeFrontier) {
        const rows = gStmts.topSrcEdges.all(scopeId, key, initialSlice);
        if (!rows.length) continue;
        rawByKey.set(key, rows);
        for (const r of rows) {
          idsToCheck.add(r.record_id);
          if (r.target_record_id) idsToCheck.add(r.target_record_id);
        }
      }

      // Check visibility in batches IMMEDIATELY before any scoring or hop-2 expansion.
      checkVisibilityBatch(idsToCheck);

      // Prevent public-edge starvation when !deviceLocal and private records fill the first slice of a node.
      if (!deviceLocal) {
        const expandedSlice = Math.min(hopEdgeCap * 4, Math.max(initialSlice * 2, 64));
        const extraIds = new Set();
        const refetched = [];
        for (const [key, rows] of rawByKey.entries()) {
          if (rows.length < initialSlice || expandedSlice <= initialSlice) continue;
          const visibleCount = rows.reduce((n, r) => n + (visCache.get(r.record_id) ? 1 : 0), 0);
          if (visibleCount === 0) {
            const more = gStmts.topSrcEdges.all(scopeId, key, expandedSlice);
            refetched.push([key, more]);
            for (const r of more) {
              if (!visCache.has(r.record_id)) extraIds.add(r.record_id);
              if (r.target_record_id && !visCache.has(r.target_record_id)) extraIds.add(r.target_record_id);
            }
          }
        }
        if (extraIds.size > 0) checkVisibilityBatch(extraIds);
        for (const [key, more] of refetched) rawByKey.set(key, more);
      }

      const visibleEdges = [];
      for (const rows of rawByKey.values()) {
        for (const r of rows) {
          if (visCache.get(r.record_id) === true) visibleEdges.push(r);
        }
      }
      if (!visibleEdges.length) break;

      visibleEdges.sort((a, b) =>
        b.weight - a.weight
        || b.updated_at - a.updated_at
        || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
      const edges = visibleEdges.slice(0, hopEdgeCap);

      const nextScores = new Map();
      for (const e of edges) {
        const a = e.src_entity_key < e.dst_entity_key ? e.src_entity_key : e.dst_entity_key;
        const b = e.src_entity_key < e.dst_entity_key ? e.dst_entity_key : e.src_entity_key;
        const edgeSig = `${e.record_id}\0${e.target_record_id || ''}\0${e.relation_type}\0${a}\0${b}`;
        if (visitedEdges.has(edgeSig)) continue;
        visitedEdges.add(edgeSig);

        const deg = degreeMap.get(e.src_entity_key) || 1;
        const contribution = e.weight * entityCountWeight(deg) * hopDecay;
        addCandidate(e.record_id, contribution, hop, e.relation_type);
        if (e.target_record_id && visCache.get(e.target_record_id) === true) {
          addCandidate(e.target_record_id, contribution * 0.9, hop, e.relation_type);
        }

        if (hop < hops && !visitedEntities.has(e.dst_entity_key)) {
          const prevNext = nextScores.get(e.dst_entity_key) || 0;
          if (contribution > prevNext) nextScores.set(e.dst_entity_key, contribution);
        }
      }

      if (hop < hops) {
        const rankedNext = [...nextScores.entries()]
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .slice(0, MAX_HOP2_FRONTIER_KEYS)
          .map(([k]) => k);
        for (const k of rankedNext) visitedEntities.add(k);
        frontier = rankedNext;
      }
    }

    if (!accum.size) return emptyOut;

    const ranked = rankGraphCandidates(accum, maxResults);
    const out = new Map();
    for (const item of ranked) {
      out.set(item.recordId, {
        score: item.score,
        minHop: item.minHop,
        relationTypes: item.relationTypes,
      });
    }
    Object.defineProperty(out, 'items', { value: ranked, enumerable: false, writable: false, configurable: false });
    return out;
  },

  /** Backfills the graph for active records ingested earlier that have no edges in entity_edges. */
  backfillScopeGraph({ scopeId, principalId, session, limit = 2000 } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    this.ensureGraphSchema();

    const rawLimit = limit === undefined || limit === null ? 2000 : Number(limit);
    const maxRows = Number.isFinite(rawLimit) ? Math.min(20_000, Math.max(1, Math.trunc(rawLimit))) : 2000;

    const pending = this.db.prepare(
      `SELECT m.id, m.text_cipher, m.event_date
       FROM memory_records m
       LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
       WHERE m.scope_id = ?
         AND m.retracted_at IS NULL
         AND m.superseded_at IS NULL
         AND s.retracted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM entity_edges e
           WHERE e.scope_id = m.scope_id AND e.record_id = m.id
         )
       ORDER BY COALESCE(m.event_date, m.created_at) ASC, m.created_at ASC, m.rowid ASC
       LIMIT ?`,
    ).all(scopeId, maxRows);

    clearScopeHints(this.db, scopeId);
    let indexedRecords = 0;
    let insertedEdges = 0;
    this.tx(() => {
      for (const row of pending) {
        const plain = this.dec(scopeId, row.id, row.text_cipher);
        const res = this.indexRecordGraph(scopeId, row.id, plain, row.event_date);
        if (res.edgesInserted > 0) {
          indexedRecords += 1;
          insertedEdges += res.edgesInserted;
        }
      }
      if (indexedRecords > 0) {
        this.audit(scopeId, principalId, 'graph.backfill', null, { indexedRecords, insertedEdges });
        if (typeof this.bumpVersion === 'function') this.bumpVersion(scopeId);
      }
    });

    const totalEdges = this.db.prepare('SELECT COUNT(*) AS n FROM entity_edges WHERE scope_id = ?').get(scopeId).n;
    return { indexedRecords, totalEdges };
  },

  /** Statistics on graph edge counts by relation type and number of records indexed in the scope. */
  graphStats({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'r');
    this.ensureGraphSchema();

    const byRelation = {
      co_occurs: 0,
      temporal_next: 0,
      causal: 0,
      references: 0,
    };
    const rows = this.db.prepare(
      'SELECT relation_type, COUNT(*) AS n FROM entity_edges WHERE scope_id = ? GROUP BY relation_type',
    ).all(scopeId);
    for (const r of rows) {
      if (Object.hasOwn(byRelation, r.relation_type)) byRelation[r.relation_type] = r.n;
    }
    const edgesTotal = byRelation.co_occurs + byRelation.temporal_next + byRelation.causal + byRelation.references;
    const indexedRecords = this.db.prepare(
      'SELECT COUNT(DISTINCT record_id) AS n FROM entity_edges WHERE scope_id = ?',
    ).get(scopeId).n;

    return { scopeId, edgesTotal, byRelation, indexedRecords };
  },
};
