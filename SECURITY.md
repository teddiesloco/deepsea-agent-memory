# Security Policy

DeepSea Memory stores long-term memory for AI agents, so we treat security reports seriously.

## Supported versions

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | :white_check_mark: |
| < 1.0   | :x:                |

Security fixes are released for the latest `1.0.x` line.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private vulnerability reporting:

1. Go to the repository's **Security** tab.
2. Choose **Report a vulnerability**
   (direct link: <https://github.com/teddiesloco/deepsea-agent-memory/security/advisories/new>).
3. Describe the issue, the affected version or commit, and the steps to reproduce it.

Helpful details: a minimal proof of concept, the impact (for example cross-scope data exposure, authentication
bypass, plaintext leakage, signature forgery), and any suggested fix. Please do not include real secrets or
personal data in a report.

### What to expect

- We aim to acknowledge a report within **7 days** and to give an initial assessment within **14 days**.
- We will keep you informed while we investigate and prepare a fix, and coordinate a disclosure date with you.
- With your consent, we will credit you in the advisory and in `CHANGELOG.md`.

## Scope

In scope: the engine, HTTP API, MCP server, CLI, SDK and the Inspector UI in this repository — in particular
scope isolation and ACL enforcement, encryption at rest, token and signature handling, the purity gate, evidence
handles, and SSRF / injection protections.

Out of scope: vulnerabilities in third-party services you connect (embedding, vision or LLM providers, Qdrant,
PostgreSQL), issues that require an already-compromised host or leaked encryption key, and denial of service from
running the service unprotected on a public network without the documented authentication and rate limits.

## Operating guidance

- Keep `DEEPSEA_ENCRYPTION_KEY` secret and back it up separately from the database file: losing it means losing the data.
- Run the HTTP API behind TLS and use per-principal bearer tokens with the narrowest scopes needed.
- Remote embedding, vision and LLM endpoints are blocked unless you explicitly set the matching `*_ALLOW_REMOTE` option.
