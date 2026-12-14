# Benchmark fixtures

`vi-sme-v1.json` is a **fully synthetic** Vietnamese retrieval suite for a fictional small-business group (a homestay,
a motorbike rental shop, an accounting service and a local-specialty shop, plus group-wide HR rules). Every business,
person, price and date in it is invented; it contains no real customer or personal data.

License: **CC0-1.0** (public domain dedication). Reuse it freely.

Format:

- `documents`: `{ id, text }`, short policies, price lists, schedules, procedures, staff roles and dated
  announcements. Some announcements replace an older value (for example a price change); the older document stays in
  the corpus.
- `questions`: `{ id, category, question, gold }`. `gold` lists the document ids that answer the question (empty for
  `unanswerable`). Categories: `formal`, `conversational` (spoken fillers such as "anh ơi cho em hỏi ... ạ"),
  `no_diacritics` (typed without accents), `paraphrase` (different words than the document), `date_time` (dates,
  times or durations in the question), `multi_sentence` (two sentences), `latest_value` (asks for the current value
  where an older and a newer document disagree; gold is only the newer document) and `unanswerable` (plausible, but
  not covered by any document).

The LoCoMo dataset used by `bench/locomo.js` is **not** stored here: it is licensed CC BY-NC 4.0 by its authors and is
downloaded to a local cache (`$DEEPSEA_BENCH_CACHE` or `~/.cache/deepsea-bench/`) and checked against a pinned SHA-256.
