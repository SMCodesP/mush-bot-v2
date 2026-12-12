# Review da Wave 2 — Integração Tática, PvP, Control Plane, Testes e Deploy

> **Data:** 2026-12-12  
> **Escopo:** Integração tática (`index.ts`, `bot-create.ts`, `controller.ts`, `events/*`, `utils/*`, `src/worker/*`, `src/core/*`, `src/net/*`), Behavior & PvP (`src/behavior/*`, `src/pvp/*`, `test/pvp/sim.ts`), Control Plane & Dashboard (`src/control/*`, `apps/dashboard/*`), Deploy & Infra (`deploy/*`, `deploy/terraform/*`, `.env.example`, `.gitignore`, `.dockerignore`, `test_proxies.ts`, `tools/*`) e suíte de testes (`test/**`).  
> **Nota:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Sumário Executivo & Verificações

### Comandos executados (estado mais recente do worktree)

| Verificação | Comando | Resultado | Observação |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **FAIL (exit 2)** | 2 erros: `src/control/api.ts:6` (`TS6192` import não utilizado de `./fleet.ts`) e `test/worker/runner.test.ts:128` (`TS2322` `autoFollow: boolean \| undefined` incompatível com `AppConfig.autoFollow: boolean`). |
| Testes unitários/E2E | `bun test` | **FAIL (228 pass / 9 fail, 21 arquivos)** | 8 falhas em `test/behavior/assist-adapter.test.ts` (`TypeError` em `src/behavior/assist-adapter.ts:78` quando `damagedAllies` é `undefined`); 1 falha de timing/porta em `test/core/supervisor.test.ts:362` na execução paralela (passa `4/4` isolado, porém loga `ReferenceError: fleet is not defined` ao subir o control plane). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **70.0%** (1v1), **70.0%** (2v2), **90.0%** (5v5), `hitRate` ~88–90%. |
| Dashboard Smoke Test | `bun run apps/dashboard/smoke-test.ts` | **PASS (exit 0)** | 9/9 checks OK contra `mock-server.ts` (não testa contra `Hive` real). |

### Diagnóstico geral
Apesar dos avanços na Wave 2 (módulos novos como `assist-adapter.ts`, `coordinator.ts`, `leader.ts`, `test/e2e/harness.test.ts`, `test/worker/runner.test.ts` e melhoria de winrate no `sim.ts`), **a Wave 2 não está pronta para operação em produção**:
1. O build TypeScript e `bun test` estão **quebrados** no estado atual do worktree.
2. Os subsistemas táticos (`src/behavior/*`, `src/pvp/*`, `src/worker/leader.ts`), `ProxyPool`/`ProxyHealthMonitor` e `TelemetryCollector` permanecem **desconectados do runtime real** (`src/worker/runner.ts` e `src/control/hive.ts`).
3. Há **travamentos por `NaN`/`Infinity`** no algoritmo Húngaro (`src/pvp/surround.ts`), **bypass de autenticação no chat legado**, **vazamentos de socket/memória/contas online**, e **falhas críticas de deploy/segurança** (`.gitignore` sem regras de Terraform/chaves, `provision.sh` quebrado, SSH aberto para `0.0.0.0/0`).

---

## 2. P0 — Críticos (Bloqueadores)

### P0-1. Typecheck e suíte `bun test` quebrados no worktree atual
- **Locais:**
  - `src/control/api.ts:6-12` (`TS6192`: imports de `./fleet.ts` não utilizados).
  - `test/worker/runner.test.ts:128` (`TS2322`: `autoFollow` opcional/undefined no mock de `AppConfig`).
  - `src/behavior/assist-adapter.ts:78, 195` (`latestLeaderDamage` itera `for (const ally of damagedAllies)` sem guard contra `undefined`, causando 8 falhas em `test/behavior/assist-adapter.test.ts`).
  - `test/core/supervisor.test.ts:362` (falha na suíte completa; mesmo quando passa isolado, imprime `control plane não subiu: ReferenceError: fleet is not defined`).
- **Impacto:** Impede CI verde e indica regressões introduzidas por edições concorrentes da Wave 2.

### P0-2. Subsistemas táticos, de rede e telemetria desconectados do runtime
- **Locais:** `src/worker/runner.ts`, `index.ts`, `bot-create.ts`, `src/control/hive.ts:224`.
- **Causa:**
  - `src/worker/runner.ts` não importa nem executa `src/behavior/{perception,follow,assist,assist-adapter,squad,coordinator}.ts`, `src/pvp/{brain,combo,predict,surround,target}.ts`, `src/worker/leader.ts` ou `src/net/{proxy-pool,proxy-health}.ts`.
  - `src/control/hive.ts:224` instancia `createInMemoryTelemetry()` em vez de `TelemetryCollector` (`src/control/telemetry.ts`).
- **Impacto:** Toda a lógica tática de Wave 1/Wave 2, health score de proxies e métricas de squad são código morto em produção.

### P0-3. Contratos divergentes no Control Plane (`api.ts` ↔ `hive.ts` ↔ `types.ts` ↔ `runner.ts` ↔ `telemetry.ts`)
- **Locais:**
  - `src/control/telemetry.ts:22-34, 320-529` vs `src/control/api.ts:12-26, 40-45, 304-315, 365`: `TelemetryCollector` retorna `BotMetrics[]` (`botId`, `squadId`, `latencyMs`, sem `online` e sem `subscribe()`), incompatível com `TelemetrySource`/`BotSnapshot` (`id`, `squad`, `ping`, `online`, `subscribe()`).
  - `src/control/api.ts:47-65, 206-213` vs `src/control/hive.ts:75-189` vs `src/control/types.ts:1-54` vs `apps/dashboard/mock-server.ts:22-31`:
    - `api.ts` valida case-sensitive em minúsculo (`KNOWN_COMMAND_TYPES`, 17 comandos), rejeitando `COMMAND_TYPES` em MAIÚSCULO de `types.ts` e bloqueando `set_leader` / `set_squad_target` (que existem em `hive.ts:161, 169`).
    - Inversamente, 10 comandos aceitos por `api.ts` (`retreat`, `assist`, `recraft`, `refill`, `lobby`, `spawn`, `skin`, `say`, `set_squad`, `ping`) são rejeitados por `HiveCommandAdapter.dispatch` (`hive.ts:187-188`).
    - `BotRunner.handleCommand` (`src/worker/runner.ts:120-161`) só trata `FOLLOW`, `ATTACK`/`ATACAR`, `STOP` e `REGROUP`; `HEAL`, `SET_LEADER` e `SET_SQUAD_TARGET` caem em `default: break;` e são descartados silenciosamente, além de ignorar `distance`/`formation`/`mode`/`position`/`radius`.
- **Impacto:** Comandos válidos na API falham no adaptador ou são ignorados silenciosamente pelo worker.

### P0-4. Ausência de ACK de comandos entre `index.ts` / `bot-create.ts` e `ControlBus`
- **Locais:** `index.ts:165-177`, `bot-create.ts:52-61`.
- **Causa:** `hive.registerBot` encaminha o comando via `target.proc?.send(...)` e retorna `void` sem nunca chamar `hive.bus.ack(...)`; os workers não enviam IPC de conclusão/erro de comando.
- **Impacto:** Todo comando publicado em produção fica preso como `dispatched`/`pending` em `CorrelationSummary` indefinidamente.

### P0-5. Loop infinito no algoritmo Húngaro e em `createSurroundSlots` com `NaN`/`Infinity`
- **Locais:** `src/pvp/surround.ts:180-196, 307-376, 403-427`.
- **Causa:**
  - `assignSurroundSlots` não valida `Number.isFinite` em posições/ângulos/pesos. Se `costMatrix` receber `NaN` ou `Infinity`, `cur < minv[j]!` (`surround.ts:339`) avalia `false`, `j1` permanece `0`, e o loop `while (p[j0] !== 0)` trava infinitamente.
  - `createSurroundSlots` (`surround.ts:185`) checa apenas `slotCount <= 0`, entrando em loop infinito se `slotCount === Infinity`.
- **Impacto:** Congelamento total do processo worker (100% CPU) diante de qualquer coordenada ou parâmetro inválido.

### P0-6. Colisão de IPs de proxy entre processos workers
- **Locais:** `bot-create.ts:18-19`, `index.ts:351`, `src/core/proxy-file.ts:76-105`.
- **Causa:** Cada processo worker carrega `proxies.txt` e instancia seu próprio `StickyProxyAssigner` em memória, usando `hashString(nick) % proxies.length`.
- **Impacto:** Workers distintos podem atribuir o mesmo IP SOCKS5 a bots diferentes simultaneamente, violando a bijeção 1 IP ↔ 1 bot.

### P0-7. Vazamento de socket/FD e mutação de geração obsoleta no túnel SOCKS5
- **Locais:** `src/worker/runner.ts:248-278`.
- **Causa:** O callback de `SocksClient.createConnection` (`runner.ts:263-276`) não verifica `alive()` (`generation === this.generation && !this.stopped`) antes de chamar `client.setSocket(info.socket)` ou reportar `proxy_error`.
- **Impacto:** Se o bot for parado/desconectado durante o handshake SOCKS5, o socket TCP aberto vaza e o erro pode penalizar a geração seguinte.

### P0-8. Vazamento de `online: true` no MongoDB em shutdown gracioso
- **Locais:** `index.ts:297-301, 378-409`.
- **Causa:** `onWorkerMessage` trata `"stopped"` com `void markOnline(nick, false)` sem rastrear a promise, e `shutdown()` fecha o `MongoClient` (`await client.close()` na linha 406) sem aguardar as escritas pendentes nem liberar em lote os nicks reivindicados.
- **Impacto:** Contas ficam presas como `online: true` no banco até o reaper (5–15 min) na próxima inicialização.

### P0-9. Bypass de autenticação por substring no chat legado
- **Locais:** `events/message.ts:15-27`, `utils/verify-user.ts:3-5`, `controller.ts:118-136`, `src/worker/runner.ts:422-435`.
- **Causa:** `verifyUserPermmited(message)` verifica `permmited.some((p) => message.includes(p))` na mensagem bruta inteira (e não no remetente), permitindo que qualquer jogador no servidor cite o nick de um líder para executar `atacar`, `stop`, `lobby`, `sp`, `recraft` ou `say` (injeção arbitrária de comandos). Da mesma forma, gatilhos de `/login`, `/register` e `/party aceitar` (`controller.ts:133`) usam `.includes()` na string inteira.
- **Impacto:** Controle não autorizado da frota por terceiros no chat do servidor.

### P0-10. `.gitignore` omite arquivos secretos de Terraform, chaves privadas e `deploy/.env`
- **Locais:** `.gitignore:1-5` vs `deploy/terraform/README.md:10`, `deploy/README.md:93`.
- **Causa:** `.gitignore` cobre apenas `node_modules/`, `.env`, `logs/`, `*.log`, `proxies.txt`. Não ignora `terraform.tfvars`, `*.tfstate`, `*.tfstate.*`, `.terraform/`, `*.pem`, `*.key` nem `deploy/.env` / `.env.*`.
- **Impacto:** Risco direto de versionar tokens de nuvem (`hcloud_token`, credenciais OCI) e chaves privadas no Git.

---

## 3. P1 — Altos (Bugs, Vazamentos, Race Conditions, Segurança & Deploy)

### Control Plane & Dashboard
- **P1-1. Vazamento de memória sem limite em `ControlBus.correlations` e `ControlBus.queues`** (`src/control/bus.ts:320, 323, 383-394, 439-444, 660-671, 811-841`): `correlations` cresce monotonicamente sem TTL/limite; `unsubscribe()` zera apenas `state.handler = null` sem remover filas vazias de `this.queues`.
- **P1-2. `HiveCommandAdapter` não implementa `subscribe()`** (`src/control/hive.ts:62-204`, `src/control/server.ts:235-237`): eventos assíncronos do `ControlBus` (`command:completed`, `command:failed`, `command:expired`, `command:dropped`, `bot:subscribed`, `bot:unsubscribed`) nunca são transmitidos para clientes WebSocket.
- **P1-3. `dispatchAndBroadcast` transmite `command_dispatched` mesmo em falha** (`src/control/api.ts:337-346`, `apps/dashboard/app.js:379-384`): `broadcast` ocorre mesmo quando `result.ok === false`, e o dashboard limpa `pending` sem checar `result.ok`.
- **P1-4. `URIError` não tratado em `GET /bots/:id`** (`src/control/api.ts:403-408`): `decodeURIComponent(rawId)` sem `try/catch` gera erro 500 em vez de `400 Bad Request` para URLs malformadas (`%E0%A4%A`).
- **P1-5. Fail-open padrão em `isRequestAuthorized` / `createControlApi`** (`src/control/api.ts:174-188`): assume `allowUnauthenticated ?? true` se chamado diretamente sem `startControlServer`.
- **P1-6. Exposição de token na URL (`?token=`) e ausência de TLS/validação de `Origin` no WS** (`apps/dashboard/app.js:230-232`, `src/control/server.ts:159-162, 178-203`, `src/control/api.ts:130, 149-155`): token trafega em query string (vaza em histórico/logs) e em texto claro sem TLS; CORS padrão é `*` e `/ws` não valida `Origin` (risco de CSWSH).
- **P1-7. Contadores não-atômicos e exceções em listeners no `ControlBus`** (`src/control/bus.ts:428-463, 764-804, 835-847`): `publish()` incrementa `counters.published` e grava em `correlations` *antes* de lançar `QueueFullError`; listeners sem `try/catch` em `updateCorrelation`/`emitTelemetry` abortam `drainBot` no meio, travando comandos em `"dispatched"`.
- **P1-8. Corridas assíncronas em `startControlServer`** (`src/control/server.ts:208-218, 239-252, 264-271`): `ws.subscribe("fleet")` ocorre antes de `await buildWelcomePayload(...)` (permitindo `bot_update` antes de `welcome`); `snapshotTimer` usa `setInterval(async ...)` sem `try/catch`, sem lock de sobreposição e sem nulificar `serverRef` antes do `await listBots()` no `stop()`.
- **P1-9. `targetOf` rejeita `set_squad_target` quando `squad` está apenas em `payload`** (`src/control/hive.ts:47-56, 66-69, 170-172`).

### Behavior & PvP
- **P1-10. Propagação de `NaN`/`Infinity` em `target.ts`, `assist.ts`, `combo.ts` e `predict.ts`**:
  - `src/pvp/target.ts:243-295, 401-409`: `isolation`, `focus` ou `computeRawThreat` com `NaN` corrompem `scoreTarget` e quebram a histerese (`current.score >= threshold` vira `false`).
  - `src/behavior/assist.ts:154-204, 227-232, 266-272`: `threatScore`, `damageToSelf`, `damageToLeader` ou `distance` `NaN` quebram ordenação e histerese.
  - `src/pvp/combo.ts:245-263, 318-514`: `resolveConfig` não checa `Number.isFinite` (`pressureDecay = NaN` corrompe `state.pressure` permanentemente); `ComboTarget` sem `id` mantém `attackCooldown`/`combo`/`pendingCrit` ao trocar de alvo.
  - `src/pvp/predict.ts:123-128, 161-213, 243-295`: `clampNumber`, `normalizeYaw`, `computeLeadTicks` e `predictPosition` propagam `NaN`; `leadTicks = Infinity` com `maxLeadTicks = Infinity` causa loop infinito (`:275`).
- **P1-11. Transição `ASSIST` → `ENGAGE` bloqueada por histerese do alvo anterior** (`src/behavior/assist.ts:310, 424-456`): se `prevState.targetId` já está preenchido (ex.: em `ASSIST`), `resolveEngageTarget` pula o retorno imediato e segura o alvo antigo por até `minTargetHoldMs` (1500ms).
- **P1-12. Corrupção de estado de atacantes em `src/behavior/perception.ts`** (`:388-450, 542, 552-624`):
  - `recordEntityHurt` não filtra `isParty`/`leaderUsername`, permitindo que fogo amigo marque aliados como `isHostile: true` (`:542`).
  - Quando `health_delta` infere um atacante antes de `entityHurt` chegar (`:403-429`), o atacante errado inferido não é removido da lista `state.attackers`.
  - `state.attackers` e `state.lastDamage` não são limpos quando `bot.health <= 0`, persistindo após respawn.
- **P1-13. Bugs no `PvpBrain`** (`src/pvp/brain.ts:272-275, 361-392`):
  - `ComboDecision` (`sprint`, `jump`) nunca é aplicado via `setControlState`.
  - Estado `DEAD` (`health <= 0`) não chama `this.selector.reset()` nem limpa `this.previousSlots`.
  - Modo `fallback` só chama `this.lookAt(aimPoint)` no tick de ataque (deixando de mirar em 9 de cada 10 ticks).

### Integração Worker, Legado & Rede
- **P1-14. Rejeições não tratadas em `events/bypass-antibot.ts:84-106`**: `setTimeout` chama `bot.clickWindow` e `bot.closeWindow` sem `await`/`.catch()` e sem checar se o bot/janela ainda estão abertos.
- **P1-15. Bugs no sistema de sopa (`events/health.ts`, `src/worker/runner.ts`, `utils/refil.ts`, `utils/dropBowl.ts`, `utils/craft-item.ts`, `utils/recraft.ts`)**:
  - `slot.slot > 36` (`events/health.ts:13`, `runner.ts:395`) pula o slot 0 da hotbar (índice `36`).
  - `utils/refil.ts:7-23` pega sopas da própria hotbar (`>= 36`) e move para `quickBarStart + id + 1`, sobrescrevendo/embaralhando a hotbar.
  - `events/health.ts:6` usa `let refilling = false` em escopo de módulo (compartilhado entre bots).
  - `utils/dropBowl.ts:7` usa ID numérico da 1.8 (`slot.type === 281`) em vez de `slot.name === "bowl"`, falhando em versões novas (ex.: `controller.ts:28` usa `1.21.4`).
  - `utils/craft-item.ts:12` engole erros em `catch (err) {}` vazio e `utils/recraft.ts:5` crafta apenas `1` sopa.
- **P1-16. Contratos incompatíveis entre `src/core/proxy-file.ts` e `src/net/proxy-health.ts`**: `ProxyEndpoint` difere (`raw` vs `id`) e `parseProxyLine` diverge no suporte a URLs `socks5://` e linhas `host:port:user`.
- **P1-17. Timers anônimos não limpos no teardown** (`src/worker/runner.ts:358-362, 408-415, 442-446`, `controller.ts:137-141`): `setTimeout` não armazenados permanecem ativos até expirar após `detachBot()`/`stop()`.

### Deploy, Infra & Ferramentas
- **P1-18. `deploy/provision.sh` quebrado em instalação limpa**:
  - `detect_compose_file()` (`:191-196`) procura compose apenas na raiz do repo, ignorando `deploy/docker-compose.yml`, gerando unit systemd inválida (`:202`) e pulando o start (`:245-248`).
  - Não cria `proxies.txt` antes do `docker compose up -d --build` (`:252`), falhando no bind mount `create_host_path: false` (`docker-compose.yml:70-76`).
  - Template `.env` (`:171-172`) usa `MUSH_HOST`/`MUSH_PORT` em vez de `MC_HOST`/`MC_PORT` (`src/core/config.ts:97-98`).
  - Executa `curl -fsSL https://bun.sh/install | bash` sem verificação de checksum (`:128, 130`).
- **P1-19. Terraform expõe SSH para `0.0.0.0/0` por padrão** (`deploy/terraform/hetzner/variables.tf:37-41`, `deploy/terraform/oracle/variables.tf:64-67`).
- **P1-20. Healthcheck falso-positivo no container `worker` + crash-loop** (`deploy/entrypoint.sh:34-43`, `deploy/docker-compose.yml:21, 62-66`, `index.ts:55-56, 121-125`): `worker` só checa zumbi em `/proc` e cai silenciosamente para PID `1` (`tini`) em caso de erro; `restart: always` + `process.exit(1)` quando Mongo falha ou não há contas gera loop infinito de reinícios.
- **P1-21. Permissão de `/app/logs` com `USER bun`** (`deploy/Dockerfile:44-47`, `deploy/docker-compose.yml:30-31, 69`, `deploy/entrypoint.sh:49`): se o volume `logs` for criado como `root`, `mkdir -p "$LOG_DIR"` falha com `EACCES` sob `set -eu`.
- **P1-22. `test_proxies.ts` vaza credenciais em stdout e quebra com `kicked` não-string** (`test_proxies.ts:10-26, 46, 60-62`): imprime `user:pass` nos logs, sobrescreve `proxies.txt` in-place, fixa IP do Mush em vez de `loadConfig()`, e chama `reason.includes(...)` sem checar `typeof reason === "string"`.

---

## 4. P2 — Médios / Baixos

1. **`CONTROL_CORS_ORIGIN` de `.env.example:50` nunca é lido** (`src/control/server.ts:155`, `src/core/config.ts`): `DEFAULT_CORS_ORIGIN = "*"` é sempre usado.
2. **Conflito de porta `8787` no `docker-compose.yml --profile split`** (`deploy/docker-compose.yml:44-45, 65-66`): serviços `hive` e `worker` publicam ambos `8787:8787`.
3. **Hetzner `terraform.tfvars.example:8` sugere `dashboard_port = 3000`** em vez de `8787`.
4. **Camada `node_modules` duplicada no `deploy/Dockerfile:37-45`**: `RUN chown -R bun:bun /app` após `COPY` duplica o tamanho da imagem (preferir `COPY --chown=bun:bun`).
5. **Systemd unit sem aspas em `${compose_path}` e root SSH ativo no Hetzner** (`deploy/provision.sh:216-218`, `deploy/terraform/hetzner/main.tf:47, 50-56`).
6. **`out/` (saída de `tools/net-bench.ts`) ausente de `.gitignore` e `.dockerignore`**.
7. **Sem limite de tamanho de body/frame** em `POST /commands` e `/ws` (`src/control/api.ts:419, 467-478`).
8. **`say` descarta `input["message"]` top-level após validação** (`src/control/api.ts:247-252, 264-266`) e dashboard `follow` envia payload vazio quando `#target` e `bot.target` estão vazios (`apps/dashboard/app.js:435-460`).
9. **Colisão de nomes e schemas entre módulos táticos**:
   - `PerceptionSnapshot` exportado com schemas incompatíveis em `src/behavior/perception.ts:168` e `src/behavior/assist.ts:39`.
   - `ComboPlanner` (`src/pvp/brain.ts:103`) vs `ComboEngine` (`src/pvp/combo.ts:290`) incompatíveis.
   - `SquadEvent` (`src/behavior/squad.ts:91-124`) diverge de `src/control/types.ts:38-53` e não usa `surround.ts`.
   - `candidateFromPerception` (`src/pvp/target.ts:488`) fixa `threatMemoryMs = 5000` e não preenche `damageToLeader`/`lookingAtLeader`.
   - `predictAim` (`src/pvp/predict.ts:346-356`) aplica gravidade ao olho do atacante mesmo com `onGround: true`.
   - `applySeparation` (`src/behavior/follow.ts:328-338`) não protege contra `NaN` em posição de aliado.
10. **Fidelidade do `test/pvp/sim.ts`**:
    - `Math.max(1, Math.round(20 / cps))` (`:420-421`) colapsa 15 CPS e 18 CPS para 20 CPS (1 tick).
    - `SimCombatController` não exercita `PvpBrain`, `TargetSelector` nem `ComboEngine`, e passa todos os `livingAllies` para `assignSurroundSlots` em volta do próprio alvo (`:261-277`).
11. **Pequenos bugs em runtime legado/runner**: `bot.swordpvp` sem optional chaining em `BotRunner.handleCommand` (`src/worker/runner.ts:133, 138`); `events/message.ts:80-81` pode enviar `/party aceitar undefined`; `bot-create.ts:68-73` emite `"stopped"` para bots ainda não iniciados durante warmup.
12. **Lacunas de teste**: faltam testes de `NaN`/`Infinity` em `surround`/`predict`/`target`/`assist`/`combo`/`follow`; testes de integração `Hive` real ↔ dashboard; testes do `test_proxies.ts` e `deploy/entrypoint.sh`.

---

## 5. Checklist Prioritário de Correção

1. **[P0]** Corrigir imediatamente os 2 erros de `tsc` (`src/control/api.ts:6`, `test/worker/runner.test.ts:128`) e o `TypeError` em `src/behavior/assist-adapter.ts:78` + `ReferenceError: fleet is not defined` em `index.ts`/testes.
2. **[P0]** Integrar `src/worker/runner.ts` com `perception` + `assist-adapter` + `follow` + `PvpBrain` + `LeaderTracker` + `ProxyPool`, e conectar `TelemetryCollector` no `Hive`.
3. **[P0]** Unificar contratos de comando (`types.ts` ↔ `api.ts` ↔ `hive.ts` ↔ `runner.ts`) e implementar IPC de `command_ack` dos workers de volta para `hive.bus.ack()`.
4. **[P0]** Adicionar guards `Number.isFinite` em `surround.ts`, `predict.ts`, `target.ts`, `assist.ts`, `combo.ts` e `follow.ts`.
5. **[P0]** Corrigir bypass de auth por substring no chat legado (`events/message.ts`, `controller.ts`, `utils/verify-user.ts`) e atualizar `.gitignore` (Terraform/chaves/`.env.*`).
6. **[P1]** Corrigir leaks (`ControlBus.correlations`/`queues`, socket SOCKS5 com `alive()`, `markOnline` no `shutdown()`), bugs de sopa (`refil.ts`, `dropBowl.ts`, `slot >= 36`) e scripts de deploy (`provision.sh`, `entrypoint.sh`, Terraform `allowed_ssh_cidrs`).
