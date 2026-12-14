// Ergonomic zero-dependency JS/ESM SDK for DeepSea Memory HTTP API (/api/deepsea/*).

const API_PREFIX = '/api/deepsea';
const RETRYABLE_STATUSES = new Set([429, 503]);

export class DeepseaClientError extends Error {
  constructor(message, { statusCode = 0, code = 'CLIENT_ERROR', retryable = false, details } = {}) {
    super(message);
    this.name = 'DeepseaClientError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = Boolean(retryable);
    if (details !== undefined) this.details = details;
  }
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new DeepseaClientError('baseUrl must be a non-empty HTTP or HTTPS URL', {
      statusCode: 0,
      code: 'INVALID_CONFIG',
      retryable: false,
    });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DeepseaClientError('baseUrl must be a valid HTTP or HTTPS URL', {
      statusCode: 0,
      code: 'INVALID_CONFIG',
      retryable: false,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DeepseaClientError('baseUrl must use http or https protocol', {
      statusCode: 0,
      code: 'INVALID_CONFIG',
      retryable: false,
    });
  }
  const clean = parsed.toString().replace(/\/+$/, '');
  if (clean.endsWith(API_PREFIX)) return clean;
  return `${clean}${API_PREFIX}`;
}

function compactObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function parseRetryAfterMs(headers, maxDelayMs) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (raw === null || raw === '') return null;
  const secs = Number(raw);
  if (!Number.isFinite(secs) || secs < 0) return null;
  return Math.min(maxDelayMs, Math.round(secs * 1000));
}

function computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfterMs) {
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelayMs * 0.5)));
  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, retryAfterMs + jitter);
  }
  const exp = baseDelayMs * (2 ** attempt);
  return Math.min(maxDelayMs, exp + jitter);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientError(err) {
  if (err instanceof DeepseaClientError) {
    return err.retryable || err.statusCode === 0 || err.statusCode === 408 || err.statusCode === 429 || err.statusCode >= 500;
  }
  return true;
}

export class DeepseaClient {
  #token;
  #fetchImpl;

  constructor({
    baseUrl = 'http://127.0.0.1:8788',
    token,
    defaultScope = 'default',
    timeoutMs = 8000,
    maxRetries = 2,
    retryBaseDelayMs = 50,
    maxRetryDelayMs = 2000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.apiBase = normalizeBaseUrl(baseUrl);
    this.baseUrl = this.apiBase.slice(0, -API_PREFIX.length);
    if (typeof token !== 'string' || !token.trim()) {
      throw new DeepseaClientError('token must be a non-empty string', {
        statusCode: 0,
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }
    if (typeof defaultScope !== 'string' || !defaultScope.trim()) {
      throw new DeepseaClientError('defaultScope must be a non-empty string', {
        statusCode: 0,
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new DeepseaClientError('timeoutMs must be a positive number', {
        statusCode: 0,
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new DeepseaClientError('maxRetries must be an integer between 0 and 10', {
        statusCode: 0,
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }
    if (typeof fetchImpl !== 'function') {
      throw new DeepseaClientError('fetchImpl must be a function', {
        statusCode: 0,
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }

    this.#token = token.trim();
    this.#fetchImpl = fetchImpl;
    this.defaultScope = defaultScope.trim();
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0 ? retryBaseDelayMs : 50;
    this.maxRetryDelayMs = Number.isFinite(maxRetryDelayMs) && maxRetryDelayMs >= 0 ? maxRetryDelayMs : 2000;
  }

  toJSON() {
    return {
      baseUrl: this.baseUrl,
      defaultScope: this.defaultScope,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
    };
  }

  async #request(method, path, { query, body, idempotent, idempotencyKey } = {}) {
    const qs = query ? new URLSearchParams(compactObject(query)).toString() : '';
    const url = `${this.apiBase}${path}${qs ? `?${qs}` : ''}`;
    const headers = {
      authorization: `Bearer ${this.#token}`,
      accept: 'application/json',
    };
    const key = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : null;
    if (key) headers['idempotency-key'] = key;
    const safeTransportRetry = idempotent === true || method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || Boolean(key);
    let encodedBody;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      encodedBody = JSON.stringify(compactObject(body));
    }

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let res;
      try {
        res = await this.#fetchImpl(url, {
          method,
          headers,
          body: encodedBody,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const isTimeout = err?.name === 'AbortError';
        const clientErr = new DeepseaClientError(
          isTimeout ? `request timed out after ${this.timeoutMs}ms` : 'network request failed',
          {
            statusCode: 0,
            code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
            retryable: safeTransportRetry,
          },
        );
        if (safeTransportRetry && attempt < this.maxRetries) {
          await sleep(computeBackoffMs(attempt, this.retryBaseDelayMs, this.maxRetryDelayMs, null));
          continue;
        }
        throw clientErr;
      }

      let rawText = '';
      try {
        rawText = await res.text();
      } catch {
        clearTimeout(timer);
        const readErr = new DeepseaClientError('failed to read response body', {
          statusCode: res.status || 0,
          code: 'NETWORK_ERROR',
          retryable: safeTransportRetry,
        });
        if (safeTransportRetry && attempt < this.maxRetries) {
          await sleep(computeBackoffMs(attempt, this.retryBaseDelayMs, this.maxRetryDelayMs, null));
          continue;
        }
        throw readErr;
      } finally {
        clearTimeout(timer);
      }

      let parsed = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      if (res.ok) {
        if (parsed === null && rawText) {
          throw new DeepseaClientError('server returned non-JSON success response', {
            statusCode: res.status,
            code: 'INVALID_RESPONSE',
            retryable: false,
          });
        }
        return parsed;
      }

      const retryableStatus = RETRYABLE_STATUSES.has(res.status);
      const errCode = (parsed && typeof parsed.code === 'string') ? parsed.code : `HTTP_${res.status}`;
      const errMsg = (parsed && typeof parsed.message === 'string') ? parsed.message : `HTTP error ${res.status}`;
      const errRetryable = retryableStatus || Boolean(parsed && parsed.retryable === true);
      const clientErr = new DeepseaClientError(errMsg, {
        statusCode: res.status,
        code: errCode,
        retryable: errRetryable,
        details: parsed?.details,
      });

      if (retryableStatus && attempt < this.maxRetries) {
        const retryAfterMs = parseRetryAfterMs(res.headers, this.maxRetryDelayMs);
        await sleep(computeBackoffMs(attempt, this.retryBaseDelayMs, this.maxRetryDelayMs, retryAfterMs));
        continue;
      }
      throw clientErr;
    }

    throw new DeepseaClientError('request failed after retries', {
      statusCode: 0,
      code: 'RETRY_EXHAUSTED',
      retryable: true,
    });
  }

  health() {
    return this.#request('GET', '/health');
  }

  remember(content, { scopeId, sourceId, kind, trustLevel, eventDate, append, meta, idempotencyKey } = {}) {
    const useAppend = append === true && typeof sourceId === 'string' && sourceId.trim().length > 0;
    const path = useAppend ? '/sources/append' : '/sources/ingest';
    const body = useAppend
      ? { scopeId: scopeId ?? this.defaultScope, sourceId, content, trustLevel, eventDate }
      : { scopeId: scopeId ?? this.defaultScope, sourceId, content, kind, trustLevel, eventDate, append, meta };
    return this.#request('POST', path, { body, idempotent: false, idempotencyKey });
  }

  recall(query, { scopeId, budget, limit, window, maxTokens, maxChars, allowAbstain } = {}) {
    return this.#request('POST', '/recall', {
      idempotent: true,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        query,
        budget,
        limit,
        window,
        maxTokens,
        maxChars,
        allowAbstain,
      },
    });
  }

  recallMulti(scopeIds, query, opts = {}) {
    const { budget, limit, window, maxTokens, maxChars, allowAbstain } = opts;
    return this.#request('POST', '/recall/multi', {
      idempotent: true,
      body: {
        scopeIds,
        query,
        budget,
        limit,
        window,
        maxTokens,
        maxChars,
        allowAbstain,
      },
    });
  }

  ask(question, { scopeId, budget, window, limit } = {}) {
    return this.#request('POST', '/ask', {
      idempotent: true,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        question,
        budget,
        window,
        limit,
      },
    });
  }

  reflect(query, { scopeId, budget, mode, saveAsModelKey, idempotencyKey } = {}) {
    return this.#request('POST', '/reflect', {
      idempotent: !saveAsModelKey,
      idempotencyKey,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        query,
        budget,
        mode,
        saveAsModelKey,
      },
    });
  }

  openEvidence(handle, { context = 1 } = {}) {
    return this.#request('GET', '/evidence/open', {
      query: { handle, context: String(context) },
    });
  }

  retract(sourceId, { scopeId, reason, idempotencyKey } = {}) {
    return this.#request('POST', '/sources/retract', {
      idempotent: false,
      idempotencyKey,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        sourceId,
        reason,
      },
    });
  }

  recordFact({ scopeId, subject, predicate, value, authorityRank, validFrom, validUntil, idempotencyKey } = {}) {
    return this.#request('POST', '/vault/fact', {
      idempotent: false,
      idempotencyKey,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        subject,
        predicate,
        value,
        authorityRank,
        validFrom,
        validUntil,
      },
    });
  }

  recordLesson({ scopeId, branch, text, sourceIds, idempotencyKey } = {}) {
    return this.#request('POST', '/lessons/record', {
      idempotent: false,
      idempotencyKey,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        branch,
        text,
        sourceIds,
      },
    });
  }

  writeVault({ scopeId, branchId, text, idempotencyKey } = {}) {
    return this.#request('POST', '/vault/record', {
      idempotent: false,
      idempotencyKey,
      body: {
        scopeId: scopeId ?? this.defaultScope,
        branchId,
        text,
      },
    });
  }

  async injectPromptMessages(messages, query, opts = {}) {
    if (!Array.isArray(messages)) {
      throw new DeepseaClientError('messages must be an array', {
        statusCode: 0,
        code: 'INVALID_ARGUMENT',
        retryable: false,
      });
    }
    const copied = messages.map((m) => (m && typeof m === 'object' && !Array.isArray(m) ? { ...m } : m));
    if (typeof query !== 'string' || !query.trim()) {
      return copied;
    }
    let res;
    try {
      res = await this.recall(query, opts);
    } catch (err) {
      if (isTransientError(err)) return copied;
      throw err;
    }
    if (res && !res.abstained && typeof res.context === 'string' && res.context.trim().length > 0) {
      return [{ role: 'system', content: res.context }, ...copied];
    }
    return copied;
  }
}

export function createClient(opts) {
  return new DeepseaClient(opts);
}
