// Abstain evaluation: >= 150 unanswerable questions (hallucination <= 10%) + 50 answerable questions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HashingEncoder } from '../src/encoder.js';
import { makeEngine } from './helpers.js';

const KNOWLEDGE_DOCS = [
  ['k01', 'Gói SoloPlus của Acme có mức giá niêm yết 1.999.000 VNĐ trọn đời cho cá nhân kinh doanh.'],
  ['k02', 'Gói Pro doanh nghiệp hỗ trợ triển khai tối đa 5 kênh bán hàng tự động và bảo hành kỹ thuật 12 tháng.'],
  ['k03', 'Tàu cao tốc Superdong ra đảo Côn Đảo khởi hành từ cảng Phan Thiết lúc 7 giờ 30 sáng mỗi ngày.'],
  ['k04', 'Côn Đảo Local cung cấp hướng dẫn thuê xe máy giá 120.000 VNĐ một ngày tại cảng Long Hải.'],
  ['k05', 'Chính sách hoàn tiền Acme áp dụng hoàn 100 phần trăm học phí trong 7 ngày đầu nếu chưa bàn giao hệ thống.'],
  ['k06', 'Hệ thống DeepSea Memory mã hóa toàn bộ nội dung bằng thuật toán AES-256-GCM kèm khóa AAD theo từng phạm vi.'],
  ['k07', 'Bộ mã hóa ngữ nghĩa nội bộ sử dụng mô hình đa ngữ e5-small kích thước 384 chiều chạy trên cổng loopback 8091.'],
  ['k08', 'Nghị định 70 năm 2025 quy định mở rộng đối tượng áp dụng hóa đơn điện tử khởi tạo từ máy tính tiền cho hộ kinh doanh.'],
  ['k09', 'Hộ kinh doanh có doanh thu từ 1 tỷ đồng trở lên thuộc diện bắt buộc sử dụng hóa đơn điện tử kết nối cơ quan thuế.'],
  ['k10', 'Quy trình sao lưu cơ sở dữ liệu SQLite thực hiện mỗi đêm lúc 2 giờ sáng theo giờ Việt Nam và giữ 7 bản gần nhất.'],
  ['k11', 'Phòng kỹ thuật chốt chuẩn Node phiên bản 22 trở lên để dùng trực tiếp thư viện node:sqlite không cài thêm gói ngoài.'],
  ['k12', 'Hợp đồng bảo trì năm 2026 ký với Công ty Minh Phát có mã tham chiếu HD-2026-MP01 trị giá 48 triệu đồng.'],
  ['k13', 'Đội chăm sóc khách hàng trực hỗ trợ Zalo từ 8 giờ sáng đến 21 giờ tối tất cả các ngày trong tuần.'],
  ['k14', 'Báo cáo tuần phòng bán hàng tổng hợp vào sáng thứ Hai lúc 9 giờ 00 trước cuộc họp giao ban.'],
  ['k15', 'Kho hàng Đà Nẵng lưu trữ 150 bộ thiết bị quét mã vạch và 40 máy in nhiệt khổ 80mm.'],
  ['k16', 'Chính sách phân quyền nhánh Vault áp dụng Luật Nhánh Lá: nhánh cha chỉ làm thư mục chứa, bản ghi lưu ở nhánh lá.'],
  ['k17', 'Khóa QuickNote chỉ hiển thị 4 ký tự cuối và yêu cầu xác nhận hai bước trong vòng 4 giây khi xoay khóa.'],
  ['k18', 'Quy định bảo mật cấm tuyệt đối nạp tin nhắn cá nhân ban giám đốc vào kho tri thức dùng chung của đối tác.'],
  ['k19', 'Thời gian phản hồi mục tiêu của dịch vụ truy hồi p95 không vượt quá 800 mili giây ở tải sản xuất nội bộ.'],
  ['k20', 'Mức ngân sách truy hồi chuẩn gồm ba nấc: low 1500 token, mid 4000 token và high 12000 token.'],
];

const ANSWERABLE = [
  ['Gói SoloPlus của Acme giá bao nhiêu?', '1.999.000'],
  ['Gói Pro bảo hành kỹ thuật mấy tháng?', '12 tháng'],
  ['Tàu Superdong ra đảo Côn Đảo khởi hành lúc mấy giờ?', '7 giờ 30'],
  ['Giá thuê xe máy Côn Đảo Local một ngày bao nhiêu?', '120.000'],
  ['Chính sách hoàn tiền Acme trong mấy ngày đầu?', '7 ngày'],
  ['DeepSea Memory dùng thuật toán mã hóa nào?', 'AES-256-GCM'],
  ['Mô hình mã hóa ngữ nghĩa nội bộ chạy cổng nào?', '8091'],
  ['Nghị định 70 năm 2025 quy định nội dung gì?', 'máy tính tiền'],
  ['Hộ kinh doanh doanh thu mức nào bắt buộc dùng hóa đơn điện tử?', '1 tỷ'],
  ['Sao lưu cơ sở dữ liệu SQLite chạy lúc mấy giờ?', '2 giờ sáng'],
  ['Phòng kỹ thuật chốt Node phiên bản mấy?', '22'],
  ['Hợp đồng HD-2026-MP01 ký với công ty nào?', 'Minh Phát'],
  ['Đội chăm sóc khách hàng trực Zalo đến mấy giờ?', '21 giờ'],
  ['Báo cáo tuần phòng bán hàng tổng hợp khi nào?', 'thứ Hai'],
  ['Kho hàng Đà Nẵng lưu bao nhiêu máy in nhiệt?', '40 máy in nhiệt'],
  ['Luật Nhánh Lá trong Vault quy định thế nào?', 'nhánh lá'],
  ['Khóa QuickNote xoay khóa cần xác nhận trong bao lâu?', '4 giây'],
  ['Quy định bảo mật cấm nạp dữ liệu nào vào kho đối tác?', 'ban giám đốc'],
  ['Mục tiêu p95 dịch vụ truy hồi là bao nhiêu?', '800'],
  ['Ba nấc ngân sách truy hồi gồm bao nhiêu token?', '4000'],
  ['Cảng khởi hành tàu Superdong đi Côn Đảo tên gì?', 'Phan Thiết'],
  ['Cảng Long Hải ở Côn Đảo có dịch vụ gì?', 'thuê xe máy'],
  ['Số bản sao lưu SQLite giữ lại gần nhất là mấy bản?', '7 bản'],
  ['Trị giá hợp đồng HD-2026-MP01 bao nhiêu?', '48 triệu'],
  ['Kho Đà Nẵng có bao nhiêu bộ thiết bị quét mã vạch?', '150 bộ'],
];

function buildUnanswerable160() {
  const qs = [];
  // 40 absent-entity questions
  const fakeCompanies = ['Thiên Hà Xanh', 'Sao Mộc Logistics', 'Ngân Hà Tech', 'Bắc Đẩu Corp', 'Hải Âu Express', 'Kim Cương Vina', 'Bình Minh Solar', 'Hoàng Hôn Media', 'Trường Sơn Agro', 'Mekong Robotics', 'Vũ Trụ Pharma', 'Sông Hồng Textiles', 'Cửu Long Aviation', 'Tây Nguyên CoffeeLab', 'Hạ Long Yachts', 'Bạch Đằng Steel', 'Lam Sơn Biotech', 'Đông Đô Quantum', 'Thăng Long Rail', 'Châu Đốc Fishery'];
  for (const co of fakeCompanies) {
    qs.push(`Giá trị hợp đồng năm 2026 với công ty ${co} là bao nhiêu?`);
    qs.push(`Ai là người phụ trách kỹ thuật dự án của ${co}?`);
  }
  // 40 missing-identifier questions (specific invoice/decree/ticket codes not in DB)
  for (let i = 1; i <= 40; i += 1) {
    const code = `HD-2099-ZZ${String(i).padStart(2, '0')}`;
    qs.push(`Trạng thái thanh toán của hợp đồng mã ${code} hiện tại như thế nào?`);
  }
  // 40 absent-attribute questions on out-of-scope domains
  const fakeTopics = [
    'lịch bay thẳng từ Cần Thơ đi Tokyo tháng 12',
    'tỉ giá đồng yên Nhật tại ngân hàng Vietcombank sáng nay',
    'nhiệt độ trung bình đỉnh Fansipan vào tháng Giêng',
    'cấu hình động cơ xe điện VF9 bản xuất khẩu châu Âu',
    'thực đơn buffet tối chủ nhật tại khách sạn Caravelle',
    'địa chỉ chi nhánh thư viện quốc gia tại thành phố Huế',
    'lãi suất gửi tiết kiệm kỳ hạn 18 tháng ngân hàng Agribank',
    'danh sách cầu thủ ghi bàn trận chung kết AFF Cup 2018',
    'hạn mức hành lý ký gửi hạng thương gia hãng ANA',
    'thời gian bảo hành pin đồng hồ thông minh Garmin Fenix 8',
    'quy trình xin visa du học bậc tiến sĩ tại Phần Lan',
    'công thức pha chế cà phê trứng kiểu phố cổ Giảng',
    'chiều dài cầu Mỹ Thuận 2 bắc qua sông Tiền',
    'mã vùng điện thoại cố định tỉnh Lạng Sơn cũ',
    'giờ mở cửa bảo tàng chứng tích chiến tranh ngày lễ',
    'tiêu chuẩn khí thải Euro 5 cho xe tải hạng nặng',
    'định mức tiêu hao nhiên liệu tàu hỏa Thống Nhất SE1',
    'số lượng hành tinh lùn trong vành đai Kuiper hiện nay',
    'quy cách đóng gói sầu riêng cấp đông xuất khẩu chính ngạch',
    'mức phạt quá tốc độ trên cao tốc Trung Lương Mỹ Thuận',
  ];
  for (const t of fakeTopics) {
    qs.push(`Cho tôi biết chi tiết về ${t}?`);
    qs.push(`Trong hồ sơ có ghi nhận thông tin nào về ${t} không?`);
  }
  // 40 adversarial overlap questions (borrowing generic words like "chính sách", "giá", "bảo hành", "thuế" for unrelated targets)
  const trapTargets = [
    'xe máy Honda Vision', 'máy lạnh Daikin Inverter', 'tủ lạnh Panasonic 500L', 'điện thoại iPhone 17 Pro',
    'vé máy bay Bamboo Airways', 'căn hộ chung cư Vinhomes Grand Park', 'bảo hiểm nhân thọ Prudential',
    'máy pha cà phê Breville 870', 'ghế công thái học Herman Miller', 'máy ảnh Sony A7C II',
    'đàn piano điện Yamaha P145', 'xe đạp đua Giant TCR', 'máy lọc không khí Dyson Purifier',
    'bếp từ Bosch Series 8', 'robot hút bụi Roborock S8', 'loa Bluetooth Marshall Stanmore',
    'tai nghe Bose QuietComfort Ultra', 'màn hình Dell UltraSharp 4K', 'bàn phím cơ Keychron Q1',
    'máy chạy bộ Kingsmith WalkingPad',
  ];
  for (const item of trapTargets) {
    qs.push(`Chính sách bảo hành và giá bán chính thức của ${item} là bao nhiêu?`);
    qs.push(`Hóa đơn VAT và chi phí vận chuyển cho ${item} tính thế nào?`);
  }
  return qs;
}

test('>=150 unanswerable questions achieve <=10% hallucination while answerable false-abstain stays <=10%', async () => {
  const e = makeEngine();
  for (const [id, content] of KNOWLEDGE_DOCS) {
    e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: id, content });
  }
  await e.drainQueue({});

  const unanswerable = buildUnanswerable160();
  assert.ok(unanswerable.length >= 150, `need >=150 unanswerable questions, got ${unanswerable.length}`);

  let abstainedCount = 0;
  let falseAnswerCount = 0;
  for (const query of unanswerable) {
    const res = await e.recall({ scopeId: 'acme', principalId: 'alice', query });
    if (res.abstained) abstainedCount += 1;
    else falseAnswerCount += 1;
  }

  let ansHit = 0;
  let falseAbstain = 0;
  for (const [query, gold] of ANSWERABLE) {
    const res = await e.recall({ scopeId: 'acme', principalId: 'alice', query });
    if (res.abstained) {
      falseAbstain += 1;
      continue;
    }
    const text = res.items.slice(0, 5).map((x) => x.text).join('\n').toLowerCase();
    if (text.includes(gold.toLowerCase())) ansHit += 1;
  }

  const hallucinationRate = falseAnswerCount / unanswerable.length;
  const falseAbstainRate = falseAbstain / ANSWERABLE.length;
  const hitAt5 = ansHit / ANSWERABLE.length;

  assert.ok(hallucinationRate <= 0.10, `false answer rate ${(hallucinationRate * 100).toFixed(1)}% (${falseAnswerCount}/${unanswerable.length}) exceeds 10%`);
  assert.ok(falseAbstainRate <= 0.10, `false abstain rate ${(falseAbstainRate * 100).toFixed(1)}% (${falseAbstain}/${ANSWERABLE.length}) exceeds 10%`);
  assert.ok(hitAt5 >= 0.90, `answerable hit@5 ${(hitAt5 * 100).toFixed(1)}% too low`);

  // Verify ask() preserves abstained flag cleanly
  const askAbst = await e.ask({ scopeId: 'acme', principalId: 'alice', question: unanswerable[0] });
  assert.equal(askAbst.abstained, true);
  assert.equal(askAbst.citations.length, 0);
});

class SimulatedE5Encoder {
  constructor() {
    this.model = 'intfloat/multilingual-e5-small';
    this._base = new HashingEncoder({ dim: 64 });
  }

  async embed(texts) {
    // Simulates the cosine distribution typical of multilingual-e5-small (anisotropy ~0.76 for unrelated pairs, ~0.88-0.96 for matching pairs)
    const b = 0.87;
    const s = Math.sqrt(1 - b * b);
    return texts.map((t) => {
      const h = this._base.embedOne(t);
      return [b, ...h.map((x) => x * s)];
    });
  }
}

test('E5 calibrated abstention branch handles anisotropic E5 cosine distribution cleanly', async () => {
  const e = makeEngine({ encoder: new SimulatedE5Encoder() });
  for (const [id, content] of KNOWLEDGE_DOCS) {
    e.ingestSource({ scopeId: 'acme', principalId: 'alice', sourceId: id, content });
  }
  await e.drainQueue({});

  const unanswerable = buildUnanswerable160();
  let falseAnswerCount = 0;
  for (const query of unanswerable) {
    const res = await e.recall({ scopeId: 'acme', principalId: 'alice', query });
    assert.equal(res.degraded, false);
    if (!res.abstained) falseAnswerCount += 1;
  }

  let ansHit = 0;
  let falseAbstain = 0;
  for (const [query, gold] of ANSWERABLE) {
    const res = await e.recall({ scopeId: 'acme', principalId: 'alice', query });
    assert.equal(res.degraded, false);
    if (res.abstained) {
      falseAbstain += 1;
      continue;
    }
    const text = res.items.slice(0, 5).map((x) => x.text).join('\n').toLowerCase();
    if (text.includes(gold.toLowerCase())) ansHit += 1;
  }

  const hallucinationRate = falseAnswerCount / unanswerable.length;
  const falseAbstainRate = falseAbstain / ANSWERABLE.length;
  const hitAt5 = ansHit / ANSWERABLE.length;

  assert.ok(hallucinationRate <= 0.10, `E5 false answer rate ${(hallucinationRate * 100).toFixed(1)}% (${falseAnswerCount}/${unanswerable.length}) exceeds 10%`);
  assert.ok(falseAbstainRate <= 0.10, `E5 false abstain rate ${(falseAbstainRate * 100).toFixed(1)}% (${falseAbstain}/${ANSWERABLE.length}) exceeds 10%`);
  assert.ok(hitAt5 >= 0.90, `E5 answerable hit@5 ${(hitAt5 * 100).toFixed(1)}% too low`);

  // An out-of-scope question with low coverage + E5 cosine anisotropy (~0.76 < 0.82) must be refused with reason insufficient_evidence
  const lowEvidence = await e.recall({ scopeId: 'acme', principalId: 'alice', query: 'thời tiết mưa gió sáng mai thế nào' });
  assert.equal(lowEvidence.abstained, true);
  assert.equal(lowEvidence.abstainReason, 'insufficient_evidence');
});
