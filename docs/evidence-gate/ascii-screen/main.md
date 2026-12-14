# Màn hình — Abstain on unsupported evidence without losing answerable recall

## 1. Wireframe ASCII

Trạng thái bắt buộc: `Loading` · `Empty` · `Error` · `Populated` (vẽ hoặc mô tả từng trạng thái bên dưới).
Responsive bắt buộc: Desktop >=1280px · Tablet 768-1279px · Mobile <768px.

```text
Populated (Desktop >=1280px)
+--------------------------------------------+
| [1] Tiêu đề màn hình                       |
| [2] [ Nút hành động chính ]                |
+--------------------------------------------+
Loading: [1] skeleton | Empty: [1] "Chưa có dữ liệu" | Error: [1] banner lỗi + [2] Thử lại
Tablet 768-1279px: 1 cột | Mobile <768px: 1 cột, nút full-width
```

## 2. Đặc tả Thành phần & Logic (Screen Specification)

| # | Thành phần (Element) | Kiểu (Type) | Quy tắc Hiển thị, Ràng buộc & Xử lý Sự kiện (Logic & Validation) |
|---|---|---|---|
| 1 | Tiêu đề màn hình | Text | • Mô tả chi tiết nội dung mục: nguồn dữ liệu, điều kiện hiển thị |
| 2 | Nút hành động chính `data-testid="evidence-gate-example"` | Button | • Nêu rõ điều kiện biên: khi bấm gọi API nào<br>• Lỗi hiển thị `E-evidence-gate-001` |
