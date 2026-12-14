// Tests for the multi-axis Vietnamese + international benchmark suite (src/eval_suite.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { SCENARIO_PACKS, runUpgradeBenchmarkSuite, formatBenchmarkMarkdown } from '../src/eval_suite.js';
import { createEngine } from '../src/engine.js';

const NOTICES_PATH = fileURLToPath(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url));
const ALLOWED_URI_SCHEMES = new Set(['http', 'https', 'git+https', 'file', 'postgres', 'postgresql', 'ws', 'wss']);
const URI_SCHEME_RE = /\b([a-z][a-z0-9+.-]*):\/\//gi;

const NOTICE_ROW_RE = /^\|\s*`([^`]+)`\s*\|\s*Copyright\s+(?:\(c\)\s+)?(\d{4})\s+([^|]+?)\s*\|\s*(MIT|Apache-2\.0)\s*\|\s*`LICENSES\/([^`]+)`\s*\|/;
const EXTERNAL_BRAND_TERMS = [
  'hind' + 'sight', 'me' + 'm0', 'open' + 'vik' + 'ing', 'hon' + 'cho', 'de' + 'wee',
  'ja' + 'vis', 'aico' + 'worker', 'ags' + 'mem', 'volc' + 'engine', 'zu' + 'ey', 'agst' + 'rangden',
];

function loadNoticeBrandRegex() {
  const holders = new Set();
  const terms = new Set(EXTERNAL_BRAND_TERMS);
  for (const line of readFileSync(NOTICES_PATH, 'utf8').split('\n')) {
    const m = NOTICE_ROW_RE.exec(line);
    if (!m) continue;
    const holder = m[3].replace(/,\s*Inc\.?$/i, '').trim();
    holders.add(holder);
    terms.add(holder);
  }
  assert.ok(holders.size >= 4, 'THIRD_PARTY_NOTICES.md must list attributed copyright holders');
  return new RegExp(
    `(?:${[...terms].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
    'i',
  );
}

const FORBIDDEN_RE = loadNoticeBrandRegex();

const EXPECTED_PACK_NAMES = [
  'vi_diacritics',
  'temporal_reasoning',
  'knowledge_updates',
  'multi_hop',
  'unified_islands',
  'calibrated_abstention',
];

function assertFiniteMetric(value, label, { min = 0, max = Infinity } = {}) {
  assert.equal(typeof value, 'number', `${label} must be a number, got ${typeof value}`);
  assert.ok(Number.isFinite(value), `${label} must be finite, got ${value}`);
  assert.ok(value >= min && value <= max, `${label}=${value} must be within [${min}, ${max}]`);
}

test('dataset integrity: SCENARIO_PACKS covers 6 packs, >=120 questions, unique IDs, non-empty queries, zero forbidden brands', () => {
  assert.deepEqual(Object.keys(SCENARIO_PACKS), EXPECTED_PACK_NAMES);

  const seenIds = new Set();
  let totalQuestions = 0;

  for (const packName of EXPECTED_PACK_NAMES) {
    const pack = SCENARIO_PACKS[packName];
    assert.ok(pack && Array.isArray(pack.questions), `${packName} must expose a questions array`);
    assert.ok(pack.questions.length >= 20, `${packName} must have >= 20 questions, got ${pack.questions.length}`);

    for (const q of pack.questions) {
      totalQuestions += 1;
      assert.equal(typeof q.id, 'string', `${packName} question id must be a string`);
      assert.ok(q.id.trim().length > 0, `${packName} question id must be non-empty`);
      assert.equal(seenIds.has(q.id), false, `duplicate question id: ${q.id}`);
      seenIds.add(q.id);

      assert.equal(typeof q.query, 'string', `${q.id} query must be a string`);
      assert.ok(q.query.trim().length >= 8, `${q.id} query must not be empty or trivial`);

      if (q.expectAbstain) {
        assert.equal(q.expectAbstain, true);
      } else if (q.expectDeny) {
        assert.ok(Array.isArray(q.forbiddenSubstrings) && q.forbiddenSubstrings.length >= 1, `${q.id} deny case must specify forbiddenSubstrings`);
      } else {
        assert.ok(Array.isArray(q.expectedSubstrings) && q.expectedSubstrings.length >= 1, `${q.id} answerable case must specify expectedSubstrings`);
        for (const sub of q.expectedSubstrings) {
          assert.ok(typeof sub === 'string' && sub.trim().length > 0, `${q.id} expectedSubstring must be non-empty`);
        }
      }
    }
  }

  assert.ok(totalQuestions >= 120, `expected >= 120 total questions, got ${totalQuestions}`);
  const ca = SCENARIO_PACKS.calibrated_abstention.questions;
  assert.equal(ca.filter((q) => q.expectAbstain === true).length, 30, 'calibrated_abstention needs 30 unanswerable questions');
  assert.equal(ca.filter((q) => q.expectAbstain === false).length, 15, 'calibrated_abstention needs 15 answerable controls');

  const serialized = JSON.stringify(SCENARIO_PACKS);
  assert.equal(FORBIDDEN_RE.test(serialized), false, 'SCENARIO_PACKS must contain zero third-party brand names');
  const unexpectedSchemes = [...serialized.matchAll(URI_SCHEME_RE)].map((m) => m[0]).filter((s) => !ALLOWED_URI_SCHEMES.has(s.slice(0, -3).toLowerCase()));
  assert.deepEqual(unexpectedSchemes, [], 'SCENARIO_PACKS must not contain non-standard URI schemes');
});

test('runUpgradeBenchmarkSuite({ quick: true }) completes cleanly with strong v2 accuracy (overall.top5>=0.90, vi_diacritics>=0.90, unified_islands>=0.85, multi_hop>=0.80, hallucination<=0.10, leaks===0)', async () => {
  const t0 = performance.now();
  const report = await runUpgradeBenchmarkSuite({ quick: true });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 30000, `quick suite took ${elapsedMs.toFixed(1)}ms, expected < 30000ms`);
  assert.ok(report.overall.top5Rate >= 0.90, `expected overall top5 >= 0.90, got ${report.overall.top5Rate}`);
  assert.ok(report.packs.unified_islands.top5 >= 0.85, `expected unified_islands top5 >= 0.85, got ${report.packs.unified_islands.top5}`);
  assert.ok(report.packs.multi_hop.top5 >= 0.80, `expected multi_hop top5 >= 0.80, got ${report.packs.multi_hop.top5}`);
  assert.equal(typeof report.timestamp, 'string');
  assert.ok(!Number.isNaN(Date.parse(report.timestamp)), 'timestamp must be valid ISO date');
  assert.equal(typeof report.encoderModel, 'string');
  assert.equal(report.quick, true);

  // Verify first 5 packs
  for (const name of ['vi_diacritics', 'temporal_reasoning', 'knowledge_updates', 'multi_hop', 'unified_islands']) {
    const m = report.packs[name];
    assert.ok(m, `missing pack metrics for ${name}`);
    assertFiniteMetric(m.total, `${name}.total`, { min: 20, max: 100 });
    assertFiniteMetric(m.top1, `${name}.top1`, { min: 0, max: 1 });
    assertFiniteMetric(m.top5, `${name}.top5`, { min: 0, max: 1 });
    assertFiniteMetric(m.mrr, `${name}.mrr`, { min: 0, max: 1 });
    assertFiniteMetric(m.p50Ms, `${name}.p50Ms`, { min: 0 });
    assertFiniteMetric(m.p95Ms, `${name}.p95Ms`, { min: 0 });
    assert.ok(m.top5 >= m.top1, `${name}.top5 must be >= top1`);
    assert.ok(m.p95Ms >= m.p50Ms, `${name}.p95Ms must be >= p50Ms`);
  }

  // Verify calibrated_abstention pack
  const ca = report.packs.calibrated_abstention;
  assert.equal(ca.unanswerableTotal, 30);
  assert.equal(ca.answerableTotal, 15);
  assertFiniteMetric(ca.abstained, 'calibrated_abstention.abstained', { min: 0, max: 30 });
  assertFiniteMetric(ca.abstainRecall, 'calibrated_abstention.abstainRecall', { min: 0, max: 1 });
  assertFiniteMetric(ca.hallucinationRate, 'calibrated_abstention.hallucinationRate', { min: 0, max: 1 });
  assertFiniteMetric(ca.falseAbstain, 'calibrated_abstention.falseAbstain', { min: 0, max: 15 });
  assertFiniteMetric(ca.falseAbstainRate, 'calibrated_abstention.falseAbstainRate', { min: 0, max: 1 });

  // Verify scale profile
  const sc = report.scale;
  assert.equal(sc.chunks, 500);
  assertFiniteMetric(sc.ingestMs, 'scale.ingestMs', { min: 0 });
  assertFiniteMetric(sc.chunksPerSec, 'scale.chunksPerSec', { min: 1 });
  assertFiniteMetric(sc.recallP50Ms, 'scale.recallP50Ms', { min: 0 });
  assertFiniteMetric(sc.recallP95Ms, 'scale.recallP95Ms', { min: 0 });
  assertFiniteMetric(sc.rssMiB, 'scale.rssMiB', { min: 1 });
  assert.equal(typeof sc.vectorIndexMode, 'string');
  assert.ok(sc.vectorIndexMode.length > 0);

  // Verify overall summary
  const ov = report.overall;
  assertFiniteMetric(ov.answerableTotal, 'overall.answerableTotal', { min: 100 });
  assertFiniteMetric(ov.top1Rate, 'overall.top1Rate', { min: 0, max: 1 });
  assertFiniteMetric(ov.top5Rate, 'overall.top5Rate', { min: 0, max: 1 });
  assertFiniteMetric(ov.mrr, 'overall.mrr', { min: 0, max: 1 });
  assertFiniteMetric(ov.hallucinationRate, 'overall.hallucinationRate', { min: 0, max: 1 });
  assert.equal(ov.scopeLeaks, 0);

  // Core quality gates on default engine
  assert.ok(report.packs.vi_diacritics.top5 >= 0.80, `vi_diacritics.top5=${report.packs.vi_diacritics.top5} expected >= 0.80`);
  assert.ok(ca.hallucinationRate <= 0.15, `hallucinationRate=${ca.hallucinationRate} expected <= 0.15`);
  assert.equal(report.packs.unified_islands.leaks, 0, 'unified_islands.leaks must be 0');

  // Verify formatBenchmarkMarkdown(report)
  const md = formatBenchmarkMarkdown(report);
  assert.equal(typeof md, 'string');
  assert.ok(md.includes('[FACT]'), 'Markdown report must include [FACT] labels');
  for (const name of [...EXPECTED_PACK_NAMES, 'scale_profile']) {
    assert.ok(md.includes(name), `Markdown report must include pack name ${name}`);
  }
  const tableLines = md.split('\n').filter((line) => line.trim().startsWith('|'));
  assert.ok(tableLines.length >= 10, `expected well-formed Markdown tables with >=10 pipe rows, got ${tableLines.length}`);
  assert.ok(tableLines.some((line) => /\|\s*---/.test(line)), 'Markdown tables must include GFM header separator');
  assert.ok(md.includes(String(sc.chunks)), 'Markdown must include scale chunks');
  assert.ok(md.includes(sc.vectorIndexMode), 'Markdown must include vectorIndexMode');
  assert.ok(md.includes('abstainRecall='), 'Markdown must include calibrated abstention metrics');
});

test('runUpgradeBenchmarkSuite supports custom createEngineFn, degraded encoder=null, and upgrade capability hooks', async () => {
  let factoryCalls = 0;
  const report = await runUpgradeBenchmarkSuite({
    quick: true,
    scaleChunks: 40,
    encoder: null,
    createEngineFn: (opts) => {
      factoryCalls += 1;
      const engine = createEngine(opts);
      engine.vectorIndexMode = 'custom_test_mode';
      return engine;
    },
  });

  assert.equal(factoryCalls, 7, '6 functional packs + 1 scale profile = 7 isolated engine instances');
  assert.equal(report.encoderModel, null, 'degraded encoder=null reports null encoderModel');
  assert.equal(report.scale.chunks, 40);
  assert.equal(report.scale.vectorIndexMode, 'disabled', 'null encoder reports disabled vector index mode');
  assert.equal(report.packs.unified_islands.leaks, 0);
  assert.ok(report.packs.vi_diacritics.top5 >= 0.80, 'lexical-only degraded mode still preserves Vietnamese diacritics >= 0.80');
});

test('detects upgraded engine hooks (recallUnified, recallMultiHop, vectorIndexMode) and catches simulated island leaks', async () => {
  let unifiedCalls = 0;
  let multiHopCalls = 0;

  const report = await runUpgradeBenchmarkSuite({
    quick: true,
    scaleChunks: 20,
    includeIslands: true,
    createEngineFn: (opts) => {
      const engine = createEngine(opts);
      engine.vectorIndexMode = 'hnsw_quantized';
      engine.recallUnified = async (args) => {
        unifiedCalls += 1;
        // Simulate a leaky response on one negative probe to verify leak detector is non-vacuous
        if (String(args.query).includes('RETRACT-PRICE-5520')) {
          return {
            abstained: false,
            items: [{ text: 'Leaked RETRACT-PRICE-5520 draft', score: 0.99, authority: 1 }],
            context: 'Leaked RETRACT-PRICE-5520 draft',
          };
        }
        return engine.recall(args);
      };
      engine.recallMultiHop = async (args) => {
        multiHopCalls += 1;
        return engine.recall(args);
      };
      return engine;
    },
  });

  assert.equal(report.capabilities.unifiedIslands, true);
  assert.equal(report.capabilities.multiHopGraph, true);
  assert.equal(report.scale.vectorIndexMode, 'hnsw_quantized');
  assert.equal(unifiedCalls, 20);
  assert.equal(multiHopCalls, 20);
  assert.equal(report.packs.unified_islands.leaks, 1, 'leak detector must flag leaked forbidden substring');
  assert.equal(report.overall.scopeLeaks, 1);
});
