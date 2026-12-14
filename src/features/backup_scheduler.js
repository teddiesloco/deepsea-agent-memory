// Encrypted multi-target scope backup scheduler (local disk with retention rotation + HTTP target)
// plus SHA-256 + AES-256-GCM integrity verification and non-destructive dry-run restore planning.
import { mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomId, safeEqual, sha256 } from '../crypto.js';
import { invalid, memoryError, plainError } from '../errors.js';

export const BACKUP_FORMAT = 'deepsea-backup-v2';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_KEEP_LAST = 10_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_BUNDLE_BYTES = 10 * 1024 * 1024;

let diskSequence = 0;

function redactBackupError(message, secrets = []) {
  let out = String(message ?? 'network error');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
      const enc = encodeURIComponent(s);
      if (enc && enc !== s) out = out.split(enc).join('[REDACTED]');
    }
  }
  out = out.replace(/\bhttps?:\/\/[^\s'"<>]+/gi, '[REDACTED_URL]');
  out = out.replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/([?&][^=\s&]+=)[^&\s'"]+/g, '$1[REDACTED]');
  return out;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scopeFileTag(scopeId) {
  const safePrefix = scopeId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'scope';
  const hashSuffix = sha256(scopeId).slice(0, 8);
  return `${safePrefix}-${hashSuffix}`;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

/** Deterministic SHA-256 over the outer backup envelope fields + ciphertext (zero plaintext). */
export function computeBundleSha256(envelope) {
  const canonical = JSON.stringify({
    format: envelope.format,
    bundleId: envelope.bundleId,
    scopeId: envelope.scopeId,
    createdAt: envelope.createdAt,
    counts: {
      records: envelope.counts.records,
      facts: envelope.counts.facts,
      lessons: envelope.counts.lessons,
      vaultNodes: envelope.counts.vaultNodes,
      vaultRecords: envelope.counts.vaultRecords,
      policies: envelope.counts.policies,
    },
    cipher: envelope.cipher,
  });
  return sha256(canonical);
}

function computeSnapshotCounts(payload) {
  const decisionPolicies = Array.isArray(payload?.policies?.decisionPolicies) ? payload.policies.decisionPolicies.length : 0;
  const scopePolicy = payload?.policies?.scopePolicy ? 1 : 0;
  return {
    records: Array.isArray(payload?.records) ? payload.records.length : 0,
    facts: Array.isArray(payload?.facts) ? payload.facts.length : 0,
    lessons: Array.isArray(payload?.lessons) ? payload.lessons.length : 0,
    vaultNodes: Array.isArray(payload?.vaultNodes) ? payload.vaultNodes.length : 0,
    vaultRecords: Array.isArray(payload?.vaultRecords) ? payload.vaultRecords.length : 0,
    policies: decisionPolicies + scopePolicy,
  };
}

function verifyAndDecryptBundle(engine, scopeId, bundle) {
  if (!isPlainObject(bundle)) {
    throw invalid('backup bundle must be an object', { code: 'INVALID_BUNDLE' });
  }
  if (bundle.format !== BACKUP_FORMAT) {
    throw invalid(`unsupported backup bundle format; expected '${BACKUP_FORMAT}'`, {
      code: 'UNSUPPORTED_FORMAT',
      format: bundle.format ?? null,
    });
  }
  if (typeof bundle.bundleId !== 'string' || !bundle.bundleId.trim()) {
    throw invalid('backup bundle missing bundleId', { code: 'INVALID_BUNDLE' });
  }
  if (typeof bundle.scopeId !== 'string' || !bundle.scopeId.trim()) {
    throw invalid('backup bundle missing scopeId', { code: 'INVALID_BUNDLE' });
  }
  if (bundle.scopeId !== scopeId) {
    throw memoryError(4, 'backup bundle scope mismatch', {
      code: 'BACKUP_SCOPE_MISMATCH',
      expectedScopeId: scopeId,
      bundleScopeId: bundle.scopeId,
    });
  }
  if (typeof bundle.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(bundle.sha256)) {
    throw invalid('backup bundle missing valid sha256 digest', { code: 'INVALID_BUNDLE' });
  }
  if (typeof bundle.cipher !== 'string' || !bundle.cipher.startsWith('v1:')) {
    throw invalid('backup bundle missing valid ciphertext envelope', { code: 'INVALID_BUNDLE' });
  }
  if (!isPlainObject(bundle.counts)) {
    throw invalid('backup bundle missing counts', { code: 'INVALID_BUNDLE' });
  }
  if (typeof bundle.createdAt !== 'number' || !Number.isFinite(bundle.createdAt)) {
    throw invalid('backup bundle missing valid createdAt timestamp', { code: 'INVALID_BUNDLE' });
  }

  // 1. Outer integrity check (detects any tamper to envelope headers, counts, or ciphertext).
  const expectedDigest = computeBundleSha256(bundle);
  if (!safeEqual(bundle.sha256.toLowerCase(), expectedDigest)) {
    throw invalid('backup bundle sha256 integrity check failed', {
      code: 'BACKUP_TAMPERED',
      scopeId,
      bundleId: bundle.bundleId,
    });
  }

  // 2. AES-256-GCM authenticated decryption bound to AAD = `${scopeId}|${bundle.bundleId}`.
  const plaintext = engine.dec(scopeId, bundle.bundleId, bundle.cipher);
  let payload;
  try {
    payload = JSON.parse(plaintext);
  } catch {
    throw invalid('backup bundle payload is corrupted JSON', { code: 'BACKUP_CORRUPTED' });
  }
  if (!isPlainObject(payload)) {
    throw invalid('backup bundle payload must be an object', { code: 'BACKUP_CORRUPTED' });
  }

  // 3. Inner identity & count verification.
  if (payload.scopeId !== scopeId || payload.bundleId !== bundle.bundleId) {
    throw memoryError(4, 'decrypted backup payload identity mismatch', {
      code: 'BACKUP_IDENTITY_MISMATCH',
      expectedScopeId: scopeId,
    });
  }
  const actualCounts = computeSnapshotCounts(payload);
  for (const key of Object.keys(actualCounts)) {
    if (bundle.counts[key] !== actualCounts[key]) {
      throw invalid(`backup bundle count mismatch for '${key}'`, {
        code: 'BACKUP_COUNTS_MISMATCH',
        field: key,
        expected: bundle.counts[key],
        actual: actualCounts[key],
      });
    }
  }

  return { payload, actualCounts };
}

export const backupSchedulerMethods = {
  /**
   * Exports a portable AES-256-GCM encrypted, SHA-256 verified backup bundle for a single scope.
   * Zero plaintext appears anywhere in the returned envelope.
   */
  createEncryptedScopeBundle({ scopeId, principalId, deviceLocal = false, maxBundleBytes } = {}) {
    this.acl(principalId, scopeId, 'admin');
    const resolvedCap = maxBundleBytes === undefined || maxBundleBytes === null
      ? (Number.isInteger(this.cfg?.maxBackupBundleBytes) && this.cfg.maxBackupBundleBytes > 0 ? this.cfg.maxBackupBundleBytes : DEFAULT_MAX_BUNDLE_BYTES)
      : Number(maxBundleBytes);
    if (!Number.isFinite(resolvedCap) || resolvedCap < 256) {
      throw invalid('maxBundleBytes must be a finite number >= 256', { field: 'maxBundleBytes' });
    }
    const maxBytesCap = Math.floor(resolvedCap);

    const scopeRow = this.db.prepare(
      'SELECT scope_id, label, retention_days, policy, created_at, updated_at FROM scopes WHERE scope_id = ?',
    ).get(scopeId);
    const scopePolicyRow = this.db.prepare(
      'SELECT policy, created_at, updated_at FROM scope_policies WHERE scope_id = ?',
    ).get(scopeId);

    const privRecordGuard = deviceLocal
      ? ''
      : " AND (m.channel_type IS NULL OR m.channel_type != 'private') AND (s.id IS NULL OR s.channel_type IS NULL OR s.channel_type != 'private')";
    const recordRows = this.db.prepare(`SELECT m.id, m.source_id, m.revision, m.ordinal, m.text_cipher, m.text_hash,
        m.token_count, m.event_date, m.trust_level, m.channel_type, m.created_at, m.updated_at
      FROM memory_records m
      LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.scope_id = ? AND m.retracted_at IS NULL AND m.superseded_at IS NULL
        AND (s.id IS NULL OR s.retracted_at IS NULL)${privRecordGuard}
      ORDER BY m.created_at ASC, m.id ASC`).all(scopeId);
    const records = recordRows.map((r) => ({
      recordId: r.id,
      sourceId: r.source_id,
      revision: r.revision,
      ordinal: r.ordinal,
      text: this.dec(scopeId, r.id, r.text_cipher),
      textHash: r.text_hash,
      tokenCount: r.token_count,
      eventDate: r.event_date,
      trustLevel: r.trust_level,
      channelType: r.channel_type,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    const factRows = this.db.prepare(`SELECT id, authority_rank, valid_from, valid_until, event_date, status,
        payload_cipher, created_by, created_at, updated_at
      FROM facts
      WHERE scope_id = ? AND retracted_at IS NULL AND status IN ('active', 'disputed')
      ORDER BY created_at ASC, id ASC`).all(scopeId);
    const facts = factRows.map((f) => ({
      factId: f.id,
      payload: JSON.parse(this.dec(scopeId, f.id, f.payload_cipher)),
      authorityRank: f.authority_rank,
      validFrom: f.valid_from,
      validUntil: f.valid_until,
      eventDate: f.event_date,
      status: f.status,
      createdBy: f.created_by,
      createdAt: f.created_at,
      updatedAt: f.updated_at,
    }));

    const lessonPrivGuard = deviceLocal ? '' : `
      AND NOT EXISTS (
        SELECT 1 FROM json_each(l.source_ids) je_priv
        CROSS JOIN sources s_priv ON s_priv.scope_id = l.scope_id AND s_priv.source_id = je_priv.value
        WHERE s_priv.channel_type = 'private'
      )`;
    const lessonRows = this.db.prepare(`SELECT l.id, l.lesson_id, l.branch, l.revision, l.text_cipher,
        l.context_cipher, l.mistake_cipher, l.fix_cipher, l.reason_cipher, l.superseded_by, l.source_ids,
        l.created_at, l.updated_at
      FROM deepsea_lessons l
      WHERE l.scope_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL AND l.superseded_by IS NULL${lessonPrivGuard}
      ORDER BY l.created_at ASC, l.id ASC`).all(scopeId);
    const lessons = lessonRows.map((l) => ({
      id: l.id,
      lessonId: l.lesson_id,
      branch: l.branch,
      revision: l.revision,
      text: this.dec(scopeId, l.id, l.text_cipher),
      context: l.context_cipher ? this.dec(scopeId, `${l.id}:context`, l.context_cipher) : null,
      mistake: l.mistake_cipher ? this.dec(scopeId, `${l.id}:mistake`, l.mistake_cipher) : null,
      fix: l.fix_cipher ? this.dec(scopeId, `${l.id}:fix`, l.fix_cipher) : null,
      reason: l.reason_cipher ? this.dec(scopeId, `${l.id}:reason`, l.reason_cipher) : null,
      supersededBy: l.superseded_by ?? null,
      sourceIds: JSON.parse(l.source_ids || '[]'),
      createdAt: l.created_at,
      updatedAt: l.updated_at,
    }));

    // Enforce branch ACL (branchMode) for vault nodes and records.
    const allVaultNodes = this.db.prepare(
      'SELECT id, branch_id, parent_id, label, created_at, updated_at FROM vault_nodes WHERE scope_id = ? ORDER BY branch_id ASC',
    ).all(scopeId);
    const allowedBranches = new Set();
    const vaultNodes = [];
    for (const vn of allVaultNodes) {
      const mode = typeof this.branchMode === 'function' ? this.branchMode(principalId, scopeId, vn.branch_id) : 'rw';
      if (!mode) continue;
      allowedBranches.add(vn.branch_id);
      vaultNodes.push({
        id: vn.id,
        branchId: vn.branch_id,
        parentId: vn.parent_id,
        label: vn.label,
        createdAt: vn.created_at,
        updatedAt: vn.updated_at,
      });
    }

    const vaultRecordRows = this.db.prepare(
      'SELECT id, branch_id, text_cipher, text_hash, created_by, created_at, updated_at FROM vault_records WHERE scope_id = ? AND archived_at IS NULL ORDER BY created_at ASC, id ASC',
    ).all(scopeId);
    const vaultRecords = [];
    for (const vr of vaultRecordRows) {
      if (!allowedBranches.has(vr.branch_id)) continue;
      vaultRecords.push({
        recordId: vr.id,
        branchId: vr.branch_id,
        text: this.dec(scopeId, vr.id, vr.text_cipher),
        textHash: vr.text_hash,
        createdBy: vr.created_by,
        createdAt: vr.created_at,
        updatedAt: vr.updated_at,
      });
    }

    const decisionPolicies = [];
    if (hasTable(this.db, 'decision_policies')) {
      const polRows = this.db.prepare(
        `SELECT id, policy_key, revision, mode, compiled_hash, spec_cipher, created_by, activated_by, activated_at, created_at, updated_at
         FROM decision_policies WHERE scope_id = ? ORDER BY policy_key ASC, revision ASC`,
      ).all(scopeId);
      for (const p of polRows) {
        decisionPolicies.push({
          policyId: p.id,
          policyKey: p.policy_key,
          revision: p.revision,
          mode: p.mode,
          compiledHash: p.compiled_hash,
          specPayload: JSON.parse(this.dec(scopeId, p.id, p.spec_cipher)),
          createdBy: p.created_by,
          activatedBy: p.activated_by,
          activatedAt: p.activated_at,
          createdAt: p.created_at,
          updatedAt: p.updated_at,
        });
      }
    }

    const scopePolicy = scopePolicyRow
      ? {
        policy: JSON.parse(scopePolicyRow.policy || '{}'),
        createdAt: scopePolicyRow.created_at,
        updatedAt: scopePolicyRow.updated_at,
      }
      : null;

    const bundleId = randomId('bak');
    const createdAt = this.now();
    const snapshot = {
      format: BACKUP_FORMAT,
      bundleId,
      scopeId,
      createdAt,
      scopeVersion: this.scopeVersion(scopeId),
      includesPrivate: Boolean(deviceLocal),
      scope: scopeRow
        ? {
          scopeId: scopeRow.scope_id,
          label: scopeRow.label,
          retentionDays: scopeRow.retention_days,
          policy: JSON.parse(scopeRow.policy || '{}'),
          createdAt: scopeRow.created_at,
          updatedAt: scopeRow.updated_at,
        }
        : { scopeId, label: scopeId, retentionDays: null, policy: {} },
      records,
      facts,
      lessons,
      vaultNodes,
      vaultRecords,
      policies: {
        scopePolicy,
        decisionPolicies,
      },
    };

    const counts = computeSnapshotCounts(snapshot);
    const cipher = this.enc(scopeId, bundleId, JSON.stringify(snapshot));
    const envelope = {
      format: BACKUP_FORMAT,
      bundleId,
      scopeId,
      createdAt,
      counts,
      cipher,
    };
    const digest = computeBundleSha256(envelope);
    const out = {
      format: BACKUP_FORMAT,
      bundleId,
      scopeId,
      createdAt,
      sha256: digest,
      counts,
      cipher,
    };
    const actualBytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
    if (actualBytes > maxBytesCap) {
      throw plainError('PAYLOAD_TOO_LARGE', 'backup bundle exceeds maxBundleBytes limit', {
        code: 'BACKUP_TOO_LARGE',
        maxBundleBytes: maxBytesCap,
        bytes: actualBytes,
      });
    }
    return out;
  },

  /**
   * Verifies a backup bundle's ACL, scope binding, SHA-256 integrity, AES-256-GCM decryption,
   * and item counts. Throws on tamper, key mismatch, or cross-scope replay.
   */
  verifyBackupBundle({ scopeId, bundle, principalId } = {}) {
    this.acl(principalId, scopeId, 'admin');
    const { payload, actualCounts } = verifyAndDecryptBundle(this, scopeId, bundle);
    return {
      valid: true,
      format: bundle.format,
      bundleId: bundle.bundleId,
      scopeId,
      createdAt: bundle.createdAt,
      sha256: bundle.sha256,
      counts: actualCounts,
      scopeVersion: payload.scopeVersion ?? 0,
      includesPrivate: Boolean(payload.includesPrivate),
    };
  },

  /**
   * Non-destructive dry-run restore: verifies & decrypts the bundle and computes what would be
   * created vs already present in scopeId without mutating any SQLite rows.
   */
  restoreBackupDryRun({ scopeId, bundle, principalId } = {}) {
    this.acl(principalId, scopeId, 'admin');
    const { payload, actualCounts } = verifyAndDecryptBundle(this, scopeId, bundle);

    const existingRecordIds = new Set(
      this.db.prepare('SELECT id FROM memory_records WHERE scope_id = ? AND retracted_at IS NULL AND superseded_at IS NULL')
        .all(scopeId)
        .map((r) => r.id),
    );
    const existingFactIds = new Set(
      this.db.prepare("SELECT id FROM facts WHERE scope_id = ? AND retracted_at IS NULL AND status IN ('active', 'disputed')")
        .all(scopeId)
        .map((r) => r.id),
    );
    const existingLessonKeys = new Set(
      this.db.prepare('SELECT lesson_id, revision FROM deepsea_lessons WHERE scope_id = ? AND is_current = 1 AND retracted_at IS NULL')
        .all(scopeId)
        .map((r) => `${r.lesson_id}:${r.revision}`),
    );
    const existingVaultBranches = new Set(
      this.db.prepare('SELECT branch_id FROM vault_nodes WHERE scope_id = ?')
        .all(scopeId)
        .map((r) => r.branch_id),
    );
    const existingVaultRecordIds = new Set(
      this.db.prepare('SELECT id FROM vault_records WHERE scope_id = ? AND archived_at IS NULL')
        .all(scopeId)
        .map((r) => r.id),
    );
    const existingPolicyKeys = new Set();
    if (hasTable(this.db, 'decision_policies')) {
      for (const p of this.db.prepare('SELECT policy_key, revision FROM decision_policies WHERE scope_id = ?').all(scopeId)) {
        existingPolicyKeys.add(`${p.policy_key}:${p.revision}`);
      }
    }
    const hasScopePolicy = Boolean(this.db.prepare('SELECT 1 FROM scope_policies WHERE scope_id = ?').get(scopeId));

    const summarize = (items, keyFn, existingSet) => {
      let existing = 0;
      for (const item of items) {
        if (existingSet.has(keyFn(item))) existing += 1;
      }
      return { total: items.length, existing, wouldCreate: items.length - existing };
    };

    const recordsPlan = summarize(payload.records || [], (r) => r.recordId, existingRecordIds);
    const factsPlan = summarize(payload.facts || [], (f) => f.factId, existingFactIds);
    const lessonsPlan = summarize(payload.lessons || [], (l) => `${l.lessonId}:${l.revision}`, existingLessonKeys);
    const vaultNodesPlan = summarize(payload.vaultNodes || [], (n) => n.branchId, existingVaultBranches);
    const vaultRecordsPlan = summarize(payload.vaultRecords || [], (r) => r.recordId, existingVaultRecordIds);

    const decisionPols = payload.policies?.decisionPolicies || [];
    const dpSummary = summarize(decisionPols, (p) => `${p.policyKey}:${p.revision}`, existingPolicyKeys);
    const spTotal = payload.policies?.scopePolicy ? 1 : 0;
    const spExisting = spTotal && hasScopePolicy ? 1 : 0;
    const policiesPlan = {
      total: dpSummary.total + spTotal,
      existing: dpSummary.existing + spExisting,
      wouldCreate: dpSummary.wouldCreate + (spTotal - spExisting),
    };

    const plan = {
      records: recordsPlan,
      facts: factsPlan,
      lessons: lessonsPlan,
      vaultNodes: vaultNodesPlan,
      vaultRecords: vaultRecordsPlan,
      policies: policiesPlan,
    };
    const totalWouldCreate = Object.values(plan).reduce((acc, s) => acc + s.wouldCreate, 0);

    return {
      dryRun: true,
      applied: false,
      valid: true,
      scopeId,
      bundleId: bundle.bundleId,
      sha256: bundle.sha256,
      createdAt: bundle.createdAt,
      counts: actualCounts,
      plan,
      totalWouldCreate,
    };
  },

  /**
   * Writes an encrypted .dsbak.json backup file into backupDir and rotates older backups belonging
   * ONLY to scopeId inside backupDir, keeping at most the newest keepLast files.
   */
  async runBackupToDisk({ scopeId, backupDir, keepLast = 5, maxBundleBytes, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'admin');
    if (typeof backupDir !== 'string' || !backupDir.trim()) {
      throw invalid('backupDir must be a non-empty directory path');
    }
    const keep = Number(keepLast);
    if (!Number.isInteger(keep) || keep < 1 || keep > MAX_KEEP_LAST) {
      throw invalid(`keepLast must be an integer between 1 and ${MAX_KEEP_LAST}`);
    }

    const resolvedDir = resolve(backupDir);
    mkdirSync(resolvedDir, { recursive: true });

    const bundle = this.createEncryptedScopeBundle({ scopeId, principalId, deviceLocal, maxBundleBytes });
    const serialized = JSON.stringify(bundle);
    const tag = scopeFileTag(scopeId);
    const stamp = String(Math.max(0, Math.trunc(bundle.createdAt))).padStart(15, '0');
    diskSequence += 1;
    const seq = String(diskSequence).padStart(6, '0');
    const fileName = `deepsea-${tag}-${stamp}-${seq}-${bundle.bundleId}.dsbak.json`;
    const filePath = resolve(resolvedDir, fileName);
    if (dirname(filePath) !== resolvedDir) {
      throw invalid('backup file path escaped backupDir');
    }

    // Atomic write inside backupDir with owner-only permissions.
    const tmpPath = resolve(resolvedDir, `.${fileName}.tmp`);
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);

    // Retention rotation: prune ONLY regular .dsbak.json files matching the exact scope tag + timestamp-seq-bundleId schema.
    const ownFileRe = new RegExp(`^deepsea-${escapeRegExp(tag)}-\\d{15}-\\d{6}-bak_[A-Za-z0-9_-]+\\.dsbak\\.json$`);
    const entries = readdirSync(resolvedDir, { withFileTypes: true });
    const matching = entries
      .filter((e) => e.isFile() && ownFileRe.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => (a > b ? -1 : (a < b ? 1 : 0)));

    const keptFiles = matching.slice(0, keep);
    const victims = matching.slice(keep);
    const prunedFiles = [];
    for (const victimName of victims) {
      const victimPath = resolve(resolvedDir, victimName);
      if (dirname(victimPath) !== resolvedDir) continue;
      unlinkSync(victimPath);
      prunedFiles.push(victimName);
    }

    this.audit(scopeId, principalId, 'backup.disk', bundle.bundleId, {
      fileName,
      sha256: bundle.sha256,
      counts: bundle.counts,
      keptCount: keptFiles.length,
      prunedCount: prunedFiles.length,
    });

    return {
      target: 'disk',
      scopeId,
      bundleId: bundle.bundleId,
      fileName,
      filePath,
      sha256: bundle.sha256,
      counts: bundle.counts,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      keptCount: keptFiles.length,
      keptFiles,
      prunedCount: prunedFiles.length,
      prunedFiles,
      createdAt: bundle.createdAt,
    };
  },

  /**
   * Dispatches an encrypted scope backup bundle via HTTP POST to a configured target.
   * Enforces loopback host unless allowRemote: true, blocks redirects, and verifies HTTP 2xx receipt.
   */
  async runBackupToHttp({
    scopeId,
    endpoint,
    headers = {},
    allowRemote = false,
    timeoutMs = 8000,
    maxBundleBytes,
    fetchImpl = globalThis.fetch,
    principalId,
    deviceLocal = false,
  } = {}) {
    this.acl(principalId, scopeId, 'admin');
    if (typeof endpoint !== 'string' || !endpoint.trim()) {
      throw invalid('endpoint URL is required');
    }
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      throw invalid('endpoint must be a valid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw invalid("endpoint protocol must be 'http:' or 'https:'");
    }
    if (url.username || url.password) {
      throw invalid('endpoint must not contain embedded credentials', { field: 'endpoint' });
    }
    const loopback = isLoopbackHost(url.hostname);
    if (!allowRemote && !loopback) {
      throw invalid('remote backup endpoint blocked unless allowRemote is true', {
        code: 'REMOTE_TARGET_BLOCKED',
        host: url.hostname,
      });
    }
    if (allowRemote && !loopback && url.protocol !== 'https:') {
      throw invalid('remote backup endpoint must use https protocol', {
        code: 'REMOTE_HTTPS_REQUIRED',
        protocol: url.protocol,
      });
    }
    if (!isPlainObject(headers)) {
      throw invalid('headers must be a plain object');
    }
    const timeout = Number(timeoutMs);
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_MS) {
      throw invalid(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    }
    if (typeof fetchImpl !== 'function') {
      throw invalid('fetchImpl must be a function');
    }

    const bundle = this.createEncryptedScopeBundle({ scopeId, principalId, deviceLocal, maxBundleBytes });
    const body = JSON.stringify(bundle);

    const reqHeaders = {};
    const secretVals = [url.href, url.search];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      const lowerK = String(k).toLowerCase();
      const strV = String(v);
      reqHeaders[lowerK] = strV;
      if (lowerK.includes('auth') || lowerK.includes('key') || lowerK.includes('token') || lowerK.includes('secret')) {
        secretVals.push(strV);
      }
    }
    reqHeaders['content-type'] = 'application/json';
    reqHeaders['x-deepsea-backup-format'] = bundle.format;
    reqHeaders['x-deepsea-backup-sha256'] = bundle.sha256;
    reqHeaders['x-deepsea-scope-id'] = scopeId;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.trunc(timeout));
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: reqHeaders,
        body,
        signal: ctrl.signal,
        redirect: 'error',
      });
    } catch (err) {
      throw plainError('INTERNAL', `backup HTTP dispatch failed: ${redactBackupError(err?.message, secretVals)}`, {
        code: 'BACKUP_HTTP_FAILED',
      });
    } finally {
      clearTimeout(timer);
    }

    const status = Number(res?.status);
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      throw plainError('INTERNAL', `backup HTTP target rejected bundle with status ${Number.isFinite(status) ? status : 'unknown'}`, {
        code: 'BACKUP_HTTP_REJECTED',
        status: Number.isFinite(status) ? status : null,
      });
    }

    const etag = typeof res.headers?.get === 'function' ? res.headers.get('etag') : null;
    const safeEndpoint = `${url.origin}${url.pathname}`;

    this.audit(scopeId, principalId, 'backup.http', bundle.bundleId, {
      origin: url.origin,
      path: url.pathname,
      status,
      sha256: bundle.sha256,
      counts: bundle.counts,
      allowRemote: Boolean(allowRemote),
    });

    return {
      target: 'http',
      scopeId,
      bundleId: bundle.bundleId,
      endpoint: safeEndpoint,
      status,
      etag,
      sha256: bundle.sha256,
      counts: bundle.counts,
      bytes: Buffer.byteLength(body, 'utf8'),
      createdAt: bundle.createdAt,
    };
  },
};
