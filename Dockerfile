# Dockerfile tối ưu cho Render.com Free Tier (512MB RAM)
# Dùng Node 22 (có sẵn node:sqlite native) + Python 3 (yt-dlp + youtube-transcript-api)
FROM node:22-bookworm-slim

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PYTHONIOENCODING=utf-8

# Cài Python 3, ffmpeg (ghép 1080p MP4 on-the-fly), aria2 (tải đa luồng dự phòng) & thư viện trích xuất / tải video
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    aria2 \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Cài Python dependencies trước để tận dụng Docker layer cache (tự động nâng cấp yt-dlp mới nhất)
COPY scripts/requirements.txt ./scripts/requirements.txt
RUN pip3 install --no-cache-dir --break-system-packages --upgrade -r scripts/requirements.txt \
  && python3 -m yt_dlp --version

# Cài Node dependencies
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund

# Copy toàn bộ source code và build Next.js
COPY . .
RUN npm run build

# Tạo thư mục lưu SQLite local
RUN mkdir -p /app/data

# Giới hạn RAM cho Node để chạy êm trên gói Free 512MB của Render
ENV NODE_OPTIONS="--max-old-space-size=384"
ENV PORT=10000

EXPOSE 10000

CMD ["sh", "-c", "npx next start -H 0.0.0.0 -p ${PORT:-10000}"]
