// API serving DeepSea Studio: reads sources with wikilinks/backlinks, interactive graph and a Vietnamese-language timeline.
// Every read path checks ACL(principalId, scopeId, 'r'), hides revoked records and remote private channels; never exposes vectors.
import { plainError } from '../errors.js';
import { extractEntities, fold } from '../text.js';
import { ymd } from '../time_window.js';
import { checkId, clampLimit, toMs } from '../util.js';
import { decodeCursor, encodeCursor } from '../cursor.js';

const WIKILINK_RE = /\[\[([^\[\]\n]{1,160})\]\]/g;

export function extractWikilinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(WIKILINK_RE)) {
    const raw = m[1].trim();
    if (!raw) continue;
    const [targetPart, labelPart] = raw.split('|');
    const target = targetPart.trim();
    const label = (labelPart ?? targetPart).trim();
    if (!target || seen.has(target.toLowerCase())) continue;
    seen.add(target.toLowerCase());
    out.push({ target, label });
  }
  return out;
}

export const studioMethods = {
  /**
   * Reads the full decrypted text of 1 source (not revoked) with its [[wikilink]] list and backlinks within the same scope.
   */
  getSource({ scopeId, sourceId, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(sourceId, 'sourceId');
    const src = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL').get(scopeId, sourceId);
    if (!src) throw plainError('NOT_FOUND', 'source not found', { sourceId });
    if (src.channel_type === 'private' && !deviceLocal) {
      throw plainError('NOT_FOUND', 'source not found', { sourceId });
    }
    const recs = this.db.prepare(`SELECT id, channel_type, event_date, text_cipher FROM memory_records
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL AND superseded_at IS NULL ORDER BY id`).all(scopeId, sourceId, src.revision);
    if (recs.some((r) => r.channel_type === 'private') && !deviceLocal) {
      throw plainError('NOT_FOUND', 'source not found', { sourceId });
    }
    const chunks = this.db.prepare(`SELECT id, text_cipher FROM source_chunks
      WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L2' ORDER BY ordinal`).all(scopeId, sourceId, src.revision);
    const text = chunks.length
      ? chunks.map((c) => this.dec(scopeId, c.id, c.text_cipher)).join('\n\n')
      : recs.map((r) => this.dec(scopeId, r.id, r.text_cipher)).join('\n\n');
    const meta = src.meta_cipher ? JSON.parse(this.dec(scopeId, src.id, src.meta_cipher)) : null;
    const wikilinks = extractWikilinks(text);

    // Compute backlinks within the same scope (limited to the 120 most recent sources to keep latency low)
    const targetNeedle = fold(sourceId);
    const titleNeedle = meta?.title ? fold(String(meta.title)) : null;
    const peers = this.db.prepare(`SELECT source_id, revision FROM sources
      WHERE scope_id = ? AND source_id != ? AND retracted_at IS NULL${deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')"} ORDER BY updated_at DESC LIMIT 120`).all(scopeId, sourceId);
    const backlinks = [];
    for (const peer of peers) {
      const pRecs = this.db.prepare(`SELECT id, channel_type, text_cipher FROM memory_records
        WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL AND superseded_at IS NULL LIMIT 8`).all(scopeId, peer.source_id, peer.revision);
      if (pRecs.some((r) => r.channel_type === 'private') && !deviceLocal) continue;
      const body = pRecs.map((r) => this.dec(scopeId, r.id, r.text_cipher)).join(' ');
      const links = extractWikilinks(body);
      if (links.some((l) => fold(l.target) === targetNeedle || (titleNeedle && fold(l.target) === titleNeedle))) {
        backlinks.push({ sourceId: peer.source_id, revision: peer.revision });
      }
    }

    const eventDate = recs.find((r) => r.event_date)?.event_date ?? src.created_at;
    return {
      sourceId: src.source_id,
      revision: src.revision,
      kind: src.kind,
      trustLevel: src.trust_level,
      meta,
      text,
      eventDate: eventDate ? ymd(eventDate, this.tzHours) : null,
      createdAt: src.created_at,
      updatedAt: src.updated_at,
      wikilinks,
      backlinks,
    };
  },

  /**
   * Interactive graph of the scope: Sources ↔ Entities ↔ Facts ↔ Lessons ↔ Vault branches.
   * Strictly filtered by the scope ACL, drops retracted / remote private data; never exposes vectors.
   */
  studioGraph({ scopeId, principalId, limit = 80, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    const maxNodes = Math.min(200, Math.max(10, Number(limit) || 80));
    const nodes = new Map();
    const edges = [];
    const edgeSet = new Set();

    const addNode = (id, data) => {
      if (nodes.has(id) || nodes.size >= maxNodes) return nodes.has(id);
      nodes.set(id, { id, ...data });
      return true;
    };
    const addEdge = (from, to, kind) => {
      if (from === to || !nodes.has(from) || !nodes.has(to)) return;
      const key = `${from}->${to}:${kind}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      edges.push({ from, to, kind });
    };

    // 1. Sources (active, not revoked, hides remote private channels)
    const sources = this.db.prepare(`SELECT id, source_id, kind, revision, trust_level, meta_cipher, updated_at
      FROM sources WHERE scope_id = ? AND retracted_at IS NULL${deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')"} ORDER BY updated_at DESC LIMIT ?`).all(scopeId, Math.floor(maxNodes * 0.4));
    const sourceBodies = new Map();
    const sourceByFold = new Map();

    for (const s of sources) {
      const recs = this.db.prepare(`SELECT id, channel_type, text_cipher FROM memory_records
        WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL AND superseded_at IS NULL LIMIT 6`).all(scopeId, s.source_id, s.revision);
      if (recs.some((r) => r.channel_type === 'private') && !deviceLocal) continue;
      const body = recs.map((r) => this.dec(scopeId, r.id, r.text_cipher)).join(' ');
      const meta = s.meta_cipher ? JSON.parse(this.dec(scopeId, s.id, s.meta_cipher)) : null;
      const nid = `source:${s.source_id}`;
      const label = meta?.title ? String(meta.title).slice(0, 48) : s.source_id;
      addNode(nid, { kind: 'source', label, sourceId: s.source_id, revision: s.revision, trust: s.trust_level });
      sourceBodies.set(nid, body);
      sourceByFold.set(fold(s.source_id), nid);
      if (meta?.title) sourceByFold.set(fold(String(meta.title)), nid);
    }

    // 2. Vault nodes (per branch ACL)
    const vNodes = this.db.prepare('SELECT branch_id, parent_id, label FROM vault_nodes WHERE scope_id = ? ORDER BY branch_id LIMIT 40').all(scopeId);
    const parentIds = new Set(vNodes.map((n) => n.parent_id).filter(Boolean));
    for (const vn of vNodes) {
      const mode = this.branchMode(principalId, scopeId, vn.branch_id);
      if (!mode) continue;
      addNode(`vault:${vn.branch_id}`, { kind: 'vault', label: vn.label, branchId: vn.branch_id, isLeaf: !parentIds.has(vn.branch_id), mode });
    }
    for (const vn of vNodes) {
      if (vn.parent_id) addEdge(`vault:${vn.parent_id}`, `vault:${vn.branch_id}`, 'hierarchy');
    }

    // 3. Facts (active + disputed)
    const facts = this.db.prepare(`SELECT * FROM facts WHERE scope_id = ? AND retracted_at IS NULL AND status IN ('active','disputed') ORDER BY updated_at DESC LIMIT 30`).all(scopeId);
    for (const f of facts) {
      const payload = JSON.parse(this.dec(scopeId, f.id, f.payload_cipher));
      const subject = String(payload.subject || '');
      const predicate = String(payload.predicate || '');
      const value = String(payload.value || '');
      const fid = `fact:${f.id}`;
      addNode(fid, { kind: 'fact', label: `${subject}: ${predicate}`.slice(0, 52), status: f.status, value: value.slice(0, 120), trust: f.authority_rank });
      if (payload.sourceId && nodes.has(`source:${payload.sourceId}`)) addEdge(fid, `source:${payload.sourceId}`, 'derived_from');
      if (subject) {
        const entId = `entity:${fold(subject).slice(0, 40)}`;
        if (addNode(entId, { kind: 'entity', label: subject.slice(0, 40) })) addEdge(entId, fid, 'has_fact');
      }
    }

    // 4. Lessons (only lessons with a live source, not tied to private sources when read remotely)
    const lessonPrivGuard = deviceLocal ? '' : `
        AND NOT EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je_priv
          CROSS JOIN sources s_priv ON s_priv.scope_id = l.scope_id AND s_priv.source_id = je_priv.value
          WHERE s_priv.channel_type = 'private'
        )`;
    const lessons = this.db.prepare(`SELECT l.id, l.branch, l.source_ids, l.text_cipher FROM deepsea_lessons l
      WHERE l.scope_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je
          CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
        )${lessonPrivGuard}
      ORDER BY l.created_at DESC LIMIT 24`).all(scopeId);
    for (const l of lessons) {
      const txt = this.dec(scopeId, l.id, l.text_cipher);
      const lid = `lesson:${l.id}`;
      addNode(lid, { kind: 'lesson', label: txt.slice(0, 48), branch: l.branch });
      const sids = JSON.parse(l.source_ids || '[]');
      for (const sid of sids) {
        if (nodes.has(`source:${sid}`)) addEdge(lid, `source:${sid}`, 'learned_from');
      }
    }

    // 5. Wikilinks + Entities from the sources
    for (const [nid, body] of sourceBodies) {
      for (const link of extractWikilinks(body)) {
        const targetFold = fold(link.target);
        if (sourceByFold.has(targetFold)) {
          addEdge(nid, sourceByFold.get(targetFold), 'wikilink');
        } else if (nodes.has(`vault:${link.target}`)) {
          addEdge(nid, `vault:${link.target}`, 'wikilink');
        }
      }
      for (const ent of extractEntities(body).slice(0, 4)) {
        const entId = `entity:${ent.slice(0, 40)}`;
        if (addNode(entId, { kind: 'entity', label: ent })) addEdge(nid, entId, 'mentions');
      }
    }

    return {
      scopeId,
      nodes: [...nodes.values()],
      edges,
      counts: {
        total: nodes.size,
        edges: edges.length,
      },
    };
  },

  /**
   * Timeline for Studio with Vietnamese time-expression windows (or the whole range).
   */
  studioTimeline({ scopeId, principalId, window, limit = 50, cursor, now: nowArg, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    const maxItems = clampLimit(limit, 50);
    const now = toMs(nowArg) ?? this.now();
    const win = window && String(window).trim() && String(window).trim() !== 'all'
      ? this.resolveWindow(window, '', now)
      : null;
    const params = [scopeId];
    const conds = ['scope_id = ?', 'retracted_at IS NULL', 'superseded_at IS NULL'];
    if (!deviceLocal) conds.push("(channel_type IS NULL OR channel_type != 'private')");
    if (win) {
      conds.push('event_date >= ?', 'event_date < ?');
      params.push(win.start, win.end);
    }
    const cursorKind = win ? 'timeline:win' : 'timeline:all';
    if (cursor) {
      const c = decodeCursor(this.indexSecret, cursor, cursorKind, scopeId);
      const sortExpr = win ? 'event_date' : 'COALESCE(event_date, created_at)';
      conds.push(`(${sortExpr} < ? OR (${sortExpr} = ? AND id < ?))`);
      params.push(Number(c.sortValue), Number(c.sortValue), c.tieId);
    }
    const orderExpr = win ? 'event_date DESC, id DESC' : 'COALESCE(event_date, created_at) DESC, id DESC';
    const rows = this.db.prepare(`SELECT id, source_id, revision, trust_level, channel_type, event_date, created_at, text_cipher
      FROM memory_records WHERE ${conds.join(' AND ')} ORDER BY ${orderExpr} LIMIT ?`).all(...params, maxItems + 1);

    const hasMore = rows.length > maxItems;
    const pageRows = hasMore ? rows.slice(0, maxItems) : rows;
    const items = pageRows.map((r) => ({
      recordId: r.id,
      sourceId: r.source_id,
      revision: r.revision,
      trust: r.trust_level,
      eventDate: r.event_date ? ymd(r.event_date, this.tzHours) : ymd(r.created_at, this.tzHours),
      text: this.dec(scopeId, r.id, r.text_cipher),
    }));
    const lastRow = pageRows[pageRows.length - 1];
    const lastSort = lastRow ? (win ? lastRow.event_date : (lastRow.event_date ?? lastRow.created_at)) : null;
    const nextCursor = hasMore && lastRow ? encodeCursor(this.indexSecret, cursorKind, scopeId, lastSort, lastRow.id) : null;
    return {
      scopeId,
      window: win ? { start: ymd(win.start, this.tzHours), end: ymd(win.end - 1, this.tzHours), matched: win.matched } : null,
      items,
      nextCursor,
      hasMore,
    };
  },
};
