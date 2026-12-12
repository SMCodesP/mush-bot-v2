# Review Final (Wave 5) — Verificação dos P1s e Veredito de Merge

> **Data:** 2026-12-12  
> **Escopo:** Re-verificação após as correções de P1 da Wave 5 (`test_proxies.ts`, flake do `supervisor.test.ts`, chat `system`/auth, integração/teardown tático, `fleet` wiring, telemetria/`ControlBus` eviction, `NaN` em PvP/behavior e hardening de deploy/infra), além de `tsc`, `bun test`, `test/pvp/sim.ts` e `tools/secret-scan.ts`.  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: BLOQUEADO PELO `tsc` (REGRESSÃO DE TIPAGEM P0) — PRONTO APÓS CORRIGIR OS 2 ERROS DE TIPO**

**Justificativa:**  
A Wave 5 fechou com sucesso a maioria dos P1s críticos: `test_proxies.ts` (sem vazamento de credenciais + `mushmc.com.br`), flake de `test/core/supervisor.test.ts`, `perception.ts` (filtro de fogo amigo + limpeza na morte), `fleet.ts` (`onLaunchBot`/`onStopAll` ligados em `index.ts` + correção da corrida de `listBots()`), `ControlBus` (eviction por TTL/capacidade), `TelemetryCollector` compatível com `TelemetrySource`, `loadtest.yml` (actions pinadas por SHA), `loadtest.ts` (`mushmc.com.br`), `deploy/entrypoint.sh` (sem fallback `pid = '1'`), `.gitignore` (Terraform state/vars) e `tools/secret-scan.ts --tracked-only` (`0` achados).

Contudo, uma regressão de tipagem introduzida em `PerceptionBotEventMap` vs `mineflayer` `BotEvents` **quebrou `bunx tsc --noEmit` (2 erros)**, o que bloqueia o merge até ser corrigido. Não há outros P0s abertos.

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **FAIL (exit 2)** | **2 erros**: `src/worker/runner.ts:406` (`Bot` não atribuível a `TacticsBot` por incompatibilidade `BotEvents` vs `PerceptionBotEventMap`) e `test/behavior/perception.test.ts:17` (`_assertBotCompatible: never`). |
| Suíte completa | `bun test` | **PASS (exit 0)** | **405 pass / 0 fail** (`21.990 expect()`) em **38 arquivos** (`3.09s`), incluindo `test/core/supervisor.test.ts` (`5/5`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |
| Secret scan | `bun run tools/secret-scan.ts` | **PASS em `--tracked-only`** | `bun tools/secret-scan.ts --tracked-only`: **exit 0** (0 achados em 180 arquivos). Sem flag, reporta apenas 52 linhas do arquivo não rastreado `proxies.txt`. |

---

## 3. Verificação Item a Item da Wave 5

| Item | Status | Detalhes observados |
|---|---|---|
| **`test_proxies.ts` sem vazamento** | **FIXED** | `proxyLabel(proxyStr)` (`test_proxies.ts:50-56`) exibe apenas `host:port` em todos os logs; `isMush` (`:25-34`) bloqueia `mush.com.br`, `mushmc.com.br` e `131.196.198.49`. |
| **Flake `supervisor.test.ts`** | **FIXED** | Portas isoladas por PID + `waitUntil(...)` + `try/finally` (`test/core/supervisor.test.ts:31-43, 195, 413-488`). Passa `5/5` na suíte paralela. |
| **Chat `system` / auth** | **PARTIAL (P1)** | `runner.ts:278`, `controller.ts:121` e `events/message.ts:20` bloqueiam `position === "chat"`, mas **não** protegem caso um plugin envie chat de jogador como `"system"`. Além disso, `extra[2]` em `/party aceitar ${user}` (`runner.ts:484-485`, `controller.ts:140-141`, `events/message.ts:38-39`) não valida formato de nick, e `controller.ts:124-126` não checa `config.accountPassword` antes de `/mudarsenha`. |
| **Integração & teardown tático** | **STILL OPEN (P1)** | `runner.ts:259-263` (`bot.on("end")`) **não** chama `this.teardownTactics()` (mantém timers/listeners no bot desconectado); `LeaderTracker`, `SquadCoordinator`, `adaptPerceptionForAssist` e `ComboEngine` seguem não importados em `runner.ts`/`tactics.ts`; `BotRunner.handleCommand` (`:134-195`) muta `pathfinder`/`swordpvp` sem pausar/notificar `this.tactics`. |
| **Fleet wiring & races** | **PARTIAL (P1)** | **Fixed:** `index.ts:156-177` conecta `onLaunchBot`/`onStopAll` ao `createHive()`, e `fleet.ts:404-483` captura `expectedGen` antes de `await listBots()`. **Open (P1):** `launchStep()` (`fleet.ts:304-355, 379`) não tem `try/catch` (unhandled rejection em `staggerMs > 0`), falha deixa `status` preso em `"ramping"`/`"canary"`, e `api.ts:840, 866` não têm `try/catch`. |
| **Telemetria & `ControlBus` eviction** | **PARTIAL (P1)** | **Fixed:** `TelemetryCollector implements TelemetrySource` (`telemetry.ts:382`) e `ControlBus.prune()` (`bus.ts:25-28, 469-475, 839-890`) aplica eviction por TTL/capacidade. **Open (P1):** `hive.ts:20, 400, 421, 451` ainda usa `createInMemoryTelemetry()` em vez de `TelemetryCollector`; `bus.ts:1095-1107` não envolve listeners de `updateCorrelation`/`emitTelemetry` em `try/catch`. |
| **`NaN` e estado PvP/Behavior** | **PARTIAL (P1)** | **Fixed:** `perception.ts:526-528, 601-603, 664-749` filtra fogo amigo e limpa atacantes na morte. **Open (P1):** `target.ts:199, 238, 260, 280` (`explicit`, `health`, `isolation`, `focusPenalty` sem `Number.isFinite`), `combo.ts:209-263, 318-514` (sem `Number.isFinite`), `brain.ts:377-380, 473-498, 604-615` (`DEAD` não reseta `selector`/`previousSlots`/`forcedTargetId`; `combo.sprint`/`jump` não aplicados; fallback `lookAt` sem clamp), e `runner.ts:441` (`slot > 36`) + `utils/refil.ts:7-22`. |
| **Deploy hardening** | **PARTIAL (P1)** | **Fixed:** `loadtest.yml` pinado por SHA (`:83-124`), `scripts/loadtest.ts:48` bloqueia `mushmc.com.br`, `deploy/entrypoint.sh:34-43` removeu fallback `pid = '1'`, `.gitignore:6-10` ignora Terraform state/vars, `redis` isolado no compose. **Open (P1):** `docker-compose.yml:36-66` ainda colide porta `8787` entre `hive` e `worker` no `--profile split`; `loadtest.yml` sem cleanup de tags GHCR e sem `--memory`/`--cpus`; `.gitignore` sem `*.pem`. |

---

## 4. Lista Consolidada de P0 e P1 Restantes

### P0 (Bloqueador de merge)
1. **Corrigir os 2 erros de `tsc --noEmit`**: incompatibilidade `Bot` vs `TacticsBot` (`BotEvents` vs `PerceptionBotEventMap`) em `src/worker/runner.ts:406` e `test/behavior/perception.test.ts:17`.

### P1 (Pré-produção / follow-up recomendado)
1. **Tático (`runner.ts` / `tactics.ts`)**: chamar `teardownTactics()` no evento `"end"` (`runner.ts:259-263`), integrar `LeaderTracker`/`SquadCoordinator`/`adaptPerceptionForAssist`/`ComboEngine`, coordenar `handleCommand` com `TacticsController`, e corrigir `slot > 36` (`runner.ts:441`) + `utils/refil.ts:7-22`.
2. **PvP (`target.ts`, `combo.ts`, `brain.ts`)**: completar `Number.isFinite` em `target.ts` e `combo.ts`; resetar `selector`/`previousSlots`/`forcedTargetId` no `DEAD`, aplicar `combo.sprint`/`jump` e usar ângulos clamped no fallback de `brain.ts`.
3. **Fleet & Control Plane (`fleet.ts`, `hive.ts`, `bus.ts`, `api.ts`, `server.ts`, `runner.ts`)**: adicionar `try/catch` + reset de `status` em `launchStep()`/`fleet.ts` e `/fleet/*` em `api.ts`; conectar `TelemetryCollector` em `hive.ts`; proteger listeners em `bus.ts:1095-1107`; fechar default fail-open de `isRequestAuthorized` (`api.ts:440-443`); proteger `snapshotTimer` (`server.ts:374-387`); implementar `HEAL`/`SET_LEADER`/`SET_SQUAD_TARGET` e `REGROUP` por posição em `runner.ts`.
4. **Chat & Deploy**: validar formato de nick em `/party aceitar` (`extra[2]`) e `config.accountPassword` antes de `/mudarsenha` (`controller.ts:124`); resolver conflito de porta `8787` no `--profile split` (`deploy/docker-compose.yml:36-66`), adicionar `*.pem` ao `.gitignore` e limites/cleanup de tags no `loadtest.yml`.
