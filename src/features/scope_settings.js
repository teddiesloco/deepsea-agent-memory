// Per-scope settings set by the owner, overriding install-level defaults (engine option/env). Effective value = scope override ?? install default.
// SCOPE_SETTING_KEYS is the single list of valid keys: type 'boolean' or an array of allowed values.
import { invalid, plainError } from '../errors.js';
import { MEDIA_ERRORS } from './media.js';
import { PERSON_PROFILE_POLICIES } from './persons.js';

export const SCOPE_SETTING_KEYS = Object.freeze({
  mediaEnabled: 'boolean',
  mediaStoreRaw: 'boolean',
  personProfiles: PERSON_PROFILE_POLICIES,
});

const ensuredDbs = new WeakSet();

export const SETTINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scope_settings (
  scope_id TEXT PRIMARY KEY, settings_cipher TEXT NOT NULL, updated_at INTEGER NOT NULL);
`;

const badSetting = (key, message) => invalid(message, { field: `patch.${key}`, code: MEDIA_ERRORS.invalid });

function checkSettingValue(key, value) {
  const type = SCOPE_SETTING_KEYS[key];
  if (Array.isArray(type)) {
    if (!type.includes(value)) throw badSetting(key, `${key} must be one of ${type.join(', ')}`);
  } else if (type === 'boolean' && typeof value !== 'boolean') {
    throw badSetting(key, `${key} must be true or false`);
  }
}

export const scopeSettingsMethods = {
  ensureScopeSettingsSchema() {
    if (ensuredDbs.has(this.db)) return;
    this.db.exec(SETTINGS_SCHEMA_SQL);
    ensuredDbs.add(this.db);
  },

  /** Install-level default for each key; other slices add their own keys here together with SCOPE_SETTING_KEYS. */
  scopeSettingDefaults() {
    return {
      mediaEnabled: this.mediaCfg.enabled,
      mediaStoreRaw: this.mediaCfg.storeRaw,
      personProfiles: this.personProfilePolicy ?? 'consent',
    };
  },

  /** Only the part the owner has overridden for the scope (empty if none). */
  scopeSettingOverrides(scopeId) {
    this.ensureScopeSettingsSchema();
    const row = this.db.prepare('SELECT settings_cipher FROM scope_settings WHERE scope_id = ?').get(scopeId);
    return row ? JSON.parse(this.dec(scopeId, scopeId, row.settings_cipher)) : {};
  },

  effectiveScopeSettings(scopeId) {
    return { ...this.scopeSettingDefaults(), ...this.scopeSettingOverrides(scopeId) };
  },

  scopeSetting(scopeId, key) {
    return this.effectiveScopeSettings(scopeId)[key];
  },

  getScopeSettings({ scopeId, principalId } = {}) {
    this.mediaAcl(principalId, scopeId, 'r');
    return {
      scopeId,
      settings: this.scopeSettingOverrides(scopeId),
      effective: this.effectiveScopeSettings(scopeId),
      defaults: this.scopeSettingDefaults(),
    };
  },

  /** Owner only. `patch` is merged into the existing override; a null value removes that key's override (back to default). */
  setScopeSettings({ scopeId, principalId, session, patch } = {}) {
    this.mediaAcl(principalId, scopeId, 'r');
    if (!this.isOwner(principalId)) {
      throw plainError('ADMIN_REQUIRED', 'only the owner can change scope settings', { scopeId, code: MEDIA_ERRORS.forbidden });
    }
    this.assertSharedWrite(principalId, session);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
      throw invalid('patch must be a non-empty object', { field: 'patch', code: MEDIA_ERRORS.invalid });
    }
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(SCOPE_SETTING_KEYS, key)) throw badSetting(key, `unknown scope setting: ${key}`);
      if (value !== null) checkSettingValue(key, value);
    }
    return this.tx(() => {
      const before = this.effectiveScopeSettings(scopeId);
      const next = { ...this.scopeSettingOverrides(scopeId) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      this.db.prepare(`INSERT INTO scope_settings (scope_id, settings_cipher, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(scope_id) DO UPDATE SET settings_cipher = excluded.settings_cipher, updated_at = excluded.updated_at`)
        .run(scopeId, this.enc(scopeId, scopeId, JSON.stringify(next)), this.now());
      this.audit(scopeId, principalId, 'scope.settings', null, { patch });
      // Turning off raw-byte retention means retained bytes must be erased at the same time, never silently left behind.
      const after = this.effectiveScopeSettings(scopeId);
      if (before.mediaStoreRaw && !after.mediaStoreRaw) this.purgeMediaRaw({ scopeId, principalId });
      // Turning media off means pending/in-progress jobs must not keep holding bytes: erase bytes + payload, mark failed E-media-person-memory-007.
      if (before.mediaEnabled && !after.mediaEnabled) this.failPendingMedia(scopeId);
      return this.getScopeSettings({ scopeId, principalId });
    });
  },
};
