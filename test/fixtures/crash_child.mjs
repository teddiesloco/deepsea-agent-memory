// Child process for the crash test: commits then kills itself before it can ack.
import { createEngine } from '../../src/engine.js';

const [dbPath, mode, countArg] = process.argv.slice(2);
const engine = createEngine({ dbPath, encryptionKey: process.env.TEST_KEY, owners: ['owner'], leaseMs: 60_000 });
engine.ensureScope('acme');
if (mode === 'ingest') {
  const count = Number(countArg);
  for (let i = 0; i < count; i += 1) {
    engine.ingestSource({ scopeId: 'acme', principalId: 'owner', sourceId: `crash-${i}`, content: `Phiếu nhập kho số ${i} ghi nhận ${i + 3} bao gạo.` });
    if (i === count - 1) process.kill(process.pid, 'SIGKILL'); // committed, not yet acked
    process.stdout.write(`ACK crash-${i}\n`);
  }
} else if (mode === 'lease') {
  const jobs = engine.leaseJobs('embedding_retry_queue', { batch: 100 });
  process.stdout.write(`LEASED ${jobs.length}\n`, () => process.kill(process.pid, 'SIGKILL'));
}
