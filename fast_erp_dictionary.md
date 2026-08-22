# Từ điển Dữ liệu FAST Accounting (Data Dictionary)

Hệ thống sử dụng các bảng có tên viết tắt. Dưới đây là ánh xạ các nghiệp vụ phổ biến sang tên bảng trong cơ sở dữ liệu FAST ERP:

## 1. Công nợ (Receivables / Payables)
- **Bảng `cdhd`**: Số dư công nợ theo hóa đơn (chứa các cột dư nợ như `du_no00`, `du_co00`, mã khách hàng `ma_kh`, `so_ct`). Dùng bảng này để trả lời các câu hỏi về **"ai đang nợ nhiều nhất", "công nợ phải thu/phải trả"**.
- **Bảng `cdkh`**: Công nợ tổng hợp theo khách hàng.

## 2. Danh mục (Master Data)
- **Bảng `dmkh`**: Danh mục khách hàng / Nhà cung cấp (chứa `ma_kh`, `ten_kh`, `dia_chi`, `dien_thoai`).
- **Bảng `dmvt`**: Danh mục vật tư / Hàng hóa (chứa `ma_vt`, `ten_vt`, `dvt`).
- **Bảng `dmnv`**: Danh mục nhân viên / Sales (chứa `ma_nv`, `ten_nv`).
- **Bảng `dmtk`**: Danh mục tài khoản kế toán (chứa `tk`, `ten_tk`).

## 3. Bán hàng (Sales)
- **Bảng `ph81`**: Phần thông tin chung (header) của Hóa đơn bán hàng / Doanh thu.
- **Bảng `ct81`**: Phần chi tiết (lines) của Hóa đơn bán hàng.
- **Bảng `ph64` / `ct64`**: Phiếu xuất kho bán hàng.

## 4. Tồn kho (Inventory)
- **Bảng `cdvt`**: Số dư / tồn kho vật tư (chứa số lượng tồn, giá trị tồn).
- **Bảng `ph41` / `ct41`**: Phiếu nhập kho.
- **Bảng `ph42` / `ct42`**: Phiếu xuất kho nội bộ.

---
**Hướng dẫn cho AI (LLM):**
1. ĐỪNG ĐOÁN tên bảng. Nếu người dùng hỏi về "công nợ", "doanh thu" hay "tồn kho", hãy dùng các bảng tương ứng trong tài liệu này.
2. LUÔN LUÔN gọi tool `get_table_schema` với tên bảng (VD: `cdhd`, `dmkh`) để biết chính xác tên cột trước khi viết câu lệnh SQL. Không giả định tên cột.
