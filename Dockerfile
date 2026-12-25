# AI Genesis Reverser Docker Image
FROM node:24-slim

ARG TARGETARCH
ARG RADARE2_VERSION=6.2.6

# Системные зависимости для реверс-инжиниринга.
# radare2 отсутствует в Debian bookworm, поэтому ставим официальный .deb из GitHub releases.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    bsdextrautils \
    xxd \
    file \
    && curl -fsSL -o /tmp/radare2.deb \
      "https://github.com/radareorg/radare2/releases/download/${RADARE2_VERSION}/radare2_${RADARE2_VERSION}_${TARGETARCH}.deb" \
    && apt-get install -y --no-install-recommends /tmp/radare2.deb \
    && rm -f /tmp/radare2.deb \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Зависимости
COPY package*.json ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/runtime/package.json ./packages/runtime/package.json
COPY packages/sdk/package.json ./packages/sdk/package.json
COPY services/extractor/package.json ./services/extractor/package.json
COPY services/studio/package.json ./services/studio/package.json
COPY services/builder/package.json ./services/builder/package.json
RUN npm ci --production=false

# Исходный код
COPY src/ ./src/
COPY packages/ ./packages/
COPY services/ ./services/
COPY scripts/ ./scripts/
COPY tests/ ./tests/
COPY tsconfig.json tsconfig.base.json ./

# База знаний для RAG
COPY knowledge/ ./knowledge/

# Структура workspace
RUN mkdir -p /app/workspace/roms \
    /app/workspace/extracted \
    /app/workspace/games-configs

# Компиляция
RUN npm run build

# git в контейнере работает с смонтированным /app/.git от другого uid
RUN git config --system --add safe.directory /app

# Не запускаем приложение от root
RUN chown -R node:node /app
USER node

VOLUME ["/app/workspace"]

ENTRYPOINT ["node", "dist/index.js"]
