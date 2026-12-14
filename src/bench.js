// Recall benchmark: ingest N synthetic chunks into one scope, embed vectors, measure p50/p95 over warm queries.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createEngine } from './engine.js';

const NAMES = ['Lan', 'Minh', 'Hùng', 'Thảo', 'Quân', 'Hoa', 'Tuấn', 'Mai', 'Phúc', 'Ngọc'];
const ITEMS = ['thùng nước mắm', 'bao gạo', 'két bia', 'hộp bánh', 'can dầu', 'thùng sữa', 'bao đường', 'kiện vải'];
const PLACES = ['kho Hà Nội', 'kho Đà Nẵng', 'kho Cần Thơ', 'cửa hàng quận 3', 'đại lý Hải Phòng'];
const VERBS = ['chốt đơn', 'giao', 'nhập', 'trả lại', 'đặt thêm', 'kiểm kê'];

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function syntheticSentence(r, i) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  return `Chị ${pick(NAMES)} ${pick(VERBS)} ${1 + Math.floor(r() * 90)} ${pick(ITEMS)} tại ${pick(PLACES)}, mã phiếu PX${String(i).padStart(6, '0')}.`;
}

export const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];

export async function runRecallBench({ queries = 200, concurrency = 8, chunks = 2000, seed = 7 } = {}) {
  const engine = createEngine({ encryptionKey: randomBytes(32).toString('hex'), owners: ['bench'], maxPendingJobs: chunks + 10 });
  const scopeId = 'bench';
  engine.ensureScope(scopeId);
  const r = rng(seed);
  const t0 = performance.now();
  const per = 50;
  for (let i = 0; i < chunks; i += per) {
    const lines = [];
    for (let j = i; j < Math.min(chunks, i + per); j += 1) lines.push(syntheticSentence(r, j));
    engine.ingestSource({ scopeId, principalId: 'bench', sourceId: `bench-${i}`, kind: 'bench', content: lines.join('\n\n'), extractLessons: false });
  }
  const ingestMs = performance.now() - t0;
  let drained;
  do drained = await engine.drainQueue({ scopeId, batch: 200 }); while (drained.processed > 0);
  const qs = [];
  for (let i = 0; i < queries; i += 1) qs.push(`${VERBS[i % VERBS.length]} ${ITEMS[i % ITEMS.length]} của ${NAMES[i % NAMES.length]} ở ${PLACES[i % PLACES.length]}`);
  for (const q of qs.slice(0, Math.min(10, qs.length))) await engine.recall({ scopeId, principalId: 'bench', query: q, budget: 'mid' });
  const lat = [];
  let next = 0;
  async function worker() {
    while (next < qs.length) {
      const q = qs[next++];
      const s = performance.now();
      await engine.recall({ scopeId, principalId: 'bench', query: q, budget: 'mid' });
      lat.push(performance.now() - s);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, qs.length) }, worker));
  lat.sort((a, b) => a - b);
  const round = (x) => Math.round(x * 100) / 100;
  const out = {
    chunks, queries, concurrency,
    ingestMs: round(ingestMs),
    p50Ms: round(percentile(lat, 50)),
    p95Ms: round(percentile(lat, 95)),
    maxMs: round(lat[lat.length - 1]),
    rssMiB: round(process.memoryUsage().rss / 1048576),
    encoder: engine.encoder?.model ?? null,
  };
  engine.close();
  return out;
}
