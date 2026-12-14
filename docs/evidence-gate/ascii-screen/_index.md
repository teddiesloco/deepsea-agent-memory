---
type: screen-index
feature: "evidence-gate"
status: draft
version: 1.0.0
owner: "@ags-ba"
updated: 2026-12-14
links: []
changelog:
  - "2026-12-14 | /init | Khởi tạo tài liệu chuẩn AGS-BA"
---

# Danh Mục Tổng Quản Lý Màn Hình (Screen Index) — Abstain on unsupported evidence without losing answerable recall

> **Mục đích tài liệu:** File master quản lý toàn bộ màn hình trong docs/evidence-gate/ascii-screen/_index.md.
> **Quy chuẩn áp dụng:** `.claude/rules/ba-conventions.md`, `.claude/rules/naming-conventions.md`, `.claude/rules/approval-gate.md`, `.claude/rules/ba-conventions.md`.

## 1. Bảng Master Danh mục Màn hình (Screens Table)

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `SCR-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Bảng Master Danh mục Màn hình (Screens Table)* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-001` (nếu có). | `P0` |

## 2. Liên kết Màn hình <-> FR <-> Use Case / User Story

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `SCR-evidence-gate-002` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Liên kết Màn hình <-> FR <-> Use Case / User Story* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-002` (nếu có). | `P0` |

## 3. Trạng thái Đồng bộ ASCII / HTML Wireframe / Prototype / Figma URL

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `SCR-evidence-gate-003` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Trạng thái Đồng bộ ASCII / HTML Wireframe / Prototype / Figma URL* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-003` (nếu có). | `P0` |

## 4. Mô tả Tóm tắt Mục đích Từng Màn hình (Descriptions)

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `SCR-evidence-gate-004` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Mô tả Tóm tắt Mục đích Từng Màn hình (Descriptions)* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-004` (nếu có). | `P0` |

## 5. Danh sách Câu hỏi Mở (Open Questions — OQ)

- [ ] **OQ-001** *(Owner: `@po`, Hạn: `2026-12-14`, Mức độ: `Blocking`)*: Nêu câu hỏi nghiệp vụ còn chờ xác nhận kèm 2 phương án đề xuất (Option A / Option B).

## 6. Checklist Tự Kiểm Tra Trước Khi Chuyển `in-review`

- [ ] 100% các mục yêu cầu đã gắn mã định danh chuẩn (`SCR-evidence-gate-NNN`) và liên kết ngược về tài liệu thượng nguồn.
- [ ] Không còn từ ngữ định tính mơ hồ; mọi trường hợp lỗi đều đã gắn mã `E-evidence-gate-NNN`.
- [ ] Đã giải quyết hoặc gắn người phụ trách cho toàn bộ các câu hỏi mở `OQ-NNN`.
