#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// DeepSea Memory CLI. Exit codes: 0 success · 1 argument error · 2 runtime error · 3 auth error.
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createEngine } from '../src/engine.js';
import { HttpEncoderClient } from '../src/encoder.js';
import { startHttpServer } from '../src/http_server.js';
import { runMcpServerWithWorkers } from '../src/mcp_server.js';
import { buildInstallKit } from '../src/install_kit.js';
import { normalizeCliCommand, rollbackLegacyDatabase } from '../src/legacy_compat.js';
import { deriveKey, generateSigningKeyPair, signClientKey } from '../src/crypto.js';
import { errorBody, MemoryError } from '../src/errors.js';
import { detectLauncher, installAgentIntegration } from '../src/agent_installer.js';
import { runUpgradeBenchmarkSuite, formatBenchmarkMarkdown } from '../src/eval_suite.js';
import { HttpLlmReflector } from '../src/features/reflect.js';
import { HttpMediaClient } from '../src/features/media_client.js';
import { createVectorBackend } from '../src/vector_backends.js';
import { featureConfigFromEnv, gcDoneTtlDaysFromEnv, maintenanceIntervalFromEnv, startMaintenance } from '../src/maintenance.js';
import { migrateSqliteToPostgres } from '../src/storage/migrate_postgres.js';
import {
  EmbeddingRouter,
  GeminiEmbeddingProvider,
  OpenAICompatibleProvider,
  PROVIDER_PRESETS,
  VoyageEmbeddingProvider,
} from '../src/embedding_router.js';

const USAGE = `deepsea <command> [options]
  serve          --port --db --tokens <JSON file>     Run the HTTP API
  mcp            --db                                 MCP bridge over stdio
  ingest-file    --scope --file [--kind] [--source]   Ingest a file as a source
  search-read    --scope --query [--limit]            Recall and print results
  ask            --scope --question [--budget]        Single-turn question answering
  read-group     --scope --group                      Read a group digest
  trace          --scope --source                     Trace source → revision → chunk
  import-bundle  --file                               Import a batch from a JSON file
  export-kit     --out                                Export a runnable install bundle (.zip)
  issue-batch    --count --scope [--mode]             Issue a batch of access tokens
  issue-client-key --client --scope [--days]        Issue a signed Ed25519 client access key
  bench          [--queries] [--concurrency] [--chunks] Measure recall p50/p95
  init           <agent> [--dir] [--scope] [--db] [--url] [--launcher npx|bin] [--with-hooks] [--dry-run] Install agent configuration
                 (agent: claude-code, cursor, codex, antigravity, http-json, mcp-generic; --agent <name> also works)
  eval           [--full] [--format json|md]          Run the multi-axis v2 evaluation suite
  reflect        --scope --query [--save]             Synthesize knowledge & mental models
  migrate        --to postgres --from <db> [--pg-url] [--batch-size] [--dry-run] [--verify-only]
                                                      Zero-plaintext SQLite -> PostgreSQL migration
  maintenance    gc|graph-prune [--db] [--dry-run|--apply] [--scope] [--ttl-days] [--batch-size] [--max-batches] [--pause-ms] [--records-per-batch] [--reset-cursor] [--budget]
                                                      Bounded queue GC and resumable graph edge pruning`;

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a.startsWith('--')) {
      if (command === 'init' && flags.agent === undefined) { flags.agent = a; continue; }
      if (command === 'maintenance' && flags.action === undefined) { flags.action = a; continue; }
      throw new UsageError(`unexpected argument: ${a}`);
    }
    const eq = a.indexOf('=');
    const boolFlags = new Set(['--dry-run', '--apply', '--reset-cursor', '--verify-only', '--full', '--quiet', '--with-hooks', '--help']);
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (!boolFlags.has(a) && i + 1 < rest.length && !rest[i + 1].startsWith('--')) flags[a.slice(2)] = rest[++i];
    else flags[a.slice(2)] = true;
  }
  return { command, flags };
}

function need(flags, name) {
  const v = flags[name];
  if (v === undefined || v === true || v === '') throw new UsageError(`--${name} is required`);
  return String(v);
}

function engineFromEnv(flags, extra = {}) {
  const env = process.env;
  const dbPath = String(flags.db || env.DEEPSEA_DB_PATH || ':memory:');
  let encryptionKey = env.DEEPSEA_ENCRYPTION_KEY;
  if (!encryptionKey) {
    if (dbPath !== ':memory:') throw new UsageError('DEEPSEA_ENCRYPTION_KEY is required for a file database');
    encryptionKey = randomBytes(32).toString('hex');
  } else {
    try {
      deriveKey(encryptionKey);
    } catch (err) {
      throw new UsageError(`invalid DEEPSEA_ENCRYPTION_KEY: ${err.message}`);
    }
  }
  const principalId = env.DEEPSEA_PRINCIPAL_ID || 'owner';
  const owners = (env.DEEPSEA_OWNERS || principalId).split(',').map((s) => s.trim()).filter(Boolean);
  let encoder;
  const embedProviderKey = (env.DEEPSEA_EMBED_PROVIDER || '').trim().toLowerCase();
  if (embedProviderKey && embedProviderKey !== 'local-hash') {
    const preset = PROVIDER_PRESETS[embedProviderKey];
    if (!preset) throw new UsageError(`unknown DEEPSEA_EMBED_PROVIDER: ${embedProviderKey}`);
    const endpoint = env.DEEPSEA_EMBED_URL || env.DEEPSEA_ENCODER_URL || 'http://127.0.0.1:8091';
    const allowRemote = env.DEEPSEA_EMBED_ALLOW_REMOTE === '1' || env.DEEPSEA_EMBED_ALLOW_REMOTE === 'true';
    const apiKey = env.DEEPSEA_EMBED_API_KEY || '';
    const model = env.DEEPSEA_ENCODER_MODEL || preset.model;
    const timeoutMs = Number(env.DEEPSEA_ENCODER_TIMEOUT_MS) || 8000;
    let provider;
    if (preset.protocol === 'gemini') {
      provider = new GeminiEmbeddingProvider({ endpoint, apiKey, model, dim: preset.dim, timeoutMs, pricePerMillionTokensUsd: preset.pricePerMillionTokensUsd, allowRemote });
    } else if (preset.protocol === 'voyage') {
      provider = new VoyageEmbeddingProvider({ endpoint, apiKey, model, dim: preset.dim, timeoutMs, pricePerMillionTokensUsd: preset.pricePerMillionTokensUsd, allowRemote });
    } else {
      provider = new OpenAICompatibleProvider({
        name: embedProviderKey,
        endpoint,
        apiKey,
        model,
        dim: preset.dim,
        timeoutMs,
        pricePerMillionTokensUsd: preset.pricePerMillionTokensUsd,
        queryPrefix: preset.queryPrefix,
        passagePrefix: preset.passagePrefix,
        allowRemote,
      });
    }
    const maxBudgetUsd = env.DEEPSEA_EMBED_MAX_BUDGET_USD ? Number(env.DEEPSEA_EMBED_MAX_BUDGET_USD) : null;
    encoder = new EmbeddingRouter({ providers: [provider], encryptionKey, maxBudgetUsd });
  } else if (env.DEEPSEA_ENCODER_URL) {
    encoder = new HttpEncoderClient({ endpoint: env.DEEPSEA_ENCODER_URL, expectedModel: env.DEEPSEA_ENCODER_MODEL || undefined, timeoutMs: Number(env.DEEPSEA_ENCODER_TIMEOUT_MS) || 3000 });
  }
  const annRaw = Number(env.DEEPSEA_ANN_THRESHOLD);
  const annThreshold = Number.isInteger(annRaw) && annRaw >= 1 ? annRaw : undefined;
  let reflector;
  if (env.DEEPSEA_REFLECT_URL) {
    reflector = new HttpLlmReflector({
      endpoint: env.DEEPSEA_REFLECT_URL,
      model: env.DEEPSEA_REFLECT_MODEL || undefined,
      reasoningEffort: env.DEEPSEA_REFLECT_REASONING_EFFORT || '',
      timeoutMs: Number(env.DEEPSEA_REFLECT_TIMEOUT_MS) || undefined,
      apiKey: env.DEEPSEA_REFLECT_API_KEY || '',
      allowRemote: env.DEEPSEA_REFLECT_ALLOW_REMOTE === '1' || env.DEEPSEA_REFLECT_ALLOW_REMOTE === 'true',
    });
  }
  const personCardRaw = Number(env.DEEPSEA_PERSON_CARD_CHARS);
  const personCardChars = Number.isInteger(personCardRaw) && personCardRaw >= 100 && personCardRaw <= 4000 ? personCardRaw : undefined;
  // Image/video memory: the vision/transcription client is only built when both an endpoint and a vision model are set (optional block, off by default).
  const mediaOptions = {};
  if (env.DEEPSEA_MEDIA_URL && env.DEEPSEA_VISION_MODEL) {
    try {
      mediaOptions.mediaClient = new HttpMediaClient({
        endpoint: env.DEEPSEA_MEDIA_URL,
        apiKey: env.DEEPSEA_MEDIA_API_KEY || '',
        visionModel: env.DEEPSEA_VISION_MODEL,
        transcribeModel: env.DEEPSEA_TRANSCRIBE_MODEL || '',
        reasoningEffort: env.DEEPSEA_VISION_REASONING_EFFORT || env.DEEPSEA_MEDIA_REASONING_EFFORT || '',
        timeoutMs: Number(env.DEEPSEA_MEDIA_TIMEOUT_MS) || undefined,
        allowRemote: env.DEEPSEA_MEDIA_ALLOW_REMOTE === '1' || env.DEEPSEA_MEDIA_ALLOW_REMOTE === 'true',
      });
    } catch (err) {
      throw new UsageError(err.message);
    }
  }
  for (const [name, key] of [['DEEPSEA_MEDIA_MAX_BYTES', 'mediaMaxBytes'], ['DEEPSEA_MEDIA_MAX_SECONDS', 'mediaMaxSeconds'], ['DEEPSEA_MEDIA_MAX_FRAMES', 'mediaMaxFrames']]) {
    const n = Number(env[name]);
    if (Number.isInteger(n) && n >= 1) mediaOptions[key] = n;
  }
  if (env.DEEPSEA_FFMPEG_BIN) mediaOptions.ffmpegBin = env.DEEPSEA_FFMPEG_BIN;
  if (env.DEEPSEA_FFPROBE_BIN) mediaOptions.ffprobeBin = env.DEEPSEA_FFPROBE_BIN;
  // Install-level default; the owner can override per scope via /settings/scope. Unset = on once a media client exists, keep original bytes = off.
  if (env.DEEPSEA_MEDIA_ENABLED === '1' || env.DEEPSEA_MEDIA_ENABLED === '0') mediaOptions.mediaEnabled = env.DEEPSEA_MEDIA_ENABLED === '1';
  if (env.DEEPSEA_MEDIA_STORE_RAW === '1' || env.DEEPSEA_MEDIA_STORE_RAW === '0') mediaOptions.mediaStoreRaw = env.DEEPSEA_MEDIA_STORE_RAW === '1';
  const maxPendingRaw = Number(env.DEEPSEA_MAX_PENDING_JOBS);
  const maxPendingJobs = Number.isInteger(maxPendingRaw) && maxPendingRaw >= 1000 && maxPendingRaw <= 500_000 ? maxPendingRaw : undefined;
  let featureConfig;
  try {
    featureConfig = featureConfigFromEnv(env);
  } catch (err) {
    throw new UsageError(err.message);
  }
  const storageMode = (flags.storage && flags.storage !== true ? String(flags.storage) : (env.DEEPSEA_STORAGE || '')).trim().toLowerCase();
  const pgUrl = (flags['pg-url'] && flags['pg-url'] !== true ? String(flags['pg-url']) : (env.DEEPSEA_PG_URL || '')).trim();
  const engine = createEngine({
    dbPath,
    ...(storageMode ? { storage: storageMode } : {}),
    ...(pgUrl ? { pgUrl } : {}),
    encryptionKey,
    scopeKey: env.DEEPSEA_SCOPE_KEY || undefined,
    owners,
    encoder,
    autoDistill: env.DEEPSEA_AUTO_DISTILL === '1',
    ...(maxPendingJobs ? { maxPendingJobs } : {}),
    ...(annThreshold ? { annThreshold } : {}),
    ...(Number(env.DEEPSEA_VECTOR_CACHE_MAX_MB) > 0 ? { vectorCacheMaxMB: Number(env.DEEPSEA_VECTOR_CACHE_MAX_MB) } : {}),
    ...(Number(env.DEEPSEA_VECTOR_CACHE_MAX_ENTRIES) >= 1 ? { vectorCacheMaxEntries: Number(env.DEEPSEA_VECTOR_CACHE_MAX_ENTRIES) } : {}),
    ...(personCardChars ? { personCardChars } : {}),
    ...(reflector ? { reflector } : {}),
    ...mediaOptions,
    ...featureConfig,
    ...extra,
  });
  if (env.DEEPSEA_VECTOR_BACKEND && String(env.DEEPSEA_VECTOR_BACKEND).trim()) {
    if (String(env.DEEPSEA_VECTOR_BACKEND).trim().toLowerCase() === 'pgvector') {
      throw new UsageError('pgvector backend requires library usage with a queryFn; see docs/configuration.md');
    }
    engine.vectorBackend = createVectorBackend({
      type: env.DEEPSEA_VECTOR_BACKEND,
      endpoint: env.DEEPSEA_QDRANT_URL || undefined,
      db: engine.db,
      env,
      now: () => engine.now(),
    });
  }
  for (const scopeId of (env.DEEPSEA_SCOPES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    engine.grantScope({ scopeId, target: principalId, mode: owners.includes(principalId) ? 'admin' : 'rw', system: true });
  }
  return { engine, principalId };
}

const print = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);

function loadTokens(flags) {
  const env = process.env;
  const tokens = {};
  const file = flags.tokens || env.DEEPSEA_TOKEN_FILE;
  if (file && file !== true) {
    const raw = readFileSync(String(file), 'utf8').trim();
    if (raw.startsWith('{')) Object.assign(tokens, JSON.parse(raw));
    else tokens[raw] = env.DEEPSEA_PRINCIPAL_ID || 'owner';
  }
  if (env.DEEPSEA_BEARER_TOKEN) tokens[env.DEEPSEA_BEARER_TOKEN] = { principalId: env.DEEPSEA_PRINCIPAL_ID || 'owner', kind: 'internal' };
  return tokens;
}

function readKeyMaterial(v) {
  if (!v) return null;
  return v.includes('-----BEGIN') ? v : readFileSync(v, 'utf8');
}

const COMMANDS = {
  async serve(flags) {
    let maintenanceIntervalMs;
    let gcDoneTtlDays;
    try {
      maintenanceIntervalMs = maintenanceIntervalFromEnv(process.env);
      gcDoneTtlDays = gcDoneTtlDaysFromEnv(process.env);
    } catch (err) {
      throw new UsageError(err.message);
    }
    const maintenanceScopes = (process.env.DEEPSEA_SCOPES || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (maintenanceIntervalMs > 0 && !maintenanceScopes.length) {
      throw new UsageError('DEEPSEA_MAINTENANCE_INTERVAL_MS requires DEEPSEA_SCOPES to list the scopes to maintain');
    }
    const { engine, principalId } = engineFromEnv(flags);
    const tokens = loadTokens(flags);
    if (!Object.keys(tokens).length) process.stderr.write('warning: no static bearer tokens configured; only issued access tokens will authenticate\n');
    const host = String(flags.host || process.env.DEEPSEA_HOST || '127.0.0.1');
    const port = Number(flags.port ?? process.env.DEEPSEA_PORT ?? 8788);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0..65535');
    const log = flags.quiet ? undefined : (e) => process.stderr.write(`${JSON.stringify(e)}\n`);
    const server = await startHttpServer(engine, { host, port, tokens, publicKey: readKeyMaterial(process.env.DEEPSEA_PUBLIC_KEY), log });
    engine.startWorker({ intervalMs: 1000 });
    const mediaWorker = engine.mediaClient ? engine.startMediaWorker({ intervalMs: 5000, log }) : null;
    const prewarmScopes = (process.env.DEEPSEA_PREWARM_SCOPES || '').split(',').map((s) => s.trim()).filter(Boolean);
    const maintenance = maintenanceIntervalMs > 0
      ? startMaintenance(engine, {
        scopes: maintenanceScopes,
        principalId,
        intervalMs: maintenanceIntervalMs,
        log,
        prewarmScopes,
        gcDoneTtlDays,
      })
      : null;
    engine.purgeExpired();
    const purge = setInterval(() => engine.purgeExpired(), 3_600_000);
    purge.unref();
    const onUnhandledRejection = (reason) => {
      const msg = reason instanceof Error ? reason.message : String(reason);
      process.stderr.write(`${JSON.stringify({ event: 'unhandledRejection', message: msg.slice(0, 200) })}\n`);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    const addr = server.address();
    print(`DeepSea Memory listening on http://${addr.address}:${addr.port}/api/deepsea`);
    if (prewarmScopes.length && typeof engine.prewarmVectorIndexes === 'function') {
      // Defer background prewarm to next tick AFTER HTTP bind + listening announcement so /health is ready immediately on restart;
      // vectorIndexAsync single-flight deduplicates any early recall arriving mid-prewarm.
      setImmediate(() => {
        void engine.prewarmVectorIndexes({ scopes: prewarmScopes, log }).catch((err) => {
          if (log) log({ event: 'prewarm_fatal', error: String(err?.message || err) });
        });
      });
    }
    await new Promise((done) => {
      const stop = () => {
        process.off('unhandledRejection', onUnhandledRejection);
        const drained = Promise.all([maintenance ? maintenance.stop() : null, mediaWorker ? mediaWorker.stop() : null]);
        server.close(() => { drained.then(() => { engine.close(); done(); }); });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  },

  async mcp(flags) {
    const { engine, principalId } = engineFromEnv(flags);
    await runMcpServerWithWorkers(engine, { principalId });
    engine.close();
  },

  async 'ingest-file'(flags) {
    const scopeId = need(flags, 'scope');
    const file = need(flags, 'file');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    const content = readFileSync(file, 'utf8');
    const out = engine.ingestSource({ scopeId, principalId, sourceId: String(flags.source || basename(file)), kind: String(flags.kind || 'file'), content });
    await engine.drainQueue({ scopeId });
    print(out);
    engine.close();
  },

  async 'search-read'(flags) {
    const scopeId = need(flags, 'scope');
    const query = need(flags, 'query');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    const out = await engine.recall({ scopeId, principalId, query, limit: flags.limit ? Number(flags.limit) : undefined, deviceLocal: true });
    print({ items: out.items, usage: out.usage, truncated: out.truncated, degraded: out.degraded });
    engine.close();
  },

  async ask(flags) {
    const scopeId = need(flags, 'scope');
    const question = need(flags, 'question');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    print(await engine.ask({ scopeId, principalId, question, budget: flags.budget || 'mid', deviceLocal: true }));
    engine.close();
  },

  async 'read-group'(flags) {
    const scopeId = need(flags, 'scope');
    const groupId = need(flags, 'group');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    print(engine.readGroupDigest({ scopeId, groupId, principalId, deviceLocal: true }));
    engine.close();
  },

  async trace(flags) {
    const scopeId = need(flags, 'scope');
    const sourceId = need(flags, 'source');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    print(engine.traceProvenance({ scopeId, sourceId, principalId }));
    engine.close();
  },

  async 'import-bundle'(flags) {
    const file = need(flags, 'file');
    let bundle;
    try { bundle = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new UsageError('bundle must be a JSON file'); }
    if (!bundle || typeof bundle.scopeId !== 'string' || !Array.isArray(bundle.sources)) throw new UsageError('bundle needs {scopeId, sources[]}');
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, bundle.scopeId, principalId);
    const report = { scopeId: bundle.scopeId, ingested: 0, duplicate: 0, rejected: [] };
    for (const s of bundle.sources) {
      try {
        const r = engine.ingestSource({ ...s, scopeId: bundle.scopeId, principalId });
        if (r.status === 'duplicate') report.duplicate += 1;
        else report.ingested += 1;
      } catch (err) {
        report.rejected.push({ sourceId: s?.sourceId ?? null, code: err.code || 'INTERNAL' });
      }
    }
    await engine.drainQueue({ scopeId: bundle.scopeId, batch: 200 });
    print(report);
    engine.close();
  },

  async 'export-kit'(flags) {
    const out = resolve(need(flags, 'out'));
    const zip = buildInstallKit();
    writeFileSync(out, zip);
    print({ out, bytes: zip.length });
  },

  async 'issue-batch'(flags) {
    const scopeId = need(flags, 'scope');
    const count = Number(need(flags, 'count'));
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw new UsageError('--count must be 1..1000');
    const { engine, principalId } = engineFromEnv(flags);
    const items = [];
    for (let i = 0; i < count; i += 1) {
      items.push(engine.issueAccessToken({ scopeId, target: `member-${randomBytes(4).toString('hex')}`, mode: String(flags.mode || 'rw'),
        kind: 'client', principalId }));
    }
    print({ scopeId, items });
    engine.close();
  },

  async 'issue-client-key'(flags) {
    const client = need(flags, 'client');
    const scopeId = need(flags, 'scope');
    const days = Number(flags.days || 30);
    if (!Number.isFinite(days) || days <= 0 || days > 366) throw new UsageError('--days must be 1..366');
    let privateKey = readKeyMaterial(flags['key-file'] && flags['key-file'] !== true ? String(flags['key-file']) : process.env.DEEPSEA_SIGNING_KEY);
    let publicKey = null;
    if (!privateKey) {
      if (!flags['generate-key']) throw new UsageError('set DEEPSEA_SIGNING_KEY (PEM or path), pass --key-file, or --generate-key');
      const pair = generateSigningKeyPair();
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
      const base = String(flags['generate-key'] === true ? 'deepsea-signing' : flags['generate-key']);
      if (existsSync(`${base}.key`)) throw new UsageError(`${base}.key already exists`);
      writeFileSync(`${base}.key`, privateKey, { mode: 0o600 });
      writeFileSync(`${base}.pub`, publicKey);
    }
    const now = Date.now();
    const key = signClientKey(privateKey, { client, scopeId, mode: 'rw', iat: now, exp: now + days * 86_400_000 });
    print({ client, scopeId, key, expiresAt: new Date(now + days * 86_400_000).toISOString(), ...(publicKey ? { publicKey } : {}) });
  },

  async bench(flags) {
    const queries = Number(flags.queries || 200);
    const concurrency = Number(flags.concurrency || 8);
    const chunks = Number(flags.chunks || 2000);
    for (const [n, v] of [['queries', queries], ['concurrency', concurrency], ['chunks', chunks]]) {
      if (!Number.isInteger(v) || v < 1) throw new UsageError(`--${n} must be a positive integer`);
    }
    const { runRecallBench } = await import('../src/bench.js');
    print(await runRecallBench({ queries, concurrency, chunks }));
  },

  async init(flags) {
    const agent = need(flags, 'agent');
    const targetDir = flags.dir && flags.dir !== true ? String(flags.dir) : process.cwd();
    // Under `npx deepsea-memory ...` there is no `deepsea` on PATH, so the generated config must launch through npx too.
    const launcher = flags.launcher && flags.launcher !== true
      ? String(flags.launcher)
      : detectLauncher({ scriptPath: realpathSync(fileURLToPath(import.meta.url)) });
    const opts = {
      agent,
      targetDir,
      launcher,
      dryRun: Boolean(flags['dry-run']),
      withHooks: Boolean(flags['with-hooks']),
    };
    if (flags.scope && flags.scope !== true) opts.scopeId = String(flags.scope);
    if (flags.db && flags.db !== true) opts.dbPath = String(flags.db);
    if (flags.url && flags.url !== true) opts.serverUrl = String(flags.url);
    print(installAgentIntegration(opts));
  },

  async eval(flags) {
    const format = String(flags.format && flags.format !== true ? flags.format : 'json').toLowerCase();
    if (format !== 'json' && format !== 'md') throw new UsageError("--format must be 'json' or 'md'");
    const quick = !flags.full;
    const report = await runUpgradeBenchmarkSuite({ quick });
    print(format === 'md' ? formatBenchmarkMarkdown(report) : report);
  },

  async reflect(flags) {
    const scopeId = need(flags, 'scope');
    const query = need(flags, 'query');
    const saveAsModelKey = flags.save && flags.save !== true ? String(flags.save) : null;
    const { engine, principalId } = engineFromEnv(flags);
    ensureLocalScope(engine, scopeId, principalId);
    const out = await engine.reflect({
      scopeId,
      principalId,
      query,
      saveAsModelKey,
      mode: flags.mode && flags.mode !== true ? String(flags.mode) : 'auto',
      budget: flags.budget && flags.budget !== true ? String(flags.budget) : 'mid',
      deviceLocal: true,
    });
    print(out);
    engine.close();
  },

  async migrate(flags) {
    const target = String(flags.to || '').trim().toLowerCase();
    if (target !== 'postgres' && target !== 'postgresql') {
      throw new UsageError('migrate currently supports only --to postgres');
    }
    const sqlitePath = String(flags.from || flags.db || process.env.DEEPSEA_DB_PATH || '').trim();
    if (!sqlitePath) throw new UsageError('missing required flag --from <sqlite-db-path> (or --db / DEEPSEA_DB_PATH)');
    const pgUrl = String(flags['pg-url'] || flags.url || process.env.DEEPSEA_PG_URL || '').trim();
    const dryRun = Boolean(flags['dry-run']);
    const verifyOnly = Boolean(flags['verify-only']);
    if (!dryRun && !pgUrl) throw new UsageError('missing required flag --pg-url <postgres-url> (or DEEPSEA_PG_URL)');
    const batchSize = flags['batch-size'] ? Number(flags['batch-size']) : 500;
    const report = await migrateSqliteToPostgres({
      sqlitePath,
      pgUrl,
      batchSize,
      dryRun,
      verifyOnly,
      log: (m) => process.stderr.write(`${m}\n`),
    });
    print(report);
    if (!report.ok) throw new Error(`migration verification found ${report.mismatches.length} mismatched table(s)`);
  },

  async maintenance(flags) {
    const action = String(flags.action || '').trim().toLowerCase();
    if (!['gc', 'graph-prune'].includes(action)) {
      throw new UsageError("maintenance requires action 'gc' or 'graph-prune'");
    }
    const parseIntFlag = (name, fallback, min, max) => {
      const raw = flags[name];
      if (raw === undefined) return fallback;
      if (raw === true || raw === '') throw new UsageError(`--${name} requires an integer in ${min}..${max}`);
      const text = String(raw).trim();
      const n = Number(text);
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || n > max) {
        throw new UsageError(`--${name} must be an integer in ${min}..${max} (got '${raw}')`);
      }
      return n;
    };
    const applyFlag = flags.apply === true || ['1', 'true', 'yes'].includes(String(flags.apply ?? '').trim().toLowerCase());
    const dryRun = !(applyFlag && !flags['dry-run']);
    let envTtlDays = 7;
    if (action === 'gc' && flags['ttl-days'] === undefined) {
      try {
        envTtlDays = gcDoneTtlDaysFromEnv(process.env);
      } catch (err) {
        throw new UsageError(err.message);
      }
    }
    const { engine, principalId } = engineFromEnv(flags);
    try {
      if (action === 'gc') {
        const ttlDays = parseIntFlag('ttl-days', envTtlDays, 0, 3650);
        const batchSize = parseIntFlag('batch-size', 1000, 1, 5000);
        const maxBatches = parseIntFlag('max-batches', 20, 1, 200);
        const pauseMs = parseIntFlag('pause-ms', 25, 0, 5000);
        const res = await engine.gcDoneJobs({ ttlDays, batchSize, maxBatches, pauseMs, dryRun });
        print(res);
        return;
      }
      const scopeId = flags.scope && flags.scope !== true ? String(flags.scope) : undefined;
      if (scopeId && !dryRun) ensureLocalScope(engine, scopeId, principalId);
      const recordsPerBatch = parseIntFlag('records-per-batch', 200, 1, 500);
      const pauseMs = parseIntFlag('pause-ms', 200, 0, 10_000);
      const maxBatches = parseIntFlag('max-batches', 20, 1, 10_000);
      const resetCursor = Boolean(flags['reset-cursor']);
      let budget;
      if (flags.budget !== undefined) {
        if (flags.budget === true || flags.budget === '') throw new UsageError('--budget requires legacy or integer 8..256');
        const bText = String(flags.budget).trim().toLowerCase();
        if (bText !== 'legacy') {
          const bNum = Number(bText);
          if (!/^\d+$/.test(bText) || !Number.isSafeInteger(bNum) || bNum < 8 || bNum > 256) {
            throw new UsageError(`--budget must be legacy or an integer in 8..256 (got '${flags.budget}')`);
          }
        }
        budget = bText;
      }
      const res = await engine.pruneGraphEdges({
        scopeId,
        principalId,
        dryRun,
        recordsPerBatch,
        pauseMs,
        maxBatches,
        resetCursor,
        budget,
      });
      print(res);
    } finally {
      engine.close();
    }
  },
};

// Private build only (the public stub exports null): undo the v1.1 lessons-table rename so the previous release opens the file.
if (rollbackLegacyDatabase) {
  COMMANDS['legacy-rollback'] = async (flags) => {
    const out = rollbackLegacyDatabase(String(flags.db || process.env.DEEPSEA_DB_PATH || ''));
    print({ ...out, note: out.changed ? 'lessons table renamed back to ags_deepsea_lessons' : 'nothing to do: database already uses the old layout' });
  };
}

function ensureLocalScope(engine, scopeId, principalId) {
  if (engine.isOwner(principalId)) engine.ensureScope(scopeId);
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--help' || argv[0] === '-h') {
    print(USAGE);
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    print(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n${USAGE}\n`);
    return 1;
  }
  const { flags } = parsed;
  const command = normalizeCliCommand(parsed.command, flags);
  if (!command || command === 'help' || flags.help) {
    print(USAGE);
    return command ? 0 : 1;
  }
  const fn = COMMANDS[command];
  if (!fn) {
    process.stderr.write(`unknown command: ${command}\n${USAGE}\n`);
    return 1;
  }
  try {
    await fn(flags);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    if (err instanceof MemoryError) {
      process.stderr.write(`${JSON.stringify(errorBody(err))}\n`);
      if (err.code === 'INVALID_REQUEST' || err.code === 'NOT_FOUND') return 1;
      if ([401, 403].includes(err.status)) return 3;
      return 2;
    }
    process.stderr.write(`${err?.message || err}\n`);
    return err?.code === 'ENOENT' ? 1 : 2;
  }
}

// Compare real paths: npx and npm link start this file through a symlink in node_modules/.bin.
const invokedDirectly = Boolean(process.argv[1]) && (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; });
}
