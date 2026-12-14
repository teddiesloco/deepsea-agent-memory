// DeepSea Memory error code table. Every error returns {code, message, retryable, details?}.

const FAMILY = 'E-deepsea-memory-js';

export const ERROR_CODES = Object.freeze({
  1: { name: 'PII_OR_INJECTION_BLOCKED', status: 422, retryable: false },
  2: { name: 'CHATTER_REJECTED', status: 422, retryable: false },
  3: { name: 'DUPLICATE_SOURCE_SKIPPED', status: 200, retryable: false },
  4: { name: 'SCOPE_ISOLATION_VIOLATION', status: 403, retryable: false },
  5: { name: 'QUEUE_BACKPRESSURE_LIMIT', status: 429, retryable: true },
  6: { name: 'BUDGET_EXCEEDED', status: 422, retryable: false },
  7: { name: 'REVISION_CONFLICT', status: 409, retryable: false },
  8: { name: 'ENCODER_DEGRADED', status: 503, retryable: true },
  9: { name: 'DELEGATION_CEILING_EXCEEDED', status: 403, retryable: false },
  10: { name: 'AUTHORITY_CONFLICT_DISPUTED', status: 409, retryable: false },
  11: { name: 'BOUNDED_SESSION_SHARED_WRITE_DENIED', status: 403, retryable: false },
  12: { name: 'PARENT_BRANCH_RECORDS_FORBIDDEN', status: 422, retryable: false },
});

export const PLAIN_ERRORS = Object.freeze({
  UNAUTHORIZED: 401,
  ADMIN_REQUIRED: 403,
  INVALID_REQUEST: 400,
  PAYLOAD_TOO_LARGE: 413,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  INTERNAL: 500,
});

export const codeOf = (n) => `${FAMILY}-${String(n).padStart(3, '0')}`;

export class MemoryError extends Error {
  constructor({ code, name, status, retryable = false, message, details }) {
    super(message);
    this.code = code;
    this.errorName = name;
    this.status = status;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    const body = { code: this.code, name: this.errorName, message: this.message, retryable: this.retryable };
    if (this.details !== undefined) body.details = this.details;
    return body;
  }
}

/** Error in the E-deepsea-memory-js-NNN family. `variant` records the variant name (e.g. INSUFFICIENT_STOCK). */
export function memoryError(n, message, details, variant) {
  const spec = ERROR_CODES[n];
  if (!spec) throw new RangeError(`unknown memory error ${n}`);
  return new MemoryError({
    code: codeOf(n),
    name: variant || spec.name,
    status: spec.status,
    retryable: spec.retryable,
    message: message || spec.name,
    details,
  });
}

/** Out-of-family errors: UNAUTHORIZED, ADMIN_REQUIRED, INVALID_REQUEST, PAYLOAD_TOO_LARGE, NOT_FOUND. */
export function plainError(name, message, details) {
  const status = PLAIN_ERRORS[name];
  if (!status) throw new RangeError(`unknown plain error ${name}`);
  return new MemoryError({ code: name, name, status, retryable: name === 'RATE_LIMITED', message: message || name, details });
}

export const invalid = (message, details) => plainError('INVALID_REQUEST', message, details);

export function statusCode(err) {
  return err instanceof MemoryError ? err.status : 500;
}

export function errorBody(err) {
  if (err instanceof MemoryError) return err.toJSON();
  return { code: 'INTERNAL', name: 'INTERNAL', message: 'internal error', retryable: true };
}
