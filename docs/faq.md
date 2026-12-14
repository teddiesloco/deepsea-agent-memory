# FAQ

## General

### What is DeepSea Memory?

An open-source memory database for AI agents. It stores what agents learn (conversations, documents, decisions, preferences, images) as versioned, encrypted, scoped memories and returns the relevant ones with citations when an agent asks. You can use it as an MCP memory server, over HTTP or from JavaScript.

### How is this different from a vector database or RAG?

A vector database stores embeddings and returns nearest neighbours. RAG pipelines usually re-index static documents. Agent memory needs more:

- memories change (revise, retract, supersede) and old citations must stop being trusted;
- several retrieval signals (keywords, vectors, entities, time) need to be combined, and the system should abstain when nothing is relevant;
- knowledge should be consolidated over time into facts, lessons and summaries;
- access must be scoped per agent, team or tenant;
- the store must not leak secrets or become a prompt-injection channel.

DeepSea Memory does those things and keeps its own vectors, so you do not need a separate vector store. You can still use it as the retrieval layer of a RAG system.

### Do I need an LLM or an API key?

No. Ingest, recall, ask, consolidation, deterministic reflection and fact extraction all run offline with the built-in encoder. LLMs and embedding APIs are optional upgrades (see [configuration](configuration.md#embeddings-and-vectors)).

### Which languages does it support?

Any text language for storage. Retrieval has special handling for Vietnamese (matching with and without diacritics, Vietnamese time expressions, accent-aware reranking) and English time expressions. For best semantic recall in other languages, configure a multilingual embedding model such as `local-e5` (`intfloat/multilingual-e5-small`) or `bge-m3`.

### Is there a Python SDK?

Not yet; it is on the [roadmap](../README.md#roadmap). The HTTP API is plain JSON, so any language works today. See the Python example in the [README](../README.md#use-it-from-code).

### Can I install it from npm?

Yes. The package is [`deepsea-memory`](https://www.npmjs.com/package/deepsea-memory) and needs Node.js 22.13+. You do not have to install anything first:

```bash
npx -y deepsea-memory@latest init claude-code                      # wire it into your coding agent
npx -y deepsea-memory@latest serve --db ./data/deepsea.db           # run the HTTP API
```

To keep the commands on your `PATH`, run `npm install -g deepsea-memory`; the `deepsea` and `deepsea-memory` commands are the same program. You can still clone the repository and run it with Node.js directly; there are no dependencies to install. Your coding agent can do the whole setup for you from [llms-install.md](../llms-install.md).

## Running it

### Why Node.js 22.13 or newer?

DeepSea Memory uses the built-in `node:sqlite` module instead of a native SQLite package. That is what makes it dependency-free.

### I see "ExperimentalWarning: SQLite is an experimental feature".

It comes from Node.js, not from DeepSea Memory, and is harmless. The `deepsea` launcher and `npm start` pass `--disable-warning=ExperimentalWarning`; add the same flag if you call `node bin/deepsea.mjs` directly.

### Where is my data?

In the SQLite file you pass with `--db` (or `DEEPSEA_DB_PATH`). Without either, the database is in memory and disappears when the process exits.

### I lost `DEEPSEA_ENCRYPTION_KEY`. Can I recover the data?

No. Content is encrypted with that key and there is no backdoor. Keep the key in a secret manager and keep backups of both the key and the database, stored separately.

### Can several agents share one memory?

Yes. Either point every agent's MCP config at the same `--db` file on one machine (one writer at a time is safest), or run one `deepsea serve` and connect agents through the [HTTP-backed MCP bridge](mcp.md#shared-server-http-backed-bridge) or the HTTP API. Use scopes to decide what each agent can see.

### Can it run in production?

It is a single-process, single-file design. That works well for one team, one product or one tenant per deployment. Bind it to localhost, put a TLS reverse proxy in front, use issued access tokens, and back up with `POST /backup/bundle`. Read the [security notes](security.md) first. There is no clustering or replication in this release.

### How big can a database get?

There is no fixed limit. Vector search switches from exact search to a quantized IVF index above `DEEPSEA_ANN_THRESHOLD` vectors (default 4096). For a measurement on your own hardware, run `node bin/deepsea.mjs bench --chunks 10000`; it reports p50/p95 recall latency.

## Retrieval

### Why did recall return nothing?

Recall **abstains** when no candidate is relevant enough. Check `abstained` and `abstainReason` in the response. With the default offline encoder, matching is mostly lexical, so a question that shares no words with the stored text may abstain; a neural embedding model helps with paraphrases.

### What do `budget: low | mid | high` mean?

They are token budgets for the packed context: 1500, 4000 and 12000 tokens. You can also pass a number, or `maxTokens` / `maxChars`.

### What are L0, L1 and L2?

Each source is chunked into sentences (L0), paragraphs (L1) and the whole document (L2). Layered recall with `depth: "auto"` gives the top results more detail (L1, or the full L2 document when it fits) and falls back to shorter layers as the budget runs out. `memory_drill_down` / `GET /hierarchy/drill` then fetch any layer of a source.

### What does `asOf` do?

It queries the knowledge graph as it was at a past moment. Entity versions and relations carry `valid_from` / `valid_until`, so `GET /kg/as-of?scopeId=…&asOf=2026-06-30` returns what was true on that date, not what is true now.

## Security and privacy

### Why was my content rejected with `PII_OR_INJECTION_BLOCKED`?

The [purity gate](security.md#purity-gate) found something that looks like an email address, phone number, ID or card number, bank account, password, API key or token, date of birth, or a prompt-injection phrase. The response names the category only. Remove or redact that part and ingest again.

### Is everything encrypted?

Content is encrypted with AES-256-GCM. Vectors, content hashes and metadata such as ids and timestamps are not. The details and the reasons are in [Known limitations](security.md#known-limitations).

### Does it send my data anywhere?

Not by default. It only calls external services you configure (embeddings, reflection LLM, vision, Qdrant). Those endpoints must be loopback unless you set the matching `*_ALLOW_REMOTE` flag, and then HTTPS is required.

### How do person profiles and consent work?

Profiles are built only for people whose consent state is `owner`, `staff` or `consented` (default policy `consent`). Setting consent to `none` deletes the profile. See [People and consent](security.md#people-and-consent).

## Project

### What license is it under?

[Apache License 2.0](../LICENSE). Some files are ports of MIT and Apache-2.0 code from other projects; see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

### How do I judge the quality?

By how it behaves in production, by its test suite and by its design, which are all in this repository: every recalled item carries its source and a checkable evidence handle, and recall abstains instead of guessing. We do not publish benchmark results. To measure fit for your data, run your own evaluations: `deepsea eval` runs the built-in multi-axis suite and `deepsea bench` measures recall latency on your hardware.

### How can I contribute?

Read [CONTRIBUTING.md](../CONTRIBUTING.md). Bug reports, docs fixes, new embedding presets and language support are especially welcome.
