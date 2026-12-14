// Dedicated worker thread holding a single optional `pg` connection for synchronous DatabaseSync calls.
// Uses dynamic `import('pg')` so mvp/ keeps zero mandatory runtime dependencies.
import { workerData } from 'node:worker_threads';
import { redactPgUrl } from './pg_dialect.js';

const { signalBuf, port, pgUrl, pgModule = 'pg' } = workerData;
const signal = new Int32Array(signalBuf);

let client = null;

function reply(payload) {
  port.postMessage(payload);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0, 1);
}

function serializeError(err) {
  const safeMsg = String(err?.message || err || 'postgres error')
    .replace(/(:\/\/[^:/@\s]+:)[^@\s/]+(@)/g, '$1***$2');
  return {
    message: safeMsg,
    code: typeof err?.code === 'string' ? err.code : 'PG_ERROR',
    detail: typeof err?.detail === 'string' ? err.detail : undefined,
  };
}

async function ensureConnected() {
  if (client) return client;
  let mod;
  try {
    mod = await import(pgModule);
  } catch (err) {
    throw new Error(`PostgreSQL storage requires the optional "pg" driver (install with: npm install pg) [${err?.code || 'MODULE_NOT_FOUND'}]`);
  }
  const ClientCtor = mod?.Client || mod?.default?.Client;
  if (typeof ClientCtor !== 'function') {
    throw new Error('loaded pg module does not export Client');
  }
  const next = new ClientCtor({ connectionString: pgUrl });
  try {
    await next.connect();
  } catch (err) {
    throw new Error(`failed to connect to PostgreSQL (${redactPgUrl(pgUrl)}): ${err?.message || err}`);
  }
  client = next;
  return client;
}

port.on('message', async (req) => {
  try {
    if (req.op === 'connect') {
      await ensureConnected();
      reply({ ok: true });
      return;
    }
    if (req.op === 'close') {
      if (client) {
        const c = client;
        client = null;
        await c.end();
      }
      reply({ ok: true });
      port.close();
      return;
    }
    if (req.op === 'query') {
      const c = await ensureConnected();
      const res = await c.query(req.sql, req.params || []);
      const fields = Array.isArray(res?.fields)
        ? res.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }))
        : [];
      reply({
        ok: true,
        rows: Array.isArray(res?.rows) ? res.rows : [],
        rowCount: typeof res?.rowCount === 'number' ? res.rowCount : 0,
        fields,
      });
      return;
    }
    reply({ ok: false, error: { message: `unknown pg_worker op: ${req.op}`, code: 'INVALID_OP' } });
  } catch (err) {
    reply({ ok: false, error: serializeError(err) });
  }
});
