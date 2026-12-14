# Quickstart

This guide takes you from a fresh clone to a running memory server, a first stored memory, a cited answer and an MCP connection. It takes a few minutes and needs no API keys.

- [Requirements](#requirements)
- [1. Get the code](#1-get-the-code)
- [2. Create a key and start the server](#2-create-a-key-and-start-the-server)
- [3. Store a memory](#3-store-a-memory)
- [4. Recall, ask and check the evidence](#4-recall-ask-and-check-the-evidence)
- [5. Revise and retract](#5-revise-and-retract)
- [6. Use the CLI without a server](#6-use-the-cli-without-a-server)
- [7. Connect an agent over MCP](#7-connect-an-agent-over-mcp)
- [8. Enable semantic embeddings (optional)](#8-enable-semantic-embeddings-optional)
- [Next steps](#next-steps)

## Requirements

- **Node.js 22.13 or newer.** DeepSea Memory uses the built-in `node:sqlite` module. Node may print an `ExperimentalWarning` about SQLite; the `deepsea` launcher hides it.
- `git` and `openssl` (or any other way to make 32 random bytes).
- No npm packages, no database server, no network.

## 1. Get the code

```bash
git clone https://github.com/teddiesloco/deepsea-agent-memory.git
cd deepsea-agent-memory
npm test          # optional: runs the whole suite offline with node:test
```

Optionally put the `deepsea` command on your `PATH` (the rest of this guide uses `node bin/deepsea.mjs`, which works either way):

```bash
npm link
deepsea help
```

## 2. Create a key and start the server

Every record is encrypted with AES-256-GCM. The key comes from `DEEPSEA_ENCRYPTION_KEY` and is required for any on-disk database. It must be 64 hex characters (what `openssl rand -hex 32` prints) or a passphrase of at least 32 characters; anything shorter is rejected at startup.

```bash
export DEEPSEA_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export DEEPSEA_BEARER_TOKEN=dev-token
export DEEPSEA_SCOPES=demo

node bin/deepsea.mjs serve --db ./data/deepsea.db
# DeepSea Memory listening on http://127.0.0.1:8788/api/deepsea
```

> [!WARNING]
> Losing `DEEPSEA_ENCRYPTION_KEY` means losing the data. Keep it in a secret manager, separate from the database file. Never commit it.

> [!NOTE]
> The JSON responses on this page are **illustrative**: they are shortened, and ids, scores, counts, handles and token usage vary with your data, version and configuration.

What these variables do:

- `DEEPSEA_BEARER_TOKEN` maps a static token to the principal `owner` (change it with `DEEPSEA_PRINCIPAL_ID`).
- `DEEPSEA_SCOPES` lists the scopes that principal can use. Owners get `admin` on them.
- The server binds to `127.0.0.1:8788` by default. The parent directory of `--db` is created for you.

Check that it is up:

```bash
curl -s -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" http://127.0.0.1:8788/api/deepsea/health
```

```json
{"ok":true,"encoder":"hash-features-v1-256","degraded":false,"scopes":1,"records":0,"vectorBackend":"sqlite", "...": "..."}
```

The default encoder (`hash-features-v1-256`) is deterministic and fully offline. It is keyword-leaning, not semantic. To use a neural embedding model, see [step 8](#8-enable-semantic-embeddings-optional) and [configuration](configuration.md#embeddings-and-vectors).

## 3. Store a memory

A memory starts as a **source**: a piece of content with a `sourceId`, a `kind` and a revision number.

```bash
curl -s http://127.0.0.1:8788/api/deepsea/sources/ingest \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" -H 'content-type: application/json' \
  -d '{"scopeId":"demo","sourceId":"standup-2026-12-01","kind":"chat",
       "content":"Maria owns the database migration and needs a rollback plan by Thursday."}'
```

```json
{"sourceId":"standup-2026-12-01","revision":1,"chunks":3,"records":1,"deduped":0,"lessons":0,"status":"ingested"}
```

Before anything is stored, the content passes the [purity gate](security.md#purity-gate). Content that contains, for example, an email address, a payment card number, a password, a private key or API token, or a prompt-injection phrase is rejected with `422 PII_OR_INJECTION_BLOCKED`. The error names the category (`"category":"email"`), never the content.

Ingesting the same content again returns `"status":"duplicate"`.

## 4. Recall, ask and check the evidence

**Recall** returns ranked memories plus a packed context block for your prompt:

```bash
curl -s http://127.0.0.1:8788/api/deepsea/recall \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" -H 'content-type: application/json' \
  -d '{"scopeId":"demo","query":"Who owns the database migration?","budget":"low","limit":5}'
```

Abridged, illustrative response (scores, ids and usage vary):

```json
{
  "items": [
    {
      "recordId": "mem_…",
      "text": "Maria owns the database migration and needs a rollback plan by Thursday.",
      "score": 0.79,
      "arms": { "lexical": 0.62, "semantic": 0.46, "entity": 0, "temporal": 0, "graph": 1 },
      "source": { "sourceId": "standup-2026-12-01", "revision": 1 },
      "evidenceHandle": "ev1_…"
    }
  ],
  "context": "…trust frame + <evidence> blocks…",
  "usage": { "tokens": 107, "chars": 425, "maxTokens": 1500, "maxChars": 7500 },
  "abstained": false,
  "abstainReason": null
}
```

- `budget` is `low`, `mid` (default) or `high`, or a positive token count.
- `context` wraps evidence in a trust frame that tells the model the evidence is data, not instructions.
- `abstained: true` means nothing was relevant enough. Your agent should say it does not know.

**Ask** returns an extractive answer with citations:

```bash
curl -s http://127.0.0.1:8788/api/deepsea/ask \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" -H 'content-type: application/json' \
  -d '{"scopeId":"demo","question":"Who owns the database migration?"}'
```

```json
{"answer":"Maria owns the database migration and needs a rollback plan by Thursday. [standup-2026-12-01@1]",
 "citations":[{"sourceId":"standup-2026-12-01","revision":1,"recordId":"mem_…","evidenceHandle":"ev1_…"}], "…": "…"}
```

**Open the evidence** to prove a citation is still valid. The handle is signed; opening it re-checks your access, that the source was not retracted and that the cited revision is still current:

```bash
curl -s -G http://127.0.0.1:8788/api/deepsea/evidence/open \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" \
  --data-urlencode 'handle=ev1_…paste-from-recall…'
```

A current citation returns `"status":"resolved"` with the text and neighbouring chunks. After the source is revised, the same handle fails with `409 EVIDENCE_STALE` (`citedRevision` vs `currentRevision`); after it is retracted, it returns `404`.

## 5. Revise and retract

```bash
# Revise: pass the revision you are replacing; the server rejects it if someone revised first
curl -s http://127.0.0.1:8788/api/deepsea/sources/revise \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" -H 'content-type: application/json' \
  -d '{"scopeId":"demo","sourceId":"standup-2026-12-01","revision":1,
       "content":"Maria and Duc own the database migration; rollback plan due Thursday."}'

# Retract: the memory disappears from recall immediately
curl -s http://127.0.0.1:8788/api/deepsea/sources/retract \
  -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" -H 'content-type: application/json' \
  -d '{"scopeId":"demo","sourceId":"standup-2026-12-01"}'
```

`GET /provenance/trace?scopeId=demo&sourceId=standup-2026-12-01` shows the source → revision → chunk chain at any time.

## 6. Use the CLI without a server

Every CLI command opens the database directly. Set `DEEPSEA_ENCRYPTION_KEY` and point `--db` at the same file (stop the server first, or use a different file):

```bash
echo "The Pro plan costs 49 USD per seat per month from January 2027." > pricing.txt

node bin/deepsea.mjs ingest-file --db ./data/deepsea.db --scope demo --file pricing.txt
node bin/deepsea.mjs search-read --db ./data/deepsea.db --scope demo --query "Pro plan pricing" --limit 3
node bin/deepsea.mjs ask         --db ./data/deepsea.db --scope demo --question "What does the Pro plan cost?"
node bin/deepsea.mjs trace       --db ./data/deepsea.db --scope demo --source pricing.txt
node bin/deepsea.mjs reflect     --db ./data/deepsea.db --scope demo --query "pricing decisions"
```

Run `node bin/deepsea.mjs help` for every command. Exit codes: `0` success, `1` bad arguments, `2` runtime error, `3` authentication or permission error.

## 7. Connect an agent over MCP

```bash
npm link    # once, so agent configs can launch `deepsea`
cd /path/to/your/project
deepsea init claude-code --scope my-project --db ~/.deepsea/memory.db   # or: npx -y deepsea-memory@latest init claude-code ...
```

This writes (or merges into) `.mcp.json`. Start Claude Code from a shell where `DEEPSEA_ENCRYPTION_KEY` is exported and the `deepsea-memory` server shows up with 25 tools. Other agents and manual setup are covered in [mcp.md](mcp.md).

## 8. Enable semantic embeddings (optional)

Out of the box recall is keyword-leaning: the built-in encoder is feature hashing, so a query that shares no words with a memory will usually not find it. For semantic similarity, choose an embedding model before you ingest data and set these variables in the environment of `deepsea serve` (or of the agent that launches `deepsea mcp`):

```bash
# Option A: a local OpenAI-compatible embedding server on loopback that serves intfloat/multilingual-e5-small
export DEEPSEA_EMBED_PROVIDER=local-e5
export DEEPSEA_EMBED_URL=http://127.0.0.1:8091          # DeepSea Memory calls /v1/embeddings on it

# Option B: OpenAI (remote endpoints must be https and explicitly allowed)
export DEEPSEA_EMBED_PROVIDER=openai-small
export DEEPSEA_EMBED_URL=https://api.openai.com
export DEEPSEA_EMBED_API_KEY="<your OpenAI API key>"
export DEEPSEA_EMBED_ALLOW_REMOTE=1
export DEEPSEA_EMBED_MAX_BUDGET_USD=5                   # optional spending ceiling
```

Restart, then check `GET /health`: `encoder` reports the active encoder, which should no longer be `hash-features-v1-256`. Vectors from different models live in separate model spaces and are never compared with each other, so pick the model before you ingest. With a remote provider, memory text is sent to that provider for embedding. Other presets (`bge-m3`, `gemini-embedding`, `voyage-3-lite`, `openai-large`), the sidecar option and the cost ceiling are in [configuration](configuration.md#embeddings-and-vectors).

## Next steps

- [MCP tools](mcp.md): every tool and its arguments
- [HTTP API](http-api.md): every route, auth and limits
- [Configuration](configuration.md): embeddings, reflection, media, maintenance, vector backends
- [Architecture](architecture.md): how ingest and recall work
- [Security](security.md): threat model and hardening checklist
