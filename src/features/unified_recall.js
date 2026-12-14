// Unified recall across the three encrypted knowledge islands: facts (authority + temporal validity),
// lessons (4-branch lessons + outcome feedback), and vault_records (per-branch ACL control).
import { randomId } from '../crypto.js';
import { invalid, memoryError } from '../errors.js';
import { inspectInjectionOnly } from '../purity_gate.js';
import { escapeXml, tokenize } from '../text.js';
import { checkId, checkText, clampLimit, toMs } from '../util.js';
import { getBm25Params, normalizeBm25 } from '../ports/entity_query_scoring.js';
import { accentExactRatio, extractContentTerms, extractIdentifiers, queryCoverage, strictContentTerms, stripQueryEnvelope } from './recall.js';

export const ISLAND_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS island_keys (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('fact','lesson','vault')),
  item_id TEXT NOT NULL,
  branch_id TEXT,
  key TEXT NOT NULL,
  exact INTEGER NOT NULL,
  tf INTEGER NOT NULL,
  dl INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS island_keys_lookup ON island_keys (scope_id, item_kind, key, tf DESC, dl, item_id);
CREATE INDEX IF NOT EXISTS island_keys_item ON island_keys (scope_id, item_kind, item_id);
CREATE INDEX IF NOT EXISTS idx_lessons_scope_lesson ON deepsea_lessons (scope_id, lesson_id, is_current, retracted_at);
CREATE TABLE IF NOT EXISTS deepsea_sync_epochs (
  scope_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, domain)
);
CREATE TABLE IF NOT EXISTS island_dirty_items (
  scope_id TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (scope_id, item_kind, item_id)
);
CREATE TRIGGER IF NOT EXISTS trg_island_facts_ins AFTER INSERT ON facts BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_facts_upd AFTER UPDATE ON facts BEGIN
  DELETE FROM island_keys WHERE scope_id = OLD.scope_id AND item_kind = 'fact' AND item_id = OLD.id;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_facts_del AFTER DELETE ON facts BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_lessons_ins AFTER INSERT ON deepsea_lessons BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_lessons_upd AFTER UPDATE ON deepsea_lessons BEGIN
  DELETE FROM island_keys WHERE scope_id = OLD.scope_id AND item_kind = 'lesson' AND item_id = OLD.lesson_id;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_lessons_del AFTER DELETE ON deepsea_lessons BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_vault_ins AFTER INSERT ON vault_records BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_vault_upd AFTER UPDATE ON vault_records BEGIN
  DELETE FROM island_keys WHERE scope_id = OLD.scope_id AND item_kind = 'vault' AND item_id = OLD.id;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_vault_del AFTER DELETE ON vault_records BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_keys_ins AFTER INSERT ON island_keys BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (NEW.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_keys_upd AFTER UPDATE ON island_keys BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_island_keys_del AFTER DELETE ON island_keys BEGIN
  INSERT OR IGNORE INTO island_dirty_items (scope_id, item_kind, item_id) VALUES (OLD.scope_id, OLD.item_kind, OLD.item_id);
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'island', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
`;

const ISLAND_KINDS = new Set(['fact', 'lesson', 'vault']);
const INITIALIZED_DBS = new WeakSet();
const SYNCED_LESSON_ROWS = new WeakMap();

const POSTING_CAP = 1000;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const AUTHORITY_BOOST = Object.freeze({
  1: 0.0,
  2: 0.10,
  3: 0.25,
  4: 0.45,
});

const LESSON_BRANCH_BOOST = Object.freeze({
  correction: 0.30,
  directive: 0.22,
  preference: 0.12,
  context: 0.04,
});

const round = (x) => Math.round(x * 1e6) / 1e6;

function safeDecryptText(engine, scopeId, id, cipher) {
  try {
    return engine.dec(scopeId, id, cipher);
  } catch {
    return null;
  }
}

function safeDecryptJson(engine, scopeId, id, cipher) {
  const plain = safeDecryptText(engine, scopeId, id, cipher);
  if (plain === null) return null;
  try {
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

function getLessonRowTracker(db) {
  let map = SYNCED_LESSON_ROWS.get(db);
  if (!map) {
    map = new Map();
    SYNCED_LESSON_ROWS.set(db, map);
  }
  return map;
}

function validateQuery(rawQuery) {
  const checked = checkText(rawQuery, 'query', 4000);
  const inj = inspectInjectionOnly(checked);
  if (!inj.ok) throw memoryError(1, 'query blocked by purity gate', { category: inj.category, field: 'query' });
  return stripQueryEnvelope(checked);
}

function writeIslandKeys(engine, scopeId, itemKind, itemId, text, branchId, now) {
  const toks = tokenize(text);
  const dl = Math.max(1, toks.length);
  const counts = new Map();
  for (const tok of toks) {
    const f = `f:${tok.folded}`;
    counts.set(f, { exact: 0, n: (counts.get(f)?.n || 0) + 1 });
    if (tok.exact !== tok.folded) {
      const e = `e:${tok.exact}`;
      counts.set(e, { exact: 1, n: (counts.get(e)?.n || 0) + 1 });
    }
  }
  engine.db.prepare('DELETE FROM island_keys WHERE scope_id = ? AND item_kind = ? AND item_id = ?')
    .run(scopeId, itemKind, itemId);
  const ins = engine.db.prepare(`INSERT INTO island_keys
    (id, scope_id, item_kind, item_id, branch_id, key, exact, tf, dl, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [k, v] of counts) {
    ins.run(randomId('ik'), scopeId, itemKind, itemId, branchId ?? null, engine.ik(k), v.exact, v.n, dl, now, now);
  }
  engine._islandStatsCache?.delete(scopeId);
  return counts.size;
}

function passesLexicalFloor(termsCount, matchedTerms, cov, text, queryIdentifiers) {
  if (termsCount < 4 || matchedTerms >= 2 || cov >= 0.34) return true;
  if (queryIdentifiers.length) {
    const lower = text.toLowerCase();
    if (queryIdentifiers.some((id) => lower.includes(id))) return true;
  }
  return false;
}

const ISLAND_STMTS = new WeakMap();

function getIslandStmts(db) {
  let s = ISLAND_STMTS.get(db);
  if (s) return s;
  s = {
    getEpoch: db.prepare("SELECT rev FROM deepsea_sync_epochs WHERE scope_id = ? AND domain = 'island'"),
    statsByKind: db.prepare(`SELECT COUNT(*) AS n, AVG(dl) AS avgdl FROM (
      SELECT item_id, MAX(dl) AS dl FROM island_keys WHERE scope_id = ? AND item_kind = ? GROUP BY item_id
    )`),
    postings: db.prepare(`SELECT item_id, tf, dl FROM island_keys
      WHERE scope_id = ? AND item_kind = ? AND key = ? ORDER BY tf DESC, dl, item_id LIMIT ?`),
    dfOf: db.prepare('SELECT COUNT(*) AS n FROM island_keys WHERE scope_id = ? AND item_kind = ? AND key = ?'),
  };
  ISLAND_STMTS.set(db, s);
  return s;
}

function getIslandEpoch(db, scopeId) {
  return getIslandStmts(db).getEpoch.get(scopeId)?.rev ?? 0;
}

function getCachedIslandStats(engine, scopeId, itemKind) {
  const stmts = getIslandStmts(engine.db);
  if (engine.db.dialect === 'postgres') {
    return stmts.statsByKind.get(scopeId, itemKind) || { n: 0, avgdl: 1 };
  }
  const rev = getIslandEpoch(engine.db, scopeId);
  engine._islandStatsCache ||= new Map();
  let scopeEntry = engine._islandStatsCache.get(scopeId);
  if (!scopeEntry || scopeEntry.rev !== rev) {
    scopeEntry = { rev, byKind: new Map() };
    engine._islandStatsCache.set(scopeId, scopeEntry);
  }
  let stats = scopeEntry.byKind.get(itemKind);
  if (!stats) {
    stats = stmts.statsByKind.get(scopeId, itemKind) || { n: 0, avgdl: 1 };
    scopeEntry.byKind.set(itemKind, stats);
  }
  return stats;
}

function scoreIslandBm25(engine, scopeId, itemKind, terms) {
  const stmts = getIslandStmts(engine.db);
  const stats = getCachedIslandStats(engine, scopeId, itemKind);
  const N = stats?.n || 0;
  const avgdl = stats?.avgdl || 1;
  const normBm25 = new Map();
  const exactHit = new Map();
  const matchedCount = new Map();
  if (N === 0 || !terms.length) return { normBm25, exactHit, matchedCount };

  const rawBm25 = new Map();
  const seen = new Set();
  const postings = stmts.postings;
  const dfOf = stmts.dfOf;

  for (const term of terms) {
    if (seen.has(term.folded)) continue;
    seen.add(term.folded);
    const fKey = engine.ik(`f:${term.folded}`);
    const rows = postings.all(scopeId, itemKind, fKey, POSTING_CAP);
    if (!rows.length) continue;
    const df = rows.length >= POSTING_CAP ? dfOf.get(scopeId, itemKind, fKey).n : rows.length;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (const r of rows) {
      const s = idf * ((r.tf * (BM25_K1 + 1)) / (r.tf + BM25_K1 * (1 - BM25_B + (BM25_B * r.dl) / avgdl)));
      rawBm25.set(r.item_id, (rawBm25.get(r.item_id) || 0) + s);
      matchedCount.set(r.item_id, (matchedCount.get(r.item_id) || 0) + 1);
    }
    if (term.exact !== term.folded) {
      const eKey = engine.ik(`e:${term.exact}`);
      for (const r of postings.all(scopeId, itemKind, eKey, POSTING_CAP)) {
        exactHit.set(r.item_id, (exactHit.get(r.item_id) || 0) + 1);
      }
    }
  }

  if (rawBm25.size) {
    const { midpoint, steepness } = getBm25Params(terms.length);
    const top = Math.max(...rawBm25.values(), 0);
    for (const [id, raw] of rawBm25) {
      const rel = top > 0 ? raw / top : 0;
      normBm25.set(id, 0.5 * rel + 0.5 * normalizeBm25(raw, midpoint / 2, steepness));
    }
  }
  return { normBm25, exactHit, matchedCount };
}

function fitTruncatedTag(openTag, closeTag, rawBody, maxTagLen) {
  const overhead = openTag.length + closeTag.length;
  const fullEscaped = escapeXml(rawBody);
  if (overhead + fullEscaped.length <= maxTagLen) {
    return { tag: `${openTag}${fullEscaped}${closeTag}`, wasTruncated: false };
  }
  const bodyRoom = maxTagLen - overhead;
  if (bodyRoom < 4 || !rawBody.length) return null;

  let lo = 1;
  let hi = rawBody.length - 1;
  let bestRaw = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let slice = rawBody.slice(0, mid);
    if (slice.length > 0) {
      const code = slice.charCodeAt(slice.length - 1);
      if (code >= 0xD800 && code <= 0xDBFF) slice = slice.slice(0, -1);
    }
    if (!slice.length) {
      lo = mid + 1;
      continue;
    }
    const candidate = `${escapeXml(slice)}…`;
    if (candidate.length <= bodyRoom) {
      bestRaw = slice;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!bestRaw) return null;
  let cleanRaw = bestRaw;
  if (cleanRaw.length >= 12) {
    const sp = cleanRaw.lastIndexOf(' ');
    if (sp > cleanRaw.length * 0.6) cleanRaw = cleanRaw.slice(0, sp).trimEnd();
  }
  const escaped = `${escapeXml(cleanRaw || bestRaw)}…`;
  if (escaped.length > bodyRoom) return null;
  return { tag: `${openTag}${escaped}${closeTag}`, wasTruncated: true };
}

function sectionRenderedLength(spec, tags, tagsLen) {
  if (!tags.length) return 0;
  return spec.open.length + 1 + tagsLen + (tags.length - 1) + 1 + spec.close.length;
}

function totalRenderedLength(states) {
  let total = 0;
  let nonEmpty = 0;
  for (const st of states) {
    const len = sectionRenderedLength(st.spec, st.tags, st.tagsLen);
    if (len > 0) {
      total += len;
      nonEmpty += 1;
    }
  }
  return total + Math.max(0, nonEmpty - 1);
}

/**
 * Formats the results of the 3 knowledge islands into a safe XML block (everything escaped via escapeXml),
 * keeping the XML valid within every character-budget limit.
 */
export function formatUnifiedContextBlocks({ verifiedFacts = [], activeLessons = [], vaultMatches = [], maxChars = 4000 } = {}) {
  const facts = Array.isArray(verifiedFacts) ? verifiedFacts : [];
  const lessons = Array.isArray(activeLessons) ? activeLessons : [];
  const vault = Array.isArray(vaultMatches) ? vaultMatches : [];
  const budget = Math.max(0, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 4000);

  const specs = [
    {
      key: 'facts',
      open: '<verified_facts>',
      close: '</verified_facts>',
      weight: 0.35,
      items: facts.map((f) => {
        const openTag = `<fact id="${escapeXml(f.factId ?? f.id ?? '')}" authority="${escapeXml(f.authorityRank ?? f.authority ?? '')}" validFrom="${escapeXml(f.validFrom ?? '')}" validUntil="${escapeXml(f.validUntil ?? '')}">`;
        const closeTag = '</fact>';
        const rawBody = `${f.subject ?? ''} | ${f.predicate ?? ''}: ${f.value ?? ''}`;
        return { openTag, closeTag, rawBody, fullTag: `${openTag}${escapeXml(rawBody)}${closeTag}` };
      }),
    },
    {
      key: 'lessons',
      open: '<active_lessons>',
      close: '</active_lessons>',
      weight: 0.30,
      items: lessons.map((l) => {
        const openTag = `<lesson id="${escapeXml(l.lessonId ?? l.id ?? '')}" branch="${escapeXml(l.branch ?? '')}" revision="${escapeXml(l.revision ?? '')}" failingCount="${escapeXml(l.outcomes?.stillFailing ?? l.failingCount ?? 0)}">`;
        const closeTag = '</lesson>';
        const rawBody = String(l.text ?? '');
        return { openTag, closeTag, rawBody, fullTag: `${openTag}${escapeXml(rawBody)}${closeTag}` };
      }),
    },
    {
      key: 'vault',
      open: '<vault_evidence>',
      close: '</vault_evidence>',
      weight: 0.35,
      items: vault.map((v) => {
        const openTag = `<vault record="${escapeXml(v.recordId ?? v.id ?? '')}" branch="${escapeXml(v.branchId ?? v.branch ?? '')}">`;
        const closeTag = '</vault>';
        const rawBody = String(v.text ?? '');
        return { openTag, closeTag, rawBody, fullTag: `${openTag}${escapeXml(rawBody)}${closeTag}` };
      }),
    },
  ];

  const active = specs.filter((s) => s.items.length > 0);
  if (!active.length) {
    return { text: '', includedFacts: 0, includedLessons: 0, includedVault: 0, truncated: false };
  }

  // Fast path: check whether everything fits the budget without trimming.
  const fullBlocks = active.map((s) => `${s.open}\n${s.items.map((x) => x.fullTag).join('\n')}\n${s.close}`);
  const fullText = fullBlocks.join('\n');
  if (fullText.length <= budget) {
    return {
      text: fullText,
      includedFacts: facts.length,
      includedLessons: lessons.length,
      includedVault: vault.length,
      truncated: false,
    };
  }

  if (budget === 0) {
    return { text: '', includedFacts: 0, includedLessons: 0, includedVault: 0, truncated: true };
  }

  // Phase 1: proportional allocation (water-filling) by the actual demand of the islands that have data.
  const states = active.map((spec, idx) => ({
    spec,
    desiredLen: fullBlocks[idx].length,
    tags: [],
    tagsLen: 0,
    nextIdx: 0,
    truncatedLast: false,
  }));

  const sepReserve = Math.max(0, states.length - 1);
  let pool = Math.max(0, budget - sepReserve);
  const quotas = new Map();
  let unassigned = [...states];
  while (unassigned.length > 0) {
    const totalWeight = unassigned.reduce((sum, st) => sum + st.spec.weight, 0);
    let released = false;
    const next = [];
    for (const st of unassigned) {
      const share = Math.floor((pool * st.spec.weight) / totalWeight);
      if (st.desiredLen <= share) {
        quotas.set(st.spec.key, st.desiredLen);
        pool -= st.desiredLen;
        released = true;
      } else {
        next.push(st);
      }
    }
    if (!released) {
      let assigned = 0;
      for (let i = 0; i < next.length; i += 1) {
        const st = next[i];
        const q = i === next.length - 1
          ? Math.max(0, pool - assigned)
          : Math.floor((pool * st.spec.weight) / totalWeight);
        quotas.set(st.spec.key, q);
        assigned += q;
      }
      break;
    }
    unassigned = next;
  }

  const packWhole = (st, maxSecLen) => {
    const wrapperOverhead = st.spec.open.length + 1 + 1 + st.spec.close.length;
    while (!st.truncatedLast && st.nextIdx < st.spec.items.length) {
      const item = st.spec.items[st.nextIdx];
      const curLen = sectionRenderedLength(st.spec, st.tags, st.tagsLen);
      const extra = st.tags.length === 0 ? wrapperOverhead : 1;
      const room = maxSecLen - curLen - extra;
      if (item.fullTag.length <= room) {
        st.tags.push(item.fullTag);
        st.tagsLen += item.fullTag.length;
        st.nextIdx += 1;
      } else {
        break;
      }
    }
  };

  const packTruncatedOne = (st, maxSecLen) => {
    if (st.truncatedLast || st.nextIdx >= st.spec.items.length) return false;
    const item = st.spec.items[st.nextIdx];
    const curLen = sectionRenderedLength(st.spec, st.tags, st.tagsLen);
    const extra = st.tags.length === 0 ? (st.spec.open.length + 1 + 1 + st.spec.close.length) : 1;
    const room = maxSecLen - curLen - extra;
    const fitted = fitTruncatedTag(item.openTag, item.closeTag, item.rawBody, room);
    if (!fitted) return false;
    st.tags.push(fitted.tag);
    st.tagsLen += fitted.tag.length;
    st.nextIdx += 1;
    st.truncatedLast = fitted.wasTruncated;
    return true;
  };

  for (const st of states) {
    const q = quotas.get(st.spec.key) || 0;
    packWhole(st, q);
    if (st.tags.length === 0) packTruncatedOne(st, q);
  }

  // Phase 2: reclaim leftover budget (or when the quota is too tight) and fill by priority facts → lessons → vault.
  for (const st of states) {
    if (st.truncatedLast || st.nextIdx >= st.spec.items.length) continue;
    const curTotal = totalRenderedLength(states);
    const curSec = sectionRenderedLength(st.spec, st.tags, st.tagsLen);
    const hasOtherSections = states.some((o) => o !== st && o.tags.length > 0);
    const newSepCost = curSec === 0 && hasOtherSections ? 1 : 0;
    const maxSecLen = curSec + Math.max(0, budget - curTotal - newSepCost);
    packWhole(st, maxSecLen);
    if (!st.truncatedLast && st.nextIdx < st.spec.items.length) {
      const updatedTotal = totalRenderedLength(states);
      const updatedSec = sectionRenderedLength(st.spec, st.tags, st.tagsLen);
      const updatedSep = updatedSec === 0 && hasOtherSections ? 1 : 0;
      const roomForOne = updatedSec + Math.max(0, budget - updatedTotal - updatedSep);
      packTruncatedOne(st, roomForOne);
    }
  }

  const emitted = [];
  const counts = { facts: 0, lessons: 0, vault: 0 };
  for (const st of states) {
    if (!st.tags.length) continue;
    counts[st.spec.key] = st.tags.length;
    emitted.push(`${st.spec.open}\n${st.tags.join('\n')}\n${st.spec.close}`);
  }
  return {
    text: emitted.join('\n'),
    includedFacts: counts.facts,
    includedLessons: counts.lessons,
    includedVault: counts.vault,
    truncated: true,
  };
}

export const unifiedRecallMethods = {
  /** Initializes the island_keys table and index exactly once per DB session. */
  ensureIslandSchema() {
    if (!INITIALIZED_DBS.has(this.db)) {
      if (this.db.dialect !== 'postgres') this.db.exec('DROP TRIGGER IF EXISTS trg_island_keys_del;');
      this.db.exec(ISLAND_SCHEMA_SQL);
      INITIALIZED_DBS.add(this.db);
    }
  },

  /** Writes HMAC index entries (f:<folded>, e:<exact>) for a knowledge-island item; stores no raw text. */
  indexIslandItem(scopeId, itemKind, itemId, text, { branchId = null } = {}) {
    this.checkScopeId(scopeId);
    if (!ISLAND_KINDS.has(itemKind)) throw invalid("itemKind must be 'fact', 'lesson', or 'vault'");
    checkId(itemId, 'itemId');
    this.ensureIslandSchema();
    if (itemKind === 'vault' && branchId === '_trash') {
      this.db.prepare('DELETE FROM island_keys WHERE scope_id = ? AND item_kind = ? AND item_id = ?')
        .run(scopeId, itemKind, itemId);
      return { itemId, itemKind, keys: 0 };
    }
    const now = this.now();
    return this.tx(() => {
      const keys = writeIslandKeys(this, scopeId, itemKind, itemId, text, branchId ?? null, now);
      if (itemKind === 'lesson') {
        const cur = this.db.prepare('SELECT id FROM deepsea_lessons WHERE scope_id = ? AND lesson_id = ? AND is_current = 1 AND retracted_at IS NULL')
          .get(scopeId, itemId);
        const tracker = getLessonRowTracker(this.db);
        if (cur) tracker.set(`${scopeId}\0${itemId}`, cur.id);
        else tracker.delete(`${scopeId}\0${itemId}`);
      }
      return { itemId, itemKind, keys };
    });
  },

  /** Removes all HMAC keys of an item from island_keys. */
  unindexIslandItem(scopeId, itemKind, itemId) {
    this.checkScopeId(scopeId);
    if (!ISLAND_KINDS.has(itemKind)) throw invalid("itemKind must be 'fact', 'lesson', or 'vault'");
    checkId(itemId, 'itemId');
    this.ensureIslandSchema();
    const removed = this.db.prepare('DELETE FROM island_keys WHERE scope_id = ? AND item_kind = ? AND item_id = ?')
      .run(scopeId, itemKind, itemId).changes;
    if (itemKind === 'lesson') getLessonRowTracker(this.db).delete(`${scopeId}\0${itemId}`);
    return { itemId, itemKind, removed };
  },

  /**
   * Lazily syncs the island_keys index for a scope:
   * - Removes old keys of facts that are no longer active, lessons no longer current/revoked, archived vault records.
   * - Backfills missing records (or lessons that moved to a new revision).
   */
  syncIslandIndex(scopeId) {
    this.checkScopeId(scopeId);
    this.ensureIslandSchema();
    const useEpochTriggers = this.db.dialect !== 'postgres';
    let pgVer = -1;
    let pgCounts = null;
    if (useEpochTriggers) {
      const rev = getIslandEpoch(this.db, scopeId);
      this._islandSyncRev ||= new Map();
      if (this._islandSyncRev.get(scopeId) === rev) {
        return { indexed: { facts: 0, lessons: 0, vault: 0 }, pruned: { facts: 0, lessons: 0, vault: 0 }, cached: true };
      }
    } else {
      pgVer = typeof this.scopeVersion === 'function' ? this.scopeVersion(scopeId) : -1;
      pgCounts = this.db.prepare(`SELECT
        (SELECT COUNT(*) FROM facts WHERE scope_id = ? AND status = 'active' AND retracted_at IS NULL) AS f,
        (SELECT COUNT(*) FROM deepsea_lessons WHERE scope_id = ? AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL) AS l,
        (SELECT COUNT(*) FROM vault_records WHERE scope_id = ? AND archived_at IS NULL AND branch_id != '_trash') AS v,
        (SELECT COUNT(*) FROM island_keys WHERE scope_id = ?) AS k`).get(scopeId, scopeId, scopeId, scopeId);
      const sig = `${pgVer}|${pgCounts.f}|${pgCounts.l}|${pgCounts.v}|${pgCounts.k}`;
      this._islandSyncSig ||= new Map();
      if (this._islandSyncSig.get(scopeId) === sig && (pgCounts.k > 0 || (pgCounts.f === 0 && pgCounts.l === 0 && pgCounts.v === 0))) {
        return { indexed: { facts: 0, lessons: 0, vault: 0 }, pruned: { facts: 0, lessons: 0, vault: 0 }, cached: true };
      }
    }
    const now = this.now();
    const tracker = getLessonRowTracker(this.db);

    return this.tx(() => {
      const pruned = { facts: 0, lessons: 0, vault: 0 };
      const indexed = { facts: 0, lessons: 0, vault: 0 };

      // 0. Purge remaining partial postings of any item that suffered partial island_keys deletion so steps 1-3 cleanly re-index it in full
      const dirtyItems = this.db.prepare('SELECT item_kind, item_id FROM island_dirty_items WHERE scope_id = ?').all(scopeId);
      if (dirtyItems.length) {
        const delDirty = this.db.prepare('DELETE FROM island_keys WHERE scope_id = ? AND item_kind = ? AND item_id = ?');
        for (const d of dirtyItems) delDirty.run(scopeId, d.item_kind, d.item_id);
        this.db.prepare('DELETE FROM island_dirty_items WHERE scope_id = ?').run(scopeId);
      }

      // 1. Facts: prune stale & backfill
      pruned.facts = this.db.prepare(`DELETE FROM island_keys
        WHERE scope_id = ? AND item_kind = 'fact'
          AND item_id NOT IN (
            SELECT id FROM facts WHERE scope_id = ? AND status = 'active' AND retracted_at IS NULL
          )`).run(scopeId, scopeId).changes;

      const missingFacts = this.db.prepare(`SELECT id, payload_cipher FROM facts
        WHERE scope_id = ? AND status = 'active' AND retracted_at IS NULL
          AND id NOT IN (
            SELECT DISTINCT item_id FROM island_keys WHERE scope_id = ? AND item_kind = 'fact'
          )`).all(scopeId, scopeId);
      for (const f of missingFacts) {
        const p = safeDecryptJson(this, scopeId, f.id, f.payload_cipher);
        if (!p || typeof p !== 'object') continue;
        writeIslandKeys(this, scopeId, 'fact', f.id, `${p.subject ?? ''} ${p.predicate ?? ''} ${p.value ?? ''}`, null, now);
        indexed.facts += 1;
      }

      // 2. Lessons: prune stale & backfill / update on revision change
      pruned.lessons = this.db.prepare(`DELETE FROM island_keys
        WHERE scope_id = ? AND item_kind = 'lesson'
          AND item_id NOT IN (
            SELECT lesson_id FROM deepsea_lessons WHERE scope_id = ? AND is_current = 1 AND retracted_at IS NULL AND superseded_by IS NULL
          )`).run(scopeId, scopeId).changes;

      const currentLessons = this.db.prepare(`SELECT l.id, l.lesson_id, l.branch, l.text_cipher,
          l.context_cipher, l.mistake_cipher, l.fix_cipher, l.reason_cipher, l.updated_at,
          ik.max_updated, ik.indexed_branch
        FROM deepsea_lessons l
        LEFT JOIN (
          SELECT item_id, MAX(updated_at) AS max_updated, MAX(branch_id) AS indexed_branch
          FROM island_keys WHERE scope_id = ? AND item_kind = 'lesson' GROUP BY item_id
        ) ik ON ik.item_id = l.lesson_id
        WHERE l.scope_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL AND l.superseded_by IS NULL`).all(scopeId, scopeId);

      const liveLessonKeys = new Set();
      for (const l of currentLessons) {
        const trackKey = `${scopeId}\0${l.lesson_id}`;
        liveLessonKeys.add(trackKey);
        const prevRowId = tracker.get(trackKey);
        const missing = l.max_updated === null || l.max_updated === undefined;
        const stale = !missing && (l.updated_at > l.max_updated || l.indexed_branch !== l.branch || (prevRowId && prevRowId !== l.id));
        if (missing || stale) {
          const text = safeDecryptText(this, scopeId, l.id, l.text_cipher);
          if (text !== null) {
            const parts = [text];
            for (const [col, field] of [['context_cipher', 'context'], ['mistake_cipher', 'mistake'], ['fix_cipher', 'fix'], ['reason_cipher', 'reason']]) {
              if (l[col]) {
                const v = safeDecryptText(this, scopeId, `${l.id}:${field}`, l[col]);
                if (v) parts.push(v);
              }
            }
            writeIslandKeys(this, scopeId, 'lesson', l.lesson_id, parts.join('\n'), l.branch, Math.max(now, l.updated_at));
            indexed.lessons += 1;
          }
        }
        tracker.set(trackKey, l.id);
      }
      const prefix = `${scopeId}\0`;
      for (const k of [...tracker.keys()]) {
        if (k.startsWith(prefix) && !liveLessonKeys.has(k)) tracker.delete(k);
      }

      // 3. Vault records: prune archived ones or those in _trash & backfill active ones (except _trash)
      pruned.vault = this.db.prepare(`DELETE FROM island_keys
        WHERE scope_id = ? AND item_kind = 'vault'
          AND item_id NOT IN (
            SELECT id FROM vault_records WHERE scope_id = ? AND archived_at IS NULL AND branch_id != '_trash'
          )`).run(scopeId, scopeId).changes;

      const missingVault = this.db.prepare(`SELECT id, branch_id, text_cipher FROM vault_records
        WHERE scope_id = ? AND archived_at IS NULL AND branch_id != '_trash'
          AND id NOT IN (
            SELECT DISTINCT item_id FROM island_keys WHERE scope_id = ? AND item_kind = 'vault'
          )`).all(scopeId, scopeId);
      for (const v of missingVault) {
        const text = safeDecryptText(this, scopeId, v.id, v.text_cipher);
        if (text === null) continue;
        writeIslandKeys(this, scopeId, 'vault', v.id, text, v.branch_id, now);
        indexed.vault += 1;
      }

      this.db.prepare('DELETE FROM island_dirty_items WHERE scope_id = ?').run(scopeId);
      if (useEpochTriggers) {
        const postRev = getIslandEpoch(this.db, scopeId);
        this._islandSyncRev.set(scopeId, postRev);
      } else {
        const afterK = this.db.prepare('SELECT COUNT(*) AS k FROM island_keys WHERE scope_id = ?').get(scopeId).k;
        this._islandSyncSig.set(scopeId, `${pgVer}|${pgCounts.f}|${pgCounts.l}|${pgCounts.v}|${afterK}`);
      }
      if (indexed.facts || indexed.lessons || indexed.vault || pruned.facts || pruned.lessons || pruned.vault) {
        this._islandStatsCache?.delete(scopeId);
      }
      return { indexed, pruned };
    });
  },

  /**
   * Searches verified facts: strict temporal validity filter, prefers authority (owner_explicit = 4)
   * and protects Vietnamese diacritics. Never returns disputed/superseded/rejected/retracted/expired.
   */
  searchVerifiedFacts(args = {}) {
    const { scopeId, principalId, limit = 6 } = args;
    this.acl(principalId, scopeId, 'r');
    const query = validateQuery(args.query);
    const now = toMs(args.now) ?? this.now();
    const lim = clampLimit(limit, 6);
    this.ensureIslandSchema();
    this.syncIslandIndex(scopeId);

    const allTerms = tokenize(query);
    const contentTerms = extractContentTerms(query);
    const terms = contentTerms.length ? contentTerms : allTerms;
    if (!terms.length) return { items: [] };

    const { normBm25, exactHit, matchedCount } = scoreIslandBm25(this, scopeId, 'fact', terms);
    if (!normBm25.size) return { items: [] };

    const uniqueTermCount = new Set(terms.map((t) => t.folded)).size;
    const queryIdentifiers = extractIdentifiers(query);
    const accentedTerms = terms.filter((t) => t.exact !== t.folded).length;
    const preRanked = [...normBm25.entries()]
      .map(([id, bm25]) => {
        const preExact = accentedTerms ? 0.10 * Math.min(1, (exactHit.get(id) || 0) / accentedTerms) : 0;
        return { id, bm25, matched: matchedCount.get(id) || 0, pre: bm25 + preExact };
      })
      .sort((a, b) => b.pre - a.pre || (a.id < b.id ? -1 : 1));

    const fetchFact = this.db.prepare(`SELECT * FROM facts
      WHERE id = ? AND scope_id = ?
        AND status = 'active'
        AND retracted_at IS NULL
        AND (valid_from IS NULL OR valid_from <= ?)
        AND (valid_until IS NULL OR valid_until > ?)`);

    const cap = Math.max(lim * 8, 64);
    const scored = [];
    for (const cand of preRanked) {
      if (scored.length >= cap) break;
      const row = fetchFact.get(cand.id, scopeId, now, now);
      if (!row) continue;
      const p = safeDecryptJson(this, scopeId, row.id, row.payload_cipher);
      if (!p || typeof p !== 'object') continue;
      const fullText = `${p.subject} ${p.predicate} ${p.value}`;
      const cov = queryCoverage(fullText, query);
      if (!passesLexicalFloor(uniqueTermCount, cand.matched, cov, fullText, queryIdentifiers)) continue;
      const acc = accentExactRatio(fullText, query);
      let lexScore = cand.bm25 * (0.55 + 0.45 * cov);
      if (accentedTerms > 0) {
        lexScore += acc.ratio > 0 ? 0.16 * acc.ratio : -0.04;
        if (acc.mismatchRatio > 0) lexScore -= 0.18 * acc.mismatchRatio;
      }
      const authBoost = AUTHORITY_BOOST[row.authority_rank] ?? 0;
      const score = round(Math.max(0.000001, lexScore) * (1 + authBoost) + 0.15 * authBoost);
      scored.push({
        factId: row.id,
        subject: p.subject,
        predicate: p.predicate,
        value: p.value,
        authorityRank: row.authority_rank,
        validFrom: row.valid_from,
        validUntil: row.valid_until,
        eventDate: row.event_date,
        score,
        createdAt: row.created_at,
      });
    }

    scored.sort((a, b) => b.score - a.score
      || b.authorityRank - a.authorityRank
      || b.createdAt - a.createdAt
      || (a.factId < b.factId ? -1 : 1));

    return {
      items: scored.slice(0, lim).map(({ createdAt: _c, ...item }) => item),
    };
  },

  /**
   * Searches currently valid lessons: checks the source is live + blocks private sources when !deviceLocal,
   * prefers branch correction > directive > preference > context and adds a strong score for still_failing > 0.
   */
  searchActiveLessons(args = {}) {
    const { scopeId, principalId, deviceLocal = false, limit = 5 } = args;
    this.acl(principalId, scopeId, 'r');
    const query = validateQuery(args.query);
    const lim = clampLimit(limit, 5);
    this.ensureIslandSchema();
    this.syncIslandIndex(scopeId);

    const contentTerms = strictContentTerms(query);
    if (!contentTerms.length) return { items: [] };
    const terms = contentTerms;

    const { normBm25, exactHit, matchedCount } = scoreIslandBm25(this, scopeId, 'lesson', terms);
    if (!normBm25.size) return { items: [] };

    const uniqueTermCount = new Set(terms.map((t) => t.folded)).size;
    const queryIdentifiers = extractIdentifiers(query);
    const accentedTerms = terms.filter((t) => t.exact !== t.folded).length;
    const preRanked = [...normBm25.entries()]
      .map(([id, bm25]) => {
        const preExact = accentedTerms ? 0.10 * Math.min(1, (exactHit.get(id) || 0) / accentedTerms) : 0;
        return { id, bm25, matched: matchedCount.get(id) || 0, pre: bm25 + preExact };
      })
      .sort((a, b) => b.pre - a.pre || (a.id < b.id ? -1 : 1));

    const privateGuard = deviceLocal ? '' : `
        AND NOT EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je_priv
          CROSS JOIN sources s_priv ON s_priv.scope_id = l.scope_id AND s_priv.source_id = je_priv.value
          WHERE s_priv.channel_type = 'private'
        )`;

    const fetchLesson = this.db.prepare(`SELECT l.* FROM deepsea_lessons l
      WHERE l.scope_id = ? AND l.lesson_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL AND l.superseded_by IS NULL
        AND EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je
          CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
        )${privateGuard}`);

    const fetchOutcomes = this.db.prepare(`SELECT outcome, COUNT(*) AS n
      FROM lesson_outcomes WHERE scope_id = ? AND lesson_id = ? GROUP BY outcome`);

    const cap = Math.max(lim * 8, 64);
    const scored = [];
    for (const cand of preRanked) {
      if (scored.length >= cap) break;
      const row = fetchLesson.get(scopeId, cand.id);
      if (!row) continue;

      const text = safeDecryptText(this, scopeId, row.id, row.text_cipher);
      if (text === null) continue;
      const context = row.context_cipher ? safeDecryptText(this, scopeId, `${row.id}:context`, row.context_cipher) : null;
      const mistake = row.mistake_cipher ? safeDecryptText(this, scopeId, `${row.id}:mistake`, row.mistake_cipher) : null;
      const fix = row.fix_cipher ? safeDecryptText(this, scopeId, `${row.id}:fix`, row.fix_cipher) : null;
      const reason = row.reason_cipher ? safeDecryptText(this, scopeId, `${row.id}:reason`, row.reason_cipher) : null;
      const searchText = [text, context, mistake, fix, reason].filter(Boolean).join('\n');
      const cov = queryCoverage(searchText, query);
      if (cand.matched < 1 || !passesLexicalFloor(uniqueTermCount, cand.matched, cov, searchText, queryIdentifiers)) continue;
      const acc = accentExactRatio(searchText, query);

      const outcomes = { applied: 0, improved: 0, stillFailing: 0 };
      for (const o of fetchOutcomes.all(scopeId, row.lesson_id)) {
        if (o.outcome === 'applied') outcomes.applied = o.n;
        else if (o.outcome === 'improved') outcomes.improved = o.n;
        else if (o.outcome === 'still_failing') outcomes.stillFailing = o.n;
      }

      let lexScore = cand.bm25 * (0.55 + 0.45 * cov);
      if (accentedTerms > 0) {
        lexScore += acc.ratio > 0 ? 0.16 * acc.ratio : -0.04;
        if (acc.mismatchRatio > 0) lexScore -= 0.18 * acc.mismatchRatio;
      }
      const branchBoost = LESSON_BRANCH_BOOST[row.branch] ?? 0;
      const failingBoost = outcomes.stillFailing > 0
        ? Math.min(0.45, 0.20 + 0.08 * Math.log2(1 + outcomes.stillFailing))
        : 0;
      const priority = branchBoost + failingBoost;
      const score = round(Math.max(0.000001, lexScore) * (1 + priority) + 0.10 * priority);

      scored.push({
        lessonId: row.lesson_id,
        branch: row.branch,
        revision: row.revision,
        text,
        context,
        mistake,
        fix,
        reason,
        supersededBy: row.superseded_by ?? null,
        sourceIds: JSON.parse(row.source_ids),
        outcomes,
        score,
        createdAt: row.created_at,
      });
    }

    scored.sort((a, b) => b.score - a.score
      || b.outcomes.stillFailing - a.outcomes.stillFailing
      || (LESSON_BRANCH_BOOST[b.branch] ?? 0) - (LESSON_BRANCH_BOOST[a.branch] ?? 0)
      || b.createdAt - a.createdAt
      || (a.lessonId < b.lessonId ? -1 : 1));

    return { items: scored.slice(0, lim) };
  },

  /**
   * Searches Vault records with fail-closed per-branch ACL control:
   * MUST check branchMode(principalId, scopeId, row.branch_id) in {'r','rw'} BEFORE decrypting.
   */
  searchAuthorizedVault(args = {}) {
    const { scopeId, principalId, limit = 6 } = args;
    this.acl(principalId, scopeId, 'r');
    const query = validateQuery(args.query);
    const lim = clampLimit(limit, 6);

    const requestedBranches = args.branchIds ?? args.branchFilter ?? null;
    let allowedBranches = null;
    if (requestedBranches !== null && requestedBranches !== undefined) {
      if (!Array.isArray(requestedBranches)) throw invalid('branchIds must be an array', { field: 'branchIds' });
      if (!requestedBranches.length) return { items: [] };
      allowedBranches = new Set();
      for (const b of requestedBranches) {
        checkId(b, 'branchIds[]');
        for (const sub of this.subtree(scopeId, b)) allowedBranches.add(sub);
      }
    }

    this.ensureIslandSchema();
    this.syncIslandIndex(scopeId);

    const allTerms = tokenize(query);
    const contentTerms = extractContentTerms(query);
    const terms = contentTerms.length ? contentTerms : allTerms;
    if (!terms.length) return { items: [] };

    const { normBm25, exactHit, matchedCount } = scoreIslandBm25(this, scopeId, 'vault', terms);
    if (!normBm25.size) return { items: [] };

    const uniqueTermCount = new Set(terms.map((t) => t.folded)).size;
    const queryIdentifiers = extractIdentifiers(query);
    const accentedTerms = terms.filter((t) => t.exact !== t.folded).length;
    const preRanked = [...normBm25.entries()]
      .map(([id, bm25]) => {
        const preExact = accentedTerms ? 0.10 * Math.min(1, (exactHit.get(id) || 0) / accentedTerms) : 0;
        return { id, bm25, matched: matchedCount.get(id) || 0, pre: bm25 + preExact };
      })
      .sort((a, b) => b.pre - a.pre || (a.id < b.id ? -1 : 1));

    const fetchVault = this.db.prepare(`SELECT id, branch_id, text_cipher, created_at
      FROM vault_records WHERE id = ? AND scope_id = ? AND archived_at IS NULL AND branch_id != '_trash'`);

    const branchModes = new Map();
    const isBranchAllowed = (branchId) => {
      if (branchId === '_trash') return false;
      if (branchModes.has(branchId)) return branchModes.get(branchId);
      const mode = this.branchMode(principalId, scopeId, branchId);
      const ok = mode === 'r' || mode === 'rw';
      branchModes.set(branchId, ok);
      return ok;
    };

    const cap = Math.max(lim * 8, 64);
    const scored = [];
    for (const cand of preRanked) {
      if (scored.length >= cap) break;
      const row = fetchVault.get(cand.id, scopeId);
      if (!row || row.branch_id === '_trash') continue;
      if (allowedBranches && !allowedBranches.has(row.branch_id)) continue;
      // Key security gate: never decrypt a record on a branch that has not been granted read access.
      if (!isBranchAllowed(row.branch_id)) continue;

      const text = safeDecryptText(this, scopeId, row.id, row.text_cipher);
      if (text === null) continue;
      const cov = queryCoverage(text, query);
      if (!passesLexicalFloor(uniqueTermCount, cand.matched, cov, text, queryIdentifiers)) continue;
      const acc = accentExactRatio(text, query);
      let score = cand.bm25 * (0.55 + 0.45 * cov);
      if (accentedTerms > 0) {
        score += acc.ratio > 0 ? 0.16 * acc.ratio : -0.04;
        if (acc.mismatchRatio > 0) score -= 0.18 * acc.mismatchRatio;
      }
      score = round(Math.max(0.000001, score));

      scored.push({
        recordId: row.id,
        branchId: row.branch_id,
        text,
        score,
        createdAt: row.created_at,
      });
    }

    scored.sort((a, b) => b.score - a.score
      || b.createdAt - a.createdAt
      || (a.recordId < b.recordId ? -1 : 1));

    return { items: scored.slice(0, lim) };
  },

  /** Unified recall across all three knowledge islands, packing a safe XML context within the maxChars budget. */
  warmIslandStats(scopeId) {
    this.syncIslandIndex(scopeId);
    for (const kind of ['fact', 'lesson', 'vault']) {
      getCachedIslandStats(this, scopeId, kind);
    }
  },

  recallIslands(args = {}) {
    const {
      scopeId,
      principalId,
      query,
      deviceLocal = false,
      limits = { facts: 5, lessons: 4, vault: 5 },
      maxChars = 3500,
      branchIds,
      branchFilter,
    } = args;
    this.acl(principalId, scopeId, 'r');
    validateQuery(query);
    const now = toMs(args.now) ?? this.now();

    const limFacts = limits?.facts === 0 ? 0 : clampLimit(limits?.facts, 5);
    const limLessons = limits?.lessons === 0 ? 0 : clampLimit(limits?.lessons, 4);
    const limVault = limits?.vault === 0 ? 0 : clampLimit(limits?.vault, 5);

    const verifiedFacts = limFacts > 0
      ? this.searchVerifiedFacts({ scopeId, principalId, query, now, limit: limFacts }).items
      : [];
    const activeLessons = limLessons > 0
      ? this.searchActiveLessons({ scopeId, principalId, query, deviceLocal, limit: limLessons }).items
      : [];
    const vaultMatches = limVault > 0
      ? this.searchAuthorizedVault({ scopeId, principalId, query, branchIds, branchFilter, limit: limVault }).items
      : [];

    const budget = Math.max(0, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 3500);
    const formatted = formatUnifiedContextBlocks({
      verifiedFacts,
      activeLessons,
      vaultMatches,
      maxChars: budget,
    });

    return {
      verifiedFacts,
      activeLessons,
      vaultMatches,
      contextBlock: formatted.text,
      stats: {
        factsFound: verifiedFacts.length,
        lessonsFound: activeLessons.length,
        vaultFound: vaultMatches.length,
        includedFacts: formatted.includedFacts,
        includedLessons: formatted.includedLessons,
        includedVault: formatted.includedVault,
        chars: formatted.text.length,
        maxChars: budget,
        truncated: formatted.truncated,
      },
    };
  },
};
