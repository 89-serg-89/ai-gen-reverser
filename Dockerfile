# AI Genesis Reverser Docker Image
FROM node:24-slim

# Системные зависимости для реверс-инжиниринга
RUN apt-get update && apt-get install -y \
    radare2 \
    git \
    ca-certificates \
    hexdump \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Зависимости
COPY package*.json ./
RUN npm ci --production=false

# Исходный код
COPY src/ ./src/
COPY tests/ ./tests/
COPY tsconfig.json ./

# База знаний для RAG
COPY knowledge/ ./knowledge/

# Структура workspace
RUN mkdir -p /app/workspace/roms \
    /app/workspace/extracted \
    /app/workspace/games-configs

# Компиляция
RUN npm run build

VOLUME ["/app/workspace"]

ENTRYPOINT ["node", "dist/index.js"]