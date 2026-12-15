# Retrieval benchmarks

The retrieval benchmark measures how well `recall` finds the documents that answer a question, compared with a plain
BM25 baseline (k1 = 1.2, b = 0.75, diacritic-folded tokens, never abstains) built over exactly the same documents.

```bash
npm run bench:retrieval                                  # vi + LoCoMo (downloads LoCoMo once to the cache)
node bench/run.mjs --suite vi                            # synthetic Vietnamese SME suite only, fully offline
node bench/run.mjs --suite locomo --locomo-file <path>   # LoCoMo from a local copy (checked against its SHA-256)
node bench/run.mjs --suite all --out <dir> --limit N     # write summary.md + results.json; N questions per conversation
```

Each suite runs against a **fresh temporary database** (random 32-byte key, one owner principal). Documents are
ingested with `ingestSource` (one source per document, `sourceId` = document id) and the embedding queue is drained;
each question goes through `recall({ scopeId, query, limit: 10 })` with the default budget. A returned item is mapped
to a document through `item.source.sourceId`.

Metrics:

- **hit@k**: share of answerable questions where any of the first k returned documents is a gold document.
- **MRR@10**: mean reciprocal rank of the first gold document in the top 10 (0 when none).
- **abstain (ans.)**: share of answerable questions where recall returned no items (a false abstention).
- **correct abstain (unans.)**: share of unanswerable questions where recall returned no items or set `abstained`.
- **p50 / p95 ms**: recall latency per question, in process (BM25: search time).

Suites:

- **vi-sme-v1** (`bench/fixtures/vi-sme-v1.json`, synthetic, CC0): 93 short Vietnamese business documents,
  321 questions (255 answerable in 7 styles, 66 unanswerable). See `bench/fixtures/README.md`.
- **locomo10**: [LoCoMo](https://github.com/snap-research/locomo) (CC BY-NC 4.0, not redistributed here). Each dialog
  turn is one document (`sourceId` = `dia_id`, text prefixed with the session date and speaker) in a per-conversation
  scope. Categories 1-4 are answerable with the evidence turns as gold; category 5 (adversarial) counts as
  unanswerable. This is **evidence-retrieval recall**, not the LLM-judge answer accuracy that other memory projects
  publish for LoCoMo; the two numbers are not comparable.

## Baseline before fixes (main f0dfa14, re-run on cf49d35)

Measured on the code of `main` at f0dfa14 with the benchmark files added, and re-run with identical results after PR #81 (cf49d35), offline (no `DEEPSEA_ENCODER_URL`, so the
built-in hashing encoder), full suites (no `--limit`). The hashing encoder is deterministic, but
recall also weighs ingest and query timestamps, so reruns can differ slightly: across two full runs the vi-sme-v1 quality numbers were identical and the LoCoMo ones
moved by at most 0.3 percentage points (for example DeepSea hit@1 26.5% vs 26.4%); latency varies more. Known issue visible here: in offline mode recall abstains on many answerable questions, most of all on
conversational and paraphrased Vietnamese.

Command: `cd mvp && node bench/run.mjs --suite all --locomo-file /tmp/dl-locomo/locomo10.json --out /tmp/bench-before` (the LoCoMo file is the pinned upstream `locomo10.json`, SHA-256 `79fa87e9…698ff4`)

git f0dfa14 · node v22.23.5 · CPU Intel(R) Xeon(R) Processor @ 2.30GHz · encoder hashing (offline) · total 35.1 s

On LoCoMo, DeepSea's purity gate rejected 1 of 5882 turns at ingest (code 001); that turn counts as a miss for DeepSea.

### vi-sme-v1

Documents: 93 (DeepSea rejected at ingest: 0); ingest+index DeepSea 0.2 s, BM25 0.00 s; questions: 255 answerable, 66 unanswerable.

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 66.3% | 79.6% | 80.8% | 0.718 | 18.4% | 36.4% | 5.4 | 8.2 |
| BM25 | 75.7% | 94.5% | 97.3% | 0.838 | 0.0% | 0.0% | 0.1 | 0.1 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| conversational / DeepSea (n=37) | 46.0% | 51.3% | 54.0% | 0.482 | 43.2% | n/a | 5.8 | 7.9 |
| conversational / BM25 | 75.7% | 89.2% | 91.9% | 0.810 | 0.0% | n/a | 0.1 | 0.1 |
| date_time / DeepSea (n=37) | 94.6% | 97.3% | 97.3% | 0.955 | 2.7% | n/a | 6.1 | 9.0 |
| date_time / BM25 | 97.3% | 100.0% | 100.0% | 0.987 | 0.0% | n/a | 0.1 | 0.1 |
| formal / DeepSea (n=37) | 91.9% | 100.0% | 100.0% | 0.955 | 0.0% | n/a | 6.2 | 8.6 |
| formal / BM25 | 83.8% | 100.0% | 100.0% | 0.919 | 0.0% | n/a | 0.1 | 0.3 |
| latest_value / DeepSea (n=33) | 30.3% | 93.9% | 97.0% | 0.558 | 3.0% | n/a | 5.4 | 8.0 |
| latest_value / BM25 | 42.4% | 90.9% | 100.0% | 0.642 | 0.0% | n/a | 0.1 | 0.1 |
| multi_sentence / DeepSea (n=37) | 81.1% | 89.2% | 89.2% | 0.842 | 10.8% | n/a | 5.2 | 8.2 |
| multi_sentence / BM25 | 83.8% | 97.3% | 97.3% | 0.901 | 0.0% | n/a | 0.1 | 0.1 |
| no_diacritics / DeepSea (n=37) | 89.2% | 94.6% | 94.6% | 0.919 | 5.4% | n/a | 5.0 | 7.4 |
| no_diacritics / BM25 | 91.9% | 100.0% | 100.0% | 0.960 | 0.0% | n/a | 0.1 | 0.1 |
| paraphrase / DeepSea (n=37) | 27.0% | 32.4% | 35.1% | 0.297 | 62.2% | n/a | 5.7 | 9.3 |
| paraphrase / BM25 | 51.3% | 83.8% | 91.9% | 0.629 | 0.0% | n/a | 0.1 | 0.1 |
| unanswerable / DeepSea (n=66) | n/a | n/a | n/a | n/a | n/a | 36.4% | 4.9 | 7.6 |
| unanswerable / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.1 | 0.1 |

### locomo10

Documents: 5882 (DeepSea rejected at ingest: 1 {"E-deepsea-memory-js-001":1}); ingest+index DeepSea 16.2 s, BM25 0.17 s; questions: 1532 answerable, 446 unanswerable.

Note: 8 answerable questions dropped: their evidence ids do not match any dialog turn.

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 26.4% | 38.3% | 44.1% | 0.318 | 34.5% | 37.9% | 7.7 | 10.9 |
| BM25 | 27.6% | 50.8% | 58.4% | 0.372 | 0.0% | 0.0% | 0.3 | 0.5 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| adversarial / DeepSea (n=446) | n/a | n/a | n/a | n/a | n/a | 37.9% | 7.6 | 10.4 |
| adversarial / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.3 | 0.5 |
| multi_hop / DeepSea (n=282) | 10.3% | 22.0% | 30.1% | 0.161 | 40.8% | n/a | 7.7 | 11.0 |
| multi_hop / BM25 | 13.5% | 31.6% | 43.3% | 0.210 | 0.0% | n/a | 0.3 | 0.6 |
| open_domain / DeepSea (n=89) | 9.0% | 16.9% | 19.1% | 0.125 | 64.0% | n/a | 7.7 | 11.1 |
| open_domain / BM25 | 10.1% | 29.2% | 34.8% | 0.175 | 0.0% | n/a | 0.3 | 0.6 |
| single_hop / DeepSea (n=841) | 29.1% | 41.6% | 46.3% | 0.345 | 32.5% | n/a | 7.8 | 10.8 |
| single_hop / BM25 | 33.3% | 56.6% | 63.5% | 0.430 | 0.0% | n/a | 0.3 | 0.5 |
| temporal / DeepSea (n=320) | 38.4% | 50.0% | 57.5% | 0.441 | 26.3% | n/a | 7.3 | 11.0 |
| temporal / BM25 | 29.7% | 58.4% | 65.0% | 0.417 | 0.0% | n/a | 0.3 | 0.5 |

## After retrieval fixes (#2-#9, #23 + recency & IDF-aware ranking)

Measured on `feat/core-retrieval-overtake-bm25` (offline built-in hashing encoder, full suites, no `--limit`), after fixing diacritic-aware stopwords, conversational filler stopwords, Unicode identifier/date separation, sentence-initial proper-noun exemption, duration-phrase parsing, single-valued fact superseding, `recallLayered` island preservation, `resolveFact` authority checks, `kg_versioning` `en:` prefix, IDF-weighted phase-2/abstain gating, and `event_date` recency tie-breaking.

Command: `cd mvp && node --disable-warning=ExperimentalWarning bench/run.mjs --suite all --out /tmp/deepsea-bench-final`

node v22.23.1 · CPU Apple M1 · encoder hashing (offline) · total 47.8 s

### vi-sme-v1 (after fixes)

Documents: 93 (DeepSea rejected at ingest: 0); ingest+index DeepSea 0.2 s, BM25 0.00 s; questions: 255 answerable, 66 unanswerable.

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 81.6% | 89.8% | 91.0% | 0.849 | 7.4% | 28.8% | 4.3 | 6.9 |
| BM25 | 76.1% | 93.7% | 96.9% | 0.843 | 0.0% | 0.0% | 0.1 | 0.1 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| conversational / DeepSea (n=37) | 81.1% | 86.5% | 94.6% | 0.837 | 5.4% | n/a | 5.6 | 9.0 |
| conversational / BM25 | 83.8% | 91.9% | 91.9% | 0.867 | 0.0% | n/a | 0.1 | 0.1 |
| date_time / DeepSea (n=37) | 94.6% | 100.0% | 100.0% | 0.969 | 0.0% | n/a | 4.8 | 5.9 |
| date_time / BM25 | 94.6% | 100.0% | 100.0% | 0.973 | 0.0% | n/a | 0.1 | 0.1 |
| formal / DeepSea (n=37) | 86.5% | 100.0% | 100.0% | 0.917 | 0.0% | n/a | 5.5 | 13.0 |
| formal / BM25 | 83.8% | 100.0% | 100.0% | 0.919 | 0.0% | n/a | 0.1 | 0.2 |
| latest_value / DeepSea (n=33) | 81.8% | 90.9% | 90.9% | 0.856 | 6.1% | n/a | 4.0 | 5.5 |
| latest_value / BM25 | 39.4% | 90.9% | 100.0% | 0.625 | 0.0% | n/a | 0.0 | 0.1 |
| multi_sentence / DeepSea (n=37) | 89.2% | 97.3% | 97.3% | 0.921 | 2.7% | n/a | 4.1 | 6.3 |
| multi_sentence / BM25 | 83.8% | 97.3% | 97.3% | 0.901 | 0.0% | n/a | 0.1 | 0.1 |
| no_diacritics / DeepSea (n=37) | 91.9% | 94.6% | 94.6% | 0.932 | 5.4% | n/a | 4.3 | 7.0 |
| no_diacritics / BM25 | 97.3% | 100.0% | 100.0% | 0.987 | 0.0% | n/a | 0.1 | 0.1 |
| paraphrase / DeepSea (n=37) | 46.0% | 59.5% | 59.5% | 0.509 | 32.4% | n/a | 4.4 | 5.8 |
| paraphrase / BM25 | 46.0% | 75.7% | 89.2% | 0.602 | 0.0% | n/a | 0.1 | 0.1 |
| unanswerable / DeepSea (n=66) | n/a | n/a | n/a | n/a | n/a | 28.8% | 3.6 | 4.8 |
| unanswerable / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.0 | 0.1 |

### locomo10 (after fixes)

Documents: 5882 (DeepSea rejected at ingest: 1 {"E-deepsea-memory-js-001":1}); ingest+index DeepSea 27.5 s, BM25 0.09 s; questions: 1532 answerable, 446 unanswerable.

Note: 8 answerable questions dropped: their evidence ids do not match any dialog turn.

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 34.2% | 53.0% | 60.9% | 0.425 | 8.7% | 10.8% | 7.0 | 18.1 |
| BM25 | 27.2% | 50.6% | 58.4% | 0.370 | 0.0% | 0.0% | 0.3 | 0.8 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| adversarial / DeepSea (n=446) | n/a | n/a | n/a | n/a | n/a | 10.8% | 7.1 | 20.0 |
| adversarial / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.3 | 0.9 |
| multi_hop / DeepSea (n=282) | 19.5% | 39.0% | 51.4% | 0.282 | 11.3% | n/a | 6.6 | 15.9 |
| multi_hop / BM25 | 13.8% | 31.6% | 43.3% | 0.212 | 0.0% | n/a | 0.3 | 0.7 |
| open_domain / DeepSea (n=89) | 18.0% | 25.8% | 30.3% | 0.215 | 27.0% | n/a | 6.8 | 13.2 |
| open_domain / BM25 | 10.1% | 29.2% | 34.8% | 0.173 | 0.0% | n/a | 0.3 | 0.7 |
| single_hop / DeepSea (n=841) | 36.6% | 56.4% | 63.7% | 0.452 | 7.2% | n/a | 7.3 | 18.6 |
| single_hop / BM25 | 32.7% | 56.5% | 63.5% | 0.427 | 0.0% | n/a | 0.3 | 0.8 |
| temporal / DeepSea (n=320) | 45.3% | 64.1% | 70.3% | 0.539 | 5.0% | n/a | 6.7 | 15.5 |
| temporal / BM25 | 29.4% | 58.1% | 65.0% | 0.416 | 0.0% | n/a | 0.3 | 0.7 |

## Neural ONNX E5 (`intfloat/multilingual-e5-small`) + Cross-Encoder Rerank

Measured on `feat/core-retrieval-neural-e5` against the loopback ONNX sidecar (`http://127.0.0.1:8091`, `intfloat/multilingual-e5-small`, 384 dims + `/v1/rerank`), node `v22.23.5`, CPU `Neoverse-N1`, full suites (no `--limit`), after wiring `DEEPSEA_ENCODER_URL` / `--rerank` / `--rerank-topk` in `bench/run.mjs` & `bench/runner.js`, moving recency tie-breaking after cross-encoder reranking, and calibrating E5 / cross-encoder abstention.

### vi-sme-v1 — Neural E5 (`rerank=off`)

Command: `DEEPSEA_ENCODER_URL=http://127.0.0.1:8091 node bench/run.mjs --suite vi --rerank off` (total 13.5 s; ingest+index DeepSea 2.4 s, BM25 0.01 s; 93 docs, 0 rejected; 255 answerable, 66 unanswerable).

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 83.9% | 93.7% | 94.1% | 0.885 | 3.9% | 19.7% | 31.0 | 54.1 |
| BM25 | 76.1% | 93.7% | 96.9% | 0.843 | 0.0% | 0.0% | 0.1 | 0.2 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| conversational / DeepSea (n=37) | 83.8% | 100.0% | 100.0% | 0.904 | 0.0% | n/a | 40.5 | 62.1 |
| conversational / BM25 | 83.8% | 91.9% | 91.9% | 0.867 | 0.0% | n/a | 0.1 | 0.4 |
| date_time / DeepSea (n=37) | 94.6% | 100.0% | 100.0% | 0.969 | 0.0% | n/a | 30.8 | 37.6 |
| date_time / BM25 | 94.6% | 100.0% | 100.0% | 0.973 | 0.0% | n/a | 0.1 | 0.2 |
| formal / DeepSea (n=37) | 89.2% | 97.3% | 100.0% | 0.932 | 0.0% | n/a | 35.9 | 70.8 |
| formal / BM25 | 83.8% | 100.0% | 100.0% | 0.919 | 0.0% | n/a | 0.1 | 1.5 |
| latest_value / DeepSea (n=33) | 78.8% | 90.9% | 90.9% | 0.849 | 0.0% | n/a | 26.4 | 33.4 |
| latest_value / BM25 | 39.4% | 90.9% | 100.0% | 0.625 | 0.0% | n/a | 0.1 | 0.2 |
| multi_sentence / DeepSea (n=37) | 86.5% | 97.3% | 97.3% | 0.914 | 2.7% | n/a | 30.9 | 40.6 |
| multi_sentence / BM25 | 83.8% | 97.3% | 97.3% | 0.901 | 0.0% | n/a | 0.1 | 0.1 |
| no_diacritics / DeepSea (n=37) | 91.9% | 94.6% | 94.6% | 0.932 | 5.4% | n/a | 40.1 | 65.1 |
| no_diacritics / BM25 | 97.3% | 100.0% | 100.0% | 0.987 | 0.0% | n/a | 0.1 | 0.1 |
| paraphrase / DeepSea (n=37) | 62.2% | 75.7% | 75.7% | 0.689 | 18.9% | n/a | 30.0 | 70.8 |
| paraphrase / BM25 | 46.0% | 75.7% | 89.2% | 0.602 | 0.0% | n/a | 0.1 | 0.2 |
| unanswerable / DeepSea (n=66) | n/a | n/a | n/a | n/a | n/a | 19.7% | 26.6 | 37.4 |
| unanswerable / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.1 | 0.2 |

### vi-sme-v1 — Neural E5 + Cross-Encoder Rerank (`rerank=auto, topK=10`)

Command: `DEEPSEA_ENCODER_URL=http://127.0.0.1:8091 node bench/run.mjs --suite vi --rerank auto --rerank-topk 10` (total 91.3 s; ingest+index DeepSea 2.0 s, BM25 0.00 s; 93 docs, 0 rejected; 255 answerable, 66 unanswerable).

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 85.5% | 90.6% | 90.6% | 0.879 | 9.0% | 54.5% | 267.2 | 334.9 |
| BM25 | 76.1% | 93.7% | 96.9% | 0.843 | 0.0% | 0.0% | 0.1 | 0.2 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| conversational / DeepSea (n=37) | 81.1% | 81.1% | 81.1% | 0.811 | 18.9% | n/a | 267.3 | 302.4 |
| conversational / BM25 | 83.8% | 91.9% | 91.9% | 0.867 | 0.0% | n/a | 0.1 | 0.2 |
| date_time / DeepSea (n=37) | 100.0% | 100.0% | 100.0% | 1.000 | 0.0% | n/a | 283.1 | 358.9 |
| date_time / BM25 | 94.6% | 100.0% | 100.0% | 0.973 | 0.0% | n/a | 0.1 | 0.2 |
| formal / DeepSea (n=37) | 97.3% | 100.0% | 100.0% | 0.987 | 0.0% | n/a | 288.5 | 361.7 |
| formal / BM25 | 83.8% | 100.0% | 100.0% | 0.919 | 0.0% | n/a | 0.1 | 1.3 |
| latest_value / DeepSea (n=33) | 81.8% | 97.0% | 97.0% | 0.894 | 0.0% | n/a | 262.5 | 327.8 |
| latest_value / BM25 | 39.4% | 90.9% | 100.0% | 0.625 | 0.0% | n/a | 0.1 | 0.3 |
| multi_sentence / DeepSea (n=37) | 89.2% | 91.9% | 91.9% | 0.905 | 8.1% | n/a | 270.3 | 333.1 |
| multi_sentence / BM25 | 83.8% | 97.3% | 97.3% | 0.901 | 0.0% | n/a | 0.1 | 0.2 |
| no_diacritics / DeepSea (n=37) | 81.1% | 91.9% | 91.9% | 0.856 | 8.1% | n/a | 264.6 | 334.9 |
| no_diacritics / BM25 | 97.3% | 100.0% | 100.0% | 0.987 | 0.0% | n/a | 0.1 | 0.7 |
| paraphrase / DeepSea (n=37) | 67.6% | 73.0% | 73.0% | 0.703 | 27.0% | n/a | 285.4 | 433.3 |
| paraphrase / BM25 | 46.0% | 75.7% | 89.2% | 0.602 | 0.0% | n/a | 0.1 | 0.2 |
| unanswerable / DeepSea (n=66) | n/a | n/a | n/a | n/a | n/a | 54.5% | 246.4 | 320.4 |
| unanswerable / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.1 | 0.2 |

### locomo10 — Neural E5 (`rerank=off`)

Command: `DEEPSEA_ENCODER_URL=http://127.0.0.1:8091 node bench/run.mjs --suite locomo --locomo-file <locomo10.json> --rerank off` (total 281.3 s; ingest+index DeepSea 205.7 s, BM25 0.39 s; 5882 docs, 1 rejected `E-deepsea-memory-js-001`; 1532 answerable, 446 unanswerable; 8 dropped).

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| DeepSea | 38.8% | 61.1% | 68.4% | 0.482 | 4.0% | 5.2% | 35.1 | 54.9 |
| BM25 | 27.2% | 50.6% | 58.4% | 0.370 | 0.0% | 0.0% | 0.7 | 1.5 |

**By category**

| System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|
| adversarial / DeepSea (n=446) | n/a | n/a | n/a | n/a | n/a | 5.2% | 33.1 | 49.0 |
| adversarial / BM25 | n/a | n/a | n/a | n/a | n/a | 0.0% | 0.6 | 1.1 |
| multi_hop / DeepSea (n=282) | 24.5% | 50.7% | 59.2% | 0.351 | 6.0% | n/a | 33.6 | 53.2 |
| multi_hop / BM25 | 13.8% | 31.6% | 43.3% | 0.212 | 0.0% | n/a | 0.6 | 1.3 |
| open_domain / DeepSea (n=89) | 21.3% | 30.3% | 36.0% | 0.252 | 16.9% | n/a | 35.9 | 52.5 |
| open_domain / BM25 | 10.1% | 29.2% | 34.8% | 0.173 | 0.0% | n/a | 0.7 | 1.4 |
| single_hop / DeepSea (n=841) | 41.0% | 64.8% | 72.5% | 0.509 | 2.1% | n/a | 36.8 | 57.3 |
| single_hop / BM25 | 32.7% | 56.5% | 63.5% | 0.427 | 0.0% | n/a | 0.7 | 1.8 |
| temporal / DeepSea (n=320) | 50.6% | 69.1% | 74.7% | 0.588 | 3.8% | n/a | 35.0 | 56.2 |
| temporal / BM25 | 29.4% | 58.1% | 65.0% | 0.416 | 0.0% | n/a | 0.6 | 1.8 |
## V6.2 Evidence-Gate, Retrieval & End-to-End QA Upgrade

Upgrades included in this release (zero external dependencies, zero schema changes, `@policy_dataset_tuning: forbidden`):
- Bounded Damerau-Levenshtein OOV typo/transposition rescue + strict entity/numeric/polarity/absent-property evidence gate, with lazy `WeakMap` candidate metadata and Phase 3 SQLite query-plan / O(1) `ivf-int8` tombstone optimizations (`deepsea bench --chunks 2000 --queries 200 --concurrency 8`: `p50 198.56-250.45 ms / p95 243.81-402.26 ms` vs `313.5 / 422.7 ms` baseline on ARM64 Neoverse-N1).
- Lightweight ASCII English morphological stemmer (`s:<stem>` secondary posting, zero interference with Vietnamese diacritics).
- Conversational wrapper normalization (`cleanQueryForRerank`) + relative-plus-absolute cross-encoder score calibration with `#3` cluster contrast and unaccented Vietnamese protection.
- Semantic dedup preservation for distinct-source dated policy updates, post-rerank recency/update tie-breaking, and multi-chunk source diversification in `rerankWithMMR`.

### 1. Core Retrieval Benchmarks (`0-LLM` at ingest & query)

#### Offline (`hashing`, ARM64 `Neoverse-N1`, `node v22.23.5`)

| Suite | System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| `vi-sme-v1` | DeepSea V6.2 | **82.0%** | **90.2%** | **91.4%** | **0.853** | **7.1%** | **31.8%** | 12.4 | 28.7 |
| `vi-sme-v1` | BM25 | 76.1% | 93.7% | 96.9% | 0.843 | 0.0% | 0.0% | 0.1 | 0.2 |
| `locomo10` (turn) | DeepSea V6.2 | **36.1%** | **56.7%** | **65.0%** | **0.452** | **7.6%** | **10.8%** | 16.9 | 27.5 |
| `locomo10` (turn) | BM25 | 27.2% | 50.6% | 58.4% | 0.370 | 0.0% | 0.0% | 0.6 | 0.9 |

#### Neural E5 (`intfloat/multilingual-e5-small`) & Cross-Encoder (`mmarco-mMiniLMv2-L12-H384-v1`)

| Suite & Config | CPU | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| `vi-sme-v1` E5 (`rerank=off`) | x86_64 Xeon AVX-512 | **85.5%** | **94.5%** | **95.3%** | **0.896** | 4.3% | **25.8%** | 190.7 | 292.1 |
| `vi-sme-v1` E5+Rerank (`topK=10`) | x86_64 Xeon AVX-512 | **91.4%** | **94.5%** | **94.5%** | **0.928** | 5.1% | 34.8% | — | — |
| `vi-sme-v1` E5+Rerank (`topK=10`) | ARM64 Neoverse-N1 | **89.8%** | **94.5%** | **94.5%** | **0.919** | 5.5% | **39.4%** | **211.5** | 448.9 |
| `locomo10` (turn) E5 (`rerank=off`) | ARM64 Neoverse-N1 | **40.8%** | **64.3%** | **71.9%** | **0.508** | 3.3% | 4.7% | **33.7** | **50.8** |

#### Session-Granularity Retrieval & Context Compression (`0-LLM`)

| Suite & Mode | n | Hit@1 | Hit@5 | Hit@10 | AllGold@10 | MRR@10 | Abstain (ans./unans.) | Haystack -> Ret Tok | Token Saved | p50 ms |
|---|---|---|---|---|---|---|---|---|---|---|
| `locomo-session` Offline (strict) | 1,978 | 64.2% | 88.1% | 92.2% | 83.2% | 0.743 | 3.3% / 4.5% | 24,068 -> 1,701 | **92.9%** | 105.3 |
| `locomo-session` E5 (strict) | 1,978 | 69.0% | 90.5% | 93.7% | 85.3% | 0.782 | 2.4% / 3.6% | 24,068 -> 1,708 | **92.9%** | 204.1 |
| `locomo-session` E5 (RAG, `allowAbstain: false`) | 1,978 | **71.7%** | **92.8%** | **96.3%** | **87.8%** | **0.806** | 0.0% / 0.0% | 24,068 -> 1,745 | **92.8%** | **41.9** |
| `locomo-session` E5+Rerank `topK=10` (strict) | 1,978 | **73.8%** | **90.8%** | **93.1%** | **85.0%** | **0.812** | 4.2% / 4.9% | 24,068 -> 1,662 | **93.1%** | 1091.1 |
| `locomo-session` BM25 baseline | 1,978 | 62.3% | 87.5% | 94.7% | 83.6% | 0.733 | 0.0% / 0.0% | 24,068 -> n/a | — | 0.1 |
| `LongMemEval-S` Offline Strict (full 500) | 500 | 73.6% | 79.8% | 80.8% | 75.5% | 0.765 | 18.3% / **43.3%** | 125,159 -> 1,516 | **98.8%** | 383.5 |
| `LongMemEval-S` Offline RAG (full 500) | 500 | **82.8%** | **94.9%** | **97.7%** | **88.7%** | **0.882** | 0.0% / 0.0% | 125,159 -> 1,927 | **98.5%** | **108.8** |
| `LongMemEval-S` BM25 baseline (full 500) | 500 | 86.8% | 96.8% | 98.1% | 90.2% | 0.909 | 0.0% / 0.0% | 125,159 -> n/a | — | 0.5 |

`LongMemEval-S` full 500/500 Offline RAG by category: `knowledge-update` (`100.0%` Hit@5/10, MRR `0.970`), `single-session-user` (`100.0%` Hit@10/AllGold@10), `single-session-assistant` (`98.2%` Hit@5/10), `multi-session` (`98.4%` Hit@10), `single-session-preference` (`96.7%` Hit@10), `temporal-reasoning` (`94.5%` Hit@10).

### 2. End-to-End QA + Cross-Family LLM-Judge (`0-LLM` ingest + 2-Stage `recall -> openEvidence`)

All E2E QA runs use strictly separated cross-family judges (Reader model family != Judge model family) and zero LLM calls during ingestion.

| Benchmark & Retrieval Tier | Questions | Reader LLM | Cross-Family Judge | Context Saved | Overall E2E QA | Answerable | Abstention / Adv | Key Categories |
|---|---|---|---|---|---|---|---|---|
| **LoCoMo Full** (E5 RAG + `openEvidence` top-8) | **1,986 / 1,986** | `gpt-6.1-terra` | `claude-haiku-5.5` | **72.0%** (`23.3K -> 6.5K`) | **78.80%** | 77.60% | **82.96%** | `single_hop 88.1%`, `temporal 76.3%`, `multi_hop 56.7%`, `open_domain 51.0%` |
| **LongMemEval-S Full** (Offline RAG + `openEvidence` top-5) | **497 / 500** (`3` empty*) | `claude-haiku-5.5` | `llama-3.3-70b-instruct` | **89.2%** (`125.2K -> 13.5K`) | **76.66%** (*76.20% / 500) | 75.59% | **93.33%** | `assistant 98.2%`, `user 89.1%`, `update 87.5%`, `temporal 76.6%`, `pref 66.7%`, `multi 52.1%` |
| **LoCoMo Stratified 100** (20 x 5 cats, E5 + `openEvidence` top-8) | 96 / 100 | `deepseek-v4.1-flash` | `gpt-6.1-terra` | 64.2% | **82.29%** | 78.95% | **95.00%** | `single_hop 95.0%`, `temporal 88.9%`, `open_domain 80.0%` |
| **LoCoMo Stratified 100** (20 x 5 cats, E5 + `openEvidence` top-8) | 95 / 100 | `claude-haiku-5.5` | `gpt-6.1-terra` | 64.2% | **76.84%** | 73.33% | **90.00%** | `single_hop 85.0%`, `temporal 76.5%`, `open_domain 70.0%`, `multi_hop 61.1%` |
| **LongMemEval-S Stratified 60** (Offline + `openEvidence` top-5) | 60 / 60 | `deepseek-v4.1-flash` | `claude-haiku-5.5` | **89.1%** | **70.00%** | 62.50% | **100.00%** | `user 100.0%`, `abstention 100.0%`, `temporal 75.0%` |

*On `LongMemEval-S` full 500, 3 ultra-long `temporal-reasoning` prompts returned empty completions from the reader API; both the scored denominator (`381/497 = 76.66%`) and conservative full-500 denominator (`381/500 = 76.20%`) are reported.

## Post-Upgrade Verification (PR1–PR4 · git `9736d21`)

Measured sequentially on ARM64 `Neoverse-N1` (`node v22.23.5`, zero external runtime dependencies) after merging:
- PR1: 48-edge entity graph discovery cap + bounded `gcDoneJobs` queue maintenance.
- PR2: Streamable HTTP MCP (`/api/deepsea/mcp`, protocol negotiation up to `2026-07-28`) + opt-in deterministic Headroom context compressor.
- PR3: High-precision secret redactor (`redactSensitiveOutput`), versioned continuation handoffs (`kind = 'handoff'`), and opt-in agent hook kit (`--with-hooks`).
- PR4: Deterministic 5-category Compression Fidelity Probes (`withProbes`) and lesson recurrence escalation telemetry (`sourceCount`, `outcomeCounts`, `recurrenceCount`, `needsEscalation`).

### 1. Core Retrieval Benchmarks (`0-LLM`, git `9736d21`)

| Suite & Mode | System | hit@1 | hit@5 | hit@10 | MRR@10 | abstain (ans.) | correct abstain (unans.) | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| `vi-sme-v1` Offline (`hashing`) | DeepSea | **81.6%** | 90.2% | 91.4% | **0.850** | 7.1% | **31.8%** | 17.0 | 64.5 |
| `vi-sme-v1` Offline | BM25 | 76.1% | 93.7% | 96.9% | 0.843 | 0.0% | 0.0% | 0.1 | 0.5 |
| `locomo10` (turn) Offline | DeepSea | **36.2%** | **56.7%** | **64.9%** | **0.453** | 7.5% | **11.0%** | 18.2 | 47.7 |
| `locomo10` (turn) Offline | BM25 | 27.2% | 50.6% | 58.4% | 0.370 | 0.0% | 0.0% | 0.7 | 2.3 |
| `vi-sme-v1` E5 (`rerank=off`) | DeepSea | **85.5%** | **94.5%** | **95.3%** | **0.899** | 3.9% | **24.2%** | 34.1 | 62.5 |
| `locomo10` (turn) E5 (`rerank=off`) | DeepSea | **40.9%** | **64.5%** | **71.9%** | **0.509** | 3.2% | **4.7%** | 38.9 | 90.6 |
| `vi-sme-v1` E5 + Rerank (`rerank=on`) | DeepSea | **89.8%** | **94.9%** | **94.9%** | **0.922** | 5.1% | **37.9%** | 430.7 | 598.0 |

### 2. Multi-Axis Evaluation (`deepsea eval --full`) & Load Profile (`deepsea bench`)

- `deepsea eval --full` (`hash-features-v1-256`, 110 answerable + 30/15 abstention + 10,000-chunk `scale_profile`):
  - Overall: **Top-1 `90.0%` | Top-5 `100.0%` | MRR `0.950` | Hallucination `3.3%` | False Abstain `0.0%` | Abstain Recall `96.7%` | Scope leaks `0`**.
  - Axes: `vi_diacritics 100.0%`, `temporal_reasoning 100.0%`, `knowledge_updates 100.0%`, `unified_islands 100.0% (leaks=0)`, `multi_hop 45.0% Top-1 / 100.0% Top-5`.
  - `scale_profile` (10,000 chunks, `ivf-int8`): `668.72 chunks/s` ingest (`14,953.88 ms`), recall `p50 426.61 ms / p95 908.96 ms`, `792.71 MiB` RSS.
- `deepsea bench --queries 200 --concurrency 8 --chunks 2000`: ingest `3,330.58 ms`, recall **`p50 254.62 ms` / `p95 421.78 ms`** (`max 568.10 ms`, `474.77 MiB` RSS).

### 3. Headroom Context Compression & Compression Fidelity Probes

| Dataset / Workload | Base Tokens | Headroom Tokens | Token Saved | Probe Retention | `ev1_` Handles Preserved | Avg Latency (Base -> Headroom) |
|---|---:|---:|---:|---:|---:|---|
| `vi-sme-v1` (60 answerable, short turns) | 70,347 | 70,347 | 0.00% | **1.0000** | **797/797 (100%)** | 27.52 -> 25.42 ms |
| `locomo10` conv-0 (60 answerable, short turns) | 88,037 | 86,252 | 2.03% | **0.9971** | **919/919 (100%)** | 34.02 -> 32.70 ms |
| Multi-paragraph Vietnamese policy (`targetRatio=0.55`) | 367 | 291 | **20.71%** | **1.0000 (15/15)** | **1/1 (100%)** | 80.32 -> 69.42 ms |
| Multi-paragraph English runbook (`targetRatio=0.55`) | 648 | 379 | **41.51%** | **0.9583 (23/24)** | **2/2 (100%)** | 35.79 -> 25.39 ms |
