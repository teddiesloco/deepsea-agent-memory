// Permissions and governance: scope grant/revoke with a delegation ceiling, suspension that retains knowledge,
// restricted sessions, access tokens (hash only stored).
import { invalid, memoryError, plainError } from '../errors.js';
import { randomId, randomSecret, sha256 } from '../crypto.js';
import { MODE_RANK, checkId } from '../util.js';

export const governanceMethods = {
  /**
   * Grants scope access. `principalId` = the grantor (may be omitted only when called in-process at startup).
   * Cannot exceed the grantor's ceiling; 'admin' (scope:admin) can only be granted by an owner → 009.
   */
  grantScope({ scopeId, target, mode = 'rw', principalId, label, retentionDays, system = false, session } = {}) {
    this.checkScopeId(scopeId);
    checkId(target, 'principalId');
    if (!MODE_RANK[mode]) throw invalid("mode must be 'r', 'rw' or 'admin'");
    if (!system) {
      if (!principalId) throw plainError('UNAUTHORIZED', 'grantor is required');
      this.assertSharedWrite(principalId, session);
      if (!this.isOwner(principalId)) {
        if (mode === 'admin') throw memoryError(9, 'scope:admin can only be granted by an owner', { requested: mode });
        const mine = this.acl(principalId, scopeId, 'r');
        if (MODE_RANK[mine] < MODE_RANK[mode]) throw memoryError(9, 'grant exceeds the grantor ceiling', { ceiling: mine, requested: mode });
        if (this.isOwner(target)) throw memoryError(9, 'cannot modify grant of an owner', { target });
        const existingTarget = this.db.prepare('SELECT mode FROM scope_grants WHERE scope_id = ? AND principal_id = ?').get(scopeId, target)?.mode || null;
        if (existingTarget && MODE_RANK[existingTarget] > MODE_RANK[mine]) {
          throw memoryError(9, 'cannot modify grant of a higher-privileged principal', { ceiling: mine, targetMode: existingTarget });
        }
        const revoked = !existingTarget
          ? this.db.prepare('SELECT revoked_by FROM scope_revocations WHERE scope_id = ? AND principal_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(scopeId, target)
          : null;
        if (revoked) {
          if (mine !== 'admin' || this.isOwner(revoked.revoked_by)) {
            throw memoryError(9, 'cannot re-grant a revoked principal without sufficient authority', { target, ceiling: mine });
          }
        }
      }
    }
    return this.tx(() => {
      this.ensureScope(scopeId, { label, retentionDays });
      const t = this.now();
      this.db.prepare(`INSERT INTO scope_grants (id, scope_id, principal_id, mode, granted_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_id, principal_id) DO UPDATE SET mode = excluded.mode, granted_by = excluded.granted_by, updated_at = excluded.updated_at`)
        .run(randomId('grt'), scopeId, target, mode, principalId || 'system', t, t);
      this.audit(scopeId, principalId || 'system', 'scope.grant', target, { mode });
      this.bumpVersion(scopeId);
      return { scopeId, principalId: target, mode };
    });
  },

  /** Revokes access: synchronizes the transaction with cache/index invalidation, effective from the next request. */
  revokeScope({ scopeId, target, principalId } = {}) {
    this.acl(principalId, scopeId, 'admin');
    checkId(target, 'principalId');
    return this.tx(() => {
      const t = this.now();
      const removed = this.db.prepare('DELETE FROM scope_grants WHERE scope_id = ? AND principal_id = ?').run(scopeId, target).changes;
      this.db.prepare('INSERT INTO scope_revocations (id, scope_id, principal_id, revoked_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomId('rvk'), scopeId, target, principalId, t, t);
      this.db.prepare('UPDATE access_tokens SET revoked_at = ?, updated_at = ? WHERE scope_id = ? AND principal_id = ? AND revoked_at IS NULL').run(t, t, scopeId, target);
      this.audit(scopeId, principalId, 'scope.revoke', target);
      this.bumpVersion(scopeId);
      return { scopeId, principalId: target, revoked: removed > 0 };
    });
  },

  listScopes({ principalId, target } = {}) {
    if (!principalId) throw plainError('UNAUTHORIZED', 'principal is required');
    const who = target ?? principalId;
    if (who !== principalId && !this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only owners list scopes of others');
    if (this.isOwner(who)) {
      return { items: this.db.prepare('SELECT scope_id AS scopeId, label FROM scopes ORDER BY scope_id').all().map((s) => ({ ...s, mode: 'admin' })) };
    }
    return {
      items: this.db.prepare(`SELECT g.scope_id AS scopeId, COALESCE(s.label, g.scope_id) AS label, g.mode FROM scope_grants g
        LEFT JOIN scopes s ON s.scope_id = g.scope_id WHERE g.principal_id = ? ORDER BY g.scope_id`).all(who),
    };
  },

  setPrincipalStatus(target, patch) {
    const t = this.now();
    const cur = this.principalState(target);
    this.db.prepare(`INSERT INTO principal_status (id, principal_id, status, bounded, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(principal_id) DO UPDATE SET status = excluded.status, bounded = excluded.bounded, updated_at = excluded.updated_at`)
      .run(randomId('pst'), target, patch.status ?? cur.status, patch.bounded === undefined ? cur.bounded : (patch.bounded ? 1 : 0), t, t);
  },

  /** Suspends a member: blocks access within the same transaction, does NOT delete the organization knowledge they contributed. */
  suspendPrincipal({ target, principalId } = {}) {
    if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only owners suspend principals');
    checkId(target, 'principalId');
    if (this.isOwner(target)) throw invalid('owners cannot be suspended');
    return this.tx(() => {
      this.setPrincipalStatus(target, { status: 'suspended' });
      const t = this.now();
      this.db.prepare('UPDATE access_tokens SET revoked_at = ?, updated_at = ? WHERE principal_id = ? AND revoked_at IS NULL').run(t, t, target);
      this.audit('*', principalId, 'principal.suspend', target);
      this.vectorCache.clear();
      this.dfCaches?.clear();
      return { principalId: target, status: 'suspended' };
    });
  },

  reinstatePrincipal({ target, principalId } = {}) {
    if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only owners reinstate principals');
    checkId(target, 'principalId');
    return this.tx(() => {
      this.setPrincipalStatus(target, { status: 'active' });
      this.audit('*', principalId, 'principal.reinstate', target);
      return { principalId: target, status: 'active' };
    });
  },

  /** Marks a principal as a restricted (public) session: can read, cannot write shared memory. */
  setBoundedSession({ target, bounded = true, principalId } = {}) {
    if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only owners change session bounds');
    checkId(target, 'principalId');
    this.setPrincipalStatus(target, { bounded });
    this.audit('*', principalId, 'principal.bounded', target, { bounded: Boolean(bounded) });
    return { principalId: target, bounded: Boolean(bounded) };
  },

  /** Issues an access token. Only principals in the admin (owner) list. The token is returned once; the DB keeps the hash. */
  issueAccessToken({ scopeId, target, mode = 'rw', kind = 'client', bounded = false, principalId } = {}) {
    if (!this.isOwner(principalId)) throw plainError('ADMIN_REQUIRED', 'only admin principals issue access grants');
    checkId(target, 'principalId');
    if (!['client', 'internal'].includes(kind)) throw invalid("kind must be 'client' or 'internal'");
    this.grantScope({ scopeId, target, mode, principalId });
    if (bounded) this.setPrincipalStatus(target, { bounded: true });
    const token = randomSecret(kind === 'internal' ? 'dsi' : 'dsc', 24);
    const t = this.now();
    this.db.prepare('INSERT INTO access_tokens (id, scope_id, token_hash, principal_id, kind, issued_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomId('tok'), scopeId, sha256(token), target, kind, principalId, t, t);
    this.audit(scopeId, principalId, 'access.issue', target, { kind, mode });
    return { token, principalId: target, scopeId, mode, kind, tokenLast4: token.slice(-4) };
  },

  resolveAccessToken(token) {
    if (!token) return null;
    const row = this.db.prepare('SELECT principal_id, kind FROM access_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(sha256(String(token)));
    return row ? { principalId: row.principal_id, kind: row.kind } : null;
  },
};
