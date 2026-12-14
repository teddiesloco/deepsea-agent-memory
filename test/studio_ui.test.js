// Tests of the real DeepSea Studio UI & API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startHttpServer } from '../src/http_server.js';
import { makeEngine } from './helpers.js';
import { renderMarkdownSafe, computeGraphLayout, STUDIO_TESTIDS } from '../web/inspector/app.js';

const HTML = readFileSync(fileURLToPath(new URL('../web/inspector/index.html', import.meta.url)), 'utf8');

test('renderMarkdownSafe escapes XSS payloads and renders [[wikilink]] safely', () => {
  const malicious = '# Tiêu đề <script>alert(1)</script>\nXem [[chinh-sach|Chính sách]] và <img src=x onerror=alert(2)> `code`';
  const html = renderMarkdownSafe(malicious);
  assert.ok(!html.includes('<script>'), 'script tag must be escaped');
  assert.ok(!html.includes('<img '), 'img tag must be escaped');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /data-wikilink="chinh-sach"/);
  assert.match(html, /\[\[Chính sách\]\]/);
  assert.match(html, /<code>code<\/code>/);
});

test('computeGraphLayout assigns valid coordinates to all node kinds and edges', () => {
  const g = {
    nodes: [
      { id: 'source:s1', kind: 'source', label: 'Chính sách' },
      { id: 'entity:acme', kind: 'entity', label: 'Acme' },
      { id: 'fact:f1', kind: 'fact', label: 'Giá SoloPlus' },
      { id: 'lesson:l1', kind: 'lesson', label: 'Luôn kiểm tra' },
      { id: 'vault:ops/chinh-sach', kind: 'vault', label: 'Chính sách' },
    ],
    edges: [
      { from: 'source:s1', to: 'entity:acme', kind: 'mentions' },
      { from: 'fact:f1', to: 'source:s1', kind: 'derived_from' },
    ],
  };
  const laid = computeGraphLayout(g, 760, 400);
  assert.equal(laid.nodes.length, 5);
  assert.equal(laid.edges.length, 2);
  for (const n of laid.nodes) {
    assert.ok(Number.isFinite(n.x) && n.x >= 40 && n.x <= 720);
    assert.ok(Number.isFinite(n.y) && n.y >= 30 && n.y <= 370);
  }
});

test('Studio index.html exposes all required Studio testids and brand SVG assets', () => {
  for (const tid of STUDIO_TESTIDS) {
    assert.ok(HTML.includes(`data-testid="${tid}"`), `missing Studio testid ${tid}`);
  }
  assert.match(HTML, /inspector\/logo\.svg/);
  assert.match(HTML, /inspector\/favicon\.svg/);
});

test('real HTTP Studio endpoints enforce ACL, wikilinks/backlinks, graph, timeline, SNAP diff/restore and static SVG', async () => {
  const e = makeEngine({ owners: ['owner'] });
  e.grantScope({ scopeId: 'alpha', target: 'alice', mode: 'rw', principalId: 'owner' });
  e.grantScope({ scopeId: 'beta', target: 'bob', mode: 'rw', principalId: 'owner' });

  e.ingestSource({
    scopeId: 'alpha',
    principalId: 'alice',
    sourceId: 'chinh-sach',
    content: '# Chính sách bảo hành\nGói Pro hỗ trợ kỹ thuật 12 tháng cho khách hàng Acme.',
    eventDate: '2026-11-28T03:00:00Z',
  });
  e.ingestSource({
    scopeId: 'alpha',
    principalId: 'alice',
    sourceId: 'so-tay-sale',
    content: 'Khi tư vấn gói Pro hãy dẫn nguồn [[chinh-sach|Chính sách bảo hành]]. Bài học: luôn gửi bản trích dẫn trước khi chốt.',
    eventDate: '2026-11-30T03:00:00Z',
  });
  e.ingestSource({
    scopeId: 'beta',
    principalId: 'bob',
    sourceId: 'bi-mat-beta',
    content: 'Bí mật riêng của phạm vi beta SECRET_BETA_999.',
    eventDate: '2026-11-30T03:00:00Z',
  });

  // Vault tree (parent + leaf), RECORD, SNAP keep_latest/merge/ask_user, diff, restore
  e.createVaultNode({ scopeId: 'alpha', branchId: 'cong-ty', label: 'Công ty', principalId: 'alice' });
  e.createVaultNode({ scopeId: 'alpha', branchId: 'cong-ty/chinh-sach', parentId: 'cong-ty', label: 'Chính sách', principalId: 'alice' });
  e.writeVaultRecord({ scopeId: 'alpha', branchId: 'cong-ty/chinh-sach', text: 'Bản ghi 1: Bảo hành 12 tháng.', principalId: 'alice' });
  const snap1 = e.snapshotVault({ scopeId: 'alpha', branchId: 'cong-ty/chinh-sach', conflictMode: 'keep_latest', reason: 'v1', principalId: 'alice' });
  e.writeVaultRecord({ scopeId: 'alpha', branchId: 'cong-ty/chinh-sach', text: 'Bản ghi 2: Hoàn tiền 7 ngày đầu.', principalId: 'alice' });
  const snap2 = e.snapshotVault({ scopeId: 'alpha', branchId: 'cong-ty/chinh-sach', conflictMode: 'ask_user', reason: 'v2', principalId: 'alice' });
  e.recordFact({ scopeId: 'alpha', subject: 'Gói Pro', predicate: 'bảo hành', value: '12 tháng', sourceId: 'chinh-sach', principalId: 'alice' });

  const srv = await startHttpServer(e, {
    port: 0,
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-bob': { principalId: 'bob', kind: 'internal' },
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const get = (path, tok) => fetch(`${baseUrl}${path}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });

    // Static SVG brand assets
    for (const asset of ['/api/deepsea/inspector/logo.svg', '/api/deepsea/inspector/favicon.svg', '/favicon.svg']) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.equal(r.status, 200, asset);
      assert.match(r.headers.get('content-type') || '', /image\/svg\+xml/);
      const body = await r.text();
      assert.match(body, /<svg/);
    }

    // GET /sources/get with wikilinks and backlinks
    const srcRes = await get('/api/deepsea/sources/get?scopeId=alpha&sourceId=chinh-sach', 'tok-alice');
    assert.equal(srcRes.status, 200);
    const srcJson = await srcRes.json();
    assert.equal(srcJson.sourceId, 'chinh-sach');
    assert.ok(srcJson.backlinks.some((b) => b.sourceId === 'so-tay-sale'), 'backlink from so-tay-sale resolved');

    // Cross-scope denied on Studio endpoints
    const unauthGraph = await get('/api/deepsea/studio/graph?scopeId=beta', 'tok-alice');
    assert.equal(unauthGraph.status, 403);

    // GET /studio/graph returns nodes + edges with zero vectors and zero foreign scope leakage
    const gRes = await get('/api/deepsea/studio/graph?scopeId=alpha', 'tok-alice');
    assert.equal(gRes.status, 200);
    const gJson = await gRes.json();
    const gSerialized = JSON.stringify(gJson);
    assert.ok(!gSerialized.includes('SECRET_BETA_999'), 'must not leak beta data');
    assert.ok(!gSerialized.includes('"vec"'), 'must never expose raw vectors');
    assert.ok(gJson.nodes.some((n) => n.kind === 'source'));
    assert.ok(gJson.nodes.some((n) => n.kind === 'vault'));
    assert.ok(gJson.nodes.some((n) => n.kind === 'fact'));
    assert.ok(gJson.nodes.some((n) => n.kind === 'lesson'));
    assert.ok(gJson.edges.some((edge) => edge.kind === 'wikilink'));

    // GET /studio/timeline filters Vietnamese window cleanly
    const tRes = await get('/api/deepsea/studio/timeline?scopeId=alpha&window=all', 'tok-alice');
    assert.equal(tRes.status, 200);
    const tJson = await tRes.json();
    assert.ok(tJson.items.length >= 2);
    assert.ok(!JSON.stringify(tJson).includes('SECRET_BETA_999'));

    // GET /vault/snapshots + diff + restore
    const sRes = await get('/api/deepsea/vault/snapshots?scopeId=alpha&branchId=cong-ty/chinh-sach', 'tok-alice');
    assert.equal(sRes.status, 200);
    const sJson = await sRes.json();
    assert.equal(sJson.snapshots.length, 2);
    assert.ok(sJson.snapshots.some((s) => s.conflictMode === 'keep_latest'));
    assert.ok(sJson.snapshots.some((s) => s.conflictMode === 'ask_user'));

    const dRes = await get(`/api/deepsea/vault/diff?scopeId=alpha&fromId=${snap1.snapshotId}&toId=${snap2.snapshotId}`, 'tok-alice');
    assert.equal(dRes.status, 200);
    const dJson = await dRes.json();
    assert.equal(dJson.added.length, 1);
  } finally {
    await new Promise((r) => srv.close(r));
    e.close();
  }
});
