import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SUPPORTED_AGENTS,
  generateAgentConfig,
  installAgentIntegration,
  uninstallAgentIntegration,
} from '../src/agent_installer.js';
import { DeepseaClient, DeepseaClientError, createClient } from '../src/sdk.js';
import { startHttpServer } from '../src/http_server.js';
import { makeEngine } from './helpers.js';

function makeTempDir(t, prefix = 'deepsea-w07-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('agent_installer: SUPPORTED_AGENTS exports exact frozen 6 targets and rejects unknown agent', () => {
  assert.deepEqual(
    SUPPORTED_AGENTS,
    ['claude-code', 'cursor', 'codex', 'antigravity', 'http-json', 'mcp-generic'],
  );
  assert.equal(Object.isFrozen(SUPPORTED_AGENTS), true);
  assert.throws(
    () => generateAgentConfig({ agent: 'unknown-ide' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => generateAgentConfig({ agent: 'claude-code', serverUrl: 'ftp://127.0.0.1:8788' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
});

test('agent_installer: generateAgentConfig produces valid non-secret configs for all 6 agents', () => {
  const prevKey = process.env.DEEPSEA_ENCRYPTION_KEY;
  const prevToken = process.env.DEEPSEA_BEARER_TOKEN;
  const secretSentinel = 'super-secret-hex-key-99887766554433221100aabbccddeeff';
  const tokenSentinel = 'secret-bearer-token-998877';
  process.env.DEEPSEA_ENCRYPTION_KEY = secretSentinel;
  process.env.DEEPSEA_BEARER_TOKEN = tokenSentinel;
  try {
    const expectedPaths = {
      'claude-code': ['.mcp.json', 'json'],
      cursor: ['.cursor/mcp.json', 'json'],
      codex: ['.codex/config.toml', 'toml'],
      antigravity: ['.agents/mcp_config.json', 'json'],
      'http-json': ['deepsea-memory.config.json', 'json'],
      'mcp-generic': ['deepsea-mcp.json', 'json'],
    };

    for (const agent of SUPPORTED_AGENTS) {
      const cfg = generateAgentConfig({
        agent,
        scopeId: 'team-alpha',
        dbPath: './data/deepsea.sqlite',
        serverUrl: 'http://127.0.0.1:8788',
        deepseaBin: 'deepsea',
        principalId: 'alice',
      });
      assert.equal(cfg.agent, agent);
      assert.equal(cfg.configRelPath, expectedPaths[agent][0]);
      assert.equal(cfg.format, expectedPaths[agent][1]);
      assert.equal(typeof cfg.content, 'string');
      assert.equal(typeof cfg.hookSnippet, 'string');
      assert.ok(cfg.hookSnippet.length > 0);
      assert.equal(cfg.content.includes(secretSentinel), false, `${agent} must never embed raw encryption key`);
      assert.equal(cfg.content.includes(tokenSentinel), false, `${agent} must never embed raw bearer token`);
      assert.equal(cfg.hookSnippet.includes(secretSentinel), false, `${agent} hookSnippet must never embed raw key`);

      if (agent === 'http-json') {
        const parsed = JSON.parse(cfg.content);
        assert.equal(parsed.url, 'http://127.0.0.1:8788');
        assert.equal(parsed.scope, 'team-alpha');
        assert.equal(parsed.use_append, true);
        assert.equal(parsed.allow_abstain, true);
      } else if (agent === 'codex') {
        assert.match(cfg.content, /# BEGIN deepsea-memory/);
        assert.match(cfg.content, /\[mcp_servers\.deepsea_memory\]/);
        assert.match(cfg.content, /env_vars = \["DEEPSEA_ENCRYPTION_KEY"\]/);
        assert.doesNotMatch(cfg.content, /\$\{/, 'codex config must not contain an unexpanded variable reference');
        assert.equal(cfg.mcpServerEntry.env.DEEPSEA_ENCRYPTION_KEY, undefined);
        assert.match(cfg.content, /DEEPSEA_SCOPES = "team-alpha"/);
        assert.match(cfg.content, /# END deepsea-memory/);
        assert.equal(cfg.mcpServerEntry.command, 'deepsea');
      } else {
        const parsed = JSON.parse(cfg.content);
        const entry = parsed.mcpServers['deepsea-memory'];
        assert.ok(entry, `${agent} must define mcpServers['deepsea-memory']`);
        assert.equal(entry.command, 'deepsea');
        assert.deepEqual(entry.args, ['mcp', '--db', './data/deepsea.sqlite']);
        assert.equal(entry.env.DEEPSEA_DB_PATH, './data/deepsea.sqlite');
        assert.equal(entry.env.DEEPSEA_SCOPES, 'team-alpha');
        assert.equal(entry.env.DEEPSEA_PRINCIPAL_ID, 'alice');
        const expected = { 'claude-code': '${DEEPSEA_ENCRYPTION_KEY}', cursor: '${env:DEEPSEA_ENCRYPTION_KEY}' }[agent];
        assert.equal(entry.env.DEEPSEA_ENCRYPTION_KEY, expected, `${agent}: key is passed through by reference or omitted, never written`);
        assert.deepEqual(cfg.mcpServerEntry, entry);
      }
    }
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEA_ENCRYPTION_KEY;
    else process.env.DEEPSEA_ENCRYPTION_KEY = prevKey;
    if (prevToken === undefined) delete process.env.DEEPSEA_BEARER_TOKEN;
    else process.env.DEEPSEA_BEARER_TOKEN = prevToken;
  }
});

test('agent_installer: refuses invalid or root targetDir and dryRun touches 0 files', (t) => {
  assert.throws(
    () => installAgentIntegration({ agent: 'claude-code', targetDir: '/' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => installAgentIntegration({ agent: 'claude-code', targetDir: '   ' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => uninstallAgentIntegration({ agent: 'claude-code', targetDir: '/' }),
    (err) => err.code === 'INVALID_REQUEST',
  );

  const dir = makeTempDir(t);
  for (const agent of SUPPORTED_AGENTS) {
    const res = installAgentIntegration({
      agent,
      targetDir: dir,
      scopeId: 'dry-scope',
      dryRun: true,
    });
    assert.equal(res.action, 'dry_run');
    assert.ok(res.targetFile.startsWith(dir));
    assert.equal(typeof res.preview, 'string');
    assert.ok(res.preview.length > 10);
  }
  assert.deepEqual(readdirSync(dir), [], 'dryRun must touch zero files and create zero directories');
});

test('agent_installer: install, idempotent merge, and uninstall preserve existing user configs across all 6 agents', (t) => {
  // 1. claude-code, cursor, antigravity, mcp-generic (JSON mcpServers merge)
  const jsonMcpAgents = ['claude-code', 'cursor', 'antigravity', 'mcp-generic'];
  for (const agent of jsonMcpAgents) {
    const dir = makeTempDir(t, `deepsea-${agent}-`);
    const cfg = generateAgentConfig({ agent, scopeId: 'proj-1' });
    const targetFile = join(dir, cfg.configRelPath);
    mkdirSync(dirname(targetFile), { recursive: true });
    writeFileSync(
      targetFile,
      `${JSON.stringify({
        customTopLevel: { keep: true },
        mcpServers: {
          'user-postgres': { command: 'npx', args: ['-y', 'pg-mcp'], env: { PGHOST: '127.0.0.1' } },
        },
      }, null, 2)}\n`,
      'utf8',
    );

    const installed = installAgentIntegration({
      agent,
      targetDir: dir,
      scopeId: 'proj-1',
      dbPath: './mem.sqlite',
      principalId: 'dev',
    });
    assert.equal(installed.action, 'installed');
    assert.equal(installed.agent, agent);
    assert.equal(installed.targetFile, targetFile);
    assert.equal(installed.merged, true);

    const afterInstall = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.deepEqual(afterInstall.customTopLevel, { keep: true });
    assert.deepEqual(afterInstall.mcpServers['user-postgres'], {
      command: 'npx',
      args: ['-y', 'pg-mcp'],
      env: { PGHOST: '127.0.0.1' },
    });
    assert.equal(afterInstall.mcpServers['deepsea-memory'].env.DEEPSEA_SCOPES, 'proj-1');

    // Idempotent second install updates deepsea-memory without harming user-postgres
    const second = installAgentIntegration({
      agent,
      targetDir: dir,
      scopeId: 'proj-2',
      dbPath: './mem2.sqlite',
      principalId: 'dev',
    });
    assert.equal(second.merged, true);
    const afterSecond = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.equal(afterSecond.mcpServers['deepsea-memory'].env.DEEPSEA_SCOPES, 'proj-2');
    assert.ok(afterSecond.mcpServers['user-postgres']);

    // Uninstall removes ONLY deepsea-memory
    const uninstalled = uninstallAgentIntegration({ agent, targetDir: dir });
    assert.equal(uninstalled.action, 'uninstalled');
    assert.equal(uninstalled.removed, true);
    const afterUninstall = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.equal(afterUninstall.mcpServers['deepsea-memory'], undefined);
    assert.deepEqual(afterUninstall.mcpServers['user-postgres'], {
      command: 'npx',
      args: ['-y', 'pg-mcp'],
      env: { PGHOST: '127.0.0.1' },
    });
    assert.deepEqual(afterUninstall.customTopLevel, { keep: true });
  }

  // 2. codex (.codex/config.toml merge & uninstall)
  {
    const dir = makeTempDir(t, 'deepsea-codex-');
    const tomlPath = join(dir, '.codex', 'config.toml');
    mkdirSync(dirname(tomlPath), { recursive: true });
    const existingToml = [
      'model = "o4-mini"',
      '',
      '[mcp_servers.git_tools]',
      'command = "git-mcp"',
      'args = ["serve"]',
      '',
    ].join('\n');
    writeFileSync(tomlPath, existingToml, 'utf8');

    const inst1 = installAgentIntegration({
      agent: 'codex',
      targetDir: dir,
      scopeId: 'codex-scope',
      dbPath: './codex.sqlite',
    });
    assert.equal(inst1.action, 'installed');
    assert.equal(inst1.merged, true);
    const content1 = readFileSync(tomlPath, 'utf8');
    assert.ok(content1.includes('model = "o4-mini"'));
    assert.ok(content1.includes('[mcp_servers.git_tools]'));
    assert.ok(content1.includes('[mcp_servers.deepsea_memory]'));
    assert.ok(content1.includes('DEEPSEA_SCOPES = "codex-scope"'));

    // Re-install idempotently replaces block (must appear exactly once)
    const inst2 = installAgentIntegration({
      agent: 'codex',
      targetDir: dir,
      scopeId: 'codex-scope-v2',
      dbPath: './codex.sqlite',
    });
    assert.equal(inst2.merged, true);
    const content2 = readFileSync(tomlPath, 'utf8');
    assert.equal(content2.match(/# BEGIN deepsea-memory/g)?.length, 1);
    assert.equal(content2.match(/# END deepsea-memory/g)?.length, 1);
    assert.ok(content2.includes('DEEPSEA_SCOPES = "codex-scope-v2"'));
    assert.ok(content2.includes('[mcp_servers.git_tools]'));

    // Uninstall removes only the managed block and preserves user TOML
    const uninst = uninstallAgentIntegration({ agent: 'codex', targetDir: dir });
    assert.equal(uninst.action, 'uninstalled');
    assert.equal(uninst.removed, true);
    const contentAfter = readFileSync(tomlPath, 'utf8');
    assert.equal(contentAfter.includes('deepsea_memory'), false);
    assert.equal(contentAfter.includes('# BEGIN deepsea-memory'), false);
    assert.ok(contentAfter.includes('model = "o4-mini"'));
    assert.ok(contentAfter.includes('[mcp_servers.git_tools]'));
    assert.ok(contentAfter.includes('command = "git-mcp"'));

    // Also verify preserving sections BOTH before and after the managed block
    const sandwiched = [
      'model = "o4-mini"',
      '',
      '# BEGIN deepsea-memory',
      '[mcp_servers.deepsea_memory]',
      'command = "old"',
      '# END deepsea-memory',
      '',
      '[profiles.fast]',
      'approval = "never"',
      '',
    ].join('\n');
    writeFileSync(tomlPath, sandwiched, 'utf8');
    installAgentIntegration({ agent: 'codex', targetDir: dir, scopeId: 'sandwiched' });
    const afterUpdate = readFileSync(tomlPath, 'utf8');
    assert.ok(afterUpdate.includes('model = "o4-mini"'));
    assert.ok(afterUpdate.includes('DEEPSEA_SCOPES = "sandwiched"'));
    assert.ok(afterUpdate.includes('[profiles.fast]'));
    uninstallAgentIntegration({ agent: 'codex', targetDir: dir });
    assert.equal(
      readFileSync(tomlPath, 'utf8'),
      'model = "o4-mini"\n\n[profiles.fast]\napproval = "never"\n',
    );
  }

  // Fresh install + idempotent uninstall on empty dirs for all 6 agents
  for (const agent of SUPPORTED_AGENTS) {
    const freshDir = makeTempDir(t, `deepsea-fresh-${agent}-`);
    const inst = installAgentIntegration({ agent, targetDir: freshDir, scopeId: 'fresh' });
    assert.equal(inst.action, 'installed');
    assert.equal(inst.merged, false);
    assert.equal(existsSync(inst.targetFile), true);
    const un1 = uninstallAgentIntegration({ agent, targetDir: freshDir });
    assert.equal(un1.action, 'uninstalled');
    assert.equal(un1.removed, true);
    const un2 = uninstallAgentIntegration({ agent, targetDir: freshDir });
    assert.equal(un2.action, 'not_found');
    assert.equal(un2.removed, false);
  }

  // 3. http-json (deepsea-memory.config.json fresh install + merge with custom keys + uninstall)
  {
    const dir = makeTempDir(t, 'deepsea-http-json-fresh-');
    const res = installAgentIntegration({
      agent: 'http-json',
      targetDir: dir,
      scopeId: 'portfolio',
      serverUrl: 'http://127.0.0.1:8788',
    });
    assert.equal(res.action, 'installed');
    assert.equal(res.merged, false);
    const cfg = JSON.parse(readFileSync(res.targetFile, 'utf8'));
    assert.equal(cfg.url, 'http://127.0.0.1:8788');
    assert.equal(cfg.scope, 'portfolio');
    assert.equal(cfg.use_append, true);
    assert.equal(cfg.allow_abstain, true);

    const uninst = uninstallAgentIntegration({ agent: 'http-json', targetDir: dir });
    assert.equal(uninst.action, 'uninstalled');
    assert.equal(uninst.removed, true);
    assert.equal(existsSync(res.targetFile), false);
  }
  {
    const dir = makeTempDir(t, 'deepsea-http-json-merge-');
    const targetFile = join(dir, 'deepsea-memory.config.json');
    writeFileSync(targetFile, JSON.stringify({ recall_max_chars: 2400, customFlag: 'keep' }, null, 2), 'utf8');
    const res = installAgentIntegration({ agent: 'http-json', targetDir: dir, scopeId: 'ops' });
    assert.equal(res.merged, true);
    const merged = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.equal(merged.recall_max_chars, 2400);
    assert.equal(merged.customFlag, 'keep');
    assert.equal(merged.scope, 'ops');

    const uninst = uninstallAgentIntegration({ agent: 'http-json', targetDir: dir });
    assert.equal(uninst.removed, true);
    assert.equal(existsSync(targetFile), true);
    const after = JSON.parse(readFileSync(targetFile, 'utf8'));
    assert.equal(after.recall_max_chars, 2400);
    assert.equal(after.customFlag, 'keep');
    assert.equal(after.use_append, undefined);
  }
});

test('agent_installer: refuses to overwrite malformed existing JSON config', (t) => {
  const dir = makeTempDir(t);
  const target = join(dir, '.mcp.json');
  writeFileSync(target, '{broken json', 'utf8');
  assert.throws(
    () => installAgentIntegration({ agent: 'claude-code', targetDir: dir }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  assert.equal(readFileSync(target, 'utf8'), '{broken json');
});

test('DeepseaClient: constructor validates baseUrl/token and hides token from serialization', () => {
  assert.throws(
    () => new DeepseaClient({ baseUrl: 'not-a-url', token: 'tok' }),
    (err) => err instanceof DeepseaClientError && err.retryable === false,
  );
  assert.throws(
    () => new DeepseaClient({ baseUrl: 'file:///etc/passwd', token: 'tok' }),
    (err) => err instanceof DeepseaClientError && err.retryable === false,
  );
  assert.throws(
    () => new DeepseaClient({ baseUrl: 'http://127.0.0.1:8788', token: '' }),
    (err) => err instanceof DeepseaClientError && err.retryable === false,
  );
  const client = createClient({ baseUrl: 'http://127.0.0.1:8788', token: 'very-secret-token-xyz' });
  assert.equal(JSON.stringify(client).includes('very-secret-token-xyz'), false);
});

test('DeepseaClient: end-to-end against real HTTP server (health, remember, append, recall, recallMulti, openEvidence, ask, recordFact, recordLesson, writeVault, injectPromptMessages, retract)', async (t) => {
  const engine = makeEngine({
    grants: {
      acme: { alice: 'rw' },
      ops: { alice: 'rw' },
    },
  });
  engine.createVaultNode({ scopeId: 'acme', branchId: 'policies', label: 'Policies', principalId: 'owner' });

  const server = await startHttpServer(engine, {
    host: '127.0.0.1',
    port: 0,
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-owner': { principalId: 'owner', kind: 'internal' },
    },
    ratePerMinute: 100,
  });
  t.after(async () => {
    await new Promise((r) => server.close(r));
    engine.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const client = createClient({
    baseUrl,
    token: 'tok-alice',
    defaultScope: 'acme',
  });

  // 1. health (non-owner internal token sees health without leaking global scope/record counts; owner sees full counts)
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal('scopes' in health, false);
  const ownerClient = createClient({ baseUrl, token: 'tok-owner', defaultScope: 'acme' });
  const ownerHealth = await ownerClient.health();
  assert.equal(typeof ownerHealth.scopes, 'number');

  // 2. remember (ingest) + append
  const ingested = await client.remember(
    'Chị Lan chốt đơn 12 thùng nước mắm Phú Quốc, giao thứ Sáu tại kho Bình Thạnh. Giá 285.000đ/thùng.',
    { sourceId: 'order-lan-01', kind: 'chat', eventDate: '2026-11-20' },
  );
  assert.equal(ingested.sourceId, 'order-lan-01');
  assert.equal(ingested.status, 'ingested');

  const appended = await client.remember(
    'Ghi chú bổ sung: giao trước 10 giờ sáng và gọi trước 30 phút.',
    { sourceId: 'order-lan-01', append: true },
  );
  assert.equal(appended.sourceId, 'order-lan-01');
  assert.equal(appended.status, 'appended');
  assert.equal(appended.revision, 2);

  await client.remember(
    'Kho ops miền Nam mở cửa từ 7 giờ sáng đến 18 giờ chiều mỗi ngày.',
    { scopeId: 'ops', sourceId: 'ops-hours-01', kind: 'note' },
  );

  // 3. recall
  const recalled = await client.recall('đơn hàng nước mắm của chị Lan giá bao nhiêu', {
    budget: 'mid',
    limit: 6,
  });
  assert.equal(recalled.abstained, false);
  assert.ok(recalled.items.length >= 1);
  assert.ok(recalled.context.includes('285.000'));
  const handle = recalled.items[0].evidenceHandle;
  assert.ok(typeof handle === 'string' && handle.startsWith('ev1_'));

  // 4. recallMulti
  const multi = await client.recallMulti(['acme', 'ops'], 'giờ mở cửa kho và giao hàng chị Lan', {
    budget: 'mid',
    limit: 6,
  });
  assert.ok(Array.isArray(multi.items));
  assert.ok(multi.items.length >= 1);

  // 5. openEvidence
  const ev = await client.openEvidence(handle, { context: 1 });
  assert.equal(ev.status, 'resolved');
  assert.equal(ev.sourceId, 'order-lan-01');
  assert.equal(typeof ev.text, 'string');

  // 6. ask
  const asked = await client.ask('chị Lan chốt bao nhiêu thùng nước mắm?');
  assert.ok(asked.answer.includes('12 thùng'));
  assert.ok(Array.isArray(asked.citations));

  // 7. recordFact
  const fact = await client.recordFact({
    subject: 'Nước mắm Phú Quốc',
    predicate: 'giá bán sỉ',
    value: '285.000đ/thùng',
    authorityRank: 3,
  });
  assert.ok(fact.factId);

  // 8. recordLesson
  const lesson = await client.recordLesson({
    branch: 'preference',
    text: 'Chị Lan ưu tiên giao trước 10 giờ sáng tại kho Bình Thạnh.',
    sourceIds: ['order-lan-01'],
  });
  assert.ok(lesson.lessonId);
  assert.equal(lesson.revision, 1);

  // 9. writeVault
  const vr = await client.writeVault({
    branchId: 'policies',
    text: 'Đổi trả hàng lỗi trong vòng 7 ngày kể từ ngày giao.',
  });
  assert.ok(vr.recordId);

  // 10. injectPromptMessages (non-mutating + injects leading system block)
  const origMessages = [{ role: 'user', content: 'Kiểm tra giá đơn chị Lan giúp anh' }];
  const snapshotBefore = JSON.stringify(origMessages);
  const wrapped = await client.injectPromptMessages(origMessages, 'đơn hàng nước mắm chị Lan');
  assert.equal(JSON.stringify(origMessages), snapshotBefore, 'must not mutate input messages');
  assert.notEqual(wrapped, origMessages);
  assert.equal(wrapped.length, 2);
  assert.equal(wrapped[0].role, 'system');
  assert.ok(wrapped[0].content.includes('285.000'));
  assert.deepEqual(wrapped[1], origMessages[0]);

  // injectPromptMessages returns non-mutated copy without system block when query abstains
  const abstainedWrapped = await client.injectPromptMessages(
    origMessages,
    'quasar entanglement superfluid cosmology',
  );
  assert.equal(abstainedWrapped.length, 1);
  assert.notEqual(abstainedWrapped, origMessages);

  // 11. retract
  const retracted = await client.retract('order-lan-01', { reason: 'order completed' });
  assert.equal(retracted.sourceId, 'order-lan-01');
  const afterRetract = await client.recall('đơn hàng nước mắm của chị Lan', { allowAbstain: false });
  assert.equal(afterRetract.items.some((it) => it.source?.sourceId === 'order-lan-01'), false);

  // 12. Error typing (403 on unauthorized scope, does not retry)
  await assert.rejects(
    () => client.recall('secret salary', { scopeId: 'hr' }),
    (err) => err instanceof DeepseaClientError && err.statusCode === 403 && err.retryable === false && typeof err.code === 'string',
  );
});

test('DeepseaClient: retries bounded 429/503/network errors with backoff, sends reflect payload, and injectPromptMessages fails open', async (t) => {
  let attempts = 0;
  let reflectBody = null;
  let alwaysFailHits = 0;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;

      if (req.url === '/api/deepsea/health') {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end(JSON.stringify({ code: 'RATE_LIMITED', message: 'slow down', retryable: true }));
          return;
        }
        if (attempts === 2) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'ENCODER_DEGRADED', message: 'temporarily unavailable', retryable: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempts }));
        return;
      }

      if (req.url === '/api/deepsea/reflect') {
        reflectBody = body;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ synthesis: 'Consolidated insight', savedModelKey: body.saveAsModelKey }));
        return;
      }

      if (req.url === '/api/deepsea/recall') {
        alwaysFailHits += 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'overloaded', retryable: true }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'unknown' }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));

  const client = new DeepseaClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'tok-test',
    defaultScope: 'proj',
    maxRetries: 2,
    retryBaseDelayMs: 10,
  });

  // 429 -> 503 -> 200 succeeds on attempt 3
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(attempts, 3);

  // reflect route and payload
  const refl = await client.reflect('summarize vendor pricing trends', {
    budget: 'high',
    mode: 'deep',
    saveAsModelKey: 'vendor-pricing',
  });
  assert.equal(refl.savedModelKey, 'vendor-pricing');
  assert.deepEqual(reflectBody, {
    scopeId: 'proj',
    query: 'summarize vendor pricing trends',
    budget: 'high',
    mode: 'deep',
    saveAsModelKey: 'vendor-pricing',
  });

  // Persistent 503 exhausts 1 + 2 = 3 attempts and throws retryable DeepseaClientError
  await assert.rejects(
    () => client.recall('anything'),
    (err) => err instanceof DeepseaClientError && err.statusCode === 503 && err.retryable === true,
  );
  assert.equal(alwaysFailHits, 3);

  // injectPromptMessages fails open on 503 and does not mutate input
  const msgs = [{ role: 'user', content: 'hello' }];
  const out = await client.injectPromptMessages(msgs, 'anything');
  assert.deepEqual(out, msgs);
  assert.notEqual(out, msgs);

  // Network error retry via custom fetchImpl
  let netCalls = 0;
  const netClient = new DeepseaClient({
    baseUrl: 'http://127.0.0.1:8788',
    token: 'tok-net',
    maxRetries: 1,
    retryBaseDelayMs: 5,
    fetchImpl: async () => {
      netCalls += 1;
      if (netCalls === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const netRes = await netClient.health();
  assert.equal(netRes.ok, true);
  assert.equal(netCalls, 2);
});
