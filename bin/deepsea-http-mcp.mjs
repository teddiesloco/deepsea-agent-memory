#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// HTTP-backed DeepSea Memory v2 MCP stdio bridge (0-dep, loopback-only, zero token leak).
// Reuses MCP_TOOLS & handleMcpMessage from ../src/mcp_server.js and forwards tool calls
// to a live `deepsea serve` HTTP instance (default: DEFAULT_BRIDGE_URL in src/legacy_compat.js; override with DEEPSEA_URL).
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { handleMcpMessage, resolveBridgeBaseUrl } from '../src/mcp_server.js';
import { createHttpEngineAdapter } from '../src/http_bridge.js';

function resolveToken() {
  const tokenFile = (process.env.DEEPSEA_TOKEN_FILE || '').trim();
  if (tokenFile) return readFileSync(tokenFile, 'utf8').trim();
  return (process.env.DEEPSEA_TOKEN || process.env.DEEPSEA_API_KEY || '').trim();
}

const BASE_URL = resolveBridgeBaseUrl();
const DEFAULT_SCOPE = (process.env.DEEPSEA_SCOPE_ID || '').trim();
const TIMEOUT_MS = Math.min(120_000, Math.max(2_000, Number(process.env.DEEPSEA_HTTP_TIMEOUT_MS) || 30_000));

const httpEngineAdapter = createHttpEngineAdapter({ baseUrl: BASE_URL, getToken: resolveToken, defaultScope: DEFAULT_SCOPE, timeoutMs: TIMEOUT_MS });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      return;
    }
    try {
      const res = await handleMcpMessage(httpEngineAdapter, msg, { principalId: 'http-token', deviceLocal: false });
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    } catch {
      const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? (msg.id ?? null) : null;
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } })}\n`);
    }
  }).catch(() => undefined);
});
rl.on('close', () => { chain.then(() => process.exit(0), () => process.exit(0)); });
