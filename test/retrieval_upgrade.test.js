// Tests for the retrieval upgrade: calibrated abstention, E5 prefixes, SSRF guard and per-model vector isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HttpEncoderClient, HashingEncoder } from '../src/encoder.js';
import { rerankWithMMR, hasAccentExactTerm, queryCoverage } from '../src/features/recall.js';
import { makeEngine } from './helpers.js';

function startStubSidecar(handler) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        handler(req, res, body);
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(r)) });
    });
  });
}

test('HttpEncoderClient speaks OpenAI /v1/embeddings with E5 query/passage prefixes and /healthz', async () => {
  const seen = [];
  const stub = await startStubSidecar((req, res, body) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, model: 'intfloat/multilingual-e5-small', dimensions: 384 }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      seen.push(body);
      const data = body.input.map((text, index) => {
        const v = new Array(8).fill(0);
        v[index % 8] = 1;
        return { index, embedding: v };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'intfloat/multilingual-e5-small', data }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({
      endpoint: stub.url,
      expectedModel: 'intfloat/multilingual-e5-small',
    });
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.model, 'intfloat/multilingual-e5-small');

    const pVecs = await client.embed(['Tài liệu thuế GTGT'], { kind: 'passage' });
    const qVecs = await client.embed(['Thuế GTGT là gì'], { kind: 'query' });
    const many = await client.embed(Array.from({ length: 11 }, (_, i) => `Đoạn tài liệu ${i}`), { kind: 'passage' });
    assert.equal(many.length, 11, 'auto-splits batch > 8 cleanly');
    assert.ok(seen.every((reqBody) => reqBody.input.length <= 8), 'each ONNX request stays <= 8 texts');
    assert.equal(pVecs.length, 1);
    assert.equal(qVecs.length, 1);
    assert.equal(seen[0].input[0], 'passage: Tài liệu thuế GTGT');
    assert.equal(seen[1].input[0], 'query: Thuế GTGT là gì');
  } finally {
    await stub.close();
  }
});

test('vector spaces are isolated by model and degraded mode never mixes fallback vectors', async () => {
  // Encoder A (hash 256d) indexes s1; Encoder B (mock e5 4d) indexes s2.
  const e = makeEngine({ encoder: new HashingEncoder({ dim: 256 }) });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's1', content: 'Quy trình xuất hóa đơn điện tử nội bộ.' });
  await e.drainQueue({});

  const mockE5 = {
    model: 'intfloat/multilingual-e5-small',
    async embed(texts) {
      return texts.map((t) => (t.includes('hóa đơn') || t.includes('hoa don') ? [1, 0, 0, 0] : [0, 1, 0, 0]));
    },
  };
  e.encoder = mockE5;
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 's2', content: 'Biểu mẫu kê khai thuế quý mới nhất.' });
  await e.drainQueue({});

  // Query with mockE5 must not crash or mix 256d vectors with 4d vectors.
  const idx = e.vectorIndex('acme', mockE5.model);
  assert.equal(idx.dim, 4);
  assert.equal(idx.ids.length, 1, 'only vectors of the active encoder model are loaded');

  const okRes = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'kê khai thuế quý' });
  assert.equal(okRes.degraded, false);
  assert.equal(okRes.items[0].source.sourceId, 's2');

  // Failing encoder degrades cleanly without mixing old hash vectors.
  e.encoder = {
    model: 'intfloat/multilingual-e5-small',
    async embed() { throw new Error('sidecar down'); },
  };
  const deg = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'hóa đơn điện tử' });
  assert.equal(deg.degraded, true);
  assert.equal(deg.items[0].arms.semantic, 0);
  assert.equal(deg.items[0].source.sourceId, 's1');
});

test('hasAccentExactTerm prioritises Vietnamese exact diacritics while preserving unaccented queries', async () => {
  assert.equal(hasAccentExactTerm('Khách Ánh đặt 5 gói SoloPlus', 'Khách Ánh đặt gói gì'), true);
  assert.equal(hasAccentExactTerm('Khách Anh đặt 5 gói SoloPlus', 'Khách Ánh đặt gói gì'), false);
  assert.ok(queryCoverage('Chính sách mật khẩu wifi văn phòng', 'mật khẩu wifi là gì') >= 0.9);

  const e = makeEngine();
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'anh', content: 'Hồ sơ Khách Anh mua gói cơ bản 1 triệu tại văn phòng.' });
  e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: 'anh_sac', content: 'Hồ sơ Khách Ánh mua gói nâng cao 9 triệu tại văn phòng.' });
  await e.drainQueue({});

  const accented = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'Khách Ánh mua gói nào' });
  assert.equal(accented.items[0].source.sourceId, 'anh_sac');
  assert.ok(accented.items[0].score > accented.items[1].score + 0.05, 'accented exact match gets a decisive margin');

  const unaccented = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'khach anh mua goi nao' });
  assert.ok(unaccented.items.length >= 2, 'unaccented query still retrieves accented Vietnamese records');
});

test('MMR (lambda=0.7) demotes near-duplicate passages so diverse evidence surfaces in top-3', () => {
  const pool = [
    { id: 'd1', score: 0.95, text: 'Chính sách bảo hành gói Pro hỗ trợ kỹ thuật 12 tháng qua Telegram và Zalo.' },
    { id: 'd2', score: 0.94, text: 'Chính sách bảo hành gói Pro hỗ trợ kỹ thuật 12 tháng qua Telegram và Zalo nội bộ.' },
    { id: 'd3', score: 0.93, text: 'Chính sách bảo hành gói Pro hỗ trợ kỹ thuật 12 tháng qua Telegram và Zalo chuẩn.' },
    { id: 'd4', score: 0.86, text: 'Điều kiện hoàn tiền gói Pro trong vòng 7 ngày đầu nếu không đạt KPI bàn giao.' },
  ];
  const ranked = rerankWithMMR(pool, { lambda: 0.7, limit: 3 });
  assert.equal(ranked[0].id, 'd1');
  assert.ok(ranked.slice(0, 2).some((x) => x.id === 'd4'), 'diverse passage d4 promoted into top-2 ahead of near duplicates');
});

test('true token budget mid (4000 tokens) delivers >3 Vietnamese sources without legacy 4KB/3-source cap', async () => {
  const e = makeEngine();
  const topics = [
    ['op_1', 'Quy trình vận hành Acme mảng bán hàng: tiếp nhận nhu cầu khách SME, lập bản khảo sát bài toán, đề xuất gói triển khai SoloPlus hoặc Pro, ký hợp đồng điện tử và bàn giao tài khoản khởi tạo hệ thống ký ức trong 24 giờ làm việc đầu tiên kèm biên bản kiểm tra chất lượng đầu vào.'],
    ['op_2', 'Quy trình vận hành Acme mảng kế toán đối soát: xuất hóa đơn GTGT khởi tạo theo đơn hàng VietQR, đối chiếu sao kê ngân hàng tự động hằng ngày, lưu chứng từ phân quyền phạm vi tài chính và lập báo cáo dòng tiền theo tuần gửi ban giám đốc kiểm tra định kỳ.'],
    ['op_3', 'Quy trình vận hành Acme mảng kỹ thuật hạ tầng: cài đặt dịch vụ Node phiên bản 22 trên máy chủ riêng, bật mã hóa AES-256-GCM cho từng tệp SQLite, kết nối bộ mã hóa đa ngữ cổng 8091 và cấu hình sao lưu tự động mỗi đêm có kiểm thử khôi phục.'],
    ['op_4', 'Quy trình vận hành Acme mảng kiểm toán bảo mật: chạy 300 kịch bản thăm dò rò rỉ phạm vi trước mỗi bản phát hành, kiểm tra cổng lọc thông tin cá nhân tiếng Việt, xác nhận quyền nhánh lá Vault và lưu vết nhật ký kiểm toán bất biến không xóa.'],
    ['op_5', 'Quy trình vận hành Acme mảng chăm sóc khách hàng: tiếp nhận phản hồi qua kênh Zalo và Telegram từ 8 giờ đến 21 giờ, phân loại mức độ khẩn cấp, tra cứu hệ thống ký ức có trích dẫn nguồn gốc và cập nhật bài học xử lý sự cố hằng tuần.'],
    ['op_6', 'Quy trình vận hành Acme mảng đào tạo nội bộ: hướng dẫn nhân sự mới cách tổ chức cây tri thức đa cấp, viết ghi chú chuẩn Markdown liên kết chéo, tạo bản chụp SNAP đối chiếu khác biệt và quy tắc duyệt tranh chấp dữ kiện khi có thay đổi.'],
    ['op_7', 'Quy trình vận hành Acme mảng pháp lý thương hiệu: rà soát ranh giới giấy phép độc lập trước khi đóng gói phát hành, bảo đảm không có mã nguồn bị ràng buộc mở nguồn, giữ đầy đủ thông báo ghi công hợp lệ và chuẩn hóa nhận diện thương hiệu.'],
    ['op_8', 'Quy trình vận hành Acme mảng tối ưu hiệu năng: theo dõi độ trễ truy hồi p50 và p95 dưới tải đồng thời, kiểm soát hàng đợi xử lý bất đồng bộ, thu hồi khóa giữ chỗ quá hạn khi khởi động lại và cân bằng ngân sách token cho từng loại truy vấn.'],
  ];
  for (const [sid, base] of topics) {
    const body = `${base} Phần hướng dẫn bổ sung chi tiết cho đội ngũ vận hành thực thi nhất quán, rà soát chỉ số chất lượng hằng tuần, đối chiếu biên bản bàn giao theo mã tham chiếu ${sid}, lưu trữ bằng chứng kiểm định vào sổ nhật ký điện tử và báo cáo tiến độ rõ ràng cho người phụ trách cuối mỗi ca làm việc.`;
    e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: sid, content: body });
  }
  await e.drainQueue({});
  const res = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'quy trình vận hành Acme triển khai hệ thống ký ức', budget: 'mid', limit: 8 });
  assert.equal(res.abstained, false);
  assert.ok(res.items.length >= 6, `expected >= 6 sources under mid (4000 tok) budget, got ${res.items.length}`);
  assert.ok(res.usage.tokens <= 4000);
  assert.ok(res.usage.chars > 4096, 'must not be artificially capped at legacy 4096 bytes');
});

test('HttpEncoderClient applies E5 prefixes on /embed fallback and rejects HTTP redirects (redirect: error)', async () => {
  const legacySeen = [];
  const legacyStub = await startStubSidecar((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/embed') {
      legacySeen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'intfloat/multilingual-e5-small',
        vectors: body.texts.map(() => [0.5, 0.5, 0.5, 0.5]),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new HttpEncoderClient({
      endpoint: legacyStub.url,
      expectedModel: 'intfloat/multilingual-e5-small',
    });
    const pVecs = await client.embed(['Tài liệu nội bộ'], { kind: 'passage' });
    const qVecs = await client.embed(['Tìm tài liệu nội bộ'], { kind: 'query' });
    assert.equal(pVecs.length, 1);
    assert.equal(qVecs.length, 1);
    assert.equal(legacySeen[0].texts[0], 'passage: Tài liệu nội bộ');
    assert.equal(legacySeen[1].texts[0], 'query: Tìm tài liệu nội bộ');
  } finally {
    await legacyStub.close();
  }

  // Redirect SSRF guard: a sidecar returning 302 must be rejected by fetch(..., { redirect: 'error' })
  const redirectStub = await startStubSidecar((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  try {
    const client = new HttpEncoderClient({ endpoint: redirectStub.url });
    await assert.rejects(() => client.health(), /redirect|fetch failed/i);
    await assert.rejects(() => client.embed(['test'], { kind: 'query' }), /redirect|fetch failed/i);
    await assert.rejects(() => client.rerank('q', ['doc']), /redirect|fetch failed/i);
  } finally {
    await redirectStub.close();
  }
});
