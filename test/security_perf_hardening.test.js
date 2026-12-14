import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpHandler, BASE } from '../src/http_server.js';
import { handleMcpMessage } from '../src/mcp_server.js';
import { QdrantVectorBackend } from '../src/vector_backends.js';
import { EmbeddingRouter, OpenAICompatibleProvider } from '../src/embedding_router.js';
import { code, makeEngine } from './helpers.js';

async function withHttpServer(engine, opts, fn) {
  const server = createServer(createHttpHandler(engine, opts));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}${BASE}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function reqJson(baseUrl, method, path, token, body = null) {
  const headers = { authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  return { status: res.status, data: await res.json() };
}

test('HTTP and MCP strip client now; bounded session blocked from /episodic/prune', async () => {
  let clock = Date.parse('2026-06-01T00:00:00Z');
  const e = makeEngine({
    now: () => clock,
    grants: { acme: { alice: 'rw', pubbot: 'rw' } },
  });
  e.setBoundedSession({ target: 'pubbot', bounded: true, principalId: 'owner' });

  const ep = e.recordEpisode({
    scopeId: 'acme',
    sessionId: 'sess-p01',
    abstract: 'Tóm tắt phiên họp kiểm toán kho miền Nam.',
    fullSummary: 'Đội kiểm toán thống nhất lịch kiểm kê kho miền Nam vào thứ sáu.',
    topics: ['kiem-toan', 'kho-mien-nam'],
    ttlDays: 30,
    principalId: 'alice',
  });

  await withHttpServer(e, {
    tokens: {
      'tok-alice': { principalId: 'alice', kind: 'internal' },
      'tok-pub': { principalId: 'pubbot', kind: 'public' },
    },
  }, async (baseUrl) => {
    // Client attempts to spoof now=9e15 over HTTP to purge live episodes
    const spoof = await reqJson(baseUrl, 'POST', '/episodic/prune', 'tok-alice', {
      scopeId: 'acme',
      now: 9e15,
    });
    assert.equal(spoof.status, 200);
    assert.equal(spoof.data.purged, 0, 'HTTP must strip client now so live episodes are not purged');

    // Episode must still be alive
    const exp = e.expandEpisode({ scopeId: 'acme', episodeId: ep.episodeId, principalId: 'alice' });
    assert.match(exp.fullSummary, /kho miền Nam/);

    // Bounded/public session must be rejected on /episodic/prune by assertSharedWrite (E-011)
    const boundedRes = await reqJson(baseUrl, 'POST', '/episodic/prune', 'tok-pub', {
      scopeId: 'acme',
    });
    assert.equal(boundedRes.status, 403);
    assert.equal(boundedRes.data.code, code(11));

    // Also verify HTTP strips now on /recall (cannot bypass fact valid_until)
    e.recordFact({
      scopeId: 'acme',
      subject: 'Khuyến mãi hè',
      predicate: 'mức giảm',
      value: '25 phần trăm',
      validFrom: clock - 10_000,
      validUntil: clock + 5_000,
      principalId: 'alice',
    });
    clock += 10_000; // fact is now expired
    const recSpoof = await reqJson(baseUrl, 'POST', '/recall', 'tok-alice', {
      scopeId: 'acme',
      query: 'Khuyến mãi hè mức giảm',
      now: clock - 8_000, // attempting to rewind clock over HTTP
    });
    assert.equal(recSpoof.status, 200);
    assert.equal((recSpoof.data.verifiedFacts || []).length, 0, 'expired fact must not resurrect via HTTP now');
  });

  // MCP must also strip client now on memory_recall
  const mcpRes = await handleMcpMessage(e, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'memory_recall',
      arguments: { scopeId: 'acme', query: 'Khuyến mãi hè mức giảm', now: clock - 8_000 },
    },
  }, { principalId: 'alice' });
  const parsed = JSON.parse(mcpRes.result.content[0].text);
  assert.equal((parsed.verifiedFacts || []).length, 0, 'MCP must strip client now');
});

test('scope-rw principal with only r on branch X cannot overwrite or move X mental model', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'rw' } } });
  e.createVaultNode({ scopeId: 'acme', branchId: 'secret-x', label: 'Secret X', principalId: 'owner' });
  e.createVaultNode({ scopeId: 'acme', branchId: 'public-y', label: 'Public Y', principalId: 'owner' });
  e.setVaultAcl({ scopeId: 'acme', branchId: 'secret-x', target: 'alice', mode: 'rw', principalId: 'owner' });
  e.setVaultAcl({ scopeId: 'acme', branchId: 'secret-x', target: 'bob', mode: 'r', principalId: 'owner' });
  e.setVaultAcl({ scopeId: 'acme', branchId: 'public-y', target: 'bob', mode: 'rw', principalId: 'owner' });

  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'src-mm-1',
    content: 'Kế hoạch mở rộng kho Đà Nẵng năm 2026 ưu tiên băng chuyền tự động.',
    principalId: 'alice',
  });
  await e.drainQueue({ scopeId: 'acme', batch: 50 });

  const compiled = await e.compileMentalModel({
    scopeId: 'acme',
    modelKey: 'danang-plan',
    branchId: 'secret-x',
    topic: 'kế hoạch mở rộng kho Đà Nẵng',
    title: 'Kế hoạch kho Đà Nẵng',
    principalId: 'alice',
  });
  assert.equal(compiled.savedModel.branchId, 'secret-x');

  // Bob has scope rw + branch r on secret-x + branch rw on public-y -> MUST fail trying to overwrite/move model
  await assert.rejects(
    () => e.reflect({
      scopeId: 'acme',
      query: 'kế hoạch mở rộng kho Đà Nẵng',
      saveAsModelKey: 'danang-plan',
      branchId: 'public-y',
      principalId: 'bob',
    }),
    (err) => err.code === code(4) || err.code === code(9),
  );

  // Also fail trying to move model out to branchId = null
  await assert.rejects(
    () => e.reflect({
      scopeId: 'acme',
      query: 'kế hoạch mở rộng kho Đà Nẵng',
      saveAsModelKey: 'danang-plan',
      branchId: null,
      principalId: 'bob',
    }),
    (err) => err.code === code(4) || err.code === code(9),
  );

  // Model remains intact on secret-x at revision 1
  const intact = e.getMentalModel({ scopeId: 'acme', modelKey: 'danang-plan', principalId: 'alice' });
  assert.equal(intact.branchId, 'secret-x');
  assert.equal(intact.revision, 1);
});

test('_trash branch excluded from recall/island sync; distiller trash/merge bumps version & updates island_keys', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.createVaultNode({ scopeId: 'acme', branchId: 'ops', label: 'Ops', principalId: 'owner' });
  e.writeVaultRecord({
    scopeId: 'acme',
    branchId: 'ops',
    text: 'Mã mật khẩu kho cũ ALPHA-TRASH-991 không được dùng lại.',
    principalId: 'alice',
  });

  // Before trash: visible via recall
  const before = await e.recall({ scopeId: 'acme', query: 'ALPHA-TRASH-991', principalId: 'bob' });
  assert.equal(before.vaultMatches.length, 1);

  const verBefore = e.db.prepare('SELECT version FROM scope_data_versions WHERE scope_id = ?').get('acme')?.version || 0;
  const trashed = e.trashBranch({ scopeId: 'acme', branchId: 'ops', mode: 'to_trash', principalId: 'alice' });
  assert.equal(trashed.mode, 'to_trash');
  assert.equal(trashed.movedRecords, 1);
  const verAfter = e.db.prepare('SELECT version FROM scope_data_versions WHERE scope_id = ?').get('acme')?.version || 0;
  assert.ok(verAfter > verBefore, 'trashBranch must bump scope_data_versions');

  // After to_trash: MUST NOT come back in recall or searchAuthorizedVault
  const after = await e.recall({ scopeId: 'acme', query: 'ALPHA-TRASH-991', principalId: 'bob' });
  assert.equal(after.vaultMatches.length, 0, 'trashed vault record must never appear in recall');
  assert.ok(!after.context.includes('ALPHA-TRASH-991'));

  const directSearch = e.searchAuthorizedVault({ scopeId: 'acme', query: 'ALPHA-TRASH-991', principalId: 'bob' });
  assert.equal(directSearch.items.length, 0, '_trash must be excluded from searchAuthorizedVault');

  // Verify no island_keys entries remain for _trash records
  const trashIds = trashed.recordIds;
  const indexedTrash = e.db.prepare("SELECT COUNT(*) AS n FROM island_keys WHERE scope_id = 'acme' AND item_kind = 'vault' AND item_id = ?").get(trashIds[0]).n;
  assert.equal(indexedTrash, 0, '_trash copies must never enter island_keys');
});

test('configurePassiveChannel blocks bounded/public sessions via assertSharedWrite', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', pubbot: 'rw' } } });
  e.setBoundedSession({ target: 'pubbot', bounded: true, principalId: 'owner' });

  await withHttpServer(e, {
    tokens: {
      'tok-pub': { principalId: 'pubbot', kind: 'public' },
      'tok-alice': { principalId: 'alice', kind: 'internal' },
    },
  }, async (baseUrl) => {
    const blocked = await reqJson(baseUrl, 'POST', '/passive/config', 'tok-pub', {
      scopeId: 'acme',
      channelId: 'ch-zalo-1',
      enabled: true,
      reviewMode: false,
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, code(11));

    const allowed = await reqJson(baseUrl, 'POST', '/passive/config', 'tok-alice', {
      scopeId: 'acme',
      channelId: 'ch-zalo-1',
      enabled: true,
      reviewMode: true,
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.data.enabled, true);
  });
});

test('reflect with recordContradictionsAsDisputes forces deviceLocal=false and never leaks private channel into shared facts', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'priv-c1',
    content: 'Ngân sách bí mật dự án Phoenix là 500 triệu đồng.',
    channelType: 'private',
    eventDate: '2026-01-01',
    principalId: 'alice',
  });
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'priv-c2',
    content: 'Ngân sách bí mật dự án Phoenix là 900 triệu đồng.',
    channelType: 'private',
    eventDate: '2026-02-01',
    principalId: 'alice',
  });
  await e.drainQueue({ scopeId: 'acme', batch: 50 });

  const res = await e.reflect({
    scopeId: 'acme',
    query: 'ngân sách bí mật dự án Phoenix',
    deviceLocal: true,
    recordContradictionsAsDisputes: true,
    principalId: 'alice',
  });
  assert.equal(res.abstained, true, 'only private sources exist -> must abstain when writesShared is true');

  const mcpRes = await handleMcpMessage(e, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'memory_reflect',
      arguments: { scopeId: 'acme', query: 'ngân sách bí mật dự án Phoenix', recordContradictionsAsDisputes: true },
    },
  }, { principalId: 'alice', deviceLocal: true });
  const mcpParsed = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(mcpParsed.abstained, true);

  const bobFacts = e.listFacts({ scopeId: 'acme', principalId: 'bob' }).items;
  assert.equal(bobFacts.length, 0, 'private excerpts must NEVER leak into shared facts');
});

test('registerScheduledJob enforces rw/admin minimum and protects existing creator_principal_id', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', mallory: 'rw', reader: 'r' } } });

  assert.throws(
    () => e.registerScheduledJob({
      scopeId: 'acme',
      jobKey: 'job-r',
      kind: 'consolidate',
      intervalMs: 60_000,
      requiredMode: 'r',
      principalId: 'reader',
    }),
    (err) => err.code === code(4),
  );

  assert.throws(
    () => e.registerScheduledJob({
      scopeId: 'acme',
      jobKey: 'job-r2',
      kind: 'consolidate',
      intervalMs: 60_000,
      requiredMode: 'r',
      principalId: 'alice',
    }),
    (err) => err.code === 'INVALID_REQUEST',
  );

  const created = e.registerScheduledJob({
    scopeId: 'acme',
    jobKey: 'nightly-job',
    kind: 'consolidate',
    intervalMs: 60_000,
    requiredMode: 'rw',
    principalId: 'alice',
  });
  assert.equal(created.creatorPrincipalId, 'alice');

  assert.throws(
    () => e.registerScheduledJob({
      scopeId: 'acme',
      jobKey: 'nightly-job',
      kind: 'consolidate',
      intervalMs: 120_000,
      requiredMode: 'rw',
      principalId: 'mallory',
    }),
    (err) => err.code === code(9),
  );

  // Owner updates alice's job -> creator re-binds to owner so modified config never executes under previous principal
  const updatedByOwner = e.registerScheduledJob({
    scopeId: 'acme',
    jobKey: 'nightly-job',
    kind: 'consolidate',
    intervalMs: 120_000,
    requiredMode: 'rw',
    principalId: 'owner',
  });
  assert.equal(updatedByOwner.creatorPrincipalId, 'owner');

  // Non-owner scope admin CANNOT modify an owner-created scheduled job
  e.grantScope({ scopeId: 'acme', target: 'boss', mode: 'admin', principalId: 'owner' });
  assert.throws(
    () => e.registerScheduledJob({
      scopeId: 'acme',
      jobKey: 'nightly-job',
      kind: 'consolidate',
      intervalMs: 10_000,
      requiredMode: 'rw',
      principalId: 'boss',
    }),
    (err) => err.code === code(9),
  );
});

test('policy replay blocks bounded session; four-eyes blocks self-approval; authority ceiling enforced', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', boss: 'admin', pubbot: 'rw' } } });
  e.setBoundedSession({ target: 'pubbot', bounded: true, principalId: 'owner' });

  const draft = e.draftDecisionPolicy({
    scopeId: 'acme',
    policyKey: 'refunds',
    spec: {
      routing: {
        askRules: [{ id: 'big', actions: ['refund'], sensitivity: 'high' }],
        autoRules: [{ id: 'small', action: 'refund', maxAmountVnd: 100 }],
      },
      authority: {
        maxAmountVnd: 200,
        requireApprovalActions: ['big_refund'],
      },
    },
    principalId: 'owner',
  });

  // Bounded session blocked from runPolicyReplay (E-011)
  assert.throws(
    () => e.runPolicyReplay({
      scopeId: 'acme',
      policyKey: 'refunds',
      revision: draft.revision,
      testCases: [{ action: { type: 'refund', amountVnd: 50 }, expectedDecision: 'allow' }],
      principalId: 'pubbot',
    }),
    (err) => err.code === code(11),
  );

  e.runPolicyReplay({
    scopeId: 'acme',
    policyKey: 'refunds',
    revision: draft.revision,
    testCases: [{ action: { type: 'refund', amountVnd: 50 }, expectedDecision: 'allow' }],
    principalId: 'owner',
  });
  e.activateDecisionPolicy({ scopeId: 'acme', policyKey: 'refunds', revision: draft.revision, mode: 'active', principalId: 'owner' });

  // Four-eyes: opener (owner) opens a case and CANNOT self-approve
  const opened = e.evaluateOrOpenCase({
    scopeId: 'acme',
    policyKey: 'refunds',
    action: { type: 'big_refund', amountVnd: 500 },
    principalId: 'owner',
  });
  assert.equal(opened.decision, 'require_approval');
  assert.throws(
    () => e.transitionInteractionCase({
      scopeId: 'acme',
      caseId: opened.caseId,
      eventType: 'approved',
      note: 'Self approving',
      principalId: 'owner',
    }),
    (err) => err.code === code(9),
  );

  // Different admin (boss) CAN approve
  const approved = e.transitionInteractionCase({
    scopeId: 'acme',
    caseId: opened.caseId,
    eventType: 'approved',
    note: 'Independent admin approval',
    principalId: 'boss',
  });
  assert.equal(approved.status, 'approved');
});

test('cascade retract hits episodic_summaries & reflect_runs; getMentalModel hides stale; read-only autoInject does not mutate recall_count', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'src-ep-1',
    content: 'Chính sách bảo hành máy bơm nước công nghiệp là 24 tháng.',
    principalId: 'alice',
  });
  await e.drainQueue({ scopeId: 'acme', batch: 50 });

  const ep = e.recordEpisode({
    scopeId: 'acme',
    sessionId: 'sess-cas',
    abstract: 'Thảo luận bảo hành máy bơm nước 24 tháng.',
    fullSummary: 'Khách hỏi về bảo hành máy bơm nước công nghiệp 24 tháng.',
    topics: ['bao-hanh', 'may-bom'],
    sourceIds: ['src-ep-1'],
    principalId: 'alice',
  });

  // Read-only principal autoInjectEpisodic must NOT increment recall_count
  const injRead = e.autoInjectEpisodic({ scopeId: 'acme', query: 'bảo hành máy bơm', principalId: 'bob' });
  assert.equal(injRead.items.length, 1);
  const rcAfterRead = e.db.prepare('SELECT recall_count FROM episodic_summaries WHERE id = ?').get(ep.episodeId).recall_count;
  assert.equal(rcAfterRead, 0, 'read-only principal must not mutate episodic recall_count');

  // Compile mental model + create reflect_run referencing src-ep-1
  await e.compileMentalModel({
    scopeId: 'acme',
    modelKey: 'warranty-mm',
    topic: 'bảo hành máy bơm nước công nghiệp',
    principalId: 'alice',
  });

  // Retract source -> must cascade to episodic_summaries + invalidate mental model + scrub reflect_runs
  e.retractSource({ scopeId: 'acme', sourceId: 'src-ep-1', principalId: 'alice' });

  const epRow = e.db.prepare('SELECT retracted_at FROM episodic_summaries WHERE id = ?').get(ep.episodeId);
  assert.ok(epRow.retracted_at !== null, 'retractSource must cascade to episodic_summaries.retracted_at');
  assert.throws(
    () => e.expandEpisode({ scopeId: 'acme', episodeId: ep.episodeId, principalId: 'alice' }),
    (err) => err.code === 'NOT_FOUND',
  );

  // Revise another source to make a model stale, then ensure getMentalModel hides stale by default
  e.ingestSource({
    scopeId: 'acme',
    sourceId: 'src-rev-1',
    content: 'Định mức tồn kho an toàn tại kho Cần Thơ là 300 thùng sữa.',
    principalId: 'alice',
  });
  await e.drainQueue({ scopeId: 'acme', batch: 50 });
  await e.compileMentalModel({
    scopeId: 'acme',
    modelKey: 'cantho-stock',
    topic: 'định mức tồn kho kho Cần Thơ',
    principalId: 'alice',
  });
  e.reviseSource({
    scopeId: 'acme',
    sourceId: 'src-rev-1',
    revision: 1,
    content: 'Định mức tồn kho an toàn tại kho Cần Thơ nâng lên 450 thùng sữa.',
    principalId: 'alice',
  });
  assert.throws(
    () => e.getMentalModel({ scopeId: 'acme', modelKey: 'cantho-stock', principalId: 'bob' }),
    (err) => err.code === 'NOT_FOUND',
  );
  const withStale = e.getMentalModel({ scopeId: 'acme', modelKey: 'cantho-stock', principalId: 'bob', includeStale: true });
  assert.equal(withStale.status, 'stale');
});

test('islands fail-open on corrupt row, enforce maxChars budget on returned arrays, and preserve islandsOnly in recallLayered', async () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw', bob: 'r' } } });
  e.createVaultNode({ scopeId: 'acme', branchId: 'docs', label: 'Docs', principalId: 'owner' });

  for (let i = 0; i < 6; i += 1) {
    e.writeVaultRecord({
      scopeId: 'acme',
      branchId: 'docs',
      text: `Báo cáo tài chính quý ${i + 1} mã ZQ9988: ` + 'nội dung chi tiết kế toán kiểm toán đối soát công nợ '.repeat(25),
      principalId: 'alice',
    });
  }

  e.recordFact({
    scopeId: 'acme',
    subject: 'Mã ZQ9988',
    predicate: 'trạng thái',
    value: 'đã duyệt',
    principalId: 'alice',
  });
  e.db.prepare("UPDATE facts SET payload_cipher = 'corrupt-not-valid-cipher' WHERE scope_id = 'acme'").run();

  const rec = await e.recall({
    scopeId: 'acme',
    query: 'Báo cáo tài chính mã ZQ9988',
    maxChars: 600,
    principalId: 'bob',
  });
  assert.equal(rec.abstained, false);
  const totalVaultChars = rec.vaultMatches.reduce((s, v) => s + v.text.length, 0);
  assert.ok(totalVaultChars <= 600, `vaultMatches total chars (${totalVaultChars}) must respect maxChars=600`);

  const layered = await e.recallLayered({
    scopeId: 'acme',
    query: 'Báo cáo tài chính mã ZQ9988',
    maxChars: 1200,
    principalId: 'bob',
  });
  assert.equal(layered.abstained, false);
  assert.ok((layered.vaultMatches || []).length > 0, 'recallLayered must preserve island-only vaultMatches');
});

test('Qdrant & Backup reject embedded credentials and remote plaintext http, redact errors, and prune exact scope only', async () => {
  assert.throws(
    () => new QdrantVectorBackend({ endpoint: 'http://user:secret@127.0.0.1:6333', collection: 'deepsea_v2' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => new QdrantVectorBackend({ endpoint: 'http://qdrant.example.com:6333', collection: 'deepsea_v2', allowRemote: true }),
    (err) => err.code === 'INVALID_REQUEST',
  );

  const q = new QdrantVectorBackend({
    endpoint: 'https://qdrant.example.com:6333',
    collection: 'deepsea_v2',
    apiKey: 'super-secret-api-key-999',
    allowRemote: true,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED https://qdrant.example.com:6333?token=super-secret-api-key-999'); },
  });
  const h = await q.health();
  assert.equal(h.ok, false);
  assert.ok(!String(h.error).includes('super-secret-api-key-999'), 'API key must be redacted from health error');
  assert.ok(!String(h.error).includes('qdrant.example.com'), 'URL must be redacted from health error');

  const e = makeEngine({ grants: { 'scope-a': { alice: 'admin' }, 'scope-a-2': { alice: 'admin' } } });
  e.ensureScope('scope-a');
  e.ensureScope('scope-a-2');
  await assert.rejects(
    () => e.runBackupToHttp({ scopeId: 'scope-a', endpoint: 'http://user:pass@127.0.0.1:9999/bak', principalId: 'owner' }),
    (err) => err.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    () => e.runBackupToHttp({ scopeId: 'scope-a', endpoint: 'http://backup.example.com/bak', allowRemote: true, principalId: 'owner' }),
    (err) => err.code === 'INVALID_REQUEST',
  );

  const dir = mkdtempSync(join(tmpdir(), 'deepsea-bak-'));
  try {
    await e.runBackupToDisk({ scopeId: 'scope-a-2', backupDir: dir, keepLast: 5, principalId: 'owner' });
    await e.runBackupToDisk({ scopeId: 'scope-a', backupDir: dir, keepLast: 1, principalId: 'owner' });
    await e.runBackupToDisk({ scopeId: 'scope-a', backupDir: dir, keepLast: 1, principalId: 'owner' });
    const files = readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith('deepsea-scope-a-2-')), 'scope-a prune must not collide with scope-a-2');
    assert.equal(files.filter((f) => /^deepsea-scope-a-\d/.test(f)).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eraseExtendedFactsBySource reactivates superseded fact and cascades entity_relations', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  e.ingestSource({ scopeId: 'acme', sourceId: 's-kg-1', content: 'Công ty A có trụ sở tại Hà Nội.', principalId: 'alice' });
  e.ingestSource({ scopeId: 'acme', sourceId: 's-kg-2', content: 'Công ty A dời trụ sở sang Đà Nẵng.', principalId: 'alice' });

  const entA = e.upsertEntityVersion({ scopeId: 'acme', externalKey: 'org:a', name: 'Công ty A', entityType: 'org', principalId: 'alice' });
  const entB = e.upsertEntityVersion({ scopeId: 'acme', externalKey: 'place:dn', name: 'Đà Nẵng', entityType: 'place', principalId: 'alice' });
  e.addEntityRelation({ scopeId: 'acme', fromEntityId: entA.entityId, toEntityId: entB.entityId, relation: 'located_in', sourceIds: ['s-kg-2'], principalId: 'alice' });

  const f1 = e.recordExtendedFact({
    scopeId: 'acme',
    subject: 'Công ty A',
    predicate: 'trụ sở',
    value: 'Hà Nội',
    cardinality: 'one',
    verification: 'confirmed',
    sourceRefs: ['s-kg-1'],
    principalId: 'alice',
  });
  const f2 = e.recordExtendedFact({
    scopeId: 'acme',
    subject: 'Công ty A',
    predicate: 'trụ sở',
    value: 'Đà Nẵng',
    cardinality: 'one',
    verification: 'confirmed',
    sourceRefs: ['s-kg-2'],
    principalId: 'alice',
  });
  assert.notEqual(f1.factId, f2.factId);

  e.retractSource({ scopeId: 'acme', sourceId: 's-kg-2', principalId: 'alice' });
  const active = e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice' }).items;
  assert.ok(active.some((x) => x.factId === f1.factId && x.value === 'Hà Nội'), 'superseded fact f1 must be reactivated after erasing superseding source s-kg-2');

  const relCount = e.db.prepare("SELECT COUNT(*) AS n FROM kg_entity_relations WHERE scope_id = 'acme' AND retracted_at IS NULL").get().n;
  assert.equal(relCount, 0, 'entity_relations from retracted source must be cascaded');
});

test('EmbeddingRouter budget guard prevents concurrent overshoot and half-open allows single probe', async () => {
  let activeProbes = 0;
  let maxConcurrentProbes = 0;
  let shouldFail = true;
  let nowMs = 1_000_000;

  const router = new EmbeddingRouter({
    now: () => nowMs,
    breakerThreshold: 1,
    breakerCooldownMs: 1000,
    providers: [
      {
        name: 'primary',
        model: 'test-model-1',
        dim: 4,
        costPer1kTokens: 0.0008,
        embed: async (texts) => {
          activeProbes += 1;
          maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
          await new Promise((r) => setTimeout(r, 25));
          activeProbes -= 1;
          if (shouldFail) throw new Error('provider down');
          return texts.map(() => Float32Array.from([1, 0, 0, 0]));
        },
      },
      {
        name: 'local-fallback',
        model: 'local-fallback',
        dim: 4,
        embed: async (texts) => texts.map(() => Float32Array.from([0, 1, 0, 0])),
      },
    ],
  });

  await router.embed(['trip breaker']);
  nowMs += 1500;
  shouldFail = false;

  await Promise.all([
    router.embed(['probe-1']),
    router.embed(['probe-2']),
    router.embed(['probe-3']),
    router.embed(['probe-4']),
  ]);
  assert.equal(maxConcurrentProbes, 1, 'half-open breaker must allow at most 1 concurrent probe');

  // Concurrent budget guard reservation: 4 concurrent requests against budget only allowing 1 call
  let primaryBudgetCalls = 0;
  const routerBudget = new EmbeddingRouter({
    maxBudgetUsd: 0.0015,
    providers: [
      {
        name: 'paid',
        model: 'paid-1',
        dim: 4,
        pricePerMillionTokensUsd: 100, // 10 tokens => $0.001 per call
        embed: async (texts) => {
          primaryBudgetCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return texts.map(() => Float32Array.from([1, 0, 0, 0]));
        },
      },
      {
        name: 'local-fallback',
        model: 'local-fallback',
        dim: 4,
        embed: async (texts) => texts.map(() => Float32Array.from([0, 1, 0, 0])),
      },
    ],
  });
  await Promise.all([
    routerBudget.embed(['a'.repeat(40)]),
    routerBudget.embed(['b'.repeat(40)]),
    routerBudget.embed(['c'.repeat(40)]),
    routerBudget.embed(['d'.repeat(40)]),
  ]);
  assert.ok(primaryBudgetCalls <= 1, `concurrent budget reservation must prevent overshoot (got ${primaryBudgetCalls})`);
});

test('Perf: EXPLAIN QUERY PLAN uses (scope_id, entity_key/src_entity_key) covering indexes with zero full-scope scan', () => {
  const e = makeEngine({ grants: { acme: { alice: 'rw' } } });
  e.ensureGraphSchema();
  const planFact = e.db.prepare(`EXPLAIN QUERY PLAN
    SELECT ef.record_id FROM entity_facts ef INDEXED BY entity_facts_key_rec
    WHERE ef.scope_id = ? AND ef.entity_key = ?
    ORDER BY ef.created_at DESC LIMIT 8`).all('acme', 'k1');
  const planEdge = e.db.prepare(`EXPLAIN QUERY PLAN
    SELECT e.record_id FROM entity_edges e INDEXED BY entity_edges_src_rec
    WHERE e.scope_id = ? AND e.src_entity_key = ?
    ORDER BY e.created_at DESC LIMIT 8`).all('acme', 'k1');

  assert.ok(planFact.some((r) => r.detail.includes('entity_facts_key_rec') && r.detail.includes('entity_key=?')));
  assert.ok(planEdge.some((r) => r.detail.includes('entity_edges_src_rec') && r.detail.includes('src_entity_key=?')));
});

test('scope admin cannot demote owner active policy via mode=shadow or mode=off, nor activate owner-rank revision', () => {
  const e = makeEngine({ grants: { acme: { boss: 'admin', alice: 'rw' } } });
  const rev = e.draftDecisionPolicy({
    scopeId: 'acme',
    policyKey: 'treasury',
    spec: {
      routing: { autoRules: [{ id: 'small', action: 'transfer', maxAmountVnd: 100 }] },
      authority: { maxAmountVnd: 100, requireApprovalActions: ['wire'] },
    },
    principalId: 'owner',
  });
  e.runPolicyReplay({
    scopeId: 'acme',
    policyKey: 'treasury',
    revision: rev.revision,
    testCases: [{ action: { type: 'transfer', amountVnd: 50 }, expectedDecision: 'allow' }],
    principalId: 'owner',
  });

  // Scope admin (ceiling 3) CANNOT activate owner's rank-4 revision
  assert.throws(
    () => e.activateDecisionPolicy({
      scopeId: 'acme',
      policyKey: 'treasury',
      revision: rev.revision,
      mode: 'active',
      principalId: 'boss',
    }),
    (err) => err.code === code(9),
  );

  // Owner activates rank-4 policy
  e.activateDecisionPolicy({
    scopeId: 'acme',
    policyKey: 'treasury',
    revision: rev.revision,
    mode: 'active',
    principalId: 'owner',
  });

  // Scope admin CANNOT deactivate via mode='off' OR demote via mode='shadow'
  for (const mode of ['off', 'shadow']) {
    assert.throws(
      () => e.activateDecisionPolicy({
        scopeId: 'acme',
        policyKey: 'treasury',
        revision: rev.revision,
        mode,
        principalId: 'boss',
      }),
      (err) => err.code === code(9),
      `scope admin must not be able to change owner active policy to mode=${mode}`,
    );
  }

  // Owner's guardrail remains active and enforces require_approval
  const evalRes = e.evaluateOrOpenCase({
    scopeId: 'acme',
    policyKey: 'treasury',
    action: { type: 'wire', amountVnd: 5000 },
    principalId: 'alice',
  });
  assert.equal(evalRes.decision, 'require_approval');
});

test('OpenAICompatibleProvider rejects remote plain http:// even with allowRemote=true', () => {
  assert.throws(
    () => new OpenAICompatibleProvider({ endpoint: 'http://api.example.com/v1/embeddings', apiKey: 'sk-test', allowRemote: true }),
    /https protocol/i,
  );
  // https:// remote with allowRemote=true still succeeds
  const ok = new OpenAICompatibleProvider({ endpoint: 'https://api.example.com/v1/embeddings', apiKey: 'sk-test', allowRemote: true });
  assert.equal(ok.name, 'openai-compatible');
});
