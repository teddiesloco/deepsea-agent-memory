# Contributing to DeepSea Memory

Thank you for your interest in DeepSea Memory! Bug reports, fixes, tests, documentation and focused feature
proposals are all welcome. By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Report a bug** or **request a feature** using the [issue templates](https://github.com/teddiesloco/deepsea-agent-memory/issues/new/choose).
- **Report a security problem privately** — see [SECURITY.md](SECURITY.md). Never open a public issue for a vulnerability.
- **Send a pull request.** For anything larger than a small fix, please open an issue first so we can agree on the approach.

## Development setup

Requirements: **Node.js >= 22.13** and git. There is nothing to install: the project has **zero npm dependencies**.

```bash
git clone https://github.com/teddiesloco/deepsea-agent-memory.git
cd deepsea-agent-memory
npm test          # runs the whole suite with the built-in node:test runner
npm start         # starts the HTTP API (see README for the required environment variables)
```

Useful entry points:

| Path | What it holds |
| --- | --- |
| `src/engine.js` | The engine: SQLite, encryption, scopes, ingestion and recall |
| `src/features/` | Feature modules mixed into the engine (recall, graph, consolidation, reflection, vault, ...) |
| `src/ports/` | Small algorithms ported from other open-source projects (see `THIRD_PARTY_NOTICES.md`) |
| `src/mcp_server.js`, `src/http_server.js`, `src/sdk.js` | MCP server, HTTP API, JavaScript SDK |
| `bin/` | The `deepsea` CLI and the HTTP-to-MCP bridge |
| `web/inspector/` | The Inspector / Studio UI (plain HTML, CSS and ESM, no build step) |
| `test/` | Tests (`node:test`); run one file with `node --test test/recall.test.js` |

## Ground rules

1. **Zero runtime dependencies.** Use only the Node.js standard library (`node:*`). A test enforces this.
2. **English only** for code, comments, error messages, CLI help, logs and UI text. Non-English text is allowed only
   as test fixtures or data that exercise multilingual recall (for example Vietnamese diacritic handling).
3. **Security first.** Never log secrets or memory content; keep ACL checks before every read and write; keep the
   purity gate in front of every write path; do not weaken scope isolation, encryption or SSRF protections.
4. **Test your change.** Add tests that would catch a real regression. Tests must be deterministic, isolated and
   must not depend on the network or on files outside this repository.
5. **Keep it small.** Prefer a focused diff over a sweeping refactor, and match the existing style
   (see `.editorconfig`: UTF-8, LF, two-space indentation).
6. **No private data.** Do not commit secrets, real personal data, customer names or internal hostnames, including in
   fixtures.

## Pull request process

1. Fork the repository and create a topic branch from `main`.
2. Make your change and add or update tests.
3. Run `npm test` and make sure it passes on Node.js 22 and 24 (CI runs both).
4. Update `CHANGELOG.md` under an `Unreleased` heading for user-visible changes.
5. Open a pull request using the template and describe what changed and why.

Commit messages should be short and imperative ("Fix cursor expiry check"). Link issues with `Fixes #123`.

## Porting code from other projects

If you port an algorithm from another open-source project, it must be under a compatible license (MIT or Apache-2.0).
Start the file with `// Portions derived from third-party code under the <SPDX> licence. Copyright (c) <year> <holder>. See THIRD_PARTY_NOTICES.md.`,
describe the changes in the header comment, add the file (keyed by its path in this repository) to `THIRD_PARTY_NOTICES.md`,
and include the full license text in `LICENSES/`. The hygiene tests check these headers.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
