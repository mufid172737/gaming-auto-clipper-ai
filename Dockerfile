FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PATH="/opt/yt-dlp/bin:${PATH}" \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

ARG YT_DLP_VERSION=2026.12.12

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YT_DLP_VERSION}" \
    && /opt/yt-dlp/bin/python -c "import yt_dlp_ejs" \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p uploads/tmp uploads/jobs outputs \
    && chown -R node:node /app

USER node
EXPOSE 3000
CMD ["node", "server.js"]
