# Third-party notices

DeepSea Memory (Apache-2.0, © 2026 AgentSea) includes portions derived from permissively
licensed third-party open-source code. Each derived file starts with a
`// Portions derived from third-party code under the <SPDX> licence. Copyright (c) <year> <holder>. See THIRD_PARTY_NOTICES.md.`
header. Full license texts are in `LICENSES/`.

| File in this package | Copyright holder | License | License file | Summary of changes |
|---|---|---|---|---|
| `src/ports/recall_time_buckets.js` | Copyright (c) 2025 Vectorize AI, Inc. | MIT | `LICENSES/vectorize-ai.MIT.LICENSE.txt` | Rewritten in pure ESM (stdlib only) for 8-bucket temporal recall coverage and token-budget packing. |
| `src/ports/fact_anchor_resolver.js` | Copyright (c) 2025 Vectorize AI, Inc. | MIT | `LICENSES/vectorize-ai.MIT.LICENSE.txt` | Rewritten in pure ESM (stdlib only) with deterministic Vietnamese date anchoring and token-Jaccard entity resolution. |
| `src/ports/observation_consolidator.js` | Copyright (c) 2025 Vectorize AI, Inc. | MIT | `LICENSES/vectorize-ai.MIT.LICENSE.txt` | Rewritten in pure ESM (stdlib only) with deterministic merge/keep verdict rules and no external LLM calls. |
| `src/ports/entity_query_scoring.js` | Copyright (c) 2023 Taranjeet Singh | Apache-2.0 | `LICENSES/taranjeet-singh.Apache-2.0.LICENSE.txt` | Rewritten in pure ESM (stdlib only) for query-length BM25 sigmoid normalization and entity-link decay boost. |
| `src/features/queue.js` | Copyright (c) 2025 MemTensor Research | Apache-2.0 | `LICENSES/memtensor-research.Apache-2.0.LICENSE.txt` | Rewritten from TypeScript to pure ESM (stdlib only), merged into encrypted AES-256-GCM scope-aware job tables with leases and dead-letter receipts. |
| `src/ports/session_capture.js` | Copyright (c) 2026 Rohit Ghumare | Apache-2.0 | `LICENSES/rohit-ghumare.Apache-2.0.LICENSE.txt` | Rewritten in pure ESM (stdlib only) combining deterministic event IDs, 5 MiB FIFO JSONL spooling, and secret/private-block redaction. |

Apache-2.0 derived files: the code was rewritten in JavaScript (ESM, standard library only);
changes are summarized above and in each file's header comment. None of the referenced Apache-2.0
sources ship a separate `NOTICE` file.
