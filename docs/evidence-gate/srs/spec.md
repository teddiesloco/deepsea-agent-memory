---
type: srs
feature: "evidence-gate"
status: draft
version: 1.0.0
owner: "@ags-ba"
updated: 2026-12-14
links: []
changelog:
  - "2026-12-14 | /init | Khởi tạo tài liệu chuẩn AGS-BA"
---

# Đặc Tả Yêu Cầu Phần Mềm — Tài Liệu Chính (SRS Spec) — Abstain on unsupported evidence without losing answerable recall

> **Mục đích tài liệu:** Đặc tả chi tiết FR-evidence-gate-{NNN}, NFR-evidence-gate-{NNN}, BR-evidence-gate-{NNN} và Ma trận Lỗi E-evidence-gate-{NNN}.
> **Quy chuẩn áp dụng:** `.claude/rules/ba-conventions.md`, `.claude/rules/naming-conventions.md`, `.claude/rules/approval-gate.md`, `.claude/rules/ba-conventions.md`.

## 1. 1. Tổng quan Hệ thống & Phạm vi Tính năng

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `FR-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *1. Tổng quan Hệ thống & Phạm vi Tính năng* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-001` (nếu có). | `P0` |

## 2. 2. Yêu cầu Chức năng Chi tiết (FR-evidence-gate-{NNN})

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `FR-evidence-gate-002` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *2. Yêu cầu Chức năng Chi tiết (FR-evidence-gate-{NNN})* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-002` (nếu có). | `P0` |

## 3. 3. Quy tắc Nghiệp vụ & Công thức Tính toán (BR-evidence-gate-{NNN})

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `BR-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *3. Quy tắc Nghiệp vụ & Công thức Tính toán (BR-evidence-gate-{NNN})* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-003` (nếu có). | `P0` |

## 4. 4. Yêu cầu Phi Chức năng: Hiệu năng, Bảo mật, Độ sẵn sàng (NFR-evidence-gate-{NNN})

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `NFR-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *4. Yêu cầu Phi Chức năng: Hiệu năng, Bảo mật, Độ sẵn sàng (NFR-evidence-gate-{NNN})* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-004` (nếu có). | `P0` |

## 5. 5. Ma trận Mã lỗi & Thông báo Hiển thị (E-evidence-gate-{NNN})

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `E-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *5. Ma trận Mã lỗi & Thông báo Hiển thị (E-evidence-gate-{NNN})* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-005` (nếu có). | `P0` |

## 6. 6. Giả định, Phụ thuộc & Câu hỏi Mở (OQ-{NNN})

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `FR-evidence-gate-006` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *6. Giả định, Phụ thuộc & Câu hỏi Mở (OQ-{NNN})* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-006` (nếu có). | `P0` |

## 7. Danh sách Câu hỏi Mở (Open Questions — OQ)

- [ ] **OQ-001** *(Owner: `@po`, Hạn: `2026-12-14`, Mức độ: `Blocking`)*: Nêu câu hỏi nghiệp vụ còn chờ xác nhận kèm 2 phương án đề xuất (Option A / Option B).

## 8. Checklist Tự Kiểm Tra Trước Khi Chuyển `in-review`

- [ ] 100% các mục yêu cầu đã gắn mã định danh chuẩn (`FR-evidence-gate-NNN`) và liên kết ngược về tài liệu thượng nguồn.
- [ ] Không còn từ ngữ định tính mơ hồ; mọi trường hợp lỗi đều đã gắn mã `E-evidence-gate-NNN`.
- [ ] Đã giải quyết hoặc gắn người phụ trách cho toàn bộ các câu hỏi mở `OQ-NNN`.
