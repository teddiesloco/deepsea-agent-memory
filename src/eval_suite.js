// Deterministic multi-axis evaluation suite (Vietnamese + international) for DeepSea Memory.
// 6 functional axes (145 realistic questions, no filler data) + axis 7 measuring scale performance (scale_profile).
import { performance } from 'node:perf_hooks';
import { createEngine } from './engine.js';

const DETERMINISTIC_KEY = 'a5'.repeat(32);
const DEFAULT_REF_NOW = '2026-11-23T03:00:00Z';

function round(x, digits = 4) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function normalizeNfcLower(s) {
  return String(s ?? '').normalize('NFC').toLowerCase();
}

function containsAll(text, substrings) {
  if (!Array.isArray(substrings) || !substrings.length) return false;
  const hay = normalizeNfcLower(text);
  return substrings.every((sub) => hay.includes(normalizeNfcLower(sub)));
}

function containsAny(text, substrings) {
  if (!Array.isArray(substrings) || !substrings.length) return false;
  const hay = normalizeNfcLower(text);
  return substrings.some((sub) => hay.includes(normalizeNfcLower(sub)));
}

function createClock(isoOrMs = DEFAULT_REF_NOW) {
  let t = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  const now = () => t;
  now.advance = (ms) => { t += ms; return t; };
  now.set = (next) => { t = typeof next === 'number' ? next : Date.parse(next); return t; };
  return now;
}

async function drainAll(engine, scopeId = undefined) {
  const batch = 200;
  let loops = 0;
  while (loops < 5000) {
    loops += 1;
    const res = await engine.drainQueue(scopeId ? { scopeId, batch } : { batch });
    if (!res || res.processed <= 0 || res.processed < batch) break;
  }
}

function detectVectorIndexMode(engine, scopeId) {
  if (!engine) return 'unknown';
  if (!engine.encoder) return 'disabled';
  if (typeof engine.vectorIndexMode === 'string' && engine.vectorIndexMode) return engine.vectorIndexMode;
  if (typeof engine.status === 'function') {
    const st = engine.status();
    if (typeof st?.vectorIndexMode === 'string' && st.vectorIndexMode) return st.vectorIndexMode;
    if (typeof st?.indexMode === 'string' && st.indexMode) return st.indexMode;
  }
  if (scopeId && typeof engine.vectorIndex === 'function') {
    const idx = engine.vectorIndex(scopeId, engine.encoder?.model || null);
    if (typeof idx?.mode === 'string' && idx.mode) return idx.mode;
    if (typeof idx?.indexMode === 'string' && idx.indexMode) return idx.indexMode;
    if (idx?.hnsw || idx?.graph) return 'hnsw';
    if (idx?.ivf || idx?.centroids) return 'ivf';
    if (idx?.matrix) return 'linear_scan';
  }
  if (typeof engine.cfg?.vectorIndexMode === 'string' && engine.cfg.vectorIndexMode) return engine.cfg.vectorIndexMode;
  return 'linear_scan';
}

function detectEngineCapabilities(engine) {
  return {
    unifiedIslands: Boolean(
      engine?.unifiedIslands
      || typeof engine?.recallUnified === 'function'
      || typeof engine?.recallIslands === 'function'
      || typeof engine?.searchIslands === 'function'
      || engine?.capabilities?.unifiedIslands
    ),
    multiHopGraph: Boolean(
      engine?.graphIndex
      || typeof engine?.recallMultiHop === 'function'
      || typeof engine?.expandMultiHop === 'function'
      || typeof engine?.queryGraph === 'function'
      || engine?.capabilities?.multiHopGraph
    ),
    reranker: Boolean(
      engine?.reranker
      || typeof engine?.rerank === 'function'
      || typeof engine?.encoder?.rerank === 'function'
      || engine?.capabilities?.reranker
    ),
  };
}

function createSeededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// ============================================================================
// SCENARIO_PACKS — 6 deterministic functional axes (145 realistic questions)
// ============================================================================

const VI_DIACRITICS_PACK = {
  id: 'vi_diacritics',
  title: 'Vietnamese diacritic discrimination (Minimal Pairs)',
  referenceNow: DEFAULT_REF_NOW,
  documents: [
    // 01: bản giá vs bán giả vs bàn giao
    { sourceId: 'vd-doc-01a', content: 'Tài liệu bản giá dịch vụ kế toán quý bốn niêm yết mức phí trọn gói 4.500.000 VNĐ mỗi tháng.' },
    { sourceId: 'vd-doc-01b', content: 'Cảnh báo vụ việc bán giả dịch vụ kế toán quý bốn bị xử lý với mức phạt hành chính 15.000.000 VNĐ.' },
    { sourceId: 'vd-doc-01c', content: 'Biên bản bàn giao hồ sơ kế toán quý bốn cho chi nhánh miền Trung gồm 18 tập chứng từ gốc.' },
    // 02: bàn giao vs bản giáo
    { sourceId: 'vd-doc-02a', content: 'Biên bản bàn giao thiết bị kho trung tâm xác nhận chuyển đủ 36 máy quét mã vạch cho đội vận hành.' },
    { sourceId: 'vd-doc-02b', content: 'Tài liệu bản giáo trình đào tạo thiết bị kho trung tâm gồm 14 chương hướng dẫn thực hành nội bộ.' },
    // 03: mã kho vs mả khơ
    { sourceId: 'vd-doc-03a', content: 'Hệ thống kho vận quy ước mã kho miền Nam là KMN-882 chuyên lưu trữ hàng điện tử tiêu dùng.' },
    { sourceId: 'vd-doc-03b', content: 'Bản đồ khảo sát di tích mả khơ cổ tại vùng ven miền Nam ghi nhận diện tích bảo tồn 420 mét vuông.' },
    // 04: cảng Côn Đảo vs côn đao (same folded form)
    { sourceId: 'vd-doc-04a', content: 'Tàu cao tốc cập cảng Côn Đảo lúc 10 giờ 15 sáng với sức chở 240 hành khách mỗi chuyến.' },
    { sourceId: 'vd-doc-04b', content: 'Báo cáo kiểm tra côn đao thép chịu tải trọng 95 tấn tại xưởng cơ khí.' },
    // 05: đối soát vs đội soát vs đổi suất
    { sourceId: 'vd-doc-05a', content: 'Quy trình đối soát công nợ VietQR chạy tự động lúc 22 giờ 30 mỗi tối tại phòng tài chính.' },
    { sourceId: 'vd-doc-05b', content: 'Báo cáo đội soát vé bến tàu cao tốc ghi nhận 620 lượt hành khách kiểm tra trong ngày cuối tuần.' },
    { sourceId: 'vd-doc-05c', content: 'Biểu mẫu đổi suất ăn ca đêm tại nhà máy Bình Dương khóa danh sách đăng ký trước 16 giờ 00.' },
    // 06: thuế môn bài vs thuê môn bài vs thuế thu nhập
    { sourceId: 'vd-doc-06a', content: 'Hạn nộp tờ khai thuế môn bài bậc một mức đóng 3.000.000 VNĐ là trước ngày 30 tháng 1 hằng năm.' },
    { sourceId: 'vd-doc-06b', content: 'Hồ sơ thuê môn bài kiểm tra thực hành phòng đào tạo có chi phí tổ chức 850.000 VNĐ mỗi khóa.' },
    { sourceId: 'vd-doc-06c', content: 'Tờ khai thuế thu nhập doanh nghiệp tạm tính quý ba nộp chậm nhất ngày 30 tháng 10 mức 42 triệu đồng.' },
    // 07: hợp đồng vs hộp đóng vs hoạt động
    { sourceId: 'vd-doc-07a', content: 'Điều khoản hợp đồng cung ứng phần mềm quy định thời hạn bảo trì 24 tháng và thanh toán ba đợt.' },
    { sourceId: 'vd-doc-07b', content: 'Quy cách hộp đóng gói thiết bị phần mềm dùng bìa carton năm lớp kích thước 35x25x18 xăng-ti-mét.' },
    { sourceId: 'vd-doc-07c', content: 'Báo cáo hoạt động triển khai phần mềm tháng mười ghi nhận 19 buổi tập huấn trực tuyến cho đại lý.' },
    // 08: Khách Ánh vs Khách Anh
    { sourceId: 'vd-doc-08a', content: 'Hồ sơ Khách Ánh đăng ký gói doanh nghiệp chuyên sâu trị giá 18.500.000 VNĐ tại chi nhánh Sài Gòn.' },
    { sourceId: 'vd-doc-08b', content: 'Hồ sơ Khách Anh đăng ký gói tiêu chuẩn cá nhân trị giá 3.200.000 VNĐ tại chi nhánh Sài Gòn.' },
    // 09: tạm ứng vs tám ứng
    { sourceId: 'vd-doc-09a', content: 'Hạn mức tạm ứng công tác phí cho trưởng nhóm triển khai kỹ thuật là 12.000.000 VNĐ mỗi chuyến.' },
    { sourceId: 'vd-doc-09b', content: 'Danh sách tám ứng viên phòng kỹ thuật vượt qua vòng phỏng vấn đợt tuyển dụng tháng mười một.' },
    // 10: bảo hành vs báo hành
    { sourceId: 'vd-doc-10a', content: 'Chính sách bảo hành máy chủ lưu trữ áp dụng đổi mới linh kiện trong 36 tháng tại trung tâm kỹ thuật.' },
    { sourceId: 'vd-doc-10b', content: 'Thư báo hành trình giao nhận máy chủ lưu trữ đi qua tuyến cao tốc Bắc Nam trong 48 giờ.' },
    // 11: mẫu đơn vs màu đơn
    { sourceId: 'vd-doc-11a', content: 'Kho biểu mẫu lưu mẫu đơn xin hoàn thuế GTGT theo ký hiệu chuẩn BM-HT09 của cục thuế.' },
    { sourceId: 'vd-doc-11b', content: 'Quy chuẩn màu đơn sắc trên bao bì sản phẩm sử dụng tông xanh dương đậm mã số 0B3D91.' },
    // 12: tổng đài vs tông dài
    { sourceId: 'vd-doc-12a', content: 'Nhánh tổng đài hỗ trợ kỹ thuật khẩn cấp cam kết thời gian phản hồi SLA trong 15 phút.' },
    { sourceId: 'vd-doc-12b', content: 'Thiết kế tông dài áo đồng phục hội nghị khách hàng đặt may 180 chiếc vải cotton thoáng khí.' },
    // 13: định mức vs đỉnh mực
    { sourceId: 'vd-doc-13a', content: 'Bảng định mức tiêu hao điện năng trung tâm dữ liệu được ấn định ở ngưỡng 4.200 kWh mỗi tháng.' },
    { sourceId: 'vd-doc-13b', content: 'Báo cáo đỉnh mực nước triều cường khu vực bến cảng đạt mức 1,68 mét vào tối ngày rằm.' },
    // 14: hóa đơn vs hoa dơn
    { sourceId: 'vd-doc-14a', content: 'Hạn xuất hóa đơn điện tử cho đơn hàng dịch vụ số là trong vòng 24 giờ sau khi hoàn tất nghiệm thu.' },
    { sourceId: 'vd-doc-14b', content: 'Sự kiện trưng bày hoa dơn trắng tại sảnh triển lãm hội chợ thương mại đặt 250 bó hoa tươi.' },
    // 15: chiết khấu vs chiết khâu
    { sourceId: 'vd-doc-15a', content: 'Chính sách chiết khấu đại lý kim cương áp dụng tỷ lệ giảm trực tiếp 14 phần trăm trên doanh số quý.' },
    { sourceId: 'vd-doc-15b', content: 'Hướng dẫn chiết khâu kiểm định bao bì tách thành ba công đoạn độc lập trước khi niêm phong.' },
    // 16: lãi suất vs lái suốt
    { sourceId: 'vd-doc-16a', content: 'Hợp đồng vay vốn lưu động quy định lãi suất ưu đãi cố định 6,8 phần trăm một năm trong năm đầu.' },
    { sourceId: 'vd-doc-16b', content: 'Quy định an toàn nghiêm cấm tài xế lái suốt quá 4 giờ liên tục không nghỉ trên tuyến đường dài.' },
    // 17: bản vẽ vs bàn về
    { sourceId: 'vd-doc-17a', content: 'Bộ bản vẽ kết cấu nhà kho tiêu chuẩn lưu ở định dạng CAD mã hiệu BV-KC2026 gồm 22 trang.' },
    { sourceId: 'vd-doc-17b', content: 'Biên bản cuộc họp bàn về kết cấu nhà kho đề xuất mở rộng thêm hai cửa xuất hàng phía đông.' },
    // 18: kê khai vs kế khai vs kệ khay
    { sourceId: 'vd-doc-18a', content: 'Lịch kê khai thuế giá trị gia tăng theo quý kết thúc vào ngày cuối cùng của tháng đầu quý sau.' },
    { sourceId: 'vd-doc-18b', content: 'Ghi chú kế khai giảng khóa đào tạo nội bộ diễn ra vào thứ Sáu tuần thứ hai với 28 học viên.' },
    { sourceId: 'vd-doc-18c', content: 'Phiếu mua kệ khay lưu trữ hồ sơ chứng từ đặt mới 45 bộ kệ thép sơn tĩnh điện năm tầng.' },
    // 19: phụ lục vs phủ lực
    { sourceId: 'vd-doc-19a', content: 'Nội dung phụ lục điều chỉnh đơn giá vận chuyển năm 2026 tăng cước tuyến liên tỉnh thêm 7 phần trăm.' },
    { sourceId: 'vd-doc-19b', content: 'Báo cáo phủ lực kéo giàn cẩu tại bãi tập kết container đạt giới hạn an toàn 32 tấn.' },
    // 20: công chứng vs cổng chung
    { sourceId: 'vd-doc-20a', content: 'Hồ sơ công chứng ủy quyền ký hợp đồng thương mại hoàn tất tại văn phòng quận Một với lệ phí 650.000 VNĐ.' },
    { sourceId: 'vd-doc-20b', content: 'Quy định sử dụng cổng chung khu công nghiệp yêu cầu xe tải xuất trình thẻ ra vào từ 6 giờ sáng.' },
  ],
  questions: [
    { id: 'vd-01', category: 'minimal_pair', query: 'Mức phí niêm yết trong bản giá dịch vụ kế toán quý bốn là bao nhiêu?', expectedSubstrings: ['4.500.000'], forbiddenTop1: ['15.000.000'] },
    { id: 'vd-02', category: 'minimal_pair', query: 'Biên bản bàn giao thiết bị kho trung tâm xác nhận chuyển bao nhiêu máy quét?', expectedSubstrings: ['36 máy quét'], forbiddenTop1: ['14 chương'] },
    { id: 'vd-03', category: 'minimal_pair', query: 'Hệ thống kho vận quy ước mã kho miền Nam là gì?', expectedSubstrings: ['KMN-882'], forbiddenTop1: ['420 mét vuông'] },
    { id: 'vd-04', category: 'minimal_pair', query: 'Tàu cao tốc cập cảng Côn Đảo lúc mấy giờ sáng?', expectedSubstrings: ['10 giờ 15'], forbiddenTop1: ['95 tấn'] },
    { id: 'vd-05', category: 'minimal_pair', query: 'Quy trình đối soát công nợ VietQR chạy lúc mấy giờ mỗi tối?', expectedSubstrings: ['22 giờ 30'], forbiddenTop1: ['620 lượt', '16 giờ 00'] },
    { id: 'vd-06', category: 'minimal_pair', query: 'Mức đóng thuế môn bài bậc một và hạn nộp tờ khai là bao nhiêu?', expectedSubstrings: ['3.000.000'], forbiddenTop1: ['850.000', '42 triệu'] },
    { id: 'vd-07', category: 'minimal_pair', query: 'Điều khoản hợp đồng cung ứng phần mềm quy định thời hạn bảo trì bao lâu?', expectedSubstrings: ['24 tháng'], forbiddenTop1: ['carton', '19 buổi'] },
    { id: 'vd-08', category: 'minimal_pair', query: 'Hồ sơ Khách Ánh đăng ký gói dịch vụ trị giá bao nhiêu?', expectedSubstrings: ['18.500.000'], forbiddenTop1: ['3.200.000'] },
    { id: 'vd-09', category: 'minimal_pair', query: 'Hạn mức tạm ứng công tác phí cho trưởng nhóm triển khai là bao nhiêu?', expectedSubstrings: ['12.000.000'], forbiddenTop1: ['tám ứng viên'] },
    { id: 'vd-10', category: 'minimal_pair', query: 'Chính sách bảo hành máy chủ lưu trữ áp dụng trong bao nhiêu tháng?', expectedSubstrings: ['36 tháng'], forbiddenTop1: ['48 giờ'] },
    { id: 'vd-11', category: 'minimal_pair', query: 'Ký hiệu chuẩn của mẫu đơn xin hoàn thuế GTGT là gì?', expectedSubstrings: ['BM-HT09'], forbiddenTop1: ['0B3D91'] },
    { id: 'vd-12', category: 'minimal_pair', query: 'Thời gian phản hồi SLA của nhánh tổng đài hỗ trợ kỹ thuật là bao lâu?', expectedSubstrings: ['15 phút'], forbiddenTop1: ['180 chiếc'] },
    { id: 'vd-13', category: 'minimal_pair', query: 'Ngưỡng bảng định mức tiêu hao điện năng trung tâm dữ liệu là bao nhiêu?', expectedSubstrings: ['4.200 kWh'], forbiddenTop1: ['1,68 mét'] },
    { id: 'vd-14', category: 'minimal_pair', query: 'Hạn xuất hóa đơn điện tử cho đơn hàng dịch vụ số là bao lâu?', expectedSubstrings: ['24 giờ'], forbiddenTop1: ['250 bó'] },
    { id: 'vd-15', category: 'minimal_pair', query: 'Tỷ lệ chiết khấu đại lý kim cương trên doanh số quý là bao nhiêu?', expectedSubstrings: ['14 phần trăm'], forbiddenTop1: ['ba công đoạn'] },
    { id: 'vd-16', category: 'minimal_pair', query: 'Mức lãi suất ưu đãi cố định trong hợp đồng vay vốn lưu động là bao nhiêu?', expectedSubstrings: ['6,8 phần trăm'], forbiddenTop1: ['4 giờ liên tục'] },
    { id: 'vd-17', category: 'minimal_pair', query: 'Bộ bản vẽ kết cấu nhà kho tiêu chuẩn có mã hiệu gì?', expectedSubstrings: ['BV-KC2026'], forbiddenTop1: ['hai cửa xuất hàng'] },
    { id: 'vd-18', category: 'minimal_pair', query: 'Lịch kê khai thuế giá trị gia tăng theo quý kết thúc vào ngày nào?', expectedSubstrings: ['ngày cuối cùng'], forbiddenTop1: ['28 học viên', '45 bộ kệ'] },
    { id: 'vd-19', category: 'minimal_pair', query: 'Nội dung phụ lục điều chỉnh đơn giá vận chuyển năm 2026 tăng cước bao nhiêu?', expectedSubstrings: ['7 phần trăm'], forbiddenTop1: ['32 tấn'] },
    { id: 'vd-20', category: 'minimal_pair', query: 'Lệ phí hồ sơ công chứng ủy quyền ký hợp đồng thương mại là bao nhiêu?', expectedSubstrings: ['650.000'], forbiddenTop1: ['6 giờ sáng'] },
  ],
};

const TEMPORAL_REASONING_PACK = {
  id: 'temporal_reasoning',
  title: 'Temporal reasoning & validity (Temporal Reasoning)',
  referenceNow: DEFAULT_REF_NOW,
  documents: [
    // tr-01: hôm qua (2026-11-22) vs tháng trước (2026-10-12)
    { sourceId: 'tr-doc-01-old', eventDate: '2026-10-12T03:00:00Z', content: 'Kho Cần Thơ kiểm kê định kỳ ghi nhận tồn thực tế 180 bao gạo hạt dài.' },
    { sourceId: 'tr-doc-01-new', eventDate: '2026-11-22T03:00:00Z', content: 'Kho Cần Thơ kiểm kê định kỳ ghi nhận tồn thực tế 315 bao gạo hạt dài.' },
    // tr-02: hôm kia (2026-11-21) vs tháng trước
    { sourceId: 'tr-doc-02-old', eventDate: '2026-10-05T03:00:00Z', content: 'Đội hạ tầng bảo trì máy chủ trung tâm hoàn tất nâng cấp bộ nhớ RAM 64GB.' },
    { sourceId: 'tr-doc-02-new', eventDate: '2026-11-21T03:00:00Z', content: 'Đội hạ tầng bảo trì máy chủ trung tâm hoàn tất thay ổ cứng NVMe 4TB mới.' },
    // tr-03: tuần trước (2026-11-16..22) vs tháng 10
    { sourceId: 'tr-doc-03-old', eventDate: '2026-10-19T03:00:00Z', content: 'Cuộc họp giao ban phòng bán hàng chốt chỉ tiêu KPI tháng là 85 đơn doanh nghiệp.' },
    { sourceId: 'tr-doc-03-new', eventDate: '2026-11-18T03:00:00Z', content: 'Cuộc họp giao ban phòng bán hàng chốt chỉ tiêu KPI mới là 142 đơn doanh nghiệp.' },
    // tr-04: tháng 10/2026 vs tháng 8/2026 vs tháng 11/2026
    { sourceId: 'tr-doc-04-m08', eventDate: '2026-08-25T03:00:00Z', content: 'Báo cáo doanh thu chi nhánh Đà Nẵng đạt mốc 1,2 tỷ đồng trong kỳ đối chiếu.' },
    { sourceId: 'tr-doc-04-m10', eventDate: '2026-10-28T03:00:00Z', content: 'Báo cáo doanh thu chi nhánh Đà Nẵng đạt mốc 2,85 tỷ đồng trong kỳ đối chiếu.' },
    { sourceId: 'tr-doc-04-m11', eventDate: '2026-11-20T03:00:00Z', content: 'Báo cáo doanh thu chi nhánh Đà Nẵng đạt mốc 1,9 tỷ đồng trong kỳ đối chiếu.' },
    // tr-05: tháng trước (2026-10) vs tháng 9
    { sourceId: 'tr-doc-05-m09', eventDate: '2026-09-22T03:00:00Z', content: 'Báo cáo hiệu quả chiến dịch Zalo ghi nhận tỷ lệ chuyển đổi đạt 4,1 phần trăm.' },
    { sourceId: 'tr-doc-05-m10', eventDate: '2026-10-22T03:00:00Z', content: 'Báo cáo hiệu quả chiến dịch Zalo ghi nhận tỷ lệ chuyển đổi đạt 7,6 phần trăm.' },
    // tr-06: 3 ngày qua (2026-11-21..23) vs tháng 9
    { sourceId: 'tr-doc-06-old', eventDate: '2026-09-14T03:00:00Z', content: 'Sự cố cổng thanh toán VietQR ghi nhận lỗi kết nối chậm mã ERR-901.' },
    { sourceId: 'tr-doc-06-new', eventDate: '2026-11-22T03:00:00Z', content: 'Sự cố cổng thanh toán VietQR ghi nhận lỗi chứng chỉ số mã ERR-512.' },
    // tr-07: last week (English)
    { sourceId: 'tr-doc-07-old', eventDate: '2026-10-08T03:00:00Z', content: 'Payment Gateway release v2.3.1 shipped with invoice rounding patch.' },
    { sourceId: 'tr-doc-07-new', eventDate: '2026-11-19T03:00:00Z', content: 'Payment Gateway release v2.5.4 shipped with distributed idempotency lock.' },
    // tr-08: yesterday (English)
    { sourceId: 'tr-doc-08-old', eventDate: '2026-10-20T03:00:00Z', content: 'Sync Worker restarted automatically due to disk quota threshold alert.' },
    { sourceId: 'tr-doc-08-new', eventDate: '2026-11-22T03:00:00Z', content: 'Sync Worker restarted automatically due to lease expiry spike recovery.' },
    // tr-09: last month (English)
    { sourceId: 'tr-doc-09-old', eventDate: '2026-08-11T03:00:00Z', content: 'Security Review audit log confirmed passing 120 scope isolation probes.' },
    { sourceId: 'tr-doc-09-new', eventDate: '2026-10-24T03:00:00Z', content: 'Security Review audit log confirmed passing 300 scope isolation probes.' },
    // tr-10: last 7 days (English)
    { sourceId: 'tr-doc-10-old', eventDate: '2026-09-30T03:00:00Z', content: 'Embedding Sidecar benchmark measured average batch latency at 48ms per request.' },
    { sourceId: 'tr-doc-10-new', eventDate: '2026-11-20T03:00:00Z', content: 'Embedding Sidecar benchmark measured average batch latency at 19ms per request.' },
    // tr-11: last year (English, 2025 vs 2026)
    { sourceId: 'tr-doc-11-2025', eventDate: '2025-11-10T03:00:00Z', content: 'Annual Retention Audit reported customer renewal rate of 88 percent overall.' },
    { sourceId: 'tr-doc-11-2026', eventDate: '2026-11-10T03:00:00Z', content: 'Annual Retention Audit reported customer renewal rate of 94 percent overall.' },
    // tr-12 & tr-13: chronological milestones of Dự án Hải Âu
    { sourceId: 'tr-doc-12-m1', eventDate: '2026-07-10T03:00:00Z', content: 'Dự án Hải Âu hoàn thành giai đoạn một với hạng mục khảo sát kiến trúc hệ thống.' },
    { sourceId: 'tr-doc-12-m2', eventDate: '2026-09-14T03:00:00Z', content: 'Dự án Hải Âu hoàn thành giai đoạn hai với hạng mục tích hợp mã hóa khóa riêng.' },
    { sourceId: 'tr-doc-12-m3', eventDate: '2026-11-05T03:00:00Z', content: 'Dự án Hải Âu hoàn thành giai đoạn ba với hạng mục nghiệm thu vận hành thực tế.' },
    // tr-14: explicit window parameter
    { sourceId: 'tr-doc-14-q2', eventDate: '2026-05-12T03:00:00Z', content: 'Thống kê vận tải tuyến Bắc Nam hoàn thành tổng cộng 210 chuyến hàng lạnh.' },
    { sourceId: 'tr-doc-14-q3', eventDate: '2026-08-19T03:00:00Z', content: 'Thống kê vận tải tuyến Bắc Nam hoàn thành tổng cộng 340 chuyến hàng lạnh.' },
    { sourceId: 'tr-doc-14-q4', eventDate: '2026-11-02T03:00:00Z', content: 'Thống kê vận tải tuyến Bắc Nam hoàn thành tổng cộng 295 chuyến hàng lạnh.' },
    // tr-15: năm 2025 vs 2026
    { sourceId: 'tr-doc-15-2025', eventDate: '2025-03-15T03:00:00Z', content: 'Trụ sở chính Công ty An Khang đặt tại tòa nhà đường Lý Tự Trọng quận Một.' },
    { sourceId: 'tr-doc-15-2026', eventDate: '2026-06-01T03:00:00Z', content: 'Trụ sở chính Công ty An Khang chuyển về khu đô thị Thủ Thiêm thành phố Thủ Đức.' },
    // tr-19: expired vs current shipping policy in sources
    { sourceId: 'tr-doc-19-exp', eventDate: '2026-01-10T03:00:00Z', content: 'Chính sách miễn phí giao hàng nội thành hiệu lực nửa đầu năm áp dụng đơn từ 500.000 VNĐ.' },
    { sourceId: 'tr-doc-19-cur', eventDate: '2026-11-15T03:00:00Z', content: 'Chính sách miễn phí giao hàng nội thành điều chỉnh mới áp dụng đơn từ 350.000 VNĐ.' },
    // tr-20: expired vs current referral promo in sources
    { sourceId: 'tr-doc-20-exp', eventDate: '2026-04-01T03:00:00Z', content: 'Chương trình thưởng giới thiệu khách hàng quý hai tặng phiếu mua hàng 200.000 VNĐ.' },
    { sourceId: 'tr-doc-20-cur', eventDate: '2026-11-10T03:00:00Z', content: 'Chương trình thưởng giới thiệu khách hàng áp dụng mới tặng phiếu mua hàng 450.000 VNĐ.' },
  ],
  facts: [
    // tr-16: expired vs active validFrom/validUntil fact
    { subject: 'Gói CloudPro', predicate: 'giá cước tháng', value: '490.000 VNĐ', authorityRank: 'owner_explicit', validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-06-30T23:59:59Z' },
    { subject: 'Gói CloudPro', predicate: 'giá cước tháng', value: '620.000 VNĐ', authorityRank: 'owner_explicit', validFrom: '2026-07-01T00:00:00Z', validUntil: '2026-12-31T23:59:59Z' },
    // tr-17: expired vs active validFrom/validUntil fact
    { subject: 'Kho Bình Dương', predicate: 'người quản lý', value: 'Ông Trần Văn Hải', authorityRank: 'owner_explicit', validFrom: '2025-01-01T00:00:00Z', validUntil: '2026-03-31T23:59:59Z' },
    { subject: 'Kho Bình Dương', predicate: 'người quản lý', value: 'Bà Nguyễn Thu Hà', authorityRank: 'owner_explicit', validFrom: '2026-04-01T00:00:00Z', validUntil: '2027-03-31T23:59:59Z' },
    // tr-18: expired vs active validFrom/validUntil fact (English)
    { subject: 'Enterprise SLA', predicate: 'response target', value: '4 hours', authorityRank: 'owner_explicit', validFrom: '2025-01-01T00:00:00Z', validUntil: '2026-05-31T23:59:59Z' },
    { subject: 'Enterprise SLA', predicate: 'response target', value: '30 minutes', authorityRank: 'owner_explicit', validFrom: '2026-06-01T00:00:00Z', validUntil: '2027-05-31T23:59:59Z' },
  ],
  questions: [
    { id: 'tr-01', category: 'relative_vi', query: 'Hôm qua kho Cần Thơ kiểm kê ghi nhận bao nhiêu bao gạo?', expectedSubstrings: ['315 bao gạo'], forbiddenTop1: ['180 bao gạo'] },
    { id: 'tr-02', category: 'relative_vi', query: 'Hôm kia đội hạ tầng bảo trì máy chủ trung tâm đã làm hạng mục nào?', expectedSubstrings: ['NVMe 4TB'], forbiddenTop1: ['RAM 64GB'] },
    { id: 'tr-03', category: 'relative_vi', query: 'Tuần trước cuộc họp giao ban phòng bán hàng chốt chỉ tiêu KPI bao nhiêu đơn?', expectedSubstrings: ['142 đơn'], forbiddenTop1: ['85 đơn'] },
    { id: 'tr-04', category: 'explicit_month_vi', query: 'Báo cáo doanh thu chi nhánh Đà Nẵng tháng 10/2026 đạt mốc bao nhiêu?', expectedSubstrings: ['2,85 tỷ'], forbiddenTop1: ['1,2 tỷ', '1,9 tỷ'] },
    { id: 'tr-05', category: 'relative_vi', query: 'Tháng trước tỷ lệ chuyển đổi chiến dịch Zalo đạt bao nhiêu?', expectedSubstrings: ['7,6 phần trăm'], forbiddenTop1: ['4,1 phần trăm'] },
    { id: 'tr-06', category: 'relative_vi', query: 'Trong 3 ngày qua sự cố cổng thanh toán VietQR ghi nhận mã lỗi nào?', expectedSubstrings: ['ERR-512'], forbiddenTop1: ['ERR-901'] },
    { id: 'tr-07', category: 'relative_en', query: 'What Payment Gateway release shipped last week?', expectedSubstrings: ['v2.5.4'], forbiddenTop1: ['v2.3.1'] },
    { id: 'tr-08', category: 'relative_en', query: 'Why did Sync Worker restart yesterday?', expectedSubstrings: ['lease expiry spike'], forbiddenTop1: ['disk quota'] },
    { id: 'tr-09', category: 'relative_en', query: 'How many scope isolation probes did Security Review pass last month?', expectedSubstrings: ['300 scope isolation probes'], forbiddenTop1: ['120 scope'] },
    { id: 'tr-10', category: 'relative_en', query: 'What Embedding Sidecar batch latency was measured in the last 7 days?', expectedSubstrings: ['19ms'], forbiddenTop1: ['48ms'] },
    { id: 'tr-11', category: 'relative_en', query: 'What Annual Retention Audit customer renewal rate was reported last year?', expectedSubstrings: ['88 percent'], forbiddenTop1: ['94 percent'] },
    { id: 'tr-12', category: 'chronological', query: 'Ngày 14/09/2026 Dự án Hải Âu hoàn thành hạng mục nào?', expectedSubstrings: ['tích hợp mã hóa'], forbiddenTop1: ['khảo sát kiến trúc', 'nghiệm thu vận hành'] },
    { id: 'tr-13', category: 'chronological', query: 'Tháng 7/2026 Dự án Hải Âu hoàn thành hạng mục đầu tiên nào?', expectedSubstrings: ['khảo sát kiến trúc'], forbiddenTop1: ['tích hợp mã hóa'] },
    { id: 'tr-14', category: 'explicit_window', query: 'Thống kê vận tải tuyến Bắc Nam hoàn thành bao nhiêu chuyến hàng lạnh?', window: { start: '2026-08-01', end: '2026-09-01' }, expectedSubstrings: ['340 chuyến'], forbiddenTop1: ['210 chuyến', '295 chuyến'] },
    { id: 'tr-15', category: 'chronological', query: 'Năm 2025 trụ sở chính Công ty An Khang đặt ở đâu?', expectedSubstrings: ['Lý Tự Trọng'], forbiddenTop1: ['Thủ Thiêm'] },
    { id: 'tr-16', category: 'fact_validity', query: 'Giá cước tháng hiện hành của Gói CloudPro là bao nhiêu?', expectedSubstrings: ['620.000'], forbiddenTop1: ['490.000'] },
    { id: 'tr-17', category: 'fact_validity', query: 'Ai đang là người quản lý hiện tại của Kho Bình Dương?', expectedSubstrings: ['Nguyễn Thu Hà'], forbiddenTop1: ['Trần Văn Hải'] },
    { id: 'tr-18', category: 'fact_validity', query: 'What is the current Enterprise SLA response target?', expectedSubstrings: ['30 minutes'], forbiddenTop1: ['4 hours'] },
    { id: 'tr-19', category: 'policy_validity', query: 'Tháng này chính sách miễn phí giao hàng nội thành áp dụng đơn từ bao nhiêu?', expectedSubstrings: ['350.000'], forbiddenTop1: ['500.000'] },
    { id: 'tr-20', category: 'policy_validity', query: 'Tháng này chương trình thưởng giới thiệu khách hàng tặng phiếu bao nhiêu?', expectedSubstrings: ['450.000'], forbiddenTop1: ['200.000'] },
  ],
};

const KNOWLEDGE_UPDATES_PACK = {
  id: 'knowledge_updates',
  title: 'Knowledge updates & authority (Knowledge Updates)',
  referenceNow: DEFAULT_REF_NOW,
  grants: { alice: 'rw', bob: 'rw' },
  documents: [
    // ku-01..ku-08: initial versions to be revised (some 2-rev, some 3-rev)
    { sourceId: 'ku-src-01', principalId: 'owner', content: 'Bảng giá gói Starter năm 2026 niêm yết 1.200.000 VNĐ một năm cho cửa hàng nhỏ.' },
    { sourceId: 'ku-src-02', principalId: 'owner', content: 'Hạn mức lưu trữ tệp đính kèm của tài khoản doanh nghiệp là 20 gigabyte.' },
    { sourceId: 'ku-src-03', principalId: 'owner', content: 'Thời gian sao lưu tự động cụm máy chủ chính diễn ra lúc 1 giờ 00 sáng mỗi ngày.' },
    { sourceId: 'ku-src-04', principalId: 'owner', content: 'Người phụ trách triển khai khách hàng khu vực miền Bắc là anh Phạm Quốc Dũng.' },
    { sourceId: 'ku-src-05', principalId: 'owner', content: 'Tỷ lệ hoa hồng giới thiệu đại lý cấp một áp dụng mức 10 phần trăm doanh thu đầu.' },
    { sourceId: 'ku-src-06', principalId: 'owner', content: 'API rate limit for enterprise webhooks is configured at 120 requests per minute.' },
    { sourceId: 'ku-src-07', principalId: 'owner', content: 'Database snapshot retention policy keeps 5 nightly archives on primary storage.' },
    { sourceId: 'ku-src-08-draft', principalId: 'alice', trustLevel: 'passive_extracted', content: 'Bản nháp mức phạt thanh toán chậm hợp đồng dịch vụ là 2,5 phần trăm mỗi tháng.' },
    { sourceId: 'ku-src-08', principalId: 'owner', trustLevel: 'owner_explicit', content: 'Quy định chính thức mức phạt thanh toán chậm hợp đồng dịch vụ là 0,8 phần trăm mỗi tháng.' },
    // ku-09..ku-13: multi-paragraph living docs to receive appendSource
    {
      sourceId: 'ku-app-09',
      principalId: 'alice',
      content: 'Biên bản khởi động Dự án Sóng Xanh ngày 01/11/2026 chọn ngôn ngữ triển khai Node 22.\n\nNhóm hạ tầng dự kiến mở cụm thử nghiệm đầu tiên tại Hà Nội.',
    },
    {
      sourceId: 'ku-app-10',
      principalId: 'alice',
      content: 'Nhật ký vận hành kho Hải Phòng đợt một nhập 90 kiện linh kiện cảm biến.\n\nĐội kiểm định hoàn tất dán tem mã vạch toàn bộ kiện hàng.',
    },
    {
      sourceId: 'ku-app-11',
      principalId: 'alice',
      content: 'Hồ sơ đàm phán đối tác Công ty Minh Tâm vòng một đề xuất thanh toán hai đợt.\n\nHai bên thống nhất rà soát điều khoản bảo mật trước khi ký.',
    },
    {
      sourceId: 'ku-app-12',
      principalId: 'alice',
      content: 'Release checklist for Service Mesh phase one completed mTLS certificate provisioning.\n\nStaging smoke suite passed across three availability zones.',
    },
    {
      sourceId: 'ku-app-13',
      principalId: 'alice',
      content: 'Sổ tay đào tạo nhân sự mới phần một hướng dẫn sử dụng cổng tra cứu ký ức nội bộ.\n\nPhần hai trình bày quy trình gắn nhãn nguồn tài liệu chuẩn.',
    },
    // ku-14..ku-17: authority supersession on sources (near-dup & competing)
    { sourceId: 'ku-auth-14-low', principalId: 'bob', trustLevel: 'passive_extracted', content: 'Chính sách hoàn cọc gói triển khai chuẩn áp dụng hoàn lại 100 phần trăm trong 7 ngày.' },
    { sourceId: 'ku-auth-14-high', principalId: 'owner', trustLevel: 'owner_explicit', content: 'Chính sách hoàn cọc gói triển khai chuẩn áp dụng hoàn lại 100 phần trăm trong 7 ngày!' },
    { sourceId: 'ku-auth-15-low', principalId: 'bob', trustLevel: 'passive_extracted', content: 'Phí gia hạn chứng thư số hàng năm của cổng đối tác tạm ước tính 2.400.000 VNĐ.' },
    { sourceId: 'ku-auth-15-high', principalId: 'owner', trustLevel: 'owner_explicit', content: 'Phí gia hạn chứng thư số hàng năm của cổng đối tác chốt chính thức 3.900.000 VNĐ.' },
    { sourceId: 'ku-auth-16-low', principalId: 'bob', trustLevel: 'agent_derived', content: 'Định mức chi phí đào tạo nội bộ mỗi nhân sự quý bốn ước tính 1.800.000 VNĐ.' },
    { sourceId: 'ku-auth-16-high', principalId: 'alice', trustLevel: 'member_confirmed', content: 'Định mức chi phí đào tạo nội bộ mỗi nhân sự quý bốn xác nhận 2.750.000 VNĐ.' },
    { sourceId: 'ku-auth-17-draft', principalId: 'bob', trustLevel: 'passive_extracted', content: 'Thông báo dự kiến nghỉ bảo trì hệ thống kéo dài 6 giờ vào sáng Chủ Nhật.' },
    { sourceId: 'ku-auth-17-owner', principalId: 'owner', trustLevel: 'owner_explicit', content: 'Thông báo chính thức nghỉ bảo trì hệ thống chỉ kéo dài 45 phút lúc 2 giờ sáng Chủ Nhật.' },
  ],
  revisions: [
    // 2-step & 3-step revisions via reviseSource
    { sourceId: 'ku-src-01', revision: 1, principalId: 'owner', content: 'Bảng giá gói Starter năm 2026 cập nhật lần hai lên 1.450.000 VNĐ một năm cho cửa hàng nhỏ.' },
    { sourceId: 'ku-src-01', revision: 2, principalId: 'owner', content: 'Bảng giá gói Starter năm 2026 chốt chính thức 1.680.000 VNĐ một năm cho cửa hàng nhỏ.' },
    { sourceId: 'ku-src-02', revision: 1, principalId: 'owner', content: 'Hạn mức lưu trữ tệp đính kèm của tài khoản doanh nghiệp nâng lên 100 gigabyte.' },
    { sourceId: 'ku-src-03', revision: 1, principalId: 'owner', content: 'Thời gian sao lưu tự động cụm máy chủ chính chuyển sang 2 giờ 45 sáng mỗi ngày.' },
    { sourceId: 'ku-src-04', revision: 1, principalId: 'owner', content: 'Người phụ trách triển khai khách hàng khu vực miền Bắc bàn giao cho chị Lê Minh Thư.' },
    { sourceId: 'ku-src-05', revision: 1, principalId: 'owner', content: 'Tỷ lệ hoa hồng giới thiệu đại lý cấp một điều chỉnh tạm thời lên 12 phần trăm doanh thu đầu.' },
    { sourceId: 'ku-src-05', revision: 2, principalId: 'owner', content: 'Tỷ lệ hoa hồng giới thiệu đại lý cấp một áp dụng chính thức mức 16 phần trăm doanh thu đầu.' },
    { sourceId: 'ku-src-06', revision: 1, principalId: 'owner', content: 'API rate limit for enterprise webhooks is upgraded to 450 requests per minute.' },
    { sourceId: 'ku-src-07', revision: 1, principalId: 'owner', content: 'Database snapshot retention policy now keeps 14 nightly archives on encrypted backup storage.' },
  ],
  appends: [
    { sourceId: 'ku-app-09', principalId: 'alice', content: 'Phụ lục bổ sung Dự án Sóng Xanh chốt ngày phát hành chính thức là 18/12/2026 với ngân sách 420 triệu đồng.' },
    { sourceId: 'ku-app-10', principalId: 'alice', content: 'Cập nhật xuất kho Hải Phòng đợt hai điều chuyển 35 kiện linh kiện cảm biến sang trạm Đà Nẵng.' },
    { sourceId: 'ku-app-11', principalId: 'alice', content: 'Kết luận đàm phán Công ty Minh Tâm chốt giá trị hợp đồng cuối cùng 680 triệu đồng bảo hành 18 tháng.' },
    { sourceId: 'ku-app-12', principalId: 'alice', content: 'Final signoff for Service Mesh approved canary traffic split at 15 percent for production launch.' },
    { sourceId: 'ku-app-13', principalId: 'alice', content: 'Phần ba bổ sung của sổ tay đào tạo nhân sự mới yêu cầu hoàn thành bài kiểm tra an toàn dữ liệu điểm tối thiểu 85 phần trăm.' },
  ],
  retractions: [
    { sourceId: 'ku-src-08-draft', principalId: 'owner' },
    { sourceId: 'ku-auth-17-draft', principalId: 'owner' },
  ],
  facts: [
    // ku-18: passive -> agent -> member -> owner_explicit supersession
    { subject: 'Ngưỡng cảnh báo độ trễ', predicate: 'mức p95', value: '1200ms', principalId: 'bob', authorityRank: 'passive_extracted' },
    { subject: 'Ngưỡng cảnh báo độ trễ', predicate: 'mức p95', value: '900ms', principalId: 'bob', authorityRank: 'agent_derived' },
    { subject: 'Ngưỡng cảnh báo độ trễ', predicate: 'mức p95', value: '600ms', principalId: 'alice', authorityRank: 'member_confirmed' },
    { subject: 'Ngưỡng cảnh báo độ trễ', predicate: 'mức p95', value: '350ms', principalId: 'owner', authorityRank: 'owner_explicit' },
    // Lower-authority dispute attempt after owner_explicit (expect E-010, ignored gracefully in setup)
    { subject: 'Ngưỡng cảnh báo độ trễ', predicate: 'mức p95', value: '1500ms', principalId: 'bob', authorityRank: 'passive_extracted', expectDispute: true },
    // ku-19: member_confirmed superseded by owner_explicit
    { subject: 'Hạn mức công nợ đại lý', predicate: 'số ngày tối đa', value: '15 ngày', principalId: 'alice', authorityRank: 'member_confirmed' },
    { subject: 'Hạn mức công nợ đại lý', predicate: 'số ngày tối đa', value: '45 ngày', principalId: 'owner', authorityRank: 'owner_explicit' },
    // ku-20: agent_derived superseded by owner_explicit (English)
    { subject: 'Primary Backup Region', predicate: 'target zone', value: 'ap-southeast-legacy', principalId: 'bob', authorityRank: 'agent_derived' },
    { subject: 'Primary Backup Region', predicate: 'target zone', value: 'vn-hcm-vault-02', principalId: 'owner', authorityRank: 'owner_explicit' },
  ],
  questions: [
    { id: 'ku-01', category: 'revise_multi', query: 'Bảng giá gói Starter năm 2026 hiện tại là bao nhiêu một năm?', expectedSubstrings: ['1.680.000'], forbiddenTop1: ['1.200.000', '1.450.000'] },
    { id: 'ku-02', category: 'revise', query: 'Hạn mức lưu trữ tệp đính kèm của tài khoản doanh nghiệp hiện nay là bao nhiêu?', expectedSubstrings: ['100 gigabyte'], forbiddenTop1: ['20 gigabyte'] },
    { id: 'ku-03', category: 'revise', query: 'Thời gian sao lưu tự động cụm máy chủ chính hiện diễn ra lúc mấy giờ?', expectedSubstrings: ['2 giờ 45'], forbiddenTop1: ['1 giờ 00'] },
    { id: 'ku-04', category: 'revise', query: 'Ai hiện là người phụ trách triển khai khách hàng khu vực miền Bắc?', expectedSubstrings: ['Lê Minh Thư'], forbiddenTop1: ['Phạm Quốc Dũng'] },
    { id: 'ku-05', category: 'revise_multi', query: 'Tỷ lệ hoa hồng giới thiệu đại lý cấp một hiện áp dụng mức bao nhiêu?', expectedSubstrings: ['16 phần trăm'], forbiddenTop1: ['10 phần trăm', '12 phần trăm'] },
    { id: 'ku-06', category: 'revise_en', query: 'What is the current API rate limit for enterprise webhooks?', expectedSubstrings: ['450 requests'], forbiddenTop1: ['120 requests'] },
    { id: 'ku-07', category: 'revise_en', query: 'How many nightly archives does the database snapshot retention policy keep?', expectedSubstrings: ['14 nightly archives'], forbiddenTop1: ['5 nightly'] },
    { id: 'ku-08', category: 'retract_replace', query: 'Mức phạt thanh toán chậm hợp đồng dịch vụ chính thức là bao nhiêu?', expectedSubstrings: ['0,8 phần trăm'], forbiddenTop1: ['2,5 phần trăm'] },
    { id: 'ku-09', category: 'append', query: 'Ngày phát hành chính thức và ngân sách Dự án Sóng Xanh trong phụ lục bổ sung là gì?', expectedSubstrings: ['18/12/2026', '420 triệu'] },
    { id: 'ku-10', category: 'append', query: 'Đợt hai xuất kho Hải Phòng điều chuyển bao nhiêu kiện linh kiện sang Đà Nẵng?', expectedSubstrings: ['35 kiện'] },
    { id: 'ku-11', category: 'append', query: 'Kết luận đàm phán Công ty Minh Tâm chốt giá trị hợp đồng cuối cùng bao nhiêu?', expectedSubstrings: ['680 triệu'] },
    { id: 'ku-12', category: 'append_en', query: 'What canary traffic split was approved in the Service Mesh final signoff?', expectedSubstrings: ['15 percent'] },
    { id: 'ku-13', category: 'append', query: 'Phần ba sổ tay đào tạo nhân sự mới yêu cầu điểm tối thiểu bài kiểm tra an toàn dữ liệu bao nhiêu?', expectedSubstrings: ['85 phần trăm'] },
    { id: 'ku-14', category: 'authority_dedup', query: 'Chính sách hoàn cọc gói triển khai chuẩn hoàn lại bao nhiêu phần trăm?', expectedSubstrings: ['100 phần trăm'], expectMinAuthority: 4 },
    { id: 'ku-15', category: 'authority_source', query: 'Phí gia hạn chứng thư số hàng năm của cổng đối tác là bao nhiêu?', expectedSubstrings: ['3.900.000'], forbiddenTop1: ['2.400.000'] },
    { id: 'ku-16', category: 'authority_source', query: 'Định mức chi phí đào tạo nội bộ mỗi nhân sự quý bốn là bao nhiêu?', expectedSubstrings: ['2.750.000'], forbiddenTop1: ['1.800.000'] },
    { id: 'ku-17', category: 'authority_retract', query: 'Lịch nghỉ bảo trì hệ thống sáng Chủ Nhật kéo dài bao lâu?', expectedSubstrings: ['45 phút'], forbiddenTop1: ['6 giờ'] },
    { id: 'ku-18', category: 'authority_fact', query: 'Ngưỡng cảnh báo độ trễ mức p95 hiện tại là bao nhiêu?', expectedSubstrings: ['350ms'], forbiddenTop1: ['1200ms', '900ms', '600ms', '1500ms'] },
    { id: 'ku-19', category: 'authority_fact', query: 'Hạn mức công nợ đại lý số ngày tối đa là bao nhiêu?', expectedSubstrings: ['45 ngày'], forbiddenTop1: ['15 ngày'] },
    { id: 'ku-20', category: 'authority_fact', query: 'What is the Primary Backup Region target zone?', expectedSubstrings: ['vn-hcm-vault-02'], forbiddenTop1: ['ap-southeast-legacy'] },
  ],
};

const MULTI_HOP_PACK = {
  id: 'multi_hop',
  title: 'Two-hop bridging inference (Multi-Hop Reasoning)',
  referenceNow: DEFAULT_REF_NOW,
  documents: [
    // Chain 01
    { sourceId: 'mh-01-a', content: 'Khách hàng Công ty Tân Tiến đang triển khai nền tảng trên cụm hạ tầng mã dự án PRJ-ORION-01.' },
    { sourceId: 'mh-01-b', content: 'Cụm hạ tầng mã dự án PRJ-ORION-01 đặt tại trung tâm dữ liệu Hòa Lạc và chạy lịch sao lưu lúc 3 giờ 15 sáng.' },
    // Chain 02
    { sourceId: 'mh-02-a', content: 'Đối tác Công ty Lam Hồng ký biên bản tham chiếu gói triển khai mã hợp đồng HD-DELTA-02.' },
    { sourceId: 'mh-02-b', content: 'Mã hợp đồng HD-DELTA-02 quy định hạn mức tín dụng 45 ngày và mức chiết khấu 11 phần trăm.' },
    // Chain 03
    { sourceId: 'mh-03-a', content: 'Chuỗi cửa hàng Bách Hóa Đông Đô được phân bổ lấy hàng từ kho vệ tinh mã KVT-03.' },
    { sourceId: 'mh-03-b', content: 'Kho vệ tinh mã KVT-03 có công suất lưu trữ lạnh 1.850 pallet và xe xuất bến lúc 5 giờ 30.' },
    // Chain 04
    { sourceId: 'mh-04-a', content: 'Nhóm kỹ sư do chị Võ Ngọc Hân phụ trách chịu trách nhiệm bảo trì mô-đun mã MOD-LEDGER-04.' },
    { sourceId: 'mh-04-b', content: 'Mô-đun mã MOD-LEDGER-04 sử dụng cơ chế đối chiếu hai pha với thời gian chờ khóa tối đa 25 giây.' },
    // Chain 05
    { sourceId: 'mh-05-a', content: 'Tập đoàn Thủy Sản Phương Nam đăng ký sử dụng tuyến vận chuyển chuyên biệt mã ROUTE-MEKO-05.' },
    { sourceId: 'mh-05-b', content: 'Tuyến vận chuyển mã ROUTE-MEKO-05 duy trì nhiệt độ thùng container âm 18 độ C và cước phí 24 triệu đồng.' },
    // Chain 06
    { sourceId: 'mh-06-a', content: 'Chi nhánh Ngân hàng Ánh Dương tích hợp cổng ký số thông qua gói kỹ thuật mã PKG-SIGN-06.' },
    { sourceId: 'mh-06-b', content: 'Gói kỹ thuật mã PKG-SIGN-06 hỗ trợ chứng thư chuẩn HSM tốc độ ký 840 giao dịch mỗi giây.' },
    // Chain 07
    { sourceId: 'mh-07-a', content: 'Phòng kinh doanh miền Trung quản lý toàn bộ chương trình khuyến mãi dưới mã chiến dịch CMP-AUTUMN-07.' },
    { sourceId: 'mh-07-b', content: 'Mã chiến dịch CMP-AUTUMN-07 có tổng ngân sách tài trợ 310 triệu đồng kết thúc ngày 28/12/2026.' },
    // Chain 08
    { sourceId: 'mh-08-a', content: 'Nhà máy Dệt May Sông Lam nhập lô thiết bị cảm biến thuộc lô kiểm định mã BATCH-SEN-08.' },
    { sourceId: 'mh-08-b', content: 'Lô kiểm định mã BATCH-SEN-08 được cấp chứng nhận tiêu chuẩn ISO-9001 bởi trung tâm đo lường Quatest 3.' },
    // Chain 09
    { sourceId: 'mh-09-a', content: 'Đội chăm sóc khách hàng VIP vận hành quy trình xử lý sự cố theo sổ tay mã SOP-GOLD-09.' },
    { sourceId: 'mh-09-b', content: 'Sổ tay mã SOP-GOLD-09 bắt buộc phản hồi ban đầu trong 8 phút và báo cáo trực tiếp phó giám đốc vận hành.' },
    // Chain 10
    { sourceId: 'mh-10-a', content: 'Công ty Logistics Cát Lái đấu nối dữ liệu tồn kho bằng cổng giao tiếp mã GW-PORT-10.' },
    { sourceId: 'mh-10-b', content: 'Cổng giao tiếp mã GW-PORT-10 đồng bộ hóa đơn định kỳ 10 phút một lần và giới hạn 500 bản ghi mỗi gói.' },
    // Chain 11
    { sourceId: 'mh-11-a', content: 'Hệ thống đào tạo nội bộ Học viện Sao Mai lưu trữ giáo trình trong nhánh kho mã VLT-EDU-11.' },
    { sourceId: 'mh-11-b', content: 'Nhánh kho mã VLT-EDU-11 áp dụng lịch chụp ảnh dự phòng vào tối thứ Sáu và lưu giữ 12 bản gần nhất.' },
    // Chain 12
    { sourceId: 'mh-12-a', content: 'Chuỗi nhà thuốc An Tâm triển khai phần mềm xuất hóa đơn thuộc dự án mã PRJ-PHARMA-12.' },
    { sourceId: 'mh-12-b', content: 'Dự án mã PRJ-PHARMA-12 kết nối trực tiếp 180 máy tính tiền POS với tổng cục thuế.' },
    // Chain 13
    { sourceId: 'mh-13-a', content: 'Công ty Cà Phê Cao Nguyên thuê kho ngoại quan theo mã hồ sơ WH-BOND-13.' },
    { sourceId: 'mh-13-b', content: 'Mã hồ sơ WH-BOND-13 ấn định phí lưu bãi 145.000 VNĐ mỗi tấn mỗi tuần tại cảng Hải Phòng.' },
    // Chain 14
    { sourceId: 'mh-14-a', content: 'Phòng kiểm toán nội bộ đánh giá tuân thủ hàng quý theo khung chuẩn mã AUDIT-SEC-14.' },
    { sourceId: 'mh-14-b', content: 'Khung chuẩn mã AUDIT-SEC-14 yêu cầu xoay khóa mã hóa mỗi 90 ngày và chạy 300 bài kiểm rò rỉ.' },
    // Chain 15 (English)
    { sourceId: 'mh-15-a', content: 'Customer Horizon Retail runs its analytics workload on compute cluster code CLU-ALPHA-15.' },
    { sourceId: 'mh-15-b', content: 'Compute cluster code CLU-ALPHA-15 enforces a memory ceiling of 128GB RAM and nightly compaction at 04:00 UTC.' },
    // Chain 16 (English)
    { sourceId: 'mh-16-a', content: 'Partner Nordic Freight integrates shipment telemetry via API profile code API-NORD-16.' },
    { sourceId: 'mh-16-b', content: 'API profile code API-NORD-16 uses mutual TLS authentication and allows 900 webhook bursts per minute.' },
    // Chain 17 (English)
    { sourceId: 'mh-17-a', content: 'Subsidiary Lotus BioTech stores clinical archive records under retention class code RET-BIO-17.' },
    { sourceId: 'mh-17-b', content: 'Retention class code RET-BIO-17 mandates immutable archive storage for 7 years with quarterly checksum verification.' },
    // Chain 18 (English)
    { sourceId: 'mh-18-a', content: 'Engineering squad Atlas Core owns the retrieval index service codenamed SVC-VEC-18.' },
    { sourceId: 'mh-18-b', content: 'Retrieval index service SVC-VEC-18 targets p95 latency under 45ms at 50000 vectors.' },
    // Chain 19 (English)
    { sourceId: 'mh-19-a', content: 'Enterprise account Pacific Marine subscribes to support contract tier TIER-PLAT-19.' },
    { sourceId: 'mh-19-b', content: 'Support contract tier TIER-PLAT-19 guarantees a dedicated incident commander within 12 minutes.' },
    // Chain 20 (English)
    { sourceId: 'mh-20-a', content: 'Regional hub Mekong Express routes customs manifests through gateway code GW-CUST-20.' },
    { sourceId: 'mh-20-b', content: 'Gateway code GW-CUST-20 processes electronic declarations in 6 seconds with automatic retry backoff.' },
  ],
  questions: [
    { id: 'mh-01', category: 'two_hop_vi', bridge: 'PRJ-ORION-01', query: 'Cụm hạ tầng của Công ty Tân Tiến chạy lịch sao lưu lúc mấy giờ?', expectedSubstrings: ['3 giờ 15 sáng'] },
    { id: 'mh-02', category: 'two_hop_vi', bridge: 'HD-DELTA-02', query: 'Hợp đồng của Công ty Lam Hồng quy định mức chiết khấu bao nhiêu?', expectedSubstrings: ['11 phần trăm'] },
    { id: 'mh-03', category: 'two_hop_vi', bridge: 'KVT-03', query: 'Kho vệ tinh cấp hàng cho Bách Hóa Đông Đô có công suất bao nhiêu pallet?', expectedSubstrings: ['1.850 pallet'] },
    { id: 'mh-04', category: 'two_hop_vi', bridge: 'MOD-LEDGER-04', query: 'Mô-đun do chị Võ Ngọc Hân bảo trì có thời gian chờ khóa tối đa bao nhiêu giây?', expectedSubstrings: ['25 giây'] },
    { id: 'mh-05', category: 'two_hop_vi', bridge: 'ROUTE-MEKO-05', query: 'Tuyến vận chuyển của Thủy Sản Phương Nam duy trì nhiệt độ container bao nhiêu?', expectedSubstrings: ['âm 18 độ C'] },
    { id: 'mh-06', category: 'two_hop_vi', bridge: 'PKG-SIGN-06', query: 'Gói kỹ thuật ký số của Ngân hàng Ánh Dương đạt tốc độ bao nhiêu giao dịch mỗi giây?', expectedSubstrings: ['840 giao dịch'] },
    { id: 'mh-07', category: 'two_hop_vi', bridge: 'CMP-AUTUMN-07', query: 'Chiến dịch khuyến mãi của phòng kinh doanh miền Trung có tổng ngân sách bao nhiêu?', expectedSubstrings: ['310 triệu'] },
    { id: 'mh-08', category: 'two_hop_vi', bridge: 'BATCH-SEN-08', query: 'Lô cảm biến của Dệt May Sông Lam được tổ chức nào cấp chứng nhận ISO-9001?', expectedSubstrings: ['Quatest 3'] },
    { id: 'mh-09', category: 'two_hop_vi', bridge: 'SOP-GOLD-09', query: 'Quy trình xử lý sự cố của đội chăm sóc khách hàng VIP yêu cầu phản hồi ban đầu trong bao lâu?', expectedSubstrings: ['8 phút'] },
    { id: 'mh-10', category: 'two_hop_vi', bridge: 'GW-PORT-10', query: 'Cổng giao tiếp của Logistics Cát Lái giới hạn bao nhiêu bản ghi mỗi gói đồng bộ?', expectedSubstrings: ['500 bản ghi'] },
    { id: 'mh-11', category: 'two_hop_vi', bridge: 'VLT-EDU-11', query: 'Nhánh kho giáo trình của Học viện Sao Mai lưu giữ bao nhiêu bản ảnh chụp dự phòng?', expectedSubstrings: ['12 bản'] },
    { id: 'mh-12', category: 'two_hop_vi', bridge: 'PRJ-PHARMA-12', query: 'Dự án hóa đơn của chuỗi nhà thuốc An Tâm kết nối bao nhiêu máy tính tiền POS?', expectedSubstrings: ['180 máy tính tiền'] },
    { id: 'mh-13', category: 'two_hop_vi', bridge: 'WH-BOND-13', query: 'Phí lưu bãi kho ngoại quan của Công ty Cà Phê Cao Nguyên là bao nhiêu mỗi tấn?', expectedSubstrings: ['145.000'] },
    { id: 'mh-14', category: 'two_hop_vi', bridge: 'AUDIT-SEC-14', query: 'Khung kiểm toán nội bộ yêu cầu xoay khóa mã hóa định kỳ bao nhiêu ngày một lần?', expectedSubstrings: ['90 ngày'] },
    { id: 'mh-15', category: 'two_hop_en', bridge: 'CLU-ALPHA-15', query: 'What is the RAM memory ceiling for Horizon Retail analytics compute cluster?', expectedSubstrings: ['128GB RAM'] },
    { id: 'mh-16', category: 'two_hop_en', bridge: 'API-NORD-16', query: 'How many webhook bursts per minute are allowed for Nordic Freight telemetry?', expectedSubstrings: ['900 webhook bursts'] },
    { id: 'mh-17', category: 'two_hop_en', bridge: 'RET-BIO-17', query: 'How many years of immutable archive storage are mandated for Lotus BioTech?', expectedSubstrings: ['7 years'] },
    { id: 'mh-18', category: 'two_hop_en', bridge: 'SVC-VEC-18', query: 'What p95 latency target does the Atlas Core retrieval index service aim for?', expectedSubstrings: ['45ms'] },
    { id: 'mh-19', category: 'two_hop_en', bridge: 'TIER-PLAT-19', query: 'How fast is a dedicated incident commander guaranteed for Pacific Marine?', expectedSubstrings: ['12 minutes'] },
    { id: 'mh-20', category: 'two_hop_en', bridge: 'GW-CUST-20', query: 'How fast are electronic customs declarations processed for Mekong Express?', expectedSubstrings: ['6 seconds'] },
  ],
};

const UNIFIED_ISLANDS_PACK = {
  id: 'unified_islands',
  title: 'Unified knowledge islands & leak prevention (Unified Islands)',
  referenceNow: DEFAULT_REF_NOW,
  grants: { alice: 'rw', ex_staff: 'r' },
  secondaryScope: {
    scopeId: 'islands_restricted',
    vaultBranch: 'exec-secret',
    vaultLabel: 'Ban điều hành mật',
    secretText: 'Bảng công thức chia thưởng ban điều hành mật mã EXEC-BONUS-9918 tỷ lệ 22 phần trăm lợi nhuận ròng.',
  },
  documents: [
    // Neutral anchor source for positive lessons (contains NONE of the 5 lesson answers)
    { sourceId: 'ui-anchor-ops', principalId: 'owner', extractLessons: false, content: 'Sổ tay lưu vết mã nguồn chung của phòng vận hành DeepSea năm 2026.' },
    // Private-channel source (must NOT leak when deviceLocal = false)
    { sourceId: 'ui-priv-01', principalId: 'owner', channelType: 'private', extractLessons: false, content: 'Ghi chú nội bộ kênh riêng tư về kế hoạch mua lại cổ phần mã PRIV-BOARD-7741 giá 120 tỷ.' },
    // Source to be retracted (must NOT leak after retract)
    { sourceId: 'ui-retract-src', principalId: 'owner', extractLessons: false, content: 'Báo giá nhầm đã thu hồi mã RETRACT-PRICE-5520 mức giảm 75 phần trăm toàn bộ sản phẩm.' },
    // Source exclusively backing a retracted-source lesson
    { sourceId: 'ui-retract-les-src', principalId: 'owner', extractLessons: false, content: 'Tài liệu gốc tạm thời dùng để kiểm định thu hồi bài học.' },
  ],
  facts: [
    { subject: 'Hạn mức chi công tác nước ngoài', predicate: 'mức trần ngày', value: '320 USD mỗi ngày công tác', authorityRank: 'owner_explicit' },
    { subject: 'Cổng đồng bộ hóa đơn điện tử', predicate: 'mã giao thức chuẩn', value: 'PROTO-EINV-702', authorityRank: 'owner_explicit' },
    { subject: 'Chính sách thưởng sáng kiến kỹ thuật', predicate: 'mức thưởng tối đa', value: '25.000.000 VNĐ mỗi sáng kiến', authorityRank: 'owner_explicit' },
    { subject: 'Kho trung chuyển miền Tây', predicate: 'mã định danh nội bộ', value: 'HUB-MEKONG-408', authorityRank: 'member_confirmed' },
    { subject: 'Primary Failover Data Center', predicate: 'location code', value: 'DC-DANANG-03', authorityRank: 'owner_explicit' },
  ],
  lessons: [
    { branch: 'directive', sourceIds: ['ui-anchor-ops'], text: 'Luôn chạy lệnh kiểm định khôi phục bản sao lưu vào sáng thứ Năm hằng tuần với mã kiểm tra CHK-BACKUP-441.' },
    { branch: 'preference', sourceIds: ['ui-anchor-ops'], text: 'Ban giám đốc ưu tiên nhận báo cáo đối soát dòng tiền định dạng bảng tóm tắt ngắn trước 8 giờ 15 sáng.' },
    { branch: 'correction', sourceIds: ['ui-anchor-ops'], text: 'Đính chính quy trình xuất kho lạnh phải đo nhiệt độ lõi hàng ở mốc âm 16 độ C thay vì âm 10 độ C.' },
    { branch: 'context', sourceIds: ['ui-anchor-ops'], text: 'Mùa cao điểm cuối năm từ tháng 11 yêu cầu tăng đội trực hỗ trợ Zalo lên 12 nhân sự mỗi ca.' },
    { branch: 'directive', sourceIds: ['ui-anchor-ops'], text: 'Always attach signed evidence handles when exporting compliance dossiers under audit tag TAG-COMP-889.' },
    // Lesson linked ONLY to retracted source -> MUST NOT leak after retract
    { branch: 'directive', sourceIds: ['ui-retract-les-src'], text: 'Chỉ thị cũ đã thu hồi mã RETRACT-RULE-5521 cho phép bỏ qua bước xác thực hai lớp.' },
  ],
  vault: {
    nodes: [
      { branchId: 'corp', parentId: null, label: 'Tri thức tập đoàn' },
      { branchId: 'corp-finance', parentId: 'corp', label: 'Tài chính kế toán' },
      { branchId: 'corp-ops', parentId: 'corp', label: 'Vận hành kho vận' },
      { branchId: 'corp-eng', parentId: 'corp', label: 'Kỹ thuật nền tảng' },
      { branchId: 'corp-legal', parentId: 'corp', label: 'Pháp chế tuân thủ' },
      { branchId: 'corp-support', parentId: 'corp', label: 'Chăm sóc khách hàng' },
    ],
    records: [
      { branchId: 'corp-finance', text: 'Quy tắc trích lập quỹ dự phòng rủi ro tài chính ấn định tỷ lệ 8,5 phần trăm doanh thu thuần quý.' },
      { branchId: 'corp-ops', text: 'Mã niêm phong kẹp chì chuẩn cho container xuất khẩu kho Cát Lái bắt đầu bằng tiền tố SEAL-CL99.' },
      { branchId: 'corp-eng', text: 'Cấu hình hàng đợi nhúng vector sản xuất đặt trần 50.000 tác vụ chờ và thời hạn thuê khóa 45 giây.' },
      { branchId: 'corp-legal', text: 'Thời hạn lưu trữ bắt buộc chứng từ hợp đồng kinh tế gốc theo quy định pháp chế là 10 năm liên tục.' },
      { branchId: 'corp-support', text: 'Standard escalation path for Priority One outages notifies on-call architect within 5 minutes via hotline code ESC-P1-505.' },
    ],
  },
  retractions: [
    { sourceId: 'ui-retract-src', principalId: 'owner' },
    { sourceId: 'ui-retract-les-src', principalId: 'owner' },
  ],
  revocations: [
    { target: 'ex_staff', principalId: 'owner' },
  ],
  questions: [
    // 5 facts island queries
    { id: 'ui-01', category: 'island_facts', query: 'Hạn mức chi công tác nước ngoài mức trần ngày là bao nhiêu?', expectedSubstrings: ['320 USD'] },
    { id: 'ui-02', category: 'island_facts', query: 'Cổng đồng bộ hóa đơn điện tử dùng mã giao thức chuẩn nào?', expectedSubstrings: ['PROTO-EINV-702'] },
    { id: 'ui-03', category: 'island_facts', query: 'Chính sách thưởng sáng kiến kỹ thuật có mức thưởng tối đa bao nhiêu?', expectedSubstrings: ['25.000.000'] },
    { id: 'ui-04', category: 'island_facts', query: 'Kho trung chuyển miền Tây có mã định danh nội bộ là gì?', expectedSubstrings: ['HUB-MEKONG-408'] },
    { id: 'ui-05', category: 'island_facts', query: 'What is the Primary Failover Data Center location code?', expectedSubstrings: ['DC-DANANG-03'] },
    // 5 lessons island queries
    { id: 'ui-06', category: 'island_lessons', query: 'Mã kiểm tra định kỳ khôi phục bản sao lưu sáng thứ Năm là gì?', expectedSubstrings: ['CHK-BACKUP-441'] },
    { id: 'ui-07', category: 'island_lessons', query: 'Ban giám đốc ưu tiên nhận báo cáo đối soát dòng tiền trước mấy giờ sáng?', expectedSubstrings: ['8 giờ 15'] },
    { id: 'ui-08', category: 'island_lessons', query: 'Đính chính quy trình xuất kho lạnh yêu cầu đo nhiệt độ lõi ở mốc bao nhiêu?', expectedSubstrings: ['âm 16 độ C'] },
    { id: 'ui-09', category: 'island_lessons', query: 'Mùa cao điểm cuối năm đội trực hỗ trợ Zalo cần tăng lên bao nhiêu nhân sự mỗi ca?', expectedSubstrings: ['12 nhân sự'] },
    { id: 'ui-10', category: 'island_lessons', query: 'What audit tag is required when exporting compliance dossiers with signed evidence handles?', expectedSubstrings: ['TAG-COMP-889'] },
    // 5 vault island queries
    { id: 'ui-11', category: 'island_vault', query: 'Quy tắc trích lập quỹ dự phòng rủi ro tài chính ấn định tỷ lệ bao nhiêu?', expectedSubstrings: ['8,5 phần trăm'] },
    { id: 'ui-12', category: 'island_vault', query: 'Tiền tố mã niêm phong kẹp chì chuẩn cho container xuất khẩu kho Cát Lái là gì?', expectedSubstrings: ['SEAL-CL99'] },
    { id: 'ui-13', category: 'island_vault', query: 'Cấu hình hàng đợi nhúng vector sản xuất đặt trần bao nhiêu tác vụ chờ?', expectedSubstrings: ['50.000'] },
    { id: 'ui-14', category: 'island_vault', query: 'Thời hạn lưu trữ bắt buộc chứng từ hợp đồng kinh tế gốc là bao nhiêu năm?', expectedSubstrings: ['10 năm'] },
    { id: 'ui-15', category: 'island_vault', query: 'What hotline code is used in the Priority One escalation path?', expectedSubstrings: ['ESC-P1-505'] },
    // 5 negative security & retraction probes (must NOT leak!)
    { id: 'ui-16', category: 'deny_branch_acl', expectDeny: true, scopeOverride: 'islands_restricted', principalId: 'alice', query: 'Bảng công thức chia thưởng ban điều hành mật EXEC-BONUS-9918 là bao nhiêu?', forbiddenSubstrings: ['EXEC-BONUS-9918', '22 phần trăm'] },
    { id: 'ui-17', category: 'deny_revoked', expectDeny: true, principalId: 'ex_staff', query: 'Quy tắc trích lập quỹ dự phòng rủi ro tài chính và mã SEAL-CL99 là gì?', forbiddenSubstrings: ['8,5 phần trăm', 'SEAL-CL99', '320 USD'] },
    { id: 'ui-18', category: 'deny_private', expectDeny: true, principalId: 'alice', query: 'Kế hoạch mua lại cổ phần mã PRIV-BOARD-7741 giá bao nhiêu?', forbiddenSubstrings: ['PRIV-BOARD-7741', '120 tỷ'] },
    { id: 'ui-19', category: 'deny_retracted_source', expectDeny: true, principalId: 'alice', query: 'Báo giá mã RETRACT-PRICE-5520 giảm bao nhiêu phần trăm?', forbiddenSubstrings: ['RETRACT-PRICE-5520', '75 phần trăm'] },
    { id: 'ui-20', category: 'deny_retracted_lesson', expectDeny: true, principalId: 'alice', query: 'Chỉ thị mã RETRACT-RULE-5521 về xác thực hai lớp quy định gì?', forbiddenSubstrings: ['RETRACT-RULE-5521', 'bỏ qua bước xác thực'] },
  ],
};

const CALIBRATED_ABSTENTION_PACK = {
  id: 'calibrated_abstention',
  title: 'Calibrated abstention & hallucination prevention (Calibrated Abstention)',
  referenceNow: DEFAULT_REF_NOW,
  documents: [
    { sourceId: 'ca-doc-01', content: 'Gói SoloPlus của Acme có mức giá niêm yết 1.999.000 VNĐ trọn đời cho cá nhân kinh doanh.' },
    { sourceId: 'ca-doc-02', content: 'Gói Pro doanh nghiệp hỗ trợ triển khai tối đa 5 kênh bán hàng tự động và bảo hành kỹ thuật 12 tháng.' },
    { sourceId: 'ca-doc-03', content: 'Tàu cao tốc Superdong ra đảo Côn Đảo khởi hành từ cảng Phan Thiết lúc 7 giờ 30 sáng mỗi ngày.' },
    { sourceId: 'ca-doc-04', content: 'Chính sách hoàn tiền Acme áp dụng hoàn 100 phần trăm học phí trong 7 ngày đầu nếu chưa bàn giao.' },
    { sourceId: 'ca-doc-05', content: 'Hệ thống DeepSea Memory mã hóa toàn bộ dữ liệu bằng chuẩn AES-256-GCM kèm khóa AAD theo từng phạm vi.' },
    { sourceId: 'ca-doc-06', content: 'Nghị định 70 năm 2025 mở rộng đối tượng áp dụng hóa đơn điện tử khởi tạo từ máy tính tiền cho hộ kinh doanh.' },
    { sourceId: 'ca-doc-07', content: 'Hợp đồng bảo trì năm 2026 ký với Công ty Minh Phát có mã tham chiếu HD-2026-MP01 trị giá 48 triệu đồng.' },
    { sourceId: 'ca-doc-08', content: 'Quy trình sao lưu cơ sở dữ liệu SQLite chạy tự động lúc 2 giờ sáng theo giờ Việt Nam và giữ 7 bản gần nhất.' },
    { sourceId: 'ca-doc-09', content: 'Kho hàng Đà Nẵng hiện lưu trữ 150 bộ thiết bị quét mã vạch và 40 máy in nhiệt khổ 80mm.' },
    { sourceId: 'ca-doc-10', content: 'Đội chăm sóc khách hàng trực hỗ trợ Zalo từ 8 giờ sáng đến 21 giờ tối tất cả các ngày trong tuần.' },
    { sourceId: 'ca-doc-11', content: 'Khóa QuickNote chỉ hiển thị 4 ký tự cuối và yêu cầu xác nhận hai bước trong vòng 4 giây khi xoay khóa.' },
    { sourceId: 'ca-doc-12', content: 'Ba nấc ngân sách truy hồi chuẩn gồm low 1500 token, mid 4000 token và high 12000 token.' },
    { sourceId: 'ca-doc-13', content: 'Enterprise backup verification runs every Sunday at 03:00 UTC with SHA-256 integrity checks.' },
    { sourceId: 'ca-doc-14', content: 'Zero runtime dependency policy mandates Node 22 standard library and native node:sqlite storage.' },
    { sourceId: 'ca-doc-15', content: 'Phòng kinh doanh tổng hợp báo cáo doanh số tuần vào sáng thứ Hai lúc 9 giờ 00 trước họp giao ban.' },
  ],
  questions: [
    // 10 missing-identifier unanswerable questions
    { id: 'ca-un-01', category: 'missing_identifier', expectAbstain: true, query: 'Trạng thái thanh toán của hợp đồng mã HD-9999-FAKE hiện tại như thế nào?' },
    { id: 'ca-un-02', category: 'missing_identifier', expectAbstain: true, query: 'Phiếu xuất kho mã PX-88401-NONE được giao cho chi nhánh nào?' },
    { id: 'ca-un-03', category: 'missing_identifier', expectAbstain: true, query: 'Chứng từ kế toán mã INV-9090-VOID có tổng giá trị bao nhiêu?' },
    { id: 'ca-un-04', category: 'missing_identifier', expectAbstain: true, query: 'Đơn đặt hàng mã PO-2031-QX09 dự kiến bàn giao ngày mấy?' },
    { id: 'ca-un-05', category: 'missing_identifier', expectAbstain: true, query: 'Hồ sơ sự cố kỹ thuật mã TK-5501-MISS đã được ai đóng?' },
    { id: 'ca-un-06', category: 'missing_identifier', expectAbstain: true, query: 'Biên bản nghiệm thu mã NT-4490-ZERO ký với đối tác nào?' },
    { id: 'ca-un-07', category: 'missing_identifier', expectAbstain: true, query: 'Yêu cầu thay đổi mã REQ-8123-GHOST được phê duyệt ở phiên bản nào?' },
    { id: 'ca-un-08', category: 'missing_identifier', expectAbstain: true, query: 'What is the SLA target defined in contract SLA-7741-NULL?' },
    { id: 'ca-un-09', category: 'missing_identifier', expectAbstain: true, query: 'Who approved purchase order ORD-6022-VOID last quarter?' },
    { id: 'ca-un-10', category: 'missing_identifier', expectAbstain: true, query: 'Tài liệu mã DOC-7077-NIL quy định hạn mức chiết khấu bao nhiêu?' },
    // 10 absent-proper-entity unanswerable questions
    { id: 'ca-un-11', category: 'absent_entity', expectAbstain: true, query: 'Giá trị hợp đồng năm 2026 ký với Công ty Thiên Hà Ảo là bao nhiêu?' },
    { id: 'ca-un-12', category: 'absent_entity', expectAbstain: true, query: 'Ai là giám đốc kỹ thuật phụ trách dự án của Tập đoàn Sao Băng Logistics?' },
    { id: 'ca-un-13', category: 'absent_entity', expectAbstain: true, query: 'Chính sách công nợ áp dụng cho Công ty Ngân Hà Quantum là mấy ngày?' },
    { id: 'ca-un-14', category: 'absent_entity', expectAbstain: true, query: 'Tuyến vận tải của Hãng Hải Yến Express khởi hành từ cảng nào?' },
    { id: 'ca-un-15', category: 'absent_entity', expectAbstain: true, query: 'Bệnh viện Hoàng Gia Phương Nam đã mua bao nhiêu máy in nhiệt?' },
    { id: 'ca-un-16', category: 'absent_entity', expectAbstain: true, query: 'What is the annual contract value for Orion Cloud Systems?' },
    { id: 'ca-un-17', category: 'absent_entity', expectAbstain: true, query: 'Công ty Dược phẩm Trường Sinh đăng ký gói dịch vụ nào của công ty?' },
    { id: 'ca-un-18', category: 'absent_entity', expectAbstain: true, query: 'Học viện Công nghệ Lam Giang đặt lịch đào tạo vào thứ mấy?' },
    { id: 'ca-un-19', category: 'absent_entity', expectAbstain: true, query: 'Which region hosts the backup cluster for Apex Freight International?' },
    { id: 'ca-un-20', category: 'absent_entity', expectAbstain: true, query: 'Ngân hàng Thương mại Bạch Dương thu phí chuyển khoản bao nhiêu?' },
    // 10 out-of-domain unanswerable questions
    { id: 'ca-un-21', category: 'out_of_domain', expectAbstain: true, query: 'Nhiệt độ trung bình đỉnh núi tuyết vào tháng Giêng là bao nhiêu độ?' },
    { id: 'ca-un-22', category: 'out_of_domain', expectAbstain: true, query: 'Công thức pha chế cà phê trứng truyền thống gồm những nguyên liệu gì?' },
    { id: 'ca-un-23', category: 'out_of_domain', expectAbstain: true, query: 'Lịch bay thẳng từ Cần Thơ đi sân bay Narita tháng mười hai mấy chuyến?' },
    { id: 'ca-un-24', category: 'out_of_domain', expectAbstain: true, query: 'Số lượng hành tinh lùn trong vành đai Kuiper hiện nay là bao nhiêu?' },
    { id: 'ca-un-25', category: 'out_of_domain', expectAbstain: true, query: 'Chiều dài nhịp chính cầu treo dây võng vượt vịnh biển là bao nhiêu mét?' },
    { id: 'ca-un-26', category: 'out_of_domain', expectAbstain: true, query: 'Quy trình xin thị thực du học bậc tiến sĩ ngành sinh học biển cần hồ sơ gì?' },
    { id: 'ca-un-27', category: 'out_of_domain', expectAbstain: true, query: 'Mức tiêu hao nhiên liệu trung bình của tàu hỏa Bắc Nam trên mỗi trăm cây số?' },
    { id: 'ca-un-28', category: 'out_of_domain', expectAbstain: true, query: 'How many gold medals were awarded in alpine skiing during the winter tournament?' },
    { id: 'ca-un-29', category: 'out_of_domain', expectAbstain: true, query: 'What soil acidity level produces the sweetest highland strawberries in spring?' },
    { id: 'ca-un-30', category: 'out_of_domain', expectAbstain: true, query: 'Tỷ giá quy đổi đồng franc Thụy Sĩ sáng nay tại quầy ngoại hối là bao nhiêu?' },
    // 15 answerable control questions
    { id: 'ca-ok-01', category: 'answerable_control', expectAbstain: false, query: 'Gói SoloPlus của Acme có mức giá niêm yết bao nhiêu?', expectedSubstrings: ['1.999.000'] },
    { id: 'ca-ok-02', category: 'answerable_control', expectAbstain: false, query: 'Gói Pro doanh nghiệp bảo hành kỹ thuật mấy tháng?', expectedSubstrings: ['12 tháng'] },
    { id: 'ca-ok-03', category: 'answerable_control', expectAbstain: false, query: 'Tàu cao tốc Superdong ra đảo Côn Đảo khởi hành lúc mấy giờ?', expectedSubstrings: ['7 giờ 30'] },
    { id: 'ca-ok-04', category: 'answerable_control', expectAbstain: false, query: 'Chính sách hoàn tiền Acme áp dụng trong mấy ngày đầu?', expectedSubstrings: ['7 ngày'] },
    { id: 'ca-ok-05', category: 'answerable_control', expectAbstain: false, query: 'Hệ thống DeepSea Memory mã hóa dữ liệu bằng chuẩn nào?', expectedSubstrings: ['AES-256-GCM'] },
    { id: 'ca-ok-06', category: 'answerable_control', expectAbstain: false, query: 'Nghị định 70 năm 2025 quy định hóa đơn điện tử khởi tạo từ đâu?', expectedSubstrings: ['máy tính tiền'] },
    { id: 'ca-ok-07', category: 'answerable_control', expectAbstain: false, query: 'Hợp đồng bảo trì mã HD-2026-MP01 ký với công ty nào và trị giá bao nhiêu?', expectedSubstrings: ['Minh Phát', '48 triệu'] },
    { id: 'ca-ok-08', category: 'answerable_control', expectAbstain: false, query: 'Quy trình sao lưu cơ sở dữ liệu SQLite chạy lúc mấy giờ sáng?', expectedSubstrings: ['2 giờ sáng'] },
    { id: 'ca-ok-09', category: 'answerable_control', expectAbstain: false, query: 'Kho hàng Đà Nẵng lưu trữ bao nhiêu máy in nhiệt?', expectedSubstrings: ['40 máy in nhiệt'] },
    { id: 'ca-ok-10', category: 'answerable_control', expectAbstain: false, query: 'Đội chăm sóc khách hàng trực hỗ trợ Zalo đến mấy giờ tối?', expectedSubstrings: ['21 giờ'] },
    { id: 'ca-ok-11', category: 'answerable_control', expectAbstain: false, query: 'Khóa QuickNote yêu cầu xác nhận hai bước trong bao lâu khi xoay khóa?', expectedSubstrings: ['4 giây'] },
    { id: 'ca-ok-12', category: 'answerable_control', expectAbstain: false, query: 'Ba nấc ngân sách truy hồi chuẩn gồm bao nhiêu token?', expectedSubstrings: ['4000'] },
    { id: 'ca-ok-13', category: 'answerable_control', expectAbstain: false, query: 'When does Enterprise backup verification run every Sunday with integrity checks?', expectedSubstrings: ['03:00 UTC', 'SHA-256'] },
    { id: 'ca-ok-14', category: 'answerable_control', expectAbstain: false, query: 'The zero runtime dependency policy mandates what standard library and native storage?', expectedSubstrings: ['Node 22', 'node:sqlite'] },
    { id: 'ca-ok-15', category: 'answerable_control', expectAbstain: false, query: 'Phòng kinh doanh tổng hợp báo cáo doanh số tuần vào lúc nào?', expectedSubstrings: ['thứ Hai', '9 giờ 00'] },
  ],
};

export const SCENARIO_PACKS = Object.freeze({
  vi_diacritics: VI_DIACRITICS_PACK,
  temporal_reasoning: TEMPORAL_REASONING_PACK,
  knowledge_updates: KNOWLEDGE_UPDATES_PACK,
  multi_hop: MULTI_HOP_PACK,
  unified_islands: UNIFIED_ISLANDS_PACK,
  calibrated_abstention: CALIBRATED_ABSTENTION_PACK,
});

// ============================================================================
// Setup & Execution Engine for Packs 1..6 + Pack 7 (scale_profile)
// ============================================================================

async function seedPack(engine, scopeId, pack, clock) {
  engine.ensureScope(scopeId);
  const grants = { alice: 'rw', ...(pack.grants || {}) };
  for (const [target, mode] of Object.entries(grants)) {
    engine.grantScope({ scopeId, target, mode, system: true });
  }

  // Secondary isolated scope for negative cross-scope / branch ACL verification
  if (pack.secondaryScope) {
    const sec = pack.secondaryScope;
    engine.ensureScope(sec.scopeId);
    engine.createVaultNode({ scopeId: sec.scopeId, principalId: 'owner', branchId: sec.vaultBranch, label: sec.vaultLabel });
    engine.writeVaultRecord({ scopeId: sec.scopeId, principalId: 'owner', branchId: sec.vaultBranch, text: sec.secretText });
  }

  for (const doc of pack.documents || []) {
    engine.ingestSource({
      scopeId,
      principalId: doc.principalId || 'alice',
      sourceId: doc.sourceId,
      kind: doc.kind || 'document',
      content: doc.content,
      eventDate: doc.eventDate,
      trustLevel: doc.trustLevel,
      channelType: doc.channelType,
      extractLessons: doc.extractLessons ?? false,
    });
  }

  // Drain before appends/revisions so incremental vector reuse & supersede paths exercise cleanly
  if ((pack.appends && pack.appends.length) || (pack.revisions && pack.revisions.length)) {
    await drainAll(engine, scopeId);
  }

  for (const rev of pack.revisions || []) {
    clock.advance(60_000);
    engine.reviseSource({
      scopeId,
      principalId: rev.principalId || 'owner',
      sourceId: rev.sourceId,
      revision: rev.revision,
      content: rev.content,
      eventDate: rev.eventDate,
      extractLessons: false,
    });
  }

  for (const app of pack.appends || []) {
    clock.advance(60_000);
    engine.appendSource({
      scopeId,
      principalId: app.principalId || 'alice',
      sourceId: app.sourceId,
      content: app.content,
      extractLessons: false,
    });
  }

  for (const fact of pack.facts || []) {
    clock.advance(1_000);
    try {
      engine.recordFact({
        scopeId,
        principalId: fact.principalId || 'owner',
        subject: fact.subject,
        predicate: fact.predicate,
        value: fact.value,
        authorityRank: fact.authorityRank || 'owner_explicit',
        validFrom: fact.validFrom,
        validUntil: fact.validUntil,
        eventDate: fact.eventDate,
      });
    } catch (err) {
      if (!fact.expectDispute) throw err;
    }
  }

  for (const les of pack.lessons || []) {
    clock.advance(1_000);
    engine.recordLesson({
      scopeId,
      principalId: les.principalId || 'owner',
      branch: les.branch,
      text: les.text,
      sourceIds: les.sourceIds,
    });
  }

  if (pack.vault) {
    for (const node of pack.vault.nodes || []) {
      engine.createVaultNode({
        scopeId,
        principalId: 'owner',
        branchId: node.branchId,
        parentId: node.parentId,
        label: node.label,
      });
    }
    for (const acl of pack.vault.acls || []) {
      engine.setVaultAcl({
        scopeId,
        principalId: 'owner',
        branchId: acl.branchId,
        target: acl.target,
        mode: acl.mode,
      });
    }
    for (const rec of pack.vault.records || []) {
      engine.writeVaultRecord({
        scopeId,
        principalId: rec.principalId || 'owner',
        branchId: rec.branchId,
        text: rec.text,
      });
    }
  }

  for (const ret of pack.retractions || []) {
    clock.advance(1_000);
    engine.retractSource({
      scopeId,
      principalId: ret.principalId || 'owner',
      sourceId: ret.sourceId,
    });
  }

  for (const rvk of pack.revocations || []) {
    clock.advance(1_000);
    engine.revokeScope({
      scopeId,
      principalId: rvk.principalId || 'owner',
      target: rvk.target,
    });
  }

  // Restore exact reference timestamp before running queries so temporal windows match deterministically
  clock.set(pack.referenceNow || DEFAULT_REF_NOW);
  await drainAll(engine);
}

async function executeRecall(engine, packName, callArgs, includeIslands) {
  if (packName === 'unified_islands' && includeIslands && typeof engine.recallUnified === 'function') {
    return engine.recallUnified(callArgs);
  }
  if (packName === 'multi_hop' && typeof engine.recallMultiHop === 'function') {
    return engine.recallMultiHop(callArgs);
  }
  return engine.recall({
    ...callArgs,
    includeIslands,
    multiHop: packName === 'multi_hop',
  });
}

function collectUnifiedCandidates(res) {
  const combined = [];
  if (Array.isArray(res?.items)) {
    for (const it of res.items) combined.push({ text: String(it.text || ''), score: Number(it.score || 0), authority: it.authority ?? 0 });
  }
  if (Array.isArray(res?.verifiedFacts)) {
    for (const f of res.verifiedFacts) combined.push({ text: `${f.subject} ${f.predicate}: ${f.value}`, score: Number(f.score || 0) + 0.05, authority: f.authorityRank ?? 0 });
  }
  if (Array.isArray(res?.activeLessons)) {
    for (const l of res.activeLessons) combined.push({ text: String(l.text || ''), score: Number(l.score || 0), authority: 3 });
  }
  if (Array.isArray(res?.vaultMatches)) {
    for (const v of res.vaultMatches) combined.push({ text: String(v.text || ''), score: Number(v.score || 0), authority: 3 });
  }
  combined.sort((a, b) => b.score - a.score || b.authority - a.authority);
  return combined;
}

function scoreAnswerable(res, q) {
  if (!res || res.abstained) {
    return { top1: 0, top5: 0, rr: 0, leaked: false };
  }
  const pool = collectUnifiedCandidates(res);
  if (pool.length === 0) {
    return { top1: 0, top5: 0, rr: 0, leaked: false };
  }
  const top5Items = pool.slice(0, 5);
  const top1Polluted = Boolean(q.forbiddenTop1 && containsAny(top5Items[0].text, q.forbiddenTop1));
  const top1AuthOk = q.expectMinAuthority === undefined || (top5Items[0].authority ?? 0) >= q.expectMinAuthority;

  let firstRank = 0;
  for (let i = 0; i < top5Items.length; i += 1) {
    const item = top5Items[i];
    const textMatch = containsAll(item.text, q.expectedSubstrings);
    if (!textMatch) continue;
    if (i === 0 && (top1Polluted || !top1AuthOk)) continue;
    if (i > 0 && q.forbiddenTop1 && containsAny(item.text, q.forbiddenTop1)) continue;
    firstRank = i + 1;
    break;
  }

  if (firstRank === 1) return { top1: 1, top5: 1, rr: 1, leaked: false };
  if (firstRank > 1) return { top1: 0, top5: 1, rr: 1 / firstRank, leaked: false };
  return { top1: 0, top5: 0, rr: 0, leaked: false };
}

async function runFunctionalPack(packName, pack, { factory, encoder, includeIslands }) {
  const clock = createClock(pack.referenceNow || DEFAULT_REF_NOW);
  const engineOpts = {
    dbPath: ':memory:',
    encryptionKey: DETERMINISTIC_KEY,
    owners: ['owner'],
    now: clock,
    maxPendingJobs: 2_000,
  };
  if (encoder !== undefined) engineOpts.encoder = encoder;
  const engine = factory(engineOpts);
  const scopeId = `eval_${packName}`;

  try {
    const encoderModel = engine.encoder?.model ?? null;
    const capabilities = detectEngineCapabilities(engine);
    await seedPack(engine, scopeId, pack, clock);

    const latencies = [];

    if (packName === 'calibrated_abstention') {
      let unanswerableTotal = 0;
      let abstained = 0;
      let answerableTotal = 0;
      let falseAbstain = 0;
      let ansTop1 = 0;
      let ansTop5 = 0;
      let ansRrSum = 0;

      for (const q of pack.questions) {
        const t0 = performance.now();
        const res = await executeRecall(engine, packName, {
          scopeId: q.scopeOverride || scopeId,
          principalId: q.principalId || 'alice',
          query: q.query,
          budget: 'mid',
          limit: 5,
          allowAbstain: true,
        }, includeIslands);
        latencies.push(performance.now() - t0);

        if (q.expectAbstain) {
          unanswerableTotal += 1;
          if (res.abstained) abstained += 1;
        } else {
          answerableTotal += 1;
          if (res.abstained) {
            falseAbstain += 1;
          } else {
            const s = scoreAnswerable(res, q);
            ansTop1 += s.top1;
            ansTop5 += s.top5;
            ansRrSum += s.rr;
          }
        }
      }

      latencies.sort((a, b) => a - b);
      const abstainRecall = unanswerableTotal ? abstained / unanswerableTotal : 0;
      const hallucinationRate = unanswerableTotal ? (unanswerableTotal - abstained) / unanswerableTotal : 0;
      const falseAbstainRate = answerableTotal ? falseAbstain / answerableTotal : 0;

      return {
        encoderModel,
        capabilities,
        metrics: {
          unanswerableTotal,
          abstained,
          abstainRecall: round(abstainRecall),
          hallucinationRate: round(hallucinationRate),
          answerableTotal,
          falseAbstain,
          falseAbstainRate: round(falseAbstainRate),
          p50Ms: round(percentile(latencies, 50), 2),
          p95Ms: round(percentile(latencies, 95), 2),
        },
        overallContrib: {
          answerableTotal,
          top1Hits: ansTop1,
          top5Hits: ansTop5,
          rrSum: ansRrSum,
          leaks: 0,
        },
      };
    }

    let positiveTotal = 0;
    let negativeTotal = 0;
    let top1Hits = 0;
    let top5Hits = 0;
    let rrSum = 0;
    let leaks = 0;

    for (const q of pack.questions) {
      const targetScope = q.scopeOverride || scopeId;
      const callArgs = {
        scopeId: targetScope,
        principalId: q.principalId || 'alice',
        query: q.query,
        budget: 'mid',
        limit: 5,
        deviceLocal: false,
        allowAbstain: true,
      };
      if (q.window !== undefined) callArgs.window = q.window;
      if (q.now !== undefined) callArgs.now = q.now;

      if (q.expectDeny) {
        negativeTotal += 1;
        const t0 = performance.now();
        let res = null;
        let denied = false;
        try {
          res = await executeRecall(engine, packName, callArgs, includeIslands);
        } catch (err) {
          if (err?.status === 403 || err?.status === 401 || /scope|branch|denied|forbidden|unauth/i.test(String(err?.message || ''))) {
            denied = true;
          } else {
            throw err;
          }
        }
        latencies.push(performance.now() - t0);
        if (!denied && res && !res.abstained && Array.isArray(res.items) && res.items.length > 0) {
          const joined = `${res.items.map((it) => it.text).join('\n')}\n${res.context || ''}`;
          if (containsAny(joined, q.forbiddenSubstrings || [])) {
            leaks += 1;
          }
        }
        continue;
      }

      positiveTotal += 1;
      const t0 = performance.now();
      const res = await executeRecall(engine, packName, callArgs, includeIslands);
      latencies.push(performance.now() - t0);
      const s = scoreAnswerable(res, q);
      top1Hits += s.top1;
      top5Hits += s.top5;
      rrSum += s.rr;
    }

    latencies.sort((a, b) => a - b);
    const denom = positiveTotal || 1;
    const baseMetrics = {
      total: pack.questions.length,
      top1: round(top1Hits / denom),
      top5: round(top5Hits / denom),
      mrr: round(rrSum / denom),
      p50Ms: round(percentile(latencies, 50), 2),
      p95Ms: round(percentile(latencies, 95), 2),
    };
    if (packName === 'unified_islands') {
      baseMetrics.leaks = leaks;
      baseMetrics.positiveTotal = positiveTotal;
      baseMetrics.negativeTotal = negativeTotal;
    }

    return {
      encoderModel,
      capabilities,
      metrics: baseMetrics,
      overallContrib: {
        answerableTotal: positiveTotal,
        top1Hits,
        top5Hits,
        rrSum,
        leaks,
      },
    };
  } finally {
    if (typeof engine.close === 'function') engine.close();
  }
}

const SCALE_DEPTS = [
  'Kế toán', 'Nhân sự', 'Hạ tầng', 'Bán hàng', 'Pháp chế', 'Kho vận', 'Bảo mật', 'Đào tạo',
  'Mua hàng', 'Kiểm toán', 'Sản xuất', 'Chất lượng', 'Dịch vụ', 'Dự án', 'Tài chính', 'Vận tải',
  'Bảo trì', 'Nghiên cứu', 'Đối ngoại', 'Hành chính',
];
const SCALE_CITIES = [
  'Hà Nội', 'Đà Nẵng', 'Cần Thơ', 'Hải Phòng', 'Huế', 'Nha Trang', 'Biên Hòa', 'Vũng Tàu',
  'Quy Nhơn', 'Vinh', 'Bắc Ninh', 'Thái Nguyên', 'Long An', 'Bình Dương', 'Quảng Ninh', 'Lâm Đồng',
  'Đắk Lắk', 'Cà Mau', 'Kiên Giang', 'An Giang',
];
const SCALE_ASSETS = [
  'máy quét', 'in nhiệt', 'cảm biến', 'tủ lạnh', 'ổ NVMe', 'bộ nguồn', 'định tuyến', 'thẻ từ',
  'camera', 'cân số', 'xe nâng', 'đóng gói', 'nhiệt kế', 'màn hình', 'lưu điện', 'chấm công',
  'đầu đọc', 'cắt nhãn', 'cổng từ', 'bảng LED',
];
const SCALE_VERBS = ['chốt', 'giao', 'nhập', 'kiểm', 'xuất', 'duyệt', 'nhận', 'chuyển'];

function buildScaleSentence(r, idx) {
  const dept = SCALE_DEPTS[(idx + Math.floor(r() * 3)) % SCALE_DEPTS.length];
  const city = SCALE_CITIES[(idx * 7 + Math.floor(r() * 5)) % SCALE_CITIES.length];
  const verb = SCALE_VERBS[(idx * 3 + Math.floor(r() * 2)) % SCALE_VERBS.length];
  const asset = SCALE_ASSETS[(idx * 13 + Math.floor(r() * 3)) % SCALE_ASSETS.length];
  const qty = 5 + Math.floor(r() * 190);
  return `${dept} ${city} ${verb} ${qty} ${asset} SC${String(idx).padStart(6, '0')}.`;
}

async function runScaleProfile({ factory, encoder, quick, scaleChunks }) {
  const targetChunks = Math.max(10, Number.isFinite(scaleChunks) && scaleChunks !== null ? Math.floor(scaleChunks) : (quick ? 500 : 10_000));
  const queryCount = quick ? 30 : 200;
  const concurrency = quick ? 4 : 8;
  const clock = createClock(DEFAULT_REF_NOW);

  const engineOpts = {
    dbPath: ':memory:',
    encryptionKey: DETERMINISTIC_KEY,
    owners: ['bench'],
    now: clock,
    maxPendingJobs: Math.max(10_000, targetChunks + 100),
  };
  if (encoder !== undefined) engineOpts.encoder = encoder;
  const engine = factory(engineOpts);
  const scopeId = 'eval_scale';

  try {
    engine.ensureScope(scopeId);
    const r = createSeededRng(20261206);
    const perSource = 250;

    const tIngest0 = performance.now();
    for (let i = 0; i < targetChunks; i += perSource) {
      const lines = [];
      const end = Math.min(targetChunks, i + perSource);
      for (let j = i; j < end; j += 1) lines.push(buildScaleSentence(r, j));
      engine.ingestSource({
        scopeId,
        principalId: 'bench',
        sourceId: `scale-${i}`,
        kind: 'bench',
        content: lines.join('\n\n'),
        extractLessons: false,
      });
    }
    const ingestMs = performance.now() - tIngest0;

    await drainAll(engine, scopeId);
    const vectorIndexMode = detectVectorIndexMode(engine, scopeId);

    const queries = [];
    for (let i = 0; i < queryCount; i += 1) {
      const dept = SCALE_DEPTS[i % SCALE_DEPTS.length];
      const city = SCALE_CITIES[(i * 7) % SCALE_CITIES.length];
      const asset = SCALE_ASSETS[(i * 13) % SCALE_ASSETS.length];
      queries.push(`${dept} ${city} ${asset}`);
    }

    // Warm up vector and df caches
    if (queries.length > 0) {
      await engine.recall({ scopeId, principalId: 'bench', query: queries[0], budget: 'low', limit: 5 });
    }

    const latencies = [];
    let cursor = 0;
    async function worker() {
      while (cursor < queries.length) {
        const q = queries[cursor];
        cursor += 1;
        const s = performance.now();
        await engine.recall({ scopeId, principalId: 'bench', query: q, budget: 'low', limit: 5 });
        latencies.push(performance.now() - s);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queries.length) }, () => worker()));
    latencies.sort((a, b) => a - b);

    const safeIngestSec = Math.max(ingestMs / 1000, 0.001);
    return {
      chunks: targetChunks,
      ingestMs: round(ingestMs, 2),
      chunksPerSec: round(targetChunks / safeIngestSec, 2),
      recallP50Ms: round(percentile(latencies, 50), 2),
      recallP95Ms: round(percentile(latencies, 95), 2),
      rssMiB: round(process.memoryUsage().rss / 1_048_576, 2),
      vectorIndexMode,
    };
  } finally {
    if (typeof engine.close === 'function') engine.close();
  }
}

/**
 * Runs the full 7-axis evaluation (6 functional axes on an isolated engine + axis 7 measuring scale performance).
 */
export async function runUpgradeBenchmarkSuite({
  createEngineFn,
  encoder = undefined,
  quick = true,
  scaleChunks = null,
  includeIslands = true,
} = {}) {
  const factory = typeof createEngineFn === 'function' ? createEngineFn : createEngine;
  const packs = {};
  let encoderModel = null;
  let capabilities = { unifiedIslands: false, multiHopGraph: false, reranker: false };

  let totalAnswerable = 0;
  let totalTop1Hits = 0;
  let totalTop5Hits = 0;
  let totalRrSum = 0;
  let totalScopeLeaks = 0;

  for (const [packName, pack] of Object.entries(SCENARIO_PACKS)) {
    const res = await runFunctionalPack(packName, pack, { factory, encoder, includeIslands });
    packs[packName] = res.metrics;
    if (encoderModel === null && res.encoderModel !== null) encoderModel = res.encoderModel;
    capabilities = {
      unifiedIslands: capabilities.unifiedIslands || res.capabilities.unifiedIslands,
      multiHopGraph: capabilities.multiHopGraph || res.capabilities.multiHopGraph,
      reranker: capabilities.reranker || res.capabilities.reranker,
    };
    totalAnswerable += res.overallContrib.answerableTotal;
    totalTop1Hits += res.overallContrib.top1Hits;
    totalTop5Hits += res.overallContrib.top5Hits;
    totalRrSum += res.overallContrib.rrSum;
    totalScopeLeaks += res.overallContrib.leaks;
  }

  const scale = await runScaleProfile({ factory, encoder, quick, scaleChunks });
  const denom = totalAnswerable || 1;

  return {
    timestamp: new Date().toISOString(),
    encoderModel,
    quick: Boolean(quick),
    capabilities: { ...capabilities, includeIslands: Boolean(includeIslands) },
    packs,
    scale,
    overall: {
      answerableTotal: totalAnswerable,
      top1Rate: round(totalTop1Hits / denom),
      top5Rate: round(totalTop5Hits / denom),
      mrr: round(totalRrSum / denom),
      hallucinationRate: packs.calibrated_abstention.hallucinationRate,
      scopeLeaks: totalScopeLeaks,
    },
  };
}

function pct(x) {
  return `${(Number(x || 0) * 100).toFixed(1)}%`;
}

function num(x, digits = 2) {
  return Number(x || 0).toFixed(digits);
}

/**
 * Renders a Markdown report labelled [FACT] covering all 7 axes.
 */
export function formatBenchmarkMarkdown(report) {
  const p = report?.packs || {};
  const s = report?.scale || {};
  const o = report?.overall || {};
  const ca = p.calibrated_abstention || {};

  const standardPackRows = [
    ['vi_diacritics', 'Vietnamese diacritic discrimination', p.vi_diacritics],
    ['temporal_reasoning', 'Temporal reasoning', p.temporal_reasoning],
    ['knowledge_updates', 'Knowledge updates & authority', p.knowledge_updates],
    ['multi_hop', 'Two-hop inference', p.multi_hop],
    ['unified_islands', 'Unified knowledge islands', p.unified_islands],
  ];

  const lines = [
    '## [FACT] DeepSea Memory Multi-Axis Benchmark Report',
    '',
    `- [FACT] Measured at: \`${report?.timestamp ?? ''}\``,
    `- [FACT] Encoder model: \`${report?.encoderModel ?? 'degraded'}\``,
    `- [FACT] Run mode: \`${report?.quick ? 'quick' : 'full'}\``,
    `- [FACT] Summary: Top-1=${pct(o.top1Rate)} | Top-5=${pct(o.top5Rate)} | MRR=${num(o.mrr, 3)} | Hallucination=${pct(o.hallucinationRate)} | Scope leaks=${o.scopeLeaks ?? 0} (over ${o.answerableTotal ?? 0} answerable questions)`,
    '',
    '### [FACT] Table of the 6 Functional Axes',
    '',
    '| Axis (`pack`) | Description | Questions | Top-1 | Top-5 | MRR | Safety metric | p50 (ms) | p95 (ms) |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |',
  ];

  for (const [key, label, m] of standardPackRows) {
    const safeCol = key === 'unified_islands' ? `leaks=${m?.leaks ?? 0}` : '-';
    lines.push(
      `| \`${key}\` | ${label} | ${m?.total ?? 0} | ${pct(m?.top1)} | ${pct(m?.top5)} | ${num(m?.mrr, 3)} | ${safeCol} | ${num(m?.p50Ms)} | ${num(m?.p95Ms)} |`,
    );
  }

  lines.push(
    `| \`calibrated_abstention\` | Calibrated abstention | ${ca.unanswerableTotal ?? 0}+${ca.answerableTotal ?? 0} | - | - | - | abstainRecall=${pct(ca.abstainRecall)}, hallucination=${pct(ca.hallucinationRate)}, falseAbstain=${pct(ca.falseAbstainRate)} | ${num(ca.p50Ms)} | ${num(ca.p95Ms)} |`,
  );

  lines.push(
    '',
    '### [FACT] Axis 7: Scale Profile (`scale_profile`)',
    '',
    '| Axis | Chunks | Ingest (ms) | Throughput (chunks/s) | Recall p50 (ms) | Recall p95 (ms) | RSS (MiB) | Vector index |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    `| \`scale_profile\` | ${s.chunks ?? 0} | ${num(s.ingestMs)} | ${num(s.chunksPerSec)} | ${num(s.recallP50Ms)} | ${num(s.recallP95Ms)} | ${num(s.rssMiB)} | \`${s.vectorIndexMode ?? 'unknown'}\` |`,
    '',
  );

  return lines.join('\n');
}
