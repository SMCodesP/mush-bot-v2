# Imagem única da frota mush-bot.
# Papel definido em runtime por MODE=hive|worker|farm (ver deploy/entrypoint.sh).
# context: raiz do repo, dockerfile: deploy/Dockerfile (ver deploy/docker-compose.yml).

# ---- deps: compila dependências nativas (canvas) e instala só produção ----
FROM docker.io/oven/bun:1-slim AS deps
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 make g++ pkg-config nodejs \
    libcairo2-dev libpango1.0-dev libjpeg62-turbo-dev libgif-dev librsvg2-dev \
  && rm -rf /var/lib/apt/lists/*

# package.json e bun.lock têm dono (Deps); aqui só consumimos.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- runtime: mesma imagem para hive e workers ----
FROM docker.io/oven/bun:1-slim AS runtime
WORKDIR /app

# bibliotecas de runtime exigidas pelo canvas (binário compilado no stage deps)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates tini \
    libcairo2 libpango-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 libpixman-1-0 \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    MODE=worker \
    BOTS_PER_WORKER=10 \
    CONTROL_PORT=8787 \
    LOG_DIR=/app/logs \
    TZ=America/Sao_Paulo

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# a imagem oficial oven/bun já cria o usuário "bun" (uid 1000); o guard evita
# quebrar o build caso a tag mude.
RUN id -u bun >/dev/null 2>&1 || useradd --create-home --uid 1000 bun \
  && chmod +x deploy/entrypoint.sh \
  && mkdir -p /app/logs \
  && chown -R bun:bun /app

USER bun

EXPOSE 8787
STOPSIGNAL SIGTERM

# healthcheck padrão; o compose pode sobrescrever por serviço.
# hive: GET /health; worker: estado do processo filho do tini (ver entrypoint.sh).
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["/app/deploy/entrypoint.sh", "healthcheck"]

# tini -g encaminha SIGTERM/SIGINT para o grupo (bots filhos do supervisor).
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/deploy/entrypoint.sh"]
CMD ["run"]
