# Re-review Final (Wave 5) — Verificação Completa e Veredito

> **Data:** 2026-12-12  
> **Escopo:** Re-revisão após conclusão do Tatica e fechamento dos itens da Wave 5 (`tsc`, `437` testes, `sim.ts`, `secret-scan`, integração tática/teardown, `NaN` em `target`/`brain`/`combo`, `perception` fogo amigo, `fleet` wiring, `bus` eviction, `telemetry` e docs).  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: APPROVED (APROVADO PARA MERGE — com ressalvas P1/P2 para pré-produção)**

**Justificativa:**  
Todos os **P0s** estão fechados: `bunx tsc --noEmit` passa com **0 erros**, `bun test` passa com **437/437** em **39 arquivos**, `test/pvp/sim.ts` mantém **90% de winrate** no 5v5 contra `vanilla-with-stew`, e `tools/secret-scan.ts --tracked-only` passa com **0 achados**. A integração tática (`TacticsController` + `LeaderTracker` + `SquadCoordinator` + `adaptPerceptionForAssist` + `ComboEngine`), `teardownTactics()` no evento `end`, proteção contra `NaN`/`Infinity` em `target.ts`/`combo.ts`/`brain.ts`, filtro de fogo amigo e limpeza pós-morte em `perception.ts`, `slot >= 36` + `refil.ts`, eviction do `ControlBus` e documentação (`README.md`, `deploy/README.md`, `docs/ROADMAP.md`) foram verificados e aprovados para merge.

Os itens **P1/P2** listados na Seção 4 não impedem o merge, mas devem ser endereçados antes de escalar a operação em produção (50 bots / `--profile split`).

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros em todo o repositório. |
| Suíte completa | `bun test` | **PASS (exit 0)** | **437 pass / 0 fail** (`22.221 expect()`) em **39 arquivos** (`2.96s`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |
| Secret scan | `bun tools/secret-scan.ts --tracked-only` | **PASS (exit 0)** | 0 achados em 180 arquivos rastreados (`8` ignorados). |

---

## 3. Checklist de Verificação da Wave 5

| Área | Status | Evidência observada |
|---|---|---|
| **Integração tática (`runner.ts` / `tactics.ts`)** | **VERIFICADO** (ressalva P1/P2) | `LeaderTracker` (`tactics.ts:210-217, 261, 285, 311, 405, 497`), `SquadCoordinator` (`:518-555, 595-621`), `adaptPerceptionForAssist` (`:418-422`) e `ComboEngine` (`:394, 758-842`) integrados. `BotRunner.handleCommand` (`runner.ts:146-221`) coordena `FOLLOW`/`ATTACK`/`STOP`/`REGROUP` com `this.tactics`. `slot >= 36` (`runner.ts:477-489`) e `utils/refil.ts:25-50` corrigidos. |
| **Teardown no evento `end`** | **FIXED** | `runner.ts:295-300` chama `this.teardownTactics()` antes de limpar `this.bot` e agendar reconexão. |
| **`NaN` em `target.ts` / `combo.ts` / `brain.ts`** | **FIXED** (ressalva P2) | `target.ts:214-368` sanitiza `threat`, `health`, `distance`, `isolation`, `focus` e pesos. `combo.ts:214-224, 248-312, 369-609` valida `clamp01`, `resolveConfig`, `computeAim` e `tick`. `brain.ts:410-416, 496-498, 651-662, 815-880` valida `computeAim` e reseta `selector` e `previousSlots` em `DEAD`. |
| **`perception.ts` fogo amigo & morte** | **FIXED** | `isFriendlyEntity` (`perception.ts:495-506`) filtra `recordAllyHurt`, `recordEntityHurt`, `inferAttacker` e `inferAllyAttacker`; `clearPerceptionThreatState` (`:655-661, 683-740`) limpa ameaças em `death`/`entityDead`/`entityGone` e `health <= 0`. |
| **`fleet.ts` wiring** | **FIXED** (ressalva P1) | `index.ts:156-177` → `hive.ts:406-429` → `server.ts:198-199` conecta `onLaunchBot` e `onStopAll`; `fleet.ts:404-483` captura `expectedGen` antes de `await listBots()`. |
| **`ControlBus` eviction** | **FIXED** (ressalva P1/P2) | `bus.ts:474-480, 519-521, 842-893` realiza eviction por `correlationTtlMs`, `maxCorrelations` e `queueIdleTtlMs`. |
| **`TelemetryCollector`** | **PARTIAL (P1)** | `TelemetryCollector` implementa `TelemetrySource`, mas `hive.ts:20, 400, 421, 451-468` ainda usa `createInMemoryTelemetry()`. |
| **Docs (`README.md`, `deploy/README.md`, `ROADMAP.md`)** | **FIXED** | Documentação atualizada e alinhada com o estado real da Wave 5 (`README.md:19, 25-33, 95-98`, `deploy/README.md:91-94`, `docs/ROADMAP.md:313-363`). |
| **`test_proxies.ts`, `loadtest.ts`, Terraform SSH** | **FIXED** | `test_proxies.ts` redige credenciais via `proxyLabel()` e bloqueia `mush.com.br`/`mushmc.com.br`/`131.196.198.49`; `scripts/loadtest.ts:48-70` bloqueia Mush e exige `ALLOW_PUBLIC_TARGET=true` para IPs públicos; Terraform exige `allowed_ssh_cidrs` sem `0.0.0.0/0` nem `::/0`. |

---

## 4. P1 e P2 Restantes (Follow-up Pré-Produção)

### P1
1. **Controles `sprint`/`jump` no modo fallback (`src/worker/tactics.ts:467-470` + `src/pvp/brain.ts:535-545`)**: `tactics.ts:467` só aplica `combo.sprint`/`combo.jump` quando `decision.attackMode === "fallback"`, mas `brain.ts` só define `attackMode = "fallback"` no tick exato do ataque (`combo.attack === true`), deixando `attackMode = "none"` nos ticks de prep de crit (`jump: true, attack: false`) e de aproximação (`sprint: true, attack: false`).
2. **Erros não tratados em `fleet.ts` e rotas `/fleet/*` (`src/control/fleet.ts:304-355, 377-380, 403-517`, `src/control/api.ts:840-867, 993`)**: `launchStep()` sem `try/catch` (unhandled rejection em `staggerMs > 0` e `status` preso em `"ramping"`/`"canary"` em falha); `/fleet/ramp` e `/fleet/canary` sem `try/catch`.
3. **Wiring do `TelemetryCollector` no `Hive` (`src/control/hive.ts:20, 400, 421, 451-468`)**: `createHive` ainda usa `createInMemoryTelemetry()` em vez de `TelemetryCollector`.
4. **Listeners sem `try/catch` no `ControlBus` (`src/control/bus.ts:1095-1107`)**: `updateCorrelation` e `emitTelemetry` podem abortar o fluxo se um listener lançar exceção.
5. **Infra (`deploy/docker-compose.yml:36-66`, `.gitignore:1-10`)**: conflito de porta `8787` entre `hive` e `worker` ao usar `--profile split`; falta `*.pem` (e `proxies.dead.txt`) no `.gitignore`.

### P2
- `src/pvp/brain.ts:410-416`: estado `DEAD` reseta `selector` e `previousSlots`, mas não limpa `forcedTargetId` / `forcedUntil` (nem `assignedSlot*`).
- `src/worker/tactics.ts:418`: `adaptPerceptionForAssist` (`assist-adapter.ts:99-104`) pode lançar `RangeError` se `bot.health < 0` ou `NaN` dentro do `physicsTick` sem `catch`.
- `src/worker/runner.ts:443`: `bot as unknown as TacticsBot` usa cast duplo em vez de checagem `Bot extends TacticsBot` em compile-time.
- `src/control/api.ts:435-443, 647-659`: `isRequestAuthorized` ainda tem default fail-open (`allowUnauthenticated ?? true`) se chamado fora de `startControlServer`; `dispatchAndBroadcast` transmite `command_dispatched` mesmo com `result.ok === false`.
- `src/control/server.ts:374-387`: `snapshotTimer` sem `try/catch` nem lock de sobreposição.
- `src/worker/runner.ts:146-221`: `HEAL`, `SET_LEADER`, `SET_SQUAD_TARGET` e `REGROUP` por `position` ainda não tratados em `BotRunner.handleCommand`.
- `.github/workflows/loadtest.yml`: falta cleanup de tags GHCR efêmeras e limites `--memory`/`--cpus` no `docker run`.
