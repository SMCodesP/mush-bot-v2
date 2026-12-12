# Mush Bot — Arquitetura, Escala e PvP

> Documento vivo. Fonte de verdade para o time de agentes do canvas MAO.
> Última revisão: 2026-12-12.

## 1. Diagnóstico do estado atual

O repositório é um bot farm de Minecraft para o servidor Mush (`br.mush.com.br` / IP direto `131.196.198.49:25568`), usando:

- **Bun + TypeScript + mineflayer 4.33** (bots em 1.8.9 via proxy SOCKS5).
- **MongoDB Atlas** para estoque de contas (`accounts.created`).
- **@nxg-org/mineflayer-custom-pvp** para combate e **mineflayer-pathfinder** para navegação.
- **Anti-bot** próprio em `events/bypass-antibot.ts` (captcha de cabeças por textura).

Problemas estruturais encontrados:

| # | Problema | Impacto |
|---|----------|---------|
| 1 | `index.ts` divide os nicks em chunks e sobe **N bots no mesmo processo** (`bot-create.ts`) | memória/CPU concentrados, um crash derruba o grupo, GC pausa todos |
| 2 | Proxy escolhido **aleatoriamente** a cada criação, sem health check, sem sticky, sem limite | dois bots no mesmo IP, IP morto reutilizado, kick em cascata |
| 3 | `proxies.txt` tem ~52 IPs de **datacenter do mesmo provedor** | o servidor bloqueia ASN de VPS/VPN ("Tente remover Proxy ou VPN") |
| 4 | Controle por **string de chat** (`message.includes("atacar")`, `"follow"`) | acoplado, sem estado, qualquer jogador que digitar a palavra controla o bot |
| 5 | `swordpvp.attack()` cru, sem seleção de alvo, formação ou coordenação | PvP reativo e previsível; bots brigam 1v1 e morrem |
| 6 | Reconexão recursiva imediata em `kicked`/`error` | storm de reconexão, rate-limit e ban em massa |
| 7 | `process.env(...)` no `controller.ts` (não existe), `process.send(a, b)` com 2 args, `rej(createController(...))` | bugs silenciosos, promessas penduradas |
| 8 | Credenciais do Mongo e senhas de conta **hardcoded** no repo | risco de takeover das contas |
| 9 | Versões inconsistentes: bot em 1.8.9, controller em 1.21.4 | protocolo/física diferentes, PvP quebra |
| 10 | Sem métricas, sem shutdown gracioso, sem backoff, sem limite de concorrência | impossível operar 50 bots com saúde |

## 2. Por que só entram poucos bots hoje

A limitação **não é o número de proxies**; é uma combinação de:

1. **Reputação de IP** — o Mush roda checagem de proxy/VPN/ASN. IP de datacenter é recusado mesmo que o SOCKS5 funcione. Por isso `test_proxies.ts` "passa" na conexão TCP e o bot toma kick no login.
2. **Concorrência de proxy** — sem sticky/limite, 50 bots sorteiam 52 IPs; vários caem no mesmo IP e o servidor derruba a sessão duplicada.
3. **Custo por processo** — cada bot mineflayer carrega mundo, entidades, chunks e física. 50 bots num processo = 3–6 GB e picos de GC; em processos separados = ~80–150 MB/bot.
4. **Anti-bot** — captcha de cabeça e rate-limit de conexão; subir 50 de uma vez dispara o filtro.
5. **Reconexão em storm** — o loop `createBot` sem backoff transforma um kick isolado em dezenas de tentativas por segundo.

## 3. Arquitetura alvo

```
                         ┌──────────────────────────────┐
                         │  Dashboard / Control API      │
                         │  (WS + HTTP, mapa da frota)   │
                         └──────────────┬───────────────┘
                                        │
                         ┌──────────────▼───────────────┐
                         │            HIVE               │
                         │  estado da frota, ordens,     │
                         │  party/squad, targets,        │
                         │  telemetria, proxy pool       │
                         └───────┬──────────────┬────────┘
                                 │ IPC/WS       │ Redis (pub/sub)
                 ┌───────────────▼───┐   ┌──────▼────────────┐
                 │  Worker 1 (5-10)  │   │  Worker N (5-10)  │
                 │  mineflayer bots  │   │  mineflayer bots  │
                 └───────┬───────────┘   └──────┬────────────┘
                         │ SOCKS5 sticky (1 IP por bot)
                 ┌───────▼────────────────────────▼────────┐
                 │        Proxy Pool (health/score)         │
                 └──────────────────┬──────────────────────┘
                                    │
                              br.mush.com.br
```

**Componentes**

- **Hive (control plane)** — processo único, sem bots. Mantém: registro de bots, estado (idle/follow/assist/fight/dead), alvo por squad, party, fila de comandos, telemetria, health dos proxies. Fala com workers por IPC (mesma máquina) ou WebSocket (multi-host).
- **Worker** — processo com 5–10 bots (trade-off memória x isolamento). Um crash isola o grupo. Reinício via supervisor (systemd/PM2/Docker `restart: always`).
- **Proxy Pool** — serviço que testa cada proxy (TCP + handshake Minecraft + latência + kick), dá score, mantém sticky session por bot, cooldown e rotação. **Nunca** dois bots no mesmo IP.
- **Estado compartilhado** — Redis para alvo/party/ordens (pub/sub); Mongo para contas e histórico. Em single-host, EventEmitter/IPC já resolve.
- **Deploy** — imagem Docker única + `docker compose`; 1 VPS de 8 GB roda 50 bots (rede-bound). O Oracle Always Free hoje é **2 OCPU/12 GB** (reduzido de 4/24): cabe a frota **no limite**, desde que com estoque A1, conta **PAYG anti-reclaim** (regra de 7 dias) e zram/swap; o fallback previsível é VPS pago.

## 4. IP, anti-VPN e "passar na segurança"

O que o servidor vê hoje: ASN de datacenter + muitos logins do mesmo bloco + padrão de reconexão. O caminho correto:

1. **Proxy residencial/ISP estático com sessão sticky** — 1 IP por bot, preferencialmente **brasileiro** (latência + geo). Datacenter não passa; TOR não passa.
2. **Aquecimento** — subir 1 bot a cada 2–5 s, com jitter; começar com 5, escalar para 50 ao longo de horas/dias.
3. **Backoff exponencial com jitter** em kick/erro; limite de tentativas por conta; rotação de proxy só após cooldown (não a cada kick).
4. **Fingerprint consistente** — `brand: "vanilla"`, versão 1.8.9 fixa, skins únicas por conta, sem misturar 1.8.9/1.21.4.
5. **Separação cadastro x jogo** — IP de cadastro diferente do IP de gameplay; contas "envelhecidas".
6. **Comportamento humano** — horários, pausas, sessões de 20–90 min, não 24/7; variação de rotação/aim.

**Provedores a avaliar** (residencial/ISP, SOCKS5 com auth e sticky): IPRoyal, Proxy-Seller, Webshare, Bright Data, Oxylabs, Smartproxy. Custo estimado: 50 IPs ISP ≈ US$ 50–150/mês; residencial por GB ≈ US$ 3–8/GB; 50 bots ≈ 5–15 GB/mês.

**TOR**: usar para gameplay é ruim — exit nodes são públicos e bloqueados em massa, latência 100–500 ms destrói PvP, circuitos TCP caem. Só faz sentido para cadastro/registro throttled, nunca para 50 bots em combate.

## 5. Hospedagem: o que faz sentido

> **Revisão Dez/2026:** o free tier encolheu e perdeu folga. O Oracle 2/12 ainda cabe 50 bots
> **no limite** (PAYG anti-reclaim + estoque); o fallback pago é o caminho previsível. GCP
> e2-micro só serve de canário; free tiers de 1 GB não rodam a frota.

| Opção | Veredito |
|-------|----------|
| 1 EC2 por bot | caro, trabalhoso, IPs datacenter — **não** |
| Lambda / Cloud Run | TCP longo, timeout, sem estado persistente — **não** |
| **Oracle Always Free (A1 ARM)** | **viável no limite**: **2 OCPU / 12 GB** (não 4/24, reduzido em Jun/2026), home region fixa, A1 escasso; 50 bots cabem só com **PAYG anti-reclaim** + zram/swap; senão, VPS pago |
| **GCP e2-micro (free)** | **só canário**: 1 GB RAM, 3 regiões US (`us-central1`/`us-west1`/`us-east1`), 1 GB egress; ~5 bots |
| **Fly.io free** | **insuficiente**: US$ 5/mês ≈ 3–8 bots; IP datacenter |
| **GitHub Actions** | **24/7: inadequado** (6 h/job, efêmero, IP Azure, ToS); **burst load test: viável** em repo público (10 jobs × 10 bots, 20 concorrentes no Free, imagem GHCR, `workflow_dispatch`) |
| VPS pago (Hetzner CX32, Contabo VPS S) | **fallback previsível**: 8 GB / 4 vCPU para 50 bots, sem reclaim |
| Multi-VPS | só se precisar de latência regional ou redundância; o gargalo é IP, não CPU |

Free tiers, limites atuais e alternativas: `research/free-hosting.md`. Bancos/listas de
qualificação de proxy e ASN: `research/proxy-databases.md` (critérios práticos já em
`research/antibot.md` §5). Orçamento de RAM/CPU por bot: `research/hosting.md`.

**GitHub Actions — 24/7 × burst:** para a frota 24/7 é inadequado (job de 6 h, runner
efêmero, IP Azure, ToS). Para **load test efêmero do próprio servidor** é tecnicamente viável
em repo público: 10 jobs simultâneos × 10 bots, limite de 6 h/job, **20 jobs concorrentes** no
Free, imagem no GHCR e `workflow_dispatch`. Ressalvas: uso de CI (não hosting contínuo) para
não violar ToS/abuso; IPs Azure são bloqueados no Mush (lá, usar proxy) e, no **seu** servidor,
desligar anti-VPN/limite por IP para o teste medir o bot, não a rede; **10 jobs ≈ 10 IPs**
(um por runner), então 50 bots = 5 jobs × 10 ou 10 jobs × 5. Roteiro em `deploy/loadtest.md`.

Reprodutibilidade: Dockerfile + compose + `terraform`/`ansible` (ou script `deploy.sh`) para não repetir o inferno de espelhar 4 EC2 na mão.

## 6. Rust vale a pena?

- **Bots em Rust agora: não.** O servidor é 1.8.9; `azalea` cobre versões modernas (não 1.8.9), e a física/combate 1.8 (W-tap, crit, knockback) + ecossistema de plugins teria que ser reimplementada. Custo alto, ganho duvidoso enquanto o gargalo é IP/proxy.
- **Supervisor/control plane em Rust/Go: sim, depois.** Se passar de ~100 bots/processos, `tokio` + `axum` + `bollard` (Docker) dá controle fino de memória e reconexão. Até 50–100 bots, Bun/Node resolve.
- **Antes de decidir:** benchmark de CPU/RAM por bot e do GC; se o gargalo for rede/proxy (provável), Rust não muda nada.

## 7. Comportamento natural (substituir comandos de chat)

**Percepção** (`src/behavior/perception.ts`): jogadores próximos, líder, party, dano recebido, saúde, inventário, posição, linha de visão.

**Máquina de estados / utility AI** (`src/behavior/brain.ts`):

```
IDLE → FOLLOW → ASSIST → ENGAGE → SURROUND → RETREAT → HEAL → REFILL → REGROUP
```

- **Follow natural**: formação em anel/coluna atrás do líder; offset rotacionado pelo yaw dele; distância 3–5; separação entre bots; `lookAt` no líder; sprint sincronizado; pular só quando necessário; parar quando o líder para.
- **Auto-retaliação**: monitorar delta de saúde + `entityHurt`; inferir atacante (mais próximo com LOS, ou quem te olha); entrar em `ENGAGE` por N segundos; se o líder apanhar, `ASSIST`.
- **Squad**: alvo compartilhado via Redis/IPC; cada bot recebe um slot (flank/front/back); foco de fogo; recuo coletivo.

## 8. PvP AI (1.8.9)

O plugin já entrega mecânicas boas (strafe, W-tap, crit, predict). O que falta é a **camada tática**:

- **TargetSelector**: distância, ameaça (dano causado a mim/líder), vida, isolamento, classe (arqueiro/healer).
- **Positioning**: anel de cerco raio 2.5–3.5; slots por ângulo; frente corta fuga, flancos fecham; backstab.
- **Combat**: hit a cada ~10 ticks (0.5 s); W-tap para knockback; strafe inteligente; crit de pulo; prever posição por velocidade + ping; manter o alvo em hitstun.
- **"Sem reação"**: negar espaço (cerco), quebrar sprint do alvo, empurrar para parede/void, trocar de alvo quando ele foge, foco focado (2–3 bots por alvo).
- **Recovery**: sopa/refill em `health < 16.5`, recuo para curar, regroup.
- **Config do plugin** (1.8.9): `cps: 16–20`, `tapConfig.mode: "wtap"`, `strafeConfig.mode.mode: "intelligent"`, `critConfig.mode: "hop"`, `rotateConfig.smooth: true`, `followConfig.predictTicks: 4`.
- **Métricas**: hit rate, combo médio, dano causado/sofrido, TTK, mortes, win rate por composição.

## 9. Roadmap

| Fase | Entrega | Critério de aceite |
|------|---------|--------------------|
| 0 | Correções críticas (segredos, process.send, backoff, 1 bot/processo) | `bunx tsc --noEmit` limpo; sem segredo no repo |
| 1 | Proxy pool + health check + sticky | 10 bots, 10 IPs distintos, 0 kick por VPN |
| 2 | Hive + worker + comando via WS | dashboard lista bots e envia `follow/attack/stop` |
| 3 | Behavior engine (follow/assist/retreat) | 10 bots seguem o líder em formação sem colidir |
| 4 | PvP AI (target/positioning/combo) | 5 bots vencem 5 bots vanilla em 70% das simulações |
| 5 | Docker + deploy 1 VPS | 50 bots estáveis por 2 h, com métricas |
| 6 | Rust supervisor (opcional) | 100 bots com CPU/RAM medidas |

## 10. Riscos operacionais

- Ban wave e ToS do Mush: usar contas descartáveis, escalar devagar, nunca derrubar 50 de uma vez.
- Custo de proxy residencial sobe com tráfego; medir GB/bot.
- Anti-cheat pode detectar rotação/aim sintéticos: variar `yawSpeed`, adicionar ruído e latência humana.
- Fornecedor de proxy pode vender IP já queimado: sempre validar no handshake antes de usar.
