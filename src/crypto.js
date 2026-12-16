// AES-256-GCM (random 12 B nonce, AAD = scopeId|recordId), SHA-256 hashing, keyed index HMAC, Ed25519.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID,
  generateKeyPairSync, sign as edSign, verify as edVerify, createPrivateKey, createPublicKey, timingSafeEqual,
} from 'node:crypto';
import { invalid, plainError } from './errors.js';
import { acceptLegacyShortKey } from './legacy_compat.js';

const VERSION = 'v1';

const VARIABLE_REF_RE = /^\$(\{[A-Za-z_][\w:]*\}|[A-Za-z_]\w*)$/;

/**
 * 32-byte key. A Buffer must be exactly 32 bytes. A string must be either 64 hex characters (used as-is) or a
 * passphrase of at least 32 characters (SHA-256 hashed, deterministic); the private build also accepts older short passphrases with a one-time warning. Unexpanded shell/config variable references
 * such as `${DEEPSEA_ENCRYPTION_KEY}` are rejected so a client that does not expand variables cannot silently
 * encrypt a database with the literal reference text.
 */
export function deriveKey(material) {
  if (Buffer.isBuffer(material)) {
    if (material.length !== 32) throw invalid('encryption key must be 32 bytes');
    return material;
  }
  const s = String(material ?? '');
  if (!s) throw invalid('encryption key is required');
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  if (VARIABLE_REF_RE.test(s.trim())) {
    throw invalid('encryption key looks like an unexpanded variable reference (for example ${DEEPSEA_ENCRYPTION_KEY}); export the real key in the environment that launches DeepSea Memory');
  }
  if (s.length < 32 && !acceptLegacyShortKey()) throw invalid('encryption key must be 64 hex characters (openssl rand -hex 32) or a passphrase of at least 32 characters');
  return createHash('sha256').update(s, 'utf8').digest();
}

export const aadOf = (scopeId, recordId) => `${scopeId}|${recordId}`;

export function encrypt(key, plaintext, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${Buffer.concat([nonce, tag, body]).toString('base64')}`;
}

/** Wrong tag or wrong AAD → throws; never returns partial data. */
export function decrypt(key, envelope, aad) {
  const s = String(envelope ?? '');
  if (!s.startsWith(`${VERSION}:`)) throw plainError('INTERNAL', 'ciphertext envelope rejected');
  const raw = Buffer.from(s.slice(VERSION.length + 1), 'base64');
  if (raw.length < 28) throw plainError('INTERNAL', 'ciphertext envelope rejected');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw plainError('INTERNAL', 'ciphertext authentication failed');
  }
}

/** Binary encryption (media files): nonce 12 B | tag 16 B | ciphertext, no base64/utf8 round trip. */
export function encryptBytes(key, bytes, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

export function decryptBytes(key, blob, aad) {
  if (!Buffer.isBuffer(blob) && !(blob instanceof Uint8Array)) throw plainError('INTERNAL', 'ciphertext envelope rejected');
  const raw = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (raw.length < 28) throw plainError('INTERNAL', 'ciphertext envelope rejected');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  } catch {
    throw plainError('INTERNAL', 'ciphertext authentication failed');
  }
}

export const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

/** Keyed index: the lexical/entity index stores no raw text, only keyed HMACs. */
export const indexKey = (key, s) => createHmac('sha256', key).update(String(s), 'utf8').digest('base64url').slice(0, 22);

/** Random 64-bit id; uses a 4 KB CSPRNG buffer (randomBytes) to generate IDs fast during bulk writes. */
const ID_POOL_SIZE = 4096;
let idPool = randomBytes(ID_POOL_SIZE);
let idPoolOffset = 0;

const LONG_DIGIT_RUN_RE = /\d{9}/;

export function randomId(prefix) {
  while (true) {
    if (idPoolOffset + 8 > ID_POOL_SIZE) {
      idPool = randomBytes(ID_POOL_SIZE);
      idPoolOffset = 0;
    }
    const hex = idPool.toString('hex', idPoolOffset, idPoolOffset + 8);
    idPoolOffset += 8;
    // Avoid 9+ consecutive decimal digits so internal IDs stored in metadata
    // never trip purity-gate phone, national-id, or payment-card patterns.
    if (!LONG_DIGIT_RUN_RE.test(hex)) return `${prefix}_${hex}`;
  }
}
export const randomSecret = (prefix, bytes = 24) => `${prefix}_${randomBytes(bytes).toString('base64url')}`;

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---- Ed25519 signed client access keys ----

export function generateSigningKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** Key in the form `dsk1.<payload>.<signature>`; payload JSON {client, scopeId, iat, exp}. */
export function signClientKey(privateKeyPem, payload) {
  const body = b64u(JSON.stringify(payload));
  const sig = edSign(null, Buffer.from(`dsk1.${body}`), createPrivateKey(privateKeyPem));
  return `dsk1.${body}.${b64u(sig)}`;
}

export function verifyClientKey(publicKeyPem, token, now = Date.now()) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3 || parts[0] !== 'dsk1') return null;
  let ok = false;
  try {
    ok = edVerify(null, Buffer.from(`dsk1.${parts[1]}`), createPublicKey(publicKeyPem), Buffer.from(parts[2], 'base64url'));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}
