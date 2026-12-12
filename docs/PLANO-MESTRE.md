# PLANO-MESTRE — mush-bot

> Documento de consolidação. Fonte única para **decisões, trade-offs, fases, dependências,
> riscos e critérios de aceite**. Não repete o diagnóstico nem o desenho técnico: esses
> vivem em `docs/ARQUITETURA.md` (§1–2 diagnóstico, §3–8 desenho). Regras de trabalho e
> donos de arquivo ficam em `docs/BRIEFING.md`. Mapa de reuso em `research/reuse-map.md`.
>
> Última consolidação: 2026-12-12 (wave 1 + wave 2) · mantido pelo Arquiteto · atualizar
> quando um `research/*.md` trouxer decisão nova (adicionar linha em DEC, não reescrever
> o resto).

---

## TL;DR

- **Alvo:** 50 bots 1.8.9 observáveis — 1 proxy residencial/ISP **BR sticky por bot**, 1 host,
  Hive (sem bots) + workers de 5–10 bots, ordens tipadas (nunca chat).
- **Ordem:** base segura (W0) → proxy pool (W1) → worker/Hive (W2/W3) → comportamento (W4)
  → PvP (W5) → deploy (Fase 5). W6/W7 correm em paralelo.
- **Não bloqueia:** Tor (só cadastro), Rust (bench não justifica a 50 bots), Redis (opcional).
- **Gargalo real:** reputação de IP e alinhamento de contratos — não CPU.
- **Operação:** táticas **opt-in** (default passivo), **canário → ramp** (+ `/ops/*`), party por
  `SQUAD_NAMES` e comando por `LEADER_NAMES`; kick de VPN quarentena o IP (não rotaciona conta).
- **Regra dura:** nada de bot real contra o Mush em teste; segredos saem do repo e são rotacionados.

---

## 0. Como ler / como manter

- **Builders:** antes de codar, leia `BRIEFING.md` → este arquivo (seção 2 e 6) → seu
  `research/reuse-map.md`. Se a sua tarefa contraria uma decisão daqui, **pergunte antes**
  (`mao ask "Arquiteto" "..."`), não decida sozinho.
- **Mudou uma decisão?** Adicione `DEC-xx` novo com status `substitui DEC-yy` e data. Não
  apague o histórico; risco de retrabalho em 6 workstreams paralelos.
- **Novo `research/*.md`:** se trouxer número/medição, cite-o aqui na seção correspondente
  com link; não copie o conteúdo.
- **Estado de entrega:** este plano descreve o **alvo**. O código em `src/**` é entregue por
  workstream em paralelo; status real de implementação está no `git`/PR, **não** neste
  documento (para não envelhecer).

---

## 1. Estado de partida (fatos que ancoram as decisões)

Só o que muda decisão — o detalhe está em `ARQUITETURA.md` §1–2.

- Bot roda **1.8.9**; o `controller.ts` roda **1.21.4** → física/PvP incompatíveis.
- `proxies.txt`: **51 IPs de datacenter, mesmo provedor, mesma credencial** para todos.
- Sem health-check, sem sticky, sem limite por IP → bots colidem no mesmo IP.
- Reconexão recursiva **sem backoff** em `kicked`/`error` → storm de reconexão.
- Controle por substring de chat; qualquer jogador digita a palavra e controla o bot.
- `swordpvp.attack()` cru: sem alvo, formação ou coordenação.
- **Segredos hardcoded**: URI do Mongo com senha (`index.ts`, `bot-create.ts`,
  `controller.ts`), credenciais de proxy no `proxies.txt`, senha de conta (legado).
- Branch `origin/tor`: joga por **Tor local** (SOCKS5 `127.0.0.1:8020-8050`) e subiu para
  **1.18.2**. Útil como referência, **não é o caminho** (ver DEC-04 e DEC-05).

---

## 2. Registro de decisões (DEC)

Legenda de status: **aceita** (vale agora) · **aceita, condicional** (só quando o gatilho
acontecer) · **rejeitada** (documentada para não reabrir sem dado novo).

| ID | Decisão | Status | Racional curto | Reabrir quando |
|----|---------|--------|----------------|----------------|
| DEC-01 | Versão fixa **1.8.9 em todo o sistema** (bots e controller) | aceita | Mush CTF é 1.8.9; misturar quebra física, hitbox e PvP | nunca enquanto o servidor for 1.8.9 |
| DEC-02 | **Segredos saem do repo** para env/`.env` não versionado; **rotacionar** Mongo e senha padrão | aceita | credencial vazada = takeover de contas e do banco | — |
| DEC-03 | **Proxy residencial/ISP estático, sticky, brasileiro**, 1 IP por bot | aceita | datacenter/ASN de VPS é recusado pelo anti-VPN do Mush | se aparecer IP móvel com sticky barato e geo BR |
| DEC-04 | **Tor só para cadastro/registro**, nunca gameplay | rejeitada p/ gameplay | exit nodes públicos e banidos em massa, latência 150–600 ms, circuitos caem | — |
| DEC-05 | **Não mesclar `origin/tor` no main**; tratar como spike arquivado | aceita | move p/ 1.18.2 e mascara proxy; contradiz DEC-01 e DEC-03 | se quisermos só o harness de cadastro |
| DEC-06 | **Hive (control plane) sem bots** + workers com **5–10 bots por processo** | aceita | isola crash, limita GC; 50 bots/processo = 3–6 GB | se medir que agrupar não compensa (ver `research/rust-bench.md`) |
| DEC-07 | Fase 0 começa com **1 bot/processo**, agrupa em 5–10 só após pool+backoff estáveis | aceita | durante bootstrap, isolar kick/IP facilita atribuição de causa | na Fase 2, ao entrar o Hive |
| DEC-08 | Estado single-host via **IPC/WS + `Bun.serve`**; Redis **só** atrás de `CommandBus`/`EventBus`, e **o Hive precisa subir sem ele** | aceita, condicional | 50 bots em 1 host não justificam Redis; Redis pode estar no compose, mas não no caminho obrigatório | ao ir multi-host |
| DEC-09 | **Deploy em 1 host com Docker Compose.** Oracle Always Free hoje é **2 OCPU/12 GB** (reduzido de 4/24 em Jun/2026): **cabe 50 bots no limite** (~7,5–8 GB) só com **PAYG anti-reclaim**, estoque A1 disponível (home region fixa) e zram/swap; sem isso, **VPS pago** (Hetzner CX32 / Contabo) é o caminho previsível. **GCP e2-micro** = só canário (≤5 bots, 3 regiões US, 1 GB egress); **Fly Free** (US$ 5) insuficiente. **GitHub Actions**: inadequada para **24/7** (6 h/job, efêmero, IP Azure/ToS), **aceitável para load test burst** em repo público (10 jobs × 10 bots, 20 concorrentes no Free, GHCR, `workflow_dispatch`), contra servidor próprio com anti-VPN/limite por IP desligados; 50 bots = 5×10 ou 10×5 (`deploy/loadtest.md`) | aceita, **revisada Dez/2026** | requisitos diferentes: frota precisa de VM persistente; load test é efêmero e cabe em CI. Gargalo segue IP/reputação | se o GitHub mudar concorrência/ToS ou o teste passar de ~5 h30 |
| DEC-10 | **Rust não** para bots agora; supervisor em Rust **só** após benchmark | aceita, condicional | `azalea` não cobre 1.8.9; reimplementar física/PvP 1.8 é caro; gargalo é proxy | se CPU/GC por bot for o gargalo medido (>100 bots) |
| DEC-11 | Dashboard em **HTML+TS servido por `Bun.serve`**, sem `express`/`ws`/`socket.io` | aceita | Bun tem HTTP+WS nativos; zero build pipeline | se o painel virar app multi-tela complexo |
| DEC-12 | **Mongo só para contas/histórico**; nunca no caminho crítico de login | aceita | Mongo fora = frota parada hoje (`index.ts` bloqueia no connect) | — |
| DEC-13 | **Backoff exponencial + jitter + circuit breaker** por conta; rotação de proxy só após cooldown | aceita | mata o storm de reconexão e o ban em cascata | — |
| DEC-14 | **Warm-up**: 1 bot a cada 2–5 s com jitter; escalar 5 → 50 em horas/dias | aceita | 50 logins de uma vez disparam o filtro de conexão | — |
| DEC-15 | **Deps**: Bun + TS estrito; libs só atualizam em workstream Deps com `tsc` verde | aceita | evita quebrar 6 builders em paralelo | — |
| DEC-16 | **Nada de bot real contra o Mush em teste**; teste é unitário/simulado/localhost | aceita | risco de ban em massa durante desenvolvimento | — |
| DEC-17 | **Proxy pool**: bijeção rígida `bot↔proxy` (zero colisão), estado só em memória, cooldown com backoff `1 s→60 s` (+30% jitter), **rotação após 3 falhas** (imediata em `vpn_kick`), score por EMA de latência. **Política de kick revisada em DEC-34** | aceita | evita rotação a cada kick isolado e race em `proxies.txt` (R12) | se medir que 3 falhas é cedo/tarde demais |
| DEC-18 | **PvP**: no máximo **3 atacantes por alvo** (`maxAttackersPerTarget=3`); histerese de alvo `1,25×` de score ou fuga `>12` blocos | aceita | alvo só toma 1 hit a cada 10 ticks (i-frames); 4+ bots desperdiçam hits | se surgir papel de "overwhelm" intencional |
| DEC-19 | **Crit-hop só sob hitstun/recuo/de costas** do alvo; nunca em troca franca 1v1/2v2 | aceita | simulação: crit-hop em troca aberta caiu de ~60% p/ ~40% de vitória (knockback no ar) | se nova simulação contradisser |
| DEC-20 | **Rotação legítima forçada**: `rotateConfig.smooth:true, mode:"legit"`; `kbCancel` `jump`/`jumpshift`, **não** `velocity` | aceita | default do plugin (`smooth:false, mode:"constant"`) dá snap detectável; `velocity` arrisca flag | never (é anti-cheat) |
| DEC-21 | **Aim lead por predição**: `leadTicks = min(20, (ping+reaction)/50)`, física 1.8.9 (gravidade/drag), ruído humano determinístico | aceita | compensa RTT sem overshoot; testável com PRNG | se o servidor mudar tick/physics |
| DEC-22 | **Combate × navegação**: parar `pathfinder` em `≤3,2` do alvo; validar `entity?.isValid` + distância antes de engajar; cura/refill por **instância** e `swordpvp.stop()` durante a sopa | aceita | os dois disputam `setControlState`; evita crash em alvo fora de render | — |
| DEC-23 | **Escopo P0 da UX congelado**: grid/tabela da frota, seleção multi-bot, `follow/attack/stop` com **ack por bot**, STOP ALL, ramp com canário, alertas agrupados, drawer do bot, teclado+a11y básica | aceita | operar 50 bots com segurança; evita inflar o painel antes de funcionar | se o operador pedir squad/mapa antes do P0 estar verde |
| DEC-24 | **Contrato de dados da UI = `src/control/types.ts`** (`BotSnapshot`, eventos, ordens com `orderId` + ack ≤2 s); se `research/ux.md` §10 divergir, o protocolo vence | aceita | UI e Hive não podem divergir em campos/semântica | — |
| DEC-25 | **Squad**: estado imutável + reducer puro (`SquadState`/`reduceSquad`), replayable, sucessão de líder por `memberOrder`, `slot.angle` local ao alvo; **Hive é a autoridade** | aceita | mesmo código no Hive/worker/teste; troca de transporte sem reescrita | se precisar de multi-alvo nativo |
| DEC-26 | **Reposição de slot**: em `member_died`/`HEAL`, o PvP reemite `target_set` (mesmo `targetId`) para reassentar; o reducer não repõe slot sozinho | aceita | evita duas fontes de verdade para o cerco (squad vs PvP) | se o custo de reemitir a cada tick pesar |
| DEC-27 | **Versões de lib travadas** por `research/deps.md`: mineflayer 4.39, custom-pvp 1.7.16, mongodb 7.10, socks 2.8.11, canvas 3.2.5, **TypeScript 5.9** (não 7); em 1.7.16 `followConfig.predict:boolean` virou **`predictTicks:4`** | aceita | deps.md validou `bun install`+`tsc` e 1.8.9 segue aceito; TS7 exigiria `types`+peer bump | se o time migrar de TS7 e o ecossistema acompanhar |
| DEC-28 | **Táticas opt-in**: `AUTO_FOLLOW` e `AUTO_PVP` **desligados por padrão**; ligados explicitamente no boot (env/flag) ou por ordem auditada do control plane. Desligados = bot só executa ordem explícita (passivo) | aceita | evita aggro/follow autônomo não intencional, ban por comportamento e canário que briga sozinho | se o operador quiser um perfil "always-on" por squad |
| DEC-29 | **Party = `SQUAD_NAMES` (roster) + `LEADER_NAMES` (autoridade)**: controller convida só `SQUAD_NAMES ∩ online` (nunca query cega no Mongo); workers aceitam convite só de `LEADER_NAMES`; lista vazia = fail-closed (sem party / sem chat) | aceita | separa "quem é da squad" de "quem manda"; fecha o furo de qualquer jogador controlar o bot | se entrar papéis múltiplos (co-líder por squad) |
| DEC-30 | **Foco por cenário** (refina DEC-18): `maxAttackersPerTarget` = **1 (1v1), 2 (2v2), 3 (5v5/cerco)**; aplicado no `TargetSelector` **e** no coordinator; `overkillTicks` é métrica dura | aceita | alvo só recebe 1 hit/10 ticks; overkill é dano jogado fora | se a simulação mostrar ganho real acima de 3 |
| DEC-31 | **Tuning 5v5 (sim)**: cap 3; crit-hop condicional (DEC-19); **anel raio 2,5** (`min 2,2`/`max 3,0`), `stickyBonus 0,45`, `reassignSurround` filtrando aliados do mesmo alvo, escape `0,18`/`0,50`, `interceptLeadTicks 4`; handoff `4,2` (`3,6` se ping >120 ms); cadência 10 ticks; papéis 2 front/1 flank/1 pressure/1 support | aceita | medido: raio **3,0 = 0% em 1v1** e −18% em 2v2/5v5; 2,5 maximiza hits e fechamento | se alcance/física do servidor mudar |
| DEC-32 | **Endpoints de ops**: `POST /ops/canary`, `POST /ops/ramp`, `POST /ops/stop-all` (+ `GET /ops/status`), atrás do `CONTROL_TOKEN`, idempotentes por `orderId`, com ack por bot | aceita | operar 50 bots sem chat: canário obrigatório, ramp com déficit explícito, pânico confiável | se o dashboard precisar de mais verbos |
| DEC-33 | **Qualificação de proxy em 2 estágios**: `net-bench` (rede) reprova e o health check de jogo (reputação) aprova; portões rígidos + score, diversidade de ASN/subnet e ban ledger | aceita | latência boa não compensa IP de datacenter; 1 ASN derruba a frota inteira | se surgir provedor com ASN BR residencial certificado |
| DEC-34 | **Kick por VPN/IP restrito**: **quarentenar o IP para todos** (≥24 h; restrito = `X+1 h`), pausar a conta 30–120 min, **não** rotacionar a conta para IP aleatório; `rotateOnVpnKick=false`, `banOnVpnKick=true`; circuit breaker para a frota | aceita | **substitui a parte de DEC-17** sobre rotação imediata; rotacionar no kick queima outro IP e parece evasão | se o provedor garantir reposição imediata e o ledger mostrar que não há correlação |
| DEC-35 | **Preset de predição/aim**: `maxLeadTicks 6`, `reactionMs 75` (+25 jitter), `aimError 0,035`/pitch `0,02`, `maxYawDelta 0,45`/`maxPitchDelta 0,30`; alvo correndo no chão com lead ≤4 usa `usePhysics:false`/drag `0,91`; knockback ⇒ tratar como airborne; `distance<0,2` mantém yaw | aceita | lead >6 estoura o alcance na reversão de strafe; drag 0,546 subprever; `onGround`+knockback erra 1,25 m | se o ping real do pool for sistematicamente >300 ms |

> **Contratos a congelar na Fase 0** (para os builders paralelos não divergirem). Um dono
> por arquivo, mas as *assinaturas* são acordadas aqui antes de codar:
> `ProxyPool` (`acquire(botId) → lease | null`, `release(lease, outcome)`, `health()`),
> `CommandBus`/`EventBus`, `BotSnapshot` (telemetria), `BrainState` (enum de §7 do
> ARQUITETURA), `PvpTarget`/`Slot`. Onde vivem hoje: `src/net/proxy-health.ts` +
> `src/net/proxy-pool.ts` (tipos exportados junto), `src/control/types.ts`, `src/behavior/**`,
> `src/pvp/**`. Mudar um tipo público = avisar os consumidores no chat.

---

## 3. Trade-offs

Tabela de decisão com a alternativa que foi considerada e **por que** perdeu.

### 3.1 Proxy

| Opção | Veredito | Por quê |
|-------|----------|---------|
| Datacenter (atual, `proxies.txt`) | **rejeitada** | ASN de VPS → "Tente remover Proxy ou VPN"; TCP passa, login cai |
| Residencial/ISP estático, sticky, BR | **escolhida** | passa reputação, 1 IP/bot, latência baixa p/ PvP |
| Residencial rotativo por request | rejeitada | troca de IP no meio da sessão derruba o bot; inútil p/ TCP longo |
| Tor | rejeitada p/ gameplay | ver DEC-04 |
| Sem proxy (IP do VPS) | rejeitada | 1 IP p/ 50 bots = ban imediato |

Custo alvo: 50 IPs ISP ≈ **US$ 50–150/mês**; residencial por GB ≈ US$ 3–8/GB, **5–15 GB/mês**
no total. Premissas de tráfego e dimensionamento em `research/hosting.md` §1–2.
Métrica a medir por bot: **GB/mês** (decide o modelo de cobrança).

**Qualificação (DEC-33, detalhe em `research/antibot.md` §5 e `research/infra-metrics.md` §3):**
dois estágios em série — **rede** (`net-bench`) e **reputação** (health check de jogo). Portões
de rede: sucesso ≥0,9; p50 ≤120 ms; p95 ≤250 ms; jitter ≤60 ms; throughput ≥1 MiB/s; auth OK.
Reputação: BR, `!hosting/!proxy/!vpn/!tor`, `abuse_score` baixo, fora do ban ledger. Score
0–100 só ordena aprovados (latência 40%, jitter 25%, estabilidade 20%, throughput 15%).
Diversidade: **≤10–15 bots/ASN**, **≤1 bot por /24**, 3+ provedores, **60% de headroom**
(≈80 IPs aprovados p/ 50 bots). IP reprovado → `quarantine` 24 h; nunca "compensar" reputação
com latência. Bases/listas de ASN e proxy em `research/proxy-databases.md` (critérios em
`research/antibot.md` §5).

### 3.2 Tor

- **Gameplay:** não. Exit nodes são públicos e listados em feeds (Tor `exit-addresses`, Dan.me.uk,
  IP2Proxy, …), então o Mush bloqueia em massa — reputação pior que datacenter comum.
  Latência 150–600 ms com spikes >800 ms inviabiliza hit a cada ~0,5 s, W-tap e predição de
  knockback; over TCP, perda em qualquer um dos 3 saltos trava chunks/entidades/dano.
- **Frota:** não. ~1–2 mil exits públicos no total e **<10–20 estáveis em `ExitNodes {br}`** →
  colisão de IP entre 50 bots é garantida. Queda de circuito reconecta em **outro exit** =
  troca de IP em segundos para a mesma conta, sinal clássico de proxy para o anti-bot.
- **Cadastro em massa:** talvez, com throttle (1 req a cada vários s/min, jitter, backoff em
  429), `IsolateSOCKSAuth` para isolar circuito, e **nunca** reusar o exit de cadastro no jogo.
  Fora do escopo atual.
- **`origin/tor`:** o branch prova o encanamento (SOCKS5 local `127.0.0.1:8020-8050`), mas subiu
  para **1.18.2** e removeu o tratamento de kick por VPN. Guardar como spike; **não merge**
  (DEC-05). O reaproveitável é o padrão "SOCKS5 local", não a versão nem a política de kick.
- **Probe local:** `tools/tor-probe.ts` mede RTT/jitter no daemon `127.0.0.1:9050` **sem tocar
  no Mush**. Detalhe e limitações em `research/tor.md`.

### 3.3 Cloud / hospedagem

| Opção | Veredito | Por quê |
|-------|----------|---------|
| 1 EC2 por bot | **rejeitada** | ~US$ 190–420/mês, IP AWS datacenter, operação manual |
| Lambda / Cloud Run | **rejeitada** | TCP persistente + timeout (15–60 min) + sem estado |
| **Oracle Always Free ARM** | **viável no limite** | **2 OCPU/12 GB** (não 4/24), home region fixa, A1 escasso e reclaim em 7 dias; 50 bots cabem só com **PAYG anti-reclaim** + zram/swap |
| Hetzner CX32 (4 vCPU/8 GB, US-East) | **fallback pago (recomendado)** | US$ 7,50–18/mês, CPU/rede estáveis; sem pegadinha de capacidade/reclaim |
| Contabo VPS 1/2 | alternativa barata | US$ 6–12/mês, 8–12 GB; risco de "noisy neighbor"/steal time |
| **GCP e2-micro (free)** | **só canário** | 1 GB RAM, 3 regiões US, 1 GB egress; ~5 bots, nunca 50 |
| **Fly.io free** | **insuficiente** | US$ 5/mês ≈ 3–8 bots; IP datacenter |
| **GitHub Actions** | **24/7 inadequado; burst ok** | 6 h/job, efêmero, IP Azure; load test efêmero do próprio servidor cabe (10×10, 20 concorrentes Free, GHCR, `workflow_dispatch` — `deploy/loadtest.md`) |
| Multi-VPS | condicional | só >100 bots ou redundância; exige Redis/WireGuard entre hosts |

**GitHub Actions (24/7 × burst):** inadequada para a frota contínua; para **load test
efêmero** do próprio servidor é viável em repo público (10 jobs × 10 bots, 6 h/job, 20 jobs
concorrentes no Free, GHCR, `workflow_dispatch`). Ressalvas: manter como CI (ToS/abuso), IPs
Azure bloqueados no Mush, anti-VPN/limite por IP desligados no servidor de teste, e **10 jobs
≈ 10 IPs**. Roteiro em `deploy/loadtest.md`.

**Orçamento de capacidade (50 bots, de `research/hosting.md` §1):** ~80–150 MB e
0,03–0,08 vCPU por bot; worker de 5–10 bots = 500 MB–1,2 GB; Hive 150–300 MB; SO+Docker
~1 GB de folga. Total ≈ **7,5–8 GB RAM / 4 vCPU**. No Oracle 2/12 isso cabe **no limite**
(sem folga de GC); folga real (8–16 GB) exige VPS pago. Rede 10–30 KB/s/bot.

**Consequência de latência:** como os bots sempre saem por proxy BR, o caminho é
`host → proxy BR → Mush`. Por isso host fora do BR (Hetzner EU) **soma** ~110–190 ms ao PvP;
host em São Paulo (região BR paga) minimiza. Com proxy BR sticky, a latência do host
importa, mas o IP do proxy continua sendo o fator dominante de aceitação.

**Onde fica o Hive:** no mesmo host dos workers (IPC, sem Redis) — Oracle 2/12 **ou** VPS
pago. O canário de ≤5 bots pode usar **GCP e2-micro** (1 GB, 3 regiões US, egress apertado).
Regra de reclaim do Oracle: 7 dias com CPU, rede **e** RAM <20% no p95 → desligamento; conta
**PAYG é isenta**. Detalhes em `research/free-hosting.md`.

### 3.4 Rust

| Cenário | Veredito |
|---------|----------|
| Bots (mineflayer → Rust) agora | **não** — `azalea` não cobre 1.8.9; física/PvP 1.8 + plugins teriam que ser reimplementados |
| Hive/supervisor em Rust/Go agora | **não** — Bun resolve até ~50–100 bots |
| Supervisor depois, se >100 bots e CPU/GC for o gargalo medido | **sim, condicional** (DEC-10) |

**Gate antes de qualquer código Rust:** `research/rust-bench.md` **já mediu** o supervisor:
Rust (tokio) é ~1,4–1,8× mais rápido e usa ~4 MB vs ~40 MB de RSS do Bun, **mas** o Hive de
50 bots gera ~10²–10³ eventos/s e o Bun entrega ~4,4–4,9 M ops/s — folga >4.000×. Logo:
**não reescrever agora**; Rust só se justifica acima de centenas de workers ou control plane
em container de 64–128 MB. Falta ainda medir CPU/RAM **por bot mineflayer** (não do supervisor).

### 3.5 Outros trade-offs embutidos

| Tema | Escolha | Alternativa rejeitada |
|------|---------|------------------------|
| Isolamento de processo | worker 5–10 bots (bootstrap: 1 bot/processo, DEC-07) | 1 processo/bot (50×) ou 50/processo |
| Estado compartilhado | IPC/WS local; Redis atrás de interface | Redis obrigatório desde já |
| Parser de chat | ordens tipadas do control plane | `message.includes(...)` |
| FSM de comportamento | `switch`/tabela tipada | `xstate` e libs de FSM |
| Motor de combate | `@nxg-org/mineflayer-custom-pvp` | reimplementar W-tap/crit/strafe |
| Crit-hop | condicional a hitstun/recuo | crit-hop sempre ligado (piora 1v1/2v2) |
| Pathfinding | `mineflayer-pathfinder` | A* próprio |
| HTTP/WS do painel | `Bun.serve` | express/fastify/ws/socket.io |
| Lint/format | configuração do repo (2 espaços, aspas duplas) | novo linter com opinião própria |

### 3.6 Táticas e operação (wave 2)

**Autonomia é opt-in (DEC-28).**

| `AUTO_FOLLOW` | `AUTO_PVP` | Comportamento |
|---|---|---|
| off | off | **passivo** (default): só obedece ordem explícita; é o modo do canário |
| on | off | segue o líder/formação; não inicia combate sozinho |
| on | on | brain pode engajar alvo dentro das regras de squad (cap 3, histerese) |
| off | on | PvP reativo a dano, sem seguir líder (caso de duelo) |

Ligar/desligar não é comando de chat: é env/flag no boot ou ordem auditada no control plane.
`AUTO_PVP` não fura DEC-19/30 (crit-hop condicional, foco máximo).

**Quem manda (DEC-29).** `SQUAD_NAMES` = roster de nicks da squad (fonte da party e da
telemetria). `LEADER_NAMES` = humanos autorizados a comandar o controller por chat e cujo
convite de party os workers aceitam. Lista vazia = fail-closed. O caminho primário continua o
control plane; chat é legado e desligado por padrão.

**Endpoints de ops (DEC-32)** — contrato a implementar; se o OpsRamp divergir, atualiza-se aqui:

| Endpoint | Corpo | Efeito / regra |
|---|---|---|
| `POST /ops/canary` | `{nick?, proxyId?}` | conecta **1** bot e devolve marcos (`socket→auth→captcha→spawn→mode`) com kick classificado; falha = não escala |
| `POST /ops/ramp` | `{count, cadenceMs?, policy?}` | prévia de déficit (bots × IPs), ramp com jitter; **recusa** sem canário aprovado; abortável |
| `POST /ops/stop-all` | `{level?: "soft"\|"hard"}` | `soft` = IDLE em toda a frota (≤2 s p95); `hard` = `bot.quit()` gracioso; destaca não-respondedores |
| `GET /ops/status` | — | estado de ramp/canário/frota, para o dashboard e o runbook |

Todos atrás de `CONTROL_TOKEN` (fail-closed), idempotentes por `orderId`, com ack por bot
(DEC-24) e auditoria. Ramp respeita a cadência de `research/antibot.md` §5.2, não os 2–5 s do
bootstrap: canário 1/provedor → 5 → 10 → 25 → 50 ao longo de dias.

---

## 4. Workstreams e donos

Detalhe de arquivos em `BRIEFING.md` (tabela de donos) e `research/reuse-map.md` (tabela
por builder). Aqui só a fronteira e o que cada um **entrega como contrato**.

| WS | Nome | Contrato que expõe | Não toca |
|----|------|--------------------|----------|
| **W0** | Base (secrets, versão, backoff) | `.env` schema, `1.8.9` fixo, `reconnect.ts` | — (é pré-requisito de todos) |
| **W1** | Infra/rede | `ProxyPool`, `ProxyHealth`, `test-proxies` | comportamento, pvp |
| **W2** | Supervisor/worker | `WorkerRunner`, `WorkerManager`, warm-up/backoff | lógica de jogo |
| **W3** | Control plane | `src/control/types.ts` (`CommandBus`/`EventBus`/`Command`), `hive`/`bus`, telemetria, dashboard | estado de bot interno |
| **W4** | Comportamento | `Perception`, `Brain`, `follow`, `retreat`, `squad` | `swordpvp` cru, chat |
| **W5** | PvP AI | `TargetSelector`, `positioning`, `coordinator`, `metrics` | movimento fora de combate |
| **W6** | Deps | `package.json`, `bun.lock`, `tsconfig.json` | qualquer `src/**` |
| **W7** | Rust (pesquisa) | `research/rust-bench.md`, `experiments/rust*/**` | `src/**`, deploy |

**Regra de ouro:** W3 é dono de `src/control/types.ts` e **congela** os tipos de comando/evento
na Fase 0. W1/W2/W4/W5 importam dele, não definem tipos duplicados.

---

## 5. Dependências entre workstreams

```
W0 (secrets, 1.8.9, backoff)  ── pré-requisito de TUDO
        │
        ├──► W6 (deps)         porta de tsc, independente
        │
        └──► W1 (proxy pool) ──► W2 (worker/supervisor) ──► W3 (hive) ──► W4 (behavior)
                                                                 │             │
                                                                 └─────────────┴──► W5 (pvp)

W7 (rust)  independente, gate = benchmark (não bloqueia nada)
```

Leitura das setas (o que trava o quê):

| Dependência | Por que existe | Efeito prático |
|-------------|----------------|----------------|
| **W0 → W1..W5** | sem secrets/versão/backoff nada é seguro de rodar | W0 fecha antes de escalar |
| **W1 → W2** | worker precisa pedir lease sticky por bot | W2 codifica contra a interface de W1, não contra `proxies.txt` |
| **W2 → W3** | Hive só lista bots que um worker registrou | protocolo (W3) nasce junto com W2, não depois |
| **W3 → W4/W5** | ordens (`follow/attack/stop`) e alvo vêm do bus tipado | behavior/pvp consomem `CommandBus`, não chat |
| **W4 → W5** | PvP engaja quando `Brain` entra em `ENGAGE` e squad dá alvo | W5 pode ser desenvolvido com brain falso (mock) |
| **W1 → W5** (indireta) | IP ruim = bot cai no meio do combate | PvP não é validável sem pool estável |
| **W6** | atualização de lib quebra `tsc` de todos | roda cedo, isolado, `tsc` verde como gate |
| **W7** | nenhuma | pesquisa paralela, sem bloquear |

**Paralelizável já:** W1, W6, W7 e os módulos puros de W4/W5 (com bot fake).
**Serializado:** W0 fecha primeiro; W2 depois de W1; W3 depois de W2.

---

## 6. Fases, gates e critérios de aceite

Cada gate é **binário e verificável** — não avança de fase com "quase pronto".

### Fase 0 — Base segura
- [ ] Segredos fora do repo (`MONGODB_URI`, senha padrão via env); Mongo e senha **rotacionados**
- [ ] Versão unificada em `1.8.9` (incl. `controller.ts`)
- [ ] Libs nas versões validadas de `research/deps.md` (mineflayer 4.39, custom-pvp 1.7.16,
  mongodb 7.10, TS 5.9); perfil de combate usa `predictTicks:4`, não `predict` (DEC-27)
- [ ] `reconnect.ts` com backoff exponencial + jitter + circuit breaker (teste unitário)
- [ ] 1 bot por processo no bootstrap (DEC-07), sem `recursiveTryCreateBot` sem espera
- [ ] `bunx tsc --noEmit` limpo; nenhuma credencial em `git grep`
- [ ] **17 erros de tipo conhecidos** em arquivos com dono (`bot-create.ts`, `controller.ts`,
  `index.ts`, `test_proxies.ts`, `test/behavior/**`) zerados **pelos donos**; builders não
  introduzem novos (mapa em `research/typecheck.md`)
- [ ] Contratos §2 congelados (tipos compilando)
- **Gate:** `tsc` verde + auditoria de segredo limpa + teste de backoff passa. **Nenhum bot real.**

### Fase 1 — Proxy pool
- [ ] `ProxyPool` sticky (`botId → proxyId`) com **bijeção** (zero colisão simultânea)
- [ ] Health-check real (SOCKS5 + handshake/spawn + detecção de kick VPN) e score/cooldown
- [ ] Cooldown com backoff (1 s→60 s, jitter), rotação após 3 falhas; **kick VPN/restrito
  quarentena o IP (DEC-34)**, sem rotação imediata de conta
- [ ] Estado só em memória; **nunca** escrever `proxies.txt` por bot
- [ ] Validação no handshake antes de entregar o lease (IP queimado não entra)
- [ ] Qualificação em 2 estágios (net-bench + health de jogo) com portões/score e ban ledger (DEC-33)
- **Gate:** 10 bots ↔ 10 IPs distintos, **0 kick por VPN** em janela de teste; unit test do pool
  (sticky, cooldown, esgotamento, rotação). Validação contra Mush **não** é feita por teste
  automatizado. Parâmetros e API em `research/infra-proxy-pool.md`.

### Fase 2 — Supervisor/worker + Hive
- [ ] Worker roda 5–10 bots isolado; crash de um grupo não derruba outro
- [ ] Warm-up 1 bot/2–5 s com jitter; rotação de grupo após cooldown
- [ ] Hive registra bots, estado (`idle/follow/assist/fight/dead`), proxy health
- [ ] Dashboard lista a frota e envia `follow/attack/stop` via WS, **com ack por bot**
- [ ] Ops: `POST /ops/canary`, `/ops/ramp`, `/ops/stop-all` e `GET /ops/status` (DEC-32),
  atrás do token e idempotentes
- [ ] Party pelo roster `SQUAD_NAMES`; autoridade de chat em `LEADER_NAMES` (DEC-29)
- **Gate:** 50 bots **simulados** renderizam em ≤1 s (estado/HP/proxy/latência corretos);
  ordem → ack ≤2 s p95; STOP ALL → 50/50 em IDLE ≤2 s p95 com não-respondedores destacados
  em 5 s; 40 kicks iguais = **1 alerta** agrupado; telemetria parada >5 s vira alerta;
  nenhum comando por chat no caminho de controle; nenhum segredo na UI. P0 de
  `research/ux.md` §12–13 coberto.

### Fase 3 — Comportamento
- [ ] `Perception` (jogadores, líder, dano, saúde, inventário, LOS)
- [ ] `Brain` com estados `IDLE→FOLLOW→ASSIST→ENGAGE→SURROUND→RETREAT→HEAL→REFILL→REGROUP`
- [ ] `squad` como reducer puro/replayable, com sucessão de líder e slots angulares (DEC-25/26)
- [ ] Integração no runner com `AUTO_FOLLOW`/`AUTO_PVP` **opt-in** (DEC-28); default passivo
- [ ] Follow em formação (anel/coluna, offset por yaw, 3–5 blocos, separação), retaliação automática
- **Gate:** 10 bots simulados seguem o líder em formação **sem colidir** e reagem a dano em
  teste determinístico; com as flags **off** nenhum bot se move/ataca sozinho; sem regressão em
  login/anti-bot/sopa/follow.

### Fase 4 — PvP AI
- [ ] `TargetSelector` (distância, ameaça, vida, isolamento, papel), cap **por cenário**:
  **1/2/3** atacantes por alvo em 1v1/2v2/5v5 (DEC-30)
- [ ] `positioning` (anel **2,5**; faixa 2,2–3,0, slots por ângulo) + `coordinator` (foco/histerese)
- [ ] `predict` (aim lead por ping) + perfis 1.8.9 com rotação legítima (DEC-20/21/35)
- [ ] `metrics` (hit rate, combo, TTK, dano, mortes, win rate), simulador determinístico
- [ ] Tuning 5v5 conforme DEC-31 (cap 3, crit condicional, histerese, anel, handoff, papéis)
- **Gate (5v5):** ≥ **70%** de vitória vs vanilla+stew em **≥300 sims**; hit rate ≥15%,
  combo médio ≥2,2, dano causado/sofrido ≥1,5×, TTK ≤5,5 s; `focusFireRate` ≥80%,
  `overkillTicks` <1%, `formationError` <1,5 bloco, `stuckBots = 0`.
  Em 1v1: win ≥60% (alvo do design 65%); 2v2: ≥65% (alvo 70%); hit rate ≥20%/18%.
  `swordpvp` + pathfinder não disputam `setControlState`; perfil 1.8.9 conforme §8.
- **Atenção medida:** crit-hop em troca franca derruba 1v1/2v2 (DEC-19); não "otimizar" isso
  ligando crit-hop sempre. Baseline, metas e ressalvas em `research/pvp-metrics.md`.

### Fase 5 — Deploy
- [ ] `deploy/Dockerfile` + `docker-compose.yml` + `restart: unless-stopped` + healthcheck
- [ ] imagem **multi-arch** (`linux/arm64` + `amd64`) com `canvas`/`bun` validados (Oracle ARM)
- [ ] (opcional) **load test burst** via GH Actions a partir de `deploy/loadtest.md`: 10 jobs ×
  10 bots, ≤5 h30, contra servidor próprio com anti-VPN/limite por IP desligados; lembrar que
  10 jobs ≈ 10 IPs (um por runner)
- [ ] Shutdown gracioso (`SIGTERM` → `bot.quit()`), métricas expostas
- **Gate:** **50 bots estáveis por 2 h** em 1 host (Oracle 2/12 com PAYG anti-reclaim **ou**
  VPS pago), dentro do orçamento (~7,5–8 GB/4 vCPU), com métricas de CPU/RAM/rede e 0 restart.

### Fase 6 — Rust (opcional)
- [x] Bench de supervisor feito (`research/rust-bench.md`): Rust ~1,4–1,8× vazão, ~5–10×
  menos RSS — insuficiente para justificar reescrita a 50 bots
- [ ] Medir CPU/RAM **por bot mineflayer** (não do supervisor) e pausa de GC
- [ ] Protótipo de supervisor em `experiments/rust/**` só se o benchmark de frota justificar
- **Gate:** 100 bots com CPU/RAM medidas e comparação numérica vs Bun. Sem número, não se escreve.

---

## 7. Riscos

| # | Risco | Prob. | Impacto | Mitigação | Dono |
|---|-------|-------|---------|-----------|------|
| R1 | Segredo vazado (Mongo/proxy/senha) já no histórico | alta | crítico | rotacionar tudo, mover p/ env, assumir histórico comprometido | W0 |
| R2 | Ban wave / ToS do Mush | alta | alto | contas descartáveis, warm-up, escalonar dias, aceitar perda | W0/W2 |
| R3 | Provedor vende IP já queimado | alta | alto | validar no handshake antes do lease; score/cooldown | W1 |
| R4 | Dois bots no mesmo IP | média | alto | sticky + limite 1 lease/IP + teste de pool | W1 |
| R5 | Storm de reconexão | alta | alto | backoff+jitter+circuit breaker (DEC-13) | W0/W2 |
| R6 | Custo de proxy estoura | média | médio | medir GB/bot; alerta de orçamento | W1 |
| R7 | Anti-cheat detecta aim/rotação sintética | média | alto | `rotateConfig` legítimo (DEC-20), ruído/`reactionMs`, `yawSpeed` variável, perfis por papel | W5 |
| R8 | Mongo fora derruba a frota | média | alto | Mongo fora do caminho crítico; cache local de contas | W0/W3 |
| R9 | Deriva de versão (1.21.4/1.18.2 voltando) | média | alto | DEC-01 + check no CI/`tsc` + não mergear `tor` | W0/W6 |
| R10 | Host único = SPOF | média | médio | Docker `restart`, healthcheck, snapshot; fallback VPS pago/Oracle PAYG | W2/W3 |
| R11 | Builders divergem em contratos | alta | médio | §2 contratos congelados + `src/control/types.ts` único dono | W3 |
| R12 | `proxies.txt` mutado concorrentemente | média | médio | estado em memória no pool, escrita atômica, sem `writeFileSync` por bot | W1 |
| R13 | Oracle 2/12: home region fixa, A1 sem estoque e reclaim em 7 dias | alta | médio | PAYG anti-reclaim + zram/swap; se faltar estoque, VPS pago + `provision.sh` reproduzível | W2 |
| R14 | `arm64` quebra lib nativa (`canvas`) na imagem | média | médio | build multi-arch no CI, testar imagem antes do deploy | W2 |
| R15 | Redis entra no caminho obrigatório do Hive | baixa | médio | Hive sobe sem Redis; Redis só atrás da interface (DEC-08) | W3 |

---

## 8. Perguntas abertas (para builders não travarem)

Respondidas aqui para não repetir no chat. Se a sua não está, `mao ask "Arquiteto"`.

1. **"Posso usar Redis?"** Não na Fase 2. Implemente `CommandBus`/`EventBus` local (IPC/WS);
   Redis entra atrás da mesma interface só em multi-host (DEC-08).
2. **"Posso atualizar mineflayer/custom-pvp?"** Só no W6, isolado, com `tsc` verde antes de
   reportar (DEC-15). Não atualize no meio de uma feature de W4/W5.
3. **"Onde guardo o IP do bot?"** Só no `ProxyPool` (lease por `botId`). Nunca em
   `proxies.txt` mutado por bot (R12).
4. **"Como testo sem tomar ban?"** Bot fake/mock e servidor local. Nunca contra o Mush
   (DEC-16). Teste de pool valida TCP/SOCKS5; kick real só em janela controlada e manual.
5. **"Uso `bot.chat` para comandar?"** Não. Ordens via bus tipado (DEC-08/W3). Chat fica só
   para login/party/anti-bot.
6. **"Pathfinder e `swordpvp` ao mesmo tempo?"** Não no corpo a corpo — disputam
   `setControlState`. Use `GoalNearXZ` p/ chegar ao slot e solte o goal antes de `attack()`.
7. **"1 bot/processo ou 5–10?"** Fase 0–1: 1 (isola causa). Fase 2+: 5–10 (DEC-06/07).
8. **"Preciso mexer no `index.ts`/`bot-create.ts`?"** Têm dono (W0/W2). Peça ao Orquestrador;
   não edite por conta própria (`BRIEFING.md`).
9. **"Tor resolve o IP?"** Para jogar, não (DEC-04/05). Só cadastro, fora do escopo atual.
10. **"Rust agora?"** Não. Bench do supervisor já está em `research/rust-bench.md`; Bun tem
    folga >4.000×. Só se justifica acima de centenas de workers (DEC-10).
11. **"Deixo crit-hop ligado sempre para maximizar DPS?"** Não. Só com o alvo em hitstun/recuo/de
    costas; em troca franca 1v1/2v2 piora (DEC-19, `research/pvp-metrics.md`).
12. **"Quantos bots por alvo?"** No máximo 3 (DEC-18). Mais que isso desperdiça hits: o alvo só
    recebe 1 por 10 ticks.
13. **"O `proxies.txt` atual serve para produção?"** Não, é datacenter. Em produção o pool é
    alimentado com residencial/ISP BR sticky (DEC-03, `research/infra-proxy-pool.md`).
14. **"Quem repõe o slot do cerco quando um bot morre/toma sopa?"** O PvP reemite
    `target_set` (mesmo `targetId`); a squad só reassenta no reducer (DEC-26). Não crie um
    segundo algoritmo de slot no `src/pvp`. Fallback local só se o reenvio atrasar >5 ticks.
15. **"`AUTO_FOLLOW`/`AUTO_PVP` vêm ligados?"** Não (DEC-28). Default passivo; liga no boot
    (env/flag) ou por ordem auditada. O canário roda sempre passivo.
16. **"Quem entra na party e quem manda?"** Party = `SQUAD_NAMES` (roster); comando/convite =
    `LEADER_NAMES` (autoridade). Lista vazia = fail-closed (DEC-29).
17. **"Posso mandar 5 bots no mesmo alvo?"** Não: cap **1/2/3** por cenário (DEC-30). Acima
    disso é hit desperdiçado na imunidade de 10 ticks.
18. **"Como subo a frota?"** `POST /ops/canary` → `POST /ops/ramp` (com déficit explícito);
    nunca 50 de uma vez. Cadência de `research/antibot.md` §5.2 (DEC-32).
19. **"Tomei kick de VPN: rotaciono o proxy?"** Não. Quarentena o IP para todos (≥24 h) e
    pausa a conta 30–120 min (DEC-34); rotação imediata queima outro IP e parece evasão.
20. **"Como qualifico um proxy?"** Dois estágios: `net-bench` (rede) e health check de jogo
    (reputação), com portões + score (DEC-33, `research/infra-metrics.md`).

---

## 9. Ligação com os research (não duplicar)

| Arquivo | O que consolida aqui |
|---------|----------------------|
| `research/reuse-map.md` | origem de cada peça reutilizada (a–e) e arquivos por builder → §4 |
| `research/hosting.md` | orçamento de RAM/CPU/bot, preços e latência por host → §3.3, DEC-09, Fase 5 |
| `research/tor.md` | latência/jitter, exit nodes, `IsolateSOCKSAuth` → §3.2, DEC-04/05 |
| `research/infra-proxy-pool.md` | API/parâmetros do pool (bijeção, backoff, score) → Fase 1, DEC-17 |
| `research/pvp-techniques.md` | técnicas 1.8.9 e cobertura do plugin → Fase 4, DEC-18/19/20 |
| `research/pvp-metrics.md` | baseline simulado e metas por cenário → Fase 4, DEC-19 |
| `research/pvp-predict.md` | aim lead/predição e limites → DEC-21 |
| `research/behavior-squad.md` | estado/reducer de squad, eventos e limites → DEC-25/26 |
| `research/antibot.md` | classificação de kick, qualificação de IP, rampa/canário, stop-loss → DEC-29/33/34 |
| `research/infra-metrics.md` | portões e score do `net-bench` (rede × reputação) → DEC-33 |
| `research/pvp-target-brain.md` | TargetSelector/Brain, pesos, histerese → DEC-30/31 |
| `research/pvp-combo.md` | combo 1.8.9, cadência/W-tap/crit → DEC-31 |
| `research/surround-tuning.md` | raio do anel, histerese, fuga, reassign → DEC-31 |
| `research/predict-tuning.md` | lead/ruído/overshoot/knockback → DEC-35 |
| `docs/pvp-design.md` | FSM, handoff, papéis e critérios 1v1/2v2/5v5 → Fase 4 |
| `research/ux.md` | P0/P1/P2 do painel, telas e critérios de aceite → Fase 2, DEC-23/24 |
| `research/rust-bench.md` | bench supervisor Rust vs Bun (vazão, RSS) → §3.4, Fase 6 |
| `research/rust.md` | `ghast`/`azalea`, custo de portar e critérios da Fase 6 → §3.4 |
| `research/typecheck.md` | 17 erros de tipo restantes e donos → Fase 0 |
| `research/deps.md` | versões validadas, breaking changes e rollback → DEC-27, Fase 0 |
| `research/free-hosting.md` | free tiers (Dez/2026) e alternativas de compute → DEC-09, §3.3 |
| `research/proxy-databases.md` | bases/listas para qualificar IP/ASN → DEC-33 |

> Ao surgir um `research/*.md` novo, adicione **uma linha** na tabela acima e, se mudar
> decisão, um `DEC-xx`. O corpo do plano não deve ser reescrito por isso.
