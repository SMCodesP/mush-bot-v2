# Rust no mush-bot — suporte a 1.8.9, custo e supervisor

> Avaliação feita em **2026-12-12** por `RustProbe`/`RustBench`.
> Fontes: `docs/BRIEFING.md`, `docs/ARQUITETURA.md`, `package.json`, crates.io,
> docs.rs, README do `ghast` e do `azalea`, e o protótipo em
> `experiments/rust/supervisor`.
>
> Toolchain do ambiente: **rustc/cargo 1.95.0** (presente; não faltou toolchain).
> Nenhum bot foi executado contra o Mush.

## TL;DR

| Pergunta | Veredito |
|----------|----------|
| **Bots em Rust agora?** | **Não.** O gargalo da frota é IP/proxy e comportamento/PvP, não runtime. O stack TS (mineflayer + custom-pvp) já entrega 1.8.9 e combate; em Rust isso teria que ser portado. |
| **1.8.9 em Rust é possível?** | **Sim, hoje, via `ghast`** (nativo, protocolo 47, SOCKS5). Mas é um projeto criado em 2026-11-04, v0.6.2, 3 stars, sem camada de combate. `azalea` **não** suporta 1.8.9 nativamente. |
| **Supervisor em Rust depois?** | **Viável e testado em protótipo**, mas **não necessário** até ~100 bots/processos. O desenho HTTP atual permite trocar o supervisor sem tocar nos bots. |
| **Quando reavaliar?** | Fase 6 do roadmap, com métricas: >100 bots, >20 workers, pausas de GC/instabilidade do supervisor, ou necessidade de multi-host. |

## 1. Suporte a Minecraft 1.8.9

### 1.1 `azalea` — maduro, mas na versão errada

- Versão atual: `azalea 0.16.0+mc26.1` (publicada em 2026-03-28), ~42 mil downloads.
- **Não suporta múltiplas versões por design** e sempre mira a versão mais recente;
  não há target 1.8.9. O README lista como non-goal "supporting multiple versions
  of Minecraft at the same time".
- O plugin `azalea-viaversion` conecta via **ViaProxy**: o bot fala o protocolo
  moderno e o ViaProxy traduz para o servidor 1.8.9. Isso **não** é suporte nativo:
  acrescenta um processo/proxy por bot, latência, mais um ponto de falha e mantém
  física/knockback/combate do cliente moderno — exatamente o que quebra PvP em 1.8.9.
- A documentação pede toolchain **nightly** e o próprio projeto avisa que sofrerá
  breaking changes. Para um servidor 1.8.9 com PvP, é a opção errada.

### 1.2 `ghast` — a opção nativa 1.8.9 (nova e imatura)

- `ghast 0.6.2`, publicado em **2026-12-12** (o dia desta avaliação); repositório
  criado em 2026-11-04, **3 stars**, 1 fork, licença Apache-2.0. ~338 downloads
  totais da facade.
- Suporta **1.8.9 nativo (protocolo 47)**, além de 1.12.2, 1.16.5 e 26.x.
- Recursos relevantes para o mush-bot:
  - login offline/online, compressão, criptografia e **SOCKS5 com auth e DNS remoto**;
  - física do jogador "vanilla-exact" (o projeto alega 0 diffs em 17,72 milhões de
    ticks contra o cliente real em 1.8.9/1.12.2/1.16.5);
  - chunks, inventário, dig/place/use, **ataque a entidade e swing** (`ctx.attack`);
  - `Swarm` para muitos bots, ~**5 MB RSS por bot ocioso em 1.8.9** (medido pelo projeto);
  - sessões de 30 min em Paper 1.8.8 + Grim com 0 flags (alegação do projeto).
- Limitações: status **0.6 "early"**, API declaradamente instável, sem track record
  de produção, sem camada de combate (W-tap/crit/strafe/combo), sem anti-bot de
  captcha de cabeça, sem soup/refill nem integração com proxy pool/Mongo do repo.
  Os números de física/anticheat são **alegações do projeto**, não reproduzidos aqui.

### 1.3 Outros

| Projeto | O que é | Serve? |
|---------|---------|--------|
| `mcproto` 0.10 | protocolo/types only | não: não tem cliente, física nem bot |
| `valence` | framework de **servidor** | não: lado servidor |
| `pumpkin` | **servidor** em Rust (multi-versão via plugin) | não: lado servidor |
| `mineflayer` 4.33 + `@nxg-org/mineflayer-custom-pvp` 1.7.6 | stack atual | **sim**: 1.8.9 + combate + ecossistema |

## 2. Custo de reimplementar física e combate

### O que já existe no stack atual

- **Física**: `mineflayer` + `prismarine-physics` (colisão, sprint, knockback,
  água/escada, step) — maduro e usado pela frota.
- **Combate**: `@nxg-org/mineflayer-custom-pvp` entrega CPS, W-tap/STap/sprint-cancel,
  strafe inteligente/círculo/aleatório, crit hop/shorthop, rotação "legit" suave e
  predição de alvo. O que falta no repo é a **camada tática** (target/cerco/squad),
  não a mecânica.
- **Anti-bot**: captcha de cabeças por textura em `events/bypass-antibot.ts` (próprio).
- **Sobrevivência**: soup/refill em `events/health.ts` + `utils/`.

### O que teria que ser feito em Rust

| Bloco | Com `ghast` | Sem `ghast` (ex.: `azalea`) |
|-------|-------------|-----------------------------|
| Protocolo 1.8.9 | pronto | inexistente nativo; ViaProxy |
| Física | alegadamente pronta | reimplementar (meses) |
| Ataque/swing | primitivas prontas | pronto no azalea moderno, mas física/knockback errados p/ 1.8.9 |
| **Combat AI** (alvo, CPS, W-tap, crit, strafe, predição, combo) | **construir** | construir |
| Anti-bot (captcha de cabeça) | **construir** | construir |
| Soup/refill/inventário | **construir** | construir |
| Proxy pool sticky/health | **construir** (ghast tem SOCKS5, não o pool) | construir |
| Conta/Mongo/telemetria/dashboard | **construir** | construir |

### Estimativa (ordem de grandeza, 1 dev com Rust e mineflayer)

- Física do zero: **2–4 meses** para paridade confiável; com `ghast`, ~0 (mas com
  risco de dependência 0.x).
- Paridade de combate com o plugin atual: **3–6 semanas**, mais tuning contra
  servidor real — que **não podemos fazer em escala** por risco de ban.
- Porta de comportamento/squad/anti-bot/proxy/contas/controle: **4–8 semanas**.
- **Total realista: ~2–3 meses** para chegar perto do que o TS já faz, com uma
  dependência nova e instável no caminho crítico.

### Por que isso não resolve o problema atual

`docs/ARQUITETURA.md` §2 e §6 são explícitos: a limitação de quantos bots entram
**não é CPU/RAM**, é reputação de IP (datacenter/VPN recusado), concorrência de
proxy e storm de reconexão. Trocar TypeScript por Rust não faz um IP de datacenter
passar no anti-VPN nem melhora o PvP tático. O ganho de Rust seria memória/GC —
confortável com 50 bots num VPS de 8 GB no stack atual.

## 3. Protótipo de supervisor (`experiments/rust/supervisor`)

Supervisor HTTP em **tokio + axum**, com **bollard opcional** (`--features docker`).
Não roda bots e não conhece mineflayer/ghast: o worker continua sendo um processo
separado (hoje Bun/TS, amanhã o que for).

### O que foi implementado

- Registro em memória + upsert (`POST /workers`), remoção e listagem.
- Health check concorrente de `GET {addr}/health` com timeout e `JoinSet`.
- **Backoff exponencial + jitter** em falha (2x, 4x… cap 60 s), sem crate `rand`.
- Forwarding de comando JSON (`POST /workers/{id}/command`).
- Docker opcional: `POST /workers/{id}/container/{start|stop|restart}` via `bollard`.
- Bearer token opcional; `/healthz` público; shutdown gracioso (Ctrl-C/SIGTERM).
- Worker falso em `examples/mock_worker.rs` (HTTP puro, zero Minecraft).

### Endpoints

```text
GET    /healthz
GET    /workers
POST   /workers                       {id, addr, capacity?, container?}
DELETE /workers/{id}
POST   /workers/{id}/check
POST   /workers/{id}/command          JSON livre -> repassado ao worker
POST   /workers/{id}/container/{action}
```

Contrato do worker: `GET /health -> {"bots":N,"capacity":C,"state":"..."}` e
`POST /command -> JSON`.

### Validação executada

| Comando | Resultado |
|---------|-----------|
| `cargo build` | ok |
| `cargo build --examples` | ok |
| `cargo build --release` | ok |
| `cargo build --features docker` | ok (bollard 0.22 compila) |
| `cargo test` | **4 testes, todos passando** |
| `cargo clippy --all-targets --features docker -- -D warnings` | limpo |
| smoke HTTP real (supervisor + mock worker) | registro → `healthy`/`bots:3` → comando `set-bots` OK |
| backend Docker contra o daemon local | conexão OK; container inexistente → 404 do Docker propagado como 503 |

Footprint medido (só supervisor, não bots): binário release **3,7 MB**; **~5,4 MB
RSS** ocioso; debug 57 MB. O supervisor é I/O-bound e não justifica Rust por
performance.

### Limites do protótipo

- Estado local ao processo; reinício perde o registro (Redis/DB só com >1 supervisor).
- Sem TLS nos health checks (HTTP em rede privada) e sem RBAC além do token.
- Sem métricas Prometheus, histórico de comandos ou warm-up/rolling restart.
- Docker foi validado só até o daemon: conexão OK e erro 404 de container
  inexistente propagado como 503. Não fizemos start/stop de um worker real; sem a
  feature, os endpoints retornam 503.
- Não cria processos diretamente: delega ao Docker/systemd. É um supervisor de
  saúde/comando, não um `Bun.spawn`/PM2.

## 4. Veredito

### Bots em Rust agora? **Não.**

1. `azalea` não tem 1.8.9 nativo; ViaProxy distorce física/combate e adiciona um
   processo por bot.
2. `ghast` tem 1.8.9 nativo e física promissora, mas é **v0.6.2 publicado
   hoje**, projeto de 2026-11-04 com 3 stars, API instável, sem combate/anti-bot/soup
   — adotá-lo agora troca um stack maduro por um unknown no caminho crítico.
3. O custo de portar combate/comportamento é de **semanas a meses** e não ataca o
   gargalo real (IP/proxy/reputação).
4. Não há como validar PvP em escala contra o Mush sem risco de ban; o port ficaria
   preso a simulações/locais.
5. O roadmap entrega fases 1–5 em TS no mesmo período, com o ecossistema 1.8.9
   já pronto.

### Supervisor em Rust depois? **Sim, condicional — não agora.**

O protótipo mostra que tokio+axum+bollard resolve o problema com pouco código e
~5 MB RSS. Mas, até 50–100 bots, o Hive/worker em Bun cobre a demanda e evita
duas linguagens na operação. Critérios objetivos para promover o supervisor Rust
na fase 6:

- >100 bots ou >20 processos worker;
- pausas de GC/instabilidade do supervisor TS medidas em produção;
- necessidade de agendamento multi-host ou de um binário estático sem runtime;
- Docker/orquestração como dor real (não hipotética).

Se o gargalo continuar sendo IP (provável), manter tudo em TS.

### Recomendação

1. **Manter os bots em TS/mineflayer** para as fases 0–5.
2. Implementar o control plane em Bun, mas **publicar o contrato worker**
   (`GET /health`, `POST /command`) desde já — é o que permite plugar este
   supervisor Rust depois sem reescrever bots.
3. **Watchlist:** acompanhar `ghast` (o único cliente Rust nativo 1.8.9 crível).
   Se houver folga, rodar **1 bot AFK local em localhost** por 24 h para medir
   RSS/CPU e churn de API; nunca contra o Mush em escala. Só então considerar
   workers Rust, não uma reescrita.
4. Não usar `azalea` + ViaProxy para PvP 1.8.9.
5. Não benchmarkar com 50 bots reais; usar o servidor local e contas descartáveis.

## Fontes consultadas

- <https://github.com/azalea-rs/azalea> e <https://crates.io/crates/azalea> (0.16.0+mc26.1)
- <https://github.com/azalea-rs/azalea-viaversion>
- <https://ghast.rs>, <https://github.com/Crefax/Ghast>, <https://crates.io/crates/ghast> (0.6.2)
- <https://crates.io/crates/mcproto> (0.10.0)
- <https://github.com/valence-rs/valence> e <https://github.com/Pumpkin-MC/pumpkin-java-multiversion> (servidores)
- `package.json` do repo e o código em `bot-create.ts`/`events/`
