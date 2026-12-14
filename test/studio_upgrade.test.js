// Tests for DeepSea Studio Intelligence Panel & Scope Overview Telemetry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeEngine, caught, code } from './helpers.js';
import { studioUpgradeMethods } from '../src/features/studio_upgrade.js';
import {
  createInspector,
  renderOverviewCards,
  renderReflectSafe,
  STUDIO_TESTIDS,
  STUDIO_UPGRADE_TESTIDS,
  TESTIDS,
} from '../web/inspector/app.js';

const HTML = readFileSync(fileURLToPath(new URL('../web/inspector/index.html', import.meta.url)), 'utf8');
const CSS = readFileSync(fileURLToPath(new URL('../web/inspector/styles.css', import.meta.url)), 'utf8');

function attachUpgrade(engine) {
  return Object.assign(engine, studioUpgradeMethods);
}

/** Minimal simulated DOM compatible with app.js (standalone for the Studio test suite). */
class MiniEl {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.children = [];
    this.listeners = {};
    this.textContent = '';
    this.value = attrs.value ?? '';
    this.disabled = 'disabled' in attrs;
    this.hidden = 'hidden' in attrs;
    this.classList = {
      set: new Set((attrs.class || '').split(/\s+/).filter(Boolean)),
      toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    };
    this.parent = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn({ preventDefault() { return false; } }); }
  append(...kids) { for (const k of kids) { k.parent = this; this.children.push(k); } }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  focus() { this.focused = true; }
  textTree() {
    return [this.textContent, ...this.children.map((c) => c.textTree())].filter(Boolean).join(' ');
  }
  findAll(pred, acc = []) {
    if (pred(this)) acc.push(this);
    for (const c of this.children) c.findAll(pred, acc);
    return acc;
  }
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function parseMiniDom(html) {
  const byId = new Map();
  const all = [];
  const root = new MiniEl('document');
  const stack = [root];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*(\/?)>/g)) {
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const selfClose = m[4] === '/' || VOID_TAGS.has(tag);
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = new MiniEl(tag, attrs);
    stack[stack.length - 1].append(el);
    all.push(el);
    if (attrs.id) byId.set(attrs.id, el);
    if (!selfClose) stack.push(el);
  }
  return {
    all,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new MiniEl(tag),
    byTestId: (tid) => all.find((e) => e.attrs['data-testid'] === tid),
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const path = url.replace(/^\/api\/deepsea/, '').split('?')[0];
    const handler = routes[path];
    const [status, body] = handler ? await handler(url, init) : [404, { code: 'NOT_FOUND', message: 'not found' }];
    return { ok: status < 400, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('studioOverview enforces ACL (401/403), isolates scopes, aggregates accurate counts, respects branchMode & hides private sources remotely', async () => {
  const e = attachUpgrade(makeEngine({
    owners: ['owner'],
    grants: {
      alpha: { alice: 'rw', reader: 'r' },
      beta: { bob: 'rw' },
    },
  }));

  try {
    // Missing principal -> 401 UNAUTHORIZED
    const err401 = await caught(() => e.studioOverview({ scopeId: 'alpha' }));
    assert.equal(err401.code, 'UNAUTHORIZED');

    // Unauthorized foreign scope -> 403 (E-deepsea-memory-js-004)
    const err403 = await caught(() => e.studioOverview({ scopeId: 'beta', principalId: 'alice' }));
    assert.equal(err403.code, code(4));

    // Populate alpha with normal, retracted, and private sources
    e.ingestSource({
      scopeId: 'alpha',
      principalId: 'alice',
      sourceId: 'src-pub-1',
      content: 'Gói Pro hỗ trợ bảo hành 12 tháng. Luôn gửi trích dẫn cho khách trước khi chốt.',
    });
    e.ingestSource({
      scopeId: 'alpha',
      principalId: 'alice',
      sourceId: 'src-pub-2',
      content: 'Biên bản họp tuần 1 về tiến độ triển khai.',
    });
    e.ingestSource({
      scopeId: 'alpha',
      principalId: 'alice',
      sourceId: 'src-retracted',
      content: 'Tài liệu đã thu hồi không được tính vào chỉ số.',
    });
    e.retractSource({ scopeId: 'alpha', sourceId: 'src-retracted', principalId: 'alice' });

    e.ingestSource({
      scopeId: 'alpha',
      principalId: 'alice',
      sourceId: 'src-private',
      channelType: 'private',
      content: 'Ghi chú bí mật nội bộ SECRET_PRIVATE_ALPHA_777.',
    });
    // Lesson attached to private source must be hidden when deviceLocal=false
    e.recordLesson({
      scopeId: 'alpha',
      principalId: 'alice',
      branch: 'directive',
      text: 'Luôn khóa tủ hồ sơ private SECRET_LESSON_888.',
      sourceIds: ['src-private'],
    });
    // Lesson attached to public source
    e.recordLesson({
      scopeId: 'alpha',
      principalId: 'alice',
      branch: 'preference',
      text: 'Ưu tiên xuất báo cáo cuối tuần.',
      sourceIds: ['src-pub-2'],
    });

    // Populate beta (must NEVER leak into alpha counts or payload)
    e.ingestSource({
      scopeId: 'beta',
      principalId: 'bob',
      sourceId: 'src-beta',
      content: 'Bí mật phạm vi beta SECRET_BETA_999.',
    });

    // Facts: 1 active, 1 superseded, 1 disputed
    e.recordFact({
      scopeId: 'alpha',
      principalId: 'alice',
      subject: 'Gói Pro',
      predicate: 'giá bán',
      value: '2.000.000đ',
      authorityRank: 2,
    });
    // Owner supersedes with rank 4 -> old becomes superseded, new becomes active
    e.recordFact({
      scopeId: 'alpha',
      principalId: 'owner',
      subject: 'Gói Pro',
      predicate: 'giá bán',
      value: '2.500.000đ',
      authorityRank: 4,
    });
    // Lower authority rank 2 queues a dispute (throws code 010 after inserting disputed row)
    const disputeErr = await caught(() => e.recordFact({
      scopeId: 'alpha',
      principalId: 'alice',
      subject: 'Gói Pro',
      predicate: 'giá bán',
      value: '1.800.000đ',
      authorityRank: 2,
    }));
    assert.equal(disputeErr.code, code(10));

    // Vault branches + records
    e.createVaultNode({ scopeId: 'alpha', branchId: 'ops', label: 'Vận hành', principalId: 'alice' });
    e.createVaultNode({ scopeId: 'alpha', branchId: 'ops/public', parentId: 'ops', label: 'Công khai', principalId: 'alice' });
    e.createVaultNode({ scopeId: 'alpha', branchId: 'ops/restricted', parentId: 'ops', label: 'Giới hạn', principalId: 'alice' });
    e.writeVaultRecord({ scopeId: 'alpha', branchId: 'ops/public', text: 'Quy trình A', principalId: 'alice' });
    e.writeVaultRecord({ scopeId: 'alpha', branchId: 'ops/public', text: 'Quy trình B', principalId: 'alice' });
    e.writeVaultRecord({ scopeId: 'alpha', branchId: 'ops/restricted', text: 'Dữ liệu hạn chế VAULT_SECRET_555', principalId: 'alice' });

    // Simulate branchMode denying 'ops/restricted' for 'reader'
    const origBranchMode = e.branchMode.bind(e);
    e.branchMode = (pid, sid, bid) => {
      if (pid === 'reader' && bid === 'ops/restricted') return null;
      return origBranchMode(pid, sid, bid);
    };

    // Remote view (deviceLocal: false) for reader
    const remoteOv = e.studioOverview({ scopeId: 'alpha', principalId: 'reader', deviceLocal: false });
    assert.equal(remoteOv.scopeId, 'alpha');
    assert.equal(remoteOv.sources, 2, 'excludes retracted and private sources');
    assert.equal(remoteOv.records, 2, 'excludes retracted and private records');
    assert.deepEqual(remoteOv.facts, { active: 1, disputed: 1, superseded: 1 });
    assert.equal(remoteOv.lessons, 2, 'counts 1 auto-extracted + 1 manual public lesson; hides private lesson');
    assert.deepEqual(remoteOv.vault, {
      totalBranches: 3,
      readableBranches: 2,
      readableRecords: 2,
    });
    assert.deepEqual(remoteOv.mentalModels, { active: 0, stale: 0 });
    assert.deepEqual(remoteOv.graph, { edges: 0, byRelation: {} });
    assert.deepEqual(remoteOv.vectorIndex, { mode: 'unloaded', count: 0 });
    assert.equal(remoteOv.reranker.state, 'unavailable');
    assert.equal(remoteOv.admission.state, 'off');

    // Verify zero plaintext / secret / foreign scope leakage
    const serialized = JSON.stringify(remoteOv);
    assert.ok(!serialized.includes('SECRET_PRIVATE_ALPHA_777'));
    assert.ok(!serialized.includes('SECRET_LESSON_888'));
    assert.ok(!serialized.includes('SECRET_BETA_999'));
    assert.ok(!serialized.includes('VAULT_SECRET_555'));
    assert.ok(!serialized.includes('Quy trình A'));
    assert.ok(!serialized.includes('2.500.000đ'));

    // Device-local view (deviceLocal: true) includes private source, record, and lesson
    const localOv = e.studioOverview({ scopeId: 'alpha', principalId: 'alice', deviceLocal: true });
    assert.equal(localOv.sources, 3);
    assert.equal(localOv.records, 3);
    assert.equal(localOv.lessons, 3);
    assert.deepEqual(localOv.vault, {
      totalBranches: 3,
      readableBranches: 3,
      readableRecords: 3,
    });
  } finally {
    e.close();
  }
});

test('studioOverview gracefully handles optional tables (mental_models, entity_edges, island_keys), vectorIndex cache, and rerankStatus', async () => {
  const e = attachUpgrade(makeEngine({
    owners: ['owner'],
    grants: { alpha: { alice: 'rw' } },
  }));

  try {
    // Baseline without optional tables
    const base = e.studioOverview({ scopeId: 'alpha', principalId: 'alice' });
    assert.deepEqual(base.mentalModels, { active: 0, stale: 0 });
    assert.deepEqual(base.graph, { edges: 0, byRelation: {} });
    assert.deepEqual(base.vectorIndex, { mode: 'unloaded', count: 0 });
    assert.equal(base.reranker.state, 'unavailable');

    // Ingest and build vectorIndex cache before swapping in alternate minimal tables
    e.ingestSource({
      scopeId: 'alpha',
      principalId: 'alice',
      sourceId: 'vec-src',
      content: 'Kiểm thử chỉ mục vector trong phạm vi alpha.',
    });
    await e.drainQueue({ scopeId: 'alpha', principalId: 'alice' });
    e.vectorIndex('alpha');

    // Recreate optional tables with alternate minimal schemas to verify adaptive telemetry detection
    e.db.exec(`
      DROP TABLE IF EXISTS mental_models;
      DROP TABLE IF EXISTS entity_edges;
      DROP TABLE IF EXISTS island_keys;
      CREATE TABLE mental_models (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        status TEXT NOT NULL,
        retracted_at INTEGER
      );
      CREATE TABLE entity_edges (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        retracted_at INTEGER
      );
      CREATE TABLE island_keys (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        island TEXT NOT NULL
      );
    `);

    e.db.prepare('INSERT INTO mental_models (id, scope_id, status, retracted_at) VALUES (?, ?, ?, ?)').run('mm1', 'alpha', 'active', null);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, status, retracted_at) VALUES (?, ?, ?, ?)').run('mm2', 'alpha', 'active', null);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, status, retracted_at) VALUES (?, ?, ?, ?)').run('mm3', 'alpha', 'stale', null);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, status, retracted_at) VALUES (?, ?, ?, ?)').run('mm4', 'alpha', 'active', 123456);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, status, retracted_at) VALUES (?, ?, ?, ?)').run('mm_other', 'beta', 'active', null);

    e.db.prepare('INSERT INTO entity_edges (id, scope_id, relation, retracted_at) VALUES (?, ?, ?, ?)').run('e1', 'alpha', 'mentions', null);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, relation, retracted_at) VALUES (?, ?, ?, ?)').run('e2', 'alpha', 'mentions', null);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, relation, retracted_at) VALUES (?, ?, ?, ?)').run('e3', 'alpha', 'derived_from', null);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, relation, retracted_at) VALUES (?, ?, ?, ?)').run('e4', 'alpha', 'mentions', 99999);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, relation, retracted_at) VALUES (?, ?, ?, ?)').run('e_other', 'beta', 'mentions', null);

    e.db.prepare('INSERT INTO island_keys (id, scope_id, island) VALUES (?, ?, ?)').run('ik1', 'alpha', 'facts');
    e.db.prepare('INSERT INTO island_keys (id, scope_id, island) VALUES (?, ?, ?)').run('ik2', 'alpha', 'lessons');
    e.db.prepare('INSERT INTO island_keys (id, scope_id, island) VALUES (?, ?, ?)').run('ik_other', 'beta', 'facts');

    // Inject optional rerankStatus hook
    e.rerankStatus = ({ scopeId }) => ({ state: 'ok', scopeId, provider: 'cross-encoder-local', model: 'bge-reranker-v2' });

    const enriched = e.studioOverview({ scopeId: 'alpha', principalId: 'alice' });
    assert.deepEqual(enriched.mentalModels, { active: 2, stale: 1 });
    assert.deepEqual(enriched.graph, { edges: 3, byRelation: { mentions: 2, derived_from: 1 } });
    assert.equal(enriched.islandKeys, 2);
    assert.notEqual(enriched.vectorIndex.mode, 'unloaded');
    assert.equal(enriched.vectorIndex.count, 1);
    assert.ok(typeof enriched.vectorIndex.bytes === 'number' && enriched.vectorIndex.bytes > 0);
    assert.deepEqual(enriched.reranker, { state: 'ok', scopeId: 'alpha', provider: 'cross-encoder-local', model: 'bge-reranker-v2' });
  } finally {
    e.close();
  }
});

test('index.html exposes all STUDIO_UPGRADE_TESTIDS, legacy STUDIO_TESTIDS, and 18 TESTIDS with accessible labels and brand theme', () => {
  assert.ok(Array.isArray(STUDIO_UPGRADE_TESTIDS) && STUDIO_UPGRADE_TESTIDS.length >= 3);
  for (const tid of ['studio-overview-panel', 'studio-reflect-panel', 'studio-mental-models']) {
    assert.ok(STUDIO_UPGRADE_TESTIDS.includes(tid), `STUDIO_UPGRADE_TESTIDS includes ${tid}`);
  }
  for (const tid of [...STUDIO_UPGRADE_TESTIDS, ...STUDIO_TESTIDS, ...TESTIDS]) {
    assert.ok(HTML.includes(`data-testid="${tid}"`), `index.html missing data-testid="${tid}"`);
  }
  assert.match(HTML, /Synthesis (&amp;|&) Models/);

  // Every form control must still have an explicit label
  const dom = parseMiniDom(HTML);
  const labels = new Set([...HTML.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]));
  for (const el of dom.all.filter((n) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(n.tagName))) {
    assert.ok(labels.has(el.attrs.id), `missing <label for="${el.attrs.id}">`);
  }

  // Brand theme tokens intact
  assert.match(CSS, /#f4f4ef/i);
  assert.match(CSS, /#1f6f3d/i);
  assert.match(CSS, /#a8ff3e/i);
});

test('renderOverviewCards escapes malicious XSS payloads and renders all 8 key telemetry metrics', () => {
  const maliciousOverview = {
    scopeId: 'alpha',
    sources: 12,
    records: 45,
    facts: { active: 9, disputed: 2, superseded: 4 },
    lessons: 6,
    vault: { totalBranches: 5, readableBranches: 4, readableRecords: 18 },
    mentalModels: { active: 3, stale: 1 },
    graph: {
      edges: 27,
      byRelation: {
        '<script>alert(1)</script>': 15,
        'derived_from': 12,
      },
    },
    vectorIndex: {
      mode: '<img src=x onerror=alert(2)>',
      count: 45,
      bytes: 184320,
    },
    reranker: {
      state: 'ok" onclick="evil()',
      model: '<b>rerank-v2</b>',
    },
    admission: {
      state: '<svg onload=alert(3)>',
    },
  };

  const markup = renderOverviewCards(maliciousOverview);
  assert.equal(typeof markup, 'string');
  assert.ok(!markup.includes('<script>'), 'script tag must be escaped');
  assert.ok(!markup.includes('<img '), 'img tag must be escaped');
  assert.ok(!markup.includes('<svg '), 'svg tag must be escaped');
  assert.ok(!markup.includes('onclick="evil()"'), 'attribute injection must be escaped');
  assert.match(markup, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(markup, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(markup, /&lt;svg onload=alert\(3\)&gt;/);

  for (const label of [
    'Sources',
    'Verified facts',
    'Lessons',
    'Vault branches',
    'Mental models',
    'Graph edges',
    'ANN vector mode',
    'Rerank status',
  ]) {
    assert.ok(markup.includes(label), `missing metric card label: ${label}`);
  }
  assert.ok(markup.includes('12'), 'sources count present');
  assert.ok(markup.includes('4/5'), 'vault readable/total present');
  assert.ok(markup.includes('27'), 'graph edges count present');
});

test('Studio UI wires Overview, Reflect synthesis (with ev1_* citations & contradictions), and Mental Models list/compile safely', async () => {
  const dom = parseMiniDom(HTML);
  const fetch = fakeFetch({
    '/studio/overview': async () => [200, {
      scopeId: 'default',
      sources: 7,
      records: 21,
      facts: { active: 4, disputed: 1, superseded: 2 },
      lessons: 3,
      vault: { totalBranches: 4, readableBranches: 3, readableRecords: 10 },
      mentalModels: { active: 2, stale: 1 },
      graph: { edges: 14, byRelation: { mentions: 10, derived_from: 4 } },
      vectorIndex: { mode: 'ann-ivf', count: 21, bytes: 32768 },
      reranker: { state: 'ok', model: 'ce-vi' },
      admission: { state: 'ok' },
    }],
    '/reflect': async () => [200, {
      synthesis: '## Kết luận tổng hợp\nGiá gói Pro hiện là 2.500.000đ <script>alert(9)</script>.',
      citations: [
        { handle: 'ev1_abc123.sig1', sourceId: 'chinh-sach', revision: 2 },
        'ev1_def456.sig2',
      ],
      contradictions: [
        { summary: 'Nguồn cũ ghi 2.000.000đ nhưng quyết định mới ghi 2.500.000đ' },
      ],
    }],
    '/evidence/open': async () => [200, {
      status: 'resolved',
      sourceId: 'chinh-sach',
      revision: 2,
      text: 'Bảng giá chính thức gói Pro là 2.500.000đ.',
    }],
    '/mental-models/list': async () => [200, {
      items: [
        { modelId: 'mm_pricing', title: 'Chính sách giá Pro', status: 'active', summary: 'Giá niêm yết 2.500.000đ.', citations: ['ev1_abc123.sig1'] },
        { modelId: 'mm_support', title: 'Quy trình hỗ trợ', status: 'stale', summary: 'Cần cập nhật SLA mới.' },
      ],
    }],
    '/mental-models/compile': async () => [200, {
      compiled: 1,
      status: 'compiled',
      modelId: 'mm_support',
    }],
  });

  const app = createInspector({ document: dom, fetch, base: '/api/deepsea' });

  // 1. Refresh overview
  await app.refreshOverview();
  const ovText = dom.byTestId('studio-overview-panel').textTree();
  assert.match(ovText, /ann-ivf/);
  assert.match(ovText, /Sources/);
  assert.match(ovText, /Rerank status/);

  // 2. Run Reflect synthesis
  dom.byTestId('studio-reflect-query').value = 'Giá gói Pro hiện tại là bao nhiêu?';
  await app.runReflect();
  const reflectOut = dom.byTestId('studio-reflect-output');
  const reflectText = reflectOut.textTree();
  assert.match(reflectText, /Kết luận tổng hợp/);
  assert.match(reflectText, /ev1_abc123\.sig1/);
  assert.match(reflectText, /ev1_def456\.sig2/);
  assert.match(reflectText, /2\.000\.000đ/);
  assert.equal(reflectOut.findAll((n) => n.tagName === 'SCRIPT').length, 0, 'zero script elements created');

  // Click first ev1_* citation badge -> fetches /evidence/open
  const evBtns = reflectOut.findAll((n) => n.attrs['data-evidence-handle'] === 'ev1_abc123.sig1');
  assert.equal(evBtns.length, 1);
  await evBtns[0].fire('click');
  assert.ok(fetch.calls.some((c) => c.url.includes('/api/deepsea/evidence/open')));

  // 3. List & compile Mental Models
  await app.refreshMentalModels();
  const mmText = dom.byTestId('studio-mental-models').textTree();
  assert.match(mmText, /Chính sách giá Pro/);
  assert.match(mmText, /Quy trình hỗ trợ/);

  await dom.byTestId('studio-mental-models-compile').fire('click');
  assert.ok(fetch.calls.some((c) => c.url.endsWith('/api/deepsea/mental-models/compile')));
  assert.ok(fetch.calls.every((c) => c.url.startsWith('/api/deepsea/')), 'same-origin API calls only');

  // 4. Tab switch to intelligence unhides pane-intelligence and hides pane-recall
  app.switchTab('intelligence');
  assert.equal(dom.getElementById('pane-intelligence').hidden, false);
  assert.equal(dom.getElementById('pane-recall').hidden, true);
});

test('studioOverview handles degraded null encoder, alternate optional table schemas, private entity_edges filtering, and custom ANN vector cache stats', () => {
  const e = attachUpgrade(makeEngine({
    owners: ['owner'],
    encoder: null,
    grants: { alpha: { alice: 'rw' } },
  }));

  try {
    // Degraded encoder (null) -> vectorIndex unloaded
    const degraded = e.studioOverview({ scopeId: 'alpha', principalId: 'alice' });
    assert.deepEqual(degraded.vectorIndex, { mode: 'unloaded', count: 0 });

    // Alternate optional schemas: mental_models with is_stale, entity_edges with relation_type & source_id
    e.ingestSource({ scopeId: 'alpha', principalId: 'alice', sourceId: 's-pub', content: 'Nguồn công khai.' });
    e.ingestSource({ scopeId: 'alpha', principalId: 'alice', sourceId: 's-priv', channelType: 'private', content: 'Nguồn riêng tư.' });

    e.db.exec(`
      DROP TABLE IF EXISTS mental_models;
      DROP TABLE IF EXISTS entity_edges;
      CREATE TABLE mental_models (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        is_stale INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER
      );
      CREATE TABLE entity_edges (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        source_id TEXT,
        relation_type TEXT NOT NULL,
        superseded_at INTEGER
      );
    `);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, is_stale, archived_at) VALUES (?, ?, ?, ?)').run('m1', 'alpha', 0, null);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, is_stale, archived_at) VALUES (?, ?, ?, ?)').run('m2', 'alpha', 1, null);
    e.db.prepare('INSERT INTO mental_models (id, scope_id, is_stale, archived_at) VALUES (?, ?, ?, ?)').run('m3', 'alpha', 0, 1234);

    e.db.prepare('INSERT INTO entity_edges (id, scope_id, source_id, relation_type, superseded_at) VALUES (?, ?, ?, ?, ?)').run('g1', 'alpha', 's-pub', 'co_occurs', null);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, source_id, relation_type, superseded_at) VALUES (?, ?, ?, ?, ?)').run('g2', 'alpha', 's-priv', 'co_occurs', null);
    e.db.prepare('INSERT INTO entity_edges (id, scope_id, source_id, relation_type, superseded_at) VALUES (?, ?, ?, ?, ?)').run('g3', 'alpha', 's-pub', 'superseded_rel', 555);

    const remote = e.studioOverview({ scopeId: 'alpha', principalId: 'alice', deviceLocal: false });
    assert.deepEqual(remote.mentalModels, { active: 1, stale: 1 });
    assert.deepEqual(remote.graph, { edges: 1, byRelation: { co_occurs: 1 } }, 'private source edge and superseded edge excluded remotely');

    const local = e.studioOverview({ scopeId: 'alpha', principalId: 'alice', deviceLocal: true });
    assert.deepEqual(local.graph, { edges: 2, byRelation: { co_occurs: 2 } }, 'deviceLocal includes private source edge while excluding superseded');

    // Simulated ANN cache entry with stats()
    e.encoder = { model: 'test-ann-model' };
    e.vectorCache.set('alpha\0test-ann-model', {
      stats: () => ({ mode: 'ann-sq8', count: 500, bytes: 256000, dim: 384, model: 'test-ann-model' }),
    });
    e.setAdmissionConfig({ principalId: 'owner', enabled: true, mode: 'shadow' });

    const annOv = e.studioOverview({ scopeId: 'alpha', principalId: 'alice' });
    assert.deepEqual(annOv.vectorIndex, { mode: 'ann-sq8', count: 500, bytes: 256000, dim: 384, model: 'test-ann-model' });
    assert.equal(annOv.admission.state, 'ok');
  } finally {
    e.close();
  }
});

test('renderReflectSafe escapes XSS in synthesis, citations, and contradictions', () => {
  const html = renderReflectSafe({
    synthesis: 'Tóm tắt <script>alert(1)</script> dẫn chứng ev1_inline_9.sig9',
    citations: [{ handle: 'ev1_x" onclick="bad()', label: '<img src=x onerror=alert(2)>' }],
    contradictions: [{ summary: 'Xung đột <svg onload=alert(3)>' }],
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img '));
  assert.ok(!html.includes('<svg '));
  assert.ok(!html.includes('onclick="bad()"'));
  assert.match(html, /ev1_inline_9\.sig9/);
  assert.match(html, /&lt;svg onload=alert\(3\)&gt;/);
});
