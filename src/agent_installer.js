// Multi-agent 1-command config generator and safe idempotent installer/uninstaller for DeepSea Memory.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, parse as parsePath, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { invalid } from './errors.js';
import { normalizeAgentName } from './legacy_compat.js';

export const SUPPORTED_AGENTS = Object.freeze([
  'claude-code',
  'cursor',
  'codex',
  'antigravity',
  'http-json',
  'mcp-generic',
]);

const MCP_SERVER_KEY = 'deepsea-memory';
const NPX_PACKAGE_SPEC = 'deepsea-memory@latest';
export const LAUNCHERS = Object.freeze(['bin', 'npx']);

/**
 * Default launcher for generated configs: 'npx' when the CLI itself runs through `npx` / `npm exec` (the user has no
 * `deepsea` on PATH), otherwise 'bin'. Detected from npm's exec environment or an npx cache path (`/_npx/`).
 */
export function detectLauncher({ env = process.env, scriptPath = '' } = {}) {
  if (env.npm_command === 'exec') return 'npx';
  if (/[\\/]_npx[\\/]/.test(String(scriptPath))) return 'npx';
  return 'bin';
}
const TOML_BEGIN = '# BEGIN deepsea-memory';
const TOML_END = '# END deepsea-memory';
const HTTP_JSON_MANAGED_KEYS = Object.freeze([
  'provider',
  'url',
  'scope',
  'principal_id',
  'token_env',
  'use_append',
  'allow_abstain',
  'enabled',
]);

const AGENT_SPECS = Object.freeze({
  'claude-code': Object.freeze({ configRelPath: '.mcp.json', format: 'json', mode: 'mcp-json' }),
  cursor: Object.freeze({ configRelPath: '.cursor/mcp.json', format: 'json', mode: 'mcp-json' }),
  codex: Object.freeze({ configRelPath: '.codex/config.toml', format: 'toml', mode: 'mcp-toml' }),
  antigravity: Object.freeze({ configRelPath: '.agents/mcp_config.json', format: 'json', mode: 'mcp-json' }),
  'http-json': Object.freeze({ configRelPath: 'deepsea-memory.config.json', format: 'json', mode: 'http-json' }),
  'mcp-generic': Object.freeze({ configRelPath: 'deepsea-mcp.json', format: 'json', mode: 'mcp-json' }),
});

function checkSafeParam(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid(`${field} must be a non-empty string`, { field });
  }
  if (/[\0\r\n]/.test(value)) {
    throw invalid(`${field} contains forbidden control characters`, { field });
  }
  return value.trim();
}

function stripTrailingSlashes(input) {
  let out = String(input ?? '');
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function checkServerUrl(value) {
  const raw = checkSafeParam(value, 'serverUrl');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid('serverUrl must be a valid HTTP or HTTPS URL', { field: 'serverUrl' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('serverUrl must use http or https protocol', { field: 'serverUrl' });
  }
  return stripTrailingSlashes(raw);
}

function resolveTargetDir(targetDir) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || targetDir.includes('\0')) {
    throw invalid('targetDir must be a non-empty directory path', { field: 'targetDir' });
  }
  const resolved = resolve(targetDir.trim());
  if (resolved === parsePath(resolved).root) {
    throw invalid('targetDir must not be the filesystem root', { field: 'targetDir' });
  }
  return resolved;
}

function resolveSafeTargetFile(resolvedDir, configRelPath) {
  const targetFile = resolve(resolvedDir, configRelPath);
  const rel = relative(resolvedDir, targetFile);
  if (!rel || rel.startsWith('..') || parsePath(rel).root) {
    throw invalid('resolved config path escapes targetDir', { configRelPath });
  }
  return targetFile;
}

function escapeTomlString(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t');
}

// How each client forwards DEEPSEA_ENCRYPTION_KEY from the environment that launches it. The key is never written
// to a config file. Claude Code expands `${VAR}` in `env` values and Cursor expands `${env:VAR}`; Codex forwards
// listed variables through `env_vars`. Other clients have no documented expansion syntax, so the variable is omitted
// and the MCP server inherits it from the parent environment (export it before starting the client).
const KEY_PASSTHROUGH = Object.freeze({
  'claude-code': Object.freeze({ env: '${DEEPSEA_ENCRYPTION_KEY}' }),
  cursor: Object.freeze({ env: '${env:DEEPSEA_ENCRYPTION_KEY}' }),
  codex: Object.freeze({ envVars: ['DEEPSEA_ENCRYPTION_KEY'] }),
});

function buildMcpEntry({ agent, deepseaBin, launcher, dbPath, scopeId, principalId }) {
  const passthrough = KEY_PASSTHROUGH[agent] ?? {};
  const entry = {
    command: launcher === 'npx' ? 'npx' : deepseaBin,
    args: launcher === 'npx'
      ? ['-y', NPX_PACKAGE_SPEC, 'mcp', '--db', dbPath]
      : ['mcp', '--db', dbPath],
    env: {
      DEEPSEA_DB_PATH: dbPath,
      DEEPSEA_SCOPES: scopeId,
      DEEPSEA_PRINCIPAL_ID: principalId,
    },
  };
  if (passthrough.env) entry.env.DEEPSEA_ENCRYPTION_KEY = passthrough.env;
  if (passthrough.envVars) entry.envVars = passthrough.envVars;
  return entry;
}

function buildCodexTomlBlock(entry) {
  const argsList = entry.args.map((a) => `"${escapeTomlString(a)}"`).join(', ');
  const envLines = Object.entries(entry.env).map(
    ([k, v]) => `${k} = "${escapeTomlString(v)}"`,
  );
  return [
    TOML_BEGIN,
    '[mcp_servers.deepsea_memory]',
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${argsList}]`,
    ...(entry.envVars ? [`env_vars = [${entry.envVars.map((v) => `"${escapeTomlString(v)}"`).join(', ')}]`] : []),
    '',
    '[mcp_servers.deepsea_memory.env]',
    ...envLines,
    TOML_END,
  ].join('\n');
}

function buildHttpJsonConfig({ serverUrl, scopeId, principalId }) {
  return {
    provider: MCP_SERVER_KEY,
    url: serverUrl,
    scope: scopeId,
    principal_id: principalId,
    token_env: 'DEEPSEA_BEARER_TOKEN',
    use_append: true,
    allow_abstain: true,
    enabled: true,
  };
}

function buildHookSnippet({ agent, scopeId, serverUrl }) {
  if (agent === 'http-json') {
    return [
      '# Export bearer token in your shell before starting your agent:',
      'export DEEPSEA_BEARER_TOKEN="<your-bearer-token>"',
      `# DeepSea Memory HTTP endpoint: ${serverUrl}/api/deepsea (scope: ${scopeId})`,
    ].join('\n');
  }
  return [
    '# Export a 64-hex AES-256 key before starting your coding agent (never hardcode keys in config files):',
    'export DEEPSEA_ENCRYPTION_KEY="$(openssl rand -hex 32)"',
    `# Optional session capture hook endpoint: POST ${serverUrl}/api/deepsea/capture/hook (scope: ${scopeId})`,
  ].join('\n');
}

function parseExistingJsonObject(raw, targetFile) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid('existing config file contains malformed JSON', { targetFile });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalid('existing config file must contain a JSON object', { targetFile });
  }
  return parsed;
}

function findTomlBlockBounds(lines, targetFile) {
  const beginIdx = lines.findIndex((line) => line.trim() === TOML_BEGIN);
  const endIdx = lines.findIndex((line, idx) => idx > beginIdx && line.trim() === TOML_END);
  if (beginIdx === -1) {
    const strayEnd = lines.findIndex((line) => line.trim() === TOML_END);
    if (strayEnd !== -1) {
      throw invalid('found closing deepsea-memory marker without opening marker in TOML config', { targetFile });
    }
    return { found: false, beginIdx: -1, endIdx: -1 };
  }
  if (endIdx === -1) {
    throw invalid('unclosed deepsea-memory marker block in TOML config', { targetFile });
  }
  return { found: true, beginIdx, endIdx };
}

function mergeTomlBlock(existingText, blockText, targetFile) {
  const normalized = existingText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const { found, beginIdx, endIdx } = findTomlBlockBounds(lines, targetFile);
  const blockLines = blockText.split('\n');

  if (found) {
    const nextLines = [...lines.slice(0, beginIdx), ...blockLines, ...lines.slice(endIdx + 1)];
    const out = nextLines.join('\n').replace(/\n*$/, '\n');
    return out;
  }

  const trimmed = normalized.replace(/\n+$/, '');
  if (!trimmed) return `${blockText}\n`;
  return `${trimmed}\n\n${blockText}\n`;
}

function removeTomlBlock(existingText, targetFile) {
  const normalized = existingText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const { found, beginIdx, endIdx } = findTomlBlockBounds(lines, targetFile);
  if (!found) return { removed: false, content: existingText };

  const before = lines.slice(0, beginIdx);
  const after = lines.slice(endIdx + 1);
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  while (after.length && after[0].trim() === '') after.shift();
  while (after.length && after[after.length - 1].trim() === '') after.pop();

  let combined;
  if (before.length && after.length) combined = `${before.join('\n')}\n\n${after.join('\n')}\n`;
  else if (before.length) combined = `${before.join('\n')}\n`;
  else if (after.length) combined = `${after.join('\n')}\n`;
  else combined = '';

  return { removed: true, content: combined };
}

function atomicWriteFile(targetFile, content) {
  const dir = dirname(targetFile);
  mkdirSync(dir, { recursive: true });
  const tmpFile = join(dir, `.${basename(targetFile)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpFile, content, 'utf8');
    renameSync(tmpFile, targetFile);
  } catch (err) {
    if (existsSync(tmpFile)) {
      try {
        unlinkSync(tmpFile);
      } catch (cleanupErr) {
        err.cleanupError = cleanupErr;
      }
    }
    throw err;
  }
}

/**
 * Generate a safe, secret-free DeepSea Memory configuration for one of the 6 supported coding agents.
 */

const HOOK_SCRIPT_GUARDRAIL = `#!/usr/bin/env node
// Opt-in UserPromptSubmit secret-output guardrail (zero dependencies, exits 0 cleanly).
import { readFileSync } from 'node:fs';

const KEYWORDS = [
  /\\.env(?:\\b|$)/i,
  /(?:^|[^A-Za-z0-9])credentials?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])secrets?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])api[\\s_-]*keys?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])access[\\s_-]*keys?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])tokens?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])bearer(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])jwts?(?:$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])private[\\s_-]*keys?(?:$|[^A-Za-z0-9])/i,
];

let raw = '';
try { raw = readFileSync(0, 'utf8').trim(); } catch {}
if (raw) {
  try {
    const payload = JSON.parse(raw);
    const prompt = String(payload?.prompt || payload?.user_prompt || '');
    if (KEYWORDS.some((re) => re.test(prompt))) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: 'Security guardrail: do not print raw credentials, tokens, API keys, JWTs, or private keys. Use [REDACTED:<category>] markers or environment variable names.',
        },
      }));
    }
  } catch {}
}
`;

function buildSessionHandoffHookScript({ serverUrl, scopeId }) {
  const safeUrlLiteral = JSON.stringify(stripTrailingSlashes(serverUrl));
  const safeScopeLiteral = JSON.stringify(scopeId);
  return `#!/usr/bin/env node
// Opt-in session-end continuation handoff hook (zero dependencies, fails open).
import { readFileSync } from 'node:fs';

const SERVER_URL = ${safeUrlLiteral};
const DEFAULT_SCOPE = ${safeScopeLiteral};
const token = (process.env.DEEPSEA_BEARER_TOKEN || '').trim();

let raw = '';
try { raw = readFileSync(0, 'utf8').trim(); } catch {}
if (token && raw) {
  try {
    const payload = JSON.parse(raw);
    const summary = typeof payload?.summary === 'string' ? payload.summary.trim() : '';
    const taskId = typeof payload?.taskId === 'string' && payload.taskId.trim() ? payload.taskId.trim() : 'session-latest';
    if (summary) {
      await fetch(\`\${SERVER_URL}/api/deepsea/handoff/save\`, {
        method: 'POST',
        headers: {
          authorization: \`Bearer \${token}\`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scopeId: payload.scopeId || DEFAULT_SCOPE,
          taskId,
          summary,
          completed: Array.isArray(payload.completed) ? payload.completed.slice(0, 50) : [],
          nextSteps: Array.isArray(payload.nextSteps) ? payload.nextSteps.slice(0, 50) : [],
        }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined);
    }
  } catch {}
}
`;
}

/** Generate opt-in multi-runtime hook scripts (never touches frozen SUPPORTED_AGENTS). */
export function generateHookKit({
  agent: requestedAgent = 'claude-code',
  scopeId = 'default',
  serverUrl = 'http://127.0.0.1:8788',
} = {}) {
  const agent = normalizeAgentName(requestedAgent);
  if (typeof agent !== 'string' || !SUPPORTED_AGENTS.includes(agent)) {
    throw invalid(`unsupported agent '${String(agent)}'; expected one of: ${SUPPORTED_AGENTS.join(', ')}`, {
      field: 'agent',
      supported: SUPPORTED_AGENTS,
    });
  }
  const safeScope = checkSafeParam(scopeId, 'scopeId');
  const safeUrl = checkServerUrl(serverUrl);
  const files = Object.freeze([
    {
      relPath: '.deepsea/hooks/secret-output-guardrail.mjs',
      content: HOOK_SCRIPT_GUARDRAIL,
    },
    {
      relPath: '.deepsea/hooks/session-handoff-hook.mjs',
      content: buildSessionHandoffHookScript({ serverUrl: safeUrl, scopeId: safeScope }),
    },
  ]);
  return {
    agent,
    scopeId: safeScope,
    serverUrl: safeUrl,
    files,
    settingsSnippet: {
      hooks: {
        UserPromptSubmit: [{ command: 'node .deepsea/hooks/secret-output-guardrail.mjs' }],
        SessionEnd: [{ command: 'node .deepsea/hooks/session-handoff-hook.mjs' }],
      },
    },
  };
}

export function generateAgentConfig({
  agent: requestedAgent,
  scopeId = 'default',
  dbPath = './deepsea.sqlite',
  serverUrl = 'http://127.0.0.1:8788',
  deepseaBin = 'deepsea',
  launcher = 'bin',
  principalId = 'owner',
  withHooks = false,
} = {}) {
  const agent = normalizeAgentName(requestedAgent);
  if (!LAUNCHERS.includes(launcher)) {
    throw invalid(`unsupported launcher '${String(launcher)}'; expected one of: ${LAUNCHERS.join(', ')}`, { field: 'launcher' });
  }
  if (typeof agent !== 'string' || !SUPPORTED_AGENTS.includes(agent)) {
    throw invalid(`unsupported agent '${String(agent)}'; expected one of: ${SUPPORTED_AGENTS.join(', ')}`, {
      field: 'agent',
      supported: SUPPORTED_AGENTS,
    });
  }

  const safeScope = checkSafeParam(scopeId, 'scopeId');
  const safeDbPath = checkSafeParam(dbPath, 'dbPath');
  const safeUrl = checkServerUrl(serverUrl);
  const safeBin = checkSafeParam(deepseaBin, 'deepseaBin');
  const safePrincipal = checkSafeParam(principalId, 'principalId');

  const spec = AGENT_SPECS[agent];
  const hookSnippet = buildHookSnippet({ agent, scopeId: safeScope, serverUrl: safeUrl });

  if (spec.mode === 'http-json') {
    const httpJsonObj = buildHttpJsonConfig({
      serverUrl: safeUrl,
      scopeId: safeScope,
      principalId: safePrincipal,
    });
    const hooks = withHooks ? generateHookKit({ agent, scopeId: safeScope, serverUrl: safeUrl }) : undefined;
    return {
      agent,
      configRelPath: spec.configRelPath,
      format: spec.format,
      content: `${JSON.stringify(httpJsonObj, null, 2)}\n`,
      mcpServerEntry: null,
      hookSnippet,
      ...(hooks ? { hooks } : {}),
    };
  }

  const mcpServerEntry = buildMcpEntry({
    agent,
    deepseaBin: safeBin,
    launcher,
    dbPath: safeDbPath,
    scopeId: safeScope,
    principalId: safePrincipal,
  });

  const hooks = withHooks ? generateHookKit({ agent, scopeId: safeScope, serverUrl: safeUrl }) : undefined;
  if (spec.mode === 'mcp-toml') {
    return {
      agent,
      configRelPath: spec.configRelPath,
      format: spec.format,
      content: `${buildCodexTomlBlock(mcpServerEntry)}\n`,
      mcpServerEntry,
      hookSnippet,
      ...(hooks ? { hooks } : {}),
    };
  }

  const doc = {
    mcpServers: {
      [MCP_SERVER_KEY]: mcpServerEntry,
    },
  };
  return {
    agent,
    configRelPath: spec.configRelPath,
    format: spec.format,
    content: `${JSON.stringify(doc, null, 2)}\n`,
    mcpServerEntry,
    hookSnippet,
    ...(hooks ? { hooks } : {}),
  };
}

/**
 * Safely install or merge DeepSea Memory integration into targetDir without clobbering user config.
 */
export function installAgentIntegration({
  agent: requestedAgent,
  targetDir,
  scopeId = 'default',
  dbPath = './deepsea.sqlite',
  serverUrl = 'http://127.0.0.1:8788',
  deepseaBin = 'deepsea',
  launcher = 'bin',
  principalId = 'owner',
  dryRun = false,
  withHooks = false,
} = {}) {
  const agent = normalizeAgentName(requestedAgent);
  const resolvedDir = resolveTargetDir(targetDir);
  const cfg = generateAgentConfig({
    agent,
    scopeId,
    dbPath,
    serverUrl,
    deepseaBin,
    launcher,
    principalId,
    withHooks,
  });
  const targetFile = resolveSafeTargetFile(resolvedDir, cfg.configRelPath);
  const spec = AGENT_SPECS[agent];
  const existed = existsSync(targetFile);
  let finalContent = cfg.content;
  let merged = false;

  if (existed) {
    const existingRaw = readFileSync(targetFile, 'utf8');
    if (cfg.format === 'json') {
      const existingObj = parseExistingJsonObject(existingRaw, targetFile);
      if (spec.mode === 'http-json') {
        const nextObj = { ...existingObj, ...JSON.parse(cfg.content) };
        finalContent = `${JSON.stringify(nextObj, null, 2)}\n`;
      } else {
        if (existingObj.mcpServers !== undefined
          && (typeof existingObj.mcpServers !== 'object' || existingObj.mcpServers === null || Array.isArray(existingObj.mcpServers))) {
          throw invalid('existing mcpServers field must be a JSON object', { targetFile });
        }
        const nextObj = {
          ...existingObj,
          mcpServers: {
            ...(existingObj.mcpServers || {}),
            [MCP_SERVER_KEY]: cfg.mcpServerEntry,
          },
        };
        finalContent = `${JSON.stringify(nextObj, null, 2)}\n`;
      }
      merged = true;
    } else if (cfg.format === 'toml') {
      finalContent = mergeTomlBlock(existingRaw, cfg.content.trimEnd(), targetFile);
      merged = true;
    }
  }

  const hookTargets = cfg.hooks
    ? cfg.hooks.files.map((f) => ({
        targetFile: resolveSafeTargetFile(resolvedDir, f.relPath),
        content: f.content,
      }))
    : [];

  if (dryRun) {
    return {
      action: 'dry_run',
      agent,
      targetFile,
      merged,
      preview: finalContent,
      ...(hookTargets.length ? { hookFiles: hookTargets.map((h) => h.targetFile) } : {}),
    };
  }

  atomicWriteFile(targetFile, finalContent);
  for (const h of hookTargets) atomicWriteFile(h.targetFile, h.content);
  return {
    action: 'installed',
    agent,
    targetFile,
    merged,
    ...(hookTargets.length ? { hookFiles: hookTargets.map((h) => h.targetFile) } : {}),
  };
}

/**
 * Cleanly remove ONLY the DeepSea Memory entry/block while preserving all other user config.
 */
export function uninstallAgentIntegration({ agent: requestedAgent, targetDir } = {}) {
  const agent = normalizeAgentName(requestedAgent);
  const resolvedDir = resolveTargetDir(targetDir);
  if (typeof agent !== 'string' || !SUPPORTED_AGENTS.includes(agent)) {
    throw invalid(`unsupported agent '${String(agent)}'; expected one of: ${SUPPORTED_AGENTS.join(', ')}`, {
      field: 'agent',
      supported: SUPPORTED_AGENTS,
    });
  }
  const spec = AGENT_SPECS[agent];
  const targetFile = resolveSafeTargetFile(resolvedDir, spec.configRelPath);

  if (!existsSync(targetFile)) {
    return {
      action: 'not_found',
      agent,
      targetFile,
      removed: false,
      fileDeleted: false,
    };
  }

  const existingRaw = readFileSync(targetFile, 'utf8');
  if (spec.format === 'json') {
    const existingObj = parseExistingJsonObject(existingRaw, targetFile);
    if (spec.mode === 'http-json') {
      const hadManaged = HTTP_JSON_MANAGED_KEYS.some((k) => Object.prototype.hasOwnProperty.call(existingObj, k));
      if (!hadManaged) {
        return { action: 'not_found', agent, targetFile, removed: false, fileDeleted: false };
      }
      const nextObj = { ...existingObj };
      for (const k of HTTP_JSON_MANAGED_KEYS) delete nextObj[k];
      if (Object.keys(nextObj).length === 0) {
        unlinkSync(targetFile);
        return { action: 'uninstalled', agent, targetFile, removed: true, fileDeleted: true };
      }
      atomicWriteFile(targetFile, `${JSON.stringify(nextObj, null, 2)}\n`);
      return { action: 'uninstalled', agent, targetFile, removed: true, fileDeleted: false };
    }

    if (!existingObj.mcpServers || typeof existingObj.mcpServers !== 'object' || Array.isArray(existingObj.mcpServers)
      || !Object.prototype.hasOwnProperty.call(existingObj.mcpServers, MCP_SERVER_KEY)) {
      return { action: 'not_found', agent, targetFile, removed: false, fileDeleted: false };
    }
    const nextServers = { ...existingObj.mcpServers };
    delete nextServers[MCP_SERVER_KEY];
    const nextObj = { ...existingObj, mcpServers: nextServers };
    atomicWriteFile(targetFile, `${JSON.stringify(nextObj, null, 2)}\n`);
    return { action: 'uninstalled', agent, targetFile, removed: true, fileDeleted: false };
  }

  if (spec.format === 'toml') {
    const res = removeTomlBlock(existingRaw, targetFile);
    if (!res.removed) {
      return { action: 'not_found', agent, targetFile, removed: false, fileDeleted: false };
    }
    atomicWriteFile(targetFile, res.content);
    return { action: 'uninstalled', agent, targetFile, removed: true, fileDeleted: false };
  }

  throw invalid(`unsupported format '${spec.format}'`, { agent });
}
