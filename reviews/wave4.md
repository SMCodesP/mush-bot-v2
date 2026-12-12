# Review da Wave 4 — Re-revisão dos P0s e Veredito de Merge

> **Data:** 2026-12-12  
> **Escopo:** Re-verificação dos bloqueadores P0 após Wave 3 (chat auth, `test_proxies.ts`, proxy sharding entre workers, ACK real de comandos worker → `ControlBus`, loadtest ToS guard e Terraform SSH), além de `tsc`, `bun test`, `test/pvp/sim.ts` e `tools/secret-scan.ts`.  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: BLOQUEADO (NÃO APROVADO PARA MERGE EM PRODUÇÃO)**

**Resumo:**  
Os checks automatizados continuam verdes (`tsc` com 0 erros, `380/380` testes em `bun test`, `90%` no 5v5 do `sim.ts`), e **3 dos 6 focos desta re-revisão foram corrigidos** (`Terraform SSH`, `Loadtest guard` e `Chat auth`, com pequenas ressalvas).  
Porém, **2 bloqueadores P0 continuam abertos no código**:
1. **Proxy sharding (`shardProxies`) não está ligado** entre `index.ts` e `bot-create.ts` (colisão de IPs entre workers permanece).
2. **ACK real de comandos (`worker` → `hive.bus.ack`) não foi implementado** (`ControlBus` marca comandos como `completed` no `proc.send()`).

Somam-se a isso o **vazamento parcial de credenciais em `test_proxies.ts` (P1)** e os P1s estruturais de integração tática/Control Plane documentados em `reviews/wave2-final.md` (`runner.ts` sem `LeaderTracker`/`SquadCoordinator`/`assist-adapter`/`ComboEngine`, `index.ts` sem `onLaunchBot`/`onStopAll` no `createHive()`, race em `fleet.ts`, vazamento de `teardownTactics()` no evento `end`).

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros. |
| Suíte de testes | `bun test` | **PASS (exit 0)** | **380 pass / 0 fail** (16.773 `expect()`) em 34 arquivos (`2.89s`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |
| Secret scan | `bun run tools/secret-scan.ts` | **FAIL (exit 1)** | 55 achados em 4 arquivos (174 lidos): `.env.example:5` (`MONGO_URI` placeholder), `docs/PLANO-MESTRE.md:54`, `docs/ROADMAP.md:59` (notas históricas) e `proxies.txt:1-52` (não rastreado). |

---

## 3. Re-verificação dos 6 Itens da Wave 4

| Item | Status | Severidade residual | Evidência e diagnóstico |
|---|---|---|---|
| **1. Chat auth** | **CORRIGIDO** | **P1/P2** | `utils/verify-user.ts:1-9` usa `Set.has(username)` exato. `events/message.ts:20, 52`, `controller.ts:121, 219` e `src/worker/runner.ts:259` bloqueiam `position === "chat"` antes de `/login`, `/register`, `/mudarsenha` e `/party aceitar`. **Ressalva P1/P2:** se o servidor enviar chat de jogador com `position === "system"`, `.includes()` em `onServerMessage`/`onMessage` ainda pode disparar; `controller.ts:124-138` não checa `if (config.accountPassword)`. |
| **2. `test_proxies.ts`** | **PARCIAL** | **P1** | `TARGET_HOST` default mudou para `"127.0.0.1"` (`:18`), `isMush` bloqueia `131.196.198.49` e `*.mush.com.br` sem `ALLOW_MUSH=true` (`:25-33`), lista rejeitada vai para `proxies.dead.txt` sem sobrescrever `proxies.txt` (`:48-53`), há timeout de `15000ms` (`:22, 96, 112-116`) e `reason` é convertido com `typeof reason === "string"` (`:118-119`). **P1 aberto:** linhas `52, 59, 100, 113, 131, 137, 143` imprimem `proxyStr.slice(0, 32)`, vazando `user:pass` no stdout quando `host:port` tem menos de ~30 chars; `isMush` não inclui `mushmc.com.br`. |
| **3. Proxy sharding** | **NÃO CORRIGIDO** | **P0** | `shardProxies(proxies, shardIndex, shardCount)` existe em `src/core/proxy-file.ts:81-90`, **mas não é chamado em produção**. `index.ts:359-370` não passa shard index/count ao `bot-create.ts`, `src/core/config.ts:35-40, 130-134` não tem campos de shard, e `bot-create.ts:17-20` carrega o arquivo inteiro no `StickyProxyAssigner` local de cada worker — colisões entre workers seguem possíveis. |
| **4. ACK Worker → `ControlBus`** | **NÃO CORRIGIDO** | **P0** | `index.ts:165-177` envia `{ type, payload }` via `proc?.send(...)` sem `command.id`/`correlationId`. `index.ts:237-357` nunca chama `hive.bus.ack(...)`. `bot-create.ts:52-61` e `src/worker/runner.ts:28-31, 129-176` não recebem `correlationId` nem emitem IPC de ACK/erro. `ControlBus.drainBot` (`src/control/bus.ts:890-910`) marca o comando como `"completed"` imediatamente após `proc.send()`. |
| **5. Loadtest ToS guard** | **CORRIGIDO** | **P1/P2** | `scripts/loadtest.ts:48-70, 138-139` (`assertAuthorizedTarget`) usa default `MC_HOST="127.0.0.1"`, bloqueia `*.mush.com.br` e `131.196.198.49`, e exige `ALLOW_PUBLIC_TARGET=true` para IPs públicos (`7/7` pass em `test/scripts/loadtest.test.ts`). `.github/workflows/loadtest.yml:56-60, 137, 152` define `allow_public_target` com default `"false"`. **Ressalva P1/P2:** regex `MUSH_HOST` (`:48`) não inclui `mushmc.com.br`; no workflow, o job `prepare` faz build/push antes do `loadtest` validar o alvo. |
| **6. Terraform SSH** | **CORRIGIDO** | **P2** | `deploy/terraform/hetzner/variables.tf:37-55` e `deploy/terraform/oracle/variables.tf:64-82` removeram o default aberto, exigem `allowed_ssh_cidrs` não-vazio e bloqueiam `0.0.0.0/0` e `::/0` via blocos `validation`. (Além disso, `deploy/provision.sh:171-172` já foi corrigido para `# MC_HOST` / `# MC_PORT`.) **P2:** `hetzner/variables.tf:63-67` (`allowed_dashboard_cidrs`) não valida contra `0.0.0.0/0` caso `dashboard_port` seja habilitado. |

---

## 4. Pendências Remanescentes para Liberar o Merge

### P0 (Obrigatórios antes do merge)
1. **Ligar `shardProxies` entre `index.ts` e `bot-create.ts`** (passando índice/total de shard por env/CLI ou distribuindo a fatia de proxies pelo supervisor), garantindo que `proxies.length < workers` não deixe shards sem proxy silenciosamente.
2. **Implementar ACK real de comandos (`worker` → `ControlBus`)**: propagar `command.id` e `correlationId` em `index.ts:165-177` → `bot-create.ts` → `BotRunner.handleCommand`, retornar IPC `{ type: "command_ack", commandId, ok, error }` ao executar, e chamar `hive.bus.ack(...)` em `index.ts` (ajustando `ControlBus` para aguardar ACK assíncrono em vez de completar no `proc.send()`).

### P1 (Recomendados antes do merge / pré-produção)
3. Corrigir o log de `test_proxies.ts` para imprimir apenas `${proxy[0]}:${proxy[1]}` (nunca `proxyStr.slice(0, 32)`).
4. Incluir `mushmc.com.br` em `MUSH_HOST` (`scripts/loadtest.ts:48`) e `isMush` (`test_proxies.ts:25`).
5. Tratar os P1s herdados de `reviews/wave2-final.md`: wiring de `LeaderTracker`/`SquadCoordinator`/`assist-adapter`/`ComboEngine` no `runner.ts`, `teardownTactics()` no evento `end` de `runner.ts`, `onLaunchBot`/`onStopAll` em `index.ts`, race de `listBots()` em `src/control/fleet.ts`, `NaN` guards em `target.ts`/`combo.ts`, e eviction/cleanup em `ControlBus`.
6. Revisar falsos positivos de `tools/secret-scan.ts` em arquivos rastreados (`.env.example:5`, `docs/PLANO-MESTRE.md:54`, `docs/ROADMAP.md:59`) para permitir uso em CI com exit `0`.
