// Passive chat groups: buffers at most 20 turns, background distillation, never replies.
// public: digest contains no identities · paid: aliases, scope only · private: never leaves the device.
import { assertNoSensitive, inspect } from '../purity_gate.js';
import { invalid, plainError } from '../errors.js';
import { randomId } from '../crypto.js';
import { fold } from '../text.js';
import { checkId, clampLimit } from '../util.js';

export const CHANNEL_TYPES = Object.freeze(['public', 'paid', 'private']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Strips identities from text: full names, name parts (≥ 2 chars) and @mentions. */
export function scrubIdentities(text, names) {
  let out = String(text).replace(/@[\p{L}\p{N}_.]+/gu, 'a member');
  const parts = new Set();
  for (const n of names) {
    if (!n) continue;
    parts.add(n.trim());
    for (const p of n.trim().split(/\s+/)) if (p.length >= 2) parts.add(p);
  }
  for (const p of [...parts].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`, 'giu'), 'a member');
  }
  return out.replace(/(?:a member\s*){2,}/g, 'a member ');
}

export const groupMethods = {
  group(scopeId, groupId) {
    const g = this.db.prepare('SELECT * FROM groups WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId);
    if (!g) throw plainError('NOT_FOUND', 'group not found', { groupId });
    return { ...g, aliasMap: g.alias_cipher ? JSON.parse(this.dec(scopeId, g.id, g.alias_cipher)) : {} };
  },

  upsertGroup({ scopeId, groupId, channelType, aliasMap, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(groupId, 'groupId');
    if (!CHANNEL_TYPES.includes(channelType)) throw invalid('channelType must be public | paid | private');
    if (aliasMap !== undefined && (typeof aliasMap !== 'object' || Array.isArray(aliasMap) || aliasMap === null)) throw invalid('aliasMap must be an object');
    if (aliasMap) assertNoSensitive(aliasMap, 'aliasMap');
    const t = this.now();
    const existing = this.db.prepare('SELECT id FROM groups WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId);
    const id = existing?.id || randomId('grp');
    const alias = aliasMap ? this.enc(scopeId, id, JSON.stringify(aliasMap)) : null;
    if (existing) {
      this.db.prepare('UPDATE groups SET channel_type = ?, alias_cipher = COALESCE(?, alias_cipher), updated_at = ? WHERE id = ?').run(channelType, alias, t, id);
    } else {
      this.db.prepare('INSERT INTO groups (id, scope_id, group_id, channel_type, alias_cipher, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, scopeId, groupId, channelType, alias, t, t);
    }
    this.audit(scopeId, principalId, 'group.upsert', groupId, { channelType });
    return { groupId, channelType };
  },

  /** Buffers messages. Messages blocked by the purity gate are dropped, not stored. No reply field. */
  bufferGroupMessages({ scopeId, groupId, messages, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(groupId, 'groupId');
    this.group(scopeId, groupId);
    if (!Array.isArray(messages) || !messages.length) throw invalid('messages must be a non-empty array');
    if (messages.length > 200) throw invalid('at most 200 messages per call');
    const cap = this.cfg.groupCap;
    let accepted = 0;
    let rejected = 0;
    const out = this.tx(() => {
      const t = this.now();
      let seq = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM group_buffers WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId).s;
      const last = this.db.prepare('SELECT COALESCE(MAX(cursor), 0) AS c FROM group_digests WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId).c;
      seq = Math.max(seq, last);
      for (const m of messages) {
        const text = typeof m === 'string' ? m : m?.text;
        const author = typeof m === 'object' && m ? String(m.author ?? '') : '';
        if (typeof text !== 'string' || !text.trim() || text.length > 8000) { rejected += 1; continue; }
        const verdict = inspect(text);
        const authorOk = !author || inspect(`${author} wrote`).ok;
        if (!verdict.ok || !authorOk) { rejected += 1; continue; }
        const hash = this.hash(fold(text).trim());
        if (this.db.prepare('SELECT 1 FROM group_buffers WHERE scope_id = ? AND group_id = ? AND text_hash = ?').get(scopeId, groupId, hash)) { rejected += 1; continue; }
        seq += 1;
        const id = randomId('gbf');
        this.db.prepare('INSERT INTO group_buffers (id, scope_id, group_id, seq, text_cipher, text_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, scopeId, groupId, seq, this.enc(scopeId, id, JSON.stringify({ author, text })), hash, t, t);
        accepted += 1;
      }
      // keep only the 20 most recent turns.
      this.db.prepare(`DELETE FROM group_buffers WHERE scope_id = ? AND group_id = ? AND seq <= COALESCE(
        (SELECT seq FROM group_buffers WHERE scope_id = ? AND group_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?), -1)`)
        .run(scopeId, groupId, scopeId, groupId, cap);
      const buffered = this.db.prepare('SELECT COUNT(*) AS n FROM group_buffers WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId).n;
      let scheduled = false;
      if (this.autoDistill && buffered >= cap) {
        const pending = this.db.prepare(`SELECT 1 FROM memory_queue WHERE scope_id = ? AND kind = 'distill' AND status IN ('pending','leased')`).get(scopeId);
        if (!pending) {
          this.enqueue('memory_queue', scopeId, 'distill', { groupId });
          scheduled = true;
        }
      }
      return { buffered, scheduled };
    });
    return { buffered: out.buffered, cap, accepted, rejected, distillScheduled: out.scheduled };
  },

  flushGroup({ scopeId, groupId, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(groupId, 'groupId');
    return this.distillGroup(scopeId, groupId, principalId);
  },

  /** Distills the buffer into a memory record. Can run in a background worker. */
  distillGroup(scopeId, groupId, principalId) {
    const g = this.group(scopeId, groupId);
    return this.tx(() => {
      const rows = this.db.prepare('SELECT * FROM group_buffers WHERE scope_id = ? AND group_id = ? ORDER BY seq').all(scopeId, groupId);
      if (!rows.length) return { digestId: null, records: 0 };
      const msgs = rows.map((r) => ({ seq: r.seq, ...JSON.parse(this.dec(scopeId, r.id, r.text_cipher)) }));
      const names = new Set();
      for (const m of msgs) if (m.author) names.add(m.author);
      for (const [real, alias] of Object.entries(g.aliasMap)) { names.add(real); names.add(alias); }
      const seen = new Set();
      const lines = [];
      for (const m of msgs) {
        const key = fold(m.text).replace(/\s+/g, ' ').trim();
        if (seen.has(key)) continue;
        seen.add(key);
        if (g.channel_type === 'public') lines.push(`- ${scrubIdentities(m.text, names)}`);
        else if (g.channel_type === 'paid') {
          const alias = g.aliasMap[m.author] || (m.author ? `member ${this.hash(`${scopeId}|${m.author}`).slice(0, 6)}` : 'member');
          const realNames = [...Object.keys(g.aliasMap), ...msgs.map((x) => x.author)].filter((n) => n && !Object.values(g.aliasMap).includes(n));
          lines.push(`- ${alias}: ${scrubIdentities(m.text, realNames).replace(/a member/g, 'another member')}`);
        } else lines.push(`- ${m.author ? `${m.author}: ` : ''}${m.text}`);
      }
      const digestText = lines.join('\n');
      const cursor = msgs[msgs.length - 1].seq;
      const digestId = randomId('dig');
      const t = this.now();
      this.db.prepare('INSERT INTO group_digests (id, scope_id, group_id, cursor, text_cipher, record_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(digestId, scopeId, groupId, cursor, this.enc(scopeId, digestId, digestText), lines.length, t, t);
      const sourceId = `group:${groupId}:${digestId}`;
      const srcRowId = randomId('src');
      const hash = this.hash(digestText);
      this.db.prepare(`INSERT INTO sources (id, scope_id, source_id, kind, revision, content_hash, trust_level, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 'group-digest', 1, ?, 1, ?, ?, ?)`).run(srcRowId, scopeId, sourceId, hash, principalId, t, t);
      const res = this.writeRevision({ scopeId, sourceId, revision: 1, content: lines.join('\n\n'), hash, trust: 1, principalId, kind: 'group-digest',
        eventDate: undefined, channelType: g.channel_type, action: 'distill', extractLessons: false });
      this.db.prepare('INSERT INTO digest_sources (id, scope_id, digest_id, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomId('dsr'), scopeId, digestId, sourceId, t, t);
      this.db.prepare('DELETE FROM group_buffers WHERE scope_id = ? AND group_id = ? AND seq <= ?').run(scopeId, groupId, cursor);
      return { digestId, records: res.records, sourceId, cursor };
    });
  },

  readGroupDigest({ scopeId, groupId, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(groupId, 'groupId');
    const g = this.group(scopeId, groupId);
    if (g.channel_type === 'private' && !deviceLocal) return { digest: null, cursor: null, channelType: 'private', local: true };
    const d = this.db.prepare('SELECT * FROM group_digests WHERE scope_id = ? AND group_id = ? ORDER BY cursor DESC LIMIT 1').get(scopeId, groupId);
    const buffered = this.db.prepare('SELECT COUNT(*) AS n FROM group_buffers WHERE scope_id = ? AND group_id = ?').get(scopeId, groupId).n;
    if (!d) return { digest: null, cursor: 0, channelType: g.channel_type, buffered };
    return { digestId: d.id, digest: this.dec(scopeId, d.id, d.text_cipher), cursor: d.cursor, channelType: g.channel_type, buffered };
  },

  listGroups({ scopeId, principalId, limit } = {}) {
    this.acl(principalId, scopeId, 'r');
    const pageLimit = clampLimit(limit);
    const rows = this.db.prepare('SELECT group_id, channel_type, created_at, updated_at FROM groups WHERE scope_id = ? ORDER BY updated_at DESC, group_id ASC LIMIT ?')
      .all(scopeId, pageLimit);
    return { items: rows.map((r) => ({ groupId: r.group_id, channelType: r.channel_type, createdAt: r.created_at, updatedAt: r.updated_at })) };
  },
};
