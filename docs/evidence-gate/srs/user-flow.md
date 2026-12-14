---
type: user-flow
feature: "evidence-gate"
status: draft
version: 1.0.0
owner: "@ags-ba"
updated: 2026-12-14
links: []
changelog:
  - "2026-12-14 | /init | Khởi tạo tài liệu chuẩn AGS-BA"
---

# Sơ Đồ Luồng Di Chuyển Màn Hình (Screen Navigation Flow) — Abstain on unsupported evidence without losing answerable recall

> **Mục đích tài liệu:** Đặc tả hành trình chuyển màn hình của người dùng qua các điểm quyết định.
> **Quy chuẩn áp dụng:** `.claude/rules/ba-conventions.md`, `.claude/rules/naming-conventions.md`, `.claude/rules/approval-gate.md`, `.claude/rules/ba-conventions.md`.

## 1. Tổng quan Điểm vào (Entry Points) & Điểm kết thúc (Exit States)

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `UFL-evidence-gate-001` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Tổng quan Điểm vào (Entry Points) & Điểm kết thúc (Exit States)* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-001` (nếu có). | `P0` |

## 2. Sơ đồ Luồng Màn hình (Pele Flowchart)

```pele
flowchart TD
  Entry([Entry]) --> S1[Màn hình chính]
  S1 -->|BR-evidence-gate-001 thỏa| Done([Exit: thành công])
  S1 -->|E-evidence-gate-001| Err[Hiển thị lỗi]
  Err --> S1
```

## 3. Bảng Điều kiện Chuyển Màn hình & Quyền Truy cập

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `UFL-evidence-gate-003` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Bảng Điều kiện Chuyển Màn hình & Quyền Truy cập* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-003` (nếu có). | `P0` |

## 4. Xử lý Nút Back, Reload, Deep-link & Hết hạn Phiên (Session Timeout)

| Mã ID | Tham chiếu Nguồn | Nội dung Đặc tả / Quy tắc Nghiệp vụ | Điều kiện / Ràng buộc | Trạng thái / Ưu tiên |
|---|---|---|---|---|
| `UFL-evidence-gate-004` | `UR-evidence-gate-001` | Mô tả chi tiết nội dung mục *Xử lý Nút Back, Reload, Deep-link & Hết hạn Phiên (Session Timeout)* bằng ngôn ngữ nghiệp vụ rõ ràng, kiểm chứng được. | Nêu rõ điều kiện biên, phân quyền và mã lỗi `E-evidence-gate-004` (nếu có). | `P0` |

## 5. Danh sách Câu hỏi Mở (Open Questions — OQ)

- [ ] **OQ-001** *(Owner: `@po`, Hạn: `2026-12-14`, Mức độ: `Blocking`)*: Nêu câu hỏi nghiệp vụ còn chờ xác nhận kèm 2 phương án đề xuất (Option A / Option B).

## 6. Checklist Tự Kiểm Tra Trước Khi Chuyển `in-review`

- [ ] 100% các mục yêu cầu đã gắn mã định danh chuẩn (`UFL-evidence-gate-NNN`) và liên kết ngược về tài liệu thượng nguồn.
- [ ] Không còn từ ngữ định tính mơ hồ; mọi trường hợp lỗi đều đã gắn mã `E-evidence-gate-NNN`.
- [ ] Đã giải quyết hoặc gắn người phụ trách cho toàn bộ các câu hỏi mở `OQ-NNN`.
