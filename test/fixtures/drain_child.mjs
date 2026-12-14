// Child process for the two-worker test: drains the shared queue in small batches and reports how many jobs it finished.
import { createEngine } from '../../src/engine.js';

const [dbPath, startAt] = process.argv.slice(2);
const engine = createEngine({ dbPath, encryptionKey: process.env.TEST_KEY, owners: ['owner'], leaseMs: 60_000 });
const pending = () => engine.db.prepare("SELECT COUNT(*) AS n FROM embedding_retry_queue WHERE status IN ('pending','leased')").get().n;
while (Date.now() < Number(startAt)) await new Promise((r) => setTimeout(r, 2));
let processed = 0;
for (let idle = 0; idle < 200;) {
  const out = await engine.drainQueue({ batch: 3 });
  processed += out.processed;
  if (out.processed) { idle = 0; continue; }
  if (pending() === 0) break;
  idle += 1;
  await new Promise((r) => setTimeout(r, 10));
}
process.stdout.write(`${JSON.stringify({ processed })}\n`);
engine.close();
