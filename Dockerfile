FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    KEATS_PROFILE=/data/profile \
    KEATS_AUTO_LOGIN=0 \
    KEATS_DOWNLOAD_DIR=/data/downloads

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

USER node
CMD ["node", "src/index.js"]
