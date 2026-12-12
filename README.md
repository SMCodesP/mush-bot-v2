# mush-bot

Farm de bots **mineflayer 1.8.9** para o servidor Mush, com foco em:

- frota observável de ~50 bots (1 worker por grupo, 1 proxy sticky por bot);
- comportamento natural (seguir líder, retaliar, squad);
- IA de PvP (alvo, cerco, predição, combo);
- control plane HTTP/WS + dashboard (sem comandos por chat).

> **Antes de rodar:** leia `docs/ARQUITETURA.md` e `docs/PLANO-MESTRE.md`.
> Nada aqui foi testado contra o Mush de propósito (risco de ban em massa).

## Estado (wave 5 — 2026-12-12)

| Frente | Estado |
|---|---|
| Ondas 0–4 (deps, infra, control, behavior, PvP, deploy) | mergeadas em `cf4b3ab` |
| Wave 5 — P1 hardening | P0 de tipagem fechado; P1s residuais em 4 frentes (`docs/ROADMAP.md` §14) |
| Gate medido (18:10 UTC) | `tsc` 0 · 423/423 testes · sim 100% vs raw e 65–90% vs stew |
| Loadtest guard | fechado: `scripts/loadtest.ts` recusa Mush e host público sem opt-in |
| E2E local | 50/50 online em Paper local (10/25/50; ver §Load test) |
| Checklist de deploy | `docs/DEPLOY-CHECKLIST.md` |
| Bloqueio do Mush | permanente: validação só local (sim, bot fake, Paper) |

P1 fechados: `test_proxies.ts` sem vazar `user:pass` e com `mushmc.com.br` no
bloqueio; flake do `supervisor.test.ts`; `NaN`/estado de `combo`/`brain`;
fleet wiring (`onLaunchBot`/`onStopAll`) e TTL/eviction do `ControlBus`.
Parciais: integração tática completa, `try/catch` do fleet/API, telemetria do
Hive e `Number.isFinite` residual no `target.ts`. Abertos: `position ===
"system"` no chat, flush de `markOnline` no shutdown e P1s de deploy (porta
`8787` no perfil `split`, `*.pem` no `.gitignore`, cleanup do loadtest).
Detalhe e evidência em `docs/ROADMAP.md` §14, `reviews/wave5-final.md` e
`docs/ORQUESTRACAO.md`.

## Quick start

```bash
bun install
cp .env.example .env      # preencha MONGO_URI, CONTROL_TOKEN e a senha das contas
cp proxies.example.txt proxies.txt   # 1 proxy ISP/residencial BR por bot
bun index.ts --dry-run    # mostra o plano (não conecta, não reivindica contas)
bun index.ts              # sobe a frota + control plane
```

O control plane sobe em `http://127.0.0.1:8787` (dashboard na raiz, API em
`/bots`, `/commands`, `/fleet` — ramp/canary/stop-all — e WS em `/ws?token=...`).
Sem `CONTROL_TOKEN` a API é **fail-closed** (401).

## Wave 2 — tática opt-in

A integração `Hive → worker → behavior → PvP` é **opt-in**: sem `AUTO_FOLLOW` e
`AUTO_PVP` a frota se comporta como antes (só obedece ordens do control plane).
Com as flags, o runner decide sozinho follow/engajamento. Ordens explícitas
(`FOLLOW`/`ATTACK`) continuam sendo executadas; a automação roda em paralelo e
**pode reassumir depois de um `STOP`** — para pausa real, desligue as flags (ou
pare a frota). Detalhes em `docs/RUNBOOK.md` (§4).

| Flag (`.env`) | Default | Efeito |
|---|---|---|
| `AUTO_FOLLOW` | `false` | mantém a formação de follow no líder (`FOLLOW_LEADER`) sem ordem por comando; não faz nada se o líder não estiver definido/visível |
| `AUTO_PVP` | `false` | liga percepção + seleção de alvo + brain. Com `AUTO_FOLLOW` off, o follow não roda; com `AUTO_PVP` off, só ataca sob `ATTACK` |
| `AUTO_PVP_MODE` | `retaliate` | `retaliate` = só reage a quem atacou/foco; `aggressive` = brain roda sempre e pode iniciar luta com alvo válido |
| `FOLLOW_LEADER` | vazio | nick do jogador-líder da formação (tem prioridade sobre `LEADER_NAMES`) |
| `PVP_RANGE` | `12` | alcance máximo (blocos) que o target selector considera |
| `SQUAD_NAMES` | vazio | nicks separados por vírgula da party/squad (formação, assist e classificação de ameaça). Vazio = cada bot age sozinho |

Regras de convivência:

- As flags são lidas no boot do worker (`src/core/config.ts`); mudou? reinicie o worker.
- `AUTO_*` não substitui o control plane — é o fallback quando não há ordem.
- `STOP` zera pathfinder/PvP no tick, mas o controller tático **pode reassumir**
  no tick seguinte se `AUTO_FOLLOW`/`AUTO_PVP` estiverem ligados. Pausa total:
  flags `false` + recreate, ou `stop-all` + descer a frota.
- `SQUAD_NAMES` não precisa incluir o próprio bot: liste os **companheiros** (ou
  o roster inteiro, conforme a operação) e mantenha o mesmo conjunto em todos.
- Perfil de combate (`PVP_CPS`, `YAW_SPEED`) continua global; variar por papel
  (frente/flanco) é trabalho do brain, não da env.

## Limitações conhecidas (waves 2–5)

- **5v5 é o teto validado**: a simulação cobre `1v1`, `2v2` e `5v5`; acima disso
  não há gate de aceite (nem teste de carga de combate).
- **LOS é conservador**: `hasLineOfSight` sai de raycast do mundo e entra no
  score; sem LOS o bot não ataca (pode se aproximar) e um bloco no caminho faz
  ele preterir um alvo que um humano consideraria visível.
- **Foco limitado**: o coordenador limita a 3 bots por alvo (histerese evita
  thrash); o restante vai a cerco/pressão. A integração fim-a-fim do
  coordinator no runner ainda é W12-04.
- **Tática incompleta**: `LeaderTracker`, `SquadCoordinator`, `ComboEngine` e
  `adaptPerceptionForAssist` ainda não estão ligados ao runner; hoje rodam
  percepção + brain + follow (opt-in).
- **Control plane single-host**: `--scale worker` pode duplicar contas; o split
  hive/worker e a distribuição de nicks entre hosts continuam incompletos.
  Redis é opcional e não está no caminho crítico.
- **P1 residuais**: `position === "system"` no chat, flush de `markOnline` no
  shutdown, `try/catch` do fleet/API + `TelemetryCollector` no Hive, `isFinite`
  residual no `target.ts`, integração tática completa e P1s de deploy (porta
  `split`, `*.pem`).
- **Imagem > 400 MB** (`minecraft-data`/`prismarine-viewer`) e build multi-arch
  não validado neste ambiente; `proxies.txt` é bind mount obrigatório do host.
- **Nada foi validado contra o Mush**: simulação é vanilla fake. Anti-cheat,
  latência real e comportamento do servidor continuam risco de ban.
- **1.8.9 only**: física/combate do plugin assumem 1.8.9; não troque `MC_VERSION`
  sem revisar `src/pvp/**`.

Operação (canário, ramp, stop-all, ban wave) está em **`docs/RUNBOOK.md`**;
deploy passo a passo em **`docs/DEPLOY-CHECKLIST.md`**.

## Estrutura

```
index.ts                 supervisor: contas, claim atômico, workers, backoff, Hive
bot-create.ts            worker: 1 BotRunner por nick
controller.ts            bot líder (comandos de chat de LEADER_NAMES)
src/core/                config por env, backoff, proxy sticky
src/net/                 proxy pool + health check
src/worker/              runner (SOCKS5, login, anti-bot, sopa, reconexão, comandos), tactics, leader
src/behavior/            percepção, follow em formação, assist/retaliação, squad, coordinator
src/pvp/                 target selector, surround, predict, combo, brain
src/control/             bus tipado, telemetria, API/WS, Hive, fleet (canary/ramp/stop-all), dashboard
deploy/                  Dockerfile, compose, provision, Terraform (Oracle/Hetzner)
docs/                    arquitetura, plano-mestre, roadmap, orquestração, runbook
research/                pesquisas dos 32 agentes (proxy, anti-bot, Tor, Rust, PvP…)
reviews/                 revisões de código/segurança
test/                    testes unitários/simulados (unit + sim)
```

## Comandos

```bash
bun test                       # suíte unit/sim (0 fail)
bunx tsc --noEmit              # typecheck
bun test/pvp/sim.ts            # 1v1/2v2/5v5 simulados (tático vs vanilla)
bun test test/scripts/loadtest.test.ts  # guard de alvo do load test
bun apps/dashboard/smoke-test.ts  # contrato WS do painel (mock)
bun tools/secret-scan.ts       # segredos no working tree
bun src/control/hive.ts        # só o control plane (MODE=hive)
bun index.ts --dry-run         # plano da frota
```

A sim de PvP imprime win rate, hit rate, combo, dano e TTK por cenário. Ela
**não** conecta no jogo: mundo e jogadores são fake. Detalhes no
`docs/RUNBOOK.md`.

## Load test local (sem terceiros)

O teste de carga roda contra um **Paper local em Docker**, nunca contra o Mush:

```bash
bun scripts/e2e-local.ts                                  # 10 bots / 60s
BOTS_PER_JOB=25 DURATION_SECONDS=60 bun scripts/e2e-local.ts
BOTS_PER_JOB=50 DURATION_SECONDS=45 bun scripts/e2e-local.ts
```

Medido neste repo (Paper 1.8.8/protocolo 47, 2 GB, `connection-throttle=-1`):

| Bots | Online | CPU média (container) | RAM máx |
| ---: | -----: | --------------------: | ------: |
| 10 | 10/10 | 205,9% | 1193 MiB |
| 25 | 25/25 | 237,9% | 1253 MiB |
| 50 | 50/50 | 282,7% | 1232 MiB |

O workflow do GitHub Actions usa o mesmo `scripts/loadtest.ts`; ele **recusa
Mush** (`*.mush.com.br`, `mushmc.com.br`, `131.196.198.49`) e exige
`ALLOW_PUBLIC_TARGET=true` para qualquer host público. Na wave 5 as actions do
workflow foram pinadas por SHA e o guard ganhou teste dedicado
(`bun test test/scripts/loadtest.test.ts`). Detalhes em
`research/perf-local.md` e `deploy/loadtest.md`.

> Isto é um teste contra **Paper local**, não contra o Mush. O guard é a última
> linha; a regra é não apontar para terceiros nem com opt-in.

## Deploy

```bash
cp .env.example .env
docker compose -f deploy/docker-compose.yml up -d --build
```

O default roda **um** container `worker` que hospeda o control plane. Há um
perfil `split` para separar o Hive (futuro multi-host). O passo a passo com
gates, segredos, canário, rollback e bloqueio do Mush está em
**`docs/DEPLOY-CHECKLIST.md`**; detalhes do stack em `deploy/README.md`.

## Segurança

- `MONGO_URI`, senhas e `proxies.txt` **não** entram no git (`.env`/`proxies.txt`
  no `.gitignore`). O histórico antigo ainda contém credenciais: **rotacione**.
- `proxies.txt` atual é 100% datacenter (Latitude/Sondatech) e é recusado pelo
  anti-VPN do Mush. Troque por ISP/residencial BR, 1 IP permanente por conta.
- Não suba 50 de uma vez: comece com 5, um bot a cada 2–5 s, e escale.

## Documentos

- `docs/ARQUITETURA.md` — diagnóstico, arquitetura, IP/anti-VPN, Rust, PvP.
- `docs/PLANO-MESTRE.md` — 27 decisões e trade-offs.
- `docs/ROADMAP.md` — fases 0–6 + waves 2 e 5, donos, critérios de aceite.
- `docs/ORQUESTRACAO.md` — os 32 agentes, tarefas e status.
- `docs/RUNBOOK.md` — canário, ramp 5→50, stop-all, ban wave, deploy/rollback.
- `docs/DEPLOY-CHECKLIST.md` — gates, segredos, canário, rollback e bloqueio do Mush.
- `docs/PROXY-PURCHASE.md` — compra de 5→50 IPs ISP BR e qualificação.
- `docs/SECURITY-ROTATION.md` — rotação de credenciais e limpeza de histórico.
- `research/reuse-map.md` — o que reusar antes de codar.
- `research/antibot.md` — como o Mush detecta proxy/VPN (leia antes de comprar proxy).
- `research/perf-local.md` — E2E local (10/25/50 bots) e limites medidos.
