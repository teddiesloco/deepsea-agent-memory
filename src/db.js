// DB layer: SQLite (node:sqlite), WAL, foreign keys on, migrations inside a single transaction.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ISLAND_SCHEMA_SQL } from './features/unified_recall.js';
import { GRAPH_SCHEMA_SQL } from './features/graph.js';
import { REFLECT_SCHEMA_SQL } from './features/reflect.js';
import { DISTILLER_SCHEMA_SQL } from './features/distiller.js';
import { EPISODIC_SCHEMA_SQL } from './features/episodic.js';
import { KG_VERSION_SCHEMA_SQL } from './features/kg_versioning.js';
import { DECISION_POLICY_SCHEMA_SQL } from './features/decision_policy.js';
import { EMBEDDING_CACHE_SCHEMA_SQL } from './embedding_router.js';
import { migrateLegacyTables } from './legacy_compat.js';

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scopes (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL UNIQUE, label TEXT NOT NULL, retention_days INTEGER,
  policy TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scope_grants (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('r','rw','admin')),
  granted_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, principal_id));
CREATE TABLE IF NOT EXISTS scope_revocations (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_id TEXT NOT NULL, revoked_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scope_policies (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL UNIQUE, policy TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scope_data_versions (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
  content_hash TEXT NOT NULL, trust_level INTEGER NOT NULL DEFAULT 2, channel_type TEXT, meta_cipher TEXT, created_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retracted_at INTEGER, UNIQUE (scope_id, source_id));
CREATE INDEX IF NOT EXISTS sources_keyset ON sources (scope_id, updated_at DESC, source_id ASC);
CREATE TABLE IF NOT EXISTS source_history (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
  content_hash TEXT, principal_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS source_hashes (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL, content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, source_id, revision, content_hash));
CREATE TABLE IF NOT EXISTS source_chunks (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL, layer TEXT NOT NULL CHECK (layer IN ('L0','L1','L2')),
  ordinal INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, text_cipher TEXT NOT NULL, record_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retracted_at INTEGER);
CREATE INDEX IF NOT EXISTS source_chunks_src ON source_chunks (scope_id, source_id, revision);
CREATE TABLE IF NOT EXISTS source_trust (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, trust_level INTEGER NOT NULL, set_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, source_id));
CREATE TABLE IF NOT EXISTS digest_sources (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, digest_id TEXT NOT NULL, source_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS memory_records (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  text_cipher TEXT NOT NULL, text_hash TEXT NOT NULL, token_count INTEGER NOT NULL, event_date INTEGER, trust_level INTEGER NOT NULL DEFAULT 2,
  channel_type TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, superseded_at INTEGER, retracted_at INTEGER);
CREATE INDEX IF NOT EXISTS memory_records_scope ON memory_records (scope_id, created_at);
-- Serves ORDER BY created_at, id with LIMIT (consolidation candidates) without sorting every record of the scope. Idempotent; reads the table once, no rewrite.
CREATE INDEX IF NOT EXISTS memory_records_scope_created_id ON memory_records (scope_id, created_at, id);
CREATE INDEX IF NOT EXISTS memory_records_src ON memory_records (scope_id, source_id);
CREATE TABLE IF NOT EXISTS vectors (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, record_id TEXT NOT NULL UNIQUE, model TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, invalid_at INTEGER);
CREATE INDEX IF NOT EXISTS vectors_scope ON vectors (scope_id, invalid_at);
CREATE INDEX IF NOT EXISTS vectors_scope_model ON vectors (scope_id, model, invalid_at);
CREATE TABLE IF NOT EXISTS ts_keys (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, record_id TEXT NOT NULL, key TEXT NOT NULL, exact INTEGER NOT NULL, tf INTEGER NOT NULL,
  dl INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ts_keys_lookup ON ts_keys (scope_id, key, tf DESC, dl, record_id);
CREATE INDEX IF NOT EXISTS ts_keys_record ON ts_keys (record_id);
CREATE TABLE IF NOT EXISTS entity_facts (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, record_id TEXT NOT NULL, entity_key TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS entity_facts_newest ON entity_facts (scope_id, entity_key, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS entity_facts_record ON entity_facts (record_id);
CREATE INDEX IF NOT EXISTS entity_facts_scope_rec ON entity_facts (scope_id, record_id, entity_key);
CREATE INDEX IF NOT EXISTS entity_facts_key_rec ON entity_facts (scope_id, entity_key, created_at DESC, record_id);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, subject_key TEXT NOT NULL, predicate_key TEXT NOT NULL, value_hash TEXT NOT NULL,
  payload_cipher TEXT NOT NULL, authority_rank INTEGER NOT NULL CHECK (authority_rank BETWEEN 1 AND 4),
  valid_from INTEGER, valid_until INTEGER, event_date INTEGER, status TEXT NOT NULL CHECK (status IN ('active','superseded','disputed','rejected')),
  superseded_by TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retracted_at INTEGER);
CREATE INDEX IF NOT EXISTS facts_key ON facts (scope_id, subject_key, predicate_key, status);

CREATE TABLE IF NOT EXISTS deepsea_lessons (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, lesson_id TEXT NOT NULL, branch TEXT NOT NULL CHECK (branch IN ('directive','preference','correction','context')),
  revision INTEGER NOT NULL, text_cipher TEXT NOT NULL, source_ids TEXT NOT NULL, is_current INTEGER NOT NULL DEFAULT 1,
  context_cipher TEXT, mistake_cipher TEXT, fix_cipher TEXT, reason_cipher TEXT, superseded_by TEXT,
  text_hash TEXT, auto_extracted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retracted_at INTEGER, UNIQUE (scope_id, lesson_id, revision));
CREATE INDEX IF NOT EXISTS deepsea_lessons_list ON deepsea_lessons (scope_id, is_current, retracted_at, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS deepsea_lessons_branch ON deepsea_lessons (scope_id, is_current, retracted_at, branch, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS lesson_outcomes (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, lesson_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('applied','improved','still_failing')),
  principal_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS lesson_outcomes_lesson ON lesson_outcomes (scope_id, lesson_id, created_at DESC);

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, group_id TEXT NOT NULL, channel_type TEXT NOT NULL CHECK (channel_type IN ('public','paid','private')),
  alias_cipher TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, group_id));
CREATE TABLE IF NOT EXISTS group_buffers (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, group_id TEXT NOT NULL, seq INTEGER NOT NULL, text_cipher TEXT NOT NULL, text_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS group_buffers_g ON group_buffers (scope_id, group_id, seq);
CREATE TABLE IF NOT EXISTS group_digests (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, group_id TEXT NOT NULL, cursor INTEGER NOT NULL, text_cipher TEXT NOT NULL, record_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS vault_nodes (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_id TEXT, label TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, branch_id));
CREATE TABLE IF NOT EXISTS vault_records (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, branch_id TEXT NOT NULL, text_cipher TEXT NOT NULL, text_hash TEXT NOT NULL, created_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
CREATE TABLE IF NOT EXISTS vault_branch_acl (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, branch_id TEXT NOT NULL, principal_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('r','rw')),
  granted_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, branch_id, principal_id));
CREATE TABLE IF NOT EXISTS vault_snapshots (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, branch_id TEXT NOT NULL, payload_cipher TEXT NOT NULL, reason TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS memory_queue (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL, payload_cipher TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','leased','done','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, last_error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_queue_due ON memory_queue (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS memory_queue_done_gc ON memory_queue (updated_at, id) WHERE status = 'done';
CREATE TABLE IF NOT EXISTS embedding_retry_queue (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL, payload_cipher TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','leased','done','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, last_error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS embedding_retry_queue_due ON embedding_retry_queue (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS embedding_retry_queue_done_gc ON embedding_retry_queue (updated_at, id) WHERE status = 'done';
CREATE TABLE IF NOT EXISTS sync_receipts (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE, target TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS encrypted_backups (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, payload_cipher TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS governance_audit (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_id TEXT, action TEXT NOT NULL, target TEXT, details TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS governance_audit_scope ON governance_audit (scope_id, created_at);
CREATE TABLE IF NOT EXISTS principal_status (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL DEFAULT '*', principal_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK (status IN ('active','suspended')),
  bounded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS quicknote_keys (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_id TEXT NOT NULL, key_hash TEXT NOT NULL, key_last4 TEXT NOT NULL,
  rotated_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, principal_id));
CREATE TABLE IF NOT EXISTS quicknote_confirmations (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_id TEXT NOT NULL, confirm_hash TEXT NOT NULL UNIQUE, key_hash TEXT NOT NULL,
  key_last4 TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS proposal_reviews (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, fact_id TEXT NOT NULL, choice TEXT NOT NULL, reviewer TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS access_tokens (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, principal_id TEXT NOT NULL, kind TEXT NOT NULL,
  issued_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS consolidation_batches (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('stored','indexed','promoted','degraded')),
  source_id TEXT, record_ids_json TEXT NOT NULL, summary_count INTEGER NOT NULL DEFAULT 0, verdict_counts_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (scope_id, digest));
CREATE INDEX IF NOT EXISTS consolidation_batches_scope ON consolidation_batches (scope_id, created_at DESC, id DESC);
-- Keyset resume point for consolidateScope: every live record older than created_at is already settled (consolidated or ineligible).
CREATE TABLE IF NOT EXISTS consolidation_cursor (scope_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export const FULL_SCHEMA = [
  SCHEMA,
  ISLAND_SCHEMA_SQL,
  GRAPH_SCHEMA_SQL,
  REFLECT_SCHEMA_SQL,
  DISTILLER_SCHEMA_SQL,
  EPISODIC_SCHEMA_SQL,
  KG_VERSION_SCHEMA_SQL,
  DECISION_POLICY_SCHEMA_SQL,
  EMBEDDING_CACHE_SCHEMA_SQL,
].join('\n');

export function openDatabase(path = ':memory:') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  const rawCache = Number(process.env.DEEPSEA_SQLITE_CACHE_KB || -32768);
  const cacheKb = Number.isFinite(rawCache) && rawCache !== 0 ? Math.trunc(rawCache) : -32768;
  const rawMmap = Number(process.env.DEEPSEA_SQLITE_MMAP_BYTES || 0);
  const mmapBytes = Number.isFinite(rawMmap) && rawMmap >= 0 ? Math.trunc(rawMmap) : 0;
  const rawBusy = Number(process.env.DEEPSEA_SQLITE_BUSY_TIMEOUT_MS || 5000);
  const busyMs = Number.isFinite(rawBusy) && rawBusy >= 100 ? Math.trunc(rawBusy) : 5000;
  db.exec(`PRAGMA busy_timeout = ${busyMs};`);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA journal_size_limit = 67108864; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA cache_size = ${cacheKb}; PRAGMA temp_store = MEMORY;${mmapBytes > 0 ? ` PRAGMA mmap_size = ${mmapBytes};` : ''}`);
  try {
    migrate(db);
  } catch (err) {
    db.close(); // a refused migration must not leave the file open
    throw err;
  }
  return db;
}

export function migrate(db) {
  tx(db, () => {
    migrateLegacyTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_island_keys_del;');
    db.exec(FULL_SCHEMA);
    db.exec(`
CREATE TABLE IF NOT EXISTS deepsea_sync_epochs (
  scope_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, domain)
);
CREATE TRIGGER IF NOT EXISTS trg_vec_upd AFTER UPDATE ON vectors BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'vec_invalidate', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_vec_del AFTER DELETE ON vectors BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'vec_invalidate', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_mrec_inv AFTER UPDATE OF retracted_at, superseded_at ON memory_records BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'vec_invalidate', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_mrec_del AFTER DELETE ON memory_records BEGIN
  INSERT INTO deepsea_sync_epochs (scope_id, domain, rev) VALUES (OLD.scope_id, 'vec_invalidate', 1)
    ON CONFLICT(scope_id, domain) DO UPDATE SET rev = rev + 1;
END;
`);
    const srcCols = db.prepare('PRAGMA table_info(sources)').all().map((c) => c.name);
    if (!srcCols.includes('channel_type')) db.exec('ALTER TABLE sources ADD COLUMN channel_type TEXT');
    const polCols = db.prepare('PRAGMA table_info(decision_policies)').all().map((c) => c.name);
    if (polCols.length && !polCols.includes('authority_rank')) {
      db.exec('ALTER TABLE decision_policies ADD COLUMN authority_rank INTEGER NOT NULL DEFAULT 2');
    }
    const pccCols = db.prepare('PRAGMA table_info(passive_channel_configs)').all().map((c) => c.name);
    if (pccCols.length && !pccCols.includes('channel_type')) {
      db.exec('ALTER TABLE passive_channel_configs ADD COLUMN channel_type TEXT');
    }
    const lessonCols = db.prepare('PRAGMA table_info(deepsea_lessons)').all().map((c) => c.name);
    if (lessonCols.length) {
      for (const [col, def] of [
        ['context_cipher', 'TEXT'],
        ['mistake_cipher', 'TEXT'],
        ['fix_cipher', 'TEXT'],
        ['reason_cipher', 'TEXT'],
        ['superseded_by', 'TEXT'],
        ['text_hash', 'TEXT'],
        ['auto_extracted', 'INTEGER NOT NULL DEFAULT 0'],
      ]) {
        if (!lessonCols.includes(col)) db.exec(`ALTER TABLE deepsea_lessons ADD COLUMN ${col} ${def}`);
      }
    }
    db.prepare(`INSERT INTO schema_meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO NOTHING`).run(String(SCHEMA_VERSION));
  });
}

/** Synchronous transaction; nested calls use SAVEPOINT. Supports post-commit hooks via afterCommit(). */
const depths = new WeakMap();
const commitStacks = new WeakMap();

export function afterCommit(db, fn) {
  if (typeof fn !== 'function') return;
  const depth = depths.get(db) || 0;
  if (depth === 0) {
    fn();
    return;
  }
  let stack = commitStacks.get(db);
  if (!stack || stack.length === 0) {
    stack = [[]];
    commitStacks.set(db, stack);
  }
  stack[stack.length - 1].push(fn);
}

export function tx(db, fn) {
  const depth = depths.get(db) || 0;
  const name = `sp${depth}`;
  if (depth === 0) db.exec('BEGIN IMMEDIATE');
  else db.exec(`SAVEPOINT ${name}`);
  depths.set(db, depth + 1);
  let stack = commitStacks.get(db);
  if (!stack) {
    stack = [];
    commitStacks.set(db, stack);
  }
  stack.push([]);
  let popped = false;
  try {
    const out = fn();
    const frame = stack.pop() || [];
    popped = true;
    depths.set(db, depth);
    if (depth === 0) {
      db.exec('COMMIT');
      for (const hook of frame) {
        try {
          hook();
        } catch {
          // post-commit side-effects must not fail an already committed transaction
        }
      }
    } else {
      db.exec(`RELEASE ${name}`);
      if (frame.length && stack.length > 0) {
        stack[stack.length - 1].push(...frame);
      }
    }
    return out;
  } catch (err) {
    if (!popped) stack.pop();
    depths.set(db, depth);
    if (depth === 0) db.exec('ROLLBACK');
    else db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    throw err;
  }
}

export const TABLES = Object.freeze([...new Set([...FULL_SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]))]);
