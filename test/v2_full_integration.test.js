// Full-core integration tests of DeepSea Memory v2 (Engine, Recall, HTTP, MCP, CLI & Security).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as PublicApi from '../src/index.js';
import { createHttpHandler } from '../src/http_server.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { estimateTokens } from '../src/text.js';
import { KEY, code, fakeClock, makeEngine, tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/deepsea.mjs', import.meta.url));

async function serveV2(t, opts = {}) {
  const clock = fakeClock(Date.parse('2026-12-06T03:00:00Z'));
  const engine = makeEngine({
    now: clock,
    owners: ['owner'],
    grants: {
      alpha: { alice: 'rw', reader: 'r', alpha_admin: 'admin' },
      beta: { bob: 'rw' },
    },
    ...opts,
  });
  t.after(() => engine.close());

  const handler = createHttpHandler(engine, {
    tokens: {
      'tok-owner': { principalId: 'owner', kind: 'internal' },
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-admin': { principalId: 'alpha_admin', kind: 'internal' },
      'tok-reader': { principalId: 'reader', kind: 'client' },
      'tok-bob': { principalId: 'bob', kind: 'client' },
      'tok-public': { principalId: 'alice', kind: 'public' },
    },
    ratePerMinute: 100,
    now: () => clock(),
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/deepsea`;

  const call = async (method, path, { token = 'tok-alice', body, query } = {}) => {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const res = await fetch(`${base}${path}${qs}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    return {
      status: res.status,
      body: ct.includes('json') ? await res.json() : await res.text(),
    };
  };

  return { engine, clock, call, base };
}

test('E2E HTTP recall combines 2-hop graph discovery + 3 unified islands strictly within token/char budgets, plus island-aware ask & layered hierarchy', async (t) => {
  const { call, engine } = await serveV2(t);

  // 2-hop Vietnamese chain: Công ty Nam Việt -> HD-NV-2026 -> 18 giờ giao lạnh tại cảng Cát Lái
  assert.equal((await call('POST', '/sources/ingest', {
    body: {
      scopeId: 'alpha',
      sourceId: 'hop-1',
      kind: 'document',
      content: 'Khách hàng Công ty Nam Việt ký hợp đồng vận tải mã HD-NV-2026 vào đầu quý bốn.',
      extractLessons: false,
    },
  })).status, 200);

  assert.equal((await call('POST', '/sources/ingest', {
    body: {
      scopeId: 'alpha',
      sourceId: 'hop-2',
      kind: 'document',
      content: 'Hợp đồng mã HD-NV-2026 quy định khung giờ giao container lạnh lúc 18 giờ 45 tại cảng Cát Lái.',
      extractLessons: false,
    },
  })).status, 200);

  await engine.drainQueue({ scopeId: 'alpha', batch: 50 });

  // Populate all 3 islands: Fact, Lesson, Vault
  assert.equal((await call('POST', '/vault/fact', {
    token: 'tok-owner',
    body: {
      scopeId: 'alpha',
      subject: 'Công ty Nam Việt',
      predicate: 'mức chiết khấu vận tải',
      value: '14 phần trăm toàn tuyến',
      authorityRank: 4,
    },
  })).status, 200);

  assert.equal((await call('POST', '/lessons/record', {
    body: {
      scopeId: 'alpha',
      branch: 'directive',
      text: 'Luôn kiểm tra niêm phong container lạnh cho Công ty Nam Việt trước khi xuất cảng.',
      sourceIds: ['hop-1'],
    },
  })).status, 200);

  assert.equal((await call('POST', '/vault/node', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', branchId: 'logistics', label: 'Kho vận' },
  })).status, 200);

  assert.equal((await call('POST', '/vault/record', {
    body: {
      scopeId: 'alpha',
      branchId: 'logistics',
      text: 'Quy trình giao nhận container lạnh cho Công ty Nam Việt yêu cầu giữ nhiệt độ âm 20 độ C.',
    },
  })).status, 200);

  // Unified recall over HTTP
  const rec = await call('POST', '/recall', {
    body: {
      scopeId: 'alpha',
      query: 'Công ty Nam Việt quy định giao container lạnh và chiết khấu vận tải thế nào?',
      budget: 'low',
      maxChars: 2400,
      maxTokens: 900,
      limit: 6,
    },
  });
  assert.equal(rec.status, 200);
  assert.equal(rec.body.abstained, false);

  // Both hop-1 AND 2-hop hop-2 (via HD-NV-2026 bridge) must be discovered!
  const itemTexts = rec.body.items.map((it) => it.text).join('\n');
  assert.match(itemTexts, /HD-NV-2026/);
  assert.match(itemTexts, /18 giờ 45/, '2-hop graph expansion must surface hop-2 answer');

  // All 3 islands populated in response
  assert.ok(Array.isArray(rec.body.verifiedFacts) && rec.body.verifiedFacts.length >= 1);
  assert.match(rec.body.verifiedFacts[0].value, /14 phần trăm/);
  assert.ok(Array.isArray(rec.body.activeLessons) && rec.body.activeLessons.length >= 1);
  assert.match(rec.body.activeLessons[0].text, /niêm phong container lạnh/);
  assert.ok(Array.isArray(rec.body.vaultMatches) && rec.body.vaultMatches.length >= 1);
  assert.match(rec.body.vaultMatches[0].text, /âm 20 độ C/);

  // Budget invariants strictly enforced
  assert.ok(rec.body.usage.chars <= 2400, `chars ${rec.body.usage.chars} exceeded 2400`);
  assert.ok(rec.body.usage.tokens <= 900, `tokens ${rec.body.usage.tokens} exceeded 900`);
  assert.equal(rec.body.usage.chars, rec.body.context.length);
  assert.equal(rec.body.usage.tokens, estimateTokens(rec.body.context));
  assert.ok(rec.body.rerank && typeof rec.body.rerank.outcome === 'string');

  // Island-only ask() test: fact exists ONLY in facts island (not in memory_records)
  assert.equal((await call('POST', '/vault/fact', {
    token: 'tok-owner',
    body: {
      scopeId: 'alpha',
      subject: 'Trạm phát điện dự phòng Phú Quốc',
      predicate: 'công suất cực đại',
      value: '750 kVA chuẩn công nghiệp',
      authorityRank: 4,
    },
  })).status, 200);

  const islandAsk = await call('POST', '/ask', {
    body: {
      scopeId: 'alpha',
      question: 'Trạm phát điện dự phòng Phú Quốc có công suất cực đại bao nhiêu?',
    },
  });
  assert.equal(islandAsk.status, 200);
  assert.equal(islandAsk.body.abstained, false);
  assert.match(islandAsk.body.answer, /750 kVA/);
  assert.ok(islandAsk.body.citations.length >= 1);

  // Layered recall + hierarchy browse & drill-down
  const layered = await call('POST', '/recall/layered', {
    body: { scopeId: 'alpha', query: 'Công ty Nam Việt HD-NV-2026', depth: 'L0', budget: 'low' },
  });
  assert.equal(layered.status, 200);
  assert.equal(layered.body.abstained, false);

  const browse = await call('GET', '/hierarchy/browse', { query: { scopeId: 'alpha' } });
  assert.equal(browse.status, 200);
  assert.ok(browse.body.sources.length >= 2);

  const drill = await call('GET', '/hierarchy/drill', {
    query: { scopeId: 'alpha', sourceId: 'hop-1', layer: 'L1', ordinals: '0' },
  });
  assert.equal(drill.status, 200);
  assert.equal(drill.body.chunks.length, 1);
  assert.match(drill.body.chunks[0].text, /HD-NV-2026/);
});

test('Reflect + Mental Model compile -> source revise (stale) -> source retract cascades mental model invalidation, graph edge cleanup, and extended fact erasure', async (t) => {
  const { call, engine } = await serveV2(t);

  assert.equal((await call('POST', '/sources/ingest', {
    body: {
      scopeId: 'alpha',
      sourceId: 'src-policy',
      kind: 'policy',
      content: 'Tập đoàn Sao Mai áp dụng gói bảo hành tiêu chuẩn mã BH-SM-01 thời hạn 24 tháng dẫn đến giảm 30 phần trăm chi phí bảo trì.',
      extractLessons: false,
    },
  })).status, 200);
  await engine.drainQueue({ scopeId: 'alpha' });

  // Attach an extended fact referencing src-policy
  const extFact = await call('POST', '/facts/extended', {
    body: {
      scopeId: 'alpha',
      subject: 'Tập đoàn Sao Mai',
      predicate: 'thời hạn bảo hành',
      value: '24 tháng',
      cardinality: 'one',
      verification: 'confirmed',
      sourceRefs: ['src-policy'],
    },
  });
  assert.equal(extFact.status, 200);

  // Graph edges must be live-indexed immediately on ingest
  const statsBefore = await call('GET', '/graph/stats', { query: { scopeId: 'alpha' } });
  assert.equal(statsBefore.status, 200);
  assert.ok(statsBefore.body.edgesTotal > 0, 'graph edges indexed live on ingest');

  // Reflect & compile Living Mental Model
  const refl = await call('POST', '/reflect', {
    body: { scopeId: 'alpha', query: 'bảo hành Tập đoàn Sao Mai BH-SM-01' },
  });
  assert.equal(refl.status, 200);
  assert.equal(refl.body.abstained, false);

  const compiled = await call('POST', '/mental-models/compile', {
    body: {
      scopeId: 'alpha',
      modelKey: 'bao-hanh-sao-mai',
      topic: 'Tập đoàn Sao Mai gói bảo hành BH-SM-01',
      title: 'Chính sách bảo hành Sao Mai',
    },
  });
  assert.equal(compiled.status, 200);
  assert.equal(compiled.body.savedModel.modelKey, 'bao-hanh-sao-mai');

  const mmList = await call('GET', '/mental-models/list', { query: { scopeId: 'alpha' } });
  assert.equal(mmList.status, 200);
  assert.equal(mmList.body.items.length, 1);

  const mmGet = await call('GET', '/mental-models/get', { query: { scopeId: 'alpha', modelKey: 'bao-hanh-sao-mai' } });
  assert.equal(mmGet.status, 200);
  assert.equal(mmGet.body.status, 'active');

  // Revise source -> cascades stale status to mental model
  const rev = await call('POST', '/sources/revise', {
    body: {
      scopeId: 'alpha',
      sourceId: 'src-policy',
      revision: 1,
      content: 'Tập đoàn Sao Mai nâng cấp gói bảo hành mã BH-SM-01 lên thời hạn 36 tháng cho khách hàng doanh nghiệp.',
      extractLessons: false,
    },
  });
  assert.equal(rev.status, 200);

  const mmListActiveAfterRev = await call('GET', '/mental-models/list', { query: { scopeId: 'alpha' } });
  assert.equal(mmListActiveAfterRev.body.items.length, 0, 'stale model hidden from active list');
  const mmListStale = await call('GET', '/mental-models/list', { query: { scopeId: 'alpha', includeStale: 'true' } });
  assert.equal(mmListStale.body.items.length, 1);
  assert.equal(mmListStale.body.items[0].status, 'stale');

  // Retract source -> cascades immediate invalidation of mental model + cleans graph edges + erases extended fact!
  const ret = await call('POST', '/sources/retract', {
    body: { scopeId: 'alpha', sourceId: 'src-policy' },
  });
  assert.equal(ret.status, 200);

  const mmAfterRetract = await call('GET', '/mental-models/get', { query: { scopeId: 'alpha', modelKey: 'bao-hanh-sao-mai' } });
  assert.equal(mmAfterRetract.status, 404, 'retracted source must immediately invalidate dependent mental model');
  assert.equal((await call('GET', '/mental-models/list', { query: { scopeId: 'alpha', includeStale: 'true' } })).body.items.length, 0);

  const statsAfter = await call('GET', '/graph/stats', { query: { scopeId: 'alpha' } });
  assert.equal(statsAfter.body.edgesTotal, 0, 'graph edges must be cleaned up on retract');

  const extAfter = await call('GET', '/facts/extended', { query: { scopeId: 'alpha' } });
  assert.equal(extAfter.status, 200);
  assert.equal(extAfter.body.items.length, 0, 'extended facts sourced solely from retracted source must be erased');
});

test('Batch distiller -> Vault 0-tool-call pack, Episodic record/inject/dream, Associative & Passive pipelines over HTTP', async (t) => {
  const { call, clock } = await serveV2(t);

  // Vault branch + policy + chat turn distillation -> 0-tool-call pack
  assert.equal((await call('POST', '/vault/node', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', branchId: 'sales', label: 'Kinh doanh' },
  })).status, 200);

  const pol = await call('PUT', '/vault/branch-policy', {
    body: { scopeId: 'alpha', branchId: 'sales', snapEnabled: true, snapMaxChars: 1200, recordConflictMode: 'append', snapConflictMode: 'merge' },
  });
  assert.equal(pol.status, 200);
  assert.equal((await call('GET', '/vault/branch-policy', { query: { scopeId: 'alpha', branchId: 'sales' } })).body.snapEnabled, true);

  for (let i = 1; i <= 3; i += 1) {
    const turn = await call('POST', '/distill/turn', {
      body: {
        scopeId: 'alpha',
        threadId: 'thread-v2-1',
        userText: `Khách hỏi chính sách giao hàng lô ${i} khu vực miền Nam?`,
        assistantText: `Chính sách giao hàng lô ${i}: miễn phí vận chuyển đơn trên 5 triệu đồng tại miền Nam.`,
        targetBranchId: 'sales',
        threshold: 3,
        triggerMode: 'auto',
      },
    });
    assert.equal(turn.status, 200);
  }

  const dStatus = await call('GET', '/distill/status', { query: { scopeId: 'alpha', threadId: 'thread-v2-1' } });
  assert.equal(dStatus.status, 200);
  assert.equal(dStatus.body.items[0].due, true);

  const dRun = await call('POST', '/distill/run', {
    body: { scopeId: 'alpha', threadId: 'thread-v2-1', targetBranchId: 'sales', maxTurns: 10 },
  });
  assert.equal(dRun.status, 200);
  assert.ok(dRun.body.recordsWritten >= 1);

  const packed = await call('POST', '/vault/pack', {
    body: {
      scopeId: 'alpha',
      branchIds: ['sales'],
      snapMode: 'summary',
      recordsWindow: '7d',
      keyword: 'miền Nam',
      maxChars: 3000,
    },
  });
  assert.equal(packed.status, 200);
  assert.match(packed.body.xml, /miền Nam/);
  assert.ok(packed.body.xml.length <= 3000);
  assert.equal(packed.body.toolCalls, 0);

  // Episodic record -> inject -> expand -> dream
  const epIds = [];
  for (let i = 1; i <= 5; i += 1) {
    const ep = await call('POST', '/episodic/record', {
      body: {
        scopeId: 'alpha',
        sessionId: `s-${i}`,
        abstract: `Phiên trực vận hành kho Đà Nẵng đợt ${i} xử lý tối ưu lưu lượng đóng gói lạnh.`,
        fullSummary: `Chi tiết phiên trực đợt ${i}: Kho Đà Nẵng nâng tốc độ đóng gói lạnh lên 120 kiện mỗi giờ và đối soát tự động.`,
        topics: ['kho Đà Nẵng', 'đóng gói lạnh'],
      },
    });
    assert.equal(ep.status, 200);
    epIds.push(ep.body.episodeId);
    clock.advance(2000);
  }

  const inj = await call('POST', '/episodic/inject', {
    body: { scopeId: 'alpha', query: 'vận hành kho Đà Nẵng đóng gói lạnh', threshold: 0.2, maxTokens: 200, maxItems: 5 },
  });
  assert.equal(inj.status, 200);
  assert.ok(inj.body.items.length >= 1);

  const exp = await call('GET', '/episodic/expand', { query: { scopeId: 'alpha', episodeId: epIds[0] } });
  assert.equal(exp.status, 200);
  assert.match(exp.body.fullSummary, /120 kiện mỗi giờ/);

  const dream = await call('POST', '/episodic/dream', {
    body: { scopeId: 'alpha', minEpisodes: 3, maxEpisodes: 10 },
  });
  assert.equal(dream.status, 200);
  assert.equal(dream.body.status, 'promoted');

  // Associative recall config -> run -> traces
  assert.equal((await call('POST', '/associative/config', {
    token: 'tok-owner',
    body: { enabled: true, mode: 'active', killSwitch: false, maxProbes: 2, timeoutMs: 2000 },
  })).status, 200);
  const assoc = await call('POST', '/associative/run', {
    body: { scopeId: 'alpha', toolOutput: 'Kiểm tra báo cáo vận hành kho Đà Nẵng đóng gói lạnh quý bốn.' },
  });
  assert.equal(assoc.status, 200);
  const traces = await call('GET', '/associative/traces', { query: { scopeId: 'alpha' } });
  assert.equal(traces.status, 200);
  assert.ok(traces.body.items.length >= 1);

  // Passive channel config -> ingest -> queue -> review
  assert.equal((await call('POST', '/passive/config', {
    body: { scopeId: 'alpha', channelId: 'zalo-ops', enabled: true, reviewMode: true, minMessages: 1 },
  })).status, 200);
  const pIng = await call('POST', '/passive/ingest', {
    body: {
      scopeId: 'alpha',
      channelId: 'zalo-ops',
      messages: [
        { text: 'Quyết định chốt chuyển nhà cung cấp thùng carton sang xưởng Bình Dương từ tuần sau.' },
      ],
    },
  });
  assert.equal(pIng.status, 200);
  const pQueue = await call('GET', '/passive/queue', { query: { scopeId: 'alpha', channelId: 'zalo-ops', status: 'pending' } });
  assert.equal(pQueue.status, 200);
  assert.ok(pQueue.body.items.length >= 1);
  const pRev = await call('POST', '/passive/review', {
    body: { scopeId: 'alpha', itemId: pQueue.body.items[0].itemId, decision: 'approve' },
  });
  assert.equal(pRev.status, 200);
});

test('Decision Policy mandatory replay gate, KG versioning, Document extractor, Backup verify, Rerank status, Health & Studio overview over HTTP', async (t) => {
  const { call, clock } = await serveV2(t);

  // Policy draft -> activate blocked before replay -> replay pass -> activate succeeds -> evaluate -> transition
  const spec = {
    description: 'Chính sách duyệt chi vận hành',
    routing: {
      autoRules: [{ id: 'small-inv', action: 'send_invoice', maxAmountVnd: 5_000_000, reason: 'auto' }],
      askRules: [{ id: 'export-ask', actions: ['export_*'], sensitivity: 'high', reason: 'consult' }],
    },
    authority: {
      maxAmountVnd: 10_000_000,
      requireApprovalActions: ['wire_transfer'],
      blockedActions: ['drop_scope'],
    },
  };
  const draft = await call('POST', '/policies/draft', {
    body: { scopeId: 'alpha', policyKey: 'ops-pay', spec },
  });
  assert.equal(draft.status, 200);
  assert.equal(draft.body.revision, 1);

  // Activation MUST fail before replay!
  const blockedAct = await call('POST', '/policies/activate', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', policyKey: 'ops-pay', revision: 1, mode: 'active' },
  });
  assert.ok(blockedAct.status >= 400, `activate before replay must fail, got ${blockedAct.status}`);

  // Replay pass
  const replay = await call('POST', '/policies/replay', {
    body: {
      scopeId: 'alpha',
      policyKey: 'ops-pay',
      revision: 1,
      testCases: [
        { id: 'tc1', action: { type: 'wire_transfer', amountVnd: 2_000_000 }, expectedDecision: 'require_approval' },
        { id: 'tc2', action: { type: 'send_invoice', amountVnd: 1_000_000 }, expectedDecision: 'allow' },
        { id: 'tc3', action: { type: 'drop_scope' }, expectedDecision: 'deny' },
      ],
    },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.passed, true);

  // Activate now succeeds
  const activated = await call('POST', '/policies/activate', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', policyKey: 'ops-pay', revision: 1, mode: 'active' },
  });
  assert.equal(activated.status, 200);
  assert.equal(activated.body.mode, 'active');

  // Evaluate opens a human interaction case for wire_transfer
  const ev = await call('POST', '/policies/evaluate', {
    body: { scopeId: 'alpha', policyKey: 'ops-pay', action: { type: 'wire_transfer', amountVnd: 15_000_000 } },
  });
  assert.equal(ev.status, 200);
  assert.equal(ev.body.decision, 'require_approval');
  assert.ok(ev.body.caseId);

  const tr = await call('POST', '/policies/cases/transition', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', caseId: ev.body.caseId, eventType: 'approved', note: 'Đã kiểm chứng chứng từ.' },
  });
  assert.equal(tr.status, 200);
  assert.equal(tr.body.status, 'approved');

  // KG versioning + temporal as-of + dedup scan
  const t1 = clock();
  const e1 = await call('POST', '/kg/entity', {
    body: { scopeId: 'alpha', externalKey: 'partner-hcm', name: 'Công ty Logistics Sài Gòn', entityType: 'partner', attributes: { tier: 'silver' }, validFrom: t1 },
  });
  assert.equal(e1.status, 200);
  const e2 = await call('POST', '/kg/entity', {
    body: { scopeId: 'alpha', externalKey: 'warehouse-q7', name: 'Kho Trung Tâm Quận 7', entityType: 'warehouse', validFrom: t1 },
  });
  assert.equal(e2.status, 200);
  const rel = await call('POST', '/kg/relation', {
    body: { scopeId: 'alpha', fromEntityId: e1.body.entityId, toEntityId: e2.body.entityId, relation: 'operates', validFrom: t1 },
  });
  assert.equal(rel.status, 200);
  const asOf = await call('GET', '/kg/as-of', { query: { scopeId: 'alpha', asOf: String(t1 + 1000) } });
  assert.equal(asOf.status, 200);
  assert.equal(asOf.body.items.length, 2);
  assert.equal(asOf.body.relations.length, 1);

  const scan = await call('POST', '/kg/dedup/scan', { body: { scopeId: 'alpha' } });
  assert.equal(scan.status, 200);

  // Document extraction over HTTP
  const mdText = '# Báo cáo Vận hành\n\nDoanh thu tháng 12 tăng 18 phần trăm.';
  const docRes = await call('POST', '/documents/extract', {
    body: { scopeId: 'alpha', filename: 'report.md', mimeType: 'text/markdown', contentBase64: Buffer.from(mdText, 'utf8').toString('base64') },
  });
  assert.equal(docRes.status, 200);
  assert.equal(docRes.body.status, 'indexed');
  assert.equal(docRes.body.format, 'md');
  assert.match(docRes.body.text, /Doanh thu tháng 12/);

  // Encrypted backup bundle + verify (admin-only)
  const bun = await call('POST', '/backup/bundle', { token: 'tok-owner', body: { scopeId: 'alpha' } });
  assert.equal(bun.status, 200);
  assert.ok(bun.body.bundleId);
  const ver = await call('POST', '/backup/verify', { token: 'tok-owner', body: { scopeId: 'alpha', bundle: bun.body } });
  assert.equal(ver.status, 200);
  assert.equal(ver.body.valid, true);

  // Rerank status & config + Health capabilities + Studio overview
  const rrSt = await call('GET', '/rerank/status', { query: { scopeId: 'alpha' } });
  assert.equal(rrSt.status, 200);
  assert.equal(rrSt.body.state, 'unavailable');
  const rrCfg = await call('POST', '/rerank/config', { token: 'tok-owner', body: { mode: 'off' } });
  assert.equal(rrCfg.status, 200);
  assert.equal(rrCfg.body.mode, 'off');

  const health = await call('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.vectorBackend, 'sqlite');
  assert.equal(health.body.capabilities.unifiedIslands, true);
  assert.equal(health.body.capabilities.multiHopGraph, true);
  assert.equal(health.body.capabilities.adaptiveAnn, true);

  // Populate 1 source + fact + vault + mental model and verify Studio overview live counts
  await call('POST', '/sources/ingest', {
    body: { scopeId: 'alpha', sourceId: 'ov-doc', content: 'Hợp đồng HD-OV-01 ký với Công ty An Bình về vận hành kho.' },
  });
  await call('POST', '/vault/fact', {
    token: 'tok-owner',
    body: { scopeId: 'alpha', subject: 'An Bình', predicate: 'trạng thái', value: 'hoạt động', authorityRank: 4 },
  });
  await call('POST', '/mental-models/compile', {
    body: { scopeId: 'alpha', modelKey: 'ov-model', topic: 'Công ty An Bình HD-OV-01' },
  });

  const ov = await call('GET', '/studio/overview', { query: { scopeId: 'alpha' } });
  assert.equal(ov.status, 200);
  assert.equal(ov.body.sources, 1);
  assert.equal(ov.body.records, 1);
  assert.equal(ov.body.facts.active, 1);
  assert.equal(ov.body.mentalModels.active, 1);
  assert.ok(ov.body.graph.edges > 0);
  assert.ok(ov.body.islandKeys > 0);
  assert.equal(ov.body.reranker.state, 'off');
});

test('MCP new tools, public index exports, Adaptive ANN promotion, and external vectorBackend wiring', async (t) => {
  // 1. Verify all new public API exports from src/index.js
  for (const sym of [
    'AdaptiveVectorIndex', 'EmbeddingRouter', 'OpenAICompatibleProvider', 'GeminiEmbeddingProvider', 'VoyageEmbeddingProvider',
    'SqliteVectorBackend', 'QdrantVectorBackend', 'PgVectorBackend', 'createVectorBackend',
    'extractDocument', 'HttpLlmReflector', 'DeepseaClient', 'createClient',
    'installAgentIntegration', 'uninstallAgentIntegration', 'generateAgentConfig', 'SUPPORTED_AGENTS',
    'runUpgradeBenchmarkSuite', 'formatBenchmarkMarkdown', 'SCENARIO_PACKS',
  ]) {
    assert.ok(PublicApi[sym] !== undefined, `index.js must export ${sym}`);
  }

  // 2. Test new MCP tools via handleMcpMessage
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  t.after(() => e.close());
  const ctx = { principalId: 'alice', deviceLocal: false };

  const mcpCall = async (name, args) => {
    const res = await handleMcpMessage(e, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }, ctx);
    assert.equal(res.result.isError, false, `MCP tool ${name} failed: ${res.result.content[0].text}`);
    return JSON.parse(res.result.content[0].text);
  };

  await mcpCall('memory_ingest', { scopeId: 'acme', sourceId: 'mcp-s1', content: 'Dự án Hải Đăng triển khai hệ thống lưu trữ mã HD-MCP-01 tại Đà Nẵng.' });
  await e.drainQueue({ scopeId: 'acme' });

  const factOut = await mcpCall('memory_fact_record', { scopeId: 'acme', subject: 'Dự án Hải Đăng', predicate: 'mã hệ thống', value: 'HD-MCP-01', authorityRank: 3 });
  assert.ok(factOut.factId);

  e.createVaultNode({ scopeId: 'acme', principalId: 'owner', branchId: 'mcp-v', label: 'MCP Vault' });
  const vw = await mcpCall('memory_vault_write', { scopeId: 'acme', branchId: 'mcp-v', text: 'Ghi chú triển khai Hải Đăng tại Đà Nẵng.' });
  assert.ok(vw.recordId);

  const vp = await mcpCall('memory_vault_pack', { scopeId: 'acme', branchIds: ['mcp-v'], maxChars: 2000 });
  assert.match(vp.xml, /Hải Đăng/);

  const mmc = await mcpCall('memory_mental_model', { scopeId: 'acme', action: 'compile', modelKey: 'hai-dang', topic: 'Dự án Hải Đăng Đà Nẵng' });
  assert.equal(mmc.savedModel.modelKey, 'hai-dang');
  const mml = await mcpCall('memory_mental_model', { scopeId: 'acme', action: 'list' });
  assert.equal(mml.items.length, 1);
  const mmg = await mcpCall('memory_mental_model', { scopeId: 'acme', action: 'get', modelKey: 'hai-dang' });
  assert.equal(mmg.modelKey, 'hai-dang');

  const refl = await mcpCall('memory_reflect', { scopeId: 'acme', query: 'Dự án Hải Đăng' });
  assert.equal(refl.abstained, false);

  const rl = await mcpCall('memory_recall_layered', { scopeId: 'acme', query: 'Dự án Hải Đăng', depth: 'L0' });
  assert.equal(rl.abstained, false);

  const br = await mcpCall('memory_browse', { scopeId: 'acme' });
  assert.ok(br.sources.length >= 1);

  const dr = await mcpCall('memory_drill_down', { scopeId: 'acme', sourceId: 'mcp-s1', layer: 'L1' });
  assert.equal(dr.chunks.length, 1);

  e.recordChatTurn({ scopeId: 'acme', threadId: 'th-mcp', userText: 'Đà Nẵng giao hàng mấy giờ?', assistantText: 'Đà Nẵng giao hàng lúc 9 giờ sáng.', targetBranchId: 'mcp-v', threshold: 1, principalId: 'alice' });
  const dbatch = await mcpCall('memory_distill_batch', { scopeId: 'acme', threadId: 'th-mcp', targetBranchId: 'mcp-v' });
  assert.ok(dbatch.recordsWritten >= 1);

  e.upsertEntityVersion({ scopeId: 'acme', externalKey: 'k-hd', name: 'Dự án Hải Đăng', entityType: 'project', principalId: 'alice' });
  const kgOut = await mcpCall('memory_kg_as_of', { scopeId: 'acme', query: 'Hải Đăng' });
  assert.equal(kgOut.items.length, 1);

  // 3. Adaptive ANN promotion (annThreshold: 20 -> ivf-int8)
  const annEngine = makeEngine({ annThreshold: 20, grants: { ann: { alice: 'rw' } } });
  t.after(() => annEngine.close());
  for (let i = 0; i < 24; i += 1) {
    annEngine.ingestSource({
      scopeId: 'ann',
      principalId: 'alice',
      sourceId: `ann-${i}`,
      content: i === 17
        ? 'Trạm biến áp Vĩnh Long công suất 500MW mã TBA-VL17 vận hành ổn định.'
        : `Bản ghi vận hành chuẩn số ${i} tại phân xưởng lắp ráp khu vực miền Bắc.`,
      extractLessons: false,
    });
  }
  await annEngine.drainQueue({ scopeId: 'ann', batch: 50 });
  const annIdx = annEngine.vectorIndex('ann');
  assert.equal(annIdx.mode, 'ivf-int8', 'AdaptiveVectorIndex must activate ivf-int8 when >= annThreshold');
  const annRec = await annEngine.recall({ scopeId: 'ann', principalId: 'alice', query: 'Trạm biến áp Vĩnh Long TBA-VL17' });
  assert.equal(annRec.abstained, false);
  assert.match(annRec.items[0].text, /TBA-VL17/);

  // 4. External vectorBackend spy verifies upsert on drain, search on recall, invalidate on retract
  let upsertedCount = 0;
  let searchedCount = 0;
  let invalidatedCount = 0;
  const mockBackend = {
    type: 'qdrant',
    async upsert(_scopeId, _model, items) {
      upsertedCount += items.length;
      return { upserted: items.length };
    },
    async search(scopeId, model, queryVec, opts) {
      searchedCount += 1;
      const fallback = new PublicApi.SqliteVectorBackend({ db: vbEngine.db });
      return fallback.search(scopeId, model, queryVec, opts);
    },
    async invalidate(_scopeId, ids) {
      invalidatedCount += ids.length;
      return { invalidated: ids.length };
    },
  };
  const vbEngine = makeEngine({ vectorBackend: mockBackend, grants: { vb: { alice: 'rw' } } });
  t.after(() => vbEngine.close());
  assert.equal(vbEngine.status().vectorBackend, 'qdrant');
  vbEngine.ingestSource({ scopeId: 'vb', principalId: 'alice', sourceId: 'vb-1', content: 'Cảng Hải Phòng bốc dỡ 450 container hàng xuất khẩu.' });
  await vbEngine.drainQueue({ scopeId: 'vb' });
  assert.equal(upsertedCount, 1);
  const vbRec = await vbEngine.recall({ scopeId: 'vb', principalId: 'alice', query: 'Cảng Hải Phòng 450 container' });
  assert.equal(searchedCount, 1);
  assert.match(vbRec.items[0].text, /450 container/);
  vbEngine.retractSource({ scopeId: 'vb', principalId: 'alice', sourceId: 'vb-1' });
  assert.equal(invalidatedCount, 1);
});

test('CLI init (--dry-run), reflect, and eval exit with code 0 and valid output', (t) => {
  const dir = tempDir(t);
  const runCli = (args, env = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DEEPSEA_ENCRYPTION_KEY: KEY, DEEPSEA_PRINCIPAL_ID: 'owner', DEEPSEA_OWNERS: 'owner', ...env },
  });

  // 1. deepsea init --agent claude-code --dir <tmp> --dry-run
  const initRes = runCli(['init', '--agent', 'claude-code', '--dir', dir, '--scope', 'alpha', '--dry-run']);
  assert.equal(initRes.status, 0, initRes.stderr);
  const initJson = JSON.parse(initRes.stdout);
  assert.equal(initJson.action, 'dry_run');
  assert.equal(initJson.agent, 'claude-code');
  assert.match(initJson.preview, /deepsea-memory/);

  // 2. deepsea reflect on a file DB
  const dbPath = join(dir, 'cli-v2.db');
  const notePath = join(dir, 'note.txt');
  const e = makeEngine({ dbPath, encryptionKey: KEY, owners: ['owner'] });
  e.ingestSource({ scopeId: 'alpha', principalId: 'owner', sourceId: 'cli-s1', content: 'Đội hạ tầng vận hành cụm máy chủ Hà Nội với SLA 99.95 phần trăm.' });
  e.close();
  assert.ok(notePath);
  const reflRes = runCli(['reflect', '--db', dbPath, '--scope', 'alpha', '--query', 'cụm máy chủ Hà Nội SLA', '--save', 'ha-noi-sla']);
  assert.equal(reflRes.status, 0, reflRes.stderr);
  const reflJson = JSON.parse(reflRes.stdout);
  assert.equal(reflJson.abstained, false);
  assert.equal(reflJson.savedModel.modelKey, 'ha-noi-sla');

  // 3. deepsea eval --format json
  const evalRes = runCli(['eval', '--format', 'json']);
  assert.equal(evalRes.status, 0, evalRes.stderr);
  const evalJson = JSON.parse(evalRes.stdout);
  assert.equal(evalJson.quick, true);
  assert.equal(evalJson.overall.scopeLeaks, 0);
  assert.ok(evalJson.packs.vi_diacritics.top5 >= 0.8);
});

test('Security adversarial probes across ALL new HTTP routes — cross-scope 403, private channel isolation, and bounded session write block', async (t) => {
  const { call, engine } = await serveV2(t);

  // Seed alpha with public + private sources, private lesson, private episode, vault, mental model, KG entity, policy
  engine.ingestSource({
    scopeId: 'alpha',
    principalId: 'alice',
    sourceId: 'pub-sec',
    content: 'Tài liệu công khai dự án Bảo Vệ của alpha về quy chuẩn vận hành.',
    extractLessons: false,
  });
  engine.ingestSource({
    scopeId: 'alpha',
    principalId: 'alice',
    sourceId: 'priv-sec',
    channelType: 'private',
    content: 'Ghi chú thiết bị riêng tư tuyệt mật PRIV_V2_CANARY_9944 của dự án Bảo Vệ.',
    extractLessons: false,
  });
  engine.recordLesson({
    scopeId: 'alpha',
    principalId: 'alice',
    branch: 'directive',
    text: 'Bài học riêng tư tuyệt mật PRIV_LESSON_CANARY_8822 cho dự án Bảo Vệ.',
    sourceIds: ['priv-sec'],
  });
  const privEp = engine.recordEpisode({
    scopeId: 'alpha',
    principalId: 'alice',
    abstract: 'Ký ức tập riêng tư PRIV_EPISODE_CANARY_7733 về dự án Bảo Vệ.',
    fullSummary: 'Chi tiết riêng tư PRIV_EPISODE_CANARY_7733 chỉ lưu cục bộ.',
    topics: ['Bảo Vệ'],
    channelType: 'private',
  });
  engine.createVaultNode({ scopeId: 'alpha', principalId: 'owner', branchId: 'sec-v', label: 'Sec' });
  engine.writeVaultRecord({ scopeId: 'alpha', principalId: 'alice', branchId: 'sec-v', text: 'Nội dung vault của alpha.' });
  await engine.compileMentalModel({ scopeId: 'alpha', modelKey: 'sec-mm', topic: 'dự án Bảo Vệ', principalId: 'alice' });
  await engine.drainQueue({ scopeId: 'alpha' });

  // 1. Cross-scope probes: bob (only granted beta) targeting alpha MUST receive 403 (E-deepsea-memory-js-004) on ALL new routes!
  const crossScopeCalls = [
    ['POST', '/recall/layered', { body: { scopeId: 'alpha', query: 'Bảo Vệ' } }],
    ['GET', '/hierarchy/browse', { query: { scopeId: 'alpha' } }],
    ['GET', '/hierarchy/drill', { query: { scopeId: 'alpha', sourceId: 'pub-sec', layer: 'L1' } }],
    ['POST', '/reflect', { body: { scopeId: 'alpha', query: 'Bảo Vệ' } }],
    ['POST', '/mental-models/compile', { body: { scopeId: 'alpha', modelKey: 'x', topic: 'Bảo Vệ' } }],
    ['GET', '/mental-models/list', { query: { scopeId: 'alpha' } }],
    ['GET', '/mental-models/get', { query: { scopeId: 'alpha', modelKey: 'sec-mm' } }],
    ['GET', '/graph/stats', { query: { scopeId: 'alpha' } }],
    ['POST', '/graph/backfill', { body: { scopeId: 'alpha' } }],
    ['GET', '/rerank/status', { query: { scopeId: 'alpha' } }],
    ['GET', '/studio/overview', { query: { scopeId: 'alpha' } }],
    ['PUT', '/vault/branch-policy', { body: { scopeId: 'alpha', branchId: 'sec-v', snapEnabled: true } }],
    ['GET', '/vault/branch-policy', { query: { scopeId: 'alpha', branchId: 'sec-v' } }],
    ['POST', '/vault/trash', { body: { scopeId: 'alpha', branchId: 'sec-v', mode: 'to_trash' } }],
    ['POST', '/vault/pack', { body: { scopeId: 'alpha', branchIds: ['sec-v'] } }],
    ['GET', '/vault/conflicts', { query: { scopeId: 'alpha' } }],
    ['POST', '/vault/conflicts/resolve', { body: { scopeId: 'alpha', conflictId: 'cf_1', choice: 'reject' } }],
    ['POST', '/distill/turn', { body: { scopeId: 'alpha', threadId: 't1', userText: 'a', assistantText: 'b' } }],
    ['GET', '/distill/status', { query: { scopeId: 'alpha' } }],
    ['POST', '/distill/run', { body: { scopeId: 'alpha', threadId: 't1' } }],
    ['POST', '/distill/cancel', { body: { scopeId: 'alpha', threadId: 't1' } }],
    ['POST', '/episodic/record', { body: { scopeId: 'alpha', abstract: 'a', fullSummary: 'b' } }],
    ['POST', '/episodic/inject', { body: { scopeId: 'alpha', query: 'Bảo Vệ' } }],
    ['GET', '/episodic/expand', { query: { scopeId: 'alpha', episodeId: privEp.episodeId } }],
    ['POST', '/episodic/prune', { body: { scopeId: 'alpha' } }],
    ['POST', '/episodic/dream', { body: { scopeId: 'alpha' } }],
    ['POST', '/associative/run', { body: { scopeId: 'alpha', toolOutput: 'Bảo Vệ' } }],
    ['GET', '/associative/traces', { query: { scopeId: 'alpha' } }],
    ['POST', '/passive/config', { body: { scopeId: 'alpha', channelId: 'c1', enabled: true } }],
    ['POST', '/passive/ingest', { body: { scopeId: 'alpha', channelId: 'c1', messages: [{ text: 'hello' }] } }],
    ['GET', '/passive/queue', { query: { scopeId: 'alpha' } }],
    ['POST', '/passive/review', { body: { scopeId: 'alpha', itemId: 'p1', decision: 'approve' } }],
    ['POST', '/passive/delete', { body: { scopeId: 'alpha', itemId: 'p1' } }],
    ['POST', '/kg/entity', { body: { scopeId: 'alpha', externalKey: 'k1', name: 'X' } }],
    ['POST', '/kg/relation', { body: { scopeId: 'alpha', fromEntityId: 'e1', toEntityId: 'e2', relation: 'r' } }],
    ['GET', '/kg/as-of', { query: { scopeId: 'alpha' } }],
    ['POST', '/kg/dedup/scan', { body: { scopeId: 'alpha' } }],
    ['POST', '/kg/dedup/resolve', { body: { scopeId: 'alpha', proposalId: 'pr1', choice: 'dismiss' } }],
    ['POST', '/facts/extended', { body: { scopeId: 'alpha', subject: 'a', predicate: 'b', value: 'c' } }],
    ['POST', '/policies/draft', { body: { scopeId: 'alpha', policyKey: 'p1', spec: {} } }],
    ['POST', '/policies/replay', { body: { scopeId: 'alpha', policyKey: 'p1', revision: 1, testCases: [] } }],
    ['POST', '/policies/activate', { body: { scopeId: 'alpha', policyKey: 'p1', revision: 1, mode: 'active' } }],
    ['POST', '/policies/evaluate', { body: { scopeId: 'alpha', policyKey: 'p1', action: { type: 'x' } } }],
    ['POST', '/policies/cases/transition', { body: { scopeId: 'alpha', caseId: 'c1', eventType: 'approved' } }],
    ['POST', '/backup/bundle', { body: { scopeId: 'alpha' } }],
    ['POST', '/backup/verify', { body: { scopeId: 'alpha', bundle: {} } }],
    ['POST', '/documents/extract', { body: { scopeId: 'alpha', filename: 'a.txt', contentBase64: Buffer.from('hi').toString('base64') } }],
  ];
  for (const [method, path, opts] of crossScopeCalls) {
    const res = await call(method, path, { token: 'tok-bob', ...opts });
    assert.equal(res.status, 403, `cross-scope ${method} ${path} must return 403, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code(4), `cross-scope ${method} ${path} must return code 004`);
  }

  // 2. Private channel data MUST NEVER leak over HTTP even when client injects deviceLocal: true
  const privateCanaries = ['PRIV_V2_CANARY_9944', 'PRIV_LESSON_CANARY_8822', 'PRIV_EPISODE_CANARY_7733'];
  const assertNoPrivLeak = (label, res) => {
    const raw = JSON.stringify(res.body);
    for (const canary of privateCanaries) {
      assert.equal(raw.includes(canary), false, `${label} leaked private canary ${canary}`);
    }
  };

  assertNoPrivLeak('POST /recall', await call('POST', '/recall', { body: { scopeId: 'alpha', query: 'ghi chú thiết bị riêng tư tuyệt mật Bảo Vệ', deviceLocal: true } }));
  assertNoPrivLeak('POST /recall/layered', await call('POST', '/recall/layered', { body: { scopeId: 'alpha', query: 'ghi chú thiết bị riêng tư tuyệt mật Bảo Vệ', depth: 'L2', deviceLocal: true } }));
  assertNoPrivLeak('GET /hierarchy/browse', await call('GET', '/hierarchy/browse', { query: { scopeId: 'alpha', deviceLocal: 'true' } }));
  const privDrill = await call('GET', '/hierarchy/drill', { query: { scopeId: 'alpha', sourceId: 'priv-sec', layer: 'L1', deviceLocal: 'true' } });
  assert.equal(privDrill.status, 404);
  assertNoPrivLeak('GET /hierarchy/drill', privDrill);
  assertNoPrivLeak('POST /reflect', await call('POST', '/reflect', { body: { scopeId: 'alpha', query: 'ghi chú thiết bị riêng tư tuyệt mật Bảo Vệ', deviceLocal: true } }));
  assertNoPrivLeak('POST /episodic/inject', await call('POST', '/episodic/inject', { body: { scopeId: 'alpha', query: 'ký ức tập riêng tư Bảo Vệ cục bộ', threshold: 0.01, deviceLocal: true } }));
  const privExpand = await call('GET', '/episodic/expand', { query: { scopeId: 'alpha', episodeId: privEp.episodeId, deviceLocal: 'true' } });
  assert.equal(privExpand.status, 404);
  assertNoPrivLeak('GET /episodic/expand', privExpand);
  const ovPriv = await call('GET', '/studio/overview', { query: { scopeId: 'alpha', deviceLocal: 'true' } });
  assert.equal(ovPriv.body.sources, 1, 'studio overview over HTTP must exclude private source even with deviceLocal=true');
  assert.equal(ovPriv.body.lessons, 0, 'studio overview over HTTP must exclude private lesson');
  assertNoPrivLeak('GET /studio/overview', ovPriv);
  const bundlePriv = await call('POST', '/backup/bundle', { token: 'tok-owner', body: { scopeId: 'alpha', deviceLocal: true } });
  assert.equal(bundlePriv.status, 200);
  assertNoPrivLeak('POST /backup/bundle', bundlePriv);

  // 3. Bounded public session MUST be blocked (403, E-deepsea-memory-js-011) from writing mental models, distill, episodic, KG & policies
  const boundedWrites = [
    ['POST', '/mental-models/compile', { scopeId: 'alpha', modelKey: 'pub-mm', topic: 'Bảo Vệ' }],
    ['POST', '/reflect', { scopeId: 'alpha', query: 'Bảo Vệ', saveAsModelKey: 'pub-mm2' }],
    ['POST', '/distill/turn', { scopeId: 'alpha', threadId: 't-pub', userText: 'Hỏi về vận hành?', assistantText: 'Vận hành bình thường.' }],
    ['POST', '/distill/run', { scopeId: 'alpha', threadId: 't-pub' }],
    ['POST', '/distill/cancel', { scopeId: 'alpha', threadId: 't-pub' }],
    ['PUT', '/vault/branch-policy', { scopeId: 'alpha', branchId: 'sec-v', snapEnabled: true }],
    ['POST', '/vault/trash', { scopeId: 'alpha', branchId: 'sec-v', mode: 'to_trash' }],
    ['POST', '/episodic/record', { scopeId: 'alpha', abstract: 'Ghi từ phiên công khai', fullSummary: 'Chi tiết phiên công khai' }],
    ['POST', '/episodic/dream', { scopeId: 'alpha' }],
    ['POST', '/passive/ingest', { scopeId: 'alpha', channelId: 'z1', messages: [{ text: 'Tin nhắn công khai' }] }],
    ['POST', '/kg/entity', { scopeId: 'alpha', externalKey: 'k-pub', name: 'Công ty Public' }],
    ['POST', '/facts/extended', { scopeId: 'alpha', subject: 'Public', predicate: 'test', value: 'blocked' }],
    ['POST', '/policies/draft', { scopeId: 'alpha', policyKey: 'pub-pol', spec: { description: 'pub' } }],
    ['POST', '/policies/evaluate', { scopeId: 'alpha', policyKey: 'pub-pol', action: { type: 'send_invoice' } }],
  ];
  for (const [method, path, body] of boundedWrites) {
    const res = await call(method, path, { token: 'tok-public', body });
    assert.equal(res.status, 403, `bounded session ${method} ${path} must return 403, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code(11), `bounded session ${method} ${path} must return code 011`);
  }
});
