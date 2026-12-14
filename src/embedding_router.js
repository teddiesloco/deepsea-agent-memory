// Cost-optimizing multi-provider embedding & rerank router:
// Supports OpenAI-compatible (/v1/embeddings + /v1/rerank), Gemini (batchEmbedContents), Voyage (/v1/embeddings),
// a content-hash vector cache (LRU + optional AES-256-GCM-encrypted SQLite), a USD budget ceiling,
// per-provider circuit breakers and strict separation of model spaces.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { blobToVec, HashingEncoder, vecToBlob } from './encoder.js';
import { deriveKey, sha256 } from './crypto.js';
import { invalid, memoryError, plainError } from './errors.js';
import { estimateTokens } from './text.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ENC_BLOB_MAGIC = Buffer.from('DSE1', 'ascii');
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_MAX_ENTRIES = 5_000;
const DEFAULT_SQLITE_CACHE_MAX_ENTRIES = 50_000;
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BREAKER_THRESHOLD = 3;
const DEFAULT_BREAKER_COOLDOWN_MS = 30_000;

/** Canonical configuration table for popular embedding models (cloud and local). */
export const PROVIDER_PRESETS = Object.freeze({
  'openai-small': Object.freeze({
    model: 'text-embedding-3-small',
    dim: 1536,
    dimensions: 1536,
    pricePerMillionTokensUsd: 0.02,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'openai',
  }),
  'openai-large': Object.freeze({
    model: 'text-embedding-3-large',
    dim: 3072,
    dimensions: 3072,
    pricePerMillionTokensUsd: 0.13,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'openai',
  }),
  'bge-m3': Object.freeze({
    model: 'BAAI/bge-m3',
    dim: 1024,
    dimensions: 1024,
    pricePerMillionTokensUsd: 0.01,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'openai',
  }),
  'gemini-embedding': Object.freeze({
    model: 'text-embedding-004',
    dim: 768,
    dimensions: 768,
    pricePerMillionTokensUsd: 0.0,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'gemini',
  }),
  'voyage-3-lite': Object.freeze({
    model: 'voyage-3-lite',
    dim: 512,
    dimensions: 512,
    pricePerMillionTokensUsd: 0.02,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'voyage',
  }),
  'local-e5': Object.freeze({
    model: 'intfloat/multilingual-e5-small',
    dim: 384,
    dimensions: 384,
    pricePerMillionTokensUsd: 0.0,
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
    protocol: 'openai',
  }),
  'local-hash': Object.freeze({
    model: 'hash-features-v1-256',
    dim: 256,
    dimensions: 256,
    pricePerMillionTokensUsd: 0.0,
    queryPrefix: '',
    passagePrefix: '',
    protocol: 'local-hash',
  }),
});

/** Optional DDL for the vector cache table keyed by the SHA-256 content hash. */
export const EMBEDDING_CACHE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS embedding_cache (
  cache_key TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS embedding_cache_model_used ON embedding_cache (model, last_used_at);
`;

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function round10(x) {
  return Math.round(x * 1e10) / 1e10;
}

function parseEndpoint(endpoint, allowRemote, providerName) {
  if (!endpoint || (typeof endpoint !== 'string' && !(endpoint instanceof URL))) {
    throw new TypeError(`${providerName} endpoint is required`);
  }
  const url = endpoint instanceof URL ? new URL(endpoint.href) : new URL(String(endpoint));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`${providerName} endpoint must use http or https protocol`);
  }
  if (url.username || url.password) {
    throw new TypeError(`${providerName} endpoint must not contain embedded credentials`);
  }
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    if (allowRemote !== true) {
      throw new TypeError(`${providerName} endpoint must be loopback unless allowRemote is true`);
    }
    if (url.protocol !== 'https:') {
      throw new TypeError(`${providerName} remote endpoint must use https protocol`);
    }
  }
  return url;
}

function sanitizeSecrets(input, secrets = []) {
  let out = String(input ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
      const encoded = encodeURIComponent(s);
      if (encoded && encoded !== s) out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi, '$1[REDACTED]');
  out = out.replace(/(x-goog-api-key\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
  return out;
}

function makeSanitizedError(message, { statusCode = null, secrets = [] } = {}) {
  const err = new Error(sanitizeSecrets(message, secrets));
  if (statusCode !== null) {
    err.statusCode = statusCode;
    err.status = statusCode;
  }
  return err;
}

function resolveOpenAIPath(baseUrl, pathSuffix) {
  const cleanSuffix = String(pathSuffix || '');
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(cleanSuffix) || cleanSuffix.startsWith('//')) {
    throw new TypeError('provider path must be relative');
  }
  const target = cleanSuffix.startsWith('/') ? cleanSuffix : `/${cleanSuffix}`;
  const out = new URL(baseUrl.href);
  const basePath = out.pathname.replace(/\/+$/, '');
  if (target === '/v1/embeddings') {
    if (basePath.endsWith('/embeddings')) out.pathname = basePath;
    else if (basePath.endsWith('/v1')) out.pathname = `${basePath}/embeddings`;
    else out.pathname = `${basePath}/v1/embeddings`;
  } else if (basePath.endsWith('/v1/embeddings')) {
    out.pathname = `${basePath.slice(0, -'/v1/embeddings'.length)}${target}`;
  } else if (basePath.endsWith('/v1') && target.startsWith('/v1/')) {
    out.pathname = `${basePath}${target.slice(3)}`;
  } else {
    out.pathname = `${basePath}${target}`;
  }
  return out;
}

function resolveGeminiBatchUrl(baseUrl, model) {
  const out = new URL(baseUrl.href);
  const basePath = out.pathname.replace(/\/+$/, '');
  if (basePath.endsWith(':batchEmbedContents') || basePath.endsWith(':embedContent')) {
    return out;
  }
  const modelResource = model.startsWith('models/') ? model : `models/${model}`;
  if (basePath.endsWith('/v1beta') || basePath.endsWith('/v1')) {
    out.pathname = `${basePath}/${modelResource}:batchEmbedContents`;
  } else if (basePath === '') {
    out.pathname = `/v1beta/${modelResource}:batchEmbedContents`;
  } else {
    out.pathname = `${basePath}/${modelResource}:batchEmbedContents`;
  }
  return out;
}

function normalizeVector(vec, expectedDim, providerName) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) {
    throw new Error(`${providerName} returned empty or invalid vector`);
  }
  const dim = vec.length;
  if (expectedDim !== null && dim !== expectedDim) {
    throw new Error(`${providerName} vector dimension mismatch: expected ${expectedDim}, got ${dim}`);
  }
  const arr = new Array(dim);
  for (let i = 0; i < dim; i += 1) {
    const val = Number(vec[i]);
    if (!Number.isFinite(val)) {
      throw new Error(`${providerName} vector contains non-finite value`);
    }
    arr[i] = val;
  }
  return arr;
}

function validateVectorBatch(vectors, expectedCount, expectedDim, providerName) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`${providerName} vector count mismatch: expected ${expectedCount}, got ${Array.isArray(vectors) ? vectors.length : 'invalid'}`);
  }
  let dim = expectedDim;
  const out = new Array(expectedCount);
  for (let i = 0; i < expectedCount; i += 1) {
    const normalized = normalizeVector(vectors[i], dim, providerName);
    if (dim === null) dim = normalized.length;
    out[i] = normalized;
  }
  return { vectors: out, dim: dim ?? 0 };
}

function estimateBatchTokens(texts) {
  let total = 0;
  for (const t of texts) total += estimateTokens(String(t ?? ''));
  return total;
}

async function fetchJsonWithTimeout(url, init, { timeoutMs, fetchImpl, providerName, secrets }) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError(`${providerName} fetchImpl must be a function`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal, redirect: 'error' });
    if (!res.ok) {
      throw makeSanitizedError(`${providerName} HTTP ${res.status}`, { statusCode: res.status, secrets });
    }
    try {
      return await res.json();
    } catch {
      throw makeSanitizedError(`${providerName} returned invalid JSON response`, { secrets });
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw makeSanitizedError(`${providerName} request timed out after ${timeoutMs}ms`, { statusCode: 504, secrets });
    }
    const status = err?.statusCode ?? err?.status ?? null;
    throw makeSanitizedError(err?.message || `${providerName} request failed`, { statusCode: status, secrets });
  } finally {
    clearTimeout(timer);
  }
}

function encryptVectorBlob(key, rawBuf, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(rawBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENC_BLOB_MAGIC, nonce, tag, encrypted]);
}

function decryptVectorBlob(key, blob, aad) {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (buf.length < 4 + 12 + 16 || !buf.subarray(0, 4).equals(ENC_BLOB_MAGIC)) return null;
  const nonce = buf.subarray(4, 16);
  const tag = buf.subarray(16, 32);
  const body = buf.subarray(32);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}

/** OpenAI-style provider (/v1/embeddings and optional /v1/rerank), used for OpenAI, BGE-M3, Ollama and ONNX sidecars. */
export class OpenAICompatibleProvider {
  #apiKey;
  #fetchImpl;

  constructor({
    name = 'openai-compatible',
    endpoint,
    apiKey = '',
    model = 'text-embedding-3-small',
    dim = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBatchSize = 32,
    pricePerMillionTokensUsd = 0.02,
    queryPrefix = '',
    passagePrefix = '',
    allowRemote = false,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.name = String(name || 'openai-compatible');
    this.endpoint = parseEndpoint(endpoint, allowRemote, this.name);
    this.#apiKey = String(apiKey ?? '');
    this.model = String(model || 'text-embedding-3-small');
    this.dim = dim === null || dim === undefined ? null : Number(dim);
    this.timeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxBatchSize = Math.max(1, Math.min(2048, Number(maxBatchSize) || 32));
    this.pricePerMillionTokensUsd = Math.max(0, Number(pricePerMillionTokensUsd ?? 0.02));
    this.queryPrefix = String(queryPrefix ?? '');
    this.passagePrefix = String(passagePrefix ?? '');
    this.allowRemote = allowRemote === true;
    this.protocol = 'openai';
    this.#fetchImpl = fetchImpl;
  }

  toJSON() {
    return {
      name: this.name,
      model: this.model,
      dim: this.dim,
      protocol: this.protocol,
      pricePerMillionTokensUsd: this.pricePerMillionTokensUsd,
      allowRemote: this.allowRemote,
    };
  }

  prepareTexts(texts, kind = 'passage') {
    const prefix = kind === 'query' ? this.queryPrefix : this.passagePrefix;
    if (!prefix) return texts.map((t) => String(t ?? ''));
    return texts.map((t) => {
      const s = String(t ?? '');
      return s.startsWith(prefix) ? s : `${prefix}${s}`;
    });
  }

  #buildHeaders() {
    const headers = { 'content-type': 'application/json' };
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;
    return headers;
  }

  async embed(texts, { kind = 'passage' } = {}) {
    if (!Array.isArray(texts)) throw invalid('texts must be an array');
    if (texts.length === 0) return { vectors: [], model: this.model, tokensUsed: 0 };

    const url = resolveOpenAIPath(this.endpoint, '/v1/embeddings');
    const allVectors = [];
    let totalTokens = 0;
    let resolvedModel = this.model;
    let expectedDim = this.dim;

    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const slice = texts.slice(i, i + this.maxBatchSize);
      const input = this.prepareTexts(slice, kind);
      const body = await fetchJsonWithTimeout(
        url,
        {
          method: 'POST',
          headers: this.#buildHeaders(),
          body: JSON.stringify({ model: this.model, input }),
        },
        {
          timeoutMs: this.timeoutMs,
          fetchImpl: this.#fetchImpl,
          providerName: this.name,
          secrets: [this.#apiKey],
        },
      );

      if (!Array.isArray(body?.data) || body.data.length !== input.length) {
        throw makeSanitizedError(`${this.name} embedding shape mismatch`, { secrets: [this.#apiKey] });
      }
      const ordered = body.data
        .map((item, idx) => ({ item, idx }))
        .sort((a, b) => (a.item?.index ?? a.idx) - (b.item?.index ?? b.idx));
      const rawVecs = ordered.map(({ item }) => item?.embedding);
      const validated = validateVectorBatch(rawVecs, input.length, expectedDim, this.name);
      expectedDim = validated.dim;
      if (this.dim === null && validated.dim > 0) this.dim = validated.dim;
      allVectors.push(...validated.vectors);

      if (typeof body.model === 'string' && body.model) resolvedModel = body.model;
      const reportedTokens = Number(body?.usage?.total_tokens ?? body?.usage?.prompt_tokens);
      totalTokens += Number.isFinite(reportedTokens) && reportedTokens >= 0
        ? reportedTokens
        : estimateBatchTokens(input);
    }

    return { vectors: allVectors, model: resolvedModel, tokensUsed: totalTokens };
  }

  async rerank(query, documents, { rerankPath = '/v1/rerank', rerankModel = null, topN = null } = {}) {
    if (!Array.isArray(documents)) throw invalid('documents must be an array');
    if (documents.length === 0) return [];

    const url = resolveOpenAIPath(this.endpoint, rerankPath);
    const payload = {
      model: rerankModel || this.model,
      query: String(query ?? ''),
      documents: documents.map((d) => String(d ?? '')),
    };
    if (Number.isInteger(topN) && topN > 0) payload.top_n = topN;

    const body = await fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.#buildHeaders(),
        body: JSON.stringify(payload),
      },
      {
        timeoutMs: this.timeoutMs,
        fetchImpl: this.#fetchImpl,
        providerName: this.name,
        secrets: [this.#apiKey],
      },
    );

    if (!Array.isArray(body?.results)) {
      throw makeSanitizedError(`${this.name} rerank response shape mismatch`, { secrets: [this.#apiKey] });
    }
    const normalized = body.results.map((item) => {
      const index = Number(item?.index);
      const relevanceScore = Number(item?.relevance_score ?? item?.score);
      if (!Number.isInteger(index) || index < 0 || index >= documents.length || !Number.isFinite(relevanceScore)) {
        throw makeSanitizedError(`${this.name} rerank item shape mismatch`, { secrets: [this.#apiKey] });
      }
      return { index, relevance_score: relevanceScore };
    });
    normalized.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
    return normalized;
  }
}

/** Gemini provider using the batchEmbedContents protocol with taskType RETRIEVAL_QUERY / RETRIEVAL_DOCUMENT. */
export class GeminiEmbeddingProvider {
  #apiKey;
  #fetchImpl;

  constructor({
    name = 'gemini',
    endpoint,
    apiKey = '',
    model = 'text-embedding-004',
    dim = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBatchSize = 100,
    pricePerMillionTokensUsd = 0,
    allowRemote = false,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.name = String(name || 'gemini');
    this.endpoint = parseEndpoint(endpoint, allowRemote, this.name);
    this.#apiKey = String(apiKey ?? '');
    this.model = String(model || 'text-embedding-004');
    this.dim = dim === null || dim === undefined ? null : Number(dim);
    this.timeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxBatchSize = Math.max(1, Math.min(100, Number(maxBatchSize) || 100));
    this.pricePerMillionTokensUsd = Math.max(0, Number(pricePerMillionTokensUsd ?? 0));
    this.allowRemote = allowRemote === true;
    this.protocol = 'gemini';
    this.#fetchImpl = fetchImpl;
  }

  toJSON() {
    return {
      name: this.name,
      model: this.model,
      dim: this.dim,
      protocol: this.protocol,
      pricePerMillionTokensUsd: this.pricePerMillionTokensUsd,
      allowRemote: this.allowRemote,
    };
  }

  async embed(texts, { kind = 'passage' } = {}) {
    if (!Array.isArray(texts)) throw invalid('texts must be an array');
    if (texts.length === 0) return { vectors: [], model: this.model, tokensUsed: 0 };

    const url = resolveGeminiBatchUrl(this.endpoint, this.model);
    const modelResource = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
    const taskType = kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
    const headers = { 'content-type': 'application/json' };
    if (this.#apiKey) headers['x-goog-api-key'] = this.#apiKey;

    const allVectors = [];
    let totalTokens = 0;
    let expectedDim = this.dim;

    if (url.pathname.endsWith(':embedContent')) {
      for (const rawText of texts) {
        const text = String(rawText ?? '');
        const body = await fetchJsonWithTimeout(
          url,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: modelResource,
              content: { parts: [{ text }] },
              taskType,
            }),
          },
          {
            timeoutMs: this.timeoutMs,
            fetchImpl: this.#fetchImpl,
            providerName: this.name,
            secrets: [this.#apiKey],
          },
        );
        if (!body?.embedding || !Array.isArray(body.embedding.values)) {
          throw makeSanitizedError(`${this.name} embedding shape mismatch`, { secrets: [this.#apiKey] });
        }
        const validated = validateVectorBatch([body.embedding.values], 1, expectedDim, this.name);
        expectedDim = validated.dim;
        if (this.dim === null && validated.dim > 0) this.dim = validated.dim;
        allVectors.push(validated.vectors[0]);

        const reportedTokens = Number(body?.usageMetadata?.totalTokenCount ?? body?.usage?.total_tokens);
        totalTokens += Number.isFinite(reportedTokens) && reportedTokens >= 0
          ? reportedTokens
          : estimateTokens(text);
      }
      return { vectors: allVectors, model: this.model, tokensUsed: totalTokens };
    }

    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const slice = texts.slice(i, i + this.maxBatchSize).map((t) => String(t ?? ''));
      const requests = slice.map((text) => ({
        model: modelResource,
        content: { parts: [{ text }] },
        taskType,
      }));
      const body = await fetchJsonWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ requests }),
        },
        {
          timeoutMs: this.timeoutMs,
          fetchImpl: this.#fetchImpl,
          providerName: this.name,
          secrets: [this.#apiKey],
        },
      );

      let rawVecs = null;
      if (Array.isArray(body?.embeddings)) {
        rawVecs = body.embeddings.map((item) => item?.values);
      } else if (body?.embedding && Array.isArray(body.embedding.values) && slice.length === 1) {
        rawVecs = [body.embedding.values];
      } else {
        throw makeSanitizedError(`${this.name} embedding shape mismatch`, { secrets: [this.#apiKey] });
      }

      const validated = validateVectorBatch(rawVecs, slice.length, expectedDim, this.name);
      expectedDim = validated.dim;
      if (this.dim === null && validated.dim > 0) this.dim = validated.dim;
      allVectors.push(...validated.vectors);

      const reportedTokens = Number(body?.usageMetadata?.totalTokenCount ?? body?.usage?.total_tokens);
      totalTokens += Number.isFinite(reportedTokens) && reportedTokens >= 0
        ? reportedTokens
        : estimateBatchTokens(slice);
    }

    return { vectors: allVectors, model: this.model, tokensUsed: totalTokens };
  }
}

/** Voyage provider (/v1/embeddings with the input_type field: 'query' | 'document'). */
export class VoyageEmbeddingProvider {
  #apiKey;
  #fetchImpl;

  constructor({
    name = 'voyage',
    endpoint,
    apiKey = '',
    model = 'voyage-3-lite',
    dim = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBatchSize = 128,
    pricePerMillionTokensUsd = 0.02,
    allowRemote = false,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.name = String(name || 'voyage');
    this.endpoint = parseEndpoint(endpoint, allowRemote, this.name);
    this.#apiKey = String(apiKey ?? '');
    this.model = String(model || 'voyage-3-lite');
    this.dim = dim === null || dim === undefined ? null : Number(dim);
    this.timeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxBatchSize = Math.max(1, Math.min(128, Number(maxBatchSize) || 128));
    this.pricePerMillionTokensUsd = Math.max(0, Number(pricePerMillionTokensUsd ?? 0.02));
    this.allowRemote = allowRemote === true;
    this.protocol = 'voyage';
    this.#fetchImpl = fetchImpl;
  }

  toJSON() {
    return {
      name: this.name,
      model: this.model,
      dim: this.dim,
      protocol: this.protocol,
      pricePerMillionTokensUsd: this.pricePerMillionTokensUsd,
      allowRemote: this.allowRemote,
    };
  }

  async embed(texts, { kind = 'passage' } = {}) {
    if (!Array.isArray(texts)) throw invalid('texts must be an array');
    if (texts.length === 0) return { vectors: [], model: this.model, tokensUsed: 0 };

    const url = resolveOpenAIPath(this.endpoint, '/v1/embeddings');
    const inputType = kind === 'query' ? 'query' : 'document';
    const headers = { 'content-type': 'application/json' };
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;

    const allVectors = [];
    let totalTokens = 0;
    let resolvedModel = this.model;
    let expectedDim = this.dim;

    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const input = texts.slice(i, i + this.maxBatchSize).map((t) => String(t ?? ''));
      const body = await fetchJsonWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: this.model, input, input_type: inputType }),
        },
        {
          timeoutMs: this.timeoutMs,
          fetchImpl: this.#fetchImpl,
          providerName: this.name,
          secrets: [this.#apiKey],
        },
      );

      if (!Array.isArray(body?.data) || body.data.length !== input.length) {
        throw makeSanitizedError(`${this.name} embedding shape mismatch`, { secrets: [this.#apiKey] });
      }
      const ordered = body.data
        .map((item, idx) => ({ item, idx }))
        .sort((a, b) => (a.item?.index ?? a.idx) - (b.item?.index ?? b.idx));
      const rawVecs = ordered.map(({ item }) => item?.embedding);
      const validated = validateVectorBatch(rawVecs, input.length, expectedDim, this.name);
      expectedDim = validated.dim;
      if (this.dim === null && validated.dim > 0) this.dim = validated.dim;
      allVectors.push(...validated.vectors);

      if (typeof body.model === 'string' && body.model) resolvedModel = body.model;
      const reportedTokens = Number(body?.usage?.total_tokens);
      totalTokens += Number.isFinite(reportedTokens) && reportedTokens >= 0
        ? reportedTokens
        : estimateBatchTokens(input);
    }

    return { vectors: allVectors, model: resolvedModel, tokensUsed: totalTokens };
  }
}

function attachVectorMeta(vectors, { model, dim, provider }) {
  Object.defineProperties(vectors, {
    model: { value: model, enumerable: false, configurable: true },
    dim: { value: dim, enumerable: false, configurable: true },
    provider: { value: provider, enumerable: false, configurable: true },
  });
  return vectors;
}

/**
 * Embedding & rerank router directly compatible with DeepseaMemoryEngine.
 * Supports an ordered fallback chain, an LRU + SQLite content-hash cache, a USD budget ceiling and independent circuit breakers.
 */
export class EmbeddingRouter {
  #cacheEncKey;

  constructor({
    providers = [],
    db = null,
    encryptionKey = null,
    cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    sqliteCacheMaxEntries = null,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    maxBudgetUsd = null,
    breakerThreshold = DEFAULT_BREAKER_THRESHOLD,
    breakerCooldownMs = DEFAULT_BREAKER_COOLDOWN_MS,
    now = Date.now,
  } = {}) {
    const list = Array.isArray(providers) && providers.length > 0 ? [...providers] : [new HashingEncoder()];
    this._now = typeof now === 'function' ? now : Date.now;
    this.cacheMaxEntries = Math.max(0, Math.floor(Number(cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES)));
    this.sqliteCacheMaxEntries = sqliteCacheMaxEntries === null || sqliteCacheMaxEntries === undefined
      ? Math.max(this.cacheMaxEntries, DEFAULT_SQLITE_CACHE_MAX_ENTRIES)
      : Math.max(0, Math.floor(Number(sqliteCacheMaxEntries)));
    this.cacheTtlMs = cacheTtlMs === null || cacheTtlMs === undefined
      ? 0
      : Math.max(0, Math.floor(Number(cacheTtlMs)));
    this.maxBudgetUsd = maxBudgetUsd === null || maxBudgetUsd === undefined ? null : Math.max(0, Number(maxBudgetUsd));
    this.breakerThreshold = Math.max(1, Math.floor(Number(breakerThreshold) || DEFAULT_BREAKER_THRESHOLD));
    this.breakerCooldownMs = Math.max(100, Math.floor(Number(breakerCooldownMs) || DEFAULT_BREAKER_COOLDOWN_MS));

    this.#cacheEncKey = encryptionKey ? deriveKey(encryptionKey) : null;
    this._db = db || null;
    this._lru = new Map();
    this._sqliteCacheWrites = 0;

    if (this._db) {
      this._db.exec(EMBEDDING_CACHE_SCHEMA_SQL);
      this._stmtGet = this._db.prepare('SELECT model, dim, vec, last_used_at FROM embedding_cache WHERE cache_key = ?');
      this._stmtTouch = this._db.prepare('UPDATE embedding_cache SET last_used_at = ? WHERE cache_key = ?');
      this._stmtDeleteKey = this._db.prepare('DELETE FROM embedding_cache WHERE cache_key = ?');
      this._stmtCountCache = this._db.prepare('SELECT COUNT(*) AS n FROM embedding_cache');
      this._stmtPruneExpired = this._db.prepare('DELETE FROM embedding_cache WHERE last_used_at < ?');
      this._stmtPruneOverflow = this._db.prepare(`
        DELETE FROM embedding_cache
        WHERE cache_key IN (
          SELECT cache_key FROM embedding_cache ORDER BY last_used_at ASC, created_at ASC LIMIT ?
        )
      `);
      this._stmtClearAll = this._db.prepare('DELETE FROM embedding_cache');
      this._stmtClearModel = this._db.prepare('DELETE FROM embedding_cache WHERE model = ?');
      this._stmtPut = this._db.prepare(`
        INSERT INTO embedding_cache (cache_key, model, dim, vec, created_at, last_used_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          model = excluded.model,
          dim = excluded.dim,
          vec = excluded.vec,
          last_used_at = excluded.last_used_at
      `);
    }

    this._entries = list.map((provider, index) => {
      if (!provider || typeof provider.embed !== 'function') {
        throw invalid(`provider at index ${index} must implement embed()`);
      }
      const isHash = provider instanceof HashingEncoder;
      return {
        index,
        name: String(provider.name || (isHash ? 'local-hash' : `provider-${index}`)),
        provider,
        effectiveModel: provider.model || null,
        protocol: String(provider.protocol || (isHash ? 'local-hash' : 'custom')),
        pricePerMillionTokensUsd: Math.max(0, Number(provider.pricePerMillionTokensUsd ?? 0)),
        breaker: {
          consecutiveErrors: 0,
          openedUntil: 0,
          halfOpenInFlight: false,
          tripCount: 0,
          lastError: null,
          lastErrorAt: null,
        },
        rerankBreaker: {
          consecutiveErrors: 0,
          openedUntil: 0,
          halfOpenInFlight: false,
          tripCount: 0,
          lastError: null,
          lastErrorAt: null,
        },
        metrics: {
          calls: 0,
          rerankCalls: 0,
          cacheHits: 0,
          cacheMisses: 0,
          tokensUsed: 0,
          billedTokens: 0,
          estimatedUsd: 0,
          errors: 0,
          budgetSkips: 0,
        },
      };
    });

    this.activeProvider = this._entries[0].provider;
    this._activeModel = this._entries[0].effectiveModel;
    this._activeDim = this.activeProvider.dim ?? null;

    this._totalTexts = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._providerCalls = 0;
    this._rerankCalls = 0;
    this._billedTokens = 0;
    this._estimatedUsd = 0;
    this._reservedUsd = 0;
    this._estimatedSavedUsd = 0;
    this._fallbacks = 0;
  }

  get model() {
    return this._activeModel || this.activeProvider?.model || null;
  }

  get dim() {
    return this._activeDim ?? this.activeProvider?.dim ?? null;
  }

  _breakerState(breaker, now) {
    if (breaker.openedUntil > now) return 'open';
    if (breaker.openedUntil > 0 && breaker.openedUntil <= now) return 'half_open';
    return 'closed';
  }

  _recordFailure(breaker, now, message) {
    const wasHalfOpen = breaker.openedUntil > 0 && breaker.openedUntil <= now;
    breaker.halfOpenInFlight = false;
    breaker.consecutiveErrors += 1;
    breaker.lastError = sanitizeSecrets(message);
    breaker.lastErrorAt = now;
    if (wasHalfOpen || breaker.consecutiveErrors >= this.breakerThreshold) {
      breaker.openedUntil = now + this.breakerCooldownMs;
      breaker.tripCount += 1;
    }
  }

  _recordSuccess(breaker) {
    breaker.halfOpenInFlight = false;
    breaker.consecutiveErrors = 0;
    breaker.openedUntil = 0;
    breaker.lastError = null;
  }

  _cacheKey(model, kind, text) {
    return sha256(`${model}|${kind}|${text}`);
  }

  _lruGet(key) {
    if (!this._lru.has(key)) return null;
    const entry = this._lru.get(key);
    const now = this._now();
    if (this.cacheTtlMs > 0 && entry.lastUsedAt && (now - entry.lastUsedAt) > this.cacheTtlMs) {
      this._lru.delete(key);
      return null;
    }
    entry.lastUsedAt = now;
    this._lru.delete(key);
    this._lru.set(key, entry);
    return entry;
  }

  _lruSet(key, entry) {
    if (this.cacheMaxEntries <= 0) return;
    if (this._lru.has(key)) this._lru.delete(key);
    this._lru.set(key, { ...entry, lastUsedAt: entry.lastUsedAt ?? this._now() });
    while (this._lru.size > this.cacheMaxEntries) {
      const oldest = this._lru.keys().next().value;
      this._lru.delete(oldest);
    }
  }

  pruneCache({ now = this._now() } = {}) {
    let evictedMem = 0;
    if (this.cacheTtlMs > 0) {
      const cutoff = now - this.cacheTtlMs;
      for (const [k, v] of [...this._lru.entries()]) {
        if (v.lastUsedAt && v.lastUsedAt < cutoff) {
          this._lru.delete(k);
          evictedMem += 1;
        }
      }
    }
    let evictedDb = 0;
    if (this._db) {
      if (this.cacheTtlMs > 0) {
        evictedDb += this._stmtPruneExpired.run(now - this.cacheTtlMs).changes;
      }
      if (this.sqliteCacheMaxEntries === 0) {
        evictedDb += this._stmtClearAll.run().changes;
      } else if (this.sqliteCacheMaxEntries > 0) {
        const count = this._stmtCountCache.get().n;
        if (count > this.sqliteCacheMaxEntries) {
          evictedDb += this._stmtPruneOverflow.run(count - this.sqliteCacheMaxEntries).changes;
        }
      }
    }
    return { evictedMem, evictedDb };
  }

  clearCache({ model = null } = {}) {
    let clearedMem = 0;
    if (model) {
      for (const [k, v] of [...this._lru.entries()]) {
        if (v.model === model) {
          this._lru.delete(k);
          clearedMem += 1;
        }
      }
    } else {
      clearedMem = this._lru.size;
      this._lru.clear();
    }
    let clearedDb = 0;
    if (this._db) {
      clearedDb = model
        ? this._stmtClearModel.run(model).changes
        : this._stmtClearAll.run().changes;
    }
    return { clearedMem, clearedDb };
  }

  _cacheGet(key, expectedModel) {
    const mem = this._lruGet(key);
    if (mem && mem.model === expectedModel) return mem;
    if (!this._db) return null;
    const row = this._stmtGet.get(key);
    if (!row || row.model !== expectedModel || !row.vec) return null;
    const now = this._now();
    if (this.cacheTtlMs > 0 && row.last_used_at && (now - row.last_used_at) > this.cacheTtlMs) {
      this._stmtDeleteKey.run(key);
      return null;
    }

    let rawBuf;
    if (this.#cacheEncKey) {
      rawBuf = decryptVectorBlob(this.#cacheEncKey, row.vec, `${expectedModel}|${key}`);
      if (!rawBuf) return null;
    } else {
      rawBuf = row.vec;
      if (rawBuf.byteLength !== row.dim * 4) return null;
    }
    const f32 = blobToVec(rawBuf);
    if (f32.length !== row.dim || f32.length === 0) return null;

    const vec = Array.from(f32);
    this._stmtTouch.run(now, key);
    const entry = { model: row.model, dim: row.dim, vec, lastUsedAt: now };
    this._lruSet(key, entry);
    return entry;
  }

  _cachePut(key, model, vec) {
    const dim = vec.length;
    const now = this._now();
    const entry = { model, dim, vec, lastUsedAt: now };
    this._lruSet(key, entry);
    if (!this._db || this.sqliteCacheMaxEntries <= 0) return;
    const rawBuf = vecToBlob(vec);
    const storedBuf = this.#cacheEncKey
      ? encryptVectorBlob(this.#cacheEncKey, rawBuf, `${model}|${key}`)
      : rawBuf;
    this._stmtPut.run(key, model, dim, storedBuf, now, now);
    this._sqliteCacheWrites += 1;
    const pruneEvery = this.sqliteCacheMaxEntries <= 200 ? 1 : 32;
    if (this._sqliteCacheWrites % pruneEvery === 0) {
      this.pruneCache({ now });
    }
  }

  _wouldExceedBudget(pricePerMillion, estimatedTokensForCall) {
    if (this.maxBudgetUsd === null || pricePerMillion <= 0) return false;
    const committed = this._estimatedUsd + this._reservedUsd;
    if (committed >= this.maxBudgetUsd) return true;
    const projectedCost = (estimatedTokensForCall / 1_000_000) * pricePerMillion;
    return committed + projectedCost > this.maxBudgetUsd;
  }

  async _invokeProviderEmbed(entry, missTexts, kind) {
    const raw = await entry.provider.embed(missTexts, { kind });
    let rawVectors;
    let resolvedModel;
    let tokensUsed;

    if (Array.isArray(raw)) {
      rawVectors = raw;
      resolvedModel = entry.provider.model;
      tokensUsed = estimateBatchTokens(missTexts);
    } else if (raw && Array.isArray(raw.vectors)) {
      rawVectors = raw.vectors;
      resolvedModel = typeof raw.model === 'string' && raw.model ? raw.model : entry.provider.model;
      tokensUsed = Number.isFinite(Number(raw.tokensUsed)) && Number(raw.tokensUsed) >= 0
        ? Number(raw.tokensUsed)
        : estimateBatchTokens(missTexts);
    } else {
      throw new Error(`${entry.name} returned invalid embed payload`);
    }

    const expectedDim = entry.provider.dim ?? null;
    const validated = validateVectorBatch(rawVectors, missTexts.length, expectedDim, entry.name);
    return { vectors: validated.vectors, dim: validated.dim, model: resolvedModel, tokensUsed };
  }

  async embedWithMeta(texts, { kind = 'passage' } = {}) {
    if (!Array.isArray(texts)) throw invalid('texts must be an array');
    if (texts.length === 0) {
      const empty = attachVectorMeta([], { model: this.model, dim: this.dim || 0, provider: this._activeName() });
      return {
        vectors: empty,
        model: this.model,
        dim: this.dim || 0,
        provider: this._activeName(),
        cacheHits: 0,
        cacheMisses: 0,
        tokensUsed: 0,
        estimatedUsd: 0,
        fallbackUsed: false,
      };
    }

    const normalizedTexts = texts.map((t) => String(t ?? ''));
    const errors = [];

    for (let idx = 0; idx < this._entries.length; idx += 1) {
      const entry = this._entries[idx];
      const now = this._now();

      const bState = this._breakerState(entry.breaker, now);
      if (bState === 'open') {
        errors.push(`${entry.name}: breaker open`);
        continue;
      }
      if (bState === 'half_open' && entry.breaker.halfOpenInFlight) {
        errors.push(`${entry.name}: breaker half-open probe in flight`);
        continue;
      }

      const providerModel = entry.effectiveModel || entry.provider.model;
      const price = entry.pricePerMillionTokensUsd;

      // If a paid provider already exhausted its budget, skip it outright to keep the model space consistent
      if (price > 0 && this.maxBudgetUsd !== null && (this._estimatedUsd + this._reservedUsd) >= this.maxBudgetUsd) {
        entry.metrics.budgetSkips += 1;
        errors.push(`${entry.name}: budget exceeded`);
        continue;
      }

      // Look up the whole batch in this provider's own model space (never mix models)
      const resolved = new Array(normalizedTexts.length);
      const uniqueMissTexts = [];
      const uniqueMissKeys = [];
      const missIndexByKey = new Map();
      const missSlots = [];
      let localHits = 0;
      let hitTokensEstimate = 0;
      let batchDim = null;
      let dimConflict = false;

      for (let i = 0; i < normalizedTexts.length; i += 1) {
        const text = normalizedTexts[i];
        const key = this._cacheKey(providerModel, kind, text);
        const cached = this._cacheGet(key, providerModel);
        if (cached) {
          if (batchDim !== null && cached.dim !== batchDim) {
            dimConflict = true;
            break;
          }
          batchDim = cached.dim;
          resolved[i] = cached.vec.slice();
          localHits += 1;
          hitTokensEstimate += estimateTokens(text);
        } else if (missIndexByKey.has(key)) {
          missSlots.push({ slot: i, missIdx: missIndexByKey.get(key) });
          localHits += 1;
          hitTokensEstimate += estimateTokens(text);
        } else {
          const missIdx = uniqueMissTexts.length;
          missIndexByKey.set(key, missIdx);
          uniqueMissTexts.push(text);
          uniqueMissKeys.push(key);
          missSlots.push({ slot: i, missIdx });
        }
      }

      if (dimConflict) {
        this._recordFailure(entry.breaker, now, `${entry.name}: cached vector dimension conflict`);
        entry.metrics.errors += 1;
        errors.push(`${entry.name}: cached vector dimension conflict`);
        continue;
      }

      const localMisses = uniqueMissTexts.length;

      // Check & reserve the estimated budget BEFORE awaiting a paid network call to prevent concurrent overruns
      let reservedForCall = 0;
      if (localMisses > 0) {
        const estMissTokens = estimateBatchTokens(uniqueMissTexts);
        if (this._wouldExceedBudget(price, estMissTokens)) {
          entry.metrics.budgetSkips += 1;
          errors.push(`${entry.name}: projected cost exceeds maxBudgetUsd`);
          continue;
        }
        if (price > 0 && this.maxBudgetUsd !== null) {
          reservedForCall = (estMissTokens / 1_000_000) * price;
          this._reservedUsd += reservedForCall;
        }
      }

      let finalModel = providerModel;
      let tokensUsed = 0;
      let callCostUsd = 0;
      let madeProviderCall = false;

      if (localMisses > 0) {
        const claimedHalfOpen = bState === 'half_open';
        if (claimedHalfOpen) entry.breaker.halfOpenInFlight = true;
        try {
          const res = await this._invokeProviderEmbed(entry, uniqueMissTexts, kind);
          if (batchDim !== null && res.dim !== batchDim) {
            throw new Error(`${entry.name} dimension mismatch with cached vectors (${res.dim} vs ${batchDim})`);
          }
          finalModel = res.model || providerModel;
          if (localHits > 0 && finalModel !== providerModel) {
            throw new Error(`${entry.name} model mismatch with cached vectors (${finalModel} vs ${providerModel})`);
          }
          batchDim = res.dim;
          tokensUsed = res.tokensUsed;
          madeProviderCall = true;
          entry.effectiveModel = finalModel;

          for (const { slot, missIdx } of missSlots) {
            resolved[slot] = res.vectors[missIdx].slice();
          }
          for (let m = 0; m < uniqueMissTexts.length; m += 1) {
            const storeKey = finalModel === providerModel
              ? uniqueMissKeys[m]
              : this._cacheKey(finalModel, kind, uniqueMissTexts[m]);
            this._cachePut(storeKey, finalModel, res.vectors[m]);
          }
        } catch (err) {
          this._recordFailure(entry.breaker, this._now(), err?.message || 'provider embed failed');
          entry.metrics.errors += 1;
          errors.push(`${entry.name}: ${entry.breaker.lastError}`);
          continue;
        } finally {
          if (reservedForCall > 0) {
            this._reservedUsd = Math.max(0, this._reservedUsd - reservedForCall);
          }
          if (claimedHalfOpen) entry.breaker.halfOpenInFlight = false;
        }
      }

      // Fully succeeded within a single model space
      if (madeProviderCall) this._recordSuccess(entry.breaker);
      this.activeProvider = entry.provider;
      this._activeModel = finalModel;
      this._activeDim = batchDim ?? entry.provider.dim ?? null;

      this._totalTexts += normalizedTexts.length;
      this._cacheHits += localHits;
      this._cacheMisses += localMisses;
      entry.metrics.cacheHits += localHits;
      entry.metrics.cacheMisses += localMisses;

      if (localHits > 0 && price > 0) {
        this._estimatedSavedUsd += (hitTokensEstimate / 1_000_000) * price;
      }

      if (madeProviderCall) {
        this._providerCalls += 1;
        entry.metrics.calls += 1;
        entry.metrics.tokensUsed += tokensUsed;
        if (price > 0) {
          callCostUsd = (tokensUsed / 1_000_000) * price;
          this._billedTokens += tokensUsed;
          this._estimatedUsd += callCostUsd;
          entry.metrics.billedTokens += tokensUsed;
          entry.metrics.estimatedUsd += callCostUsd;
        }
      }

      const fallbackUsed = idx > 0;
      if (fallbackUsed) this._fallbacks += 1;

      const tagged = attachVectorMeta(resolved, {
        model: finalModel,
        dim: batchDim ?? 0,
        provider: entry.name,
      });

      return {
        vectors: tagged,
        model: finalModel,
        dim: batchDim ?? 0,
        provider: entry.name,
        cacheHits: localHits,
        cacheMisses: localMisses,
        tokensUsed,
        estimatedUsd: round10(callCostUsd),
        fallbackUsed,
      };
    }

    const err = memoryError(8, sanitizeSecrets(`all embedding providers failed: ${errors.join('; ')}`));
    err.statusCode = err.status;
    throw err;
  }

  async embed(texts, opts = {}) {
    const res = await this.embedWithMeta(texts, opts);
    return res.vectors;
  }

  async rerank(query, documents, opts = {}) {
    if (!Array.isArray(documents)) throw invalid('documents must be an array');
    if (documents.length === 0) return [];

    const candidates = this._entries.filter((e) => typeof e.provider.rerank === 'function');
    if (candidates.length === 0) {
      const err = plainError('NOT_FOUND', 'no rerank provider configured');
      err.statusCode = 404;
      throw err;
    }

    let lastErr = null;
    let onlyNotFound = true;

    for (const entry of candidates) {
      const now = this._now();
      const bState = this._breakerState(entry.breaker, now);
      const rbState = this._breakerState(entry.rerankBreaker, now);
      if (bState === 'open' || rbState === 'open') {
        continue;
      }
      if (rbState === 'half_open' && entry.rerankBreaker.halfOpenInFlight) {
        continue;
      }
      const claimedHalfOpen = rbState === 'half_open';
      if (claimedHalfOpen) entry.rerankBreaker.halfOpenInFlight = true;
      try {
        const results = await entry.provider.rerank(query, documents, opts);
        this._recordSuccess(entry.rerankBreaker);
        this._rerankCalls += 1;
        entry.metrics.rerankCalls += 1;
        return results;
      } catch (err) {
        const status = err?.statusCode ?? err?.status ?? null;
        if (status === 404) {
          lastErr = err;
          continue;
        }
        onlyNotFound = false;
        this._recordFailure(entry.rerankBreaker, this._now(), err?.message || 'rerank failed');
        lastErr = err;
      } finally {
        if (claimedHalfOpen) entry.rerankBreaker.halfOpenInFlight = false;
      }
    }

    if (onlyNotFound || !lastErr) {
      const err = plainError('NOT_FOUND', 'no healthy rerank provider available');
      err.statusCode = 404;
      throw err;
    }
    const safe = makeSanitizedError(lastErr.message || 'all rerank providers failed', {
      statusCode: lastErr.statusCode ?? lastErr.status ?? 503,
    });
    throw safe;
  }

  _activeName() {
    const active = this._entries.find((e) => e.provider === this.activeProvider);
    return active ? active.name : null;
  }

  stats() {
    const now = this._now();
    const lookups = this._cacheHits + this._cacheMisses;
    const cacheHitRate = lookups > 0 ? round6(this._cacheHits / lookups) : 0;

    return {
      activeModel: this.model,
      activeDim: this.dim,
      activeProvider: this._activeName(),
      totalTexts: this._totalTexts,
      cacheHits: this._cacheHits,
      cacheMisses: this._cacheMisses,
      cacheHitRate,
      cacheSize: this._lru.size,
      cacheMaxEntries: this.cacheMaxEntries,
      sqliteCacheEnabled: Boolean(this._db),
      providerCalls: this._providerCalls,
      rerankCalls: this._rerankCalls,
      billedTokens: this._billedTokens,
      estimatedUsd: round10(this._estimatedUsd),
      reservedUsd: round10(this._reservedUsd),
      estimatedSavedUsd: round10(this._estimatedSavedUsd),
      maxBudgetUsd: this.maxBudgetUsd,
      budgetRemainingUsd: this.maxBudgetUsd === null ? null : round10(Math.max(0, this.maxBudgetUsd - this._estimatedUsd - this._reservedUsd)),
      budgetExceeded: this.maxBudgetUsd !== null && (this._estimatedUsd + this._reservedUsd) >= this.maxBudgetUsd,
      fallbacks: this._fallbacks,
      providers: this._entries.map((entry) => {
        const bState = this._breakerState(entry.breaker, now);
        const rbState = this._breakerState(entry.rerankBreaker, now);
        return {
          name: entry.name,
          model: entry.effectiveModel || entry.provider.model,
          dim: entry.provider.dim ?? null,
          protocol: entry.protocol,
          pricePerMillionTokensUsd: entry.pricePerMillionTokensUsd,
          active: entry.provider === this.activeProvider,
          healthy: bState !== 'open',
          breakerState: bState,
          consecutiveErrors: entry.breaker.consecutiveErrors,
          openedUntil: bState === 'open' ? entry.breaker.openedUntil : null,
          tripCount: entry.breaker.tripCount,
          lastError: entry.breaker.lastError,
          rerankSupported: typeof entry.provider.rerank === 'function',
          rerankBreakerState: rbState,
          calls: entry.metrics.calls,
          rerankCalls: entry.metrics.rerankCalls,
          cacheHits: entry.metrics.cacheHits,
          cacheMisses: entry.metrics.cacheMisses,
          tokensUsed: entry.metrics.tokensUsed,
          billedTokens: entry.metrics.billedTokens,
          estimatedUsd: round10(entry.metrics.estimatedUsd),
          errors: entry.metrics.errors,
          budgetSkips: entry.metrics.budgetSkips,
        };
      }),
    };
  }
}
