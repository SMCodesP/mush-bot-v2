# Review — Infra de rede, control plane e deploy

> **Escopo:** `src/net/**`, `src/control/**`, `deploy/**`, `tools/**`, mais os pontos de
> integração em `src/core/**`, `src/worker/**`, `index.ts` e `bot-create.ts` que tocam
> concorrência, sockets, timeouts, validação, segredos, erros, tipagem e testes.
> **Snapshot:** worktree não commitado sobre `7cdaebb`, lido em 2026-12-12 ~13:58.
> Vários arquivos foram reescritos por outros agentes durante a revisão; os achados
> abaixo foram reconferidos no estado final. **Nada foi editado.**
>
> **Comandos executados**
> - `bunx tsc --noEmit` → **exit 0** (limpo no estado final; durante a revisão chegou a
>   acusar 17 erros em `src/worker/runner.ts`, `test/net-bench.test.ts`, `controller.ts`,
>   `apps/dashboard/mock-server.ts` e `test_proxies.ts`, corrigidos em paralelo).
> - `bun test` → **182 pass / 0 fail** (15 arquivos).
>
> Complementa `reviews/security.md` (segredos históricos e auth do control plane). Aqui o
> foco é o que **não** está coberto lá: integração real, concorrência, sockets, timeouts,
> validação, erros e testes.

---

## 0. Sumário executivo

O código novo de rede (`ProxyPool`/`ProxyHealthMonitor`) e as ferramentas (`net-bench`,
`tor-probe`) são sólidos: bijeção 1 bot ↔ 1 proxy, backoff com jitter, timeouts por fase,
concorrência limitada e testes determinísticos. O supervisor (`index.ts`) também evoluiu
muito: lê env, supervisiona workers, tem backoff e shutdown gracioso.

O que ainda impede operar 50 bots com segurança:

| # | Achado | Severidade |
|---|--------|------------|
| 1 | Control plane sobe **sem autenticação** por padrão, e o token documentado (`CONTROL_TOKEN`) não é o token lido pelo servidor (`CONTROL_API_TOKEN`/`API_TOKEN`) | **P0** |
| 2 | Control plane **não está ligado à frota**: API usa `dispatch`, bus expõe `publish`; enums divergem (minúsculo vs MAIÚSCULO); três tipos `TelemetryEvent`; default “aceita tudo” devolve `ok:true` sem mover bot | **P0** |
| 3 | Credenciais de proxy vazam em IPC/logs (`proxy.raw = host:port:user:pass`) a cada conexão/erro/snapshot | **P0** |
| 4 | Contas podem ser reivindicadas em duplicidade (restart/crash/scale): seleção não atômica + `online` só é marcado após `spawn` | **P0** |
| 5 | Túnel SOCKS5 sem timeout e bot não é destruído em `error`/`kicked`; `checkTimeoutInterval: 0` → socket pendurado, FD acumulando e storm de reconexão | **P0** |
| 6 | Comandos antigos ficam na fila após `unsubscribe` e são executados no próximo subscribe (ordem obsoleta) | P1 |
| 7 | Correlation map do bus cresce sem limite; `waitForCorrelation` tem corrida; listener de telemetria que lança quebra um `publish` no meio | P1 |
| 8 | `provision.sh` procura compose na raiz, mas o arquivo está em `deploy/` → stack nunca sobe e a unit systemd aponta para caminho inexistente | P1 |
| 9 | Terraform abre SSH para `0.0.0.0/0` por padrão e não ignora `*.tfstate`/`terraform.tfvars` no git | P1 |
| 10 | Sem testes do `BotRunner`, de `src/core/**` e da integração `ControlBus` ↔ API/servidor | P1 |

---

## 1. P0 — bloqueiam operação segura

### P0-1. Control plane fail-open + token documentado errado
- **Arquivo:linha:** `src/control/server.ts:102,113-114`; `src/control/api.ts:174-188`;
  `src/core/config.ts:124`; `.env.example:43`.
- **Impacto:** `authToken = options.authToken ?? resolveAuthTokenFromEnv()` e
  `allowUnauthenticated = options.allowUnauthenticated ?? !authToken`. Sem token, a API
  **desliga autenticação silenciosamente**, incluindo `POST /commands` e WS `/ws`.
  Pior: `resolveAuthTokenFromEnv()` lê `CONTROL_API_TOKEN`/`API_TOKEN`
  (`server.ts:102`), mas `config.ts:124` e `.env.example:43` ensinam `CONTROL_TOKEN`.
  Quem segue a documentação sobe uma frota controlável por qualquer cliente que alcance
  a porta. O compose publica em `127.0.0.1` por padrão, mas `CONTROL_BIND=0.0.0.0`
  (`docker-compose.yml:43-44`) é uma opção documentada e vira exposição total.
- **Correção:** (1) escolher **um** nome (`CONTROL_TOKEN`), lendo-o em `server.ts` e em
  `config.ts`; (2) falhar fechado: se `authToken` ausente e bind não for loopback,
  recusar start com erro explícito; (3) exigir token também no upgrade WS; (4) teste
  cobrindo `CONTROL_TOKEN` → 401 sem header. Enquanto o `.env.example` não for corrigido,
  o deploy padrão nasce aberto.

### P0-2. Control plane não está conectado à frota (contratos incompatíveis)
- **Arquivo:linha:** `src/control/api.ts:97-100` e `:47-65`; `src/control/types.ts:1-11`;
  `src/control/bus.ts:403`;
  `src/control/server.ts:89-99,116-117`; `src/control/types.ts:129` vs
  `src/control/telemetry.ts:58` vs `src/control/api.ts:28`; `src/control/server.ts:247-249`.
- **Impacto:** a API chama `bus.dispatch(command)` com tipos minúsculos (`follow`,
  `attack`, `say`…) e `ValidationResult { ok, error, details }`. O `ControlBus` expõe
  `publish(input)` com tipos maiúsculos (`FOLLOW`, `ATTACK`…), `ValidationResult { ok, errors }`
  e `PublishResult`. **Não existe adapter** — `new ControlBus()` não é atribuível a
  `CommandBus`. Como `startControlServer` cai em `createInMemoryCommandBus()`, que
  responde `ok:true` para qualquer comando, o painel mostra “aceito” e **nenhum bot se
  move**. Além disso, `TelemetryEvent` existe três vezes com formatos diferentes, então
  eventos de telemetria reais não tipam no API.
- **Correção:** criar `ControlBusAdapter` (mapear lower→upper, target `botId/botIds/squad/all`
  → `CommandTarget`, `dispatch` → `publish`, converter erros em `CommandResult`), injetá-lo
  no `startControlServer` e no processo `hive`; unificar `TelemetryEvent` em
  `src/control/types.ts` e importar de lá; remover o fallback “aceita tudo” fora de teste
  ou fazê-lo lançar `not_wired`; adicionar teste de integração ControlBus→API→WS.

### P0-3. Credenciais de proxy em IPC/logs
- **Arquivo:linha:** `src/worker/runner.ts:93,134,144,193,253`; `index.ts:147,169`.
- **Impacto:** `ProxyEndpoint.raw` é `host:port:user:pass`. O runner envia esse valor em
  `snapshot()`, `connecting`, `spawned`, `proxy_error` e `proxy_bad`; `index.ts` loga
  `proxy ${message.proxy}`. Resultado: usuário/senha dos 52 SOCKS5 aparecem em stdout,
  `docker logs`, journald e qualquer coletor — inclusive em nível `info` a cada spawn.
- **Correção:** expor apenas `host:port`/`label` e nunca serializar `raw`; sanitizar logs
  no supervisor. **Positivo:** `proxies.txt` já entrou no `.gitignore` e no
  `.dockerignore`, então imagens novas não o carregam — mas o arquivo continua no
  histórico do git, logo a rotação das credenciais segue obrigatória
  (ver `reviews/security.md`).

### P0-4. Reivindicação de conta não atômica → login duplicado / kick em cascata
- **Arquivo:linha:** `index.ts:55-64` (find `online != true`), `:95-101` (`markOnline`),
  `:144-147` (marca `online:true` só no evento `spawned`); `deploy/docker-compose.yml:68-69`.
- **Impacto:** a seleção lê contas e só marca `online` **depois** de o bot entrar. Duas
  execuções (restart do container, segundo host, `--scale worker=N`) pegam as mesmas
  contas → `Você já está conectado no servidor`, kick e risco de ban em massa. Se o
  processo morre entre o `find` e o `spawn`, a conta nunca é marcada; se morre depois,
  fica `online:true` órfã e a frota encolhe (nada reconcilia no boot). O próprio compose
  admite “mantenha 1 worker”, o que anula a escala horizontal.
- **Correção:** lease atômico por conta (`findOneAndUpdate({ nick, online:{$ne:true},
  leaseUntil:{$lt:now} }, { $set:{ online:true, leaseUntil:now+TTL, workerId }})`) antes
  de spawnar; no boot, liberar leases expirados (`online:true` + `leaseUntil<now`);
  heartbeat para renovar/expirar; `markOnline(false)` no `stopped` já existe — manter.
  Só então liberar `--scale`.

### P0-5. Túnel SOCKS5 sem timeout e bot zumbi em `error`/`kicked`
- **Arquivo:linha:** `src/worker/runner.ts:122` (`checkTimeoutInterval: 0`),
  `:175-201` (`SocksClient.createConnection` sem `timeout`), `:150-164` (handlers
  `kicked`/`error` sem `bot.quit()`), `:204-232` (reconexão).
- **Impacto:** se o proxy aceita TCP mas trava no handshake, o callback nunca dispara;
  como o watchdog do mineflayer está desligado, o runner fica em `connecting` para
  sempre, segurando socket e FD. Em `error`, o bot antigo não é fechado: listeners,
  socket e timers continuam vivos enquanto um novo bot é agendado; eventos tardios do
  bot velho (`spawn`, `end`) ainda passam pelo `alive()` porque a `generation` só muda no
  próximo `connect`. Com 50 bots e proxies instáveis isso vira leak + storm.
- **Correção:** passar `timeout: cfg.proxyTimeoutMs` (novo, ~8–10 s) e `AbortSignal`;
  no callback de erro destruir o socket e `client.destroy()`/`bot.quit()`; em
  `kicked`/`error` incrementar `generation`, remover listeners e fechar o bot antes de
  agendar reconexão; manter `checkTimeoutInterval` finito (ex.: 30 s) como segunda
  barreira. Teste com conector fake que nunca resolve.

---

## 2. P1 — corrigir antes de produção

### P1-1. Fila obsoleta é executada após reconexão
- **Local:** `src/control/bus.ts:382-401` (`unsubscribe` só zera `handler`), `:378-380`,
  `:718-731`; sem TTL default (`:323,346`).
- **Impacto:** comandos `FOLLOW`/`ATTACK` enfileirados para um bot que caiu ficam em
  `state.items`; quando o bot volta e se inscreve, `drainBot` executa ordens antigas —
  atacar alvo que não existe mais ou seguir líder morto, sem ninguém pedir.
- **Correção:** limpar a fila no unsubscribe/expiração, ou exigir `ttlMs` default curto
  (ex.: 5–10 s) e descartar no drain; teste “unsubscribe com fila → resubscribe não
  executa”.

### P1-2. Correlações e listeners sem limite (memory leak no Hive)
- **Local:** `src/control/bus.ts:330,446-451` (`correlations.set` sem eviction),
  `:578-596` (listeners), `:849-851` (comentário “keep summary”).
- **Impacto:** cada comando cria um `CorrelationRecord` que nunca é removido. Em operação
  24/7 com dashboard enviando ordens, o processo cresce indefinidamente.
- **Correção:** LRU/TTL por `correlationId` (ex.: manter N=1000 ou 10 min após status
  terminal); remover listeners no término; teste de retenção.

### P1-3. Corrida em `waitForCorrelation`
- **Local:** `src/control/bus.ts:598-640`.
- **Impacto:** entre `getCorrelation()` (pending>0) e `onCorrelation()` a correlação pode
  terminar; o listener nunca é chamado e a promise só rejeita no timeout. O chamador vê
  “timeout” mesmo com comando concluído.
- **Correção:** registrar o listener **antes** de reler o summary, ou rechecar
  `pending===0` imediatamente após `onCorrelation` (padrão double-check).

### P1-4. Listener de telemetria/correlação pode quebrar um `publish` no meio
- **Local:** `src/control/bus.ts:472-493` (enqueue + `updateCorrelation`), `:854-857`
  (`emitTelemetry` sem try/catch), `:842-847`.
- **Impacto:** `publish` emite telemetria e notifica listeners **durante** o enfileiramento.
  Se um listener lançar, o loop aborta com parte dos bots enfileirados e contadores
  inconsistentes; o comando fica parcialmente aplicado.
- **Correção:** isolar cada listener (`try { listener(ev) } catch {}` ou `queueMicrotask`
  + erro reportado); enfileirar tudo antes de emitir eventos; teste com listener que
  lança.

### P1-5. Validação da API permite bypass e comandos sem alvo
- **Local:** `src/control/api.ts:207` (`allowedCommands.size > 0 && ...`), `:217-245`
  (nenhum target obrigatório; `all` + `botId` simultâneos), `:247-252` (`say` sem limite
  de tamanho/conteúdo), `:419` (sem limite de body).
- **Impacto:** passar `allowedCommands = new Set()` desativa a allowlist inteira (falha
  aberta). Comando sem `botId`/`botIds`/`squad`/`all` é aceito e o adapter downstream
  escolhe o que fazer. `say` pode emitir `/party`, `/lobby` ou mensagens enormes.
- **Correção:** allowlist vazia = nega tudo; exigir exatamente um seletor de alvo
  (ou `all:true` exclusivo); limite de payload (ex.: 4–8 KB) e de `message` (256 chars),
  bloqueando `/` para `say`; teste para cada caso.

### P1-6. CORS aberto, token na query e ausência de rate-limit
- **Local:** `src/control/api.ts:130,291,356`; `src/control/server.ts:151-154`;
  `src/control/api.ts:382-388,416-452,467-564`.
- **Impacto:** `Access-Control-Allow-Origin: *` + WS sem checagem de `Origin` permitem
  CSWSH se o operador abrir uma página maliciosa com o servidor local acessível; token em
  `?token=` vaza em logs/histórico; não há limite de tentativas de auth nem de comandos.
- **Correção:** default `corsOrigin` restrito à origem do painel; validar `Origin` no
  upgrade; token via subprotocolo ou primeira mensagem com deadline; rate-limit por IP e
  por token; (já parcialmente coberto em `reviews/security.md`).

### P1-7. `snapshotInterval` sem catch → unhandled rejection
- **Local:** `src/control/server.ts:211-224`.
- **Impacto:** `telemetry.listBots()` dentro de `setInterval(async …)` sem `try/catch`;
  uma falha (store externo, adapter) vira unhandled rejection e pode derrubar o Hive.
- **Correção:** `try/catch` no callback, logar e continuar; `timer.unref()`; teste com
  `listBots` que rejeita.

### P1-8. Dois modelos de proxy divergentes; o runtime usa o mais fraco
- **Local:** `src/core/proxy-file.ts:21-57` (aceita qualquer esquema, porta só `>0`,
  dedupe por `raw` em `:66-71`) vs `src/net/proxy-health.ts:130-207` (valida 1–65535,
  dedupe por `host:port`); `src/net/proxy-pool.ts` só é usado em testes/bench.
- **Impacto:** duas linhas `1.2.3.4:1080:userA:pass` e `1.2.3.4:1080:userB:pass` passam
  como proxies distintos no assigner do runtime → **dois bots no mesmo IP**, exatamente o
  que o pool promete evitar. Porta inválida (`70000`) e `http://` são aceitos. O
  `ProxyPool` endurecido (score/cooldown/bijeção) não está no caminho de execução.
- **Correção:** uma única implementação canônica (usar `src/net/proxy-pool.ts` no
  `BotRunner`), dedupe por `host:port`, exigir `socks5`/`socks5h`, validar porta e
  credenciais; testes de colisão com credenciais diferentes.

### P1-9. Cura pode comer duas sopas e usa offsets mágicos
- **Local:** `src/worker/runner.ts:309-335` (`refilling` só cobre o ramo sem sopa),
  `:313-316` (`slot > 36` hardcoded), `:325` (`slot - 36`), `utils/refil.ts:18-24`
  (`quickBarStart + id + 1`).
- **Impacto:** vários eventos `health` em <400 ms disparam `activateItem` + `dropBowl`
  múltiplos (dropa espada/sopa, toma sopa no vácuo). O offset 36 ignora o slot 36 (primeiro
  hotbar) e o refill começa no slot 1, deixando o 0 de fora.
- **Correção:** usar `bot.inventory.hotbarStart`/`QUICK_BAR_START` da API, um `eating`
  flag por runner, `try/finally` no refill e cancelar timers no `stop()`; teste com bot
  fake e dois eventos de health.

### P1-10. Contador de restart do worker zera com qualquer spawn → crash-loop infinito
- **Local:** `index.ts:144-146` (`state.attempts = 0` no `spawned`), `:200-213`
  (`maxRestarts`).
- **Impacto:** worker com 8 bots que sobe, um bot spawna e o processo morre logo depois
  reseta `attempts`; o limite `MAX_RESTARTS` nunca é atingido e o container reinicia
  para sempre (storm de login).
- **Correção:** resetar `attempts` só após janela estável (ex.: worker vivo >5 min ou
  ≥N bots online por M min); contar exits independentemente de spawns.

### P1-11. `online:true` órfão após crash; nenhuma reconciliação no boot
- **Local:** `index.ts:55-64,95-101`; `runner.ts:151-153` só emite `stopped` em parada
  graciosa/ban.
- **Impacto:** kill -9/OOM deixa contas `online:true`; o próximo boot não as seleciona e
  a frota encolhe silenciosamente. O inverso (P0-4) duplica logins.
- **Correção:** lease com TTL (ver P0-4) resolve os dois; no boot, `updateMany({
  online:true, leaseUntil:{$lt:now} }, { $set:{ online:false } })`.

### P1-12. `provision.sh` nunca sobe a stack (caminho do compose)
- **Local:** `deploy/provision.sh:181-198` (detecta só `compose.yml`/`docker-compose.yml`
  na raiz), `:202` (fallback `${APP_DIR}/docker-compose.yml`), `:238-254`.
- **Impacto:** o compose real está em `${APP_DIR}/deploy/docker-compose.yml`. O script
  imprime “nenhum compose encontrado; pulando up”, a unit systemd aponta para um arquivo
  inexistente e o provisionamento “conclui com sucesso” sem subir nada.
- **Correção:** incluir `deploy/docker-compose.yml` na detecção (ou default para ele),
  usar o mesmo caminho na unit systemd, falhar se `SKIP_START!=true` e não houver compose;
  `docker compose config -q` já existe — aproveitar para abortar.

### P1-13. Cadeia de suprimentos e segredos no Terraform/deploy
- **Local:** `deploy/provision.sh:126-131` (`curl … | bash` como root, sem versão/checksum);
  `deploy/terraform/hetzner/variables.tf:37-41` e `oracle/variables.tf:64-67`
  (`allowed_ssh_cidrs` default `0.0.0.0/0`/`::/0`); `.gitignore` sem `*.tfstate`,
  `.terraform/`, `terraform.tfvars`.
- **Impacto:** script remoto executa como root na VPS; SSH exposto ao mundo por default;
  um `terraform apply` local pode commitar state com IPs/chaves e `tfvars` com tokens.
- **Correção:** baixar Bun por versão + checksum ou usar pacote; default de SSH
  `[]` + exigir CIDR explícito; adicionar os padrões de Terraform ao `.gitignore`;
  backend remoto/estado criptografado.

### P1-14. Sem teste do runner, do core e da integração
- **Local:** `test/` (sem `test/core`, sem `test/worker`, `test/control/server.test.ts:120-125`
  usa um `CommandBus` stub).
- **Impacto:** a lógica mais perigosa (reconexão, geração, socket, lease, parser de
  proxy, config) não tem teste; a incompatibilidade P0-2 passaria batido porque o teste
  do servidor nunca usa o `ControlBus` real.
- **Correção:** testes unitários de `BotRunner` com `mineflayer.createBot` injetado
  (erro/kick/end/timeout), de `src/core/{config,proxy-file,backoff}`, e um teste de
  integração `ControlBus` → adapter → `createControlApi` (HTTP + WS).

---

## 3. P2 — dívidas e casos de borda

| Local | Problema | Correção |
|-------|----------|----------|
| `src/net/proxy-health.ts:137` | `parts.length === 3` cai em erro; IPv6 (`[::1]:1080`) quebra no `split(":")` | aceitar 2/4+ e usar parser de URL/host com `[]` |
| `src/net/proxy-health.ts:212-216` | `loadProxiesFromFile` descarta `errors` do parser em silêncio | retornar `{ proxies, errors }` e logar/abortar |
| `src/net/proxy-health.ts:236` / `:448` | `rng()`/`jitterRatio` NaN gera delay NaN (`setTimeout(NaN)` = imediato) | validar `rng`/config (`Number.isFinite`) |
| `src/net/proxy-pool.ts:402-423` | `recordSuccess` não limpa `banned`; proxy banido nunca volta | `ban()` explícito vs `unban()`/TTL |
| `src/control/bus.ts:433-470` | `QueueFullError` deixa `CorrelationRecord` criado e entrada “dropped” mesmo sem enfileirar | validar capacidade antes de criar record; teste |
| `src/control/bus.ts:680-698` | squad inexistente/`all` vazio → `published` com 0 bots e `ok` | erro `unknown_target` ou warning telemetrado |
| `src/control/api.ts:403-409` | `decodeURIComponent(rawId)` pode lançar `URIError` em `%` inválido | try/catch → 400 |
| `src/control/api.ts:363-380` | `/health` antes do auth expõe `botsTotal/botsOnline` e extras | manter só liveness mínimo ou exigir token |
| `src/control/telemetry.ts:321` | `bots` nunca é podado se `unregisterBot` não for chamado | TTL/LRU ou remoção no disconnect |
| `src/control/telemetry.ts:469-481` | `recordHit(NaN)`/`Infinity` envenena contadores e agregados | `Number.isFinite` + `Math.floor` |
| `src/control/telemetry.ts:206-211` | `clampHealth` sem teto (aceita 1000) | clamp em `[0,20]` (1.8.9) |
| `src/control/telemetry.ts:438-444` | um evento `update` por patch; 50 bots a 20 tps enchem o ring e geram GC | coalescer updates ou emitir só mudança de estado |
| `src/core/config.ts:65-72` | `parseInt` aceita `"3s"`→3; `WORKERS*BOTS_PER_WORKER` pode exceder `BOT_LIMIT` | validação estrita + cross-field |
| `src/worker/runner.ts:99-107` | `no_proxies` desiste após `MAX_RECONNECTS` (8×15 s) mesmo se proxies voltarem | espera indefinida com backoff para “sem proxy” |
| `src/worker/runner.ts:277-281` | `/play` agendado não é cancelado no `stop` (só checa `this.bot`) | guardar timer e limpar em `stop` |
| `bot-create.ts:36-42` | `shutdown` sai fixo em 1,5 s, podendo cortar `bot.quit()` | aguardar `Promise.all(runner.stop)` com deadline |
| `deploy/Dockerfile:39` | `COPY . .` sem checagem de tipos/build no CI; inclui `test/`, `docs/` | `bunx tsc --noEmit` no build; `.dockerignore` mais agressivo |
| `deploy/docker-compose.yml` | sem `mem_limit`/`cpus`/`cap_drop`/`read_only` por serviço | limites de recurso e `cap_drop: [ALL]` |
| `deploy/entrypoint.sh:35-44` | healthcheck do worker depende de `/proc/1/task/1/children`; se o filho ainda não existe, falha o start period | fallback para PID 2/`pgrep bun` |
| `deploy/terraform/oracle/main.tf:58-79` | security list só abre SSH; painel inacessível sem túnel | ingress opcional para `dashboard_port` |
| `deploy/terraform/oracle/main.tf:92` | `availability_domains[var.ad_index]` sem validar o índice | `length()` check / variável validada |
| `deploy/provision.sh:139-148` | `git pull` falha → só `warn` e segue com código antigo | abortar deploy ou registrar commit efetivo |
| `tools/net-bench.ts:220-241` | sem dedupe de `host:port` (mede o mesmo proxy 2×) | dedupe como `proxy-health` |
| `tools/net-bench.ts:590-593` | células CSV começando com `= + - @` podem virar fórmula no Excel | prefixar `'` ou sanitizar |
| `tools/net-bench.ts:919-935` | `--json out/x.json` falha se `out/` não existe | `mkdir -p` do diretório |
| `tools/tor-probe.ts:195-216` | `--samples 2.5`/`--timeout abc` gera `NaN`/fração e summary inconsistente | `Number.isInteger` + faixa, como `net-bench` |
| `tools/proxy-bench.ts:1-181` | duplica `net-bench`, sem `import.meta.main`/help/guard de Mush; listener de abort não removido (`:100-107`) | remover ou tornar wrapper do `net-bench`; `removeEventListener` |
| `events/bypass-antibot.ts:53` | `JSON.parse(window.title)` sem try/catch; título não-JSON lança dentro do `windowOpen` | try/catch e ignorar janelas não reconhecidas |
| `events/bypass-antibot.ts:66-74` | se `withdraw` não existir, pula o clique e manda `/login`; captcha não resolvido em silêncio | usar `bot.clickWindow(slot.slot,0,0)` como fallback |
| `controller.ts` | ainda é bot 1.21.4 por default (`CONTROLLER_VERSION`) e aceita `aceitar`/`fala`/`skin` sem auth | manter só como ferramenta manual e desabilitar por env em produção |
| `test_proxies.ts` | legado que reescreve `proxies.txt` (corrida) e foi substituído por `tools/net-bench.ts` | remover ou marcar obsoleto |

---

## 4. O que está bom (não regredir)

- `ProxyPool` mantém bijeção `botToProxy`/`proxyToBot` e testa colisão (`test/net/proxy-pool.test.ts`).
- `ProxyHealthMonitor` tem timeout rígido, `AbortSignal`, concorrência limitada e limpa socket
  no `finally` (`proxy-health.ts:244-301,470-540`).
- Backoff com jitter em `src/core/backoff.ts` e no pool; reconexão do runner usa geração
  para ignorar eventos de bot antigo.
- `index.ts` agora lê env, valida `MONGO_URI`, supervisiona workers, faz warm-up, backoff
  de restart e shutdown gracioso com SIGINT/SIGTERM.
- `tools/net-bench.ts` tem parsing robusto, estatísticas corretas, CSV/JSON, guard contra
  o Mush e testes (182 pass no total da suíte).
- Deploy tem multi-stage com `canvas`, usuário não-root, `tini`, healthchecks, rotação de
  log e compose sem segredos.

---

## 5. Ordem sugerida de correção

1. **P0-1 + P0-2** (auth e adapter) — sem isso o control plane é inseguro e inútil.
2. **P0-3** (sanitizar proxy creds + `.dockerignore` + rotação).
3. **P0-4 + P1-11** (lease de conta e reconciliação) — evita ban em massa.
4. **P0-5 + P1-9** (timeout/teardown do socket e cura) — estabilidade da frota.
5. **P1-1..P1-5** (fila/TTL/listeners/validação) — previsibilidade das ordens.
6. **P1-12 + P1-13** (provision/Terraform) — deploy reproduzível e fechado.
7. **P1-14** — testes de runner/core/integração para travar as regressões acima.

---

## 6. Comandos de verificação usados

```bash
bunx tsc --noEmit          # exit 0 no snapshot final
bun test                   # 182 pass, 0 fail
docker compose -f deploy/docker-compose.yml config -q   # ok (podman emulation)
```
