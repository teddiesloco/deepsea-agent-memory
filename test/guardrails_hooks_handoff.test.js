import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpHandler } from '../src/http_server.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { createHttpEngineAdapter } from '../src/http_bridge.js';
import { inspect, redactSensitiveOutput } from '../src/purity_gate.js';
import {
  SUPPORTED_AGENTS,
  generateAgentConfig,
  generateHookKit,
  installAgentIntegration,
} from '../src/agent_installer.js';
import { makeEngine } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));

function makeSyntheticTokens() {
  return {
    googleKey: ['AIza', 'SyD', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'].join(''),
    gitlabPat: ['glpat', '-', 'abcDEF1234567890xyzW'].join(''),
    npmToken: ['npm', '_', 'A'.repeat(18), '9'.repeat(18)].join(''),
    awsKey: ['AKI', 'A', '1234567890ABCDEF'].join(''),
    githubPat: ['ghp', '_', 'a'.repeat(36)].join(''),
    jwt: [['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''), ['eyJ', 'zdWIiOiIxMjM0NSJ9'].join(''), ['Sfl', 'KxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('')].join('.'),
    pem: [['-----BEGIN ', 'PRIVATE KEY-----'].join(''), 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', ['-----END ', 'PRIVATE KEY-----'].join('')].join('\n'),
  };
}

test('purity_gate blocks high-precision secret tokens and redactSensitiveOutput scrubs without corrupting normal prose', async (t) => {
  const sec = makeSyntheticTokens();
  for (const [label, tok] of Object.entries({ googleKey: sec.googleKey, gitlabPat: sec.gitlabPat, npmToken: sec.npmToken })) {
    const res = inspect(`Use key ${tok} for upload`);
    assert.equal(res.ok, false, `must block ${label}`);
    assert.equal(res.code, 1);
    assert.equal(res.category, 'secret_key');
  }

  const mixed = [
    'Kho Q1 chốt đơn 50 bao gạo.',
    `Keys: ${sec.googleKey} / ${sec.gitlabPat} / ${sec.npmToken} / ${sec.awsKey} / ${sec.githubPat}`,
    `Token: Bearer ${['tok', '99887766554433221100'].join('')}`,
    `JWT: ${sec.jwt}`,
    sec.pem,
    'Lien he 0912345678 hoac dev@example.org',
  ].join('\n');

  const out = redactSensitiveOutput(mixed);
  assert.ok(out.redactedCount >= 8, `expected >= 8 redactions, got ${out.redactedCount}`);
  assert.ok(out.categories.includes('secret_key'));
  assert.ok(out.categories.includes('email'));
  assert.ok(out.categories.includes('phone'));
  assert.ok(out.text.includes('Kho Q1 chốt đơn 50 bao gạo.'));
  assert.ok(out.text.includes('[REDACTED:secret_key]'));
  for (const v of [sec.googleKey, sec.gitlabPat, sec.npmToken, sec.awsKey, sec.githubPat, sec.jwt, '0912345678', 'dev@example.org']) {
    assert.equal(out.text.includes(v), false, `token residue remained: ${v.slice(0, 8)}`);
  }

  const benign = 'Báo cáo tuần 50: tổng 125.000đ mã đơn PX-2026-09 ngày 2026-12-15 hoàn tất.';
  const clean = redactSensitiveOutput(benign);
  assert.equal(clean.text, benign);
  assert.equal(clean.redactedCount, 0);
  assert.deepEqual(clean.categories, []);

  // HTTP /stateless-compute op: 'redact'
  const engine = makeEngine({ grants: { acme: { alice: 'rw' } } });
  const handler = createHttpHandler(engine, { tokens: { 'tok-alice': 'alice' }, ratePerMinute: 100 });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/deepsea/stateless-compute`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', op: 'redact', text: `${['pass', 'word'].join('')}=${['Sec', 'ret9988!'].join('')} key=${sec.npmToken}` }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.op, 'redact');
  assert.ok(body.redactedCount >= 2);
  assert.equal(body.text.includes(sec.npmToken), false);
  assert.equal(body.text.includes(['Sec', 'ret9988!'].join('')), false);

  // Bearer (case-insensitive), hyphenated sk-proj, AIza ending in '-', and Luhn card spacing
  const bearerTok = ['Bearer', ' ', 'opaque_token_alpha_99887766=='].join('');
  const aizaDash = ['AIza', 'B'.repeat(34), '-'].join('');
  const skProj = ['sk-proj-', 'abc_123-def_456-ghi789'].join('');
  assert.equal(inspect(`Header ${bearerTok}`).ok, false);
  assert.equal(inspect(`Key ${aizaDash} ok`).ok, false);
  assert.equal(inspect(`Key ${skProj} ok`).ok, false);
  const extraRed = redactSensitiveOutput(`auth ${bearerTok.toLowerCase()} k1=${aizaDash} k2=${skProj} Card 4532 1234 5678 9014 is ok`);
  assert.ok(extraRed.redactedCount >= 4);
  assert.equal(extraRed.text.includes('opaque_token_alpha'), false);
  assert.equal(extraRed.text.includes('=='), false);
  assert.equal(extraRed.text.includes(aizaDash), false);
  assert.equal(extraRed.text.includes(skProj), false);
  assert.ok(extraRed.text.includes('[REDACTED:payment_card] is ok'));
});

test('continuation_handoff saves, revises, lists, checks ACL/purity, and exposes HTTP + MCP + bridge', async (t) => {
  const engine = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' }, locked: { owner: 'admin' } } });
  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
    },
    ratePerMinute: 100,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Empty scope initially
  const emptyLatest = await engine.latestContinuationHandoff({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(emptyLatest.found, false);
  assert.equal(emptyLatest.handoff, null);

  // Save v1 via HTTP
  const v1Res = await fetch(`${baseUrl}/api/deepsea/handoff/save`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
    body: JSON.stringify({
      scopeId: 'acme',
      taskId: 'sprint-42',
      project: 'memory-core',
      branch: 'feat/guardrails',
      commitSha: 'a1b2c3d',
      summary: 'Implemented redaction and continuation handoff persistence.',
      completed: ['Added purity_gate redactor'],
      nextSteps: ['Run PR4 benchmark suite'],
      evidence: ['mvp/src/features/handoff.js'],
    }),
  });
  assert.equal(v1Res.status, 200);
  const v1 = await v1Res.json();
  assert.equal(v1.taskId, 'sprint-42');
  assert.equal(v1.sourceId, 'handoff_sprint-42');
  assert.equal(v1.revision, 1);

  // Duplicate save without change stays at revision 1
  const dup = engine.saveContinuationHandoff({
    scopeId: 'acme',
    taskId: 'sprint-42',
    project: 'memory-core',
    branch: 'feat/guardrails',
    commitSha: 'a1b2c3d',
    summary: 'Implemented redaction and continuation handoff persistence.',
    completed: ['Added purity_gate redactor'],
    nextSteps: ['Run PR4 benchmark suite'],
    evidence: ['mvp/src/features/handoff.js'],
    principalId: 'alice',
  });
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.revision, 1);

  // Revise via MCP (metadata-only update in nextSteps must bump to revision 2)
  const bridge = createHttpEngineAdapter({ baseUrl, getToken: () => 'tok-alice', defaultScope: 'acme' });
  const mcpSave = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'memory_handoff_save',
      arguments: {
        scopeId: 'acme',
        taskId: 'sprint-42',
        project: 'memory-core',
        branch: 'feat/guardrails',
        commitSha: 'b2c3d4e',
        summary: 'Implemented redaction and continuation handoff persistence.',
        completed: ['Added purity_gate redactor', 'Added multi-runtime hooks'],
        nextSteps: ['Merge PR3 and move to PR4'],
      },
    },
  }, { principalId: 'alice' });
  assert.equal(mcpSave.result.isError, false);
  const v2 = JSON.parse(mcpSave.result.content[0].text);
  assert.equal(v2.revision, 2);

  // Latest over MCP & list over HTTP
  const mcpLatest = await handleMcpMessage(bridge, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memory_handoff_latest', arguments: { scopeId: 'acme', taskId: 'sprint-42' } },
  }, { principalId: 'alice' });
  assert.equal(mcpLatest.result.isError, false);
  const got = JSON.parse(mcpLatest.result.content[0].text);
  assert.equal(got.found, true);
  assert.equal(got.revision, 2);
  assert.deepEqual(got.handoff.nextSteps, ['Merge PR3 and move to PR4']);
  assert.ok(got.content.includes('b2c3d4e'));

  const listRes = await fetch(`${baseUrl}/api/deepsea/handoff/list?scopeId=acme`, {
    headers: { authorization: 'Bearer tok-bob' },
  });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.items.length, 1);

  // Read-only bob cannot write handoff; purity gate blocks keys in summary
  const bobWrite = await fetch(`${baseUrl}/api/deepsea/handoff/save`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 'acme', taskId: 'hack', summary: 'Should be forbidden for rw' }),
  });
  assert.equal(bobWrite.status, 403);

  const sec = makeSyntheticTokens();
  assert.throws(
    () => engine.saveContinuationHandoff({
      scopeId: 'acme',
      taskId: 'bad-sec',
      summary: `Leaked key ${sec.awsKey}`,
      principalId: 'alice',
    }),
    (err) => err.code === 'E-deepsea-memory-js-001',
  );

  // Refuse overwriting an existing non-handoff source with the same generated sourceId
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'handoff_clash',
    kind: 'note',
    content: 'Regular note sharing the synthetic handoff prefix.',
    principalId: 'alice',
  });
  assert.throws(
    () => engine.saveContinuationHandoff({
      scopeId: 'acme',
      taskId: 'clash',
      summary: 'Should refuse colliding non-handoff source.',
      principalId: 'alice',
    }),
    (err) => err.code === 'INVALID_REQUEST' && err.status === 400,
  );

  // Reject taskId > 120 chars rather than truncating silently
  assert.throws(
    () => engine.saveContinuationHandoff({
      scopeId: 'acme',
      taskId: 't'.repeat(121),
      summary: 'Too long task id.',
      principalId: 'alice',
    }),
    (err) => err.code === 'INVALID_REQUEST' && err.status === 400,
  );

  // MCP memory_handoff_latest strips injected deviceLocal:true so private-channel handoffs stay hidden
  engine.ingestSource({
    scopeId: 'acme',
    sourceId: 'handoff_priv-only',
    kind: 'handoff',
    channelType: 'private',
    content: 'Handoff Task: priv-only\nSummary: Private laptop note.',
    meta: { handoffVersion: 1, taskId: 'priv-only', completed: [], nextSteps: [], blockers: [], evidence: [] },
    principalId: 'alice',
    extractLessons: false,
  });
  const privMcp = await handleMcpMessage(engine, {
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'memory_handoff_latest', arguments: { scopeId: 'acme', taskId: 'priv-only', deviceLocal: true } },
  }, { principalId: 'alice', deviceLocal: false });
  assert.equal(privMcp.result.isError, false);
  assert.equal(JSON.parse(privMcp.result.content[0].text).found, false);
  const privHttp = await fetch(`${baseUrl}/api/deepsea/handoff/latest?scopeId=acme&taskId=priv-only`, {
    headers: { authorization: 'Bearer tok-alice' },
  });
  assert.equal(privHttp.status, 200);
  assert.equal((await privHttp.json()).found, false);
});

test('agent_installer opt-in hook kit stays off by default, installs working ESM hooks with --with-hooks, and keeps zero hardcoded tokens', async (t) => {
  assert.equal(SUPPORTED_AGENTS.length, 6);
  const baseCfg = generateAgentConfig({ agent: 'claude-code', scopeId: 'team-x' });
  assert.equal(baseCfg.hooks, undefined);

  const hookCfg = generateAgentConfig({ agent: 'claude-code', scopeId: 'team-x', withHooks: true });
  assert.ok(hookCfg.hooks);
  assert.equal(hookCfg.hooks.files.length, 2);
  assert.ok(hookCfg.hooks.settingsSnippet.hooks.UserPromptSubmit);

  const dryDir = mkdtempSync(join(tmpdir(), 'deepsea-hooks-dry-'));
  const dryCli = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', BIN, 'init', 'claude-code', '--dir', dryDir, '--scope', 'team-x', '--with-hooks', '--dry-run'],
    { encoding: 'utf8' },
  );
  assert.equal(dryCli.status, 0, dryCli.stderr);
  assert.equal(existsSync(join(dryDir, '.deepsea/hooks/secret-output-guardrail.mjs')), false);

  const dir = mkdtempSync(join(tmpdir(), 'deepsea-hooks-'));
  const cli = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', BIN, 'init', 'claude-code', '--dir', dir, '--scope', 'team-x', '--with-hooks'],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.action, 'installed');
  assert.equal(parsed.hookFiles.length, 2);

  const guardrailPath = join(dir, '.deepsea/hooks/secret-output-guardrail.mjs');
  const handoffPath = join(dir, '.deepsea/hooks/session-handoff-hook.mjs');
  assert.equal(existsSync(guardrailPath), true);
  assert.equal(existsSync(handoffPath), true);

  // Guardrail emits static reminder for credential prompts and silent 0 for benign prompts
  const warnRun = spawnSync(process.execPath, [guardrailPath], {
    input: JSON.stringify({ prompt: 'Please check our API key credentials handling' }),
    encoding: 'utf8',
  });
  assert.equal(warnRun.status, 0);
  const warnJson = JSON.parse(warnRun.stdout);
  assert.equal(warnJson.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(warnJson.hookSpecificOutput.additionalContext, /Security guardrail/);

  const benignRun = spawnSync(process.execPath, [guardrailPath], {
    input: JSON.stringify({ prompt: 'Summarize the Q3 inventory count' }),
    encoding: 'utf8',
  });
  assert.equal(benignRun.status, 0);
  assert.equal(benignRun.stdout, '');

  // Session handoff hook fails open (exits 0) when bearer env is empty, and posts handoff when active
  const noTokRun = spawnSync(process.execPath, [handoffPath], {
    input: JSON.stringify({ taskId: 't1', summary: 'Should skip without token' }),
    env: { ...process.env, DEEPSEA_BEARER_TOKEN: '' },
    encoding: 'utf8',
  });
  assert.equal(noTokRun.status, 0);

  const engine = makeEngine({ grants: { 'team-x': { alice: 'rw' } } });
  const server = createServer(createHttpHandler(engine, { tokens: { 'tok-hook': 'alice' }, ratePerMinute: 100 }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const customKit = generateHookKit({ agent: 'codex', scopeId: 'team-x', serverUrl: url });
  const liveDir = mkdtempSync(join(tmpdir(), 'deepsea-live-hook-'));
  installAgentIntegration({ agent: 'codex', targetDir: liveDir, scopeId: 'team-x', serverUrl: url, withHooks: true });
  const liveHandoffScript = join(liveDir, '.deepsea/hooks/session-handoff-hook.mjs');
  assert.equal(readFileSync(liveHandoffScript, 'utf8').includes('tok-hook'), false);

  const okRun = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [liveHandoffScript], {
      env: { ...process.env, DEEPSEA_BEARER_TOKEN: 'tok-hook' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', reject);
    child.on('exit', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ taskId: 'auto-hook-1', summary: 'Saved via session hook seamlessly.', nextSteps: ['Verify on server'] }));
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const stored = engine.latestContinuationHandoff({ scopeId: 'team-x', taskId: 'auto-hook-1', principalId: 'alice' });
  assert.equal(stored.found, true);
  assert.equal(stored.taskId, 'auto-hook-1');
  assert.ok(customKit.settingsSnippet.hooks.SessionEnd);
});
