// HTTP client for the image/video reader: vision model (/v1/chat/completions, image_url as a data URI) and
// transcription (/v1/audio/transcriptions, multipart built with the standard library).
// Loopback endpoints only by default (anti-SSRF); allowRemote enables external endpoints and then https is mandatory.
// Never logs media content, descriptions or API keys.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_RESPONSE_BYTES = 1024 * 1024;

const VISION_PROMPT = 'You read one image so it can be stored in text memory. Return exactly one JSON object of the form '
  + '{"description": "...", "visibleText": "..."}. "description" is a short, truthful description of what is seen '
  + '(objects, brands, counts, setting). "visibleText" is the legible text in the image; use an empty string if there is none. '
  + 'Do not identify people by their faces and do not guess at anything not visible.';

function stripCodeFences(raw) {
  const s = String(raw ?? '').trim();
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : s;
}

/** Error from the endpoint: `transient` says whether to retry (timeout, network, 408/429/5xx) or it is permanent. */
function clientError(message, { status, transient }) {
  const err = new Error(message);
  if (status !== undefined) err.status = status;
  err.transient = transient;
  return err;
}

async function readBounded(res) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    try { await res.body?.cancel?.(); } catch { /* ignore: only closing the stream */ }
    throw clientError('media endpoint response too large', { transient: false });
  }
  // Read as a stream and stop as soon as the cap is exceeded: do not build the whole response in memory and check afterwards.
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          try { await reader.cancel(); } catch { /* ignore: only closing the stream */ }
          throw clientError('media endpoint response too large', { transient: false });
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw clientError('media endpoint response too large', { transient: false });
  return text;
}

export class HttpMediaClient {
  constructor({ endpoint, apiKey = '', visionModel = '', transcribeModel = '', reasoningEffort = '', timeoutMs = 60_000, allowRemote = false } = {}) {
    if (!endpoint || (typeof endpoint !== 'string' && !(endpoint instanceof URL))) {
      throw new TypeError('media endpoint URL is required');
    }
    const url = endpoint instanceof URL ? new URL(endpoint.href) : new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('media endpoint must use http or https');
    if (url.username || url.password) throw new TypeError('media endpoint must not contain embedded credentials');
    const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
    if (!allowRemote && !isLoopback) throw new TypeError('media endpoint must be loopback unless allowRemote is true');
    if (allowRemote && !isLoopback && url.protocol !== 'https:') throw new TypeError('remote media endpoint must use https');
    this.endpoint = url;
    this.apiKey = String(apiKey || '');
    this.visionModel = String(visionModel || '');
    this.transcribeModel = String(transcribeModel || '');
    this.reasoningEffort = String(reasoningEffort || '');
    const t = Number(timeoutMs);
    this.timeoutMs = Number.isFinite(t) ? Math.max(50, Math.min(300_000, Math.floor(t))) : 60_000;
    this.allowRemote = Boolean(allowRemote);
  }

  get canDescribe() {
    return Boolean(this.visionModel);
  }

  get canTranscribe() {
    return Boolean(this.transcribeModel);
  }

  async #post(path, { headers, body }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const h = { ...headers };
      if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
      let res;
      try {
        res = await fetch(new URL(path, this.endpoint), { method: 'POST', headers: h, body, signal: ctrl.signal, redirect: 'error' });
      } catch (err) {
        throw clientError(`media endpoint unreachable: ${err?.name === 'AbortError' ? 'timeout' : 'network error'}`, { transient: true });
      }
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch { /* ignore: only closing the stream */ }
        const transient = res.status === 408 || res.status === 429 || res.status >= 500;
        throw clientError(`media endpoint status ${res.status}`, { status: res.status, transient });
      }
      try {
        return await readBounded(res);
      } catch (err) {
        if (typeof err?.transient === 'boolean') throw err;
        throw clientError('media endpoint response interrupted', { transient: true });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** @returns {Promise<{description: string, visibleText: string}>} */
  async describeImage({ mime, bytes, hint = '' } = {}) {
    if (!this.canDescribe) throw clientError('vision model is not configured', { transient: false });
    const dataUri = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
    const userContent = [{ type: 'image_url', image_url: { url: dataUri } }];
    if (hint) userContent.unshift({ type: 'text', text: `Context hint: ${String(hint).slice(0, 500)}` });
    const text = await this.#post('/v1/chat/completions', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: this.visionModel,
        ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
        temperature: 0.1,
        messages: [
          { role: 'system', content: VISION_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
    });
    let data;
    try { data = JSON.parse(text); } catch { throw clientError('media endpoint returned invalid JSON', { transient: false }); }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw clientError('media endpoint returned an empty description', { transient: false });
    try {
      const parsed = JSON.parse(stripCodeFences(content));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
          visibleText: typeof parsed.visibleText === 'string' ? parsed.visibleText.trim() : '',
        };
      }
    } catch {
      // the model returned plain text: treat all of it as the description
    }
    return { description: content.trim(), visibleText: '' };
  }

  /** @returns {Promise<{text: string}>} */
  async transcribe({ bytes, mime = 'audio/wav' } = {}) {
    if (!this.canTranscribe) throw clientError('transcribe model is not configured', { transient: false });
    const boundary = `----deepsea${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
    const ext = mime === 'audio/wav' ? 'wav' : 'bin';
    const head = (name, extra = '') => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n`;
    const body = Buffer.concat([
      Buffer.from(`${head('model')}\r\n${this.transcribeModel}\r\n`),
      Buffer.from(`${head('response_format')}\r\njson\r\n`),
      Buffer.from(`${head('file', `; filename="audio.${ext}"`)}Content-Type: ${mime}\r\n\r\n`),
      Buffer.from(bytes),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const text = await this.#post('/v1/audio/transcriptions', {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    let data;
    try { data = JSON.parse(text); } catch { throw clientError('media endpoint returned invalid JSON', { transient: false }); }
    return { text: typeof data?.text === 'string' ? data.text.trim() : '' };
  }
}
