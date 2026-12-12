# Wave 6 — E2E do control plane (Hive real + 50 bots fake)

> Executado com `bun test test/e2e/control-e2e.test.ts` (Bun `1.4.4`) contra `createHive`
> (`src/control/hive.ts` + `server.ts` + `bus.ts`), sem nenhuma alteração em `src/control/`.
> Suíte: [`test/e2e/control-e2e.test.ts`](../test/e2e/control-e2e.test.ts).

## 1. Cenário

- **Hive real** em `127.0.0.1` e porta efêmera (`port: 0`), token obrigatório (`CONTROL_TOKEN` injetado via `authToken`).
- **Frota:** 50 bots (`mush-01` … `mush-50`) injetados por **uma** chamada de telemetria
  `hive.ingestWorkerSnapshot({ type: "worker_snapshot", pid: 9900, bots: [...] })`.
  - 45 bots em `online`, 5 em `backoff` (`mush-10`, `mush-20`, …) para exercitar `online/offline`.
  - Cada bot tem handler registrado no `ControlBus` (`hive.registerBot`), simulando o worker,
    e espelha o comando aplicado de volta na telemetria (`upsertBot`).
- **Painel:** `apps/dashboard` carregado no harness de DOM (`test/dashboard/dom-harness.ts`) contra o
  mesmo Hive real; assets estáticos (`/`, `/app.js`) servidos pelo próprio Hive.
- **Cliente WS:** `WebSocket` nativo do Bun, mesmo contrato do painel (`/ws?token=...`).

## 2. Cobertura exercitada

| Área | Verificação |
|---|---|
| Telemetria | `ingestWorkerSnapshot` cria 50 bots; `/health` → `botsTotal=50`, `botsOnline=45`; `/bots` retorna os 50 ids |
| Auth | `/bots` sem token → `401`; com Bearer → `200` (fail-closed preservado) |
| Estáticos | `GET /` → `200` com HTML do painel; `GET /app.js` → `200` |
| WS welcome | `welcome` traz 50 bots e `clientId` |
| Reconexão WS | fecha e reabre o socket; novo `welcome` com 50 bots; `snapshot` sob demanda (`requestId`) devolve 50 |
| Painel real | conecta, renderiza 50 cards; socket derrubado → reconnect automático (backoff) → `online` e 50 cards reconciliados |
| `POST /fleet/canary` | `count=50, staggerMs=0` → `status=canary`, `launchedCount=50`, `botIds` com 50, `completedAt` numérico; 50 `onLaunchBot(mode="canary")` |
| `GET /fleet` | após canary: `canary.active=false`, `counts.launched=50`, `counts.online=50` |
| `POST /fleet/ramp` | `count=50, staggerMs=0` → `status=running`, `launchedCount=50`, `completedAt` numérico |
| `POST /fleet/ramp` + stop | ramp com `staggerMs=25` retorna `launchedCount=1`; `stop-all` cancela os timers (`cancelledRamp=true`) |
| `POST /fleet/stop-all` | `ok=true`, `status=stopped`, `acceptedBy` com os 50 bots, `cancelledCanary=false`; evento WS `fleet_stop_all` com `reason` |
| Propagação do STOP | os 50 handlers recebem `STOP` com `payload={reason:"wave6_abort"}` |
| Estado final | `/fleet` → `status=stopped`, `counts.target=0`, `lastStopAll.reason=wave6_abort` |
| `command_ack` | comando WS `follow` devolve `command_ack` com `requestId`, `commandId`, `correlationId`, `acceptedBy=["mush-01"]` |
| Correlação | `command_completed` no WS com os mesmos ids; `GET /commands/:commandId` e `GET /commands/:correlationId` → `expected=1, completed=1, pending=0` |
| Telemetria pós-comando | `GET /bots/mush-01` → `state=follow`, `target=Commander`, `online=true` |

## 3. Resultados

| Execução | Testes | Expects | Tempo | Resultado |
|---|---:|---:|---:|---|
| `test/e2e/control-e2e.test.ts` | 3 | 127 | 1.016 ms | **3 pass / 0 fail** |
| `bun test` (suíte completa) | 453 | 22.429 | 4.28 s | **453 pass / 0 fail** |
| `bunx tsc --noEmit` | — | — | — | **exit 0** |

Tempos dos cenários: frota+WS+painel+reconexão ≈ 0,6 s; ramp/canary/stop-all ≈ 0,3 s;
`command_ack`/correlação ≈ 0,1 s (loopback, telemetria e barramento em memória).

## 4. Observações e riscos

1. **`/fleet/stop-all` não está na lista de rotas do painel.**
   `apps/dashboard/app.js` tenta `stopAll` em `["/ops/stop-all", "/ops/stopAll", "/fleet/stop", "/stop-all"]`,
   mas o Hive expõe `POST /fleet/stop-all`. Os botões de ramp/canary funcionam (incluem `/fleet/ramp` e
   `/fleet/canary`), porém o botão **Stop all** do painel cairia em 404/405. O E2E valida o endpoint direto;
   alinhar a rota do painel é um fix de `apps/dashboard`, fora do escopo desta wave (sem tocar em `src/control`).
2. **Semântica de status após conclusão:** canary concluído mantém `status="canary"` (só `canary.active` vira
   `false`), enquanto ramp concluído muda para `status="running"`. Consumidores devem olhar `*.active`/
   `completedAt`, não apenas `status`.
3. **`stop-all` responde com `acceptedBy` do `publish`**, não do ack efetivo dos workers. O teste cobre a
   entrega real aguardando os 50 handlers, mas a resposta HTTP antecipa a conclusão — quem precisar de
   confirmação por bot deve consultar `GET /commands/:id` (correlação fecha em `completed`).
4. **Cancelamento de ramp é por geração de timers** (`clearTimers()`); o teste confirma que, após o
   `stop-all`, nenhum launch extra ocorre em 120 ms e que o ramp em curso não passa do primeiro bot.
5. **Reconexão do painel** usa backoff (base 800 ms, jitter 0,75–1,25×). O teste espera o novo socket e o
   novo `welcome`; quedas seguidas aumentam o atraso exponencialmente até 30 s.
6. **Escopo:** tudo em loopback com `createInMemoryTelemetry`, sem TLS, latência de rede externa ou
   workers reais. Os bots são handlers fake que só atualizam a telemetria — nenhum servidor Minecraft é tocado.
