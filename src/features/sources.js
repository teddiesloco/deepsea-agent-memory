// Versioned source ingestion, duplicate prevention, CAS revision, revoke and purge.
import { assertNoSensitive, assertPure } from '../purity_gate.js';
import { codeOf, invalid, memoryError, plainError } from '../errors.js';
import { randomId } from '../crypto.js';
import { enStem, extractEntities, layerChunks, tokenize } from '../text.js';
import { resolveEventDate } from '../ports/fact_anchor_resolver.js';
import { dayStart } from '../time_window.js';
import { checkId, checkText, clampLimit, toMs } from '../util.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { CHANNEL_TYPES } from './groups.js';

const TRUST = Object.freeze({ owner_explicit: 4, member_confirmed: 3, agent_derived: 2, passive_extracted: 1, caller_claimed: 1 });
const SOURCE_STMTS = new WeakMap();

function getSourceStmts(db) {
  let s = SOURCE_STMTS.get(db);
  if (s) return s;
  const makeTsBatch = (n) => db.prepare(
    `INSERT INTO ts_keys (id, scope_id, record_id, key, exact, tf, dl, created_at, updated_at) VALUES ${Array(n).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
  );
  s = {
    insTsKey: makeTsBatch(1),
    insTsKey4: makeTsBatch(4),
    insTsKey8: makeTsBatch(8),
    insEntFact: db.prepare('INSERT INTO entity_facts (id, scope_id, record_id, entity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    insChunk: db.prepare(`INSERT INTO source_chunks (id, scope_id, source_id, revision, layer, ordinal, start_offset, end_offset, text_cipher, record_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insRecord: db.prepare(`INSERT INTO memory_records (id, scope_id, source_id, revision, ordinal, text_cipher, text_hash, token_count, event_date, trust_level, channel_type, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    loadBySize: new Map(),
  };
  SOURCE_STMTS.set(db, s);
  return s;
}

function inferFallbackEventDateMs(text, tzHours) {
  const s = String(text ?? '');
  const ymdSlash = s.match(/(?:^|\[|\s)(\d{4})\/(\d{1,2})\/(\d{1,2})(?=\b|\s|\])/);
  if (ymdSlash) {
    const y = Number(ymdSlash[1]);
    const m = Number(ymdSlash[2]);
    const d = Number(ymdSlash[3]);
    if (y >= 1970 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const ms = dayStart(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, tzHours);
      if (ms !== null) return ms;
    }
  }
  const my = s.match(/\bth[aá]ng\s+(\d{1,2})\s*(?:\/|-|n[aă]m\s*)\s*(\d{4})\b/iu);
  if (my) {
    const m = Number(my[1]);
    const y = Number(my[2]);
    if (m >= 1 && m <= 12 && y >= 1970 && y <= 2100) {
      return dayStart(`${y}-${String(m).padStart(2, '0')}-01`, tzHours);
    }
  }
  const yr = s.match(/\bn[aă]m\s+(\d{4})\b/iu);
  if (yr) {
    const y = Number(yr[1]);
    if (y >= 1970 && y <= 2100) return dayStart(`${y}-01-01`, tzHours);
  }
  return null;
}

export function trustOf(v, fallback = 2) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string' && TRUST[v]) return TRUST[v];
  const n = Number(v);
  if (Number.isInteger(n) && n >= 1 && n <= 4) return n;
  throw invalid('trustLevel must be 1..4 or an authority name');
}

export const sourceMethods = {
  /**
   * Ingests a source. Mandatory order: ACL → purity gate → hash → dedupe → CAS → write.
   * Returns {sourceId, revision, chunks, records, status} or status 'duplicate' (code 003).
   */
  ingestSource(args = {}) {
    const { scopeId, kind = 'note', content, meta, principalId, session, onDuplicate } = args;
    const mode = this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkText(content, 'content');
    assertPure(content);
    if (meta !== undefined) assertNoSensitive(meta);
    checkId(kind, 'kind');
    if (args.channelType !== undefined && args.channelType !== null && !CHANNEL_TYPES.includes(args.channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }
    const channelType = args.channelType ?? null;
    const sourceId = args.sourceId === undefined ? `src_${this.hash(content).slice(0, 16)}` : checkId(args.sourceId, 'sourceId');
    const personKeys = this.checkPersonKeys(args.personKeys);
    if (personKeys.length) this.ensurePersonSchema();
    const withPersons = (result) => {
      if (personKeys.length) this.linkPersonEvidence(scopeId, personKeys, 'source', sourceId);
      return result;
    };
    if (args.append === true) {
      const existingCheck = this.db.prepare('SELECT retracted_at FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
      if (existingCheck && !existingCheck.retracted_at) {
        return this.appendSource({ ...args, sourceId });
      }
    }
    const hash = this.hash(content);
    const trust = trustOf(args.trustLevel, this.isOwner(principalId) ? 4 : 2);
    if (trust === 4 && !this.isOwner(principalId) && mode !== 'admin') {
      throw memoryError(9, 'owner_explicit trust requires the owner', { requested: trust });
    }
    this.assertBackpressure(scopeId);

    const out = this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
      if (existing && existing.trust_level >= 4 && !this.isOwner(principalId)) {
        throw memoryError(9, 'only owners can update owner-trust sources', { sourceId, trustLevel: existing.trust_level });
      }
      let revision = args.revision === undefined ? null : Number(args.revision);
      if (revision !== null && (!Number.isInteger(revision) || revision < 1)) throw invalid('revision must be a positive integer');
      if (revision === null) {
        if (existing && !existing.retracted_at && existing.content_hash === hash) revision = existing.revision;
        else revision = existing ? existing.revision + 1 : 1;
      }
      const dup = this.db.prepare(`SELECT 1 FROM source_hashes WHERE scope_id = ? AND source_id = ? AND revision = ? AND content_hash = ?`)
        .get(scopeId, sourceId, revision, hash);
      if (dup && existing && !existing.retracted_at) return withPersons({ duplicate: true, sourceId, revision });
      const prevChan = existing
        ? (existing.channel_type ?? this.db.prepare('SELECT channel_type FROM memory_records WHERE scope_id = ? AND source_id = ? AND channel_type IS NOT NULL ORDER BY revision DESC LIMIT 1').get(scopeId, sourceId)?.channel_type ?? null)
        : null;
      const effectiveChannel = prevChan === 'private' ? 'private' : (channelType ?? prevChan ?? null);
      if (existing) {
        if (existing.retracted_at) {
          if (revision <= existing.revision) {
            throw memoryError(7, 'source is retracted; re-ingest with a newer revision', { sourceId, current: existing.revision }, 'SOURCE_INACTIVE');
          }
        } else if (revision !== existing.revision + 1) {
          throw memoryError(7, 'revision does not follow the current revision', { sourceId, current: existing.revision, got: revision });
        }
        const changed = this.db.prepare(`UPDATE sources SET revision = ?, content_hash = ?, kind = ?, trust_level = ?, channel_type = ?, meta_cipher = ?,
          updated_at = ?, retracted_at = NULL WHERE scope_id = ? AND source_id = ? AND revision = ?`)
          .run(revision, hash, kind, trust, effectiveChannel, meta === undefined ? existing.meta_cipher : this.enc(scopeId, existing.id, JSON.stringify(meta)),
            this.now(), scopeId, sourceId, existing.revision).changes;
        if (changed !== 1) throw memoryError(7, 'concurrent revision change', { sourceId });
      } else {
        const id = randomId('src');
        const t = this.now();
        this.db.prepare(`INSERT INTO sources (id, scope_id, source_id, kind, revision, content_hash, trust_level, channel_type, meta_cipher, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, scopeId, sourceId, kind, revision, hash, trust, effectiveChannel,
          meta === undefined ? null : this.enc(scopeId, id, JSON.stringify(meta)), principalId, t, t);
      }
      return withPersons(this.writeRevision({ scopeId, sourceId, revision, content, hash, trust, principalId, kind,
        eventDate: args.eventDate, channelType: effectiveChannel, action: existing?.retracted_at ? 'restore' : 'ingest',
        extractLessons: args.extractLessons !== false }));
    });
    if (out.duplicate) {
      if (onDuplicate === 'throw') throw memoryError(3, 'duplicate source skipped', { sourceId, revision: out.revision });
      return { sourceId, revision: out.revision, chunks: 0, records: 0, status: 'duplicate', code: codeOf(3) };
    }
    return out;
  },

  /** Edits a source with CAS: `revision` is the version the client holds; mismatch → 409 and nothing is written. */
  reviseSource(args = {}) {
    const { scopeId, content, principalId, session } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    const sourceId = checkId(args.sourceId, 'sourceId');
    checkText(content, 'content');
    assertPure(content);
    const base = Number(args.revision);
    if (!Number.isInteger(base) || base < 1) throw invalid('revision (the revision being revised) is required');
    const hash = this.hash(content);
    this.assertBackpressure(scopeId);
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
      if (!existing) throw plainError('NOT_FOUND', 'source not found', { sourceId });
      if (existing.retracted_at) throw memoryError(7, 'source is retracted', { sourceId }, 'SOURCE_INACTIVE');
      if (existing.trust_level >= 4 && !this.isOwner(principalId)) {
        throw memoryError(9, 'only owners can revise owner-trust sources', { sourceId, trustLevel: existing.trust_level });
      }
      if (existing.content_hash === hash && existing.revision === base) {
        return { sourceId, revision: base, chunks: 0, records: 0, status: 'duplicate', code: codeOf(3) };
      }
      const preservedChannel = existing.channel_type
        ?? this.db.prepare('SELECT channel_type FROM memory_records WHERE scope_id = ? AND source_id = ? AND channel_type IS NOT NULL ORDER BY revision DESC LIMIT 1').get(scopeId, sourceId)?.channel_type
        ?? null;
      const changed = this.db.prepare(`UPDATE sources SET revision = revision + 1, content_hash = ?, updated_at = ?
        WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL`).run(hash, this.now(), scopeId, sourceId, base).changes;
      if (changed === 0) throw memoryError(7, 'revision conflict', { sourceId, current: existing.revision, expected: base });
      const out = this.writeRevision({ scopeId, sourceId, revision: base + 1, content, hash, trust: existing.trust_level, principalId,
        kind: existing.kind, eventDate: args.eventDate, channelType: preservedChannel, action: 'revise', extractLessons: args.extractLessons !== false });
      if (typeof this.cascadeInvalidateMentalModels === 'function') {
        this.cascadeInvalidateMentalModels(scopeId, { sourceIds: [sourceId], action: 'revise', principalId });
      }
      return out;
    });
  },

  /** Writes L0/L1/L2 chunks, encrypted memory records, keyed-hash index, vector embedding jobs (phase two). Runs inside a tx. */
  writeRevision({ scopeId, sourceId, revision, content, hash, trust, principalId, kind, eventDate, channelType, action, extractLessons }) {
    const t = this.now();
    this.db.prepare(`INSERT INTO source_hashes (id, scope_id, source_id, revision, content_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(randomId('sh'), scopeId, sourceId, revision, hash, t, t);
    this.db.prepare(`INSERT INTO source_history (id, scope_id, source_id, revision, action, content_hash, principal_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomId('sht'), scopeId, sourceId, revision, action, hash, principalId, t, t);
    this.db.prepare(`INSERT INTO source_trust (id, scope_id, source_id, trust_level, set_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, source_id) DO UPDATE SET trust_level = excluded.trust_level, updated_at = excluded.updated_at`)
      .run(randomId('stl'), scopeId, sourceId, trust, principalId, t, t);

    // Records of the old revision: no longer valid, removed from the index.
    const old = this.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ? AND superseded_at IS NULL AND retracted_at IS NULL')
      .all(scopeId, sourceId).map((r) => r.id);
    if (old.length) this.unindexRecords(scopeId, old, 'superseded_at');

    const layers = layerChunks(content);
    const explicitDate = toMs(eventDate);
    const recent = new Set(this.db.prepare(`SELECT text_hash FROM memory_records WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL AND superseded_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, sourceId, this.cfg.dedupWindow).map((r) => r.text_hash));
    const stmts = getSourceStmts(this.db);
    const insertChunk = stmts.insChunk;
    const insertRecord = stmts.insRecord;
    const nowDate = new Date(t);
    let records = 0;
    let deduped = 0;
    let chunks = 0;
    layers.L1.forEach((para, ordinal) => {
      const textHash = this.hash(para.text);
      let recordId = null;
      if (recent.has(textHash)) deduped += 1;
      else {
        recent.add(textHash);
        recordId = randomId('mem');
        const dated = explicitDate
          ?? dayStart(resolveEventDate(para.text, { now: nowDate }).eventDate, this.tzHours)
          ?? inferFallbackEventDateMs(para.text, this.tzHours)
          ?? t;
        const toks = tokenize(para.text);
        const insInfo = insertRecord.run(recordId, scopeId, sourceId, revision, ordinal, this.enc(scopeId, recordId, para.text),
          textHash, Math.max(1, toks.length), dated, trust, channelType, t, t);
        this.indexRecord(scopeId, recordId, para.text, dated, {
          toks,
          isNewRecord: true,
          recMeta: { rid: Number(insInfo.lastInsertRowid), event_date: dated, created_at: t, channel_type: channelType },
        });
        this.enqueue('embedding_retry_queue', scopeId, 'embed', { recordId });
        records += 1;
      }
      const id = randomId('chk');
      insertChunk.run(id, scopeId, sourceId, revision, 'L1', ordinal, para.start, para.end, this.enc(scopeId, id, para.text), recordId, t, t);
      chunks += 1;
    });
    layers.L0.forEach((sentence, ordinal) => {
      const id = randomId('chk');
      insertChunk.run(id, scopeId, sourceId, revision, 'L0', ordinal, sentence.start, sentence.end, this.enc(scopeId, id, sentence.text), null, t, t);
      chunks += 1;
    });
    layers.L2.forEach((doc, ordinal) => {
      const id = randomId('chk');
      insertChunk.run(id, scopeId, sourceId, revision, 'L2', ordinal, doc.start, doc.end, this.enc(scopeId, id, doc.text), null, t, t);
      chunks += 1;
    });

    // actionable instruction → lesson with provenance (supersedes prior revision's stale auto-lessons & dedups).
    const allowExtract = Boolean(extractLessons && kind !== 'group-digest' && channelType !== 'private');
    const lessons = this.syncSourceAutoLessons({ scopeId, sourceId, revision, sentences: layers.L0, allowExtract });
    this.audit(scopeId, principalId, `source.${action}`, sourceId, { revision, chunks, records, deduped });
    this.bumpVersion(scopeId);
    return { sourceId, revision, chunks, records, deduped, lessons, status: action === 'restore' ? 'restored' : 'ingested' };
  },

  indexRecord(scopeId, recordId, text, eventDate = null, opts = null) {
    const t = this.now();
    const counts = new Map();
    const toks = opts?.toks || tokenize(text);
    const dl = Math.max(1, toks.length);
    for (const tok of toks) {
      const f = `f:${tok.folded}`;
      const prevF = counts.get(f);
      if (prevF) prevF.n += 1;
      else counts.set(f, { exact: 0, n: 1 });
      if (tok.exact !== tok.folded) {
        const e = `e:${tok.exact}`;
        const prevE = counts.get(e);
        if (prevE) prevE.n += 1;
        else counts.set(e, { exact: 1, n: 1 });
      } else if (tok.folded.length >= 4) {
        const stem = enStem(tok.folded);
        if (stem && stem !== tok.folded) {
          const sk = `s:${stem}`;
          const prevS = counts.get(sk);
          if (prevS) prevS.n += 1;
          else counts.set(sk, { exact: 0, n: 1 });
        }
      }
    }
    const stmts = getSourceStmts(this.db);
    const entries = [...counts.entries()];
    let i = 0;
    while (i + 8 <= entries.length) {
      const params = [];
      for (let j = 0; j < 8; j += 1) {
        const [k, v] = entries[i + j];
        params.push(randomId('tsk'), scopeId, recordId, this.ik(k), v.exact, v.n, dl, t, t);
      }
      stmts.insTsKey8.run(...params);
      i += 8;
    }
    while (i + 4 <= entries.length) {
      const params = [];
      for (let j = 0; j < 4; j += 1) {
        const [k, v] = entries[i + j];
        params.push(randomId('tsk'), scopeId, recordId, this.ik(k), v.exact, v.n, dl, t, t);
      }
      stmts.insTsKey4.run(...params);
      i += 4;
    }
    while (i < entries.length) {
      const [k, v] = entries[i];
      stmts.insTsKey.run(randomId('tsk'), scopeId, recordId, this.ik(k), v.exact, v.n, dl, t, t);
      i += 1;
    }
    for (const name of extractEntities(text)) stmts.insEntFact.run(randomId('ent'), scopeId, recordId, this.ik(`n:${name}`), t, t);
    if (typeof this.indexRecordGraph === 'function') {
      this.indexRecordGraph(scopeId, recordId, text, eventDate, opts);
    }
  },

  /** Removes records from the lexical/entity index and invalidates vectors. `column` = retracted_at | superseded_at. */
  unindexRecords(scopeId, ids, column) {
    const t = this.now();
    const col = column === 'superseded_at' ? 'superseded_at' : 'retracted_at';
    const useInvEpoch = ids.length > 0 && this.db.dialect !== 'postgres';
    const revStmt = useInvEpoch
      ? this.db.prepare("SELECT rev FROM deepsea_sync_epochs WHERE scope_id = ? AND domain = 'vec_invalidate'")
      : null;
    const revBefore = revStmt ? (revStmt.get(scopeId)?.rev ?? 0) : 0;
    for (const id of ids) {
      this.db.prepare(`UPDATE memory_records SET ${col} = ?, updated_at = ? WHERE id = ? AND scope_id = ?`).run(t, t, id, scopeId);
      this.db.prepare('DELETE FROM ts_keys WHERE record_id = ?').run(id);
      this.db.prepare('DELETE FROM entity_facts WHERE record_id = ?').run(id);
      this.db.prepare('UPDATE vectors SET invalid_at = ?, updated_at = ? WHERE record_id = ? AND invalid_at IS NULL').run(t, t, id);
    }
    const revAfter = revStmt ? (revStmt.get(scopeId)?.rev ?? 0) : 0;
    if (ids.length && typeof this.unindexRecordGraph === 'function') this.unindexRecordGraph(scopeId, ids);
    if (ids.length && this.vectorBackend && typeof this.vectorBackend.invalidate === 'function') {
      const idsCopy = [...ids];
      const runInvalidate = () => {
        try {
          Promise.resolve(this.vectorBackend.invalidate(scopeId, idsCopy)).catch(() => null);
        } catch {
          // best-effort external backend invalidation after SQLite commit
        }
      };
      if (typeof this.afterCommit === 'function') this.afterCommit(runInvalidate);
      else runInvalidate();
    }
    if (ids.length) {
      const idsCopy = [...ids];
      const runCacheUpdate = () => {
        if (useInvEpoch && typeof this.tombstoneVectorCache === 'function') {
          this.tombstoneVectorCache(scopeId, idsCopy, revBefore, revAfter);
        } else if (typeof this.clearVectorCache === 'function') {
          this.clearVectorCache(scopeId);
        }
      };
      if (typeof this.afterCommit === 'function') this.afterCommit(runCacheUpdate);
      else runCacheUpdate();
    }
  },

  /**
   * Incrementally appends content to a live source: keeps L1 chunks [0..N-2] and their embedded vectors intact,
   * only re-cuts and re-embeds the last chunk boundary [N-1] + the newly appended part.
   */
  appendSource(args = {}) {
    const { scopeId, content, principalId, session, separator = '\n\n' } = args;
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    const sourceId = checkId(args.sourceId, 'sourceId');
    checkText(content, 'content');
    assertPure(content);
    const sep = typeof separator === 'string' && separator.length <= 16 ? separator : '\n\n';
    this.assertBackpressure(scopeId);
    if (args.channelType !== undefined && args.channelType !== null && !CHANNEL_TYPES.includes(args.channelType)) {
      throw invalid('invalid channelType', { field: 'channelType' });
    }
    const requestedChannel = args.channelType ?? null;
    const requestedTrust = args.trustLevel !== undefined && args.trustLevel !== null
      ? trustOf(args.trustLevel, this.isOwner(principalId) ? 4 : 2)
      : null;
    if (requestedTrust === 4 && !this.isOwner(principalId)) {
      throw memoryError(9, 'owner_explicit trust requires the owner', { requested: requestedTrust });
    }

    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
      if (!existing) throw plainError('NOT_FOUND', 'source not found', { sourceId });
      if (existing.retracted_at) throw memoryError(7, 'source is retracted', { sourceId }, 'SOURCE_INACTIVE');
      if (existing.trust_level >= 4 && !this.isOwner(principalId)) {
        throw memoryError(9, 'only owners can append to owner-trust sources', { sourceId, trustLevel: existing.trust_level });
      }
      if (args.revision !== undefined && args.revision !== null) {
        const expected = Number(args.revision);
        if (!Number.isInteger(expected) || expected < 1) throw invalid('revision must be a positive integer');
        if (expected !== existing.revision) {
          throw memoryError(7, 'revision conflict', { sourceId, current: existing.revision, expected });
        }
      }

      const prevL1 = this.db.prepare(`SELECT * FROM source_chunks WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L1' AND retracted_at IS NULL ORDER BY ordinal`)
        .all(scopeId, sourceId, existing.revision);
      const prevL2 = this.db.prepare(`SELECT id, start_offset, text_cipher FROM source_chunks WHERE scope_id = ? AND source_id = ? AND revision = ? AND layer = 'L2' AND retracted_at IS NULL ORDER BY ordinal`)
        .all(scopeId, sourceId, existing.revision);
      const prevFullText = prevL2.length
        ? prevL2.map((c) => this.dec(scopeId, c.id, c.text_cipher)).join('\n\n')
        : prevL1.map((c) => this.dec(scopeId, c.id, c.text_cipher)).join('\n\n');
      const l2LeadShift = prevL2.length
        ? prevL2[0].start_offset
        : (prevL1.length ? prevL1[0].start_offset : 0);

      const combinedText = prevFullText ? `${prevFullText}${sep}${content}` : content;
      const nextRevision = existing.revision + 1;
      const newHash = this.hash(combinedText);
      const t = this.now();
      const preservedChannel = existing.channel_type
        ?? this.db.prepare('SELECT channel_type FROM memory_records WHERE scope_id = ? AND source_id = ? AND channel_type IS NOT NULL ORDER BY revision DESC LIMIT 1').get(scopeId, sourceId)?.channel_type
        ?? null;
      const effectiveChannel = preservedChannel === 'private' ? 'private' : (requestedChannel ?? preservedChannel ?? null);
      const callerCap = this.isOwner(principalId) ? (requestedTrust ?? existing.trust_level) : Math.min(2, requestedTrust ?? 2);
      const appendTrust = Math.min(existing.trust_level, callerCap);

      const changed = this.db.prepare(`UPDATE sources SET revision = ?, content_hash = ?, channel_type = ?, updated_at = ?
        WHERE scope_id = ? AND source_id = ? AND revision = ? AND retracted_at IS NULL`)
        .run(nextRevision, newHash, effectiveChannel, t, scopeId, sourceId, existing.revision).changes;
      if (changed !== 1) throw memoryError(7, 'concurrent revision change', { sourceId });
      if (effectiveChannel === 'private' && preservedChannel !== 'private') {
        this.db.prepare(`UPDATE memory_records SET channel_type = 'private', updated_at = ?
          WHERE scope_id = ? AND source_id = ? AND superseded_at IS NULL AND retracted_at IS NULL`).run(t, scopeId, sourceId);
      }

      this.db.prepare(`INSERT INTO source_hashes (id, scope_id, source_id, revision, content_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(randomId('sh'), scopeId, sourceId, nextRevision, newHash, t, t);
      this.db.prepare(`INSERT INTO source_history (id, scope_id, source_id, revision, action, content_hash, principal_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'append', ?, ?, ?, ?)`).run(randomId('sht'), scopeId, sourceId, nextRevision, newHash, principalId, t, t);

      const keepCount = prevL1.length >= 2 ? prevL1.length - 1 : 0;
      const preservedChunksList = prevL1.slice(0, keepCount);
      const tailOldChunk = prevL1.length >= 1 ? prevL1[prevL1.length - 1] : null;
      const tailOldText = tailOldChunk ? this.dec(scopeId, tailOldChunk.id, tailOldChunk.text_cipher) : '';
      const tailCombined = tailOldText ? `${tailOldText}${sep}${content}` : content;

      // Only invalidate records of the final boundary chunk; every chunk [0..N-2] keeps its record + vector!
      if (tailOldChunk?.record_id) {
        this.unindexRecords(scopeId, [tailOldChunk.record_id], 'superseded_at');
      }

      const insertChunk = this.db.prepare(`INSERT INTO source_chunks (id, scope_id, source_id, revision, layer, ordinal, start_offset, end_offset, text_cipher, record_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const vecExists = this.db.prepare('SELECT 1 FROM vectors WHERE record_id = ? AND invalid_at IS NULL');

      let reusedVectors = 0;
      let preservedRecords = 0;
      let totalChunks = 0;

      for (let i = 0; i < preservedChunksList.length; i += 1) {
        const oldChunk = preservedChunksList[i];
        const plain = this.dec(scopeId, oldChunk.id, oldChunk.text_cipher);
        if (oldChunk.record_id) {
          this.db.prepare('UPDATE memory_records SET revision = ?, updated_at = ? WHERE id = ? AND scope_id = ?')
            .run(nextRevision, t, oldChunk.record_id, scopeId);
          preservedRecords += 1;
          if (vecExists.get(oldChunk.record_id)) reusedVectors += 1;
        }
        const cid = randomId('chk');
        const adjStart = Math.max(0, oldChunk.start_offset - l2LeadShift);
        const adjEnd = Math.max(adjStart, oldChunk.end_offset - l2LeadShift);
        insertChunk.run(cid, scopeId, sourceId, nextRevision, 'L1', i, adjStart, adjEnd,
          this.enc(scopeId, cid, plain), oldChunk.record_id, t, t);
        totalChunks += 1;
      }

      // Re-cut the last boundary part + the newly appended content (compensating for the l2LeadShift offset to match combinedText 100%)
      const tailBaseOffset = tailOldChunk ? Math.max(0, tailOldChunk.start_offset - l2LeadShift) : 0;
      const tailLayers = layerChunks(tailCombined);
      const explicitDate = toMs(args.eventDate);
      const recent = new Set(this.db.prepare(`SELECT text_hash FROM memory_records WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL AND superseded_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, sourceId, this.cfg.dedupWindow).map((r) => r.text_hash));

      let newRecords = 0;
      let deduped = 0;
      let updatedChunks = 0;

      tailLayers.L1.forEach((para, idx) => {
        const ordinal = preservedChunksList.length + idx;
        const textHash = this.hash(para.text);
        let recordId = null;
        if (recent.has(textHash)) deduped += 1;
        else {
          recent.add(textHash);
          recordId = randomId('mem');
          const dated = explicitDate ?? dayStart(resolveEventDate(para.text, { now: new Date(t) }).eventDate, this.tzHours) ?? t;
          this.db.prepare(`INSERT INTO memory_records (id, scope_id, source_id, revision, ordinal, text_cipher, text_hash, token_count, event_date, trust_level, channel_type, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(recordId, scopeId, sourceId, nextRevision, ordinal,
            this.enc(scopeId, recordId, para.text), textHash, Math.max(1, tokenize(para.text).length), dated, appendTrust, effectiveChannel, t, t);
          this.indexRecord(scopeId, recordId, para.text, dated);
          this.enqueue('embedding_retry_queue', scopeId, 'embed', { recordId });
          newRecords += 1;
        }
        const cid = randomId('chk');
        insertChunk.run(cid, scopeId, sourceId, nextRevision, 'L1', ordinal, tailBaseOffset + para.start, tailBaseOffset + para.end,
          this.enc(scopeId, cid, para.text), recordId, t, t);
        updatedChunks += 1;
        totalChunks += 1;
      });

      // Write complete L0 and L2 for the new version so traceProvenance & getSource stay consistent
      const fullLayers = layerChunks(combinedText);
      fullLayers.L0.forEach((sentence, ordinal) => {
        const cid = randomId('chk');
        insertChunk.run(cid, scopeId, sourceId, nextRevision, 'L0', ordinal, sentence.start, sentence.end, this.enc(scopeId, cid, sentence.text), null, t, t);
        totalChunks += 1;
      });
      fullLayers.L2.forEach((doc, ordinal) => {
        const cid = randomId('chk');
        insertChunk.run(cid, scopeId, sourceId, nextRevision, 'L2', ordinal, doc.start, doc.end, this.enc(scopeId, cid, doc.text), null, t, t);
        totalChunks += 1;
      });

      // Only extract deduplicated lessons from the newly appended content (never auto-extract from a private channel)
      let lessons = 0;
      if (args.extractLessons !== false && existing.kind !== 'group-digest' && effectiveChannel !== 'private') {
        const appendedLayers = layerChunks(content);
        lessons = this.appendSourceAutoLessons({ scopeId, sourceId, sentences: appendedLayers.L0 });
      }

      this.audit(scopeId, principalId, 'source.append', sourceId, {
        revision: nextRevision,
        preservedChunks: preservedChunksList.length,
        updatedChunks,
        newRecords,
        reusedVectors,
      });
      this.bumpVersion(scopeId);
      return {
        sourceId,
        revision: nextRevision,
        chunks: totalChunks,
        preservedChunks: preservedChunksList.length,
        preservedRecords,
        updatedChunks,
        newRecords,
        deduped,
        reusedVectors,
        lessons,
        status: 'appended',
      };
    });
  },

  /** Revoke: tombstone, invalidate vectors, remove from the index; recall filters immediately. */
  retractSource({ scopeId, sourceId, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    checkId(sourceId, 'sourceId');
    return this.tx(() => {
      const src = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
      if (!src) throw plainError('NOT_FOUND', 'source not found', { sourceId });
      if (src.retracted_at) return { sourceId, retractedAt: src.retracted_at, affectedChunks: 0 };
      const t = this.now();
      this.db.prepare('UPDATE sources SET retracted_at = ?, updated_at = ? WHERE id = ?').run(t, t, src.id);
      this.db.prepare(`INSERT INTO source_history (id, scope_id, source_id, revision, action, content_hash, principal_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'tombstone', NULL, ?, ?, ?)`).run(randomId('sht'), scopeId, sourceId, src.revision, principalId, t, t);
      const ids = this.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL').all(scopeId, sourceId).map((r) => r.id);
      this.unindexRecords(scopeId, ids, 'retracted_at');
      const affectedChunks = this.db.prepare('UPDATE source_chunks SET retracted_at = ?, updated_at = ? WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL')
        .run(t, t, scopeId, sourceId).changes;
      if (src.kind !== 'consolidation' && typeof this.retractConsolidationsForRecords === 'function') {
        this.retractConsolidationsForRecords(scopeId, ids, principalId, session);
      }
      if (typeof this.cascadeInvalidateMentalModels === 'function') {
        this.cascadeInvalidateMentalModels(scopeId, { sourceIds: [sourceId], recordIds: ids, action: 'retract', principalId });
      }
      if (typeof this.eraseExtendedFactsBySource === 'function') {
        this.eraseExtendedFactsBySource(scopeId, sourceId);
      }
      // The raw media bytes (if the scope owner opted to retain them) must not remain after the source is revoked.
      if (typeof this.purgeMediaRawBySource === 'function') this.purgeMediaRawBySource(scopeId, sourceId);
      // Cascade retraction to episodic_summaries referencing this sourceId.
      const hasEpisodic = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodic_summaries'").get());
      if (hasEpisodic) {
        const epRows = this.db.prepare("SELECT id, source_ids_json FROM episodic_summaries WHERE scope_id = ? AND retracted_at IS NULL AND source_ids_json != '[]'").all(scopeId);
        const markEpRetracted = this.db.prepare('UPDATE episodic_summaries SET retracted_at = ?, updated_at = ? WHERE id = ? AND scope_id = ?');
        for (const ep of epRows) {
          let srcList = [];
          try { srcList = JSON.parse(ep.source_ids_json || '[]'); } catch { srcList = []; }
          if (Array.isArray(srcList) && srcList.includes(sourceId)) {
            markEpRetracted.run(t, t, ep.id, scopeId);
          }
        }
      }
      if (this.encoder && typeof this.encoder.clearCache === 'function') {
        const clearEnc = () => { try { this.encoder.clearCache(); } catch { /* ignore */ } };
        if (typeof this.afterCommit === 'function') this.afterCommit(clearEnc);
        else clearEnc();
      }
      this.markPersonProfilesStale(scopeId, sourceId);
      this.audit(scopeId, principalId, 'source.retract', sourceId, { revision: src.revision, records: ids.length });
      this.bumpVersion(scopeId);
      return { sourceId, retractedAt: t, affectedChunks };
    });
  },

  listSources({ scopeId, principalId, limit, cursor, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    const pageLimit = clampLimit(limit);
    const privClause = deviceLocal ? '' : " AND (channel_type IS NULL OR channel_type != 'private')";
    let rows;
    if (cursor) {
      const c = decodeCursor(this.indexSecret, cursor, 'sources', scopeId);
      rows = this.db.prepare(`SELECT source_id AS sourceId, revision, kind, trust_level AS trustLevel, created_at AS createdAt,
        updated_at AS updatedAt, retracted_at AS retractedAt FROM sources
        WHERE scope_id = ?${privClause} AND (updated_at < ? OR (updated_at = ? AND source_id > ?))
        ORDER BY updated_at DESC, source_id ASC LIMIT ?`)
        .all(scopeId, Number(c.sortValue), Number(c.sortValue), c.tieId, pageLimit + 1);
    } else {
      rows = this.db.prepare(`SELECT source_id AS sourceId, revision, kind, trust_level AS trustLevel, created_at AS createdAt,
        updated_at AS updatedAt, retracted_at AS retractedAt FROM sources WHERE scope_id = ?${privClause} ORDER BY updated_at DESC, source_id ASC LIMIT ?`)
        .all(scopeId, pageLimit + 1);
    }
    const hasMore = rows.length > pageLimit;
    const items = hasMore ? rows.slice(0, pageLimit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(this.indexSecret, 'sources', scopeId, last.updatedAt, last.sourceId) : null;
    return { items, nextCursor, hasMore };
  },

  /** Trace source → revision → chunk (hides private-channel sources when not deviceLocal). */
  traceProvenance({ scopeId, sourceId, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');
    checkId(sourceId, 'sourceId');
    const src = this.db.prepare('SELECT * FROM sources WHERE scope_id = ? AND source_id = ?').get(scopeId, sourceId);
    if (!src) throw plainError('NOT_FOUND', 'source not found', { sourceId });
    if (src.channel_type === 'private' && !deviceLocal) throw plainError('NOT_FOUND', 'source not found', { sourceId });
    const revisions = this.db.prepare(`SELECT revision, action, content_hash AS contentHash, principal_id AS principalId, created_at AS at
      FROM source_history WHERE scope_id = ? AND source_id = ? ORDER BY created_at, id`).all(scopeId, sourceId);
    const chunks = this.db.prepare(`SELECT id, revision, layer, ordinal, start_offset, end_offset, text_cipher, record_id, retracted_at
      FROM source_chunks WHERE scope_id = ? AND source_id = ? ORDER BY revision, layer, ordinal`).all(scopeId, sourceId)
      .map((c) => ({
        chunkId: c.id, revision: c.revision, layer: c.layer, ordinal: c.ordinal, start: c.start_offset, end: c.end_offset,
        recordId: c.record_id, retracted: Boolean(c.retracted_at),
        text: c.retracted_at ? null : this.dec(scopeId, c.id, c.text_cipher),
      }));
    return { sourceId, currentRevision: src.revision, retractedAt: src.retracted_at, revisions, chunks };
  },

  /** Hard delete per the scope's retentionDays. Writes an audit record before deleting; no recovery path. */
  purgeExpired({ now = this.now() } = {}) {
    const scopes = this.db.prepare('SELECT scope_id, retention_days FROM scopes WHERE retention_days IS NOT NULL').all();
    let purgedSources = 0;
    let purgedRecords = 0;
    for (const s of scopes) {
      const cutoff = now - s.retention_days * 86_400_000;
      const srcs = this.db.prepare('SELECT source_id FROM sources WHERE scope_id = ? AND updated_at < ?').all(s.scope_id, cutoff).map((r) => r.source_id);
      if (!srcs.length) continue;
      this.tx(() => {
        this.audit(s.scope_id, 'system:retention', 'source.purge', null, { sources: srcs.length, retentionDays: s.retention_days });
        for (const sourceId of srcs) {
          const ids = this.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND source_id = ?').all(s.scope_id, sourceId).map((r) => r.id);
          if (typeof this.retractConsolidationsForRecords === 'function') {
            this.retractConsolidationsForRecords(s.scope_id, ids, 'system:retention');
          }
          for (const id of ids) {
            for (const table of ['ts_keys', 'entity_facts', 'vectors']) this.db.prepare(`DELETE FROM ${table} WHERE record_id = ?`).run(id);
          }
          if (ids.length && typeof this.unindexRecordGraph === 'function') this.unindexRecordGraph(s.scope_id, ids);
          if (ids.length && this.vectorBackend && typeof this.vectorBackend.invalidate === 'function') {
            const idsCopy = [...ids];
            const scopeCopy = s.scope_id;
            const runInvalidate = () => {
              try {
                Promise.resolve(this.vectorBackend.invalidate(scopeCopy, idsCopy)).catch(() => null);
              } catch {
                // best-effort external backend invalidation during retention purge
              }
            };
            if (typeof this.afterCommit === 'function') this.afterCommit(runInvalidate);
            else runInvalidate();
          }
          purgedRecords += this.db.prepare('DELETE FROM memory_records WHERE scope_id = ? AND source_id = ?').run(s.scope_id, sourceId).changes;
          for (const table of ['source_chunks', 'source_hashes', 'source_history', 'source_trust', 'sources']) {
            this.db.prepare(`DELETE FROM ${table} WHERE scope_id = ? AND source_id = ?`).run(s.scope_id, sourceId);
          }
          if (typeof this.purgeMediaRawBySource === 'function') this.purgeMediaRawBySource(s.scope_id, sourceId);
          this.markPersonProfilesStale(s.scope_id, sourceId);
          purgedSources += 1;
        }
        this.bumpVersion(s.scope_id, { invalidateVectors: true });
      });
    }
    return { purgedSources, purgedRecords };
  },

  /** Reads a decrypted record (inside the engine only; recall uses it). Includes source_kind to avoid repeated sources queries. */
  loadRecords(scopeId, ids) {
    if (!ids.length) return [];
    const stmts = getSourceStmts(this.db);
    const byId = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      let stmt = stmts.loadBySize.get(batch.length);
      if (!stmt) {
        const qm = batch.map(() => '?').join(',');
        stmt = this.db.prepare(`SELECT m.*, s.retracted_at AS source_retracted, s.kind AS source_kind FROM memory_records m
          JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
          WHERE m.id IN (${qm}) AND COALESCE(m.scope_id, '') = ?
            AND m.retracted_at IS NULL AND m.superseded_at IS NULL AND s.retracted_at IS NULL`);
        if (stmts.loadBySize.size < 128) stmts.loadBySize.set(batch.length, stmt);
      }
      const rows = stmt.all(...batch, scopeId);
      for (const r of rows) byId.set(r.id, r);
    }
    const out = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) continue;
      out.push({ ...r, text: this.dec(scopeId, r.id, r.text_cipher) });
    }
    return out;
  },
};
