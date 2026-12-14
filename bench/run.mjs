#!/usr/bin/env node
// CLI: node bench/run.mjs --suite vi|locomo|all [--k 1,5,10] [--out <dir>] [--limit N] [--locomo-file <path>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DEFAULT_KS, runSuite, toMarkdown, viSuiteFromFixture } from './runner.js';
import { loadLocomoBytes, locomoSuite } from './locomo.js';
import { HttpEncoderClient } from '../src/encoder.js';

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { suite: 'vi', ks: DEFAULT_KS, out: null, limit: null, locomoFile: null, rerank: null, rerankTopK: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--suite') o.suite = next();
    else if (a === '--k') o.ks = next().split(',').map(Number).filter((n) => n > 0);
    else if (a === '--out') o.out = next();
    else if (a === '--limit') o.limit = Number(next());
    else if (a === '--locomo-file') o.locomoFile = next();
    else if (a === '--rerank') o.rerank = next();
    else if (a === '--rerank-topk') o.rerankTopK = Number(next());
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!['vi', 'locomo', 'all'].includes(o.suite)) throw new Error('--suite must be vi, locomo or all');
  if (o.rerank !== null && !['off', 'auto', 'on'].includes(o.rerank)) throw new Error('--rerank must be off, auto or on');
  if (o.rerankTopK !== null && (!Number.isInteger(o.rerankTopK) || o.rerankTopK < 1 || o.rerankTopK > 100)) {
    throw new Error('--rerank-topk must be an integer 1..100');
  }
  if (!o.ks.includes(1)) o.ks = [1, ...o.ks];
  o.ks = [...new Set(o.ks)].sort((a, b) => a - b);
  return o;
}

function gitSha() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log('usage: node bench/run.mjs --suite vi|locomo|all [--k 1,5,10] [--out <dir>] [--limit N] [--locomo-file <path>]');
  process.exit(0);
}

let encoder;
let encoderLabel = 'hashing (offline)';
const rerankMode = opts.rerank ?? (process.env.DEEPSEA_ENCODER_URL ? 'auto' : 'off');
const rerank = { mode: rerankMode, ...(opts.rerankTopK ? { topK: opts.rerankTopK } : {}), ...(process.env.DEEPSEA_RERANK_TIMEOUT_MS ? { timeoutMs: Number(process.env.DEEPSEA_RERANK_TIMEOUT_MS) } : {}) };
if (process.env.DEEPSEA_ENCODER_URL) {
  encoder = new HttpEncoderClient({
    endpoint: process.env.DEEPSEA_ENCODER_URL,
    expectedModel: process.env.DEEPSEA_ENCODER_MODEL || undefined,
    timeoutMs: Number(process.env.DEEPSEA_ENCODER_TIMEOUT_MS) || 10000,
    rerankTimeoutMs: Number(process.env.DEEPSEA_RERANK_TIMEOUT_MS) || 5000,
    supportsRerank: rerankMode !== 'off',
    maxBatchSize: 32,
  });
  const h = await encoder.health();
  if (rerankMode === 'off') encoder.supportsRerank = false;
  encoderLabel = `${h?.model || encoder.model} (rerank=${rerankMode}${opts.rerankTopK ? `, topK=${opts.rerankTopK}` : ''})`;
}

const env = {
  command: `node bench/run.mjs ${process.argv.slice(2).join(' ')}`,
  gitSha: gitSha(),
  node: process.version,
  cpu: cpus()[0]?.model || 'unknown',
  encoder: encoderLabel,
  date: new Date().toISOString(),
};
const log = (m) => process.stderr.write(`${m}\n`);
const results = [];
const t0 = Date.now();
if (opts.suite === 'vi' || opts.suite === 'all') {
  const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'vi-sme-v1.json'), 'utf8'));
  results.push(await runSuite(viSuiteFromFixture(fx, { limit: opts.limit }), { ks: opts.ks, encoder, rerank, log }));
}
if (opts.suite === 'locomo' || opts.suite === 'all') {
  const data = JSON.parse((await loadLocomoBytes({ file: opts.locomoFile })).toString('utf8'));
  results.push(await runSuite(locomoSuite(data, { limit: opts.limit }), { ks: opts.ks, encoder, rerank, log }));
}
env.totalSeconds = Math.round((Date.now() - t0) / 100) / 10;

const md = [
  `Command: \`${env.command}\``, '',
  `git ${env.gitSha} · node ${env.node} · CPU ${env.cpu} · encoder ${env.encoder} · total ${env.totalSeconds} s`, '',
  ...results.map((r) => toMarkdown(r, opts.ks)),
].join('\n');
console.log(md);
if (opts.out) {
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, 'summary.md'), `${md}\n`);
  writeFileSync(join(opts.out, 'results.json'), `${JSON.stringify({ env, results }, null, 2)}\n`);
  log(`wrote ${opts.out}/summary.md and results.json`);
}
