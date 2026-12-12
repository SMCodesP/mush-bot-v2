# Benchmark Local E2E — Paper 1.8.8 (protocolo 47) + `mush-bot`

Medição local executada via [scripts/e2e-local.ts](../scripts/e2e-local.ts) contra o container definido em [test/e2e/local-server/docker-compose.yml](../test/e2e/local-server/docker-compose.yml) (`docker.io/itzg/minecraft-server:java8`, `TYPE=PAPER`, `VERSION=1.8.8`, `ONLINE_MODE=FALSE`, `MEMORY=2G`, `VIEW_DISTANCE=6`, `connection-throttle: -1`).

> **Nota de versão:** o PaperMC não disponibiliza build `1.8.9` na API do `mc-image-helper`; foi usado Paper `1.8.8`, que compartilha o protocolo `47` com clientes `1.8.9` (`MC_VERSION=1.8.9`).

---

## Resultados observados (10, 25 e 50 bots)

| Bots | Duração | Online / Pico | CPU média (container) | CPU máx (container) | RAM máx (container) | TPS (1m) | Status |
| ---: | ------: | ------------: | --------------------: | ------------------: | ------------------: | -------: | ------ |
| 10 | 60s | 10 / 10 | 205.86% | 291.03% | 1193.0 MiB | `null` | Passou (`>= 8`) |
| 25 | 45s | 25 / 25 | 237.91% | 297.27% | 1253.4 MiB | `null` | Passou (`>= 20`) |
| 50 | 45s | 50 / 50 | 282.71% | 347.68% | 1231.9 MiB | `null` | Passou (`>= 40`) |

Parâmetros dos bots: `WARMUP_MS=250`, `MAX_RECONNECTS=2`, `MC_MODE=""`, `requireProxy=false`, `autoLogin=false`, processo único Bun (`scripts/loadtest.ts`).

---

## Regressão pós-P0 (shard / ACK)

Execuções após rebuild da imagem (`mush-bot:test`, `4d2ed1d906f6`) e alterações de P0 (shard/ACK):

| Bots | Duração | Online / Pico | CPU média (container) | CPU máx (container) | RAM máx (container) | TPS (1m) | Status |
| ---: | ------: | ------------: | --------------------: | ------------------: | ------------------: | -------: | ------ |
| 50 | 45s | 50 / 50 | 293.57% | 356.63% | 1246.2 MiB | `null` | Passou (`>= 40`) |
| 10 | 60s | 10 / 10 | 226.63% | 369.63% | 1178.6 MiB | `null` | Passou (`>= 8`) |

Conclusão: sem regressão após P0 — `50/50` e `10/10` bots online estáveis (`0` quedas, `0` reconexões extras), com consumo de CPU e RAM na mesma faixa da baseline (`~1.18–1.25 GiB` RAM).

---

## Observações e gargalos

1. **`connection-throttle` do Bukkit/Paper:** por padrão, `bukkit.yml` define `connection-throttle: 4000` (4s por IP). Com `WARMUP_MS=250` em `127.0.0.1`, conexões simultâneas seriam rejeitadas; o `scripts/e2e-local.ts` ajusta `connection-throttle: -1` e reinicia o servidor antes de iniciar o load test.
2. **CPU do servidor (JVM + Netty + mundo):** a CPU média do container subiu de `205.86%` (10 bots) para `237.91%` (25 bots) e `282.71%` (50 bots), com pico de `347.68%` (~3.5 cores) durante o login/spawn dos 50 bots no mesmo chunk de spawn.
3. **Memória do container (`MEMORY=2G`):** manteve-se estável entre `1193 MiB` e `1253.4 MiB` nos três cenários, sem OOM nem pressão visível de heap.
4. **Coleta de TPS via RCON:** `docker exec mush-bot-e2e-mc rcon-cli tps` retornou `null` no parser em todas as execuções (a coleta via `rcon-cli` no Paper 1.8.8 não produziu linha parseável no formato esperado). Para medições futuras de TPS em 1.8.8, recomenda-se enviar `tps` via console do servidor ou plugin/Spark compatível com 1.8.8.
5. **Escalabilidade do cliente (`scripts/loadtest.ts`):** até 50 bots em processo único Bun (`warmupMs=250`), todos os 50 conectaram e permaneceram `online` (`0` reconexões extras / `gave_up=0`). Em escalas maiores (`> 50` bots por processo), o gargalo tende a migrar para parsing de pacotes/chunks e event loop do Mineflayer em thread única — motivo pelo qual o workflow distribuído em [.github/workflows/loadtest.yml](../.github/workflows/loadtest.yml) limita `bots_per_job=10` por padrão e escala via matrix.
