# Deploy — mush-bot

Stack Docker de **imagem única**: o papel de cada container vem de `MODE`.
Hive e worker usam a mesma imagem e o mesmo entrypoint; Redis é opcional
(perfil `redis`) e nunca está no caminho obrigatório.

```
deploy/
  Dockerfile          # Bun + deps nativas (canvas) + runtime non-root
  docker-compose.yml  # worker (+ hive no perfil `split`) + redis opcional
  entrypoint.sh       # hive | worker | farm, healthcheck
  provision.sh        # bootstrap da VPS (Docker, Bun, clone, systemd)
  terraform/          # Hetzner/Oracle (opcional)
.dockerignore         # contexto do build sem .env/node_modules/.git
```

## Pré-requisitos

- Docker 24+ com Compose v2.24+ (suporta `env_file.required`).
- Host de referência: 1 VPS 8 GB / 4 vCPU para ~50 bots (rede é o gargalo).
- `.env` na **raiz do repo**, criado a partir de `.env.example`
  (`cp .env.example .env`). O compose o injeta via `env_file`; nenhum segredo
  fica neste diretório.

## Subir

```bash
cp .env.example .env               # preencha MONGO_URI e demais variáveis
cp proxies.example.txt proxies.txt # preencha os SOCKS5 (não vai para a imagem)
docker compose -f deploy/docker-compose.yml up -d --build

docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f worker
```

O que sobe por padrão (e o que liga cada perfil):

| Serviço | `MODE` | Perfil | Executa (entrypoint) | Papel |
|---|---|---|---|---|
| `worker` | `farm` | — (default) | `index.ts` | supervisor da frota; divide as contas em processos de `BOTS_PER_WORKER` bots e hospeda o control plane |
| `hive` | `hive` | `split` | `src/control/hive.ts` | control plane sem bots: API HTTP/WS, `/health`, `/bots`, ordens |
| `redis` | — | `redis` | `redis:7-alpine` | pub/sub opcional |

O entrypoint resolve o executável por `MODE`: `hive` prefere `src/control/hive.ts`
(fallback `src/control/server.ts`); `worker` prefere `src/worker/manager.ts`
(shim → `index.ts`) e cai em `index.ts`. `HIVE_ENTRY` / `WORKER_ENTRY` sobrescrevem.

### Redis (opcional)

```bash
# .env: REDIS_URL=redis://redis:6379
docker compose -f deploy/docker-compose.yml --profile redis up -d
```

Sem Redis, single-host funciona (IPC/EventEmitter). O compose não declara
`depends_on: redis` de propósito, para o stack subir sem o perfil.

## Frota (`BOTS_PER_WORKER`)

Tudo vem do `.env` da raiz (lido por `src/core/config.ts`):

| Variável | Default | Uso |
|---|---|---|
| `MONGO_URI` | — | segredo; estoque de contas |
| `WORKERS` | `5` | processos worker por container |
| `BOTS_PER_WORKER` | `10` | bots por processo (5–10 recomendado) |
| `BOT_LIMIT` | `50` | teto de contas por container |
| `WARMUP_MS` | `3000` | rampa entre bots/workers |
| `CONTROL_PORT` | `8787` | porta do hive (fixada no compose) |
| `CONTROL_TOKEN` | — | segredo; auth da API/WS |
| `PROXY_FILE` | `proxies.txt` | lista SOCKS5 (mount read-only do host) |
| `REDIS_URL` | vazio | ex.: `redis://redis:6379` |

Exemplo para 50 bots em 1 worker container: `WORKERS=5`,
`BOTS_PER_WORKER=10`, `BOT_LIMIT=50`.

> **Não escale `--scale worker` ainda.** Cada container consulta o mesmo
> estoque do Mongo; sem o Hive distribuindo nicks (F2), duas réplicas podem
> pegar as mesmas contas. Mantenha 1 worker até o split hive/worker.

## Operação

- **Restart**: `restart: always` em hive, worker e redis. `stop_grace_period:
  30s` + `tini -g` encaminham SIGTERM (index.ts/bot-create.ts encerram os bots).
- **Healthcheck**:
  - hive: `GET http://127.0.0.1:8787/health` (rota pública, sem token);
  - worker: processo real (filho do tini) vivo e fora de estado zumbi.
  - falha → `unhealthy`; crash → `restart: always` reinicia o container.
- **Logs**: volume nomeado `mush-bot_logs` em `/app/logs/<hostname>`; stdout
  também vai para o driver `json-file` com rotação (20 MB × 5).
- **Portas**: apenas `hive` (no perfil `split`) publica `8787` em
  `127.0.0.1` por padrão; `worker` não mapeia `8787` para evitar conflito de
  porta no perfil `split`. Exponha com `CONTROL_BIND=0.0.0.0` no shell do
  `docker compose` (ou num `deploy/.env` usado só para interpolação) **atrás de
  firewall**. O tráfego dos bots é só SOCKS5 de saída.
- **Proxies**: `../proxies.txt` é montado read-only em `/app/proxies.txt` e é
  excluído do `.dockerignore`; nunca entra na imagem. Se o arquivo não existir,
  o `up` falha (`create_host_path: false`) em vez de subir bots sem proxy.
- **Imagem**: multi-stage; `canvas` é instalado/compilado no stage de deps e o
  runtime leva só bibliotecas compartilhadas; container roda como usuário `bun`.
  Para Oracle ARM + x86:
  `docker buildx build --platform linux/amd64,linux/arm64 -f deploy/Dockerfile -t mush-bot .`
- **Provisionamento**: `deploy/provision.sh` procura o compose na raiz do repo.
  Como ele está em `deploy/`, rode com
  `COMPOSE_FILE=deploy/docker-compose.yml`. (Ajustar o auto-detect do script
  fica para o dono dele.)

## Dívidas/limites conhecidos

1. `proxies.txt` (credenciais SOCKS5) fica fora do git e da imagem, mas é um
   bind mount obrigatório do host; rotacionar/gerenciar em secret manager é
   dívida de ProxyLab. `provision.sh` não cria esse arquivo.
2. O split hive/worker do roadmap (F2) está incompleto: `src/control/hive.ts`
   expõe o control plane, mas ainda não distribui nicks entre workers, e
   `src/worker/manager.ts` apenas importa `index.ts`. Escalar workers em
   paralelo pode duplicar contas.
3. Não há build de imagem validado neste ambiente (Docker aqui é emulação
   Podman sem daemon). Validação feita: `docker compose config`, parse YAML,
   `sh -n` e testes de `MODE`/healthcheck do entrypoint.
4. A imagem passa de 400 MB (critério F5-01) porque `minecraft-data` (~500 MB)
   e `prismarine-viewer` (~370 MB) vêm de `package.json`; enxugar/remover é
   decisão do dono das deps, não do Dockerfile.
5. Antes de produção: proxies residenciais/ISP sticky, aquecimento de 1 bot a
   cada 2–5 s e limite de tentativas por conta (já em `src/core/config.ts`).
