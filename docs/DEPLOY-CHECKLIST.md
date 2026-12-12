# Deploy checklist — mush-bot (VPS única)

> Última revisão: **2026-12-12** (wave 6). Público: quem vai colocar a frota no ar
> sem ter escrito o código.
>
> **Isto não é um teste contra o Mush.** O deploy sobe o stack e valida contra
> Paper local/staging. Qualquer passo que aponte `MC_HOST` para o Mush está
> errado — o guard de load test e o `test_proxies.ts` bloqueiam, e a regra do
> briefing continua valendo (§10).

Use junto com: [RUNBOOK.md](./RUNBOOK.md) (canário/ramp), [deploy/README.md](../deploy/README.md)
(stack Docker), [SECURITY-ROTATION.md](./SECURITY-ROTATION.md) (segredos) e
[PROXY-PURCHASE.md](./PROXY-PURCHASE.md) (IPs).

---

## 0. Pré-requisitos

- [ ] Acesso SSH à VPS e Docker 24+ com Compose v2.24+ (`docker compose version`).
- [ ] Host de referência: **1 VPS 8 GB / 4 vCPU** (~50 bots; rede é o gargalo).
- [ ] **Servidor próprio** de teste: Paper 1.8.8 (protocolo 47, compatível com
      1.8.9) ou 1.8.9, `MC_HOST` do seu host (nunca Mush), `online-mode=false` +
      auth de teste, whitelist, `spawn-protection=0`, `connection-throttle: -1`
      no staging.
- [ ] Repo clonado no host; `bun` disponível para os gates (ou rode os gates antes
      de empacotar).
- [ ] Janela combinada: deploy com frota parada; ninguém em combate.
- [ ] Você sabe o commit/tag que está subindo (`git rev-parse --short HEAD`).

---

## 1. Gates de código (host ou CI)

Rodar na raiz do repo. **Não avance com qualquer gate vermelho.**

```bash
bun install
bunx tsc --noEmit                    # exit 0
bun test                             # 0 fail
bun test/pvp/sim.ts                  # 5v5 tático >= 70% vs vanilla+stew
bun apps/dashboard/smoke-test.ts     # contrato WS do painel (mock)
bun test test/scripts/loadtest.test.ts  # guard de alvo do load test
bun tools/secret-scan.ts --tracked-only # exit 0 (working tree rastreado)
bun index.ts --dry-run               # plano sem conectar/reivindicar
```

- [ ] `tsc` exit 0.
- [ ] `bun test` 0 fail.
- [ ] `sim.ts` 5v5 ≥ 70% (gate da wave 2).
- [ ] `loadtest.test.ts` verde (7/7) — prova que o guard recusa Mush.
- [ ] `secret-scan --tracked-only` exit 0 (0 achados; ver §3.3).
- [ ] `--dry-run` mostra o número esperado de workers/contas e **não** conecta.

> Se qualquer gate falhar (tipo, teste, sim, guard), **pare**: o deploy não é o
> lugar de descobrir regressão. Veja §11.

---

## 2. Build e configuração do stack

```bash
docker compose -f deploy/docker-compose.yml config >/dev/null   # YAML + env válidos
docker build -f deploy/Dockerfile -t mush-bot:$(git rev-parse --short HEAD) .
docker compose -f deploy/docker-compose.yml up -d --build
```

- [ ] `compose config` sem erro (mostra os serviços `worker` e, no perfil `split`, `hive`).
- [ ] Build conclui; anote a tag (`IMAGE_TAG`) para rollback.
- [ ] `proxies.txt` existe na raiz e é montado read-only (`create_host_path: false`
      faz o `up` falhar se faltar — é intencional).
- [ ] `.dockerignore` mantém `.env`, `.git`, `node_modules` e `proxies.txt`
      fora da imagem.

Notas de build:
- A imagem passa de 400 MB por causa de `minecraft-data`/`prismarine-viewer`;
  é dívida conhecida, não bloqueia deploy.
- Em Oracle ARM + x86: `docker buildx build --platform linux/amd64,linux/arm64`.

---

## 3. Segredos e ambiente

### 3.1 `.env` (raiz, fora do git)

```bash
cp .env.example .env
chmod 600 .env
```

Preencher/ conferir:

- [ ] `MONGO_URI` — usuário **novo** pós-rotação, escopo `readWrite` no banco
      `accounts`; Network Access só com IPs da VPS.
- [ ] `CONTROL_TOKEN` — token longo e único (não o placeholder).
- [ ] `MC_HOST` / `MC_PORT` — **Paper local/staging**, nunca Mush.
- [ ] `MC_VERSION=1.8.9`, `MC_AUTH` conforme o servidor de teste.
- [ ] `PROXY_FILE=proxies.txt`, `REQUIRE_PROXY=true`.
- [ ] `WORKERS`, `BOTS_PER_WORKER`, `BOT_LIMIT`, `WARMUP_MS` coerentes com o
      estágio (canário: 5×1; ver RUNBOOK §3).
- [ ] `CONTROL_BIND=127.0.0.1` (padrão). Só abra `0.0.0.0` atrás de firewall.

### 3.2 Segredos no host

- [ ] `proxies.txt` com `chmod 600`, dono do usuário do deploy.
- [ ] Nenhum segredo em `deploy/` ou na imagem.
- [ ] Rotação pendente? Ler [SECURITY-ROTATION.md](./SECURITY-ROTATION.md).
      Histórico antigo do git ainda contém credenciais: **rotacione antes de
      operar com conta real**.

### 3.3 Scanner

- [ ] `bun tools/secret-scan.ts --tracked-only` → exit 0 (arquivos rastreados).
- [ ] Sem a flag, o único achado aceitável é `proxies.txt` (52 credenciais
      reais, **não** rastreado). O arquivo deve migrar para secret manager e ser
      apagado do disco/CI depois da rotação (§3.2).

---

## 4. Rede e firewall

- [ ] `8787` publicado só em `127.0.0.1` (ou firewall fechado).
- [ ] SSH restrito a CIDRs explícitos (`allowed_ssh_cidrs`); Terraform recusa
      `0.0.0.0/0` e `::/0` — não contorne.
- [ ] Saída liberada para SOCKS5 dos provedores e para o Mongo Atlas.
- [ ] Nenhuma porta de jogo exposta; os bots só fazem saída.

---

## 5. Proxies

> **Estado atual (wave 6):** `proxies.txt` tem **51 IPs de datacenter** com
> credencial compartilhada — não serve para o ramp. A compra/qualificação dos
> **50 IPs ISP BR + 5 spare** está pendente (plano em `docs/PROXY-PURCHASE.md`).

- [ ] `proxies.txt` com **1 IP ISP/residencial BR por bot** (sem datacenter;
      ver `research/antibot.md`).
- [ ] 50 IPs em uso + 5 de reserva, de ≥ 4 ASNs e ≤ 1 por /24
      (`PROXY-PURCHASE.md` §4).
- [ ] IPs qualificados (hosting/proxy/VPN falsos, geo BR, latência aceitável) —
      ver `PROXY-PURCHASE.md` §6.
- [ ] Nenhum IP repetido; pool ≥ número de bots.
- [ ] Formato `host:port:user:pass`, uma linha por proxy; `chmod 600`.
- [ ] `REQUIRE_PROXY=true` — bot sem proxy não sobe.
- [ ] Credenciais novas (pós-rotação), não as que vazaram no histórico.
- [ ] `proxies.txt` fora do git e da imagem (bind mount read-only).

> Regra: **nunca** use o IP de gameplay para cadastro, e não rode dois bots no
> mesmo IP.

---

## 6. Subida e verificação

```bash
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f worker
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/bots
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/fleet
```

- [ ] `worker` (e `hive`, se split) `healthy`.
- [ ] `/health` responde 200 sem token.
- [ ] `/bots` lista os nicks esperados com `online:true`.
- [ ] `/fleet` mostra o estágio (canário/ramp) e `lastStopAll` coerente.
- [ ] Dashboard em `http://<host>:8787/?token=...` conecta no `/ws`.
- [ ] Logs sem `uncaught`, `no_free_proxy`, `vpn`, `banned` em loop.

Se o healthcheck do worker falhar, o entrypoint verifica o filho do tini e
**não** cai para PID 1 (falha explícita). Veja `deploy/entrypoint.sh`.

---

## 7. Canário e ramp no servidor próprio

A subida é **5 → 10 → 25 → 50** no seu servidor de teste (nunca Mush). Cada
estágio é um recreate do worker; o supervisor lê `WORKERS × BOTS_PER_WORKER`.

Antes do servidor remoto, rode o **canário local** do §8
(`scripts/canary.sh`, 5→10→25→50 em Paper Docker): ele valida carga/login, mas
não substitui latência, contas e proxies reais do seu servidor.

| Estágio | `WORKERS` | `BOTS_PER_WORKER` | `BOT_LIMIT` | `WARMUP_MS` | Segurar |
|---|---|---|---|---|---|
| Canário | 5 | 1 | 5 | 5000 | 30–60 min |
| R1 | 10 | 1 | 10 | 5000 | 2–4 h |
| R2 | 5 | 5 | 25 | 5000 | 4–6 h |
| R3 | 5 | 10 | 50 | 3000–5000 | soak 2 h + 24 h |

```bash
# edite .env, recrie só o worker e confira:
docker compose -f deploy/docker-compose.yml up -d --force-recreate worker
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/bots
```

**Go/No-Go por estágio** (detalhe em RUNBOOK §3.3). Só avance com tudo verde
durante a janela inteira:

| Sinal | Go | Rollback |
|---|---|---|
| Online | 100% do esperado | < 90% por > 5 min |
| Kick VPN/ban/“IP restrito” | 0 | ≥ 2 ou qualquer “IP restrito” |
| Proxy | 1 distinto por bot | IP repetido ou `no_free_proxy` |
| Reconexão | ≤ 1,2 tentativa/bot | > 2 ou storm |
| Latência p95 | < 150 ms | > 250 ms |
| CPU/RAM do host | < 75% CPU / < 70% RAM | CPU > 90% ou RAM > 85% |
| TPS do servidor | ≥ 19,5 | < 18 |
| Logs | 0 erro em loop | erro repetido |

- [ ] Canário local `scripts/canary.sh` passou 5/10/25/50 (Paper Docker).
- [ ] Canário 5/5, 30–60 min, 0 kick — registrar horário e proxies.
- [ ] R1 10/10, 2–4 h estável — sem IP repetido.
- [ ] R2 25/25, 4–6 h estável — CPU/RAM com folga.
- [ ] R3 50/50, soak de 2 h + 24 h de observação.
- [ ] Evidência por estágio: `/bots` (online/attempts/proxy), `/fleet`, logs,
      `docker stats`, TPS do console.
- [ ] `--force-recreate` usado; **nunca** `--scale worker`.
- [ ] `stop-all` ensaiado **antes** de sair do canário:

```bash
curl -fsS -X POST http://127.0.0.1:8787/fleet/stop-all \
  -H "Authorization: Bearer $CONTROL_TOKEN" \
  -H "content-type: application/json" -d '{"reason":"drill"}'
```

> `/fleet/ramp` e `/fleet/canary` registram telemetria/estágio, mas **não** sobem
> processos. O ramp real é env + recreate. Mantenha `AUTO_FOLLOW`/`AUTO_PVP`
> desligados durante a subida.

---

## 8. Load test local (opcional, mas recomendado antes de ramp grande)

```bash
./scripts/canary.sh                                     # canário 5 → 10 → 25 → 50 bots
bun scripts/e2e-local.ts                                # 10 bots / 60s
BOTS_PER_JOB=25 DURATION_SECONDS=60 bun scripts/e2e-local.ts
BOTS_PER_JOB=50 DURATION_SECONDS=45 bun scripts/e2e-local.ts
```

Baseline do canário local (`DURATION_SECONDS=25 ./scripts/canary.sh`, Paper 1.8.8):
- `5/5` online — CPU média `246.16%`, máx `273.53%`, RAM máx `1103.9 MiB`
- `10/10` online — CPU média `242.38%`, máx `293.0%`, RAM máx `1079.3 MiB`
- `25/25` online — CPU média `250.45%`, máx `286.31%`, RAM máx `1111.0 MiB`
- `50/50` online — CPU média `298.56%`, máx `348.93%`, RAM máx `1216.5 MiB`

- [ ] 50/50 online (`gave_up=0`, sem reconexões extras).
- [ ] Alvo é Paper local (Docker/Podman); **nunca** Mush ou servidor de terceiro.
- [ ] O guard `assertAuthorizedTarget` recusa `*.mush.com.br` e
      `131.196.198.49`; host público exige `ALLOW_PUBLIC_TARGET=true`.
- [ ] Workflow do GitHub Actions usa o mesmo guard e actions pinadas por SHA;
      não rode contra terceiros (ToS).

Referência completa: `research/perf-local.md` e `deploy/loadtest.md`.

---

## 9. Rollback

**Gatilhos:** qualquer vermelho do §7; ban/VPN/“IP restrito”; `no_free_proxy`;
proxy repetido; `online` < 90% por > 5 min; latência p95 > 250 ms; CPU > 90% ou
RAM > 85%; erro em loop; imagem com regressão.

Ordem: parar ação → voltar estágio (env) → se persistir, voltar imagem → validar.

```bash
# 1) kill switch (frota continua online, sem combate)
curl -fsS -X POST http://127.0.0.1:8787/fleet/stop-all \
  -H "Authorization: Bearer $CONTROL_TOKEN" -H "content-type: application/json" \
  -d '{"reason":"rollback"}'

# 2) volte o .env ao estágio anterior (WORKERS/BOTS_PER_WORKER/BOT_LIMIT)
docker compose -f deploy/docker-compose.yml up -d --force-recreate worker

# 3) se o problema for de imagem, volte a tag:
IMAGE_TAG=<tag-boa> docker compose -f deploy/docker-compose.yml up -d --force-recreate

# 4) valide
curl -fsS http://127.0.0.1:8787/health
curl -fsS -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/bots
```

- [ ] Tag anterior e `.env` do estágio anterior anotados.
- [ ] `stop-all` executado antes de recriar (se havia combate).
- [ ] Rollback de estágio testado uma vez (ex.: 10 → 5) antes do R3.
- [ ] Se o estágio anterior também falhar: `stop worker`, troque o IP/proxy
      suspeito, quarantine no ledger e recomece no canário.
- [ ] Registro: estágio, hora, métrica, IP/proxy, ação.
- [ ] Após rollback de imagem: canário de 5 de novo se o diff tocou
      `src/worker`, `src/behavior` ou `src/pvp`.

---

## 10. Bloqueio do Mush (não negociável)

- [ ] `MC_HOST` **não** é `mush.com.br` / `mushmc.com.br` / `131.196.198.49`.
- [ ] Nenhum teste, probe, load test, `test_proxies.ts` ou bot de validação
      conecta no Mush. A validação é local: sim, bot fake, Paper em Docker ou o
      **seu** servidor de teste.
- [ ] `ALLOW_MUSH`/`ALLOW_PUBLIC_TARGET` **não** são usados para contornar isso.
- [ ] Se um passo exigir "testar no Mush para confirmar", ele está fora de
      escopo: pare e registre como risco, não como tarefa.

Motivo: o Mush bloqueia ASN de datacenter/VPN, pune o IP com "IP restrito" e o
teste queima conta/IP. Ver `research/antibot.md` e `README.md`.

---

## 11. Pendências e limitações

### 11.1 O que falta antes do ramp (proxies/Terraform)

Fechados na wave 6: porta do perfil `split`, `TelemetryCollector` no Hive,
`try/catch` do fleet/API, fail-closed da API, `sprint`/`jump` e cast de
`TacticsBot`. Pendências:

| Pendência | Estado (wave 6) | Fecha com |
|---|---|---|
| **Proxies ISP BR** | `proxies.txt` com 51 IPs de datacenter e credencial compartilhada; compra/qualificação não feitas | `docs/PROXY-PURCHASE.md`: 50 IPs + 5 spare, ≥ 4 ASNs, qualificação §6, `chmod 600`, `REQUIRE_PROXY=true` |
| **Terraform** | templates `hetzner/` e `oracle/` existem, mas **não aplicados**: falta `terraform.tfvars`, state (local por padrão, sem backend remoto) e `allowed_ssh_cidrs` | `terraform init/plan/apply` + `deploy/provision.sh`; SSH nunca `0.0.0.0/0` |
| Localização da VPS | Hetzner default `ash` (EUA) → latência alta para BR | usar Oracle `sa-saopaulo-1` ou provedor/região BR |
| Comandos | `HEAL`, `SET_LEADER`, `SET_SQUAD_TARGET` caem em `unsupported_command` (P1) | o ramp usa `FOLLOW`/`ATTACK`/`STOP`/`REGROUP`; não dependa dos três |
| API `/fleet/*` | `stopAll` sem `try/catch` (P2) | se o endpoint falhar, use `docker compose stop worker` (§9) |
| Higiene | `.gitignore` sem `*.pem`/`proxies.dead.txt` | adicionar antes de gerar chaves/lista morta |
| Canário local | `scripts/canary.sh` exige Docker/Podman + imagem Paper | rodar antes do servidor remoto; falha ali = não suba |

> Sem proxies qualificados e sem servidor próprio provisionado, o único ramp
> válido é local (`test/e2e/local-server` e `scripts/canary.sh`). Não existe ramp
> “de produção” contra o Mush.

### 11.2 Limitações conhecidas no deploy

| Limitação | Efeito | Contorno |
|---|---|---|
| Control plane **single-host** | `--scale worker` pode duplicar contas | `WORKERS` por env; split hive/worker ainda incompleto |
| `src/worker/manager.ts` é shim de `index.ts` | sem distribuição de nicks entre hosts | 1 container worker até F2 |
| Imagem > 400 MB | pull/deploy mais lento | aceito; enxugar deps é dívida |
| Redis opcional | multi-host sem pub/sub | single-host funciona; perfil `redis` só quando necessário |
| E2E usa Paper **1.8.8** (protocolo 47) | não é 1.8.9 exato | comportamento de protocolo equivalente; validar PvP na sim |
| TPS via RCON volta `null` | sem TPS no relatório | usar console/Spark 1.8.8 |
| Sem validação real no Mush | anti-cheat/latência reais desconhecidos | canário/ramp no servidor próprio; Mush segue não validado |
| `proxies.txt` no host | segredo em bind mount | `chmod 600` + secret manager é dívida |

---

## 12. Assinatura do deploy

| Item | Responsável | Data | Evidência |
|---|---|---|---|
| Gates (§1) | | | `tsc`/`test`/`sim` logs |
| Build + compose (§2) | | | tag/imagem |
| Segredos/rotação (§3) | | | scanner + Atlas |
| Proxies comprados/qualificados (§5) | | | 50+5 IPs, ASN//24 |
| Terraform/provisionamento (§11.1) | | | `terraform output`, firewall |
| Canário local 5/10/25/50 (§8) | | | `scripts/canary.sh` |
| Canário 5 no servidor (§7) | | | `/fleet`, logs 30–60 min |
| R1/R2/R3 10/25/50 (§7) | | | `/bots`, `docker stats`, TPS |
| Rollback de estágio ensaiado (§9) | | | ex.: 10 → 5 + tag anterior |
| Mush block conferido (§10) | | | `MC_HOST` |

Deploy só é “done” com **canário verde + ramp estável + rollback conhecido**.
Sem isso, é “subiu”, não “deployado”.
