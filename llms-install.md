# Install DeepSea Memory (instructions for an AI agent)

You are an AI coding agent. Follow these steps to install DeepSea Memory, an MCP memory server with 25 tools, and wire it into the agent or IDE you run in. Work unattended; stop only if a step fails and the troubleshooting table does not help.

Facts you can rely on:

- npm package: `deepsea-memory` (Apache-2.0, zero dependencies, needs Node.js >= 22.13).
- Data lives in one encrypted SQLite file. Losing the encryption key means losing the data.
- The server speaks MCP over stdio. Your client starts it itself, so there is no daemon to run for the default setup.

Hard rules:

1. Never print, log, commit or paste the encryption key into a config file, chat message or pull request. Config files must reference it by environment variable only.
2. Never overwrite an existing config file. `init` merges; use `--dry-run` first if the file already exists.
3. Do not store secrets, passwords or personal data in memory; the server rejects them.

## 1. Check prerequisites

```bash
node -v        # must print v22.13.0 or newer
npx --version  # ships with npm
openssl version
```

If Node is older than 22.13, install a newer Node (for example with `nvm install 22` or `fnm install 22`) and retry. No `npm install` is needed.

## 2. Create and persist the encryption key (once)

Skip this step if `~/.deepsea/encryption.key` already exists. Reusing the key is what keeps old memories readable.

```bash
mkdir -p ~/.deepsea && chmod 700 ~/.deepsea
[ -f ~/.deepsea/encryption.key ] || (umask 077 && openssl rand -hex 32 > ~/.deepsea/encryption.key)
```

Make the key available to the process that launches your agent. Add the export to the user's shell profile (pick the file from `$SHELL`: `~/.zshrc` for zsh, `~/.bashrc` for bash; for other shells use that shell's profile) if it is not there yet, then export it in the current shell:

```bash
case "${SHELL##*/}" in zsh) PROFILE=~/.zshrc ;; bash) PROFILE=~/.bashrc ;; *) PROFILE=~/.profile ;; esac
grep -qs 'DEEPSEA_ENCRYPTION_KEY' "$PROFILE" || \
  echo 'export DEEPSEA_ENCRYPTION_KEY="$(cat ~/.deepsea/encryption.key)"' >> "$PROFILE"
export DEEPSEA_ENCRYPTION_KEY="$(cat ~/.deepsea/encryption.key)"
```

Tell the user to restart the agent or IDE from a shell that has this variable, because GUI apps do not always read the profile.

## 3. Wire DeepSea Memory into your agent

Run this in the project root where the agent works. Pick the line for your agent. The agent name comes right after `init`.

```bash
npx -y deepsea-memory@latest init claude-code  --scope default --db ~/.deepsea/memory.db   # writes .mcp.json
npx -y deepsea-memory@latest init cursor       --scope default --db ~/.deepsea/memory.db   # writes .cursor/mcp.json
npx -y deepsea-memory@latest init codex        --scope default --db ~/.deepsea/memory.db   # writes .codex/config.toml
npx -y deepsea-memory@latest init antigravity  --scope default --db ~/.deepsea/memory.db   # writes .agents/mcp_config.json
npx -y deepsea-memory@latest init mcp-generic  --scope default --db ~/.deepsea/memory.db   # writes deepsea-mcp.json
npx -y deepsea-memory@latest init http-json    --url http://127.0.0.1:8788                 # writes deepsea-memory.config.json
```

Notes:

- Add `--dry-run` to preview. The command prints JSON with `action` (`dry_run` or `installed`) and `merged` (`true` when an existing file was extended) and the target file.
- `--db` should be an absolute path (a `~` is expanded by your shell). Use one shared file for one memory across projects, or one file per project for strict separation. `--scope` is the namespace inside the file.
- Run through `npx`, the generated entry launches the server with `npx -y deepsea-memory@latest mcp --db <file>`, so nothing needs to be on `PATH`. If you installed the package globally (`npm i -g deepsea-memory`) and want the entry to call `deepsea` instead, add `--launcher bin`.
- The key is referenced as `${DEEPSEA_ENCRYPTION_KEY}` (Claude Code), `${env:DEEPSEA_ENCRYPTION_KEY}` (Cursor) or `env_vars` (Codex). Antigravity and generic configs rely on the variable being inherited from the launching environment.
- Other clients (Cline, Windsurf, Zed, Continue, ...): run `init mcp-generic` and copy the `deepsea-memory` entry from `deepsea-mcp.json` into the client's MCP settings. The entry is `command: npx`, `args: ["-y", "deepsea-memory@latest", "mcp", "--db", "<file>"]`, with `env` carrying `DEEPSEA_DB_PATH`, `DEEPSEA_SCOPES`, `DEEPSEA_PRINCIPAL_ID` and the key from the environment.

## 4. Verify the server starts and exposes 25 tools

This starts the same stdio server your client will start, on a throwaway database, and lists the tools:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | DEEPSEA_SCOPES=default npx -y deepsea-memory@latest mcp --db "$(mktemp -d)/verify.db" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=s.trim().split("\n").map(JSON.parse).find(m=>m.id===2);console.log(r.result.tools.length+" tools");})'
```

Expected output: `25 tools`. Then ask the user to reload the agent (or run its MCP reload/refresh command) and confirm that `deepsea-memory` appears as a connected server (for Codex the server is named `deepsea_memory`). Check the tools by name with a harmless round trip: call `memory_ingest` with `{"scopeId":"default","content":"DeepSea Memory install check"}`, then `memory_recall` with `{"scopeId":"default","query":"install check"}`. The recall must return that text. Retract the test entry afterwards with `memory_retract` using the `sourceId` that `memory_ingest` returned.

### Optional: shared HTTP server

Only needed when several agents or programs share one memory, or when you want the HTTP API or the Inspector UI.

```bash
export DEEPSEA_BEARER_TOKEN="$(openssl rand -hex 16)"   # keep it secret; it is the HTTP login
export DEEPSEA_SCOPES=default
npx -y deepsea-memory@latest serve --db ~/.deepsea/memory.db &
# prints: DeepSea Memory listening on http://127.0.0.1:8788/api/deepsea

curl -s -H "authorization: Bearer $DEEPSEA_BEARER_TOKEN" http://127.0.0.1:8788/api/deepsea/health
# expected: {"ok":true, ... "scopes":1 ...}
```

The server binds to loopback by default; keep it that way unless a TLS reverse proxy sits in front. Do not run the HTTP server and a stdio server against the same database file with different keys.

## 5. Teach yourself how to use it

Read [skills/deepsea-memory/SKILL.md](https://github.com/teddiesloco/deepsea-agent-memory/blob/main/skills/deepsea-memory/SKILL.md). If your client supports skills (Claude Code), copy that folder to `~/.claude/skills/deepsea-memory/` (user-wide) or `.claude/skills/deepsea-memory/` (this project). Otherwise add its "Memory" rules to the project's `AGENTS.md`, `CLAUDE.md` or rules file.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `npx: command not found` | Node/npm not installed or not on `PATH` | Install Node.js >= 22.13, open a new shell |
| `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite` or `engines` warning | Node older than 22.13 | `node -v`, upgrade to 22.13 or newer |
| `DEEPSEA_ENCRYPTION_KEY is required for a file database` | Variable not set in the environment that started the server | Re-run step 2, then start the agent from a shell that has it exported |
| `invalid DEEPSEA_ENCRYPTION_KEY: ... unexpanded variable reference` | Client passed the literal text `${DEEPSEA_ENCRYPTION_KEY}` | The variable is unset where the client started; export it and restart the client |
| `invalid DEEPSEA_ENCRYPTION_KEY` (too short) | Key shorter than 32 characters | Use the 64-hex output of `openssl rand -hex 32` |
| Recall on an existing database returns nothing that used to be there | The server was started with a different key than the one that created the file | Restore the original key (`~/.deepsea/encryption.key`); do not generate a new one |
| Client lists `deepsea-memory` but shows no tools | Client started before the variable was exported, or first `npx` download timed out | Restart the client; run `npx -y deepsea-memory@latest --help` once to warm the cache |
| `unsupported agent '...'` | Typo in the agent name | Use one of `claude-code`, `cursor`, `codex`, `antigravity`, `http-json`, `mcp-generic` |
| `existing config file contains malformed JSON` | The target file is not valid JSON | Fix or move the file, then re-run `init`; it never overwrites a file it cannot parse |
| `403` / `SCOPE_ISOLATION_VIOLATION` on a tool call | The principal has no grant on that `scopeId` | Use the scope written by `init`, or re-run `init --scope <name>` |
| `401` from the HTTP API | Missing or wrong bearer token | Send `authorization: Bearer $DEEPSEA_BEARER_TOKEN` |
| `EADDRINUSE` on `serve` | Port 8788 is taken | Pass `--port <free port>` |
| `PII_OR_INJECTION_BLOCKED` on `memory_ingest` | The text contained a secret, personal data or prompt-injection text | Remove it and store a redacted version |

## Uninstall

Delete the `deepsea-memory` entry from the config file that `init` wrote (the `# BEGIN deepsea-memory` ... `# END deepsea-memory` block in `.codex/config.toml`). To erase data, delete the database file and `~/.deepsea/encryption.key`.

More: [README](https://github.com/teddiesloco/deepsea-agent-memory#readme) · [MCP tools](https://github.com/teddiesloco/deepsea-agent-memory/blob/main/docs/mcp.md) · [Configuration](https://github.com/teddiesloco/deepsea-agent-memory/blob/main/docs/configuration.md) · [Security](https://github.com/teddiesloco/deepsea-agent-memory/blob/main/docs/security.md)
