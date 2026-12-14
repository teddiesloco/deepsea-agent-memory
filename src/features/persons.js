// Living per-person profiles, built only with consent.
// personKey is stored only as an index HMAC; the profile, display name, consent reference and root key are all AES-256-GCM encrypted.
import { assertPure } from '../purity_gate.js';
import { invalid, plainError } from '../errors.js';
import { randomId } from '../crypto.js';
import { escapeXml, fold } from '../text.js';
import { ymd } from '../time_window.js';
import { checkText } from '../util.js';

export const PERSON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS person_consent (
  scope_id TEXT NOT NULL,
  person_key_hmac TEXT NOT NULL,
  person_key_cipher TEXT NOT NULL,
  consent TEXT NOT NULL CHECK (consent IN ('owner','staff','consented','none','unset')),
  consent_ref_cipher TEXT,
  display_name_cipher TEXT,
  refreshed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, person_key_hmac)
);
CREATE TABLE IF NOT EXISTS person_evidence (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  person_key_hmac TEXT NOT NULL,
  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('turn','source')),
  ref_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS person_evidence_person ON person_evidence (scope_id, person_key_hmac, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS person_evidence_ref ON person_evidence (scope_id, person_key_hmac, ref_kind, ref_id);
CREATE TABLE IF NOT EXISTS person_profiles (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  person_key_hmac TEXT NOT NULL,
  version INTEGER NOT NULL,
  profile_cipher TEXT NOT NULL,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  needs_rebuild INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS person_profiles_ver ON person_profiles (scope_id, person_key_hmac, version DESC);
`;

export const PERSON_CONSENTS = Object.freeze(['owner', 'staff', 'consented', 'none']);
export const PERSON_PROFILE_POLICIES = Object.freeze(['off', 'consent', 'all']);
const CONSENTED = Object.freeze(['owner', 'staff', 'consented']);
export const PERSON_PROFILE_TASK = 'person_profile';

const ensuredDbs = new WeakSet();
const PERSON_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_PERSON_KEYS = 20;
const MAX_EVIDENCE = 40;
const MAX_ISLAND_ITEMS = 5;
const MAX_TEXT_CHARS = 1500;
const MAX_SECTIONS = 10;
const MAX_ITEMS_PER_SECTION = 12;
const MAX_ITEM_CHARS = 500;
const KEEP_VERSIONS = 10;
const DEFAULT_CARD_CHARS = 600;
const E_FORBIDDEN = 'E-media-person-memory-001';
const E_INVALID = 'E-media-person-memory-002';
const E_NOT_FOUND = 'E-media-person-memory-006';

const BRANCH_TITLES = Object.freeze({
  preference: 'Preferences',
  directive: 'Directives',
  correction: 'Corrections',
  context: 'Context',
});
const FACT_TITLE = 'Recorded information';
/** `unset` is an internal detail (no decision yet); only the four spec values are exposed externally. */
const publicConsent = (consent) => (consent === 'unset' ? 'none' : consent);

const badField = (field, message) => invalid(message || `${field} is invalid`, { field, code: E_INVALID });
const notFound = () => plainError('NOT_FOUND', 'person profile not found in this scope', { code: E_NOT_FOUND });

export function checkPersonKey(value, field = 'personKey') {
  if (typeof value !== 'string' || !PERSON_KEY_RE.test(value)) {
    throw badField(field, `${field} must match [A-Za-z0-9._:-]{1,128}`);
  }
  return value;
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Profile output filter: each item needs ≥1 recordId from the submitted evidence set. */
function sanitizeSections(rawSections, allowedIds) {
  const sections = [];
  if (!Array.isArray(rawSections)) return sections;
  for (const rawSection of rawSections.slice(0, MAX_SECTIONS)) {
    if (!rawSection || typeof rawSection !== 'object' || !Array.isArray(rawSection.items)) continue;
    const title = typeof rawSection.title === 'string' && rawSection.title.trim() ? cut(rawSection.title.trim(), 80) : 'Other';
    const seen = new Set();
    const items = [];
    for (const rawItem of rawSection.items) {
      if (items.length >= MAX_ITEMS_PER_SECTION) break;
      if (!rawItem || typeof rawItem.text !== 'string' || !Array.isArray(rawItem.recordIds)) continue;
      const text = cut(rawItem.text.trim(), MAX_ITEM_CHARS);
      if (!text || seen.has(text)) continue;
      const recordIds = [...new Set(rawItem.recordIds.filter((id) => typeof id === 'string' && allowedIds.has(id)))];
      if (!recordIds.length) continue;
      try {
        assertPure(text);
      } catch {
        continue;
      }
      seen.add(text);
      items.push({ text, recordIds });
    }
    if (items.length) sections.push({ title, items });
  }
  return sections;
}

/** Deterministic profile: copies linked facts/lessons verbatim, no inference. */
function deterministicSections(evidenceItems) {
  const byTitle = new Map();
  for (const it of evidenceItems) {
    let title = null;
    if (it.kind === 'fact') title = FACT_TITLE;
    else if (it.kind === 'lesson') title = BRANCH_TITLES[it.branch] || BRANCH_TITLES.context;
    if (!title) continue;
    if (!byTitle.has(title)) byTitle.set(title, []);
    byTitle.get(title).push({ text: it.text, recordIds: [it.recordId] });
  }
  return [...byTitle].map(([title, items]) => ({ title, items }));
}

function cardText(name, version, sections, maxChars) {
  const open = `<person-profile name="${escapeXml(name)}" version="${version}">`;
  const close = '</person-profile>\n';
  const room = maxChars - open.length - close.length;
  const body = sections.map((s) => `${s.title}: ${s.items.map((i) => i.text).join('; ')}`).join(' | ');
  if (room < 24 || !body) return null;
  let keep = Math.min(body.length, room);
  let escaped = escapeXml(cut(body, keep));
  while (escaped.length > room && keep > 1) {
    keep = Math.floor(keep * 0.9);
    escaped = escapeXml(cut(body, keep));
  }
  return `${open}${escaped}${close}`;
}

export const personMethods = {
  /** Effective policy: per-scope setting (if any) > engine option > `consent`. */
  effectivePersonPolicy(scopeId) {
    const policy = this.scopeSetting(scopeId, 'personProfiles');
    return PERSON_PROFILE_POLICIES.includes(policy) ? policy : 'consent';
  },

  /** Whether a profile of a person with consent state `consent` may be built/read under policy `policy`. */
  personGateOpen(policy, consent) {
    if (policy === 'off') return false;
    return policy === 'all' ? consent !== 'none' : CONSENTED.includes(consent);
  },

  assertPersonOwner(principalId, scopeId, session) {
    if (typeof principalId !== 'string' || !principalId) throw plainError('UNAUTHORIZED', 'principal is required');
    this.checkScopeId(scopeId);
    if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'only the owner can manage person profiles', { code: E_FORBIDDEN, scopeId });
    }
    this.acl(principalId, scopeId, 'admin');
    this.assertSharedWrite(principalId, session);
  },

  ensurePersonSchema() {
    if (ensuredDbs.has(this.db)) return;
    this.db.exec(PERSON_SCHEMA_SQL);
    ensuredDbs.add(this.db);
  },

  personHmac(scopeId, personKey) {
    return this.ik(`person:${scopeId}:${personKey}`);
  },

  /** Normalizes the personKeys list (≤20, each key well-formed); returns the de-duplicated array. */
  checkPersonKeys(personKeys) {
    if (personKeys === undefined || personKeys === null) return [];
    if (!Array.isArray(personKeys)) throw badField('personKeys', 'personKeys must be an array');
    if (personKeys.length > MAX_PERSON_KEYS) throw badField('personKeys', `personKeys accepts at most ${MAX_PERSON_KEYS} keys`);
    return [...new Set(personKeys.map((k) => checkPersonKey(k, 'personKeys')))];
  },

  /** Records the person → turn/source evidence link. Called inside the transaction of whoever writes the source. */
  linkPersonEvidence(scopeId, personKeys, refKind, refId) {
    const t = this.now();
    const upsert = this.db.prepare(`INSERT INTO person_evidence (id, scope_id, person_key_hmac, ref_kind, ref_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_id, person_key_hmac, ref_kind, ref_id) DO UPDATE SET created_at = excluded.created_at`);
    const remember = this.db.prepare(`INSERT INTO person_consent (scope_id, person_key_hmac, person_key_cipher, consent, updated_at)
      VALUES (?, ?, ?, 'unset', ?) ON CONFLICT (scope_id, person_key_hmac) DO NOTHING`);
    for (const key of personKeys) {
      const hmac = this.personHmac(scopeId, key);
      remember.run(scopeId, hmac, this.enc(scopeId, `${hmac}:key`, key), t);
      upsert.run(randomId('pev'), scopeId, hmac, refKind, refId, t);
    }
  },

  /** Source revoked: profiles citing that source must be rebuilt in the next maintenance pass. */
  markPersonProfilesStale(scopeId, sourceId) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_profiles'").get()) return 0;
    return this.db.prepare(`UPDATE person_profiles SET needs_rebuild = 1
      WHERE scope_id = ? AND needs_rebuild = 0
        AND EXISTS (SELECT 1 FROM json_each(person_profiles.source_refs_json) WHERE value = ?)`).run(scopeId, sourceId).changes;
  },

  /** Owner only. `none` deletes every profile version within the same transaction. */
  setPersonConsent({ scopeId, principalId, session, personKey, consent, consentRef, displayName } = {}) {
    this.assertPersonOwner(principalId, scopeId, session);
    checkPersonKey(personKey);
    if (!PERSON_CONSENTS.includes(consent)) throw badField('consent', `consent must be one of ${PERSON_CONSENTS.join(', ')}`);
    let cleanRef = null;
    if (consentRef !== undefined && consentRef !== null) {
      if (typeof consentRef !== 'string' || consentRef.length > 500) throw badField('consentRef');
      cleanRef = consentRef.trim() || null;
    }
    if (consent === 'consented' && !cleanRef) throw badField('consentRef', 'consentRef is required when consent is consented');
    let cleanName;
    if (displayName !== undefined && displayName !== null) {
      cleanName = checkText(displayName, 'displayName', 120).trim();
    }
    this.ensurePersonSchema();
    const hmac = this.personHmac(scopeId, personKey);
    return this.tx(() => {
      const prev = this.db.prepare('SELECT * FROM person_consent WHERE scope_id = ? AND person_key_hmac = ?').get(scopeId, hmac);
      const t = this.now();
      const refCipher = consent === 'none' || !cleanRef ? null : this.enc(scopeId, `${hmac}:ref`, cleanRef);
      let nameCipher = prev?.display_name_cipher ?? null;
      if (consent === 'none') nameCipher = null;
      else if (cleanName !== undefined) nameCipher = this.enc(scopeId, `${hmac}:name`, cleanName);
      this.db.prepare(`INSERT INTO person_consent
        (scope_id, person_key_hmac, person_key_cipher, consent, consent_ref_cipher, display_name_cipher, refreshed_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT (scope_id, person_key_hmac) DO UPDATE SET consent = excluded.consent, consent_ref_cipher = excluded.consent_ref_cipher,
          display_name_cipher = excluded.display_name_cipher, updated_at = excluded.updated_at,
          refreshed_at = CASE WHEN excluded.consent = 'none' THEN NULL ELSE person_consent.refreshed_at END`)
        .run(scopeId, hmac, this.enc(scopeId, `${hmac}:key`, personKey), consent, refCipher, nameCipher, t);
      let profilesDeleted = 0;
      if (consent === 'none') {
        profilesDeleted = this.db.prepare('DELETE FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ?').run(scopeId, hmac).changes;
      }
      this.audit(scopeId, principalId, 'person.consent', `person:${hmac.slice(0, 16)}`, {
        from: prev?.consent ?? 'unset', to: consent, hasConsentRef: Boolean(refCipher), profilesDeleted,
      });
      return {
        personKey,
        consent,
        displayName: nameCipher ? this.dec(scopeId, `${hmac}:name`, nameCipher) : null,
        updatedAt: t,
        profilesDeleted,
      };
    });
  },

  /** Latest profile. None, or consent `none` → 404 E-media-person-memory-006. */
  getPersonProfile({ scopeId, principalId, personKey } = {}) {
    this.acl(principalId, scopeId, 'rw');
    checkPersonKey(personKey);
    this.ensurePersonSchema();
    const hmac = this.personHmac(scopeId, personKey);
    const consent = this.db.prepare('SELECT * FROM person_consent WHERE scope_id = ? AND person_key_hmac = ?').get(scopeId, hmac);
    if (!consent || !this.personGateOpen(this.effectivePersonPolicy(scopeId), consent.consent)) throw notFound();
    const row = this.db.prepare('SELECT * FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ? AND needs_rebuild = 0 ORDER BY version DESC LIMIT 1').get(scopeId, hmac);
    if (!row) throw notFound();
    const profile = JSON.parse(this.dec(scopeId, row.id, row.profile_cipher));
    return {
      personKey,
      displayName: consent.display_name_cipher ? this.dec(scopeId, `${hmac}:name`, consent.display_name_cipher) : null,
      consent: publicConsent(consent.consent),
      version: row.version,
      updatedAt: row.created_at,
      sections: profile.sections,
    };
  },

  /** List of people with a consent decision, without profile content. */
  listPersons({ scopeId, principalId } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.ensurePersonSchema();
    const rows = this.db.prepare(`SELECT c.person_key_hmac, c.person_key_cipher, c.display_name_cipher, c.consent, c.updated_at,
        (SELECT MAX(p.version) FROM person_profiles p WHERE p.scope_id = c.scope_id AND p.person_key_hmac = c.person_key_hmac AND p.needs_rebuild = 0) AS profile_version
      FROM person_consent c WHERE c.scope_id = ? ORDER BY c.updated_at DESC, c.person_key_hmac ASC LIMIT 2000`).all(scopeId);
    return {
      items: rows.map((r) => ({
        personKey: this.dec(scopeId, `${r.person_key_hmac}:key`, r.person_key_cipher),
        displayName: r.display_name_cipher ? this.dec(scopeId, `${r.person_key_hmac}:name`, r.display_name_cipher) : null,
        consent: publicConsent(r.consent),
        profileVersion: r.profile_version ?? null,
        updatedAt: r.updated_at,
      })),
    };
  },

  /** Condensed profile card for recall/ask; null (silent) if there is no profile or the caller lacks permission. */
  personProfileCard({ scopeId, principalId, personKey } = {}) {
    if (personKey === undefined || personKey === null || personKey === '') return null;
    checkPersonKey(personKey);
    let profile;
    try {
      profile = this.getPersonProfile({ scopeId, principalId, personKey });
    } catch (err) {
      if (err?.errorName === 'NOT_FOUND' || err?.code === 'E-deepsea-memory-js-004') return null;
      throw err;
    }
    const text = cardText(profile.displayName || personKey, profile.version, profile.sections, this.personCardChars ?? DEFAULT_CARD_CHARS);
    return text ? { text, personKey, version: profile.version } : null;
  },

  /** Gathers at most 40 pieces of evidence: turns/sources tied to the person, plus related facts/lessons. Synchronous, holds no transaction. */
  gatherPersonEvidence(scopeId, hmac, displayName) {
    const items = [];
    const sourceOf = new Map();
    const facts = [];
    const linked = new Set(this.db.prepare(`SELECT e.ref_id FROM person_evidence e
      JOIN sources s ON s.scope_id = e.scope_id AND s.source_id = e.ref_id AND s.retracted_at IS NULL
        AND (s.channel_type IS NULL OR s.channel_type != 'private')
      WHERE e.scope_id = ? AND e.person_key_hmac = ? AND e.ref_kind = 'source'`).all(scopeId, hmac).map((r) => r.ref_id));
    if (displayName && linked.size) {
      // Only extended facts whose sourceRefs point to sources linked to this person (plain facts have no source so they cannot be attributed to anyone).
      const subjectKey = this.ik(`vfs:${fold(displayName).replace(/\s+/g, ' ').trim()}`);
      const rows = this.db.prepare(`SELECT id, payload_cipher, authority_rank, observed_at FROM versioned_facts
        WHERE scope_id = ? AND subject_key = ? AND status = 'active' AND retracted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY observed_at DESC, id DESC LIMIT 50`).all(scopeId, subjectKey, this.now());
      for (const r of rows) {
        if (facts.length >= MAX_ISLAND_ITEMS) break;
        const p = JSON.parse(this.dec(scopeId, r.id, r.payload_cipher));
        const refs = Array.isArray(p.sourceRefs) ? p.sourceRefs : [];
        if (!refs.some((id) => linked.has(id))) continue;
        const recordId = `fact:${r.id}`;
        facts.push({
          recordId,
          kind: 'fact',
          text: cut(`${p.subject} — ${p.predicate}: ${p.value}`, MAX_TEXT_CHARS),
          eventDate: ymd(r.observed_at, this.tzHours),
          authority: r.authority_rank,
          source: null,
        });
        sourceOf.set(recordId, refs);
      }
    }
    const lessons = [];
    const lessonRows = this.db.prepare(`SELECT l.id, l.lesson_id, l.branch, l.revision, l.text_cipher, l.source_ids, je.value AS linked_source
      FROM deepsea_lessons l, json_each(l.source_ids) je
      JOIN person_evidence e ON e.scope_id = l.scope_id AND e.person_key_hmac = ? AND e.ref_kind = 'source' AND e.ref_id = je.value
      JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
        AND (s.channel_type IS NULL OR s.channel_type != 'private')
      WHERE l.scope_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL
      GROUP BY l.id ORDER BY l.created_at DESC, l.id DESC LIMIT ?`).all(hmac, scopeId, MAX_ISLAND_ITEMS);
    for (const r of lessonRows) {
      const recordId = `lesson:${r.lesson_id}`;
      lessons.push({
        recordId,
        kind: 'lesson',
        branch: r.branch,
        text: cut(this.dec(scopeId, r.id, r.text_cipher), MAX_TEXT_CHARS),
        eventDate: null,
        authority: 2,
        source: { sourceId: r.linked_source, revision: r.revision },
      });
      sourceOf.set(recordId, JSON.parse(r.source_ids));
    }

    const cap = MAX_EVIDENCE - facts.length - lessons.length;
    const refs = this.db.prepare(`SELECT ref_kind, ref_id FROM person_evidence WHERE scope_id = ? AND person_key_hmac = ?
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(scopeId, hmac, MAX_EVIDENCE * 3);
    for (const ref of refs) {
      if (items.length >= cap) break;
      if (ref.ref_kind === 'turn') {
        const row = this.db.prepare('SELECT turn_cipher, created_at FROM distill_turns WHERE scope_id = ? AND id = ?').get(scopeId, ref.ref_id);
        if (!row) continue;
        const turn = JSON.parse(this.dec(scopeId, ref.ref_id, row.turn_cipher));
        items.push({
          recordId: `turn:${ref.ref_id}`,
          kind: 'turn',
          text: cut(String(turn.userText ?? ''), MAX_TEXT_CHARS),
          eventDate: ymd(row.created_at, this.tzHours),
          authority: 2,
          source: null,
        });
      } else {
        const src = this.db.prepare(`SELECT revision, trust_level FROM sources WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL
          AND (channel_type IS NULL OR channel_type != 'private')`).get(scopeId, ref.ref_id);
        if (!src) continue;
        const recs = this.db.prepare(`SELECT id, text_cipher, event_date FROM memory_records
          WHERE scope_id = ? AND source_id = ? AND superseded_at IS NULL AND retracted_at IS NULL ORDER BY ordinal LIMIT 40`).all(scopeId, ref.ref_id);
        if (!recs.length) continue;
        const recordId = `source:${ref.ref_id}`;
        items.push({
          recordId,
          kind: 'source',
          text: cut(recs.map((r) => this.dec(scopeId, r.id, r.text_cipher)).join('\n'), MAX_TEXT_CHARS),
          eventDate: recs[0].event_date ? ymd(recs[0].event_date, this.tzHours) : null,
          authority: src.trust_level,
          source: { sourceId: ref.ref_id, revision: src.revision },
        });
        sourceOf.set(recordId, [ref.ref_id]);
      }
    }
    return { evidenceItems: [...items, ...facts, ...lessons], sourceOf };
  },

  /** Builds/updates the profile of people with new evidence. Sequential, holds no transaction across await. */
  async refreshPersonProfiles({ scopeId, principalId, maxPersons = 5 } = {}) {
    this.acl(principalId, scopeId, 'rw');
    this.ensurePersonSchema();
    const policy = this.effectivePersonPolicy(scopeId);
    if (policy === 'off') return { ok: true, status: 'skipped', reason: 'policy_off', persons: [] };
    const limit = Math.min(20, Math.max(1, Math.trunc(Number(maxPersons)) || 5));
    const gate = policy === 'all' ? "c.consent != 'none'" : "c.consent IN ('owner','staff','consented')";
    const due = this.db.prepare(`SELECT c.* FROM person_consent c WHERE c.scope_id = ? AND ${gate} AND (
        EXISTS (SELECT 1 FROM person_profiles p WHERE p.scope_id = c.scope_id AND p.person_key_hmac = c.person_key_hmac AND p.needs_rebuild = 1)
        OR EXISTS (SELECT 1 FROM person_evidence e WHERE e.scope_id = c.scope_id AND e.person_key_hmac = c.person_key_hmac
          AND e.created_at > COALESCE(c.refreshed_at, 0)))
      ORDER BY COALESCE(c.refreshed_at, 0) ASC, c.updated_at ASC, c.person_key_hmac ASC LIMIT ?`).all(scopeId, limit);
    const results = [];
    for (const row of due) {
      const personKey = this.dec(scopeId, `${row.person_key_hmac}:key`, row.person_key_cipher);
      try {
        results.push({ personKey, ...(await this.refreshOnePerson(scopeId, principalId, row, personKey)) });
      } catch (err) {
        results.push({ personKey, ok: false, error: err?.message ?? String(err) });
      }
    }
    return {
      ok: results.every((r) => r.ok),
      status: results.length ? 'refreshed' : 'skipped',
      reason: results.length ? undefined : 'no_stale_persons',
      persons: results,
    };
  },

  async refreshOnePerson(scopeId, principalId, row, personKey) {
    const hmac = row.person_key_hmac;
    const startedAt = this.now();
    const displayName = row.display_name_cipher ? this.dec(scopeId, `${hmac}:name`, row.display_name_cipher) : null;
    const { evidenceItems, sourceOf } = this.gatherPersonEvidence(scopeId, hmac, displayName);
    const allowedIds = new Set(evidenceItems.map((it) => it.recordId));
    let sections = [];
    let model = null;
    if (evidenceItems.length) {
      if (this.reflector && typeof this.reflector.synthesize === 'function') {
        let out;
        try {
          out = await this.reflector.synthesize({
            task: PERSON_PROFILE_TASK,
            query: `Person profile: ${displayName || personKey}`,
            evidenceItems,
            existingModel: null,
          });
        } catch (err) {
          return { ok: false, error: err?.message ?? String(err) };
        }
        sections = sanitizeSections(out?.sections, allowedIds);
        model = typeof out?.model === 'string' ? out.model : null;
      } else {
        sections = sanitizeSections(deterministicSections(evidenceItems), allowedIds);
      }
    }
    const cited = new Set();
    for (const s of sections) for (const i of s.items) for (const id of i.recordIds) cited.add(id);
    const sourceRefs = [...new Set([...cited].flatMap((id) => sourceOf.get(id) ?? []))];

    return this.tx(() => {
      const live = this.db.prepare('SELECT consent FROM person_consent WHERE scope_id = ? AND person_key_hmac = ?').get(scopeId, hmac);
      if (!live || !this.personGateOpen(this.effectivePersonPolicy(scopeId), live.consent)) return { ok: true, status: 'skipped', reason: 'consent_none' };
      const t = this.now();
      const latest = this.db.prepare('SELECT version FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ? ORDER BY version DESC LIMIT 1')
        .get(scopeId, hmac);
      const markDone = () => this.db.prepare('UPDATE person_consent SET refreshed_at = ? WHERE scope_id = ? AND person_key_hmac = ?').run(startedAt, scopeId, hmac);
      if (!sections.length) {
        this.db.prepare('DELETE FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ? AND needs_rebuild = 1').run(scopeId, hmac);
        markDone();
        const kept = this.db.prepare('SELECT MAX(version) AS v FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ?').get(scopeId, hmac).v;
        return { ok: true, status: 'empty', version: kept ?? null };
      }
      const stale = sourceRefs.some((sid) => !this.db.prepare('SELECT 1 FROM sources WHERE scope_id = ? AND source_id = ? AND retracted_at IS NULL').get(scopeId, sid));
      const version = (latest?.version ?? 0) + 1;
      const id = randomId('ppf');
      this.db.prepare(`INSERT INTO person_profiles (id, scope_id, person_key_hmac, version, profile_cipher, source_refs_json, needs_rebuild, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, scopeId, hmac, version, this.enc(scopeId, id, JSON.stringify({ sections })), JSON.stringify(sourceRefs), stale ? 1 : 0, t);
      if (!stale) {
        this.db.prepare('DELETE FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ? AND needs_rebuild = 1 AND version < ?').run(scopeId, hmac, version);
      }
      this.db.prepare('DELETE FROM person_profiles WHERE scope_id = ? AND person_key_hmac = ? AND version <= ?').run(scopeId, hmac, version - KEEP_VERSIONS);
      markDone();
      this.audit(scopeId, principalId, 'person.profile_refresh', `person:${hmac.slice(0, 16)}`, { version, items: cited.size, model, evidence: evidenceItems.length });
      return { ok: true, status: 'saved', version, items: sections.reduce((n, s) => n + s.items.length, 0) };
    });
  },

  /** Owner only: deletes every profile version in the scope (use after turning the policy off). */
  purgePersonProfiles({ scopeId, principalId, session } = {}) {
    this.assertPersonOwner(principalId, scopeId, session);
    this.ensurePersonSchema();
    return this.tx(() => {
      const deleted = this.db.prepare('DELETE FROM person_profiles WHERE scope_id = ?').run(scopeId).changes;
      this.db.prepare('UPDATE person_consent SET refreshed_at = NULL WHERE scope_id = ?').run(scopeId);
      this.audit(scopeId, principalId, 'person.purge', null, { deleted });
      return { scopeId, deleted };
    });
  },
};
