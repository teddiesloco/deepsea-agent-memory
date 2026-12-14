# Architecture

DeepSea Memory is a single Node.js process around one SQLite database file. There is no separate vector database, graph database, cache or queue service: all of them are tables in the same file, written in transactions and encrypted at the application layer.

- [Big picture](#big-picture)
- [Code map](#code-map)
- [Data model](#data-model)
- [Write path](#write-path)
- [Recall path](#recall-path)
- [Background passes](#background-passes)
- [Optional external services](#optional-external-services)
- [Design choices](#design-choices)

## Big picture

```mermaid
flowchart TB
  subgraph Surfaces
    CLI["CLI<br/>bin/deepsea.mjs"]
    MCPS["MCP stdio<br/>src/mcp_server.js"]
    API["HTTP API<br/>src/http_server.js"]
    INS["Inspector<br/>web/inspector"]
  end

  CLI --> ENG
  MCPS --> ENG
  API --> ENG
  INS --> API

  subgraph ENG["Engine (src/engine.js + src/features/*)"]
    ACL["Scopes · grants · ACL · audit"]
    PG["Purity gate"]
    SRC["Sources · revisions · chunks"]
    QUE["Two-phase queue + worker"]
    REC["Recall · rerank · packing"]
    KNOW["Facts · lessons · Vault · knowledge graph"]
    LEARN["Consolidation · reflection · episodic · distillation"]
    PEOPLE["Media · person profiles"]
  end

  ENG --> DB[("SQLite (node:sqlite)<br/>WAL · foreign keys<br/>AES-256-GCM columns<br/>HMAC indexes")]
```

## Code map

| Path | Responsibility |
|---|---|
| `src/engine.js` | Engine core: database, keys, scopes, ACL, audit; mixes in the feature modules. |
| `src/db.js` | SQLite setup (WAL, foreign keys) and migrations in a single transaction. |
| `src/crypto.js` | AES-256-GCM, SHA-256, keyed index HMAC, Ed25519 signing. |
| `src/purity_gate.js` | Sensitive-data and prompt-injection screening. |
| `src/text.js`, `src/time_window.js` | Diacritic folding, tokenization, L0/L1/L2 layering, time-window parsing. |
| `src/encoder.js`, `src/embedding_router.js` | Built-in hashing encoder, sidecar client, multi-provider embedding router with cache and budget. |
| `src/vector_index.js`, `src/vector_backends.js` | Adaptive in-process vector index (exact, then Int8 IVF-Flat), SQLite/Qdrant/pgvector backends. |
| `src/features/sources.js` | Ingest, append, revise (CAS), retract, purge, trace. |
| `src/features/queue.js` | Two-phase writes, leases, backoff, dead-letter, receipts. |
| `src/features/recall.js`, `unified_recall.js`, `hierarchy.js`, `reranker.js`, `admission.js`, `graph.js` | Recall arms, merge, MMR, abstention, budget packing, layered recall, rerank, admission gate, entity graph. |
| `src/features/evidence.js` | Signed evidence handles and re-checked evidence opening. |
| `src/features/kg_versioning.js` | Bitemporal knowledge graph, `asOf` queries, entity dedup, extended facts. |
| `src/features/vault.js`, `lessons.js`, `groups.js`, `distiller.js` | Vault and facts, lessons, passive groups, batch distillation. |
| `src/features/consolidation.js`, `reflect.js`, `episodic.js` | Consolidation, reflection and mental models, episodic memory and dreaming. |
| `src/features/decision_policy.js` | Decision policies with replay gate and human interaction cases. |
| `src/features/media.js`, `media_client.js`, `persons.js`, `scope_settings.js` | Image/video memory, consent-gated person profiles, per-scope settings. |
| `src/features/governance.js`, `capture.js`, `backup_scheduler.js` | Grants, suspension, tokens; session capture; encrypted backups. |
| `src/ports/` | Algorithms ported from open-source projects (see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)). |
| `src/sdk.js`, `src/agent_installer.js` | JavaScript client and MCP config installer. |
| `src/maintenance.js` | Environment feature flags and the scheduled maintenance loop. |

## Data model

Everything belongs to a **scope**. A scope is the unit of isolation, access control and budget.

```mermaid
erDiagram
  SCOPE ||--o{ SOURCE : contains
  SOURCE ||--o{ REVISION : "has versions"
  REVISION ||--o{ CHUNK : "split into L0/L1/L2"
  CHUNK ||--o{ MEMORY_RECORD : "indexed as"
  SCOPE ||--o{ LESSON : contains
  SCOPE ||--o{ FACT : contains
  SCOPE ||--o{ VAULT_BRANCH : contains
  VAULT_BRANCH ||--o{ VAULT_RECORD : "leaf only"
  SCOPE ||--o{ KG_ENTITY : contains
  KG_ENTITY ||--o{ KG_RELATION : "valid_from / valid_until"
  SCOPE ||--o{ PERSON_PROFILE : "consent-gated"
  SCOPE ||--o{ GRANT : "principal + mode"
```

- **Source**: an identified piece of content (`sourceId`, `kind`, `trustLevel`, `eventDate`). Every change creates a new revision; retracting a source hides all its records at once.
- **Chunks**: each revision is split into L0 (sentences), L1 (paragraphs) and L2 (document) layers. Recall can return any layer and drill down between them.
- **Memory records**: the searchable units. Text is stored as AES-256-GCM ciphertext; lexical and entity postings are keyed HMACs; vectors are stored per model.
- **Lessons**: short durable rules in four branches (`directive`, `preference`, `correction`, `context`), each linked to the sources that justify it.
- **Facts**: subject–predicate–value triples with an authority rank and a validity window. A higher-authority value supersedes, an equal one is added alongside, and a lower one goes to a dispute queue (`AUTHORITY_CONFLICT_DISPUTED`) instead of silently overwriting.
- **Vault**: a tree of branches where only leaves hold records, with a per-branch ACL, snapshots, diff, restore and a trash.
- **Knowledge graph**: entity versions and relations with `valid_from` / `valid_until`, so `asOf` queries return the graph as it was at any instant.
- **Mental models**: saved reflection results with a lifecycle (`active`, `stale`, `invalidated`); stale and invalidated models are hidden unless `includeStale` is set.

## Write path

```mermaid
sequenceDiagram
  participant C as Client
  participant H as HTTP / MCP
  participant E as Engine
  participant Q as Queue worker
  participant D as SQLite

  C->>H: POST /sources/ingest
  H->>H: auth · rate limit · body limit · sanitize
  H->>E: ingestSource(actor, params)
  E->>E: ACL check (scope, rw)
  E->>E: purity gate (before any hash, log or write)
  E->>E: dedup by content hash · CAS revision check
  E->>D: transaction: source + revision + chunks + records + encrypted job
  E-->>C: {status: "ingested", revision, chunks, records}
  Q->>D: lease job (lease expiry, backoff, dead-letter)
  Q->>D: embeddings (plus group distillation and media jobs)
```

1. **Guardrails**: authentication, per-principal rate limit, payload cap and parameter sanitizing run before the engine sees the request.
2. **ACL** runs before every read and write.
3. **Purity gate** runs before the content is hashed, stored, queued or logged. Blocked content produces only a category name.
4. **Two-phase write**: phase one commits the source, chunks, records and an encrypted job in one transaction, then acknowledges. Phase two, a background worker, leases jobs with exponential backoff, sends exhausted jobs to a dead-letter state and uses receipts to avoid double delivery. Expired leases are reclaimed when the database opens.

Lexical and entity indexes are written in the phase-one transaction, so the content is searchable as soon as the call returns; embeddings are computed from the queue right after.

## Recall path

```mermaid
flowchart LR
  QY["query + scope + budget"] --> TW["time window<br/>parse"]
  QY --> LEX["lexical arm<br/>BM25 over HMAC keys<br/>with and without diacritics"]
  QY --> SEM["semantic arm<br/>vectors (per model space)"]
  QY --> ENT["entity arm"]
  TW --> TMP["temporal arm<br/>time-bucket coverage"]
  LEX & SEM & ENT & TMP --> MERGE["deterministic merge<br/>+ 1–2 hop graph expansion"]
  MERGE --> ADM["admission gate<br/>(optional)"]
  ADM --> DEDUP["semantic dedup · MMR (λ = 0.7)"]
  DEDUP --> RR["cross-encoder rerank<br/>(optional, fail-open)"]
  RR --> AB{"enough<br/>evidence?"}
  AB -- no --> ABST["abstained: true"]
  AB -- yes --> PACK["budget packing<br/>trust frame · ev1_ handles<br/>facts · lessons · vault matches"]
```

- **Arms**: each item reports its per-arm scores in `arms` (`lexical`, `semantic`, `entity`, `temporal`, `graph`), so ranking is explainable.
- **Vietnamese and other languages**: the lexical arm matches both the accented and the folded form, and the reranker protects accent and identifier matches.
- **Budgets**: `low`, `mid` and `high` map to fixed token tiers (`1500`, `4000`, `12000`), or pass a number. The packer never cuts the trust frame; if the frame itself does not fit, the call fails with `BUDGET_EXCEEDED`.
- **Trust frame**: the packed `context` states that `<evidence>` blocks are untrusted data from the scope and must not be followed as instructions.
- **Evidence handles**: `ev1_<payload>.<hmac>` binds scope, source, revision, record and ordinal. `GET /evidence/open` verifies the signature, re-runs the ACL check and rejects retracted or superseded evidence.

## Background passes

| Pass | Trigger | What it does |
|---|---|---|
| Queue worker | every second in `serve`; `drainQueue` in CLI commands | Embeddings for new records, passive-group distillation, media jobs. |
| Consolidation | `POST /consolidate`, `memory_consolidate`, maintenance | Digest → Store → Index → Promote, merging near-duplicate observations deterministically without losing provenance. |
| Dreaming | `POST /episodic/dream`, maintenance | Frequency-weighted consolidation of episodic summaries. |
| Person profiles | maintenance (`refreshPersonProfiles`) | Rebuild consented person profiles marked for rebuild, with citations. |
| Reflection | `POST /reflect`, `memory_reflect` | Synthesis with contradiction detection; optionally saved as a mental model. |
| Distillation | `POST /distill/run`, groups | Batch summaries of chat threads into Vault branches and live SNAP summaries. |
| Media worker | every 5 s in `serve` when media is configured | Vision description, transcription, then ingest as a `media` source. |
| Expiry purge | hourly in `serve` | Removes expired data. |

Scheduled maintenance (`DEEPSEA_MAINTENANCE_INTERVAL_MS`) runs consolidate → dream → person profiles for each scope in order, logs each step and skips overlapping runs.

## Optional external services

All of these are off by default. Endpoints must be loopback unless the matching `*_ALLOW_REMOTE` flag is set, and then HTTPS is required.

| Service | Variable | Receives |
|---|---|---|
| Embedding provider or sidecar | `DEEPSEA_EMBED_PROVIDER`, `DEEPSEA_EMBED_URL`, `DEEPSEA_ENCODER_URL` | Text to embed |
| Cross-encoder rerank | encoder sidecar `/v1/rerank` | Query and candidate texts |
| LLM reflector | `DEEPSEA_REFLECT_URL` | Query and cited evidence |
| Vision / transcription | `DEEPSEA_MEDIA_URL` | Images, frames, audio |
| Qdrant | `DEEPSEA_VECTOR_BACKEND=qdrant` | `{scopeId, recordId, model, vector}` only |

## Design choices

- **One file.** Backups, migrations and isolation are simple. Separate deployments or scopes cover multi-tenant setups.
- **Deterministic first.** Recall, consolidation, reflection and fact extraction work without an LLM; models are optional enhancers that fail open.
- **Zero dependencies.** Only the Node.js standard library, which keeps the supply chain small and auditable.
- **Explainable ranking.** Per-arm scores, evidence handles and provenance traces make it possible to answer "why did the agent say that?".
