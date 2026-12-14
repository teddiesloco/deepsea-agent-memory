import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInspector, TESTIDS, STATES } from '../web/inspector/app.js';

const HTML = readFileSync(fileURLToPath(new URL('../web/inspector/index.html', import.meta.url)), 'utf8');
const CSS = readFileSync(fileURLToPath(new URL('../web/inspector/styles.css', import.meta.url)), 'utf8');
const APP = readFileSync(fileURLToPath(new URL('../web/inspector/app.js', import.meta.url)), 'utf8');

/** Minimal DOM built from index.html: enough for app.js (attributes, hidden, events, children). */
class El {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.children = [];
    this.listeners = {};
    this.textContent = '';
    this.value = attrs.value ?? '';
    this.disabled = 'disabled' in attrs;
    this.hidden = 'hidden' in attrs;
    const self = this;
    this.classList = {
      set: new Set((attrs.class || '').split(/\s+/).filter(Boolean)),
      toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    };
    this.parent = null;
    void self;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn({ preventDefault() {} }); }
  append(...kids) { for (const k of kids) { k.parent = this; this.children.push(k); } }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  focus() { this.focused = true; }
}

function parseDom(html) {
  const byId = new Map();
  const all = [];
  for (const m of html.matchAll(/<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = new El(m[1], attrs);
    all.push(el);
    if (attrs.id) byId.set(attrs.id, el);
  }
  return {
    all,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El(tag),
    byTestId: (tid) => all.find((e) => e.attrs['data-testid'] === tid),
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const path = url.replace(/^\/api\/deepsea/, '').split('?')[0];
    const handler = routes[path];
    const [status, body] = handler ? await handler(init) : [404, { code: 'NOT_FOUND', message: 'nope' }];
    return { ok: status < 400, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

const ITEMS = [{ recordId: 'mem_1', text: 'Chị Lan chốt đơn 12 thùng.', score: 0.91, source: { sourceId: 'chat-1', revision: 1 }, eventDate: '2026-11-22' }];

function assertAllTestIds(dom) {
  for (const id of TESTIDS) assert.ok(dom.byTestId(id), `testid ${id} present`);
}

test('all 18 required testids exist in the markup; source/retract/retry start hidden', () => {
  assert.equal(TESTIDS.length, 18);
  const dom = parseDom(HTML);
  assertAllTestIds(dom);
  for (const id of ['memory-source', 'memory-retract', 'memory-retry']) assert.equal(dom.byTestId(id).hidden, true, id);
  assert.equal(dom.byTestId('memory-status').getAttribute('aria-live'), 'assertive');
});

test('every input has a label, focus is visible, no horizontal scroll, no external network', () => {
  const dom = parseDom(HTML);
  const labels = new Set([...HTML.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]));
  for (const el of dom.all.filter((e) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName))) assert.ok(labels.has(el.attrs.id), `label for ${el.attrs.id}`);
  assert.match(CSS, /:focus-visible\s*\{[^}]*outline:/);
  assert.match(CSS, /overflow-x:\s*hidden/);
  assert.match(CSS, /grid-template-columns:\s*minmax\(0, 1fr\)/);
  for (const src of [HTML, CSS, APP]) assert.ok(!/https?:\/\//.test(src.replace(/http:\/\/local/g, '')), 'no external URL');
  assert.match(HTML, /<html lang="en">/);
});

test('four states idle → loading → ready → error keep every testid and the right attributes', async () => {
  const dom = parseDom(HTML);
  let release;
  const gate = new Promise((r) => { release = r; });
  let fail = false;
  const fetch = fakeFetch({
    '/recall': async () => { await gate; return fail ? [403, { code: 'E-deepsea-memory-js-004', message: 'scope not granted' }] : [200, { items: ITEMS, usage: { tokens: 40, chars: 160 }, truncated: false, degraded: false }]; },
    '/queue/status': async () => [200, { pending: 1, leased: 0, dead: 0, oldestAgeMs: 2000 }],
    '/sources/retract': async () => [200, { retractedAt: 1, affectedChunks: 4 }],
  });
  const app = createInspector({ document: dom, fetch, base: '/api/deepsea' });
  const state = () => dom.byTestId('prototype-state').textContent;
  assert.equal(state(), 'idle');
  assertAllTestIds(dom);
  assert.equal(dom.byTestId('memory-recall').disabled, false);

  dom.byTestId('memory-query').value = 'đơn hàng của chị Lan';
  const pending = app.doRecall();
  assert.equal(state(), 'loading');
  assert.equal(dom.byTestId('memory-results').getAttribute('aria-busy'), 'true');
  assert.equal(dom.byTestId('memory-recall').textContent, 'Recalling…');
  assert.equal(dom.byTestId('memory-recall').disabled, true);
  assertAllTestIds(dom);
  release();
  await pending;
  assert.equal(state(), 'ready');
  assert.equal(dom.byTestId('memory-results').getAttribute('aria-busy'), 'false');
  assert.equal(dom.byTestId('memory-results').children.length, 1);
  assert.equal(dom.byTestId('memory-source').hidden, true);
  assert.equal(dom.byTestId('memory-retract').hidden, true);
  await dom.byTestId('memory-results').children[0].children[2].fire('click');
  assert.equal(dom.byTestId('memory-source').hidden, false);
  assert.equal(dom.byTestId('memory-retract').hidden, false);
  assert.match(dom.byTestId('memory-source').textContent, /chat-1/);
  assertAllTestIds(dom);

  fail = true;
  await app.doRecall();
  assert.equal(state(), 'error');
  assert.match(dom.byTestId('memory-status').textContent, /scope not granted/);
  assert.ok(dom.byTestId('memory-status').classList.contains('error'));
  assert.equal(dom.byTestId('memory-retry').hidden, false);
  assert.equal(dom.byTestId('memory-results').children.length, 1, 'old data kept on error');
  assertAllTestIds(dom);

  fail = false;
  await dom.byTestId('memory-retry').fire('click');
  assert.equal(state(), 'ready');
  assert.equal(dom.byTestId('memory-retry').hidden, true);
  for (const s of STATES) assert.ok(['idle', 'loading', 'ready', 'error'].includes(s));
});

test('right column — digest flush, queue, QuickNote two-step, vault ACL and fact disputes', async () => {
  const dom = parseDom(HTML);
  const fetch = fakeFetch({
    '/groups/flush': async () => [200, { digestId: 'dig_1', records: 1 }],
    '/groups/digest': async () => [200, { digest: '- Giá phân bón tăng 5%.', cursor: 3 }],
    '/queue/status': async () => [200, { pending: 2, leased: 1, dead: 0, oldestAgeMs: 4000 }],
    '/vault/quicknote/rotate': async (init) => (JSON.parse(init.body).confirmToken
      ? [200, { keyLast4: 'WXYZ', rotatedAt: 1 }] : [200, { key: 'qn_secretWXYZ', confirmToken: 'qc_1', expiresInMs: 4000 }]),
    '/vault/tree': async () => [200, { nodes: [{ branchId: 'sales', parentId: null, label: 'KD', isLeaf: true, records: 2, mode: 'rw' }] }],
    '/vault/disputes': async () => [200, { items: [{ factId: 'f1', subject: 'Bia', predicate: 'giá', value: '300.000đ', authorityRank: 2 }] }],
    '/vault/fact/resolve': async () => [200, { factId: 'f1', value: '320.000đ', status: 'rejected' }],
  });
  const app = createInspector({ document: dom, fetch, base: '/api/deepsea' });
  dom.byTestId('listener-group').value = 'g1';
  await dom.byTestId('listener-flush').fire('click');
  assert.match(dom.byTestId('listener-digest').textContent, /phân bón/);
  await app.refreshQueue();
  assert.match(dom.byTestId('listener-queue').textContent, /Pending 2/);
  await app.doRotate();
  const box = dom.byTestId('quicknote-key-box');
  const confirm = box.children.at(-1);
  await confirm.fire('click');
  assert.match(dom.getElementById('quicknote-result').textContent, /…WXYZ/);
  await app.refreshVault();
  assert.match(dom.byTestId('vault-branch-acl').children[0].textContent, /sales · access rw · 2 records/);
  const dispute = dom.byTestId('fact-dispute-queue').children[0];
  assert.match(dispute.textContent, /300.000đ/);
  await dispute.children[1].fire('click');
  assert.ok(fetch.calls.some((c) => c.url.endsWith('/vault/fact/resolve')));
  assert.ok(fetch.calls.every((c) => c.url.startsWith('/api/deepsea/')), 'same-origin API only');
});

test('sessionStorage only (no localStorage), restore reads snapshotId/preRestoreSnapshotId, editor revises existing sources', async () => {
  assert.match(APP, /window\.sessionStorage/);
  assert.ok(!APP.includes('localStorage'), 'Studio UI must not persist Bearer tokens in localStorage');

  const dom = parseDom(HTML);
  const store = new Map([['deepsea.token', 'tok-saved']]);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const fetch = fakeFetch({
    '/sources/get': async () => [200, { sourceId: 'doc-1', revision: 2, kind: 'policy', trustLevel: 3, text: '# Quy định cũ', backlinks: [] }],
    '/sources/revise': async (init) => {
      const b = JSON.parse(init.body);
      return [200, { sourceId: b.sourceId, revision: b.revision + 1, status: 'ingested' }];
    },
    '/sources/ingest': async (init) => {
      const b = JSON.parse(init.body);
      return [200, { sourceId: b.sourceId || 'doc-new', revision: 1, status: 'ingested' }];
    },
    '/studio/timeline': async () => [200, { items: [] }],
    '/vault/restore': async () => [200, { snapshotId: 'snap_after_9', preRestoreSnapshotId: 'snap_before_8', restored: 3, archived: 2 }],
    '/vault/records': async () => [200, { items: [] }],
    '/vault/snapshots': async () => [200, { snapshots: [] }],
  });

  const app = createInspector({ document: dom, fetch, storage, base: '/api/deepsea' });
  assert.equal(dom.getElementById('memory-token').value, 'tok-saved');

  // open an existing source then save -> must call /sources/revise with the current revision
  await app.openSourceMarkdown('doc-1');
  dom.getElementById('source-edit-body').value = '# Quy định cập nhật mới';
  await dom.getElementById('source-editor-form').fire('submit');
  const reviseCall = fetch.calls.find((c) => c.url.endsWith('/sources/revise'));
  assert.ok(reviseCall, 'editing opened source calls /sources/revise');
  const reviseBody = JSON.parse(reviseCall.init.body);
  assert.equal(reviseBody.sourceId, 'doc-1');
  assert.equal(reviseBody.revision, 2);
  assert.equal(fetch.calls.some((c) => c.url.endsWith('/sources/ingest')), false, 'must not overwrite existing source via /sources/ingest');

  // Create a brand-new source -> calls /sources/ingest
  dom.getElementById('source-edit-id').value = 'doc-brand-new';
  dom.getElementById('source-edit-body').value = '# Tài liệu hoàn toàn mới';
  await dom.getElementById('source-editor-form').fire('submit');
  assert.ok(fetch.calls.some((c) => c.url.endsWith('/sources/ingest')), 'creating new source calls /sources/ingest');

  // SNAP restore shows out.snapshotId and out.preRestoreSnapshotId correctly (not undefined)
  dom.getElementById('snap-branch-id').value = 'sales';
  dom.getElementById('snap-from-select').value = 'snap_1';
  await dom.getElementById('snap-restore-btn').fire('click');
  const outText = dom.getElementById('snap-diff-output').textContent;
  assert.match(outText, /snap_after_9/);
  assert.match(outText, /snap_before_8/);
  assert.ok(!outText.includes('undefined'), `restore output must not contain undefined: ${outText}`);

  // Clearing the token also removes it from sessionStorage
  dom.getElementById('memory-token').value = '';
  await app.refreshTimeline();
  assert.equal(store.has('deepsea.token'), false);
});
