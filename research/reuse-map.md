# Mapa de Reuso — `mush-bot` (Frota 50 bots 1.8.9)

> Fonte para os builders antes de implementar. Baseado em `docs/BRIEFING.md`, `docs/ARQUITETURA.md`, `package.json`, código atual e definições `.d.ts` dos plugins instalados.

---

## (a) Proxy Pool Sticky + Health Check

| Origem | O que reutilizar (caminho / API) | Como usar |
|--------|----------------------------------|-----------|
| **Repo** | `bot-create.ts:41-62` (`SocksClient.createConnection`) | Túnel SOCKS5 (`host:port:user:pass`) no callback `connect` do `mineflayer.createBot`. |
| **Repo** | `bot-create.ts:76-88` (`kicked`) | Classificação de kick por VPN/proxy (`"Tente remover Proxy ou VPN"`) vs ban permanente (`"banida permanentement"`). |
| **Repo** | `test_proxies.ts:17-88` (`testProxy`) | Fluxo de validação real (SOCKS5 + handshake/spawn + detecção de kick VPN). |
| **Repo** | `proxies.txt` | Formato atual `host:port:user:pass` (um por linha) como input inicial de loader. |
| **Plugin / Lib** | `socks` (`SocksClient.createConnection`) | Já instalado; usar para pre-check TCP/SOCKS5 e conexão do bot. |
| **Plugin / Lib** | `minecraft-protocol` (transitivo via `mineflayer`: `ping` / `createClient`) | Health check leve de handshake/latência sem instanciar física/mundo completo de `mineflayer`. |
| **Stdlib Bun/Node** | `Bun.file().text()`, `Bun.write()`, `node:net`, `AbortSignal.timeout` | Leitura/escrita atômica de lista/estado e timeouts de probe. |

**O que NÃO construir:**
- Cliente SOCKS5 próprio.
- Mutação direta de `proxies.txt` dentro de `bot-create.ts` (`removeProxyFromFile` em `bot-create.ts:273-280`) sem lock; usar estado + cooldown em memória e persistência atômica no pool.
- Pool distribuído complexo (Redis/Mongo) para 50 IPs em single-host; um `ProxyPool` em processo único (Hive) com sticky `botId -> proxyId` e score/cooldown resolve.

---

## (b) Behavior Engine (follow / assist / retreat + percepção)

| Origem | O que reutilizar (caminho / API) | Como usar |
|--------|----------------------------------|-----------|
| **Repo** | `events/spawn.ts:11-16` (`Movements`) | `new Movements(bot)` (`allowFreeMotion`, `allowParkour`, `allowSprinting`), `bot.pathfinder.setMovements(moves)` e `bot.physics.yawSpeed`. |
| **Repo** | `events/health.ts:6-32` (`onDamage`), `utils/refil.ts`, `utils/recraft.ts`, `utils/dropBowl.ts` | Cura com `mushroom_stew` em `health < 16.5`, drop de tigela e refill/recraft (mover flag global `refilling` em `events/health.ts:4` para estado por instância de bot). |
| **Repo** | `events/bypass-antibot.ts` (`byPassAntiBot`) | Manter acoplado ao evento `windowOpen` para captcha de cabeças. |
| **Mineflayer** | `bot.players`, `bot.entities`, `bot.entity` (`position`, `velocity`, `yaw`), `bot.health`, `bot.lookAt`, `bot.setControlState`, `bot.clearControlStates` | Base de percepção e controle fino de movimento/olhar. |
| **Mineflayer** | Eventos `physicsTick`, `health`, `entityHurt`, `entityDead`, `entityGone` | Loop de decisão, detecção de dano próprio/do líder e limpeza de alvo morto/despawned. |
| **Pathfinder** | `mineflayer-pathfinder`: `goals.GoalFollow`, `goals.GoalNear`, `goals.GoalNearXZ`, `goals.GoalXZ`, `bot.pathfinder.setGoal(goal, true)`, `bot.pathfinder.stop()`, `bot.pathfinder.isMoving()` | Navegação para formação (`GoalNearXZ` com offset rotacionado pelo yaw do líder) e recuo (`GoalXZ` / `GoalNearXZ`). |
| **Custom PvP Utils** | `@nxg-org/mineflayer-custom-pvp` (`lib/calc/mathUtils.d.ts`): `lookingAt`, `lookingAtXZ`, `movingTowards`, `getTargetDistance`, `getTargetYaw` | Inferir atacante/ameaça (quem olha ou avança sobre mim/líder) sem reescrever trigonometria. |
| **Ecossistema** | `vec3` (`Vec3`: `distanceTo`, `plus`, `minus`, `scaled`, `normalize`) | Cálculo de offsets de anel/coluna e vetor de separação entre bots. |
| **Stdlib Bun/Node** | `node:events` (`EventEmitter`) | Comunicação desacoplada entre `Perception`, `Brain` e `Squad`. |

**O que NÃO construir:**
- Biblioteca externa de FSM (`xstate`, etc.) — `switch` / tabela de transições tipada (`IDLE | FOLLOW | ASSIST | ENGAGE | SURROUND | RETREAT | HEAL | REFILL | REGROUP`) é mais simples e zero-dep.
- Pathfinding A* próprio (usar `mineflayer-pathfinder`).
- Novo parser de chat; `events/message.ts` e `bot-create.ts:141-251` são legado a ser substituído por ordens do Control Plane.

---

## (c) PvP AI (target / cerco / combo sobre `@nxg-org/mineflayer-custom-pvp` + `pathfinder`)

| Origem | O que reutilizar (caminho / API) | Como usar |
|--------|----------------------------------|-----------|
| **Repo** | `bot-create.ts:202-214` | Padrão base de equipar slot 0, configurar `bot.swordpvp.options` e chamar `bot.swordpvp.attack(entity)` / `bot.swordpvp.stop()`. |
| **Repo** | `events/health.ts:6-32` | Integração de cura: pausar/ceder prioridade quando precisar tomar sopa/refill. |
| **Custom PvP** | `bot.swordpvp` (`lib/sword/swordpvp.d.ts`): `attack(target)`, `stop()`, `botReach()`, `targetReach()`, `ticksSinceLastHurt`, `ticksSinceLastTargetHit`, `equipWeapon()`, `checkForWeapon()` | Motor tático de 1v1/hit; eventos `attackedTarget`, `startedAttacking`, `stoppedAttacking` para métricas (hit rate, combo, TTK). |
| **Custom PvP** | `FullConfig` (`lib/sword/swordconfigs.d.ts`): `cps`, `tapConfig` (`mode: "wtap" \| "stap" \| "sprintcancel"`), `strafeConfig` (`mode: { mode: "intelligent" \| "circle" \| "random" }`), `critConfig` (`mode: "hop" \| "shorthop"`), `rotateConfig` (`smooth: true`, `mode: "legit"`), `followConfig`, `onHitConfig`, `genericConfig` | Perfis de combate 1.8.9 configuráveis por papel (frente/flanco/pressão) com variação humana de rotação/aim. |
| **Custom PvP Utils** | `lib/calc/mathUtils.d.ts`: `getPremonition`, `pointToYawAndPitch`, `movingAt`, `lookingAt`, `getTargetDistance` | Predição de posição do alvo por velocidade + ping e checagem de fuga/alcance. |
| **Pathfinder** | `goals.GoalNearXZ`, `goals.GoalXZ` | Mover cada bot para seu slot angular no anel de cerco (raio 2.5–3.5) antes de engajar no `swordpvp`. |

**O que NÃO construir:**
- Loop próprio de W-tap, sprint-reset, packet swing, crit hop ou rotação manual — `SwordPvp` já entrega isso.
- Usar `GoalFollow` em combate corpo a corpo simultâneo com `bot.swordpvp.attack()` (os dois disputam `setControlState`).
- Novo módulo de matemática vetorial além de `vec3` + `mathUtils`.

---

## (d) Control Plane WS / Dashboard (`Bun.serve`)

| Origem | O que reutilizar (caminho / API) | Como usar |
|--------|----------------------------------|-----------|
| **Repo** | `index.ts:29-38` (`Bun.spawn` com `ipc`) | Canal IPC nativo Hive ↔ Workers em single-host. |
| **Repo** | `bot-create.ts:120-251` | Catálogo de ações já suportadas (`follow`, `atacar`, `stop`, `recraft`, `lobby`, `spawn`, `skin`, `say`) convertidas em comandos tipados no protocolo WS. |
| **Stdlib Bun** | `Bun.serve({ fetch, websocket })` | Servidor único HTTP (API + assets do dashboard) + WebSocket nativo com `ws.subscribe("fleet")` e `server.publish("fleet", ...)` para telemetria em tempo real. |
| **Ecossistema** | HTML + TS servido direto por `Bun.serve` (ou Preact leve só se o painel crescer) | Evita build pipeline pesado. |

**O que NÃO construir:**
- Servidor HTTP/WS com `express`, `fastify`, `ws` ou `socket.io` (Bun já tem HTTP + WS nativos).
- Controle por comandos de chat no servidor do jogo.
- Redis pub/sub obrigatório agora (definir interface `CommandBus` / `EventBus` local via IPC/WS e plugar `ioredis` apenas se escalar para multi-host).

---

## (e) Supervisor de Processos / Reconexão

| Origem | O que reutilizar (caminho / API) | Como usar |
|--------|----------------------------------|-----------|
| **Repo** | `index.ts:10-40` (`lodash/chunk`, `Bun.spawn`, `MongoClient`) | Agrupamento de 5–10 bots por processo worker (`chunk`), spawn com `ipc` e remoção/marcação de conta banida no Mongo. |
| **Repo** | `bot-create.ts:73-116` (`kicked`, `end`, `error`) | Gatilhos de reconexão e atualização de status (`online: false`, `party: false`), substituindo o `recursiveTryCreateBot` imediato (`bot-create.ts:255-263`). |
| **Stdlib Bun/Node** | `Bun.spawn` (`ipc`, `kill`, `exited`, `onExit`), `process.on("SIGINT" \| "SIGTERM")`, `AbortController` | Supervisão de workers, shutdown gracioso (`bot.quit()`), fila de warm-up (1 bot a cada 2–5 s com jitter) e backoff exponencial com jitter + circuit breaker. |

**O que NÃO construir:**
- `recursiveTryCreateBot` sem backoff/jitter (causa storm de reconexão e ban).
- 50 bots em um único processo ou 1 processo por bot em 50 processos separados sem agrupamento.
- Wrapper de `pm2` em runtime ou reescrita de supervisor em Rust agora (Docker `restart: unless-stopped` + `Bun.spawn` cobrem 50–100 bots).

---

## Tabela de Arquivos por Builder

> Regra de `docs/BRIEFING.md`: **não editar** `package.json`, `bun.lock`, `tsconfig.json`, `index.ts` e `bot-create.ts` sem coordenação com o dono/Orquestrador.

| Área | Builder(s) | Arquivos a criar / editar |
|------|------------|---------------------------|
| **(a) Proxy Pool** | `ProxyLab`, `NetSniff` | `src/net/types.ts`, `src/net/proxy-pool.ts`, `src/net/proxy-health.ts`, `tools/test-proxies.ts`, `test/net/proxy-pool.test.ts` |
| **(b) Behavior Engine** | `Sentinela`, `Seguidor`, `Guarda`, `Coordenador`, `Comandante`, `BehaviorQA` | `src/behavior/types.ts`, `src/behavior/perception.ts`, `src/behavior/follow.ts`, `src/behavior/retreat.ts`, `src/behavior/squad.ts`, `src/behavior/brain.ts`, `test/behavior/*.test.ts` |
| **(c) PvP AI** | `Sensei`, `Estrategista`, `Cercador`, `Combo`, `Preditor`, `Duelista`, `PvPQA` | `src/pvp/types.ts`, `src/pvp/profiles.ts`, `src/pvp/target-selector.ts`, `src/pvp/positioning.ts`, `src/pvp/coordinator.ts`, `src/pvp/metrics.ts`, `test/pvp/*.test.ts` |
| **(d) Control Plane** | `APIControl`, `Telemetria`, `Painel`, `UXScout` | `src/control/protocol.ts`, `src/control/telemetry.ts`, `src/control/hive.ts`, `apps/dashboard/index.html`, `apps/dashboard/app.ts`, `research/ux.md`, `test/control/hive.test.ts` |
| **(e) Supervisor / Worker** | `Dockerize` / Supervisor / Worker | `src/supervisor/reconnect.ts`, `src/supervisor/worker-manager.ts`, `src/worker/runner.ts`, `deploy/Dockerfile`, `deploy/docker-compose.yml`, `test/supervisor/reconnect.test.ts` |
