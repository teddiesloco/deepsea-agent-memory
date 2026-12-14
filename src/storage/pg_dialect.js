// Deterministic SQLite-to-PostgreSQL SQL dialect translator for the DeepSea Memory core.
// Zero runtime dependencies; handles bind parameters, json_each, PRAGMA, sqlite_master, rowid, and URL redaction.

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SQL_CLAUSE_KEYWORDS = new Set([
  'WHERE', 'ON', 'JOIN', 'CROSS', 'INNER', 'LEFT', 'RIGHT', 'FULL',
  'ORDER', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'AND', 'OR',
]);

/** Redacts userinfo password from a PostgreSQL connection string before logging or throwing errors. */
export function redactPgUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return s.replace(/(:\/\/[^:/@\s]+:)[^@\s/]+(@)/g, '$1***$2');
  }
}

/**
 * Rewrites top-level `?` bind parameters into PostgreSQL `$1, $2, ...`,
 * never touching `?` inside single-quoted string literals, double-quoted identifiers, or SQL comments.
 */
export function rewriteBindParams(sql) {
  const src = String(sql ?? '');
  let out = '';
  let idx = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (next === "'") {
          out += next;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += next;
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === '?') {
      idx += 1;
      out += `$${idx}`;
      continue;
    }
    out += ch;
  }

  return { sql: out, paramCount: idx };
}

/**
 * Translates a single SQLite SQL statement prepared by `mvp/src/` into PostgreSQL SQL plus metadata.
 *
 * Returns:
 * - `{ kind: 'pragma_noop', sql: '' }` for SQLite-only PRAGMAs (WAL, busy_timeout, cache_size, etc.)
 * - `{ kind: 'pragma_table_info', table, sql }` for `PRAGMA table_info(tbl)`
 * - `{ kind: 'tx', sql }` for `BEGIN [IMMEDIATE]`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`
 * - `{ kind: 'query', sql, returnsRid, paramCount }` for standard queries & DML
 */
export function translateSqliteToPostgres(rawSql) {
  const trimmed = String(rawSql ?? '').trim();
  if (!trimmed) return { kind: 'pragma_noop', sql: '', paramCount: 0, returnsRid: false };

  // 1. PRAGMA handling
  const pragmaInfo = /^PRAGMA\s+table_info\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?$/i.exec(trimmed);
  if (pragmaInfo) {
    const table = pragmaInfo[1];
    if (!SAFE_IDENT_RE.test(table)) throw new Error(`unsafe table identifier: ${table}`);
    return {
      kind: 'pragma_table_info',
      table,
      sql: `SELECT column_name AS name, data_type AS type, CASE WHEN is_nullable = 'NO' THEN 1 ELSE 0 END AS notnull, column_default AS dflt_value, 0 AS pk FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' ORDER BY ordinal_position`,
      paramCount: 0,
      returnsRid: false,
    };
  }
  if (/^PRAGMA\b/i.test(trimmed)) {
    return { kind: 'pragma_noop', sql: '', paramCount: 0, returnsRid: false };
  }

  // 2. Transaction control
  if (/^BEGIN(?:\s+(?:IMMEDIATE|DEFERRED|EXCLUSIVE))?\s*;?$/i.test(trimmed)) {
    return { kind: 'tx', sql: 'BEGIN', paramCount: 0, returnsRid: false };
  }
  if (/^(?:COMMIT|ROLLBACK(?:\s+TO(?:\s+SAVEPOINT)?\s+\w+)?|SAVEPOINT\s+\w+|RELEASE(?:\s+SAVEPOINT)?\s+\w+)\s*;?$/i.test(trimmed)) {
    return { kind: 'tx', sql: trimmed.replace(/;$/, ''), paramCount: 0, returnsRid: false };
  }

  let sql = trimmed;

  // 3. INSERT OR IGNORE -> INSERT ... ON CONFLICT DO NOTHING
  if (/^INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(sql)) {
    sql = sql.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(sql)) {
      sql = `${sql.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING`;
    }
  }

  // 4. sqlite_master introspection -> information_schema.tables / pg_indexes
  if (/\bsqlite_master\b/i.test(sql)) {
    sql = sql
      .replace(
        /SELECT\s+1\s+FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'\s+AND\s+name\s*=\s*(\?|'[^']+')/gi,
        "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1",
      )
      .replace(
        /SELECT\s+name\s+FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'\s+AND\s+name\s*=\s*(\?|'[^']+')/gi,
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name = $1",
      )
      .replace(
        /SELECT\s+name\s+FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'\s+AND\s+name\s+NOT\s+LIKE\s+'sqlite_%'/gi,
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name NOT LIKE 'pg_%'",
      )
      .replace(
        /SELECT\s+name\s+FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'/gi,
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
      )
      .replace(
        /SELECT\s+name\s+FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'index'\s+AND\s+tbl_name\s*=\s*(\?|'[^']+')(\s+ORDER\s+BY\s+name)?/gi,
        (_m, tbl, orderBy) => `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ${tbl}${orderBy ? ' ORDER BY indexname' : ''}`,
      )
      .replace(
        /SELECT\s+type\s+FROM\s+sqlite_master\s+WHERE\s+name\s*=\s*(\?|'[^']+')/gi,
        "SELECT CASE table_type WHEN 'VIEW' THEN 'view' ELSE 'table' END AS type FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1",
      );
  }

  // 4b. Strip SQLite-only index hints (`INDEXED BY <idx>` / `NOT INDEXED`).
  sql = sql.replace(/\s+(?:INDEXED\s+BY\s+[A-Za-z_][A-Za-z0-9_]*|NOT\s+INDEXED)\b/gi, '');

  // 5. Comma-joined `json_each` before explicit JOINs has lower precedence in PostgreSQL -> promote to CROSS JOIN.
  sql = sql.replace(/,\s*(json_each\()/gi, ' CROSS JOIN $1');

  // 5b. json_each(expr) [[AS] alias] -> safe jsonb_array_elements_text(...) AS alias(value)
  const jsonEachAliases = [];
  sql = sql.replace(
    /\bjson_each\(\s*([^)]+?)\s*\)(?:(\s+AS)?\s+([A-Za-z_][A-Za-z0-9_]*))?/gi,
    (_m, expr, hasAs, maybeAlias) => {
      const safeJson = `CAST(CASE WHEN left(btrim(COALESCE(${expr}, '')), 1) = '[' THEN ${expr} ELSE '[]' END AS jsonb)`;
      if (maybeAlias && (hasAs || !SQL_CLAUSE_KEYWORDS.has(maybeAlias.toUpperCase()))) {
        jsonEachAliases.push(maybeAlias);
        return `jsonb_array_elements_text(${safeJson}) AS ${maybeAlias}(value)`;
      }
      jsonEachAliases.push('_je');
      return `jsonb_array_elements_text(${safeJson}) AS _je(value)${maybeAlias ? ` ${maybeAlias}` : ''}`;
    },
  );

  // 5c. PostgreSQL enforces strict GROUP BY on unaggregated set-returning function columns (e.g. `je.value AS ...`).
  if (jsonEachAliases.length && /\bGROUP\s+BY\b/i.test(sql)) {
    for (const alias of jsonEachAliases) {
      const bareRef = new RegExp(`(?<!MIN\\(|MAX\\()\\b${alias}\\.value\\s+AS\\s+([A-Za-z_][A-Za-z0-9_]*)\\b`, 'gi');
      sql = sql.replace(bareRef, `MIN(${alias}.value) AS $1`);
    }
  }

  // 5d. SQLite allows `CROSS JOIN tbl alias ON ...` as a join-order hint; PostgreSQL requires `INNER JOIN`.
  sql = sql.replace(
    /\bCROSS\s+JOIN\s+([A-Za-z_][A-Za-z0-9_]*(?:\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*)?)\s+ON\b/gi,
    'INNER JOIN $1 ON',
  );

  // 6. json_valid(expr) -> structural non-empty JSON object/array check
  sql = sql.replace(
    /\bjson_valid\(\s*([^)]+?)\s*\)/gi,
    "($1 IS NOT NULL AND left(btrim($1), 1) IN ('{', '['))",
  );

  // 6b. SQLite 2-arg scalar MAX(a, b) / MIN(a, b) -> PostgreSQL GREATEST(a, b) / LEAST(a, b),
  // qualifying bare target table column inside INSERT INTO <tbl> ... ON CONFLICT ... DO UPDATE.
  const insertTblMatch = /^INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(sql);
  const insertTbl = insertTblMatch ? insertTblMatch[1] : null;
  if (/\b(?:MAX|MIN)\s*\([^()]+,[^()]+\)/i.test(sql)) {
    sql = sql.replace(
      /\b(MAX|MIN)\s*\(\s*([^(),]+?)\s*,\s*([^(),]+?)\s*\)/gi,
      (_m, fn, a, b) => {
        const pgFn = fn.toUpperCase() === 'MAX' ? 'GREATEST' : 'LEAST';
        let leftArg = a.trim();
        let rightArg = b.trim();
        if (insertTbl && /\bON\s+CONFLICT\b/i.test(sql)) {
          if (SAFE_IDENT_RE.test(leftArg)) leftArg = `${insertTbl}.${leftArg}`;
          if (SAFE_IDENT_RE.test(rightArg)) rightArg = `${insertTbl}.${rightArg}`;
        }
        return `${pgFn}(${leftArg}, ${rightArg})`;
      },
    );
  }

  // 7. SQLite implicit `rowid` -> explicit `rid` column on ROWID_TABLES
  sql = sql.replace(/\browid\b/gi, 'rid');

  // 7b. Quote camelCase column aliases (`AS sourceId` -> `AS "sourceId"`) so PostgreSQL does not fold them to lowercase.
  sql = sql.replace(
    /\bAS\s+([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g,
    'AS "$1"',
  );

  // 8. Auto-append `RETURNING rid` on INSERT INTO ROWID_TABLES so run().lastInsertRowid matches SQLite
  let returnsRid = false;
  if (/^INSERT\s+INTO\s+(?:memory_records|vectors|entity_facts|entity_edges)\b/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
    sql = `${sql.replace(/;\s*$/, '')} RETURNING rid`;
    returnsRid = true;
  }

  // 9. Rewrite `?` bind parameters into `$1..$N` (skipping quoted literals and comments)
  const { sql: pgSql, paramCount } = rewriteBindParams(sql);
  return { kind: 'query', sql: pgSql, paramCount, returnsRid };
}
