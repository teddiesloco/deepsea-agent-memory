// Time-versioned knowledge graph (valid_from / valid_until, asOf queries),
// entity duplicate scanning (Jaro-Winkler + vector/word cosine) and extended facts (cardinality, verification, expiresAt, sourceRefs).
import { randomId } from '../crypto.js';
import { HashingEncoder, cosineSim } from '../encoder.js';
import { invalid, memoryError, plainError } from '../errors.js';
import { assertNoSensitive, assertPure } from '../purity_gate.js';
import { fold } from '../text.js';
import { checkId, checkText, clampLimit, toMs } from '../util.js';
import { authorityOf } from './vault.js';

export const KG_VERSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kg_entities (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  external_key_hmac TEXT NOT NULL,
  version INTEGER NOT NULL,
  entity_type_hmac TEXT NOT NULL,
  name_hmac TEXT NOT NULL,
  payload_cipher TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_until INTEGER,
  merged_into TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retracted_at INTEGER,
  UNIQUE (scope_id, external_key_hmac, version)
);
CREATE INDEX IF NOT EXISTS kg_entities_live ON kg_entities (scope_id, external_key_hmac, valid_until);
CREATE INDEX IF NOT EXISTS kg_entities_window ON kg_entities (scope_id, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS kg_entities_type ON kg_entities (scope_id, entity_type_hmac, valid_until);

CREATE TABLE IF NOT EXISTS kg_entity_relations (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  from_entity_id TEXT NOT NULL,
  to_entity_id TEXT NOT NULL,
  relation_hmac TEXT NOT NULL,
  payload_cipher TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.85,
  valid_from INTEGER NOT NULL,
  valid_until INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retracted_at INTEGER
);
CREATE INDEX IF NOT EXISTS kg_entity_relations_from ON kg_entity_relations (scope_id, from_entity_id, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS kg_entity_relations_to ON kg_entity_relations (scope_id, to_entity_id, valid_from, valid_until);

CREATE TABLE IF NOT EXISTS kg_dedup_proposals (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  pair_key TEXT NOT NULL,
  entity_a_id TEXT NOT NULL,
  entity_b_id TEXT NOT NULL,
  cosine_score REAL NOT NULL,
  jaro_score REAL NOT NULL,
  combined_score REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','merged','dismissed')),
  payload_cipher TEXT NOT NULL,
  resolved_by TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, pair_key)
);
CREATE INDEX IF NOT EXISTS kg_dedup_proposals_scope ON kg_dedup_proposals (scope_id, status);

CREATE TABLE IF NOT EXISTS versioned_facts (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  predicate_key TEXT NOT NULL,
  value_hash TEXT NOT NULL,
  cardinality TEXT NOT NULL CHECK (cardinality IN ('one','many')),
  verification TEXT NOT NULL CHECK (verification IN ('explicit','confirmed','inferred')),
  authority_rank INTEGER NOT NULL CHECK (authority_rank BETWEEN 1 AND 4),
  observed_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_until INTEGER,
  expires_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('active','superseded','disputed','rejected')),
  superseded_by TEXT,
  payload_cipher TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retracted_at INTEGER
);
CREATE INDEX IF NOT EXISTS versioned_facts_slot ON versioned_facts (scope_id, subject_key, predicate_key, status);
CREATE INDEX IF NOT EXISTS versioned_facts_expiry ON versioned_facts (scope_id, status, expires_at);
`;

export const VERIFICATION_RANK = Object.freeze({
  explicit: 3,
  confirmed: 2,
  inferred: 1,
});

const INITIALIZED_DBS = new WeakSet();
const FALLBACK_ENCODER = new HashingEncoder();

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function normalizeText(s) {
  return fold(String(s ?? '')).replace(/\s+/g, ' ').trim();
}

/**
 * Standard Jaro-Winkler similarity in [0..1] over Vietnamese-diacritic-folded strings with normalized whitespace.
 */
export function jaroWinkler(a, b, prefixScale = 0.1) {
  const s1 = normalizeText(a);
  const s2 = normalizeText(b);
  if (s1 === s2) return 1;
  if (!s1.length || !s2.length) return 0;

  const c1 = Array.from(s1);
  const c2 = Array.from(s2);
  const len1 = c1.length;
  const len2 = c2.length;
  const matchDistance = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);

  const m1 = new Uint8Array(len1);
  const m2 = new Uint8Array(len2);
  let matches = 0;

  for (let i = 0; i < len1; i += 1) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, len2);
    for (let j = start; j < end; j += 1) {
      if (m2[j] || c1[i] !== c2[j]) continue;
      m1[i] = 1;
      m2[j] = 1;
      matches += 1;
      break;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i += 1) {
    if (!m1[i]) continue;
    while (!m2[k]) k += 1;
    if (c1[i] !== c2[k]) transpositions += 1;
    k += 1;
  }

  const jaro = (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
  if (jaro < 0.7) return Math.max(0, Math.min(1, jaro));

  const maxPrefix = Math.min(4, len1, len2);
  let prefix = 0;
  while (prefix < maxPrefix && c1[prefix] === c2[prefix]) prefix += 1;

  const p = Math.max(0, Math.min(0.25, Number(prefixScale) || 0.1));
  return Math.max(0, Math.min(1, jaro + prefix * p * (1 - jaro)));
}

function tokenFreqMap(s) {
  const words = normalizeText(s).match(/[\p{L}\p{N}]+/gu) || [];
  const freq = new Map();
  for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
  return freq;
}

function tokenCosine(fa, fb) {
  if (fa.size === 0 || fb.size === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [k, va] of fa) {
    na += va * va;
    const vb = fb.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of fb.values()) nb += vb * vb;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function flattenValues(v, out = [], depth = 0) {
  if (depth > 6 || v === null || v === undefined) return out;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    out.push(String(v));
  } else if (Array.isArray(v)) {
    for (const item of v) flattenValues(item, out, depth + 1);
  } else if (typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      out.push(k);
      flattenValues(val, out, depth + 1);
    }
  }
  return out;
}

function checkPlainObject(value, field) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${field} must be a plain object`, { field });
  }
  if (JSON.stringify(value).length > 65_536) {
    throw invalid(`${field} exceeds maximum serialized size`, { field });
  }
  return value;
}

function checkStringList(list, field) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw invalid(`${field} must be an array of strings`, { field });
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim() || item.length > 256) {
      throw invalid(`${field} entries must be non-empty strings (<= 256 chars)`, { field });
    }
    const clean = item.trim();
    assertNoSensitive(clean, field);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function checkUnit(v, field) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw invalid(`${field} must be in [0, 1]`, { field });
  return n;
}

const overlaps = (a, b) => (a.validFrom ?? -Infinity) < (b.validUntil ?? Infinity)
  && (b.validFrom ?? -Infinity) < (a.validUntil ?? Infinity);

function effectiveRank(authorityRank, verification) {
  return authorityRank * 10 + (VERIFICATION_RANK[verification] || 0);
}

function ensureReady(engine) {
  if (!INITIALIZED_DBS.has(engine.db)) {
    engine.ensureKgVersionSchema();
  }
}

export const kgVersioningMethods = {
  ensureKgVersionSchema() {
    this.db.exec(KG_VERSION_SCHEMA_SQL);
    INITIALIZED_DBS.add(this.db);
    return { ok: true };
  },

  /**
   * Creates or updates a time-versioned entity:
   * closes valid_until of the old live version (valid_until IS NULL) and opens version v + 1 without breaking historical relations.
   */
  upsertEntityVersion({
    scopeId,
    externalKey,
    name,
    entityType = 'entity',
    attributes = {},
    validFrom = this.now(),
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    ensureReady(this);

    const extKey = checkText(externalKey, 'externalKey', 256).trim();
    const cleanName = checkText(name, 'name', 500).trim();
    const cleanType = checkText(entityType ?? 'entity', 'entityType', 100).trim();
    const attrs = checkPlainObject(attributes, 'attributes');

    assertNoSensitive(extKey, 'externalKey');
    assertNoSensitive(cleanType, 'entityType');
    assertPure(cleanName, { field: 'name' });
    assertPure(attrs, { field: 'attributes' });

    const validFromMs = toMs(validFrom ?? this.now());
    if (validFromMs === null) throw invalid('validFrom must be a valid timestamp or date string', { field: 'validFrom' });

    const extKeyHmac = this.ik(`ek:${normalizeText(extKey)}`);
    const entityTypeHmac = this.ik(`et:${normalizeText(cleanType)}`);
    const nameHmac = this.ik(`en:${normalizeText(cleanName)}`);

    return this.tx(() => {
      const live = this.db.prepare(`SELECT * FROM kg_entities
        WHERE scope_id = ? AND external_key_hmac = ? AND valid_until IS NULL AND retracted_at IS NULL
        ORDER BY version DESC LIMIT 1`).get(scopeId, extKeyHmac);

      const maxRow = this.db.prepare('SELECT MAX(version) AS maxVer FROM kg_entities WHERE scope_id = ? AND external_key_hmac = ?')
        .get(scopeId, extKeyHmac);
      const nextVersion = (maxRow?.maxVer || 0) + 1;

      const t = this.now();
      let carriedAliases = [];
      if (live) {
        if (validFromMs < live.valid_from) {
          throw invalid('validFrom cannot precede the current live version validFrom', {
            field: 'validFrom',
            currentValidFrom: live.valid_from,
          });
        }
        const prevPayload = JSON.parse(this.dec(scopeId, live.id, live.payload_cipher));
        if (Array.isArray(prevPayload.aliases)) carriedAliases = prevPayload.aliases;
        this.db.prepare('UPDATE kg_entities SET valid_until = ?, updated_at = ? WHERE id = ?')
          .run(validFromMs, t, live.id);
      }

      const id = randomId('kge');
      const payload = {
        externalKey: extKey,
        name: cleanName,
        entityType: cleanType,
        attributes: attrs,
        aliases: carriedAliases,
      };
      this.db.prepare(`INSERT INTO kg_entities
        (id, scope_id, external_key_hmac, version, entity_type_hmac, name_hmac, payload_cipher,
         valid_from, valid_until, merged_into, created_by, created_at, updated_at, retracted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL)`).run(
        id,
        scopeId,
        extKeyHmac,
        nextVersion,
        entityTypeHmac,
        nameHmac,
        this.enc(scopeId, id, JSON.stringify(payload)),
        validFromMs,
        principalId,
        t,
        t,
      );

      this.audit(scopeId, principalId, 'kg.entity.upsert', id, {
        version: nextVersion,
        previousEntityId: live?.id ?? null,
        validFrom: validFromMs,
      });

      return {
        entityId: id,
        previousEntityId: live?.id ?? null,
        externalKey: extKey,
        name: cleanName,
        entityType: cleanType,
        attributes: attrs,
        aliases: carriedAliases,
        version: nextVersion,
        validFrom: validFromMs,
        validUntil: null,
      };
    });
  },

  /**
   * Adds a time-bounded relation between two entity versions in the same scope.
   */
  addEntityRelation({
    scopeId,
    fromEntityId,
    toEntityId,
    relation,
    validFrom = this.now(),
    validUntil = null,
    confidence = 0.85,
    sourceIds = [],
    principalId,
    session,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    ensureReady(this);

    checkId(fromEntityId, 'fromEntityId');
    checkId(toEntityId, 'toEntityId');
    const cleanRel = checkText(relation, 'relation', 200).trim();
    assertNoSensitive(cleanRel, 'relation');

    const validFromMs = toMs(validFrom ?? this.now());
    if (validFromMs === null) throw invalid('validFrom must be a valid timestamp or date string', { field: 'validFrom' });
    const validUntilMs = toMs(validUntil);
    if (validUntil !== null && validUntil !== undefined && validUntilMs === null) {
      throw invalid('validUntil must be a valid timestamp or date string', { field: 'validUntil' });
    }
    if (validUntilMs !== null && validUntilMs <= validFromMs) {
      throw invalid('validUntil must be after validFrom');
    }
    const conf = checkUnit(confidence, 'confidence');
    const cleanSources = checkStringList(sourceIds, 'sourceIds');

    const fromRow = this.db.prepare('SELECT id FROM kg_entities WHERE scope_id = ? AND id = ? AND retracted_at IS NULL')
      .get(scopeId, fromEntityId);
    const toRow = this.db.prepare('SELECT id FROM kg_entities WHERE scope_id = ? AND id = ? AND retracted_at IS NULL')
      .get(scopeId, toEntityId);
    if (!fromRow || !toRow) {
      throw plainError('NOT_FOUND', 'entity not found in scope', { fromEntityId, toEntityId });
    }

    const id = randomId('kgr');
    const t = this.now();
    const relHmac = this.ik(`rel:${normalizeText(cleanRel)}`);
    const payload = { relation: cleanRel, sourceIds: cleanSources };

    this.db.prepare(`INSERT INTO kg_entity_relations
      (id, scope_id, from_entity_id, to_entity_id, relation_hmac, payload_cipher, confidence,
       valid_from, valid_until, created_by, created_at, updated_at, retracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
      id,
      scopeId,
      fromEntityId,
      toEntityId,
      relHmac,
      this.enc(scopeId, id, JSON.stringify(payload)),
      conf,
      validFromMs,
      validUntilMs,
      principalId,
      t,
      t,
    );

    this.audit(scopeId, principalId, 'kg.relation.add', id, {
      fromEntityId,
      toEntityId,
      confidence: conf,
    });

    return {
      relationId: id,
      fromEntityId,
      toEntityId,
      relation: cleanRel,
      confidence: conf,
      validFrom: validFromMs,
      validUntil: validUntilMs,
      sourceIds: cleanSources,
    };
  },

  /**
   * Time-travel query: returns only versions with valid_from <= asOf AND (valid_until IS NULL OR valid_until > asOf)
   * together with the historical relations valid at the asOf instant.
   */
  queryEntitiesAsOf({
    scopeId,
    principalId,
    asOf = this.now(),
    query = '',
    entityType = null,
    limit = 50,
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    ensureReady(this);

    const asOfMs = toMs(asOf ?? this.now());
    if (asOfMs === null) throw invalid('asOf must be a valid timestamp or date string', { field: 'asOf' });
    const cap = clampLimit(limit, 50);

    const where = [
      'scope_id = ?',
      'retracted_at IS NULL',
      'valid_from <= ?',
      '(valid_until IS NULL OR valid_until > ?)',
    ];
    const params = [scopeId, asOfMs, asOfMs];
    if (entityType !== null && entityType !== undefined && String(entityType).trim() !== '') {
      where.push('entity_type_hmac = ?');
      params.push(this.ik(`et:${normalizeText(entityType)}`));
    }

    const qFold = normalizeText(query);
    const qTokens = qFold ? (qFold.match(/[\p{L}\p{N}]+/gu) || []) : [];

    const matched = [];
    if (!qFold) {
      // No filter keyword: limit directly in SQL so rows beyond the limit are not needlessly decrypted.
      const rows = this.db.prepare(`SELECT * FROM kg_entities WHERE ${where.join(' AND ')}
        ORDER BY valid_from DESC, version DESC, id ASC LIMIT ?`).all(...params, cap);
      for (const r of rows) {
        const payload = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
        matched.push({ row: r, payload, rank: 1 });
      }
    } else {
      const seenIds = new Set();
      // Prefer exact matches via HMAC (no needless decryption) before the bounded scan.
      const exactRows = this.db.prepare(`SELECT * FROM kg_entities
        WHERE ${where.join(' AND ')} AND (external_key_hmac = ? OR name_hmac = ?)
        ORDER BY valid_from DESC, version DESC, id ASC LIMIT ?`)
        .all(...params, this.ik(`ek:${qFold}`), this.ik(`en:${qFold}`), cap);
      for (const r of exactRows) {
        seenIds.add(r.id);
        const payload = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
        matched.push({ row: r, payload, rank: 3 });
      }

      if (matched.length < cap) {
        const scanCap = Math.min(2000, Math.max(cap * 10, 200));
        const rows = this.db.prepare(`SELECT * FROM kg_entities WHERE ${where.join(' AND ')}
          ORDER BY valid_from DESC, version DESC, id ASC LIMIT ?`).all(...params, scanCap);
        const matchTarget = Math.min(scanCap, Math.max(cap * 2, cap));
        for (const r of rows) {
          if (seenIds.has(r.id)) continue;
          const payload = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
          const nameFold = normalizeText(payload.name);
          const hayParts = [
            payload.name,
            payload.externalKey,
            payload.entityType,
            ...flattenValues(payload.attributes),
            ...(Array.isArray(payload.aliases) ? payload.aliases.flatMap((a) => [a.name, a.externalKey]) : []),
          ];
          const hayFold = normalizeText(hayParts.join(' '));
          const directMatch = hayFold.includes(qFold);
          const tokenMatch = qTokens.length > 0 && qTokens.every((tok) => hayFold.includes(tok));
          if (!directMatch && !tokenMatch) continue;
          const rank = nameFold.includes(qFold) ? 3 : directMatch ? 2 : 1;
          matched.push({ row: r, payload, rank });
          if (matched.length >= matchTarget) break;
        }
      }

      matched.sort((a, b) => b.rank - a.rank || b.row.valid_from - a.row.valid_from || b.row.version - a.row.version);
    }

    const relStmt = this.db.prepare(`SELECT * FROM kg_entity_relations
      WHERE scope_id = ?
        AND retracted_at IS NULL
        AND (from_entity_id = ? OR to_entity_id = ?)
        AND valid_from <= ?
        AND (valid_until IS NULL OR valid_until > ?)
      ORDER BY valid_from DESC, id ASC`);

    const allRelMap = new Map();
    const items = matched.slice(0, cap).map(({ row, payload }) => {
      const relRows = relStmt.all(scopeId, row.id, row.id, asOfMs, asOfMs);
      const relations = relRows.map((rr) => {
        const rp = JSON.parse(this.dec(scopeId, rr.id, rr.payload_cipher));
        const relObj = {
          relationId: rr.id,
          direction: rr.from_entity_id === row.id ? 'out' : 'in',
          fromEntityId: rr.from_entity_id,
          toEntityId: rr.to_entity_id,
          relation: rp.relation,
          confidence: rr.confidence,
          validFrom: rr.valid_from,
          validUntil: rr.valid_until,
          sourceIds: rp.sourceIds || [],
        };
        if (!allRelMap.has(rr.id)) {
          allRelMap.set(rr.id, {
            relationId: rr.id,
            fromEntityId: rr.from_entity_id,
            toEntityId: rr.to_entity_id,
            relation: rp.relation,
            confidence: rr.confidence,
            validFrom: rr.valid_from,
            validUntil: rr.valid_until,
            sourceIds: rp.sourceIds || [],
          });
        }
        return relObj;
      });
      return {
        entityId: row.id,
        externalKey: payload.externalKey,
        name: payload.name,
        entityType: payload.entityType,
        attributes: payload.attributes || {},
        aliases: Array.isArray(payload.aliases) ? payload.aliases : [],
        version: row.version,
        validFrom: row.valid_from,
        validUntil: row.valid_until,
        relations,
      };
    });

    return {
      asOf: asOfMs,
      items,
      relations: [...allRelMap.values()],
    };
  },

  /**
   * Scans live entities (valid_until IS NULL) for near-duplicates using Jaro-Winkler and vector/word cosine,
   * stores pending-review proposals in kg_dedup_proposals (fully encrypted).
   */
  scanEntityDuplicates({
    scopeId,
    principalId,
    session,
    cosineThreshold = 0.90,
    jaroThreshold = 0.88,
  } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    ensureReady(this);

    const cosTh = checkUnit(cosineThreshold, 'cosineThreshold');
    const jaroTh = checkUnit(jaroThreshold, 'jaroThreshold');

    const liveRows = this.db.prepare(`SELECT * FROM kg_entities
      WHERE scope_id = ? AND valid_until IS NULL AND retracted_at IS NULL AND merged_into IS NULL
      ORDER BY created_at ASC, id ASC`).all(scopeId);

    const enc = this.encoder instanceof HashingEncoder ? this.encoder : FALLBACK_ENCODER;
    const entities = liveRows.map((row) => {
      const payload = JSON.parse(this.dec(scopeId, row.id, row.payload_cipher));
      return {
        id: row.id,
        externalKeyHmac: row.external_key_hmac,
        payload,
        vec: enc.embedOne(payload.name),
        tokens: tokenFreqMap(payload.name),
      };
    });

    const proposals = [];
    const t = this.now();

    this.tx(() => {
      for (let i = 0; i < entities.length; i += 1) {
        for (let j = i + 1; j < entities.length; j += 1) {
          const a = entities[i];
          const b = entities[j];
          if (a.externalKeyHmac === b.externalKeyHmac) continue;

          const jaroScore = round6(jaroWinkler(a.payload.name, b.payload.name));
          const vecCos = cosineSim(a.vec, b.vec);
          const tokCos = tokenCosine(a.tokens, b.tokens);
          const cosineScore = round6(Math.max(0, Math.min(1, Math.max(vecCos, tokCos))));

          const matchedBy = [];
          if (cosineScore >= cosTh) matchedBy.push('cosine');
          if (jaroScore >= jaroTh) matchedBy.push('jaro');
          if (matchedBy.length === 0) continue;

          const combinedScore = round6(0.5 * cosineScore + 0.5 * jaroScore);
          const pairKey = this.ik(`pair:${[a.id, b.id].sort().join('|')}`);
          const existing = this.db.prepare('SELECT * FROM kg_dedup_proposals WHERE scope_id = ? AND pair_key = ?')
            .get(scopeId, pairKey);

          if (existing && existing.status !== 'pending') continue;

          const propPayload = {
            entityAExternalKey: a.payload.externalKey,
            entityBExternalKey: b.payload.externalKey,
            matchedBy,
          };

          let proposalId;
          if (existing) {
            proposalId = existing.id;
            this.db.prepare(`UPDATE kg_dedup_proposals
              SET cosine_score = ?, jaro_score = ?, combined_score = ?, payload_cipher = ?, updated_at = ?
              WHERE id = ?`).run(
              cosineScore,
              jaroScore,
              combinedScore,
              this.enc(scopeId, proposalId, JSON.stringify(propPayload)),
              t,
              proposalId,
            );
          } else {
            proposalId = randomId('kgd');
            this.db.prepare(`INSERT INTO kg_dedup_proposals
              (id, scope_id, pair_key, entity_a_id, entity_b_id, cosine_score, jaro_score, combined_score,
               status, payload_cipher, resolved_by, resolved_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?)`).run(
              proposalId,
              scopeId,
              pairKey,
              a.id,
              b.id,
              cosineScore,
              jaroScore,
              combinedScore,
              this.enc(scopeId, proposalId, JSON.stringify(propPayload)),
              t,
              t,
            );
          }

          proposals.push({
            proposalId,
            entityAId: a.id,
            entityBId: b.id,
            entityAName: a.payload.name,
            entityBName: b.payload.name,
            entityAExternalKey: a.payload.externalKey,
            entityBExternalKey: b.payload.externalKey,
            cosineScore,
            jaroScore,
            combinedScore,
            matchedBy,
            status: 'pending',
          });
        }
      }
    });

    proposals.sort((x, y) => y.combinedScore - x.combinedScore || x.proposalId.localeCompare(y.proposalId));
    return { proposals };
  },

  /**
   * Reviews a duplicate-merge proposal:
   * - 'merge': closes valid_until of the duplicate, writes an alias link into the primary + an alias_of relation + audit.
   * - 'dismiss': marks 'dismissed' and audits so later scans do not reopen it.
   */
  resolveEntityDuplicate({ scopeId, proposalId, choice, principalId, session } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    ensureReady(this);

    checkId(proposalId, 'proposalId');
    if (!['merge', 'dismiss'].includes(choice)) throw invalid("choice must be 'merge' or 'dismiss'");

    return this.tx(() => {
      const prop = this.db.prepare('SELECT * FROM kg_dedup_proposals WHERE scope_id = ? AND id = ?')
        .get(scopeId, proposalId);
      if (!prop) throw plainError('NOT_FOUND', 'dedup proposal not found', { proposalId });
      if (prop.status !== 'pending') {
        throw memoryError(7, 'dedup proposal is already resolved', { proposalId, status: prop.status });
      }

      const t = this.now();
      if (choice === 'dismiss') {
        this.db.prepare(`UPDATE kg_dedup_proposals
          SET status = 'dismissed', resolved_by = ?, resolved_at = ?, updated_at = ?
          WHERE id = ?`).run(principalId, t, t, proposalId);
        this.audit(scopeId, principalId, 'kg.dedup.dismiss', proposalId, {
          entityAId: prop.entity_a_id,
          entityBId: prop.entity_b_id,
        });
        return {
          proposalId,
          status: 'dismissed',
          survivorEntityId: null,
          mergedEntityId: null,
          aliasRelationId: null,
        };
      }

      const survivor = this.db.prepare('SELECT * FROM kg_entities WHERE scope_id = ? AND id = ? AND retracted_at IS NULL')
        .get(scopeId, prop.entity_a_id);
      const duplicate = this.db.prepare('SELECT * FROM kg_entities WHERE scope_id = ? AND id = ? AND retracted_at IS NULL')
        .get(scopeId, prop.entity_b_id);
      if (!survivor || !duplicate) {
        throw plainError('NOT_FOUND', 'entity in dedup proposal not found', { proposalId });
      }
      if (survivor.valid_until !== null || duplicate.valid_until !== null) {
        throw memoryError(7, 'entity in dedup proposal is no longer live', { proposalId });
      }

      const closeAt = Math.max(t, duplicate.valid_from);
      this.db.prepare(`UPDATE kg_entities
        SET valid_until = COALESCE(valid_until, ?), merged_into = ?, updated_at = ?
        WHERE id = ?`).run(closeAt, survivor.id, t, duplicate.id);

      const survivorPayload = JSON.parse(this.dec(scopeId, survivor.id, survivor.payload_cipher));
      const duplicatePayload = JSON.parse(this.dec(scopeId, duplicate.id, duplicate.payload_cipher));
      const aliases = Array.isArray(survivorPayload.aliases) ? [...survivorPayload.aliases] : [];
      if (!aliases.some((a) => a.entityId === duplicate.id)) {
        aliases.push({
          entityId: duplicate.id,
          externalKey: duplicatePayload.externalKey,
          name: duplicatePayload.name,
          mergedAt: t,
        });
      }
      survivorPayload.aliases = aliases;
      this.db.prepare('UPDATE kg_entities SET payload_cipher = ?, updated_at = ? WHERE id = ?')
        .run(this.enc(scopeId, survivor.id, JSON.stringify(survivorPayload)), t, survivor.id);

      const aliasRelationId = randomId('kgr');
      const aliasRelPayload = { relation: 'alias_of', sourceIds: [] };
      this.db.prepare(`INSERT INTO kg_entity_relations
        (id, scope_id, from_entity_id, to_entity_id, relation_hmac, payload_cipher, confidence,
         valid_from, valid_until, created_by, created_at, updated_at, retracted_at)
        VALUES (?, ?, ?, ?, ?, ?, 1.0, ?, NULL, ?, ?, ?, NULL)`).run(
        aliasRelationId,
        scopeId,
        duplicate.id,
        survivor.id,
        this.ik('rel:alias_of'),
        this.enc(scopeId, aliasRelationId, JSON.stringify(aliasRelPayload)),
        closeAt,
        principalId,
        t,
        t,
      );

      this.db.prepare(`UPDATE kg_dedup_proposals
        SET status = 'merged', resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?`).run(principalId, t, t, proposalId);
      this.db.prepare(`UPDATE kg_dedup_proposals
        SET status = 'dismissed', resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE scope_id = ? AND status = 'pending' AND id != ? AND (entity_a_id = ? OR entity_b_id = ?)`).run(
        principalId,
        t,
        t,
        scopeId,
        proposalId,
        duplicate.id,
        duplicate.id,
      );

      this.audit(scopeId, principalId, 'kg.dedup.merge', proposalId, {
        survivorEntityId: survivor.id,
        mergedEntityId: duplicate.id,
        aliasRelationId,
      });

      return {
        proposalId,
        status: 'merged',
        survivorEntityId: survivor.id,
        mergedEntityId: duplicate.id,
        aliasRelationId,
      };
    });
  },

  /**
   * Writes an extended fact with cardinality ('one'|'many'), verification ('explicit'|'confirmed'|'inferred'),
   * observedAt, expiresAt and sourceRefs[] (entire payload encrypted).
   */
  recordExtendedFact(args = {}) {
    const { scopeId, principalId, session } = args;
    const mode = this.acl(principalId, scopeId, 'rw');
    this.assertSharedWrite(principalId, session);
    ensureReady(this);

    const subject = checkText(args.subject, 'subject', 500).trim();
    const predicate = checkText(args.predicate, 'predicate', 200).trim();
    if (args.value === undefined || args.value === null || String(args.value).length > 4000) {
      throw invalid('value is required (<= 4000 chars)');
    }
    const value = String(args.value);
    const cardinality = args.cardinality ?? 'one';
    if (!['one', 'many'].includes(cardinality)) throw invalid("cardinality must be 'one' or 'many'", { field: 'cardinality' });
    const verification = args.verification ?? 'confirmed';
    if (!VERIFICATION_RANK[verification]) {
      throw invalid("verification must be 'explicit' | 'confirmed' | 'inferred'", { field: 'verification' });
    }
    const sourceRefs = checkStringList(args.sourceRefs, 'sourceRefs');
    assertNoSensitive({ subject, predicate, value, sourceRefs }, 'fact');

    const rank = authorityOf(args.authorityRank ?? (this.isOwner(principalId) ? 4 : 3));
    if (rank === 4 && !this.isOwner(principalId) && mode !== 'admin') {
      throw memoryError(9, 'owner_explicit authority requires the owner', { requested: rank });
    }

    const observedAt = toMs(args.observedAt ?? this.now());
    if (observedAt === null) throw invalid('observedAt must be a valid timestamp or date string', { field: 'observedAt' });
    const validFrom = toMs(args.validFrom);
    const validUntil = toMs(args.validUntil);
    const expiresAt = toMs(args.expiresAt);
    if (args.validFrom !== undefined && args.validFrom !== null && validFrom === null) {
      throw invalid('validFrom is invalid', { field: 'validFrom' });
    }
    if (args.validUntil !== undefined && args.validUntil !== null && validUntil === null) {
      throw invalid('validUntil is invalid', { field: 'validUntil' });
    }
    if (args.expiresAt !== undefined && args.expiresAt !== null && expiresAt === null) {
      throw invalid('expiresAt is invalid', { field: 'expiresAt' });
    }
    if (validFrom !== null && validUntil !== null && validUntil <= validFrom) {
      throw invalid('validUntil must be after validFrom');
    }

    const subjectKey = this.ik(`vfs:${normalizeText(subject)}`);
    const predicateKey = this.ik(`vfp:${normalizeText(predicate)}`);
    const valueHash = this.hash(normalizeText(value));
    const candRank = effectiveRank(rank, verification);

    const out = this.tx(() => {
      const now = this.now();
      const rows = this.db.prepare(`SELECT * FROM versioned_facts
        WHERE scope_id = ? AND subject_key = ? AND predicate_key = ?
          AND status = 'active' AND retracted_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)`).all(scopeId, subjectKey, predicateKey, now);

      const live = rows
        .map((r) => ({
          row: r,
          id: r.id,
          valueHash: r.value_hash,
          authorityRank: r.authority_rank,
          verification: r.verification,
          effectiveRank: effectiveRank(r.authority_rank, r.verification),
          observedAt: r.observed_at,
          validFrom: r.valid_from,
          validUntil: r.valid_until,
        }))
        .filter((f) => overlaps(f, { validFrom, validUntil }));

      let verdict = 'append';
      let against = [];

      const mergeSourceRefsInto = (targetRow) => {
        if (sourceRefs.length === 0) return;
        const p = JSON.parse(this.dec(scopeId, targetRow.id, targetRow.payload_cipher));
        const merged = [...new Set([...(p.sourceRefs || []), ...sourceRefs])];
        if (merged.length !== (p.sourceRefs || []).length) {
          p.sourceRefs = merged;
          this.db.prepare('UPDATE versioned_facts SET payload_cipher = ?, updated_at = ? WHERE id = ?')
            .run(this.enc(scopeId, targetRow.id, JSON.stringify(p)), now, targetRow.id);
        }
      };

      if (cardinality === 'many') {
        const same = live.filter((f) => f.valueHash === valueHash);
        if (same.some((f) => f.effectiveRank >= candRank)) {
          mergeSourceRefsInto(same[0].row);
          return { factId: same[0].id, verdict: 'skip', against: same.map((f) => f.id) };
        }
        if (same.length > 0) {
          verdict = 'supersede';
          against = same.map((f) => f.id);
        } else {
          verdict = 'append';
        }
      } else if (live.length > 0) {
        const same = live.filter((f) => f.valueHash === valueHash);
        if (same.some((f) => f.effectiveRank >= candRank)) {
          mergeSourceRefsInto(same[0].row);
          return { factId: same[0].id, verdict: 'skip', against: same.map((f) => f.id) };
        }
        const topRank = Math.max(...live.map((f) => f.effectiveRank));
        if (candRank > topRank) {
          verdict = 'supersede';
          against = live.map((f) => f.id);
        } else if (candRank < topRank) {
          verdict = 'dispute';
          against = live.filter((f) => f.effectiveRank === topRank).map((f) => f.id);
        } else {
          const topObserved = Math.max(...live.filter((f) => f.effectiveRank === topRank).map((f) => f.observedAt));
          if (observedAt >= topObserved) {
            verdict = 'supersede';
            against = live.map((f) => f.id);
          } else {
            verdict = 'dispute';
            against = live.filter((f) => f.effectiveRank === topRank).map((f) => f.id);
          }
        }
      }

      const id = randomId('vfact');
      const payload = { subject, predicate, value, sourceRefs };
      const status = verdict === 'dispute' ? 'disputed' : 'active';

      this.db.prepare(`INSERT INTO versioned_facts
        (id, scope_id, subject_key, predicate_key, value_hash, cardinality, verification, authority_rank,
         observed_at, valid_from, valid_until, expires_at, status, superseded_by, payload_cipher,
         created_by, created_at, updated_at, retracted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`).run(
        id,
        scopeId,
        subjectKey,
        predicateKey,
        valueHash,
        cardinality,
        verification,
        rank,
        observedAt,
        validFrom,
        validUntil,
        expiresAt,
        status,
        this.enc(scopeId, id, JSON.stringify(payload)),
        principalId,
        now,
        now,
      );

      if (verdict === 'supersede') {
        for (const oldId of against) {
          this.db.prepare(`UPDATE versioned_facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`)
            .run(id, now, oldId);
        }
      }

      this.audit(scopeId, principalId, 'fact.extended.record', id, {
        verdict,
        cardinality,
        verification,
        against,
      });

      return { factId: id, verdict, against };
    });

    if (out.verdict === 'dispute') {
      throw memoryError(10, 'lower-authority or lower-verification fact queued as dispute', {
        factId: out.factId,
        verdict: 'dispute',
        against: out.against,
      });
    }
    return { factId: out.factId, verdict: out.verdict };
  },

  recordVersionedFact(args = {}) {
    return this.recordExtendedFact(args);
  },

  /**
   * Lists extended facts in the scope; automatically hides expired facts (expires_at <= now).
   */
  listExtendedFacts({
    scopeId,
    principalId,
    subject,
    predicate,
    status = 'active',
    asOf,
    includeExpired = false,
    limit = 50,
  } = {}) {
    this.acl(principalId, scopeId, 'r');
    ensureReady(this);

    const hasExplicitAsOf = asOf !== undefined && asOf !== null && asOf !== '';
    const refTime = hasExplicitAsOf ? toMs(asOf) : this.now();
    if (refTime === null) throw invalid('asOf must be a valid timestamp or date string', { field: 'asOf' });

    const where = ['scope_id = ?', 'retracted_at IS NULL', 'status = ?'];
    const params = [scopeId, status];
    if (subject) {
      where.push('subject_key = ?');
      params.push(this.ik(`vfs:${normalizeText(subject)}`));
    }
    if (predicate) {
      where.push('predicate_key = ?');
      params.push(this.ik(`vfp:${normalizeText(predicate)}`));
    }
    if (!includeExpired) {
      where.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(refTime);
    }
    if (hasExplicitAsOf) {
      where.push('(valid_from IS NULL OR valid_from <= ?)');
      where.push('(valid_until IS NULL OR valid_until > ?)');
      params.push(refTime, refTime);
    }
    params.push(clampLimit(limit, 50));

    const rows = this.db.prepare(`SELECT * FROM versioned_facts WHERE ${where.join(' AND ')}
      ORDER BY observed_at ASC, created_at ASC, id ASC LIMIT ?`).all(...params);

    return {
      items: rows.map((r) => {
        const p = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
        return {
          factId: r.id,
          subject: p.subject,
          predicate: p.predicate,
          value: p.value,
          cardinality: r.cardinality,
          verification: r.verification,
          authorityRank: r.authority_rank,
          observedAt: r.observed_at,
          validFrom: r.valid_from,
          validUntil: r.valid_until,
          expiresAt: r.expires_at,
          sourceRefs: p.sourceRefs || [],
          status: r.status,
          supersededBy: r.superseded_by,
        };
      }),
    };
  },

  /**
   * Deletes extended facts whose sourceRefs depend solely on the revoked sourceId;
   * if other corroborating sources remain in sourceRefs, removes the sourceId from the payload and keeps the fact.
   */
  eraseExtendedFactsBySource(scopeIdOrArgs, sourceIdArg, opts = {}) {
    let scopeId;
    let sourceId;
    let principalId;
    let session;
    let requireAcl = false;

    if (scopeIdOrArgs && typeof scopeIdOrArgs === 'object') {
      ({ scopeId, sourceId, principalId, session } = scopeIdOrArgs);
      requireAcl = true;
    } else {
      scopeId = scopeIdOrArgs;
      sourceId = sourceIdArg;
      principalId = opts?.principalId;
      session = opts?.session;
      requireAcl = principalId !== undefined;
    }

    if (requireAcl) {
      this.acl(principalId, scopeId, 'rw');
      this.assertSharedWrite(principalId, session);
    } else {
      this.checkScopeId(scopeId);
    }
    ensureReady(this);

    const cleanSourceId = checkText(sourceId, 'sourceId', 256).trim();

    return this.tx(() => {
      const rows = this.db.prepare('SELECT id, status, superseded_by, payload_cipher FROM versioned_facts WHERE scope_id = ? AND retracted_at IS NULL')
        .all(scopeId);
      const t = this.now();
      const erasedFactIds = [];
      const updatedFactIds = [];
      const reactivatedFactIds = [];
      const erasedMeta = new Map();

      for (const r of rows) {
        const p = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
        const refs = Array.isArray(p.sourceRefs) ? p.sourceRefs : [];
        if (!refs.includes(cleanSourceId)) continue;
        const remaining = refs.filter((ref) => ref !== cleanSourceId);
        if (remaining.length === 0) {
          this.db.prepare('DELETE FROM versioned_facts WHERE scope_id = ? AND id = ?').run(scopeId, r.id);
          erasedFactIds.push(r.id);
          erasedMeta.set(r.id, { status: r.status, supersededBy: r.superseded_by });
        } else {
          p.sourceRefs = remaining;
          this.db.prepare('UPDATE versioned_facts SET payload_cipher = ?, updated_at = ? WHERE scope_id = ? AND id = ?')
            .run(this.enc(scopeId, r.id, JSON.stringify(p)), t, scopeId, r.id);
          updatedFactIds.push(r.id);
        }
      }

      // If the deleted fact had superseded another live fact, restore the old fact to 'active' (or link to a live replacement fact if any).
      if (erasedFactIds.length > 0) {
        const findSurvivorSuperseder = (startId) => {
          let cur = erasedMeta.get(startId)?.supersededBy || null;
          const seen = new Set([startId]);
          while (cur && !seen.has(cur)) {
            seen.add(cur);
            if (!erasedMeta.has(cur)) {
              const liveRow = this.db.prepare('SELECT id FROM versioned_facts WHERE scope_id = ? AND id = ? AND retracted_at IS NULL').get(scopeId, cur);
              return liveRow ? cur : null;
            }
            cur = erasedMeta.get(cur)?.supersededBy || null;
          }
          return null;
        };

        const findSuperseded = this.db.prepare(
          "SELECT id FROM versioned_facts WHERE scope_id = ? AND superseded_by = ? AND status = 'superseded' AND retracted_at IS NULL",
        );
        const reactivateStmt = this.db.prepare(
          "UPDATE versioned_facts SET status = 'active', superseded_by = NULL, updated_at = ? WHERE scope_id = ? AND id = ?",
        );
        const repointStmt = this.db.prepare(
          'UPDATE versioned_facts SET superseded_by = ?, updated_at = ? WHERE scope_id = ? AND id = ?',
        );

        for (const erasedId of erasedFactIds) {
          const victims = findSuperseded.all(scopeId, erasedId);
          if (!victims.length) continue;
          const survivorId = findSurvivorSuperseder(erasedId);
          for (const v of victims) {
            if (survivorId) {
              repointStmt.run(survivorId, t, scopeId, v.id);
            } else {
              reactivateStmt.run(t, scopeId, v.id);
              reactivatedFactIds.push(v.id);
            }
          }
        }
      }

      // Cascade-revoke kg_entity_relations that reference the revoked sourceId.
      const relRows = this.db.prepare('SELECT id, payload_cipher FROM kg_entity_relations WHERE scope_id = ? AND retracted_at IS NULL')
        .all(scopeId);
      const retractedRelationIds = [];
      const updatedRelationIds = [];
      for (const rr of relRows) {
        const rp = JSON.parse(this.dec(scopeId, rr.id, rr.payload_cipher));
        const srcIds = Array.isArray(rp.sourceIds) ? rp.sourceIds : [];
        if (!srcIds.includes(cleanSourceId)) continue;
        const remaining = srcIds.filter((s) => s !== cleanSourceId);
        if (remaining.length === 0) {
          rp.sourceIds = [];
          this.db.prepare('UPDATE kg_entity_relations SET retracted_at = ?, payload_cipher = ?, updated_at = ? WHERE scope_id = ? AND id = ?')
            .run(t, this.enc(scopeId, rr.id, JSON.stringify(rp)), t, scopeId, rr.id);
          retractedRelationIds.push(rr.id);
        } else {
          rp.sourceIds = remaining;
          this.db.prepare('UPDATE kg_entity_relations SET payload_cipher = ?, updated_at = ? WHERE scope_id = ? AND id = ?')
            .run(this.enc(scopeId, rr.id, JSON.stringify(rp)), t, scopeId, rr.id);
          updatedRelationIds.push(rr.id);
        }
      }

      this.audit(scopeId, principalId || null, 'fact.extended.erase_by_source', this.ik(`sr:${cleanSourceId}`), {
        erased: erasedFactIds.length,
        updated: updatedFactIds.length,
        reactivated: reactivatedFactIds.length,
        retractedRelations: retractedRelationIds.length,
        updatedRelations: updatedRelationIds.length,
      });

      return {
        erased: erasedFactIds.length,
        erasedFactIds,
        updated: updatedFactIds.length,
        updatedFactIds,
        reactivated: reactivatedFactIds.length,
        reactivatedFactIds,
        retractedRelations: retractedRelationIds.length,
        retractedRelationIds,
      };
    });
  },

  eraseFactsBySourceRef(scopeIdOrArgs, sourceIdArg, opts = {}) {
    return this.eraseExtendedFactsBySource(scopeIdOrArgs, sourceIdArg, opts);
  },
};
