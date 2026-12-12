# Review Final (Wave 4) — Verificação dos Últimos P0s e Veredito

> **Data:** 2026-12-12  
> **Escopo:** Verificação final dos 2 P0s fechados pelo Comandante (`shardProxies` via `PROXY_SHARD_INDEX`/`PROXY_SHARD_COUNT` e ACK real `command_ack` → `hive.bus.ack` com timeout e rejeição no `exit`), re-execução de `tsc`/`bun test`/`sim.ts` e consolidação do estado de `chat auth`, `test_proxies.ts`, `loadtest guard` e `Terraform SSH`.  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: APROVADO PARA MERGE (COM RESSALVAS P1 PARA PRÉ-PRODUÇÃO)**

**Justificativa:**  
Todos os **P0s bloqueadores** identificados nas revisões anteriores (chat auth por substring, `test_proxies.ts` apontando para o Mush e sobrescrevendo `proxies.txt`, colisão de proxies entre workers, ausência de ACK real no `ControlBus`, Terraform SSH aberto para `0.0.0.0/0` e guard ToS no loadtest) foram **fechados**.  
Não há mais P0s abertos. Permanecem apenas itens **P1/P2** (listados na Seção 4) que devem ser tratados antes de operar 50 bots em produção, mas não impedem o merge do trabalho da Wave 2–4.

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros em todo o repositório. |
| Suíte completa | `bun test` | **404 pass / 1 fail** (38 arquivos, 21.987 `expect()`) | A única falha ocorreu sob carga paralela em `test/core/supervisor.test.ts:416` (`30.15ms`, `expect(received).toHaveBeenCalled()` recebeu `0`). **Isolado** (`bun test test/core/supervisor.test.ts`), passou **5/5 (`0 fail`)** em `479ms` (flaky de timing). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5). |

---

## 3. Verificação dos 6 Focos da Wave 4

### 1. `shardProxies` ligado em `index.ts` / `bot-create.ts` — **VERIFICADO (FECHADO)**
- `index.ts:128-135, 454-463` (`spawnWorker`): passa `PROXY_SHARD_INDEX: String(state.id - 1)` (`0..workers.length - 1`) e `PROXY_SHARD_COUNT: String(workers.length)` no `env` de cada processo worker.
- `bot-create.ts:18-23`: lê `PROXY_SHARD_INDEX` (default `0`) e `PROXY_SHARD_COUNT` (default `1`, `> 0`), carrega `allProxies = await loadProxies(config.proxyFile)` e aplica `shardProxies(allProxies, shardIndex, shardCount)`.
- `src/core/proxy-file.ts:81-90`: faz sharding módulo disjunto (`position % count === index`), preservando atribuição determinística no respawn (`index.ts:489` reutiliza `state.id`).
- Quando `proxies.length < workers.length`, shards excedentes recebem `[]` e respeitam `requireProxy` (`src/worker/runner.ts:200-208`).

### 2. ACK real `command_ack` → `hive.bus.ack` — **VERIFICADO (FECHADO)**
- `index.ts:168-264`: `hive.registerBot` cria entrada em `pendingAcks` (`${commandId}:${botId}`), configura timeout de `10_000ms` (`timer.unref?.()`), envia `{ type: "command", commandId: command.id, correlationId: command.correlationId, nick, command: { type, payload } }` via IPC e trata erro síncrono de `send()`.
- `bot-create.ts:65-103` & `src/worker/runner.ts:134-195`: executam `runner.handleCommand`, retornam `{ ok, error }` (incluindo `bot_stopped`, `bot_not_connected`, `invalid_command_payload`, `runner_not_found`, `unsupported_command`) e emitem `{ type: "command_ack", commandId, correlationId, nick, ok, error }` via IPC.
- `index.ts:185-208, 336-345, 472-478`: `onWorkerMessage` processa `command_ack` via `settlePendingAck` (idempotente, limpa timer e chama `hive.bus.ack`), e `proc.exited` rejeita todas as pendências daquele `workerId` com `worker_exited:${code}`.
- `src/control/bus.ts:890-931`: `drainBot` verifica `TERMINAL_STATUSES` após o handler, evitando double-ack ou dupla contagem.

### 3. Chat auth — **FECHADO (ressalva P1/P2)**
- `utils/verify-user.ts:1-9`: `Set.has(username)` exato.
- `events/message.ts:20, 52`, `controller.ts:121, 219`, `src/worker/runner.ts:259`: bloqueiam `position === "chat"` antes dos gatilhos de `/login`, `/register`, `/mudarsenha` e `/party aceitar`.

### 4. `test_proxies.ts` — **PARCIAL (P1 aberto)**
- Default seguro `127.0.0.1`, bloqueio `isMush` (`131.196.198.49` e `*.mush.com.br`), gravação não-destrutiva em `proxies.dead.txt`, timeout de `15s` e conversão segura de `reason` aplicados.
- **P1 aberto:** `proxyStr.slice(0, 32)` nas linhas `52, 59, 100, 113, 131, 137, 143` ainda vaza `user:pass` no stdout quando `host:port` tem menos de ~30 caracteres.

### 5. Loadtest ToS guard — **FECHADO (ressalva P1/P2)**
- `scripts/loadtest.ts:48-70, 138-139` (`assertAuthorizedTarget`) usa default `MC_HOST="127.0.0.1"`, bloqueia `*.mush.com.br` e `131.196.198.49`, e exige `ALLOW_PUBLIC_TARGET=true` para IPs públicos (`7/7` em `test/scripts/loadtest.test.ts`). `.github/workflows/loadtest.yml:56-60, 137, 152` expõe `allow_public_target` com default `"false"`.

### 6. Terraform SSH — **FECHADO**
- `deploy/terraform/hetzner/variables.tf:37-55` e `deploy/terraform/oracle/variables.tf:64-82` exigem `allowed_ssh_cidrs` explícito e bloqueiam `0.0.0.0/0` e `::/0`.

---

## 4. P1 / P2 Restantes (Follow-up Pré-Produção)

### P1 (Recomendados antes de escalar em produção)
1. **`test_proxies.ts`**: substituir `proxyStr.slice(0, 32)` por `${proxy[0]}:${proxy[1]}` para não vazar `user:pass` em stdout, e incluir `mushmc.com.br` em `isMush` (e em `MUSH_HOST` de `scripts/loadtest.ts:48`).
2. **Flake em `test/core/supervisor.test.ts:416`**: estabilizar o teste sob carga paralela da suíte completa (405 testes) para eliminar falha intermitente de timing.
3. **Chat `position === "system"`**: em `controller.ts` e `src/worker/runner.ts`, proteger gatilhos `.includes("/login")`/etc. caso algum plugin de chat envie mensagens de jogadores como `"system"`.
4. **Integração tática completa (`runner.ts` / `tactics.ts`)**: conectar `LeaderTracker`, `SquadCoordinator`, `adaptPerceptionForAssist` e `ComboEngine`; chamar `teardownTactics()` no evento `end` (`src/worker/runner.ts:240-244`); resolver conflito entre `BotRunner.handleCommand` e `TacticsController.handlePhysicsTick`.
5. **Control Plane & Fleet**: conectar `onLaunchBot` / `onStopAll` ao `createHive()` em `index.ts`; corrigir corrida de `listBots()` e rejeição em `src/control/fleet.ts:358-469`; alinhar `TelemetryCollector` ↔ `TelemetrySource` e eviction/TTL em `ControlBus.correlations`/`queues`.
6. **PvP/Behavior `NaN` & estado**: adicionar `Number.isFinite` em `src/pvp/target.ts:197, 236, 257-294` e `src/pvp/combo.ts:237-263, 318-367`; limpar `selector`/`previousSlots` no `DEAD` em `src/pvp/brain.ts`; filtrar fogo amigo e limpar atacantes na morte em `src/behavior/perception.ts`; corrigir `slot > 36` (`runner.ts:421`) e `utils/refil.ts:7-23`.
7. **Shutdown `markOnline`**: aguardar `markOnline(..., false)` pendentes antes de `client.close()` em `index.ts:389-420`.

### P2 (Melhorias)
- `src/worker/runner.ts:145-188`: implementar `HEAL`, `SET_LEADER`, `SET_SQUAD_TARGET` e `REGROUP` com `position` sem exigir `leaderId` (alinhando com `hive.ts`/`bus.ts`).
- `index.ts:237`: prevenir sobrescrita acidental em `pendingAcks` se um caller enviar `command.id` duplicado em voo.
- `tools/secret-scan.ts`: ajustar allowlist de placeholders/docs históricos (`.env.example:5`, `docs/PLANO-MESTRE.md:54`, `docs/ROADMAP.md:59`) para rodar limpo em CI.
- Hardening de workflow/infra: pinar actions por SHA em `.github/workflows/loadtest.yml`, adicionar `*.tfstate`/`.terraform/`/`terraform.tfvars` ao `.gitignore`, e corrigir fallback `pid = '1'` em `deploy/entrypoint.sh:42`.
