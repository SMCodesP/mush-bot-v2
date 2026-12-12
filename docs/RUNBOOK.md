# RUNBOOK — operação da frota (canário → ramp → stop-all)

> Dono: **Docs/Operação** (wave 6). Última revisão: 2026-12-12.
> Público: quem opera a frota **sem ter escrito o código**. Todos os comandos
> assumem a raiz do repo e um `.env` já preenchido.
>
> Deploy passo a passo (build, segredos, canário, rollback): `docs/DEPLOY-CHECKLIST.md`.
> O ramp 5→10→25→50 é no **seu servidor** de teste, nunca no Mush.

## 0. Regras que não se negociam

1. **Nunca rode bots contra o Mush para testar.** Validação é `bun test`,
   `bun test/pvp/sim.ts`, mock de Hive e bot fake. A regra vem do briefing.
2. **1 bot = 1 IP** (`REQUIRE_PROXY=true`). Dois bots no mesmo IP é kick/ban.
3. **Nada de subir 50 de uma vez.** Sempre canário → ramp.
4. **Token**: sem `CONTROL_TOKEN`, a API é fail-closed (401). Trate o token como
   segredo (não cole em issue/chat/log).
5. **Ban wave não se resolve com restart em massa.** Stop-all primeiro, depois
   investigue IP/conta; reconectar tudo junto só aumenta o estrago.
6. `SIGTERM`/`SIGINT` no supervisor = shutdown gracioso (os runners dão
   `bot.quit()` e as contas voltam a `online:false`). Evite `kill -9`.

## 1. Pré-voo (checklist de 2 minutos)

```bash
cd /home/smcodes/personal/mush-bot
bunx tsc --noEmit                 # exit 0
bun test                          # suíte unit/sim; exige 0 fail
bun test test/scripts/loadtest.test.ts  # guard: recusa Mush/host público sem opt-in
bun tools/secret-scan.ts --tracked-only  # exit 0 (proxies.txt é não rastreado)
bun index.ts --dry-run            # quantas contas/workers entrariam
```

Confira também:

- `.env`: `MONGO_URI`, `CONTROL_TOKEN`, `MC_*`, `PROXY_FILE`, `REQUIRE_PROXY=true`.
- Flags da wave 2 (opcionais, default off): `AUTO_FOLLOW`, `AUTO_PVP`,
  `AUTO_PVP_MODE`, `FOLLOW_LEADER`, `PVP_RANGE`, `SQUAD_NAMES` — ver §11.
- `proxies.txt`: **ISP/residencial BR**, 1 IP por conta. Hoje há **51 IPs de
  datacenter** no arquivo — não serve; compra/qualificação em
  `docs/PROXY-PURCHASE.md` (50 + 5 spare).
- IPs novos já testados com `bun tools/proxy-bench.ts --live --file proxies.txt`
  (ou o probe de health check): todos `ok`, latência aceitável, nenhum
  datacenter/VPN.
- **Servidor próprio** de teste provisionado (Paper 1.8.8/protocolo 47 ou 1.8.9) e `MC_HOST`
  apontando para ele; Terraform/provisionamento em `docs/DEPLOY-CHECKLIST.md`
  §11.1.
- Contas no Mongo com `online:false` e `banned:true` para as queimadas.
- `docker compose -f deploy/docker-compose.yml config` sem erro.

> O `--dry-run` só lista o plano; ele **não** reserva contas nem conecta.

## 2. Canário (5 bots, 1 por processo)

Objetivo: provar login, anti-bot, proxy e follow **com o menor blast radius**, no
**seu servidor** de teste (pré-requisitos em §3.1), nunca no Mush.
Um bot por worker espaça as conexões por `WARMUP_MS`.

`.env`:

```dotenv
WORKERS=5
BOTS_PER_WORKER=1
BOT_LIMIT=5
WARMUP_MS=5000
REQUIRE_PROXY=true
```

Suba:

```bash
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f worker
```

Confirme o control plane (de outro terminal):

```bash
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" \
  http://127.0.0.1:8787/bots
```

**Go/no-go — observe 30–60 min.** Só avance se *todos* forem verdade (tabela
completa de métricas em §3.3):

| Sinal | Verde | Aborte se |
|---|---|---|
| Spawn | 5/5 `online`, sem `windowOpen` travado | captcha repetido ou bot preso em `connecting` |
| Proxy | 1 `host:port` distinto por bot | qualquer bot `direto` ou IP repetido |
| Reconexão | poucas tentativas, backoff crescente | storm de `reconnect`/`attempts` subindo rápido |
| Kicks | 0 `vpn`/`banned` | kick por VPN/ban ou kick em 2+ bots |
| Comportamento | follow e ordens respondem no painel | bot não segue nem obedece ordem explícita |
| Tick | sem `uncaught`/erro repetido no log | erro em loop |

Abortar (ordem importa):

```bash
# 1) para a ação de todos (mantém online, sem combate)
curl -fsS -X POST http://127.0.0.1:8787/commands \
  -H "Authorization: Bearer $CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{"type":"STOP","all":true,"payload":{"reason":"canary-abort"}}'

# 2) desce a frota de forma graciosa
docker compose -f deploy/docker-compose.yml stop worker
```

Se o control plane não responder, pule direto para o passo 2 (o `stop` manda
`SIGTERM`; o supervisor encerra os workers). Claims não confirmados viram
`online:false` no próximo boot (reaper de 15 min como rede de segurança).

## 3. Ramp 5 → 10 → 25 → 50 (servidor próprio)

A subida é no **seu servidor** de teste (Paper 1.8.8/protocolo 47 ou 1.8.9, `MC_HOST` próprio), nunca
no Mush. Cada estágio é um **recreate** do worker; a capacidade real é
`WORKERS × BOTS_PER_WORKER` e `BOT_LIMIT` é o teto de contas. O `WARMUP_MS` só
espaça **workers** — bots dentro do mesmo worker sobem juntos.

### 3.1 Pré-requisitos (fechar antes do R1)

| Item | Critério | Como conferir |
|---|---|---|
| Servidor | Paper **1.8.8** (protocolo 47, compatível com 1.8.9) ou 1.8.9 no **seu** host; `online-mode=false` + auth do teste, whitelist, `spawn-protection=0`, `view-distance=6` | `mc-health`/console; login manual |
| Throttle | `connection-throttle: -1` **no staging** (ou `WARMUP_MS` maior que o throttle) | `bukkit.yml` |
| Contas | estoque separado do de cadastro; `online:false`; senha única por conta | Mongo/console |
| Proxies | **50 ISP BR + 5 spare** qualificados, 1 IP por bot; `REQUIRE_PROXY=true` | `proxies.txt` + §6 do PROXY-PURCHASE |
| Env | `MC_HOST/PORT`, `CONTROL_TOKEN`, `MONGO_URI`, `WORKERS`, `BOTS_PER_WORKER`, `BOT_LIMIT`, `WARMUP_MS` | `bun index.ts --dry-run` |
| Observabilidade | `/health`, `/bots`, `/fleet`, logs, `docker stats` | curl + dashboard |
| Rollback | tag/commit anterior e `.env` do estágio anterior anotados | §3.4 |

> `MC_HOST` aponta para o **seu** servidor. O guard de load test
> (`ALLOW_PUBLIC_TARGET`) é só para o teste de carga; ele não autoriza apontar a
> frota para o Mush — isso continua proibido.

### 3.2 Estágios e cadência

| Estágio | `WORKERS` | `BOTS_PER_WORKER` | `BOT_LIMIT` | `WARMUP_MS` | Segurar antes de avançar |
|---|---|---|---|---|---|
| Canário | 5 | 1 | 5 | 5000 | 30–60 min sem kick |
| R1 | 10 | 1 | 10 | 5000 | 2–4 h estável |
| R2 | 5 | 5 | 25 | 5000 | 4–6 h estável |
| R3 | 5 | 10 | 50 | 3000–5000 | soak de 2 h + 24 h de observação |

Antes do ramp no servidor remoto, rode o **canário rápido local** (Paper em
Docker/Podman, 5→10→25→50, 30 s por estágio) para pegar regressão de cliente:

```bash
./scripts/canary.sh
DURATION_SECONDS=45 CANARY_STAGES="5 10 25 50" ./scripts/canary.sh
```

Isso valida carga/login no Paper local — **não** substitui o ramp no seu
servidor, que é quem exercita latência, conta e proxy reais.

Aplicar um estágio:

```bash
# edite .env (tabela acima) e recrie SÓ o worker:
docker compose -f deploy/docker-compose.yml up -d --force-recreate worker
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/bots
```

Registre o estágio no Hive (telemetria/painel):

```bash
curl -fsS -X POST http://127.0.0.1:8787/fleet/ramp \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H "content-type: application/json" \
  -d '{"count":25,"staggerMs":5000}'
```

> Quem **sobe processos** é o supervisor (`WORKERS`/`BOTS_PER_WORKER`/`BOT_LIMIT`).
> `/fleet/ramp` e `/fleet/canary` registram estágio/telemetria e agendam passos
> de launch; **não** mudam o número de processos e não enviam `FOLLOW`/`ATTACK`.
> O ramp real é por env + recreate. `staggerMs=0` dispara todos os passos juntos.

### 3.3 Go/No-Go por estágio

Vale para todos os estágios; o que muda é o **tempo de observação**. Só avance
com **tudo verde** durante a janela inteira do estágio.

| Métrica | Verde (Go) | Amarelo (segura, investiga) | Vermelho (rollback) |
|---|---|---|---|
| Online | 100% do esperado | 90–99% por < 5 min | < 90% por > 5 min |
| Kick VPN/ban/restrito | 0 | 1 isolado | ≥ 2 ou qualquer "IP restrito" |
| Proxy | 1 `host:port` distinto por bot | 1 bot sem proxy | IP repetido ou `no_free_proxy` |
| Reconexão | ≤ 1,2 tentativa/bot, sem storm | 1,2–2 e estável | > 2 ou `attempts` subindo em loop |
| Latência p95 | < 150 ms | 150–250 ms | > 250 ms |
| CPU do host | < 75% | 75–90% | > 90% sustentado |
| RAM do host | < 70% | 70–85% | > 85% ou OOM |
| TPS (servidor) | ≥ 19,5 | 18–19,5 | < 18 |
| Logs | 0 `uncaught` em loop | erro isolado | erro repetido/loop |
| Comportamento | follow/stop respondem | 1 bot não responde | ordem ignorada em vários |

Referência de CPU: 50 bots ≈ **283%** (≈ 2,8 cores) no Paper local; num host de
4 vCPU isso é ~71%, por isso o verde vai até 75%.

Janelas: canário 30–60 min; R1 2–4 h; R2 4–6 h; R3 2 h de soak + 24 h de
observação. **No-Go** = qualquer vermelho, ou amarelo que persiste por 2
medições seguidas. Não “compense” reiniciando tudo: pare e investigue.

### 3.4 Rollback de estágio

Gatilhos: qualquer vermelho da §3.3; ban/vpn/“IP restrito”; `no_free_proxy`;
proxy duplicado; bot preso em `connecting` em massa; deploy com regressão.

```bash
# 1) para a ação (frota continua online, sem combate)
curl -fsS -X POST http://127.0.0.1:8787/fleet/stop-all \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H "content-type: application/json" \
  -d '{"reason":"rollback-stage"}'

# 2) volte o .env para o estágio anterior (WORKERS/BOTS_PER_WORKER/BOT_LIMIT)
# 3) recrie o worker
docker compose -f deploy/docker-compose.yml up -d --force-recreate worker

# 4) valide
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/bots
```

Se o estágio anterior também falhar: `docker compose ... stop worker`, troque o
IP/proxy suspeito e só então recomece no canário. Se a regressão for de imagem,
volte a tag anterior (`IMAGE_TAG=... up -d --force-recreate`). Registre:
estágio, hora, métrica que disparou, proxy/IP e ação.

### 3.5 O que falta antes do 50 (wave 6)

Fechados na wave 6: porta do perfil `split`, `TelemetryCollector` no Hive,
`try/catch` do fleet/API, fail-closed de `isRequestAuthorized`, `sprint`/`jump`
no prep e cast de `TacticsBot`. Pendências:

| Pendência | Estado | Impacto no ramp |
|---|---|---|
| **Proxies ISP BR** | `proxies.txt` atual tem 51 IPs de datacenter com credencial compartilhada; compra/qualificação não feitas | o pool não cobre 50 bots (`REQUIRE_PROXY=true` barra o que ficar sem IP); no alvo real, ASN de datacenter também é recusado; ver `docs/PROXY-PURCHASE.md` |
| **Terraform** | templates Hetzner/Oracle existem, mas não foram aplicados; sem `terraform.tfvars`, sem state remoto; SSH CIDR é obrigatório | VPS/firewall manuais; Hetzner default é `ash` (EUA) — para BR, usar Oracle `sa-saopaulo-1` ou provedor BR |
| Higiene | `.gitignore` sem `*.pem`/`proxies.dead.txt` | risco de comitar chave/lista morta; adicionar antes das chaves |
| Comandos | `HEAL`, `SET_LEADER` e `SET_SQUAD_TARGET` caem em `unsupported_command` (P1) | o ramp usa `FOLLOW`/`ATTACK`/`STOP`/`REGROUP`; não dependa dos três |
| API `/fleet/*` | `stopAll` sem `try/catch` (P2) | se o endpoint falhar, use `docker compose stop worker` (§4.2) |
| Canário local | `scripts/canary.sh` precisa de Docker/Podman e imagem Paper | rode antes do servidor remoto; falha ali = não suba |

> Enquanto proxies e Terraform não fecharem, o ramp válido é **local/staging**
> (Paper do `test/e2e` ou seu servidor de teste). Não há “produção no Mush”.

> Não use `docker compose up --scale worker` para escalar: réplicas consultam o
> mesmo estoque do Mongo e podem pegar as mesmas contas. O ramp é por env.

## 4. Stop-all, pausa e drenagem

### 4.1 Parar o combate/ação (frota continua online)

Kill switch canônico (cancela ramp/canary, despacha `STOP` para todos):

```bash
curl -fsS -X POST http://127.0.0.1:8787/fleet/stop-all \
  -H "Authorization: Bearer $CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{"reason":"stop-all"}'
```

Equivalente por comando:

```bash
curl -fsS -X POST http://127.0.0.1:8787/commands \
  -H "Authorization: Bearer $CONTROL_TOKEN" \
  -H "content-type: application/json" \
  -d '{"type":"STOP","all":true,"payload":{"reason":"stop-all"}}'
```

`STOP` cancela pathfinder, PvP e estados de controle do bot. **Atenção:** com
`AUTO_FOLLOW`/`AUTO_PVP` ligados, o controller tático pode reassumir no tick
seguinte. Para pausa de verdade, use as flags `false` (e recrie o worker) ou
desça a frota em 4.2. `all:true` é o alvo; também existem `botId`, `botIds` e
`squad`.

### 4.2 Pausa total (drenar e descer)

1. `STOP all` (4.1) e confira no `/bots` que ninguém está em `engage`.
2. `docker compose -f deploy/docker-compose.yml stop worker`.
3. Confirme no Mongo que as contas voltaram a `online:false` (ou aguarde o
   reaper de 15 min no próximo boot).
4. Para voltar: `docker compose -f deploy/docker-compose.yml start worker`.

### 4.3 Último recurso

```bash
docker compose -f deploy/docker-compose.yml kill worker   # sem shutdown gracioso
docker compose -f deploy/docker-compose.yml stop worker
```

Use `kill` só se o processo estiver travado; ele não dá `bot.quit()`.

## 5. Monitoração

| O que | Como | Alarme (investigar) |
|---|---|---|
| Saúde | `GET /health` (sem auth) | `botsOnline` < 90% do esperado por > 5 min |
| Estágio | `GET /fleet` (Bearer) | ramp/canary parado, `lastStopAll` inesperado |
| Frota | `GET /bots` (Bearer) | bot `online:false` preso, `attempts` subindo |
| Logs | `docker compose ... logs -f worker` | `kicked`, `vpn`, `banned`, `no_free_proxy`, `error` |
| Proxy | `/bots` campo `proxy` | IP repetido, `null` com `REQUIRE_PROXY=true` |
| Latência | `/bots` / painel | > 250 ms média ou p95 |
| Painel | `http://<host>:8787/` | cards `is-stale` > 15 s, estados `error`/`banned` |

O painel usa `/ws` e reconecta sozinho; se ficar cinza, o Hive caiu ou o token
está errado (o token vai no upgrade).

## 6. Troca/quarentena de proxy

1. `STOP` nos bots afetados (ou stop-all se for o pool inteiro).
2. Remova/edite a linha ruim em `proxies.txt` (formato `host:port:user:pass`).
3. `docker compose -f deploy/docker-compose.yml up -d --force-recreate worker`
   (o pool recarrega o arquivo no boot).
4. Valide o novo IP com o probe antes de recolocar no ar.
5. Nunca deixe dois nicks no mesmo IP: o pool deve recusar, mas confira em
   `/bots`.

O estado de score/cooldown é em memória por processo; recriar o worker zera.
Isso é intencional: depois de ban wave, quarentena é manual (tire do arquivo).

## 7. Ban wave / storm de kick

Sintomas: vários `kicked`, `banned:true` no Mongo, `n` bots caindo juntos,
`attempts` disparando.

1. **Stop-all** (4.1) e **desça a frota** (4.2). Não reinicie ainda.
2. Marque as contas banidas (`banned:true` já é automático no evento de ban).
3. Tire do `proxies.txt` todo IP que tomou kick por VPN/ban.
4. Reduza o estágio do ramp (volte ao canário) e use IPs novos qualificados.
5. **Rotacione credenciais** se houver suspeita de vazamento (Mongo/senhas).
6. Só então suba 5; se repetir, pare e revise ASN/subnet e fingerprint
   (`research/antibot.md`) — não é problema de código.

## 8. Testes e simulação (local, sem jogo)

```bash
bunx tsc --noEmit                    # typecheck
bun test                             # suíte unit/sim (0 fail)
bun test/pvp/sim.ts                  # 1v1 / 2v2 / 5v5 (tático vs vanilla)
bun test test/scripts/loadtest.test.ts  # guard de alvo do load test
bun apps/dashboard/smoke-test.ts     # contrato WS do painel (mock)
bun apps/dashboard/mock-server.ts    # painel + frota fake em :8787
bun index.ts --dry-run               # plano sem conectar
```

O gate de PvP da wave 2 é **5v5 ≥ 70%** de vitória do time tático contra
vanilla+stew na simulação (`bun test/pvp/sim.ts`). A sim é determinística por
seed e **não** mede anti-cheat nem latência real.

Load test / E2E local (Paper em Docker, **nunca** Mush):

```bash
bun scripts/e2e-local.ts                                  # 10 bots / 60s
BOTS_PER_JOB=25 DURATION_SECONDS=60 bun scripts/e2e-local.ts
BOTS_PER_JOB=50 DURATION_SECONDS=45 bun scripts/e2e-local.ts
bun test test/scripts/loadtest.test.ts                    # guard do alvo
```

Referência medida: 10/10, 25/25 e 50/50 online; 50 bots ≈ 283% de CPU e
~1,2 GiB no container Paper (`research/perf-local.md`). O guard recusa
`*.mush.com.br`/`mushmc.com.br`/`131.196.198.49` e exige
`ALLOW_PUBLIC_TARGET=true` para host público — não use o opt-in para terceiros.

Se a sim falhar um invariante (soma de wins/losses, hit rate fora de 0–1,
mortes ≠ kills), é bug de simulação: não “conserte” o número esperado; abra
tarefa para o dono do PvP.

## 9. Deploy, update e rollback

O passo a passo completo (gates, build, segredos, canário, assinatura) está em
**`docs/DEPLOY-CHECKLIST.md`**. Resumo:

Update:

```bash
git pull
bun install
bunx tsc --noEmit && bun test
docker compose -f deploy/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:8787/health
```

Rollback (imagem/tag anterior ou commit anterior):

```bash
# com combate: stop-all antes de recriar
curl -fsS -X POST http://127.0.0.1:8787/fleet/stop-all \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H "content-type: application/json" \
  -d '{"reason":"rollback"}'

git checkout <commit-bom>
docker compose -f deploy/docker-compose.yml up -d --build --force-recreate
curl -fsS http://127.0.0.1:8787/health
```

Sempre: canário de 5 após qualquer deploy que toque `src/worker`, `src/behavior`
ou `src/pvp`. Rollback não dispensa o stop-all se a frota estiver em combate.

## 10. Troubleshooting rápido

| Sintoma | Causa provável | Ação |
|---|---|---|
| `MONGO_URI não configurada` | `.env` ausente/incompleto | copie `.env.example`, preencha, suba de novo |
| `401 Unauthorized` | token ausente/errado | use `Authorization: Bearer $CONTROL_TOKEN` |
| `/health` ok, `/bots` vazio | nenhum worker registrou | veja logs do worker; dry-run para conferir contas |
| `no_free_proxy` | pool sem IP livre/quarentena | troque/adiciona proxy, recrie o worker |
| Bot preso em `connecting` | proxy morto ou servidor offline | probe no IP; confira `MC_HOST/PORT` |
| Captcha em loop | anti-bot/fingerprint | desacelere ramp, revise skin/cabeça; pare o bot |
| `STOP` não para | ordem não chegou ao worker **ou** auto reassumiu | confira `/health`/token; com `AUTO_*` ligado use flags off ou compose stop |
| Painel cinza | WS caiu/token | recarregue com `?token=...`; veja log do Hive |
| Bots “fantasma” online no Mongo | shutdown forçado | aguarde reaper (15 min) ou libere manual |

## 11. Referência rápida — flags da wave 2

| Flag | Default | Efeito | Cuidado |
|---|---|---|---|
| `AUTO_FOLLOW` | `false` | segue `FOLLOW_LEADER` sem comando | líder ausente = bot parado |
| `AUTO_PVP` | `false` | liga percepção/brain de combate | `retaliate` reage; `aggressive` inicia luta |
| `AUTO_PVP_MODE` | `retaliate` | `retaliate` ou `aggressive` | `aggressive` aumenta exposição/risco de ban |
| `FOLLOW_LEADER` | `""` | nick do líder (vence `LEADER_NAMES`) | use o nick exato, case-sensitive |
| `PVP_RANGE` | `12` | alcance do target selector (blocos) | alto demais = engaja longe e atravessa grupo |
| `SQUAD_NAMES` | `""` | CSV de nicks da party/squad (formação/assist) | mesmo roster em todos; não duplique nicks |

`STOP`/ordem explícita não desligam a automação: o controller tático pode
reassumir no tick seguinte. Pausa total = `AUTO_*` off + recreate, ou descer a
frota. Flags são lidas no boot do worker; mudou, recrie o worker. Detalhes
técnicos em `README.md` (wave 2) e `docs/ROADMAP.md` (§13).

## 12. Limitações conhecidas e bloqueio do Mush

| Limitação | Impacto na operação | Contorno |
|---|---|---|
| **Nada valida contra o Mush** | anti-cheat/latência reais desconhecidos | canário/ramp no servidor próprio; Mush não validado |
| 5v5 é o teto do gate de PvP | 50 bots em CTF não têm aceite de combate | simula até 5v5; medir no canário |
| LOS conservador / foco ≤ 3 por alvo | bot pretere alvo visível e sobra gente sem alvo | aceito na wave 2; ajustar só com evidência |
| LOS conservador / foco ≤ 3 por alvo | bot pretere alvo visível e sobra gente sem alvo | aceito na wave 2; ajustar só com evidência |
| Control plane single-host | `--scale worker` pode duplicar contas | `WORKERS`/`BOTS_PER_WORKER` por env; 1 container |
| P1 residuais (chat `system`, `markOnline`, comandos `HEAL`/`SET_*`, `.gitignore`) | bordas de auth/shutdown/estado | não usar esses comandos; ver §13 |
| `proxies.txt` no host | segredo em bind mount | `chmod 600` + rotação; secret manager é dívida |
| Imagem > 400 MB | deploy mais lento | aceito; enxugar deps é dívida |

**Bloqueio do Mush (não negociável):** nenhum teste, probe, load test ou bot de
validação conecta em `mush.com.br`, `mushmc.com.br` ou `131.196.198.49`. A
validação é sim, bot fake, Paper local ou o **seu** servidor de teste. Se um
passo exigir "testar no Mush para confirmar", ele está fora de escopo — pare e
registre como risco.

## 13. Estado das waves 5–6 (snapshot 2026-12-12)

| Item | Estado | Evidência |
|---|---|---|
| P1 `test_proxies.ts` (vazamento `user:pass`, `mushmc.com.br`) | **fechado** | `proxyLabel` + regex `isMush` + `ALLOW_MUSH` |
| P1 flake `supervisor.test.ts` | **fechado** | portas por PID + `waitUntil` |
| P1 integração tática + teardown no `end` + `sprint`/`jump` | **fechado** | Leader/Squad/Combo; `teardown`; `hasComboPlugin()` |
| P1 `NaN` em `target`/`combo`/`brain` + cleanup `DEAD` | **fechado** | sanitização + reset de selector/slots/foco |
| P1 fleet wiring + TTL do `ControlBus` + `try/catch` | **fechado** | `onLaunchBot`/`onStopAll`; `prune()`; `settleFailure()` |
| P1 `TelemetryCollector` no Hive | **fechado** | `hive.ts` usa `new TelemetryCollector()` |
| P1 `isRequestAuthorized` fail-closed | **fechado** | `allowUnauthenticated ?? false` |
| P1 porta do perfil `split` | **fechado** | só `hive` publica `8787` |
| P1 chat `position === "system"` | **aberto** | gates só bloqueiam `"chat"` |
| P1 flush de `markOnline` no shutdown | **aberto** | shutdown espera o worker, não os writes pendentes |
| P1 comandos `HEAL`/`SET_LEADER`/`SET_SQUAD_TARGET` | **aberto** | caem em `unsupported_command` |
| P2 `.gitignore` sem `*.pem`/`proxies.dead.txt` | **aberto** | adicionar antes de gerar chave/lista morta |
| Loadtest guard / E2E / canário local / checklist | **fechado** | guard + `scripts/canary.sh` + `docs/DEPLOY-CHECKLIST.md` |

**Gate das waves 5–6:** sem P0. Medição: `tsc` exit 0, **453/453 testes** em 40
arquivos, `sim.ts` 100% vs raw e 65%/80%/90% vs stew, secret scan
`--tracked-only` exit 0. `reviews/wave5-final2.md` e `reviews/wave6-final.md`
aprovaram o merge com P1/P2 residuais.

### 13.1 Wave 6 — ramp no servidor próprio

Docs de ramp prontos (§3): estágios, Go/No-Go por métrica e rollback de estágio.
A **execução** está bloqueada por:

1. **Proxies:** `proxies.txt` ainda tem 51 IPs de datacenter; faltam 50 ISP BR +
   5 spare comprados/qualificados (`docs/PROXY-PURCHASE.md`).
2. **Servidor/Terraform:** Paper próprio precisa estar provisionado; os templates
   Terraform (Hetzner/Oracle) não foram aplicados e o default Hetzner (`ash`) não
   é BR — ver `docs/DEPLOY-CHECKLIST.md` §11.1.

Enquanto isso, o ramp válido é local (`test/e2e/local-server`). **Nunca** no Mush.
