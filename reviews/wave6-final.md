# Review Final (Wave 6) — Verificação dos P1s, Canário/E2E e Veredito

> **Data:** 2026-12-12  
> **Escopo:** Verificação final pós-Wave 6 (`tsc`, `bun test`, `sim.ts`, `secret-scan`), checagem dos P1s (`fallback` `sprint`/`jump`, `fleet` `try/catch`, `TelemetryCollector` no `Hive`, listeners do `ControlBus`, `DEAD` cleanup, `api` fail-closed, `TacticsBot`) e cobertura Canário/E2E.  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: APPROVED (APROVADO PARA MERGE — 0 P0s abertos; P1/P2 documentados para pré-produção)**

**Justificativa:**  
O repositório compila limpo (`bunx tsc --noEmit` exit `0`), toda a suíte passa (**437/437** em **39 arquivos**, incluindo **67/67** em `test/control/` + `test/e2e/` e **61/61** em táticas/`runner`/`brain`), a simulação PvP mantém **90%** no 5v5 contra `vanilla-with-stew`, e o `secret-scan --tracked-only` retorna **0 achados**.

Dos itens da Wave 6, foram **fechados**: `fallback` `sprint`/`jump` (`tactics.ts`), `DEAD` cleanup (`brain.ts`), `adaptPerceptionForAssist` `try/catch` (`tactics.ts`), `TacticsBot` sem cast duplo (`runner.ts`), `fleet.ts` `try/catch` + `settleFailure`, listeners do `ControlBus` com `try/catch`, e suíte Canário/E2E. Permanecem apenas 4 P1s pontuais de pré-produção (não bloqueiam o merge).

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros em todo o repositório. |
| Suíte completa | `bun test` | **PASS (exit 0)** | **437 pass / 0 fail** (`22.221 expect()`) em **39 arquivos** (`3.26s`). Subconjuntos: `test/control/` + `test/e2e/` (`67/67`), táticas/`runner`/`brain` (`61/61`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |
| Secret scan | `bun tools/secret-scan.ts --tracked-only` | **PASS (exit 0)** | 0 achados em 184 arquivos rastreados (`5` ignorados). |

---

## 3. Verificação dos Itens da Wave 6

| Item | Status | Evidência observada |
|---|---|---|
| **`fallback` `sprint`/`jump` (`tactics.ts` / `brain.ts`)** | **FIXED** | `src/worker/tactics.ts:481-485, 761-777`: `runTick()` usa `!this.hasComboPlugin() && decision.combo` para aplicar `sprint` e `jump` em todos os ticks de `APPROACH`/`SURROUND`/`ENGAGE`, não apenas quando `attackMode === "fallback"`. |
| **`DEAD` cleanup (`src/pvp/brain.ts`)** | **FIXED** | `src/pvp/brain.ts:410-421`: `health <= 0` reseta `selector`, `previousSlots`, `forcedTargetId`, `forcedUntil`, `assignedSlotPosition`, `assignedSlotTargetId` e `assignedSlotUntil` (coberto em `test/pvp/brain.test.ts`). |
| **`adaptPerceptionForAssist` guard (`tactics.ts`)** | **FIXED** | `src/worker/tactics.ts:421-435`: `adaptPerceptionForAssist` envolvido em `try/catch` dentro de `runTick()`. |
| **`TacticsBot` sem cast duplo (`runner.ts`)** | **FIXED** | `src/worker/tactics.ts:83-90` (`Omit<BrainBot, ...>`) e `src/worker/runner.ts:449` (`new TacticsController(bot, cfg)` sem `as unknown as TacticsBot`). |
| **`fleet.ts` `try/catch` & `settleFailure`** | **FIXED** | `src/control/fleet.ts:306-340, 342-402, 404-440, 460-632`: `launchStep()`, `scheduleStaggered()`, `ramp()` e `canary()` tratam erros e limpam timers/estado para `idle`/`running` via `settleFailure()`. |
| **Listeners do `ControlBus` (`bus.ts`)** | **FIXED** | `src/control/bus.ts:1095-1115`: `updateCorrelation()` e `emitTelemetry()` iteram cópias e isolam cada listener em `try/catch`. |
| **Canário / E2E** | **VERIFICADO** | `test/e2e/harness.test.ts` (6/6: bot fake + `BotRunner` + `Hive` HTTP/`ControlBus`), `test/control/fleet.test.ts` (10/10: `canary`, `ramp`, `stop-all`, races e falhas) e `test/control/hive.test.ts` (4/4). `scripts/e2e-local.ts` disponível para execução com Paper 1.8.9 local. |
| **`TelemetryCollector` no `Hive`** | **STILL OPEN (P1)** | `src/control/hive.ts:20, 400, 421, 451` ainda importa e usa `createInMemoryTelemetry()` (`upsertBot`) em vez de `TelemetryCollector` (`src/control/telemetry.ts:382`). |
| **`api.ts` fail-closed default** | **STILL OPEN (P1)** | `src/control/api.ts:435-449`: `isRequestAuthorized` ainda retorna `options?.allowUnauthenticated ?? true` na linha `442` (mitigado em `src/control/server.ts:164-166`, mas fail-open em chamadas diretas a `createControlApi`/`isRequestAuthorized`). |

---

## 4. P1 e P2 Restantes (Pré-produção)

### P1
1. **`TelemetryCollector` no `Hive` (`src/control/hive.ts:20, 400, 421, 451`)**: substituir `createInMemoryTelemetry()` por `TelemetryCollector` (ou adaptador compatível para `ingestWorkerSnapshot`).
2. **`isRequestAuthorized` fail-closed por padrão (`src/control/api.ts:442`)**: alterar `options?.allowUnauthenticated ?? true` para `?? false`.
3. **Comandos pendentes no `BotRunner.handleCommand` (`src/worker/runner.ts:151-230`)**: `HEAL`, `SET_LEADER` e `SET_SQUAD_TARGET` ainda caem em `unsupported_command`.
4. **Conflito de porta no `--profile split` (`deploy/docker-compose.yml:36-66`)**: `hive` e `worker` publicam ambos `8787:8787`.

### P2
- `src/control/api.ts:840-867` (`/fleet/ramp` e `/fleet/canary` sem `try/catch` e retornando HTTP `200` mesmo com `ok: false`) e `src/control/fleet.ts:634-691` (`stopAll()` sem `try/catch`).
- `src/control/api.ts:647-659`: `dispatchAndBroadcast` ainda envia `command_dispatched` quando `result.ok === false`.
- `src/control/server.ts:374-387`: `snapshotTimer` sem `try/catch` nem lock de sobreposição.
- `src/worker/runner.ts:193-227`: `REGROUP` exige `leaderId` e ignora `position`/`radius`.
- `src/worker/tactics.ts:483-485`: quando `decision.combo` é `null` (`RETREAT`/`IDLE`/`DEAD`), não reseta explicitamente `sprint`/`jump` para `false`.
- `.gitignore:1-10`: faltam `*.pem` e `proxies.dead.txt`.
