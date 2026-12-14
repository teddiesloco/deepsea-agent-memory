# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Retrieval benchmark (`npm run bench:retrieval`, `bench/`): DeepSea recall versus a plain BM25 baseline on a synthetic
  Vietnamese small-business suite (`bench/fixtures/vi-sme-v1.json`, CC0) and on LoCoMo evidence retrieval (downloaded
  on demand, never committed). Reports hit@1/5/10, MRR@10, abstain rates and recall latency. See `docs/benchmarks.md`.

### Fixed

- Large databases no longer spike memory when a scope's vector index is rebuilt: rows are streamed straight into the index
  instead of being held as rows, decoded vectors and the index at once, and cached indexes are LRU-bounded
  (`DEEPSEA_VECTOR_CACHE_MAX_MB`, `DEEPSEA_VECTOR_CACHE_MAX_ENTRIES`).
- `consolidateScope` no longer re-walks every already-consolidated record on each pass: it resumes from a persisted keyset
  cursor (new table `consolidation_cursor`, new index `memory_records_scope_created_id`; both created idempotently on open,
  the index reads the table once and rewrites nothing).
- The HTTP MCP bridge passes object and array tool arguments through intact (no `[object Object]`) and now covers the person,
  media and scope-settings tools. Object/array arguments are intact for POST tools; GET tools take flat params.

### Changed

- `deepsea init antigravity` now writes its MCP config to `.agents/mcp_config.json` (it used to write
  `.gemini/mcp_config.json`), and the generic HTTP agent's config mode is now `http-json` (renamed from its earlier,
  agent-specific mode name). Running `init` again does **not** remove files written by an older version: delete the
  stale `.gemini/mcp_config.json` by hand so the agent does not read two configurations.

## [1.0.1] - 2026-12-10

### Added

- **npm package `deepsea-memory`**: run it without cloning, for example `npx -y deepsea-memory@latest serve` or
  `npx -y deepsea-memory@latest init claude-code`. The `deepsea-memory` bin is an alias of `deepsea`.
- **Coding-agent install kit**: `llms-install.md` (step-by-step unattended install for an AI agent), `llms.txt`,
  `AGENTS.md` (for agents working on this repository) and `skills/deepsea-memory/SKILL.md` (when and how an agent
  should use the memory tools). The README has an "Install with your coding agent" section with a copy-paste prompt.
- `deepsea init <agent>` accepts the agent as a positional argument (`--agent <agent>` still works) and
  `--launcher npx|bin`. When started through `npx`, the generated config launches the server with
  `npx -y deepsea-memory@latest mcp ...` so it does not depend on `deepsea` being on `PATH`.

### Fixed

- The CLI did nothing when started through a symlink (the way `npx`, `npm link` and global installs start a bin);
  the "invoked directly" check now compares real paths.
- The MCP `initialize` reply reports the package version.

## [1.0.0] - 2026-12-10

Initial public release under the Apache License 2.0.

### Added

- **Memory engine**: a single-process engine backed by one SQLite file (`node:sqlite`, WAL), with zero npm
  dependencies. Requires Node.js >= 22.13.
- **MCP server** over stdio with 25 tools (`memory_ingest`, `memory_recall`, `memory_ask`, `memory_reflect`,
  `memory_consolidate`, `memory_open_evidence`, `memory_kg_as_of`, and more), plus an HTTP-to-MCP bridge
  (`bin/deepsea-http-mcp.mjs`).
- **HTTP API** under `/api/deepsea` with token authentication, rate limiting, payload ceilings and
  sanitized parameters; a zero-dependency **JavaScript SDK** (`src/sdk.js`); and a `deepsea` CLI.
- **Security**: AES-256-GCM encryption at rest (per-record AAD bound to scope and record), keyed HMAC indexes so
  the lexical and entity indexes store no raw text, Ed25519-signed trial keys, and a purity gate that blocks
  secrets, personal data and prompt-injection text before any write.
- **Access control**: scopes, grants with a delegation ceiling, per-branch ACLs on the Vault tree, restricted
  (public) sessions, device-local channels and private-channel isolation.
- **Provenance**: versioned sources with CAS revisions, trust levels, signed evidence handles (`ev1_*`) that are
  re-checked against ACL and live revision every time they are opened, and revoke / purge with cascading
  invalidation.
- **Hybrid recall**: keyword search (BM25 over keyed hashes, with and without diacritics), vector search,
  entity and temporal branches, graph expansion, reciprocal-rank fusion, MMR diversification, optional
  cross-encoder reranking and calibrated abstention.
- **Hierarchical memory**: L0 / L1 / L2 layered recall with progressive context packing under a token budget.
- **Knowledge graph**: entity, time and causality edges plus a time-versioned entity/relation graph with
  `valid_from` / `valid_until` and `asOf` queries, duplicate detection and extended facts with expiry.
- **Background cognition**: scheduled consolidation (loss-proof Digest -> Store -> Index -> Promote), reflection
  with Living Mental Models, episodic memory with dreaming and associative recall, batch conversation
  distillation with live SNAP, lessons and a decision policy.
- **Multimodal memory**: image and video memory read in the background by a pluggable vision / transcription
  client, and consent-gated living person profiles.
- **Embeddings and vector backends**: a multi-provider embedding and rerank router (OpenAI-compatible, Gemini,
  Voyage) with a content-hash cache, USD budget ceiling and circuit breakers; local deterministic hashing
  encoder by default; ANN index; optional Qdrant and pgvector backends.
- **Operations**: encrypted backups with a scheduler, per-install and per-scope settings, a built-in Inspector /
  Studio web UI, an agent installer (`deepsea init`) for Claude Code, Cursor, Codex, Antigravity and generic
  MCP clients, and a multi-axis evaluation suite (`deepsea eval`) plus a recall load test (`deepsea bench`).
- **Multilingual support**: diacritic-aware Vietnamese tokenization, folding and time expressions alongside
  English.
- **Project files**: Apache-2.0 `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, contribution guide, code of
  conduct, security policy, issue and pull request templates, CI and CodeQL workflows.

[1.0.1]: https://github.com/teddiesloco/deepsea-agent-memory/releases/tag/v1.0.1
[1.0.0]: https://github.com/teddiesloco/deepsea-agent-memory/releases/tag/v1.0.0
