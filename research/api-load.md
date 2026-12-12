# Wave 3 — Relatório de Carga, Auth e Hardening da Control API

> Executado em `127.0.0.1` (Bun `1.4.4`) contra `startControlServer` (`src/control/server.ts` + `src/control/api.ts`) sem editar `src/control/`.
> Suíte: [`test/control/api-load.test.ts`](../test/control/api-load.test.ts).

## 1. Cenário de Teste

- **Frota simulada**: 50 bots (`createSeededBots(50)` com estados `idle | follow | engage | retreat`, squads `alpha | beta | gamma`).
- **Concorrência**: 20 workers paralelos via `fetch` local (`keep-alive` HTTP/1.1) e `WebSocket` nativo.
- **Meta mínima**: sustentar >= 100 req/s em `/bots`, `/commands` e `/fleet`, além de validar `429` (rate limit), `401` (token inválido) e `403` (WS `Origin` não permitido).

## 2. Resultados Medidos

| Cenário | Total | Tempo (ms) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Status HTTP |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `GET /bots` (50 bots) | 100 | 7.00 | **14,277.6** | 0.99 | 3.14 | 3.17 | 3.18 | `200`: 100 |
| `POST /commands` (c/ WS broadcast) | 100 | 5.16 | **19,378.7** | 0.96 | 1.71 | 1.72 | 1.73 | `200`: 100 |
| `GET /fleet` (50 bots) | 100 | 6.22 | **16,080.8** | 1.13 | 2.08 | 2.08 | 2.09 | `200`: 100 |
| Rate limit burst (`max=25`) | 60 | 2.84 | **21,112.1** | 0.27 | 1.47 | 1.47 | 1.47 | `200`: 25, `429`: 35 (`/health`: `200`) |
| Token inválido/ausente (`401`) | 100 | 2.99 | **33,450.4** | 0.49 | 1.18 | 1.19 | 1.20 | `401`: 100 |
| WS `Origin` bloqueado (`403`) | 30 | 1.56 | **19,279.9** | 0.26 | 0.67 | 0.70 | 0.70 | `403`: 30 |

Todos os endpoints superaram com folga a meta de **100 req/s** (14k–33k req/s em localhost, p99 <= 3.17 ms).

## 3. Gargalos e Limites Observados

1. **Serialização completa em `GET /bots` e `GET /fleet`**:
   - A cada requisição, `telemetry.listBots()` copia os valores do `Map` (`Array.from`) e `JSON.stringify` serializa todos os snapshots (50 bots). Para 50 bots o impacto é mínimo (~14k–16k req/s), mas se a frota crescer para centenas de bots ou `metrics` ficar pesado, recomenda-se paginação ou projeção enxuta.
2. **Rate limit em memória por processo (`createIpRateLimiter`)**:
   - Usa janela fixa por IP em `Map` local (`CONTROL_RATE_LIMIT_MAX=120`, `CONTROL_RATE_LIMIT_WINDOW_MS=60000`) com limpeza apenas quando `hits.size >= 1000`. Em single-host é muito rápido (>21k req/s), mas não compartilha estado entre múltiplas réplicas e, atrás de reverse proxy, `server.requestIP(req)` verá o IP do proxy se `x-forwarded-for` não for tratado explicitamente.
   - Além disso, o default de 120 req/min (~2 req/s) pode gerar `429` se o dashboard fizer polling frequente em `/bots` + `/fleet`; o caminho recomendado para o painel é consumir via `/ws` (push).
3. **Fan-out de broadcast no `/ws`**:
   - `POST /commands` dispara `server.publish("fleet", JSON.stringify(...))` por comando. Com 1 cliente WS atingiu ~19.3k req/s, mas com muitos clientes ou alta taxa de `bot_update`, recomenda-se coalescing/throttling de eventos de telemetria.
4. **Logs síncronos em `stdout`**:
   - Quando `CONTROL_LOG_REQUESTS` está ativo em produção, `defaultRequestLogger` usa `console.log` síncrono por requisição, o que pode virar gargalo de I/O acima de ~1k req/s (usar `CONTROL_LOG_REQUESTS=false` ou logger assíncrono em carga alta).
5. **Escopo do teste**:
   - Medições feitas em loopback (`127.0.0.1`) com `createInMemoryTelemetry` e `CommandBus` em memória, sem TLS nem latência de rede externa.
