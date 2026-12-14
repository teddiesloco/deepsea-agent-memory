// Utilities shared across engine modules.
import { invalid } from './errors.js';

export const MODE_RANK = Object.freeze({ r: 1, rw: 2, admin: 3 });
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

export function clampLimit(limit, def = 50) {
  const n = Number(limit ?? def);
  if (!Number.isFinite(n)) return def;
  return Math.min(500, Math.max(1, Math.trunc(n)));
}

export function checkId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(`${field} is required and must be a safe identifier`, { field });
  return value;
}

export function checkText(value, field, max = 1_048_576) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be a non-empty string`, { field });
  if (value.length > max) throw invalid(`${field} is too long`, { field, max });
  return value;
}

/** Accepts ms, an ISO string or YYYY-MM-DD; returns ms or null. */
export function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : t;
}
