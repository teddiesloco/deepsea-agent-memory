# Configuration

DeepSea Memory is configured with environment variables (all prefixed `DEEPSEA_`) and a few CLI flags. Unset variables keep the built-in defaults. Invalid values for mode variables stop startup with a clear error instead of being silently ignored.

- [Core](#core)
- [HTTP server and authentication](#http-server-and-authentication)
- [Embeddings and vectors](#embeddings-and-vectors)
- [Reflection (optional LLM)](#reflection-optional-llm)
- [Background features](#background-features)
- [Image and video memory](#image-and-video-memory)
- [Person profiles](#person-profiles)
- [HTTP-backed MCP bridge](#http-backed-mcp-bridge)
- [Per-scope settings](#per-scope-settings)
- [CLI reference](#cli-reference)

Boolean variables accept `1` or `true` unless noted otherwise.

## Core

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_ENCRYPTION_KEY` | required for a file database | Master key for AES-256-GCM encryption at rest. Must be 64 hex characters (generate with `openssl rand -hex 32`) or a passphrase of at least 32 characters. Shorter values and unexpanded placeholders such as `${DEEPSEA_ENCRYPTION_KEY}` are rejected at startup. With an in-memory database and no key, a random throwaway key is generated. |
| `DEEPSEA_DB_PATH` | `:memory:` | SQLite database file. The `--db` flag takes precedence. Parent directories are created automatically. |
| `DEEPSEA_SCOPE_KEY` | derived from the encryption key | Separate secret for the keyed HMAC used by the lexical and entity indexes and evidence-handle signatures. |
| `DEEPSEA_PRINCIPAL_ID` | `owner` | Principal used by CLI commands, the MCP server and `DEEPSEA_BEARER_TOKEN`. |
| `DEEPSEA_OWNERS` | value of `DEEPSEA_PRINCIPAL_ID` | Comma-separated owner principals. Owners can create scopes, grant `admin`, change system-wide settings and issue access tokens. |
| `DEEPSEA_SCOPES` | none | Comma-separated scopes granted to `DEEPSEA_PRINCIPAL_ID` at startup (`admin` for owners, `rw` otherwise). Also the list of scopes for scheduled maintenance. |
| `DEEPSEA_MAX_PENDING_JOBS` | `10000` | Cap on pending write jobs in the queue before writes return `429 QUEUE_BACKPRESSURE_LIMIT`. Accepted range `1000`–`500000`. The count is global (all scopes). The background worker, which runs in both `serve` and `mcp`, drains up to 200 jobs per second, so the cap is only reached by sustained writes faster than that or when the encoder is down. |
| `DEEPSEA_AUTO_DISTILL` | off | Set to `1` to distill a passive chat group automatically as soon as its buffer is full (20 turns), instead of waiting for `POST /groups/flush`. Only the exact value `1` enables it. |

## HTTP server and authentication

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_HOST` | `127.0.0.1` | Bind address for `deepsea serve` (`--host` overrides). Keep the loopback default unless a TLS reverse proxy sits in front. |
| `DEEPSEA_PORT` | `8788` | Port for `deepsea serve` (`--port` overrides). `0` picks a free port. |
| `DEEPSEA_BEARER_TOKEN` | none | Static bearer token mapped to `DEEPSEA_PRINCIPAL_ID` with kind `internal`. |
| `DEEPSEA_TOKEN_FILE` | none | Path to a token file (`--tokens` overrides). Either a JSON object `{"<token>": "<principalId>"}` or `{"<token>": {"principalId": "...", "kind": "internal" \| "client" \| "public"}}`, or a file holding a single raw token for `DEEPSEA_PRINCIPAL_ID`. |
| `DEEPSEA_PUBLIC_KEY` | none | Ed25519 public key (PEM text or a path) used to verify signed client keys (`dsk1.*`) issued by `deepsea issue-client-key`. |
| `DEEPSEA_SIGNING_KEY` | none | Ed25519 private key (PEM text or a path) used by `deepsea issue-client-key`. `--key-file` overrides; `--generate-key` creates a new pair. |

Without any static token the server still starts, but only tokens issued through `POST /access-grants/issue` or `deepsea issue-batch` authenticate. Token kinds change the request body limit (`internal` 1 MiB, others 256 KiB) and `public` tokens get a bounded session. See [http-api.md](http-api.md#authentication).

## Embeddings and vectors

By default DeepSea Memory uses a deterministic, offline feature-hashing encoder (`hash-features-v1-256`). No model and no network are needed, but it is feature hashing: it leans on shared words and does not capture meaning. For semantic recall, point it at an embedding model:

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_EMBED_PROVIDER` | unset (built-in encoder) | Embedding preset: `openai-small`, `openai-large`, `bge-m3`, `gemini-embedding`, `voyage-3-lite`, `local-e5` or `local-hash` (same as unset). |
| `DEEPSEA_EMBED_URL` | `DEEPSEA_ENCODER_URL`, then `http://127.0.0.1:8091` | Provider endpoint. OpenAI-compatible presets call `/v1/embeddings`; `gemini-embedding` uses `batchEmbedContents`; `voyage-3-lite` uses Voyage's `/v1/embeddings`. |
| `DEEPSEA_EMBED_API_KEY` | empty | API key for the provider. |
| `DEEPSEA_EMBED_ALLOW_REMOTE` | off | Allow a non-loopback endpoint (HTTPS required). Without it, only `127.0.0.1`, `localhost` and `::1` are accepted. |
| `DEEPSEA_EMBED_MAX_BUDGET_USD` | no limit | Spending ceiling for paid embedding calls, estimated from the preset's price per million tokens. |
| `DEEPSEA_ENCODER_URL` | none | Loopback ONNX/embedding sidecar (`POST /v1/embeddings` or `POST /embed`) used when no provider preset is set. The same sidecar can serve `/v1/rerank` for cross-encoder reranking. |
| `DEEPSEA_ENCODER_MODEL` | preset model | Overrides the model name sent to the provider, or the model name the sidecar must report. |
| `DEEPSEA_ENCODER_TIMEOUT_MS` | `8000` (provider) / `3000` (sidecar) | Request timeout for embedding calls. |
| `DEEPSEA_ANN_THRESHOLD` | `4096` | Vector count per index above which exact search switches to an Int8-quantized IVF-Flat index. |
| `DEEPSEA_VECTOR_CACHE_MAX_MB` | `192` | Memory budget for cached per-scope vector indexes (LRU). The most recently used index is always kept; with the SQLite vector backend a scope whose float matrix exceeds the budget is searched by streaming rows instead of being cached. |
| `DEEPSEA_VECTOR_CACHE_MAX_ENTRIES` | `16` | Maximum number of cached (scope, model) vector indexes (LRU). Also caps the cached matrices of the SQLite vector backend. |

Preset reference (from `src/embedding_router.js`):

| Preset | Model | Dimensions |
|---|---|---|
| `openai-small` | `text-embedding-3-small` | 1536 |
| `openai-large` | `text-embedding-3-large` | 3072 |
| `bge-m3` | `BAAI/bge-m3` | 1024 |
| `gemini-embedding` | `text-embedding-004` | 768 |
| `voyage-3-lite` | `voyage-3-lite` | 512 |
| `local-e5` | `intfloat/multilingual-e5-small` | 384 |
| `local-hash` | `hash-features-v1-256` (built in) | 256 |

Vectors from different models are kept in separate model spaces and never compared with each other.

### External vector store

Vectors are stored in SQLite by default. You can mirror them to Qdrant. External stores receive only `{scopeId, recordId, model, vector}`, never text.

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_VECTOR_BACKEND` | `sqlite` | `sqlite` or `qdrant`. With `sqlite` the backend keeps its own per-scope matrix cache, a second memory budget on top of `DEEPSEA_VECTOR_CACHE_MAX_MB` (same default size). The CLI rejects `pgvector` at startup with a usage error: that backend is library-only and needs a `queryFn` from your own PostgreSQL client (`createVectorBackend({ type: "pgvector", queryFn })`). |
| `DEEPSEA_QDRANT_URL` | `http://127.0.0.1:6333` | Qdrant REST endpoint. |
| `DEEPSEA_QDRANT_COLLECTION` | `deepsea_vectors` | Collection name. |
| `DEEPSEA_QDRANT_API_KEY` | empty | Qdrant API key. |
| `DEEPSEA_QDRANT_TIMEOUT_MS` | `4000` | Request timeout. |
| `DEEPSEA_QDRANT_ALLOW_REMOTE` | off | Allow a non-loopback Qdrant endpoint. |
| `DEEPSEA_VECTOR_DIM` | `384` | Vector dimension for the external collection or table. |
| `DEEPSEA_PGVECTOR_TABLE` | `deepsea_vectors` | Table name for the pgvector backend (library use). |

If the external store fails, a circuit breaker falls back to the local SQLite vectors. `GET /health` reports `vectorBackend` and mirror errors.

## Reflection (optional LLM)

`reflect` and mental models work without any model, using deterministic synthesis. To let an LLM write the synthesis, point DeepSea Memory at an OpenAI-compatible chat endpoint. If the model fails, reflection falls back to the deterministic path.

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_REFLECT_URL` | none | Base URL of an OpenAI-compatible server; `/v1/chat/completions` is called on it. |
| `DEEPSEA_REFLECT_MODEL` | `local-reflect` | Model name. |
| `DEEPSEA_REFLECT_API_KEY` | empty | API key. |
| `DEEPSEA_REFLECT_ALLOW_REMOTE` | off | Allow a non-loopback endpoint (HTTPS required). |

## Background features

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_MAINTENANCE_INTERVAL_MS` | `0` (off) | When set (minimum `60000`), `deepsea serve` runs `consolidate → dream → refresh person profiles` for every scope in `DEEPSEA_SCOPES` on this interval. A failing step is logged and the rest continue; overlapping passes are skipped. Requires `DEEPSEA_SCOPES`. |
| `DEEPSEA_ADMISSION_MODE` | `off` | Admission gate for recall candidates: `off`, `shadow` (log decisions only) or `gate` (drop low-value candidates). The gate only removes a candidate when it is both low-utility and high-confidence, and fails open on errors. |
| `DEEPSEA_ASSOCIATIVE_MODE` | `off` | Bounded associative recall: `off`, `shadow` or `active`. |

Cross-encoder reranking has no environment variable; owners configure it at runtime with `POST /rerank/config` (`mode`: `off`, `auto` or `on`, plus `topK`, `timeoutMs` and weights). It uses the `/v1/rerank` endpoint of the configured encoder and fails open to the original order.

## Image and video memory

Media memory is off until both `DEEPSEA_MEDIA_URL` and `DEEPSEA_VISION_MODEL` are set. Images and videos are described by your vision model, audio is transcribed by your transcription model, and the result becomes a normal text source of kind `media`.

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_MEDIA_URL` | none | OpenAI-compatible endpoint for `/v1/chat/completions` (vision) and `/v1/audio/transcriptions`. |
| `DEEPSEA_VISION_MODEL` | none | Vision model name. Required to enable media memory. |
| `DEEPSEA_TRANSCRIBE_MODEL` | empty | Speech-to-text model for video audio. Empty skips transcription. |
| `DEEPSEA_MEDIA_API_KEY` | empty | API key for the media endpoint. |
| `DEEPSEA_MEDIA_ALLOW_REMOTE` | off | Allow a non-loopback endpoint (HTTPS required). |
| `DEEPSEA_MEDIA_ENABLED` | on when a media client is configured | Install-wide default, `1` or `0`. Owners can override it per scope. |
| `DEEPSEA_MEDIA_STORE_RAW` | `0` | Keep the original bytes (encrypted) after processing, `1` or `0`. Overridable per scope. |
| `DEEPSEA_MEDIA_MAX_BYTES` | `10485760` (10 MiB) | Maximum upload size (capped at 200 MiB). |
| `DEEPSEA_MEDIA_MAX_SECONDS` | `600` | Maximum video length in seconds. |
| `DEEPSEA_MEDIA_MAX_FRAMES` | `12` | Frames sampled from a video (maximum 60). |
| `DEEPSEA_FFMPEG_BIN` | `ffmpeg` | Path to `ffmpeg` (needed for video). |
| `DEEPSEA_FFPROBE_BIN` | `ffprobe` | Path to `ffprobe` (needed for video). |

Accepted types: `image/jpeg`, `image/png`, `image/webp`, `video/mp4`, `video/quicktime`, `video/webm`.

## Person profiles

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_PERSON_PROFILES` | `consent` | `off`, `consent` (build profiles only for people with consent `owner`, `staff` or `consented`) or `all`. Overridable per scope. |
| `DEEPSEA_PERSON_CARD_CHARS` | `600` | Maximum characters of the profile card added to person-aware recall. Range `100`–`4000`. |

## HTTP-backed MCP bridge

`bin/deepsea-http-mcp.mjs` is an MCP stdio server that forwards tool calls to a running `deepsea serve` instead of opening the database itself. See [mcp.md](mcp.md#shared-server-http-backed-bridge).

| Variable | Default | Meaning |
|---|---|---|
| `DEEPSEA_URL` | `http://127.0.0.1:8788` | Base URL of the `deepsea serve` instance. Must be loopback. |
| `DEEPSEA_CLOUD_URL` | none | Fallback for `DEEPSEA_URL` (also loopback-only). |
| `DEEPSEA_TOKEN` | none | Bearer token. `DEEPSEA_API_KEY` is accepted as an alias. |
| `DEEPSEA_TOKEN_FILE` | none | File holding the bearer token (takes precedence over `DEEPSEA_TOKEN`). |
| `DEEPSEA_SCOPE_ID` | none | Default `scopeId` added to tool calls that do not set one. |
| `DEEPSEA_HTTP_TIMEOUT_MS` | `30000` | Request timeout, clamped to `2000`–`120000`. |

## Per-scope settings

Owners can override install-wide defaults per scope with `POST /settings/scope` or the `memory_scope_settings` MCP tool. A value of `null` resets a key to the install default.

| Key | Type | Install default from |
|---|---|---|
| `mediaEnabled` | boolean | `DEEPSEA_MEDIA_ENABLED` |
| `mediaStoreRaw` | boolean | `DEEPSEA_MEDIA_STORE_RAW` |
| `personProfiles` | `off` \| `consent` \| `all` | `DEEPSEA_PERSON_PROFILES` |

## CLI reference

```text
deepsea <command> [options]
  serve          --port --db --tokens <JSON file>     Run the HTTP API
  mcp            --db                                 MCP bridge over stdio
  ingest-file    --scope --file [--kind] [--source]   Ingest a file as a source
  search-read    --scope --query [--limit]            Recall and print results
  ask            --scope --question [--budget]        Single-turn question answering
  read-group     --scope --group                      Read a group digest
  trace          --scope --source                     Trace source → revision → chunk
  import-bundle  --file                               Import a batch from a JSON file
  export-kit     --out                                Export a runnable install bundle (.zip)
  issue-batch    --count --scope [--mode]             Issue a batch of access tokens
  issue-client-key --client --scope [--days]        Issue a signed Ed25519 client access key
  bench          [--queries] [--concurrency] [--chunks] Measure recall p50/p95
  init           <agent> [--dir] [--scope] [--db] [--url] [--launcher npx|bin] [--dry-run] Install agent configuration
  eval           [--full] [--format json|md]          Run the multi-axis v2 evaluation suite
  reflect        --scope --query [--save]             Synthesize knowledge & mental models
```

Notes:

- Every command except `init`, `export-kit`, `issue-client-key`, `bench` and `eval` opens the database and needs `DEEPSEA_ENCRYPTION_KEY` for a file database.
- `serve` also accepts `--host` and `--quiet` (no request log). The request log contains only method, path, status, principal and duration, never bodies.
- `import-bundle` reads `{"scopeId": "...", "sources": [{"sourceId", "kind", "content", ...}]}` and prints counts of ingested, duplicate and rejected sources.
- `issue-batch` accepts `--count` from 1 to 1000. `issue-client-key --client <name>` accepts `--days` from 1 to 366 and `--key-file` or `--generate-key [basename]`; it prints `{client, scopeId, key, expiresAt}`.
- `reflect` also accepts `--mode` and `--budget`; `--save <key>` stores the result as a mental model.
- Exit codes: `0` success, `1` invalid arguments or not found, `2` runtime error, `3` authentication or permission error.
