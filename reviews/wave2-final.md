# Review Final (Wave 2/3) — Veredito de Merge

> **Data:** 2026-12-12  
> **Escopo:** Loadtest workflow/scripts (`.github/workflows/loadtest.yml`, `scripts/loadtest.ts`, `deploy/loadtest.md`), qualificação de proxies (`tools/proxy-qualify.ts`), integração tática (`src/worker/tactics.ts`, `leader.ts`, `runner.ts`, `src/behavior/coordinator.ts`, `assist-adapter.ts`), PvP (`src/pvp/*`, `test/pvp/sim.ts`), Control Plane & Fleet (`src/control/fleet.ts`, `hive.ts`, `api.ts`, `server.ts`, `bus.ts`, `telemetry.ts`), Deploy/Infra (`deploy/*`, `test_proxies.ts`), Testes e Segurança/ToS.  
> **Regra:** Nenhum arquivo de código foi editado durante esta revisão.

---

## 1. Veredito de Merge

### **VEREDITO: BLOQUEADO (NÃO APROVADO PARA MERGE EM PRODUÇÃO)**

**Por quê:**  
A Wave 3 corrigiu o build e os testes (`bunx tsc --noEmit` limpo, `352/352` testes passando, `sim.ts` em `90%` no 5v5 contra `vanilla-with-stew`) e fechou vários P0s da revisão anterior (`surround.ts`/`predict.ts`/`assist.ts` contra `NaN`/`Infinity`, `HiveCommandAdapter.subscribe()`, `decodeURIComponent` 400, checagem de `Origin` no WS, `docker-compose.yml` em `127.0.0.1`, `.gitignore` para `.env`/`proxies.txt`).

Contudo, **permanecem 4 bloqueadores P0** (segurança de chat legado, script `test_proxies.ts` apontando direto para o Mush com risco destrutivo, colisão de proxies entre workers e ausência de ACK real de comandos no supervisor) além de **P1s críticos** em integração tática (`runner.ts` ↔ `tactics.ts`/`leader.ts`/`coordinator.ts`), `src/control/fleet.ts` (sem wiring no `index.ts` + race em `listBots()`), `ToS` em `scripts/loadtest.ts`, `SSH 0.0.0.0/0` no Terraform e vazamentos no `ControlBus` / `runner.ts` / `index.ts`.

---

## 2. Verificações Executadas

| Verificação | Comando | Resultado | Detalhes observados |
|---|---|---|---|
| Typecheck | `bunx tsc --noEmit` | **PASS (exit 0)** | 0 erros em todo o repositório. |
| Suíte de testes | `bun test` | **PASS (exit 0)** | **352 pass / 0 fail** (2562 `expect()`) em 29 arquivos (`2.62s`). Subconjuntos revalidados: `test/control` + `test/dashboard` + `test/e2e` (`63/63`), `test/scripts/loadtest.test.ts` + `test/proxy-qualify.test.ts` (`25/25`). |
| Simulação PvP | `bun run test/pvp/sim.ts` | **PASS (exit 0)** | `tactical-pvp-ai` vs `vanilla-raw-swordpvp`: **100%** (1v1, 2v2, 5v5). `tactical-pvp-ai` vs `vanilla-with-stew`: **65.0%** (1v1), **80.0%** (2v2), **90.0%** (5v5), `hitRate` ~88.3–88.6%. |

---

## 3. Achados P0 — Bloqueadores de Merge

### P0-1. Bypass de autenticação por substring no chat legado
- **Locais:** `events/message.ts:15-27`, `utils/verify-user.ts:3-5`, `controller.ts:115-142`, `src/worker/runner.ts:444-473`.
- **Causa:** `verifyUserPermmited(message)` checa `permmited.some((p) => message.includes(p))` na mensagem bruta inteira em vez de validar o remetente, e `events/message.ts:15-25` executa `/register` e `/login` antes da checagem. No fluxo ativo (`controller.ts:115-142`, `runner.ts:444-473`), gatilhos de `"/login"`, `"/register"`, `"/mudarsenha"` e `"aceitar"` usam `.includes()` na mensagem `"message"` sem verificar remetente/sistema.
- **Impacto:** Qualquer jogador pode forjar comandos de chat ou induzir spam de `/login` / `/party aceitar`.

### P0-2. `test_proxies.ts` na raiz aponta para o IP do Mush, sobrescreve `proxies.txt` e trava sem timeout
- **Locais:** `test_proxies.ts:9-14, 25, 40, 60, 93`.
- **Causa:** Hardcoda `131.196.198.49:25568` (Mush) em vez de usar `loadConfig()` ou alvo de teste seguro; sobrescreve `proxies.txt` in-place com `fs.writeFileSync`; não possui timeout por proxy em `run()` (socket pendurado trava o script); chama `reason.includes(...)` sem checar `typeof reason === "string"`.
- **Impacto:** Violação de ToS/segurança ao rodar acidentalmente contra produção, perda destrutiva da lista de proxies e crash/hang.

### P0-3. Colisão de IPs de proxy entre processos workers
- **Locais:** `index.ts:362`, `bot-create.ts:18-19`, `src/core/proxy-file.ts:76-105`.
- **Causa:** Cada processo worker spawnado por `index.ts` instancia seu próprio `StickyProxyAssigner` em memória carregando o mesmo `proxies.txt`, usando `hashString(nick) % proxies.length`.
- **Impacto:** Dois workers distintos podem atribuir o mesmo IP SOCKS5 a bots simultâneos, quebrando a regra 1 IP ↔ 1 bot.

### P0-4. Supervisor (`index.ts` / `bot-create.ts`) não envia ACK real de comandos ao `ControlBus`
- **Locais:** `index.ts:165-177`, `bot-create.ts:52-61`, `src/control/bus.ts:891-909`.
- **Causa:** `hive.registerBot` envia `{ type, payload }` via `proc?.send(...)` sem `command.id`/`correlationId` e retorna de forma síncrona, fazendo `ControlBus.drainBot` marcar o comando como `completed` no momento do `proc.send()` (mesmo se o bot falhar ou ignorar o comando). `hive.bus.ack` não é chamado em nenhum ponto do runtime.
- **Impacto:** Telemetria de execução de comandos no Control Plane/Dashboard é falsa-positiva.

---

## 4. Achados P1 — Altos (Segurança/ToS, Integração, Corridas & Vazamentos)

### Loadtest, Segurança & ToS
- **P1-1. Ausência de blocklist/opt-in de alvo ToS em `scripts/loadtest.ts` e `.github/workflows/loadtest.yml`**: embora `scripts/loadtest.ts:114` tenha default seguro `MC_HOST="127.0.0.1"`, nem `loadtest.yml:17` (`inputs.host`) nem `parseLoadtestOptions` bloqueiam `131.196.198.49`, `*.mush.com.br` ou IPs públicos externos sem opt-in explícito (como já fazem `tools/net-bench.ts` e `tools/tor-probe.ts`).
- **P1-2. Terraform abre SSH (`22`) para `0.0.0.0/0` por padrão**: `deploy/terraform/hetzner/variables.tf:37-41` (`["0.0.0.0/0", "::/0"]`) e `deploy/terraform/oracle/variables.tf:64-67` (`["0.0.0.0/0"]`).
- **P1-3. `deploy/provision.sh` com template de env errado e `curl | bash` sem checksum**: linhas `171-172` geram `MUSH_HOST`/`MUSH_PORT` (ignorados por `src/core/config.ts`, que lê `MC_HOST`/`MC_PORT`), e linhas `128, 130` executam `curl -fsSL https://bun.sh/install | bash` sem verificação.

### Integração Tática & Runner
- **P1-4. Módulos Wave 2/3 desconectados de `runner.ts` / `tactics.ts`**: `LeaderTracker` (`src/worker/leader.ts`), `SquadCoordinator` (`src/behavior/coordinator.ts`), `adaptPerceptionForAssist` (`src/behavior/assist-adapter.ts`), `AssistController` (`src/behavior/assist.ts`) e `ComboEngine` (`src/pvp/combo.ts`) não são importados em `src/worker/runner.ts` nem em `src/worker/tactics.ts`. `TacticsController.setFocusTarget()` (`:212-215`) e `setLeader()` (`:201-209`) não têm chamadores, então `"ASSIST"` nunca é emitido em runtime.
- **P1-5. Vazamento de timers/listeners no evento `end` do `BotRunner`**: `src/worker/runner.ts:240-244` limpa `this.bot = undefined` e agenda reconexão sem chamar `this.teardownTactics()`, mantendo `FollowBehavior` `setInterval` e listeners ativos no bot morto.
- **P1-6. Conflito entre `BotRunner.handleCommand` e `TacticsController`**: `src/worker/runner.ts:129-176` altera `pathfinder.setGoal` e `swordpvp` sem atualizar `this.tactics`; quando `AUTO_FOLLOW`/`AUTO_PVP` está ativo, `TacticsController.handlePhysicsTick` (`src/worker/tactics.ts:238-263`) sobrescreve os goals no tick seguinte.
- **P1-7. Túnel SOCKS5 sem checagem `alive()`**: `src/worker/runner.ts:207, 262-292` permite que callback tardio de `SocksClient.createConnection` vaze socket ou marque proxy ruim em geração obsoleta.
- **P1-8. Vazamento de `online: true` no shutdown do `index.ts`**: `index.ts:299-323, 389-420` fecha o `MongoClient` sem aguardar `markOnline(nick, false)` pendentes.

### PvP & Behavior
- **P1-9. `PvpBrain` com estado sujo no respawn, `ComboDecision` ignorado e mira fallback sem clamp**: `src/pvp/brain.ts:334-337` não reseta `selector`, `previousSlots` nem `forcedTargetId` no estado `DEAD`; `:430-464` ignora `combo.sprint` e `combo.jump`; `:454, 561-572` usa `lookAt` bruto no modo fallback, ignorando `aimNoise` e `maxYawDelta`/`maxPitchDelta` de `predictAim`.
- **P1-10. `NaN` remanescente em `target.ts` e `combo.ts`**:
  - `src/pvp/target.ts:197, 236, 257-294`: `threat.explicit = NaN`, `candidate.isolation = NaN`, `health = NaN` e pesos `NaN` ainda propagam para `scoreTarget` e quebram histerese.
  - `src/pvp/combo.ts:237-263, 318-367`: falta `Number.isFinite` em `clamp01`, `resolveConfig` (`pressureDecay = NaN` corrompe `state.pressure`) e `computeAim`.
- **P1-11. Fogo amigo e sujeira pós-morte em `perception.ts`**: `src/behavior/perception.ts:465-516, 534-599, 693` não filtra `isParty`/`leaderUsername` em `recordEntityHurt`/`recordAllyHurt` (aliado vira `isHostile: true`), e `state.attackers`/`damagedAllies`/`lastDamage` não são limpos quando `bot.health <= 0`.
- **P1-12. Bugs no sistema de sopa**: `src/worker/runner.ts:421` (`item.slot > 36` pula slot `36`), `utils/refil.ts:7-23` (move sopas já na hotbar para `quickBarStart + id + 1`).

### Control Plane & Fleet
- **P1-13. `index.ts` não conecta `onLaunchBot` / `onStopAll` ao `createHive()`**: `index.ts:148-154` omite os callbacks, tornando `POST /fleet/ramp` e `POST /fleet/canary` (`src/control/fleet.ts`) no-ops sobre workers reais.
- **P1-14. Corridas e rejeições não tratadas em `src/control/fleet.ts`**: `ramp()`/`:395-423` e `canary()`/`:437-469` capturam `expectedGen` *após* `await deps.telemetry.listBots()` (`:358`), permitindo que chamadas concorrentes com `stopAll()` adotem geração nova e agendem timers obsoletos; `void launchStep(...)` (`:375`) engole rejeições e falha no passo 0 deixa `status` preso em `"ramping"`/`"canary"`.
- **P1-15. Contratos divergentes e `TelemetryCollector` desconectado**: `TelemetryCollector` (`src/control/telemetry.ts:362-625`) continua incompatível com `TelemetrySource` (`hive.ts:20, 400, 419` usa `createInMemoryTelemetry()`); `api.ts` (`KNOWN_COMMAND_TYPES`, 19 tipos) continua aceitando 10 tipos rejeitados por `hive.ts:91-205`, enquanto `runner.ts:129-176` só implementa 4 (`FOLLOW`, `ATTACK`/`ATACAR`, `STOP`, `REGROUP`).
- **P1-16. Vazamento de memória e listeners sem `try/catch` no `ControlBus`**: `src/control/bus.ts:333-337, 398-409, 962-974` mantém `correlations`, `commandIndex` e `queues` sem eviction/TTL, e não protege `updateCorrelation`/`emitTelemetry` contra exceções de listeners.
- **P1-17. Fail-open padrão em `isRequestAuthorized`**: `src/control/api.ts:442` ainda retorna `options?.allowUnauthenticated ?? true` (mitigado quando chamado via `server.ts`, mas inseguro em uso direto).

---

## 5. Achados P2 — Médios / Baixos

1. **Workflow `.github/workflows/loadtest.yml`**: actions terceiras com tags mutáveis (`@v4`, `@v3`, `@v6` nas linhas `78, 87, 90, 97, 119`) em vez de commit SHA; falta cleanup de tags GHCR `loadtest-<run_id>`; `docker run --network host` (`:140`) sem limites `--memory`/`--cpus`.
2. **`scripts/loadtest.ts`**: `DURATION_MS`/`DURATION_SECONDS` (`:126-131`) sem teto máximo no CLI; `SIGINT`/`SIGTERM` (`:252-254, 278-286`) aguarda o `sleep()` atual (até 60s de warmup) antes de chamar `runner.stop()`.
3. **`tools/proxy-qualify.ts`**: `inflight` (`:685-702`) compartilha o `AbortSignal` do primeiro chamador; sinal já abortado antes de `fetchSnapshot` (`:716-719`) cai no `timeoutSignal` e executa a requisição; URLs customizadas (`--ip-api-url`/`--proxycheck-url`) sem validação de esquema; `proxyCheckKey` em query string pode aparecer em `snapshot.error` se `fetchImpl` incluir a URL na exceção.
4. **Infra/Deploy**: `.gitignore` ainda não ignora `*.tfstate`, `.terraform/`, `terraform.tfvars`, `*.pem`; `deploy/entrypoint.sh:42` retorna exit `0` no healthcheck do `worker` se `/proc/1/task/1/children` estiver vazio (`pid = '1'`); `deploy/docker-compose.yml` tem colisão de porta `8787` no `--profile split` e serviço `redis` sem `no-new-privileges`/auth.
5. **Control Plane**: `src/control/fleet.ts:336-350` mantém `status: "canary"` após conclusão; `setTimeout` (`:376`) pode sofrer overflow de 32 bits se `i * staggerMs > 2_147_483_647`; `api.ts:647-659` transmite `command_dispatched` mesmo quando `result.ok === false`; `server.ts:374-387` (`snapshotTimer`) sem `try/catch`/lock de sobreposição; `hive.ts:241-267` (`queueMicrotask` sem `try/catch`).
6. **Táticas/PvP/Legado**: `TacticsController` (`src/worker/tactics.ts:161, 291, 327`) anexa listener no construtor antes de `start()`, chama `resumeFollow()` para bot morto ao perder ameaça em `retaliate`, e faz lookup case-sensitive em `bot.players`; `ComboEngine` (`src/pvp/combo.ts:290`) e `ComboPlanner` (`src/pvp/brain.ts:104`) seguem incompatíveis; `utils/dropBowl.ts:7` usa ID numérico da 1.8 (`281`).

---

## 6. Evolução Wave 2 → Wave 3

| Item da Wave 2 | Situação na Wave 3 |
|---|---|
| `tsc --noEmit` (2 erros) e `bun test` (9 falhas) | **CORRIGIDO** (`0` erros de `tsc`; `352/352` testes passando) |
| `surround.ts` / `predict.ts` / `assist.ts` `NaN`/`Infinity` | **CORRIGIDO** (`target.ts` parcial; `combo.ts` pendente) |
| `HiveCommandAdapter.subscribe()` e `decodeURIComponent` 400 | **CORRIGIDO** |
| Checagem de `Origin` no `/ws` | **CORRIGIDO** |
| `.gitignore` (`.env`, `proxies.txt`) e `compose` em `127.0.0.1` | **CORRIGIDO** (falta Terraform state/vars no `.gitignore`) |
| `sim.ts` performance 5v5 | **MELHORADO** (`90%` vs `vanilla-with-stew`) |
| Auth chat legado, `test_proxies.ts`, colisão de proxy, ACK real no `index.ts` | **ABERTOS (P0)** |
| `runner.ts` ↔ `leader`/`coordinator`/`assist`/`combo`, `fleet.ts` ↔ `index.ts`, Terraform SSH `0.0.0.0/0` | **ABERTOS (P1)** |

---

## 7. Checklist Mínimo para Liberar o Merge

1. **[P0]** Corrigir `utils/verify-user.ts`, `events/message.ts`, `controller.ts` e `runner.ts` para validar remetente exato nos comandos/gatilhos de chat (eliminar bypass por substring).
2. **[P0]** Remover ou neutralizar `test_proxies.ts` (remover IP do Mush hardcoded, não sobrescrever `proxies.txt`, adicionar timeout).
3. **[P0]** Particionar proxies no supervisor (`index.ts` → `bot-create.ts`) por índice/range de worker para eliminar colisões entre processos.
4. **[P0]** Implementar envio de ACK real por `correlationId` do worker para `hive.bus.ack()` no `index.ts`.
5. **[P1]** Adicionar guard de ToS/alvo em `scripts/loadtest.ts` (bloquear Mush e exigir opt-in para hosts não-locais), fechar `allowed_ssh_cidrs` no Terraform e corrigir `MUSH_HOST`/`MC_HOST` no `provision.sh`.
6. **[P1]** Ligar `onLaunchBot`/`onStopAll` em `index.ts`, corrigir a corrida de `listBots()` em `fleet.ts` e chamar `teardownTactics()` no evento `end` de `runner.ts`.
