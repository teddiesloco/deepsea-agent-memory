// Keyset pagination cursor (O(1) via the index, no SQL OFFSET), HMAC-signed against tampering.
import { indexKey, safeEqual } from './crypto.js';
import { invalid } from './errors.js';

const PREFIX = 'cur1';

/**
 * Encode a keyset cursor made of the primary sort key and a tie-break identifier.
 * @param {Buffer} secret internal HMAC key of the engine
 * @param {string} kind query kind label (sources|lessons|timeline|audit)
 * @param {string} scopeId
 * @param {number|string} sortValue
 * @param {string} tieId
 */
export function encodeCursor(secret, kind, scopeId, sortValue, tieId) {
  const payload = Buffer.from(JSON.stringify({ k: kind, s: scopeId, v: sortValue, i: String(tieId) }), 'utf8').toString('base64url');
  const sig = indexKey(secret, `${PREFIX}.${payload}`);
  return `${PREFIX}.${payload}.${sig}`;
}

/**
 * Decode and verify the signature of a keyset cursor; malformed, badly signed or scope-mismatched → 400.
 * @param {Buffer} secret
 * @param {string} cursor
 * @param {string} expectedKind
 * @param {string} expectedScopeId
 */
export function decodeCursor(secret, cursor, expectedKind, expectedScopeId) {
  if (typeof cursor !== 'string' || !cursor) throw invalid('cursor must be a non-empty string', { field: 'cursor' });
  const parts = cursor.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) {
    throw invalid('malformed cursor', { field: 'cursor' });
  }
  const expectedSig = indexKey(secret, `${PREFIX}.${parts[1]}`);
  if (!safeEqual(parts[2], expectedSig)) throw invalid('invalid cursor signature', { field: 'cursor' });
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw invalid('corrupted cursor payload', { field: 'cursor' });
  }
  if (!parsed || parsed.k !== expectedKind || parsed.s !== expectedScopeId || parsed.v === undefined || typeof parsed.i !== 'string' || !parsed.i) {
    throw invalid('cursor does not match query scope or kind', { field: 'cursor' });
  }
  return { sortValue: parsed.v, tieId: parsed.i };
}
