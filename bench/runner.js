// Retrieval benchmark runner: DeepSea recall vs a BM25 baseline on the same documents and questions.
// A suite is { name, scopes: [{ scopeId, documents: [{ id, text }], questions: [{ id, category, question, gold: [docId], answerable }] }] }.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createEngine } from '../src/engine.js';
import { BM25 } from './bm25.js';

export const OWNER = 'bench-owner';
export const DEFAULT_KS = [1, 5, 10];

/** True when any of the first k ranked doc ids is a gold id. */
export function hitAt(ranked, gold, k) {
  const g = new Set(gold);
  return ranked.slice(0, k).some((id) => g.has(id));
}

/** 1/rank of the first gold id within the first k results, 0 when none. */
export function reciprocalRank(ranked, gold, k = 10) {
  const g = new Set(gold);
  const i = ranked.slice(0, k).findIndex((id) => g.has(id));
  return i < 0 ? 0 : 1 / (i + 1);
}

export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Keeps the first occurrence of each id. */
export function dedupe(ids) {
  const seen = new Set();
  return ids.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
}

const round = (x, d = 4) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);

/**
 * Aggregates per-question results ({ category, answerable, ranked, empty, abstained, ms }) into metrics.
 * Retrieval metrics (hit@k, MRR) are over answerable questions; correct-abstain is over unanswerable ones.
 */
export function summarize(results, ks = DEFAULT_KS) {
  const ans = results.filter((r) => r.answerable);
  const una = results.filter((r) => !r.answerable);
  const out = { questions: results.length, answerable: ans.length, unanswerable: una.length };
  for (const k of ks) out[`hit@${k}`] = ans.length ? round(ans.filter((r) => hitAt(r.ranked, r.gold, k)).length / ans.length) : null;
  out['mrr@10'] = ans.length ? round(ans.reduce((s, r) => s + reciprocalRank(r.ranked, r.gold, 10), 0) / ans.length) : null;
  out.abstainRateAnswerable = ans.length ? round(ans.filter((r) => r.empty).length / ans.length) : null;
  out.correctAbstainRate = una.length ? round(una.filter((r) => r.empty || r.abstained).length / una.length) : null;
  const ms = results.map((r) => r.ms).filter((x) => typeof x === 'number');
  out.p50Ms = round(percentile(ms, 50), 2);
  out.p95Ms = round(percentile(ms, 95), 2);
  return out;
}

export function byCategory(results, ks = DEFAULT_KS) {
  const cats = {};
  for (const r of results) (cats[r.category] ||= []).push(r);
  return Object.fromEntries(Object.entries(cats).sort(([a], [b]) => a.localeCompare(b)).map(([c, rs]) => [c, summarize(rs, ks)]));
}

async function drainAll(engine) {
  let r;
  do r = await engine.drainQueue({ batch: 200 }); while (r.processed > 0);
}

/**
 * Runs one suite through a fresh temporary DeepSea database (random key, owner principal) and through BM25.
 * Returns { suite, systems: { deepsea, bm25 } } with overall and per-category metrics.
 */
export async function runSuite(suite, { ks = DEFAULT_KS, recallLimit = 10, encoder = undefined, rerank = undefined, log = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deepsea-bench-'));
  const docCount = suite.scopes.reduce((s, sc) => s + sc.documents.length, 0);
  const engine = createEngine({
    dbPath: join(dir, 'bench.db'),
    encryptionKey: randomBytes(32).toString('hex'),
    owners: [OWNER],
    ...(encoder !== undefined ? { encoder } : {}),
    ...(rerank ? { rerank } : {}),
    maxPendingJobs: Math.max(10_000, docCount * 4 + 100),
  });
  const ds = [];
  const bm = [];
  const ingest = { deepseaMs: 0, bm25Ms: 0, documents: docCount, rejected: 0, rejectedCodes: {} };
  try {
    for (const scope of suite.scopes) {
      const t0 = performance.now();
      for (const doc of scope.documents) {
        try {
          engine.ingestSource({ scopeId: scope.scopeId, principalId: OWNER, sourceId: doc.id, content: doc.text });
        } catch (err) {
          ingest.rejected += 1;
          const c = String(err?.code || err?.message || 'error');
          ingest.rejectedCodes[c] = (ingest.rejectedCodes[c] || 0) + 1;
        }
      }
      await drainAll(engine);
      ingest.deepseaMs += performance.now() - t0;

      const t1 = performance.now();
      const index = new BM25();
      for (const doc of scope.documents) index.add(doc.id, doc.text);
      ingest.bm25Ms += performance.now() - t1;

      for (const q of scope.questions) {
        const base = { id: q.id, category: q.category, answerable: q.answerable, gold: q.gold };
        let s = performance.now();
        const res = await engine.recall({ scopeId: scope.scopeId, principalId: OWNER, query: q.question, limit: recallLimit });
        const dsMs = performance.now() - s;
        const items = res.items || [];
        ds.push({ ...base, ms: dsMs, empty: items.length === 0, abstained: Boolean(res.abstained),
          ranked: dedupe(items.map((it) => it.source?.sourceId).filter(Boolean)).slice(0, 10) });

        s = performance.now();
        const hits = index.search(q.question, 10);
        const bmMs = performance.now() - s;
        bm.push({ ...base, ms: bmMs, empty: hits.length === 0, abstained: false, ranked: hits.map((h) => h.id) });
      }
      log(`${suite.name}: scope ${scope.scopeId} done (${scope.documents.length} docs, ${scope.questions.length} questions)`);
    }
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
  ingest.deepseaMs = round(ingest.deepseaMs, 1);
  ingest.bm25Ms = round(ingest.bm25Ms, 1);
  return {
    suite: suite.name,
    notes: suite.notes || [],
    ingest,
    systems: {
      deepsea: { overall: summarize(ds, ks), byCategory: byCategory(ds, ks) },
      bm25: { overall: summarize(bm, ks), byCategory: byCategory(bm, ks) },
    },
    perQuestion: { deepsea: ds, bm25: bm },
  };
}

/** Converts the committed vi-sme fixture into a single-scope suite. */
export function viSuiteFromFixture(fx, { limit } = {}) {
  let questions = fx.questions.map((q) => ({ ...q, answerable: q.category !== 'unanswerable' }));
  if (limit) questions = questions.slice(0, limit);
  return { name: fx.name, scopes: [{ scopeId: 'vi-sme', documents: fx.documents, questions }] };
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const num = (x, d = 3) => (x === null ? 'n/a' : x.toFixed(d));

/** Markdown tables for one suite result. */
export function toMarkdown(result, ks = DEFAULT_KS) {
  const head = ['System', ...ks.map((k) => `hit@${k}`), 'MRR@10', 'abstain (ans.)', 'correct abstain (unans.)', 'p50 ms', 'p95 ms'];
  const row = (name, m) => [name, ...ks.map((k) => pct(m[`hit@${k}`])), num(m['mrr@10']), pct(m.abstainRateAnswerable), pct(m.correctAbstainRate), num(m.p50Ms, 1), num(m.p95Ms, 1)];
  const table = (rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
  const lines = [`### ${result.suite}`, '',
    `Documents: ${result.ingest.documents} (DeepSea rejected at ingest: ${result.ingest.rejected}${result.ingest.rejected ? ` ${JSON.stringify(result.ingest.rejectedCodes)}` : ''}); ` +
    `ingest+index DeepSea ${(result.ingest.deepseaMs / 1000).toFixed(1)} s, BM25 ${(result.ingest.bm25Ms / 1000).toFixed(2)} s; ` +
    `questions: ${result.systems.deepsea.overall.answerable} answerable, ${result.systems.deepsea.overall.unanswerable} unanswerable.`, '',
    ...(result.notes?.length ? [...result.notes.map((n) => `Note: ${n}.`), ''] : []),
    table([row('DeepSea', result.systems.deepsea.overall), row('BM25', result.systems.bm25.overall)]), '', '**By category**', ''];
  const cats = Object.keys(result.systems.deepsea.byCategory);
  const rows = [];
  for (const c of cats) {
    rows.push(row(`${c} / DeepSea (n=${result.systems.deepsea.byCategory[c].questions})`, result.systems.deepsea.byCategory[c]));
    rows.push(row(`${c} / BM25`, result.systems.bm25.byCategory[c]));
  }
  lines.push(table(rows), '');
  return lines.join('\n');
}
