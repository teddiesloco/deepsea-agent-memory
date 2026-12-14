// Local vector encoder. Default: deterministic feature hashing (no network, no external model).
// Optional: loopback HTTP client to an ONNX sidecar (POST /v1/embeddings or POST /embed).
import { createHash } from 'node:crypto';
import { fold } from './text.js';

export const HASH_ENCODER_DIM = 256;

/** Hashing encoder: diacritic-folded words + word bigrams + character trigrams, L2-normalized. Fixed model hash. */
export class HashingEncoder {
  constructor({ dim = HASH_ENCODER_DIM } = {}) {
    this.dim = dim;
    this.model = `hash-features-v1-${dim}`;
  }

  async embed(texts, _opts = {}) {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text) {
    const v = new Float64Array(this.dim);
    const words = fold(text).match(/[\p{L}\p{N}]+/gu) || [];
    const add = (feature, weight) => {
      const h = createHash('sha256').update(feature).digest();
      const idx = h.readUInt32BE(0) % this.dim;
      v[idx] += (h[4] & 1 ? 1 : -1) * weight;
    };
    for (let i = 0; i < words.length; i += 1) {
      add(`w:${words[i]}`, 1);
      if (i + 1 < words.length) add(`b:${words[i]} ${words[i + 1]}`, 0.5);
      const padded = ` ${words[i]} `;
      for (let j = 0; j + 3 <= padded.length; j += 1) add(`c:${padded.slice(j, j + 3)}`, 0.25);
    }
    let norm = 0;
    for (const x of v) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    return Array.from(v, (x) => x / norm);
  }
}

function isE5Model(model) {
  return typeof model === 'string' && /(?:^|\/|-)e5(?:-|$)/i.test(model);
}

/** Loopback sidecar client (ONNX multilingual-e5-small :8091). Only accepts host 127.0.0.1/localhost/::1. */
export class HttpEncoderClient {
  constructor({
    endpoint,
    timeoutMs = 3000,
    rerankTimeoutMs = null,
    supportsRerank = null,
    expectedModel = null,
    protocol = 'auto',
    queryPrefix = null,
    passagePrefix = null,
    maxBatchSize = 8,
  } = {}) {
    const url = new URL(endpoint);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new TypeError('encoder endpoint must be loopback');
    }
    this.endpoint = url;
    this.timeoutMs = timeoutMs;
    this.rerankTimeoutMs = rerankTimeoutMs === null || rerankTimeoutMs === undefined
      ? Math.min(timeoutMs, 1500)
      : Number(rerankTimeoutMs);
    this.supportsRerank = typeof supportsRerank === 'boolean' ? supportsRerank : null;
    this.expectedModel = expectedModel;
    this.model = expectedModel || 'intfloat/multilingual-e5-small';
    this.protocol = protocol;
    this._detectedProtocol = protocol === 'auto' ? null : protocol;
    this.queryPrefix = queryPrefix;
    this.passagePrefix = passagePrefix;
    this.maxBatchSize = Math.max(1, Math.min(64, Number(maxBatchSize) || 8));
  }

  prepareTexts(texts, kind) {
    const useE5 = this.queryPrefix !== null || this.passagePrefix !== null || isE5Model(this.expectedModel || this.model);
    if (!useE5) return texts;
    const prefix = kind === 'query'
      ? (this.queryPrefix ?? 'query: ')
      : (this.passagePrefix ?? 'passage: ');
    if (!prefix) return texts;
    return texts.map((t) => {
      const s = String(t ?? '');
      return /^(?:query|passage):\s*/i.test(s) ? s : `${prefix}${s}`;
    });
  }

  async health() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      let res = await fetch(new URL('/healthz', this.endpoint), { method: 'GET', signal: ctrl.signal, redirect: 'error' });
      if (res.status === 404) {
        if (res.body) await res.body.cancel();
        res = await fetch(new URL('/health', this.endpoint), { method: 'GET', signal: ctrl.signal, redirect: 'error' });
      }
      if (!res.ok) {
        if (res.body) await res.body.cancel();
        throw new Error(`encoder health status ${res.status}`);
      }
      const body = await res.json();
      if (body?.model && !this.expectedModel) this.model = body.model;
      if (typeof body?.capabilities?.rerank === 'boolean') {
        this.supportsRerank = body.capabilities.rerank;
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async embedOpenAI(input, signal) {
    const payload = { input };
    if (this.expectedModel || this.model) payload.model = this.expectedModel || this.model;
    const res = await fetch(new URL('/v1/embeddings', this.endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`encoder status ${res.status}`);
    const body = await res.json();
    if (this.expectedModel && body.model && body.model !== this.expectedModel) throw new Error('encoder model mismatch');
    if (!Array.isArray(body.data) || body.data.length !== input.length) throw new Error('encoder shape mismatch');
    const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = ordered.map((item) => item.embedding);
    if (vectors.some((v) => !Array.isArray(v) || v.length === 0)) throw new Error('encoder vector shape mismatch');
    this.model = body.model || this.model;
    return vectors;
  }

  async embedLegacy(texts, signal) {
    const res = await fetch(new URL('/embed', this.endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts }),
      signal,
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`encoder status ${res.status}`);
    const body = await res.json();
    if (this.expectedModel && body.model !== this.expectedModel) throw new Error('encoder model mismatch');
    if (!Array.isArray(body.vectors) || body.vectors.length !== texts.length) throw new Error('encoder shape mismatch');
    this.model = body.model || this.model;
    return body.vectors;
  }

  async embedBatch(batch, kind) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const input = this.prepareTexts(batch, kind);
      const proto = this._detectedProtocol || this.protocol;
      if (proto === 'legacy') return await this.embedLegacy(input, ctrl.signal);
      const openaiVecs = await this.embedOpenAI(input, ctrl.signal);
      if (openaiVecs !== null) {
        this._detectedProtocol = 'openai';
        return openaiVecs;
      }
      if (proto === 'openai') throw new Error('encoder status 404');
      this._detectedProtocol = 'legacy';
      return await this.embedLegacy(input, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(texts, { kind = 'passage' } = {}) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    if (texts.length <= this.maxBatchSize) return this.embedBatch(texts, kind);
    const all = [];
    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const vecs = await this.embedBatch(texts.slice(i, i + this.maxBatchSize), kind);
      all.push(...vecs);
    }
    return all;
  }

  async rerank(query, documents, { timeoutMs } = {}) {
    if (!Array.isArray(documents) || documents.length === 0) return [];
    const effectiveTimeoutMs = timeoutMs ?? this.rerankTimeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), effectiveTimeoutMs);
    try {
      const res = await fetch(new URL('/v1/rerank', this.endpoint), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, documents }),
        signal: ctrl.signal,
        redirect: 'error',
      });
      if (res.status === 404) {
        if (res.body) await res.body.cancel();
        this.supportsRerank = false;
        const err = new Error('rerank status 404');
        err.statusCode = 404;
        throw err;
      }
      if (!res.ok) {
        if (res.body) await res.body.cancel();
        const err = new Error(`rerank status ${res.status}`);
        err.statusCode = res.status;
        throw err;
      }
      const body = await res.json();
      if (!Array.isArray(body?.results)) throw new Error('rerank shape mismatch');
      this.supportsRerank = true;
      return body.results;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function cosineSim(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export const vecToBlob = (v) => Buffer.from(new Float32Array(v).buffer);
export const blobToVec = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
