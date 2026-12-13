# YT → TikTok Reup Checker (Local Web App)

Công cụ chạy local giúp kiểm tra nhanh 1 hoặc nhiều video YouTube đã bị reup / cắt Part trên TikTok hay chưa, kết hợp sinh bộ từ khóa 4 lớp bằng Gemini API, chấm nhãn Đèn Giao Thông kiểm duyệt TikTok và lưu lịch sử chống trùng trong SQLite.

## Yêu cầu môi trường
- Node.js >= 22.5 (đã cài sẵn v26.15.0, dùng `node:sqlite` tích hợp)
- Python 3.10+ (đã cài sẵn Python 3.13 + `yt-dlp` + `youtube-transcript-api`)

## Cách chạy nhanh
```powershell
npm run dev
```
Sau đó mở trình duyệt tại `http://localhost:3000`.

## Cài đặt API Key
Mở nút **Cài đặt (Settings)** ở góc phải giao diện để nhập và lưu trực tiếp vào `.env.local`:
1. **Gemini API Key** (bắt buộc): Lấy miễn phí tại https://aistudio.google.com/apikey
2. **Serper.dev API Key** (khuyên dùng, tặng 2.500 query miễn phí): Đăng ký tại https://serper.dev  
   *(Nếu không nhập Serper Key, app tự động chuyển sang chế độ **Gemini Google Search Grounding**)*
