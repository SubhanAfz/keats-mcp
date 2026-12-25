FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    KEATS_PROFILE=/data/profile \
    KEATS_AUTO_LOGIN=0 \
    KEATS_CHROMIUM_PATH=/usr/bin/chromium \
    KEATS_DOWNLOAD_DIR=/data/downloads

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY compat/domutils/index.js compat/domutils/package.json ./compat/domutils/
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

ENV XDG_CONFIG_HOME=/tmp/keats-chromium-config
USER node
CMD ["node", "src/index.js"]
