// DeepSea Memory
// Scope overview & operational metrics for DeepSea Studio (never exposes raw text, secrets or data from other scopes).

function hasTable(db, tableName) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function tableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
}

function countMentalModels(db, scopeId, deviceLocal) {
  if (!hasTable(db, 'mental_models')) return { active: 0, stale: 0 };
  const cols = tableColumns(db, 'mental_models');
  if (!cols.has('scope_id')) return { active: 0, stale: 0 };

  const conds = ['scope_id = ?'];
  if (cols.has('retracted_at')) conds.push('retracted_at IS NULL');
  if (cols.has('archived_at')) conds.push('archived_at IS NULL');
  if (!deviceLocal && cols.has('channel_type')) {
    conds.push("(channel_type IS NULL OR channel_type != 'private')");
  }

  const pick = ['status', 'stale', 'is_stale', 'stale_at'].filter((c) => cols.has(c));
  const selectExpr = pick.length ? pick.join(', ') : '1 AS _present';
  const rows = db.prepare(`SELECT ${selectExpr} FROM mental_models WHERE ${conds.join(' AND ')}`).all(scopeId);

  let active = 0;
  let stale = 0;
  for (const r of rows) {
    const status = typeof r.status === 'string' ? r.status.toLowerCase() : null;
    if (status === 'retracted' || status === 'archived' || status === 'deleted' || status === 'invalidated') continue;
    const isStale = status === 'stale'
      || Boolean(r.stale)
      || Boolean(r.is_stale)
      || (r.stale_at !== undefined && r.stale_at !== null);
    if (isStale) stale += 1;
    else active += 1;
  }
  return { active, stale };
}

function countGraphEdges(db, scopeId, deviceLocal) {
  if (!hasTable(db, 'entity_edges')) return { edges: 0, byRelation: {} };
  const cols = tableColumns(db, 'entity_edges');
  if (!cols.has('scope_id')) return { edges: 0, byRelation: {} };

  const relCol = ['relation', 'relation_type', 'kind', 'predicate'].find((c) => cols.has(c)) || null;
  const conds = ['e.scope_id = ?'];
  if (cols.has('retracted_at')) conds.push('e.retracted_at IS NULL');
  if (cols.has('superseded_at')) conds.push('e.superseded_at IS NULL');
  if (!deviceLocal && cols.has('channel_type')) {
    conds.push("(e.channel_type IS NULL OR e.channel_type != 'private')");
  }
  if (cols.has('source_id')) {
    conds.push(`NOT EXISTS (
      SELECT 1 FROM sources s
      WHERE s.scope_id = e.scope_id AND s.source_id = e.source_id
        AND (s.retracted_at IS NOT NULL${deviceLocal ? '' : " OR s.channel_type = 'private'"})
    )`);
  }
  if (cols.has('record_id')) {
    conds.push(`NOT EXISTS (
      SELECT 1 FROM memory_records m
      LEFT JOIN sources s ON s.scope_id = m.scope_id AND s.source_id = m.source_id
      WHERE m.scope_id = e.scope_id AND m.id = e.record_id
        AND (m.retracted_at IS NOT NULL OR m.superseded_at IS NOT NULL OR s.retracted_at IS NOT NULL${deviceLocal ? '' : " OR m.channel_type = 'private' OR s.channel_type = 'private'"})
    )`);
  }

  if (!relCol) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM entity_edges e WHERE ${conds.join(' AND ')}`).get(scopeId);
    return { edges: row?.n || 0, byRelation: {} };
  }

  const rows = db.prepare(`SELECT COALESCE(e.${relCol}, 'unknown') AS rel, COUNT(*) AS n
    FROM entity_edges e WHERE ${conds.join(' AND ')} GROUP BY e.${relCol}`).all(scopeId);
  const byRelation = {};
  let edges = 0;
  for (const r of rows) {
    const key = String(r.rel || 'unknown');
    byRelation[key] = r.n;
    edges += r.n;
  }
  return { edges, byRelation };
}

function countIslandKeys(db, scopeId, deviceLocal) {
  if (!hasTable(db, 'island_keys')) return 0;
  const cols = tableColumns(db, 'island_keys');
  if (!cols.has('scope_id')) return 0;

  const conds = ['scope_id = ?'];
  if (cols.has('retracted_at')) conds.push('retracted_at IS NULL');
  if (!deviceLocal && cols.has('channel_type')) {
    conds.push("(channel_type IS NULL OR channel_type != 'private')");
  }
  const row = db.prepare(`SELECT COUNT(*) AS n FROM island_keys WHERE ${conds.join(' AND ')}`).get(scopeId);
  return row?.n || 0;
}

function readVectorIndexTelemetry(engine, scopeId) {
  const model = engine.encoder?.model || null;
  if (!model || !engine.vectorCache) return { mode: 'unloaded', count: 0 };
  const cached = engine.vectorCache.get(`${scopeId}\0${model}`);
  if (!cached) return { mode: 'unloaded', count: 0 };

  const stats = typeof cached.stats === 'function' ? cached.stats() : null;
  const mode = String(stats?.mode || cached.mode || cached.ann?.mode || cached.indexType || 'exact');
  const count = typeof stats?.count === 'number'
    ? stats.count
    : (typeof cached.count === 'number'
      ? cached.count
      : (Array.isArray(cached.ids) ? cached.ids.length : 0));

  let bytes = 0;
  if (typeof stats?.bytes === 'number') bytes = stats.bytes;
  else if (typeof cached.bytes === 'number') bytes = cached.bytes;
  else if (typeof cached.byteLength === 'number') bytes = cached.byteLength;
  else {
    bytes = (cached.matrix?.byteLength || 0)
      + (cached.quantized?.byteLength || 0)
      + (cached.codes?.byteLength || 0);
  }

  return {
    mode,
    count,
    bytes,
    dim: Number(stats?.dim ?? cached.dim ?? 0),
    model: String(stats?.model || cached.model || model),
  };
}

export const studioUpgradeMethods = {
  /**
   * Aggregates non-sensitive operational metrics for a scope in DeepSea Studio.
   * Checks ACL(principalId, scopeId, 'r') first, strictly filters private channels when !deviceLocal,
   * checks Vault branch permission via branchMode and safely handles optional extension tables.
   */
  studioOverview({ scopeId, principalId, deviceLocal = false } = {}) {
    this.acl(principalId, scopeId, 'r');

    // 1. Active sources (excluding retracted and excluding private channels when !deviceLocal)
    const sourceSql = deviceLocal
      ? 'SELECT COUNT(*) AS n FROM sources s WHERE s.scope_id = ? AND s.retracted_at IS NULL'
      : `SELECT COUNT(*) AS n FROM sources s
         WHERE s.scope_id = ? AND s.retracted_at IS NULL
           AND (s.channel_type IS NULL OR s.channel_type != 'private')
           AND NOT EXISTS (
             SELECT 1 FROM memory_records m
             WHERE m.scope_id = s.scope_id AND m.source_id = s.source_id
               AND m.revision = s.revision AND m.retracted_at IS NULL AND m.superseded_at IS NULL
               AND m.channel_type = 'private'
           )`;
    const sources = this.db.prepare(sourceSql).get(scopeId)?.n || 0;

    // 2. Active memory records (excluding retracted, superseded and private channels when !deviceLocal)
    const recordSql = deviceLocal
      ? 'SELECT COUNT(*) AS n FROM memory_records m WHERE m.scope_id = ? AND m.retracted_at IS NULL AND m.superseded_at IS NULL'
      : `SELECT COUNT(*) AS n FROM memory_records m
         WHERE m.scope_id = ? AND m.retracted_at IS NULL AND m.superseded_at IS NULL
           AND (m.channel_type IS NULL OR m.channel_type != 'private')
           AND NOT EXISTS (
             SELECT 1 FROM sources s
             WHERE s.scope_id = m.scope_id AND s.source_id = m.source_id AND s.channel_type = 'private'
           )`;
    const records = this.db.prepare(recordSql).get(scopeId)?.n || 0;

    // 3. Verified facts by status
    const facts = { active: 0, disputed: 0, superseded: 0 };
    const factRows = this.db.prepare(`SELECT status, COUNT(*) AS n FROM facts
      WHERE scope_id = ? AND retracted_at IS NULL AND status IN ('active', 'disputed', 'superseded')
      GROUP BY status`).all(scopeId);
    for (const row of factRows) {
      if (row.status in facts) facts[row.status] = row.n;
    }

    // 4. Current lessons (with a live source, hiding lessons tied to private sources when !deviceLocal)
    const lessonPrivGuard = deviceLocal ? '' : `
        AND NOT EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je_priv
          CROSS JOIN sources s_priv ON s_priv.scope_id = l.scope_id AND s_priv.source_id = je_priv.value
          WHERE s_priv.channel_type = 'private'
        )`;
    const lessons = this.db.prepare(`SELECT COUNT(*) AS n FROM deepsea_lessons l
      WHERE l.scope_id = ? AND l.is_current = 1 AND l.retracted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM json_each(l.source_ids) je
          CROSS JOIN sources s ON s.scope_id = l.scope_id AND s.source_id = je.value AND s.retracted_at IS NULL
        )${lessonPrivGuard}`).get(scopeId)?.n || 0;

    // 5. Vault: counts only branches & records on branches where branchMode(principalId, scopeId, b) is truthy
    const vNodes = this.db.prepare('SELECT branch_id FROM vault_nodes WHERE scope_id = ?').all(scopeId);
    const vCounts = new Map(
      this.db.prepare('SELECT branch_id, COUNT(*) AS n FROM vault_records WHERE scope_id = ? AND archived_at IS NULL GROUP BY branch_id')
        .all(scopeId)
        .map((r) => [r.branch_id, r.n]),
    );
    let readableBranches = 0;
    let readableRecords = 0;
    for (const vn of vNodes) {
      if (!this.branchMode(principalId, scopeId, vn.branch_id)) continue;
      readableBranches += 1;
      readableRecords += vCounts.get(vn.branch_id) || 0;
    }
    const vault = {
      totalBranches: vNodes.length,
      readableBranches,
      readableRecords,
    };

    // 6. Optional extension tables (safe both standalone and after full integration)
    const mentalModels = countMentalModels(this.db, scopeId, deviceLocal);
    const graph = countGraphEdges(this.db, scopeId, deviceLocal);
    const islandKeys = countIslandKeys(this.db, scopeId, deviceLocal);

    // 7. ANN vector index, Reranker and Admission gate status
    const vectorIndex = readVectorIndexTelemetry(this, scopeId);
    const reranker = typeof this.rerankStatus === 'function'
      ? (this.rerankStatus({ scopeId, principalId }) || { state: 'unavailable' })
      : { state: 'unavailable' };
    const admission = typeof this.admissionStatus === 'function'
      ? (this.admissionStatus({ scopeId, principalId }) || { state: 'off' })
      : { state: 'off' };

    return {
      scopeId,
      sources,
      records,
      facts,
      lessons,
      vault,
      mentalModels,
      graph,
      islandKeys,
      vectorIndex,
      reranker,
      admission,
    };
  },
};
