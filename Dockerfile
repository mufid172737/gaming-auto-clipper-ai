FROM node:20-bookworm-slim

ENV NODE_ENV=production
ENV PATH="/opt/yt-dlp-venv/bin:${PATH}"

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv \
  && python3 -m venv /opt/yt-dlp-venv \
  && /opt/yt-dlp-venv/bin/pip install --no-cache-dir yt-dlp \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p uploads outputs \
  && chown -R node:node /app

USER node
EXPOSE 3000
CMD ["npm", "start"]
