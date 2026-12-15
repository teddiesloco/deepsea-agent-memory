# MCP server

DeepSea Memory is a Model Context Protocol (MCP) memory server. It gives any MCP client (Claude Code, Cursor, Codex, Antigravity and others) long-term memory with 25 tools for storing, recalling, citing, consolidating and governing knowledge.

- [Transports](#transports)
- [Set up your agent](#set-up-your-agent)
- [Manual configuration](#manual-configuration)
- [Tools](#tools)
- [Shared server: HTTP-backed bridge](#shared-server-http-backed-bridge)
- [Protocol details](#protocol-details)
- [Suggested agent instructions](#suggested-agent-instructions)

## Transports

| Transport | Command / endpoint | Opens the DB | Use it when |
|---|---|---|---|
| stdio | `deepsea mcp --db <file>` | yes, in the agent's process | One agent on one machine. Simplest setup. The process also runs the background workers (embedding queue, media jobs) and drains the queue on exit. |
| stdio → HTTP | `node bin/deepsea-http-mcp.mjs` | no, forwards to `deepsea serve` | Several agents share one server and one database. |
| Streamable HTTP (MCP) | `POST|DELETE /api/deepsea/mcp` | no, served by `deepsea serve` | Standard Streamable HTTP MCP transport (protocol negotiation `2024-11-05` .. `2026-07-28`, `Mcp-Session-Id`, SSE/JSON, bearer auth, loopback/allowlisted `Origin` guard). |
| HTTP (JSON-RPC legacy) | `POST /api/deepsea/mcp-rpc` | no, served by `deepsea serve` | Single-message MCP JSON-RPC 2.0 over HTTP with bearer auth. |

The stdio server runs as the principal in `DEEPSEA_PRINCIPAL_ID` (default `owner`) with the scopes in `DEEPSEA_SCOPES`. Over HTTP the principal comes from the bearer token.

## Set up your agent

The `init` command writes a config file for your agent, merges it into any existing file without touching your other servers, and never writes the encryption key.

```bash
# inside the project where your agent runs; no clone or install needed
npx -y deepsea-memory@latest init claude-code --scope my-project --db ~/.deepsea/memory.db
```

Run through `npx`, the generated entry starts the server with `npx -y deepsea-memory@latest mcp`. From a clone, run `npm link` once to put `deepsea` on your `PATH`; then `deepsea init claude-code ...` writes `deepsea` as the command. `--agent claude-code` is an equivalent spelling of the positional agent.

| Agent | Config file (relative to `--dir`, default: current directory) | Format |
|---|---|---|
| `claude-code` | `.mcp.json` | `mcpServers` JSON |
| `cursor` | `.cursor/mcp.json` | `mcpServers` JSON |
| `codex` | `.codex/config.toml` | TOML block between `# BEGIN deepsea-memory` / `# END deepsea-memory` |
| `antigravity` | `.agents/mcp_config.json` | `mcpServers` JSON; for all projects, put the same entry in `~/.gemini/config/mcp_config.json` ([Antigravity docs](https://antigravity.google/docs/customization-discovery/)) |
| `mcp-generic` | `deepsea-mcp.json` | `mcpServers` JSON, copy it into any client |
| `http-json` | `deepsea-memory.config.json` | HTTP settings (`url`, `scope`, `principal_id`, `token_env`, …) for integrations that call the HTTP API instead of MCP |

Options:

- `--scope` (default `default`): scope the agent reads and writes.
- `--db` (default `./deepsea.sqlite`): database file. Use an absolute path so every project points to the same file, or one file per project for strict separation.
- `--url` (default `http://127.0.0.1:8788`): server URL written for `http-json`.
- `--dir`: target directory.
- `--launcher npx|bin`: how the generated entry starts the server. Default: `npx` when `init` itself runs through `npx` or `npm exec` (detected from npm's exec environment or an `_npx` cache path), because there is then no `deepsea` on `PATH`; otherwise `bin` (the `deepsea` command, for global installs, `npm link` and clones).
- `--with-hooks`: opt-in installation of zero-dependency ESM hooks under `.deepsea/hooks/` (`secret-output-guardrail.mjs` and `session-handoff-hook.mjs`, reading tokens only from environment variables, fail-open). Off by default.
- `--dry-run`: print the merged result without writing.

### Encryption key

Generate the key once and keep it in a secret manager:

```bash
openssl rand -hex 32
```

`DEEPSEA_ENCRYPTION_KEY` must be 64 hex characters (the output above) or a passphrase of at least 32 characters. Export it in the shell, launcher or keychain integration that starts your agent:

```bash
export DEEPSEA_ENCRYPTION_KEY="<64 hex characters>"
```

The key itself is never written to a config file. Each generated config forwards it in that client's own syntax:

| Agent | How the key reaches the server |
|---|---|
| `claude-code` | `"DEEPSEA_ENCRYPTION_KEY": "${DEEPSEA_ENCRYPTION_KEY}"` in `env` (Claude Code expands `${VAR}`) |
| `cursor` | `"DEEPSEA_ENCRYPTION_KEY": "${env:DEEPSEA_ENCRYPTION_KEY}"` in `env` (Cursor expands `${env:VAR}`) |
| `codex` | `env_vars = ["DEEPSEA_ENCRYPTION_KEY"]`, which forwards the variable from Codex's environment |
| `antigravity`, `mcp-generic` | Not listed; the server inherits it from the environment that launches the client |

If a client hands the placeholder over unexpanded (for example the literal text `${DEEPSEA_ENCRYPTION_KEY}`), the server refuses to start with `invalid DEEPSEA_ENCRYPTION_KEY: encryption key looks like an unexpanded variable reference`. It never uses a placeholder as a key. Keys shorter than 32 characters are rejected the same way.

## Manual configuration

Without `npm link`, call Node directly with absolute paths:

```json
{
  "mcpServers": {
    "deepsea-memory": {
      "command": "node",
      "args": [
        "--disable-warning=ExperimentalWarning",
        "/absolute/path/to/deepsea-agent-memory/bin/deepsea.mjs",
        "mcp",
        "--db",
        "/Users/you/.deepsea/memory.db"
      ],
      "env": {
        "DEEPSEA_SCOPES": "my-project",
        "DEEPSEA_PRINCIPAL_ID": "owner"
      }
    }
  }
}
```

As written, the server inherits `DEEPSEA_ENCRYPTION_KEY` from the environment that launches the client. To forward it explicitly, add the line for your client from the [encryption key](#encryption-key) table to `env`.

Codex (`.codex/config.toml`):

```toml
# BEGIN deepsea-memory
[mcp_servers.deepsea_memory]
command = "deepsea"
args = ["mcp", "--db", "/Users/you/.deepsea/memory.db"]
env_vars = ["DEEPSEA_ENCRYPTION_KEY"]

[mcp_servers.deepsea_memory.env]
DEEPSEA_DB_PATH = "/Users/you/.deepsea/memory.db"
DEEPSEA_SCOPES = "my-project"
DEEPSEA_PRINCIPAL_ID = "owner"
# END deepsea-memory
```

Remove an integration cleanly from code with `uninstallAgentIntegration({ agent, targetDir })` exported by the package; it deletes only the `deepsea-memory` entry or block.

## Tools

All tools take a `scopeId` (except `memory_open_evidence`, whose handle already names its scope). Every call is checked against the caller's grants. Results are returned as JSON text content; errors set `isError: true` and carry the same `{code, name, message, retryable}` body as the HTTP API.

### Write and maintain

| Tool | Purpose | Required arguments |
|---|---|---|
| `memory_ingest` | Store a text source (chat, note, file, …) after the purity gate. | `scopeId`, `content` |
| `memory_append` | Append content to a live source, keeping existing chunks and vectors. | `scopeId`, `sourceId`, `content` |
| `memory_retract` | Retract a source; its memories leave results immediately. | `scopeId`, `sourceId` |
| `memory_trace` | Show the source → revision → chunk provenance chain. | `scopeId`, `sourceId` |
| `memory_lesson_record` | Record a lesson (`directive`, `preference`, `correction`, `context`) linked to its sources. | `scopeId`, `branch`, `text`, `sourceIds` |
| `memory_lesson_list` | List active lessons with recurrence & escalation telemetry (`sortBy`, `needsEscalationOnly`, `minRecurrence`, `escalationThreshold`). | `scopeId` |
| `memory_lesson_outcome` | Record lesson application outcome (`applied`, `improved`, `still_failing`) with optional `supersededBy`. | `scopeId`, `lessonId`, `outcome` |
| `memory_handoff_save` | Save or revise a structured continuation handoff (`kind = 'handoff'`) in encrypted versioned CAS storage. | `scopeId`, `taskId`, `summary` |
| `memory_handoff_latest` | Retrieve the latest continuation handoff for a scope or a specific `taskId`. | `scopeId` |
| `memory_fact_record` | Record a fact with authority rank and validity window (`validFrom`, `validUntil`). | `scopeId`, `subject`, `predicate`, `value` |
| `memory_vault_write` | Write an encrypted record to a Vault leaf branch, under branch ACL. | `scopeId`, `branchId`, `text` |
| `memory_distill_batch` | Distill a chat thread in batch into a Vault branch and refresh its live SNAP summary. | `scopeId`, `threadId` |
| `memory_consolidate` | Run four-step consolidation (Digest → Store → Index → Promote). | `scopeId` |

### Recall and answer

| Tool | Purpose | Required arguments |
|---|---|---|
| `memory_recall` | Hybrid recall with trust frame, token budget (`low`, `mid`, `high`), optional `headroom` compression and abstention. Optional `personKey` adds that person's profile card. | `scopeId`, `query` |
| `memory_ask` | Single-turn question answering: extractive answer plus citations. | `scopeId`, `question` |
| `memory_recall_multi` | Recall across several scopes, budget split evenly, ACL checked per scope. | `scopeIds`, `query` |
| `memory_recall_layered` | Layered recall at depth `auto`, `L0`, `L1` or `L2` within a token budget; supports opt-in `headroom` compression and `withProbes` fidelity scoring. | `scopeId`, `query` |
| `memory_browse` | Browse the knowledge tree: sources, lessons, facts, Vault branches (cursor-paginated). | `scopeId` |
| `memory_drill_down` | Read the L0/L1/L2 chunks of one source, optionally by ordinal. | `scopeId`, `sourceId` |
| `memory_open_evidence` | Open an `ev1_` citation handle; re-checks ACL, retraction and revision, and returns neighbouring passages. | `handle` |
| `memory_vault_pack` | Pack Vault context (SNAP plus a record window) for the prompt in one call. | `scopeId`, `branchIds` |
| `memory_kg_as_of` | Query entities and relations of the knowledge graph as they were at `asOf`. | `scopeId` |

### Reflect and learn

| Tool | Purpose | Required arguments |
|---|---|---|
| `memory_reflect` | Synthesize knowledge with contradiction detection and citations; `saveAsModelKey` stores the result as a mental model. Modes: `auto`, `deterministic`, `llm`. | `scopeId`, `query` |
| `memory_mental_model` | Compile, get or list mental models (`action`: `compile`, `get`, `list`). | `scopeId`, `action` |

### People, media and settings

| Tool | Purpose | Required arguments |
|---|---|---|
| `memory_person_consent` | Set a person's consent (`owner`, `staff`, `consented`, `none`). Owner only; `none` deletes the profile. | `scopeId`, `personKey`, `consent` |
| `memory_person_profile` | Read a person's living profile with citations; omit `personKey` to list people with a consent decision. | `scopeId` |
| `memory_ingest_media` | Remember an image or short video sent as base64; returns a `jobId` and processes in the background. | `scopeId`, `mime`, `dataBase64` |
| `memory_media_status` | Check a media job: `queued`, `processing`, `done` or `failed`. | `scopeId`, `jobId` |
| `memory_scope_settings` | Read the effective scope settings, or (owner, with `patch`) override them. | `scopeId` |

The full JSON Schema of every tool is returned by `tools/list` and defined in [`src/mcp_server.js`](../src/mcp_server.js).

## Shared server: HTTP-backed bridge

When several agents should share one memory, run a single `deepsea serve` and give each agent the bridge. The bridge keeps no state, opens no database and only talks to a loopback URL.

```bash
# terminal 1: the shared server
export DEEPSEA_ENCRYPTION_KEY=... DEEPSEA_BEARER_TOKEN=team-token DEEPSEA_SCOPES=team
deepsea serve --db ~/.deepsea/team.db
```

```json
{
  "mcpServers": {
    "deepsea-memory": {
      "command": "node",
      "args": ["/absolute/path/to/deepsea-agent-memory/bin/deepsea-http-mcp.mjs"],
      "env": {
        "DEEPSEA_URL": "http://127.0.0.1:8788",
        "DEEPSEA_TOKEN": "team-token",
        "DEEPSEA_SCOPE_ID": "team"
      }
    }
  }
}
```

The bridge strips identity fields (`principalId`, `session`, `system`, `deviceLocal`, `now`) from tool arguments, so the server decides who the caller is from the token alone. It forwards 20 of the 25 tools; the people, media and scope-settings tools (`memory_person_consent`, `memory_person_profile`, `memory_ingest_media`, `memory_media_status`, `memory_scope_settings`) are available through the stdio server or the HTTP API. Bridge variables are listed in [configuration.md](configuration.md#http-backed-mcp-bridge).

## Protocol details

- JSON-RPC 2.0, one message per line on stdin/stdout.
- `initialize` returns `protocolVersion: "2024-11-05"` and `serverInfo.name: "deepsea-memory"`, with the `tools` capability.
- Supported methods: `initialize`, `ping`, `tools/list`, `tools/call`. Notifications (no `id`) get no reply.
- Arguments starting with `_` and server-internal keys are dropped before the call; `limit` is clamped.

Quick check from a shell:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | deepsea mcp --db ./data/deepsea.db
```

## Suggested agent instructions

Agents use memory better with a short rule in their system prompt or `CLAUDE.md` / `AGENTS.md`, for example:

```markdown
## Memory
- Before answering questions about past decisions, people or project history, call `memory_recall`.
- If the result has `abstained: true`, say you do not know instead of guessing.
- Cite `[sourceId@revision]` from results. Use `memory_open_evidence` before relying on an old citation.
- After a decision, correction or stated preference, store it with `memory_ingest` or `memory_lesson_record`.
- Never store secrets; the server will reject them anyway.
```
