import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { detectLauncher, generateAgentConfig } from '../src/agent_installer.js';

const BIN = resolve(import.meta.dirname, '../bin/deepsea.mjs');

function run(args, { bin = BIN, env = {} } = {}) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...args], {
    encoding: 'utf8',
    env: { ...process.env, npm_command: '', ...env },
  });
}

test('init accepts the agent as a positional argument, before or after --dry-run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'deepsea-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const args of [['init', 'cursor', '--dir', dir, '--dry-run'], ['init', '--dry-run', 'cursor', '--dir', dir]]) {
    const res = run(args);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.agent, 'cursor');
    assert.equal(out.action, 'dry_run');
    assert.match(out.targetFile, /\.cursor[\\/]mcp\.json$/);
  }
});

test('init writes an npx launcher when started through npx or --launcher npx, and `deepsea` otherwise', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'deepsea-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = (res) => JSON.parse(JSON.parse(res.stdout).preview).mcpServers['deepsea-memory'];

  const viaNpx = run(['init', 'claude-code', '--dir', dir, '--dry-run'], { env: { npm_command: 'exec' } });
  assert.equal(viaNpx.status, 0, viaNpx.stderr);
  assert.equal(entry(viaNpx).command, 'npx');
  assert.deepEqual(entry(viaNpx).args.slice(0, 3), ['-y', 'deepsea-memory@latest', 'mcp']);

  const plain = run(['init', 'claude-code', '--dir', dir, '--dry-run']);
  assert.equal(entry(plain).command, 'deepsea');
  assert.deepEqual(entry(plain).args.slice(0, 1), ['mcp']);

  const forced = run(['init', 'claude-code', '--dir', dir, '--dry-run', '--launcher', 'npx']);
  assert.equal(entry(forced).command, 'npx');

  assert.throws(() => generateAgentConfig({ agent: 'claude-code', launcher: 'bogus' }), /unsupported launcher/);
});

test('the CLI still runs when started through a symlink (npx and npm link use one)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'deepsea-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'deepsea-memory');
  symlinkSync(BIN, link);
  const res = run(['help'], { bin: link });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /deepsea <command>/);
  const res2 = run(['init', 'codex', '--dir', dir, '--dry-run'], { bin: link });
  assert.equal(res2.status, 0, res2.stderr);
  assert.equal(JSON.parse(res2.stdout).agent, 'codex');
});

test('--help and --version work as the first argument', () => {
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /deepsea <command>/);
  const version = run(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
});

test('detectLauncher picks npx for npm exec or an npx cache path, bin otherwise', () => {
  assert.equal(detectLauncher({ env: { npm_command: 'exec' }, scriptPath: '/usr/lib/deepsea.mjs' }), 'npx');
  assert.equal(detectLauncher({ env: {}, scriptPath: '/home/u/.npm/_npx/ab12/node_modules/deepsea-memory/bin/deepsea.mjs' }), 'npx');
  assert.equal(detectLauncher({ env: {}, scriptPath: 'C:\\Users\\u\\AppData\\npm-cache\\_npx\\ab12\\bin\\deepsea.mjs' }), 'npx');
  assert.equal(detectLauncher({ env: { npm_command: 'run-script' }, scriptPath: '/usr/lib/node_modules/deepsea-memory/bin/deepsea.mjs' }), 'bin');
  assert.equal(detectLauncher({ env: {}, scriptPath: '' }), 'bin');
});
