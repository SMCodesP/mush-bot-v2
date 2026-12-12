# Relatório de Carga — Hive / ControlBus (Wave 3)

> Executado com `bun test test/control/load.test.ts` (Bun v1.4.4) sobre `ControlBus` e `HiveCommandAdapter` sem alterações em `src/control/`.

## 1. Cenário de Teste

- **Frota simulada:** 50 handlers (`bot-1` … `bot-50`) inscritos via `bus.subscribe(botId, handler)`.
- **Mix de comandos:** rajada alternando `FOLLOW`, `ATTACK` e `STOP` distribuída em round-robin entre os 50 bots.
- **Volumes:** 1.000 e 10.000 comandos em rajada síncrona, mais cenários dedicados para `ack()` explícito, backpressure (`maxQueueSize: 5` com handlers travados) e `HiveCommandAdapter.dispatch()`.

## 2. Resultados Medidos

| Cenário | Comandos | Publish (ms) | Total (ms) | Throughput (cmd/s) | Latência p50 (ms) | Latência p95 (ms) | Latência máx (ms) | Fila máx/bot | Completed | Acked | Dropped |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Rajada 1k (`ControlBus`) | 1.000 | 4,25 | 8,49 | 117.777 | 4 | 5 | 5 | 19 | 1.000 | 0 | 0 |
| Rajada 10k (`ControlBus`) | 10.000 | 13,19 | 62,62 | 159.685 | 45 | 49 | 50 | 199 | 10.000 | 0 | 0 |
| Rajada 1k + `ack()` explícito | 1.000 | 1,02 | 2,65 | 377.674 | 1 | 2 | 2 | 19 | 1.000 | 1.000 | 0 |
| Backpressure (`maxQueueSize: 5`, stalled) | 1.000 | — | — | — | — | — | — | 5 | 300 | 0 | 700 |
| Rajada 1k (`HiveCommandAdapter`) | 1.000 | — | 23,00 | ~43.478 | — | — | — | — | 1.000 | 0 | 0 |

Todos os 1.000 e 10.000 comandos sem backpressure fecharam com `pending(correlationId).length === 0` e `failed === 0`.

## 3. Gargalos e Riscos Identificados

1. **Crescimento ilimitado de `correlations` e `commandIndex` (`src/control/bus.ts`)**
   - Cada `publish()` grava em `this.correlations` e `this.commandIndex` sem remoção após atingir estado terminal (`completed`/`failed`/`expired`/`dropped`).
   - Em operação contínua (ex.: horas de combate/telemetria), o uso de memória cresce linearmente (`O(N)` no total histórico de comandos).
   - **Recomendação:** aplicar TTL/eviction (ex.: ring buffer ou limpeza periódica de registros terminais após janela configurável).

2. **Operações `O(N)` na fila por bot (`insertByPriority` com `splice` e `drainBot` com `shift`)**
   - `BotQueueState.items` usa array único com `splice` na inserção por prioridade e `shift()` no consumo.
   - Para `maxQueueSize <= 200` o custo é desprezível (~62 ms para 10k comandos), mas se a fila por bot crescer para milhares de itens, `shift()`/`splice()` degradam.
   - **Recomendação:** 3 filas FIFO separadas (`high`, `normal`, `low`) com índice de leitura, mantendo complexidade `O(1)` amortizada.

3. **Bloqueio de event loop em rajadas síncronas grandes**
   - Na rajada de 10.000 comandos, `publish()` síncrono + início de `drainBot()` consumiram ~13 ms contínuos e elevaram a latência p95 de despacho de 5 ms (1k) para 49 ms (10k), pois todos os 50 bots disputam o mesmo loop de microtasks antes de concluir.
   - **Recomendação:** em broadcasts grandes para 50+ bots, aplicar chunking/pacing ou `ttlMs` coerente com o tick do Minecraft (50 ms).

4. **Correlação no `HiveCommandAdapter` (`src/control/hive.ts`)**
   - `HiveCommandAdapter.dispatch()` passa `id: command.commandId`, mas não repassa `correlationId: command.commandId` para `bus.publish()`. Assim, o `ControlBus` gera um UUID novo para `correlationId`, dificultando correlacionar `pending(commandId)` diretamente pelo ID da API HTTP/WS.
   - **Recomendação:** propagar `correlationId: command.commandId` no `HiveCommandAdapter`.

5. **Sensibilidade a `maxQueueSize` padrão (100) sob stall**
   - No teste de backpressure com `maxQueueSize: 5` e handlers travados, 300 comandos foram aceitos (1 em voo + 5 na fila por bot) e 700 sofreram `QueueFullError` (`command:dropped`). Com o padrão `100`, um bot travado por reconexão/pathfinder aguenta até 100 ordens antes de dropar.
