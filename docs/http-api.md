# HTTP API

`deepsea serve` exposes a JSON API under `/api/deepsea` (default `http://127.0.0.1:8788/api/deepsea`). Any language can use it; JavaScript users can use the bundled SDK in [`src/sdk.js`](../src/sdk.js).

- [Conventions](#conventions)
- [Authentication](#authentication)
- [Limits](#limits)
- [Errors](#errors)
- [Routes](#routes)
- [JavaScript SDK](#javascript-sdk)

## Conventions

- Requests: `GET` takes query-string parameters; `POST`/`PUT` take a JSON object body (query parameters are merged in). Parameter names must match `^[A-Za-z][A-Za-z0-9_]{0,63}$`.
- Every data route takes a `scopeId`. Access is checked for that scope on every call.
- `principalId` in a body or query is always the **target** principal (for example, whom to grant access to). The acting principal always comes from the token.
- Server-internal keys (`system`, `deviceLocal`, `session`, `now`, `stripPatterns`, `__proto__`, …) are stripped from client input.
- `limit` is clamped; numeric strings for known numeric fields (such as `revision`, `asOf`, `topK`) are converted to numbers.
- Responses are JSON with `cache-control: no-store`.

## Authentication

Send `authorization: Bearer <token>`. A token is accepted when it is:

1. a static token from `DEEPSEA_BEARER_TOKEN` or the token file (`--tokens` / `DEEPSEA_TOKEN_FILE`);
2. an access token issued with `POST /access-grants/issue` or `deepsea issue-batch` (only its hash is stored);
3. a signed client key (`dsk1.*`) verified against `DEEPSEA_PUBLIC_KEY`, which grants the key's scope to the principal `client:<name>` (issue one with `deepsea issue-client-key --client <name> --scope <scope>`).

Each token has a kind: `internal`, `client` or `public`. `public` tokens run in a bounded session that cannot write to shared memory.

The Inspector (`/inspector`) and its static assets are served without a token, with `noindex`, `no-store`, a strict Content Security Policy and a 5 requests/second limit per IP. The Inspector then asks for a token in the page.

## Limits

| Limit | Value |
|---|---|
| Requests per principal | 60 per minute by default (configurable 30–100 in `createHttpHandler`); `429` with `retry-after: 1` |
| Body size, `internal` tokens | 1 MiB |
| Body size, `client` / `public` tokens | 256 KiB |
| Media upload (`POST /media/ingest`) | `DEEPSEA_MEDIA_MAX_BYTES` for allowed callers, one upload at a time, 120 s upload timeout |
| Write queue | `DEEPSEA_MAX_PENDING_JOBS` pending jobs, then `429 QUEUE_BACKPRESSURE_LIMIT` |

## Errors

Every error has the same shape:

```json
{ "code": "E-deepsea-memory-js-001", "name": "PII_OR_INJECTION_BLOCKED", "message": "content blocked by purity gate",
  "retryable": false, "details": { "category": "email", "field": "content" } }
```

| Code | Name | HTTP | Retry |
|---|---|---|---|
| `E-deepsea-memory-js-001` | `PII_OR_INJECTION_BLOCKED` | 422 | no |
| `E-deepsea-memory-js-002` | `CHATTER_REJECTED` | 422 | no |
| `E-deepsea-memory-js-003` | `DUPLICATE_SOURCE_SKIPPED` | 200 | no |
| `E-deepsea-memory-js-004` | `SCOPE_ISOLATION_VIOLATION` | 403 | no |
| `E-deepsea-memory-js-005` | `QUEUE_BACKPRESSURE_LIMIT` | 429 | yes |
| `E-deepsea-memory-js-006` | `BUDGET_EXCEEDED` | 422 | no |
| `E-deepsea-memory-js-007` | `REVISION_CONFLICT` (variants: `EVIDENCE_STALE`, `SOURCE_INACTIVE`) | 409 | no |
| `E-deepsea-memory-js-008` | `ENCODER_DEGRADED` | 503 | yes |
| `E-deepsea-memory-js-009` | `DELEGATION_CEILING_EXCEEDED` | 403 | no |
| `E-deepsea-memory-js-010` | `AUTHORITY_CONFLICT_DISPUTED` | 409 | no |
| `E-deepsea-memory-js-011` | `BOUNDED_SESSION_SHARED_WRITE_DENIED` | 403 | no |
| `E-deepsea-memory-js-012` | `PARENT_BRANCH_RECORDS_FORBIDDEN` | 422 | no |
| `UNAUTHORIZED` | | 401 | no |
| `ADMIN_REQUIRED` | | 403 | no |
| `INVALID_REQUEST` | | 400 | no |
| `NOT_FOUND` | | 404 | no |
| `PAYLOAD_TOO_LARGE` | | 413 | no |
| `RATE_LIMITED` | | 429 | yes |
| `INTERNAL` | | 500 | yes |

Messages never contain blocked content; the purity gate reports only the category name.

## Routes

All paths are relative to `/api/deepsea`. The engine method each route calls is listed in [`src/http_server.js`](../src/http_server.js).

### Sources

| Method & path | Purpose |
|---|---|
| `POST /sources/ingest` | Ingest a source: `scopeId`, `content`, optional `sourceId`, `kind`, `revision`, `trustLevel`, `eventDate`, `meta`. |
| `POST /sources/append` | Append content to a live source without re-chunking earlier content. |
| `POST /sources/revise` | New revision of a source; `revision` is the revision being replaced (compare-and-swap). |
| `POST /sources/retract` | Retract a source; its memories leave results immediately. |
| `GET /sources/list` | List sources in a scope. |
| `GET /sources/get` | Read one source. |
| `GET /provenance/trace` | Source → revision → chunk chain. |
| `POST /documents/extract` | Extract text from a base64 document (`contentBase64`, `filename`, `mimeType`): DOCX, XLSX, PPTX, PDF, HTML, Markdown, text. |

### Recall and answers

| Method & path | Purpose |
|---|---|
| `POST /recall` | Hybrid recall: `scopeId`, `query`, optional `budget`, `limit`, `window`, `maxTokens`, `maxChars`, `allowAbstain`. Returns `items`, `context`, `usage`, `abstained`, `citations` and more. |
| `POST /recall/multi` | Recall across `scopeIds` with a shared budget. |
| `POST /recall/layered` | L0/L1/L2 layered recall (`depth`: `auto`, `L0`, `L1`, `L2`) with optional `headroom` compression and `withProbes` fidelity evaluation. |
| `POST /ask` | Extractive answer with citations. |
| `GET /evidence/open` | Open an `ev1_` evidence handle (`handle`, optional `context`); re-checks ACL, retraction and revision. |
| `GET /hierarchy/browse` | Browse the knowledge tree (cursor-paginated). |
| `GET /hierarchy/drill` | Chunks of one source by layer and `ordinals` (JSON array or comma list). |

### Reflection, consolidation and graph

| Method & path | Purpose |
|---|---|
| `POST /reflect` | Synthesis with contradiction detection; optional `saveAsModelKey`. |
| `POST /mental-models/compile` | Compile a mental model. |
| `GET /mental-models/get` · `GET /mental-models/list` | Read mental models (`includeStale` to show stale ones). |
| `POST /consolidate` · `GET /consolidations` | Run and list consolidation passes. |
| `GET /graph/stats` · `POST /graph/backfill` | Entity graph statistics and backfill. |
| `POST /kg/entity` · `POST /kg/relation` | Add an entity version or a relation to the bitemporal knowledge graph. |
| `GET /kg/as-of` | Entities and relations as of `asOf` (epoch milliseconds or an ISO 8601 date; default now). |
| `POST /kg/dedup/scan` · `POST /kg/dedup/resolve` | Find and resolve duplicate entities. |
| `POST /facts/extended` · `GET /facts/extended` | Facts with cardinality, verification, expiry and source references (`includeExpired`). |

### Episodic, associative and passive memory

| Method & path | Purpose |
|---|---|
| `POST /episodic/record` | Record an episode summary. |
| `POST /episodic/inject` | Episodes to inject into a new session. |
| `GET /episodic/expand` | Expand one episode. |
| `POST /episodic/prune` | Remove expired episodes. |
| `POST /episodic/dream` | Run a dreaming (consolidation) pass over episodes. |
| `POST /associative/config` · `POST /associative/run` · `GET /associative/traces` | Bounded associative recall. |
| `POST /passive/config` · `POST /passive/ingest` · `GET /passive/queue` · `POST /passive/review` · `POST /passive/delete` | Passive channel memory with a human review queue. |
| `POST /groups/upsert` · `POST /groups/buffer` · `POST /groups/flush` · `GET /groups/digest` | Passive chat groups: buffer turns, distill, read the digest. |

### Lessons, Vault and facts

| Method & path | Purpose |
|---|---|
| `POST /lessons/record` · `GET /lessons/list` · `POST /lessons/outcome` | Lessons in four branches with recurrence/escalation telemetry (`sortBy`, `needsEscalationOnly`, `minRecurrence`, `escalationThreshold`). |
| `POST /handoff/save` · `GET /handoff/latest` · `GET /handoff/list` | Encrypted versioned continuation handoffs for multi-session resume (`deviceLocal: false` enforced over HTTP). |
| `POST /vault/node` · `GET /vault/tree` · `PUT /vault/acl` | Vault branches and per-branch ACL. |
| `POST /vault/record` · `GET /vault/records` | Records in leaf branches. |
| `POST /vault/snapshot` · `GET /vault/snapshots` · `GET /vault/diff` · `POST /vault/restore` | Snapshots, diff and restore. |
| `GET /vault/conflicts` · `POST /vault/conflicts/resolve` | Snapshot conflicts. |
| `PUT /vault/branch-policy` · `GET /vault/branch-policy` · `POST /vault/trash` | Branch policy and trash. |
| `POST /vault/pack` | Pack Vault context for a prompt. |
| `POST /vault/fact` · `GET /vault/facts` · `GET /vault/disputes` · `POST /vault/fact/resolve` | Authority-ranked facts and disputes. |
| `POST /vault/quicknote/rotate` · `GET /vault/quicknote/status` | Two-step QuickNote key rotation (only a hash and the last 4 characters are stored). |
| `POST /distill/turn` · `POST /distill/run` · `GET /distill/status` · `POST /distill/cancel` | Batch chat distillation. |

### Decision policies

| Method & path | Purpose |
|---|---|
| `POST /policies/draft` | Draft a decision policy. |
| `POST /policies/replay` | Replay a draft against history (required before activation). |
| `POST /policies/activate` | Activate a replayed policy. |
| `POST /policies/evaluate` | Evaluate a request or open a human interaction case. |
| `POST /policies/cases/transition` | Move a case through its append-only lifecycle. |

### People, media and settings

| Method & path | Purpose |
|---|---|
| `POST /persons/consent` · `GET /persons/profile` · `GET /persons/list` · `POST /persons/purge` | Consent-gated person profiles. |
| `POST /media/ingest` · `GET /media/status` · `POST /media/purge-raw` | Image/video memory jobs. |
| `GET /settings/scope` · `POST /settings/scope` | Effective scope settings and owner overrides. |

### Governance and operations

| Method & path | Purpose |
|---|---|
| `GET /scopes/list` · `POST /scopes/grant` · `POST /scopes/revoke` | Scopes and grants (a grant cannot exceed the grantor's own level). |
| `POST /access-grants/issue` | Issue an access token (admin principals only). |
| `POST /principals/suspend` · `POST /principals/reinstate` · `POST /principals/bounded` | Suspend, reinstate or bound a principal. |
| `GET /admission/status` · `POST /admission/config` · `PUT /admission/override` · `GET /admission/decisions` | Admission gate. |
| `GET /rerank/status` · `POST /rerank/config` | Cross-encoder rerank status and owner configuration. |
| `GET /queue/status` · `POST /queue/drain` · `POST /queue/retry` | Write queue. |
| `POST /backup/bundle` · `POST /backup/verify` | Encrypted scope backup bundles and verification. |
| `POST /capture/hook` · `POST /capture/ingest` | Session capture from agent hooks. |
| `GET /audit/list` | Audit log. |
| `GET /studio/overview` · `GET /studio/graph` · `GET /studio/timeline` | Read models used by the Inspector. |
| `POST /stateless-compute` | Utility ops on text (`op`: `inspect`, `tokens`, `chunks`, `timeWindow`, `headroom`, `redact`, `compressionProbes`), nothing stored. |
| `GET /health` | Status, encoder, counts, vector backend and capabilities. |
| `POST /mcp` · `DELETE /mcp` | Streamable HTTP MCP transport with session management, SSE/JSON negotiation, protocol versions `2024-11-05`..`2026-07-28`, and `Origin` guard (see [mcp.md](mcp.md)). |
| `POST /mcp-rpc` | Legacy single-message MCP JSON-RPC 2.0 over HTTP (see [mcp.md](mcp.md)). |
| `GET /cli.mjs` · `GET /install-kit.zip` | Download the CLI or a runnable install bundle (authenticated). |

### REST-style aliases

For integrations that prefer resource paths, these aliases map to the same engine calls: `POST /sources`, `GET|PATCH|DELETE /sources/{id}` (`If-Match: <revision>` for compare-and-swap), `GET /scopes`, `POST /scopes/{id}/grants`, `GET|POST /lessons`, `PATCH /lessons/{id}`, `POST /lessons/{id}/outcome`, `GET /groups`, `GET /groups/{id}/digest`, `POST /groups/{id}/flush`, `GET /queue`, `POST /queue/{id}/retry`, `GET /provenance`, `POST /facts`, `GET|POST /facts/disputes`, `POST /vault/branches`, `GET|POST /vault/branches/{id}/records`, `POST /vault/branch-acl`. See [`src/http_legacy_adapter.js`](../src/http_legacy_adapter.js).

## JavaScript SDK

```js
import { createClient } from './src/sdk.js';

const memory = createClient({
  baseUrl: 'http://127.0.0.1:8788', // `/api/deepsea` is added for you
  token: process.env.DEEPSEA_TOKEN,
  defaultScope: 'demo',
  timeoutMs: 8000,   // default
  maxRetries: 2,     // retries 429/503 and network errors with backoff, honours retry-after
});

await memory.health();
await memory.remember('Text to store', { sourceId: 'doc-1', kind: 'note' });
await memory.remember('More text', { sourceId: 'doc-1', append: true });   // uses /sources/append
const res = await memory.recall('question', { budget: 'mid', limit: 8 });
await memory.recallMulti(['team', 'project-x'], 'question');
await memory.ask('question');
await memory.reflect('what changed in pricing?', { saveAsModelKey: 'pricing' });
await memory.openEvidence(res.items[0].evidenceHandle, { context: 1 });
await memory.recordFact({ subject: 'Pro plan', predicate: 'price_usd', value: '49', validFrom: '2027-01-01' });
await memory.recordLesson({ branch: 'preference', text: 'Prefers async updates', sourceIds: ['doc-1'] });
await memory.writeVault({ branchId: 'notes/inbox', text: 'Call the vendor on Monday' }); // leaf branch created with POST /vault/node
await memory.retract('doc-1');

// Prepend recalled context to a chat message list
const messages = await memory.injectPromptMessages([{ role: 'user', content: 'Who owns the migration?' }], 'Who owns the migration?');
```

Errors are thrown as `DeepseaClientError` with `statusCode`, `code`, `retryable` and `details`. The token is kept in a private field and never appears in `toJSON()`.
