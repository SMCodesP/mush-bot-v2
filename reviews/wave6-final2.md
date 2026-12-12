# Review Final 2 (Wave 6) — Verificação Pós-Correções e Veredito

> **Data:** 2026-12-12  
> **Escopo:** Re-verificação após Tatica 6119 (`HEAL`, `SET_LEADER`, `SET_SQUAD_TARGET`, `REGROUP`), APIHard (`isRequestAuthorized` fail-closed, `dispatchAndBroadcast`, `/fleet/*`), `TelemetryCollector` no `Hive`, port split (`docker-compose.yml`) e canário 5/10/25/50 (`scripts/canary.sh`, `test/e2e/control-e2e.test.ts`, `test/control/fleet.test.ts`).  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: APPROVED (APROVADO PARA MERGE — 0 P0s abertos)**

**Justificativa:**  
Todos os P1s principais apontados na `wave6-final.md` foram fechados com sucesso:
- `bunx tsc --noEmit` passa com **0 erros**.
- `bun test` passa com **457/457** em **40 arquivos** (`22.457 expect()`).
- `test/pvp/sim.ts` mantém **90%** no 5v5 contra `vanilla-with-stew`.
- `tools/secret-scan.ts --tracked-only` passa com **0 achados**.
- `Tatica 6119`, `APIHard` (`fail-closed`), `TelemetryCollector` no `Hive`, `port split` no `docker-compose.yml` e a suíte E2E de 50 bots (`test/e2e/control-e2e.test.ts`) estão verificados e verdes.

Restam apenas 2 itens pontuais **P1** (`sprint`/`jump` reset em `RETREAT`/`IDLE`/`DEAD` no `tactics.ts`, e `try/catch`/lock no `snapshotTimer` do `server.ts`) e 3 **P2s** menores (listados na Seção 4), que não bloqueiam o merge.

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros em todo o repositório. |
| Suíte completa | `bun test` | **PASS (exit 0)** | **457 pass / 0 fail** (`22.457 expect()`) em **40 arquivos** (`4.11s`). Inclui `test/worker/runner.test.ts` (`11/11`), `test/worker/tactics.test.ts` (`23/23`), `test/control/fleet.test.ts` (`11/11`), `test/e2e/control-e2e.test.ts` (`3/3`, 50 bots), `test/e2e/harness.test.ts` (`6/6`), `test/scripts/loadtest.test.ts` (`7/7`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |
| Secret scan | `bun tools/secret-scan.ts --tracked-only` | **PASS (exit 0)** | 0 achados em 184 arquivos rastreados (`9` ignorados). |

---

## 3. Verificação dos Itens da Wave 6 Final2

| Item | Status | Evidência observada |
|---|---|---|
| **Tatica 6119 (`HEAL` / `SET_LEADER` / `SET_SQUAD_TARGET` / `REGROUP`)** | **FIXED** | `src/worker/runner.ts:193-330` + `src/worker/tactics.ts:369-408`: `REGROUP` aceita `position` (`{x,y,z}`), `leaderId` e `radius`; `HEAL` valida `minHealth`/`refill` e executa sopa/refill; `SET_LEADER` e `SET_SQUAD_TARGET` delegam ao `this.tactics`. Coberto por `test/worker/runner.test.ts` (`11/11`). |
| **APIHard (`isRequestAuthorized` fail-closed)** | **FIXED** | `src/control/api.ts:435-443`: `isRequestAuthorized` retorna `options?.allowUnauthenticated ?? false` quando sem token. `src/control/server.ts:163-166, 215, 290` mantém fail-closed por padrão. |
| **APIHard (`dispatchAndBroadcast` e `/fleet/*`)** | **FIXED** (ressalva P2) | `src/control/api.ts:650`: só faz broadcast de `command_dispatched` quando `result.ok` é `true`. `/fleet/ramp` (`:842-847`) e `/fleet/canary` (`:872-877`) envolvidos em `try/catch`. |
| **`TelemetryCollector` no `Hive`** | **FIXED** | `src/control/hive.ts:24, 400, 421, 428, 431-477`: `createHive()` instancia `new TelemetryCollector()` e `ingestWorkerSnapshot` chama `telemetry.upsertBot(...)` (`src/control/telemetry.ts:431-445, 544-667`), emitindo `bot_update` via `emitApiEvent`. |
| **Port split (`deploy/docker-compose.yml`)** | **FIXED** | `deploy/docker-compose.yml:36-45, 59-66`: apenas `hive` (`profiles: ["split"]`) publica `8787:8787`; `worker` não mapeia portas no host. |
| **Canário 5/10/25/50** | **VERIFICADO** (simulado/E2E) | `test/e2e/control-e2e.test.ts` (`3/3`) exercita `createHive` real + dashboard DOM + **50 bots** com `/fleet/canary`, `/fleet/ramp` e `/fleet/stop-all`; `test/control/fleet.test.ts` (`11/11`). Script `scripts/canary.sh` (`CANARY_STAGES="5 10 25 50"` via `scripts/e2e-local.ts` + Paper 1.8.9 Docker) disponível para execução em host com Docker. |

---

## 4. O que Resta (P1 / P2 Não Bloqueadores)

### P1
1. **Reset de `sprint`/`jump` quando `decision.combo` é `null` (`src/worker/tactics.ts:555-557, 872-879, 894`)**: em `RETREAT`, `IDLE` e `DEAD` (`brain.ts:420, 435, 454, 467`), `decision.combo` é `null` e `applyFallbackComboControls` não reseta `sprint`/`jump` para `false`; além disso, durante `RETREAT` / `IDLE out_of_range`, `decision.targetId` permanece não-nulo e `stepCombo()` continua aplicando `sprint`/`jump` do `ComboEngine`.
2. **`snapshotTimer` sem `try/catch` e sem lock de sobreposição (`src/control/server.ts:374-387`)**: `setInterval(async () => ...)` pode gerar unhandled rejection se `listBots()`/`broadcast()` falhar ou sobrepor execuções lentas.

### P2
1. `src/control/api.ts:844, 874`: `/fleet/ramp` e `/fleet/canary` retornam HTTP `200` mesmo quando `result.ok === false` (diferente de `/fleet/stop-all` que retorna `422`), e `src/control/fleet.ts:634-691` (`stopAll()`) não envolve `deps.bus.dispatch`/`deps.onStopAll` em `try/catch`.
2. `.gitignore:1-10`: faltam `*.pem` e `proxies.dead.txt`.
3. Execução ao vivo de `scripts/canary.sh` (`5 10 25 50` contra Paper 1.8.9 Docker) pendente de validação em máquina com daemon Docker ativo.
