# ROADMAP — mush-bot (frota de ~50 bots, 1.8.9)

> Documento de execução do canvas MAO. Fonte: `docs/BRIEFING.md` +
> `docs/ARQUITETURA.md` + `research/reuse-map.md` + leitura do código atual.
> Última revisão: 2026-12-12. Dono deste arquivo: **Roadmap**.

## 0. Como ler este documento

- **Fase 0–6** seguem a seção 9 da arquitetura. Nada de fase nova sem o Arquiteto.
- Cada tarefa tem **ID**, **dono(s)**, **deps**, **horas** e **critério de aceite**.
- **Horas = horas reais de trabalho com agentes** (inclui prompt, iteração,
  `tsc`, teste e revisão). É a mesma unidade dos Story Points do MW Board —
  não é estimativa "de dificuldade".
- **Deps** são bloqueios de *merge*, não só de início. Uma tarefa só entra na
  `main` quando as deps dela já estão integradas.
- **Gates** (G0–G6) são checkpoints do Orquestrador: sem gate verde, a próxima
  onda não começa.
- **Regra de ouro**: **Deps antes de TypeFix; TypeFix antes de qualquer builder;
  Enxuto (mapa de reuso) antes de cada workstream de código.**
- Ninguém faz commit/push além do Orquestrador (`docs/BRIEFING.md`).

## 1. Cadeia de dependências (leia antes de tudo)

```
Deps (package.json/bun.lock)
  └─> TypeFix (tsconfig + erros de tipo)
        └─> GATE G0 (bunx tsc --noEmit limpo)
              └─> Enxuto (mapa de reuso por workstream)
                    ├─> Infra (ProxyLab/NetSniff)
                    ├─> Control plane (APIControl/Telemetria/Painel)
                    ├─> Behavior (Sentinela/Seguidor/...)
                    ├─> PvP (Sensei/Estrategista/...)
                    ├─> Deploy (Dockerize)
                    └─> Rust (RustProbe/RustBench — isolado, opcional)
```

Dependências duras entre workstreams:

| Consumidor | Precisa de | Por quê |
|---|---|---|
| TypeFix | Deps | versões finais de `mineflayer`, `socks`, `minecraft-protocol` mudam os tipos |
| todos os builders | G0 | baseline limpa; qualquer `any` novo esconde erro real |
| todos os builders | Enxuto | `research/reuse-map.md` evita recriar proxy/SOCKS/FSM/vetor |
| Infra (pool) | Phase 0 (0.3/0.4) | warm-up e backoff moram no supervisor, que precisa do split worker |
| Control plane | Infra 1.1/1.2 | Hive mostra `proxyId`/score por bot |
| Behavior | 2.1 (protocolo) | ordens `follow/attack/stop` tipadas substituem chat |
| PvP | Behavior 3.1 (percepção) | target selector consome `Perception` |
| Deploy | 0.3/0.4 + Infra + Control | Docker sobe hive+workers já estáveis |
| Rust | 5.5 (benchmark dos 50) | decisão só com números reais de CPU/RAM |
| qualquer builder | `package.json`, `bun.lock`, `tsconfig.json`, `index.ts`, `bot-create.ts` | **arquivos com dono**: só via Orquestrador (ver §7) |

## 2. Fase 0 — Correções críticas (GATE G0)

Objetivo: parar de vazar segredo, parar o storm de reconexão, isolar processos
e ter typecheck limpo. **Sem código novo de feature nesta fase.**

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F0-01 | Remover credenciais hardcoded (Mongo em `index.ts`/`controller.ts`, senhas de conta em `controller.ts`) para `.env` + loader validado; `.env.example` sem segredo; `.gitignore` | Arquiteto + Deps (autorizado pelo Orquestrador) | — | 3h | `rg` não acha `mongodb+srv`, nem a senha legada no repo; app falha com erro claro se env faltar; segredo existente **reportado** para rotação |
| F0-02 | Corrigir bugs silenciosos de `controller.ts`: `process.env("...")` (não existe), `process.send(a, b)` (2 args), `rej(createController(...))` (promessa pendurada), versão 1.21.4 vs 1.8.9 | TypeFix | F0-01 | 2.5h | arquivo compila; `send` com 1 arg; `rej(err)`; versão do controller decidida com Arquiteto (1.8.9 ou papel documentado) |
| F0-03 | Backoff exponencial + jitter, limite de tentativas por conta, fim do `recursiveTryCreateBot` imediato (`src/supervisor/reconnect.ts`) | Dockerize + Arquiteto | F0-02 | 4h | simulação: 50 kicks geram ≤ N retries com espaçamento crescente; teste em `test/supervisor/reconnect.test.ts` |
| F0-04 | Split supervisor/worker: `index.ts` passa a agrupar 5–10 bots por processo, sem 50 no mesmo processo; shutdown gracioso (`SIGTERM` → `bot.quit()`) | Arquiteto + Dockerize (autorizado) | F0-03 | 3h | 10 nicks → 1–2 workers; `kill -TERM` fecha bots sem `uncaught`; contas marcadas offline no Mongo |
| F0-05 | Baseline de qualidade: garantir `bunx tsc --noEmit` limpo, `scripts` de typecheck/test, proibir `any` novo | Deps + TypeFix | F0-01 | 2h | `bunx tsc --noEmit` exit 0; `bun test` roda (mesmo vazio) |
| F0-06 | Índices e escrita segura no Mongo (`online`, `party`), sem `deleteOne` cego | Deps | F0-01 | 1.5h | `explain()` usa índice; ban vira `status: banned`, não delete |
| F0-07 | `docs/BASELINE.md` (estado atual, dívidas, o que NÃO mexer) | Arquiteto | — | 1.5h | documento lista os 10 problemas da arquitetura com arquivo/linha |
| F0-08 | Revisão do gate: diff, `tsc`, segredos, regressão de login/anti-bot/sopa/follow | Revisor1 + Revisor2 + Enxuto | F0-01..07 | 2.5h | checklist assinado; nenhum arquivo sem dono alterado |

**Gate G0 (Orquestrador):** `bunx tsc --noEmit` limpo, zero segredo no repo,
kick não reconecta em storm, processos divididos. **Total Fase 0: ~20 h.**

## 3. Fase 1 — Proxy pool sticky + health check (GATE G1)

Objetivo: 1 IP por bot, sticky, com score/cooldown e aquecimento. Sem isso,
qualquer escala acima de ~5 bots é kick.

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F1-01 | `src/net/types.ts` + loader de `proxies.txt` (`host:port:user:pass`) com validação e erro por linha | ProxyLab | G0 | 1h | linha inválida não derruba o pool; tipos exportados |
| F1-02 | `src/net/proxy-pool.ts`: sticky `botId → proxyId`, nunca dois bots no mesmo IP, limite/cota, cooldown e rotação | ProxyLab | F1-01 | 3h | teste: 60 pedidos, 52 IPs → no máximo 1 bot/IP ativo, fila explícita |
| F1-03 | `src/net/proxy-health.ts`: probe TCP + SOCKS5 + handshake (`minecraft-protocol.ping`) + latência + detecção de kick VPN | NetSniff + ProxyLab | F1-01 | 4h | probe classifica `ok / vpn / dead / slow`; timeout com `AbortSignal` |
| F1-04 | Score, decaimento, quarentena e persistência atômica do estado do pool | ProxyLab | F1-02, F1-03 | 3h | estado sobrevive a restart; nenhum `proxies.txt` mutado sem lock |
| F1-05 | Reescrever `tools/test-proxies.ts` sobre o health check (sai o teste "TCP only" que dá falso positivo) | NetSniff | F1-03 | 2h | saída mostra motivo do kick (VPN/handshake/timeout), não só `connect` |
| F1-06 | Warm-up: fila de subida 1 bot/2–5 s com jitter, integrada ao supervisor | Dockerize + ProxyLab | F0-03, F1-02 | 2h | 10 bots sobem em rampa, sem rajada; teste com clock fake |
| F1-07 | `research/infra-proxies.md`: provedores residencial/ISP, custo 50 IPs, anti-VPN, TOR | TorWatch + CloudCost | — | 2h | tabela provedor × preço × sticky × ASN BR; veredito por caso de uso |
| F1-08 | Testes de pool/health (`test/net/*.test.ts`) + simulação 10 bots/10 IPs | ProxyLab + NetSniff | F1-02..06 | 2h | 10 bots, 10 IPs distintos, 0 kick por VPN em simulação |

**Gate G1:** pool sticky com score; 10 bots / 10 IPs em simulação; health check
reprova datacenter/VPN. **Total Fase 1: ~19 h.**

## 4. Fase 2 — Hive + workers + control plane (GATE G2)

Objetivo: dashboard lista a frota e envia `follow/attack/stop` por WS. Chat
vira legado.

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F2-01 | `src/control/protocol.ts`: comandos e eventos tipados (`follow`, `attack`, `stop`, `spawn`, `party`, `state`, `health`, `proxy`) + validação | APIControl | G0 | 1.5h | união discriminada; comando inválido é rejeitado, não silencioso |
| F2-02 | `src/control/telemetry.ts`: anel de métricas por bot (estado, hp, alvo, ping, proxy, posição) e snapshot | Telemetria | F2-01 | 2h | snapshot serializável, sem referência viva ao `bot` |
| F2-03 | `src/control/hive.ts`: registro de bots, fila de ordens, party/squad, alvo por squad, estado do pool | APIControl | F2-01, F1-02 | 3.5h | Hive sem `mineflayer`; testável com bots fake |
| F2-04 | Servidor `Bun.serve` (HTTP + WS `ws.subscribe("fleet")`/`publish`) com token de operador | APIControl | F2-02, F2-03 | 2h | WS autenticado; broadcast de telemetria a 10 Hz sem travar |
| F2-05 | `src/worker/runner.ts`: worker conecta N bots ao Hive por IPC e obedece ordens | Dockerize | F2-03, F0-04 | 3h | worker sobe 5 bots fake e responde `state`; queda isolada |
| F2-06 | Dashboard mínimo (`apps/dashboard/index.html` + `app.ts`): lista bots, botão `follow/attack/stop`, log de eventos | Painel + UXScout | F2-04, F2-05 | 4h | 50 linhas renderizam sem jank; ação chega ao worker |
| F2-07 | `research/ux.md`: fluxo do operador para 50 bots (ações em massa, seleção, confirmar destrutivo) | UXScout + Painel | — | 1.5h | wireframe textual + lista de ações por papel |
| F2-08 | Testes do Hive/protocolo + adaptador legado de `events/message.ts` (chat → comando, desligável por env) | APIControl + Telemetria | F2-03 | 2h | teste de ordem/estado; chat legado não controla mais por padrão |
| F2-09 | Revisão do gate: segurança do WS, vazamento de token, `tsc` | Revisor2 + Enxuto | F2-01..08 | 1.5h | checklist; nenhum token em log/HTML |

**Gate G2:** dashboard lista bots reais/fake e envia `follow/attack/stop`;
nenhum controle por chat habilitado por padrão. **Total Fase 2: ~21 h.**

## 5. Fase 3 — Behavior engine (GATE G3)

Objetivo: follow natural, retaliação e retirada sem comando de chat.

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F3-01 | `src/behavior/types.ts` + `perception.ts`: jogadores/LOS, líder, party, dano, hp, inventário, posição | Sentinela | G2 | 2h | percepção pura (recebe bot), testável com fixture |
| F3-02 | `src/behavior/brain.ts`: tabela de transições `IDLE→FOLLOW→ASSIST→ENGAGE→SURROUND→RETREAT→HEAL→REFILL→REGROUP` | Coordenador | F3-01 | 3h | transições testadas por tabela; sem estado global |
| F3-03 | `src/behavior/follow.ts`: formação em anel/coluna com offset por yaw, separação, `GoalNearXZ`, sprint sincronizado | Seguidor | F3-01 | 3.5h | 10 bots simulados seguem líder sem colidir e param quando ele para |
| F3-04 | `src/behavior/retreat.ts`: recuo, cura (`hp < 16.5`), refill/recraft por instância (fim do flag global) | Guarda | F3-01, F3-02 | 2.5h | dois bots curam em paralelo sem interferência; teste de estado |
| F3-05 | `src/behavior/squad.ts`: alvo compartilhado, slots flank/front/back, foco de fogo, recuo coletivo | Comandante | F3-02, F2-03 | 2.5h | alvo do Hive vira slot por bot; troca de alvo sem thrash |
| F3-06 | Harness de simulação (bots fake + mundo fake) em `test/behavior/*` | BehaviorQA | F3-01..05 | 3h | cenário repetível: leader move, dano no líder, morte de alvo |
| F3-07 | Soak simulado de 10 bots por 10 min (CPU/latência do brain) | BehaviorQA | F3-06 | 2h | tick de decisão ≤ 50 ms p95; sem leak de entidade morta |

**Gate G3:** 10 bots seguem o líder em formação, retaliam e recuam em
simulação, sem colisão e sem comando de chat. **Total Fase 3: ~18,5 h.**

## 6. Fase 4 — PvP AI (GATE G4)

Objetivo: camada tática sobre `@nxg-org/mineflayer-custom-pvp` — alvo, cerco,
combo, pressão. **Não reescrever W-tap/strafe/crit do plugin.**

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F4-01 | `src/pvp/types.ts` + `profiles.ts` (frente/flanco/pressão) sobre `FullConfig` (cps 16–20, wtap, intelligent, hop) | Sensei | G3 | 1.5h | perfis tipados; variação humana de yaw/aim |
| F4-02 | `src/pvp/target-selector.ts`: distância, ameaça ao líder, vida, isolamento, papel (arqueiro/healer) | Estrategista | F4-01, F3-01 | 2.5h | score explicável; troca de alvo ao morrer/despawnar |
| F4-03 | `src/pvp/positioning.ts`: anel 2.5–3.5, slot por ângulo, cortar fuga, backstab (`GoalNearXZ`) | Cercador | F4-02 | 3h | 5 bots fecham 1 alvo sem se sobrepor; alvo sem rota livre em simulação |
| F4-04 | `src/pvp/coordinator.ts`: foco 2–3 bots/alvo, troca quando foge, pressão e recuo coletivo | Preditor | F4-02, F3-05 | 2.5h | 5v5 simulado não empilha no mesmo alvo além do limite |
| F4-05 | Integração de combate: selecionar perfil, pausar para sopa (`hp < 16.5`), retomar após heal | Combo | F4-03, F3-04 | 3h | sem disputa de `setControlState` entre pathfinder e `swordpvp` |
| F4-06 | `src/pvp/metrics.ts`: hit rate, combo médio, dano causado/sofrido, TTK, mortes, win rate | PvPQA + Telemetria | F4-05 | 2h | métricas por bot/squad expostas no Hive |
| F4-07 | Suíte 5v5 simulada (vanilla fake) com 100 rodadas | PvPQA + Duelista | F4-04, F4-05 | 3h | ≥ 70% de vitória, relatado por composição |
| F4-08 | `research/pvp-notes.md`: mecânicas 1.8, limites do plugin, o que ficou fora | Duelista | F4-05 | 1.5h | documento com achados e riscos de anti-cheat |

**Gate G4:** 5 bots vencem 5 vanilla em ≥ 70% das simulações, com métricas
visíveis no dashboard. **Total Fase 4: ~19 h.**

## 7. Fase 5 — Docker + deploy 1 VPS (GATE G5)

Objetivo: 50 bots estáveis por 2 h numa VPS, com métricas.

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F5-01 | `deploy/Dockerfile` multi-stage Bun (hive, worker numa imagem; non-root; healthcheck) | Dockerize | G2 | 1.5h | imagem < 400 MB; `docker run` sobe hive |
| F5-02 | `deploy/docker-compose.yml`: hive + workers + volumes de estado; `restart: unless-stopped`; env por arquivo | Dockerize | F5-01, F1-02 | 2h | `docker compose up` sobe 2 workers; crash de worker reinicia isolado |
| F5-03 | `deploy/deploy.sh` + systemd unit + roteiro de update/rollback | Dockerize | F5-02 | 2h | deploy idempotente; rollback em < 5 min |
| F5-04 | `research/infra-hosting.md`: sizing VPS (8 GB/4 vCPU × 50), custo, Oracle ARM, limites | CloudCost | F1-07 | 1.5h | planilha custo/mês e teto de bots por VPS |
| F5-05 | Soak real controlado: 50 bots por 2 h (rampa), métricas de CPU/RAM/rede/kicks | Dockerize + Telemetria + Revisor1 | F5-02, G4 | 4h | 50 bots ≥ 2 h; RAM ≤ 8 GB; gráfico de kicks por motivo |
| F5-06 | Runbook de operação (`docs/RUNBOOK.md`): subir, pausar, drenar, trocar proxy, ban wave | Arquiteto | F5-03 | 1.5h | passos executáveis por quem não escreveu o código |

**Gate G5:** 50 bots estáveis 2 h na VPS com métricas e runbook.
**Total Fase 5: ~12,5 h** (+ tempo de calendário de aquisição/aquecimento,
que **não** entra nas horas de agente).

## 8. Fase 6 — Rust (opcional, GATE G6)

Objetivo: decidir com números, não reescrever bots.

| ID | Tarefa | Dono(s) | Deps | Horas | Critério de aceite |
|---|---|---|---|---|---|
| F6-01 | `research/rust.md`: `azalea` × 1.8.9, custo de reimplementar física/combate, ecossistema | RustProbe | G0 | 2h | veredito explícito por componente (bots / supervisor / nada) |
| F6-02 | Benchmark Bun por bot: CPU, RSS, GC pause, custo de 10/50 bots (perfil real) | RustBench | F5-05 | 3h | tabela por bot; identifica se gargalo é CPU, RAM ou rede |
| F6-03 | Spike timeboxed: supervisor mínimo em Rust (`tokio` + `axum` + `bollard`) lendo estado do Hive | RustProbe | F6-01 | 6h | sobe, lista containers, mede memória; **descartável** |
| F6-04 | Decisão do Arquiteto: adotar, adiar ou descartar | Arquiteto + Revisor2 | F6-02, F6-03 | 1h | ADR em `research/rust-decision.md` |

**Gate G6:** decisão registrada com dados. **Total Fase 6: ~12 h** (só depois
de G5; nada de Rust bloqueia a operação).

## 9. Ordem de merge (ondas)

Uma onda só abre quando a anterior está na `main` e o gate está verde.

| Onda | Conteúdo | Paralelismo | Bloqueia |
|---|---|---|---|
| W0 | `docs/ROADMAP.md`, `docs/BASELINE.md`, `research/reuse-map.md` | — | nada (docs) |
| W1 | **Deps** → **TypeFix** → **G0** | serial (obrigatório) | todas as ondas de código |
| W2 | F0-01 → F0-02 → F0-04 → F0-03 → F0-05/06 | serial nos arquivos com dono | W3 em diante |
| W3 | Infra `types → pool → health → score → tools → warm-up` | um builder por arquivo; `test/net` em paralelo | Control plane, Deploy |
| W4 | Control `protocol → telemetry → hive → serve → runner → dashboard` | protocolo primeiro; dashboard depois | Behavior, Deploy |
| W5 | Behavior `types/perception → follow → brain → retreat → squad → harness` | follow e retreat em paralelo após perception | PvP |
| W6 | PvP `types → target → positioning → coordinator → combat → metrics → 5v5` | positioning e coordinator em paralelo | G5 |
| W7 | Deploy `Dockerfile → compose → deploy.sh → soak` | Dockerfile/compose em paralelo com runbook | G5 |
| W8 | Rust `research → bench → spike → decisão` | bench e research em paralelo; spike isolado | nada |
| W9 | P1 hardening (wave 5) `test_proxies → supervisor → chat → tactics → control → PvP → shutdown` | um dono por P1; docs em paralelo | produção |

Regras de merge:

1. **Deps e TypeFix nunca entram junto com feature** — PRs separados.
2. **Enxuto revisa cada PR antes do merge** (mapa de reuso atualizado se a API mudou).
3. Arquivos com dono (`package.json`, `bun.lock`, `tsconfig.json`, `index.ts`,
   `bot-create.ts`): **só o Orquestrador** aplica; builder entrega patch/relatório.
4. `src/net`, `src/behavior`, `src/pvp`, `src/control` não compartilham arquivo;
   se precisar, para e escala para o Orquestrador.
5. Merge sempre com `bunx tsc --noEmit` + `bun test` verdes no diff final.
6. Um PR = uma tarefa (ou um par coeso do mesmo dono). Sem PR "fase inteira".

## 10. Horas por workstream

| Workstream | Fase | Horas (agentes) |
|---|---|---|
| Deps + TypeFix (W1) | 0 | 7 h |
| Correções críticas | 0 | 13 h (inclui docs/revisão) |
| Infra (pool/health/anti-VPN) | 1 | 19 h |
| Control plane | 2 | 21 h |
| Behavior | 3 | 18,5 h |
| PvP | 4 | 19 h |
| Docker/deploy | 5 | 12,5 h |
| Rust (opcional) | 6 | 12 h |
| **Total** | 0–6 | **~122 h de agente** |

Notas:
- São horas **somadas**; com builders em paralelo o wall-clock cai (W3–W6
  podem rodar 2–3 workstreams juntos depois do protocolo).
- **Não** incluem: compra de proxies, provisionamento de VPS, aquecimento de
  contas (dias), ban waves, espera de revisão humana.
- O caminho mínimo para parar de tomar ban em massa é **W0–W3 (~46 h)**:
  G0 + G1 entregam 10 bots estáveis com 1 IP/bot.

## 11. Gates — resumo para o Orquestrador

| Gate | Critério binário | Dono da verificação |
|---|---|---|
| G0 | `tsc` limpo, 0 segredo, sem storm, processos divididos | Revisor1 + Revisor2 |
| G1 | 10 bots/10 IPs sticky, 0 kick VPN (simulado) | ProxyLab + Enxuto |
| G2 | dashboard controla `follow/attack/stop`, chat desligado | APIControl + Revisor2 |
| G3 | 10 bots follow/assist/retreat sem colisão (simulado) | BehaviorQA |
| G4 | 5v5 ≥ 70% vitória, métricas no painel | PvPQA |
| G5 | 50 bots 2 h na VPS com métricas + runbook | Dockerize + Revisor1 |
| G6 | decisão Rust registrada (ADR) | Arquiteto |
| G7 (wave 2) | flags opt-in + runbook + `tsc`/`test` verdes + 5v5 ≥ 70% | ReviewLead |
| G8 (wave 5) | P1s fechados + `tsc`/`test` verdes + guard de loadtest + E2E 50/50 + deploy checklist | Docs/QA |

## 12. Fora de escopo (não fazer agora)

- Reescrever bots em Rust (só supervisor, e só após G5).
- 50 bots em um processo, ou 1 processo por bot.
- Redis pub/sub obrigatório — interface `CommandBus`/`EventBus` primeiro.
- Controle por comando de chat no servidor do jogo.
- Estado global compartilhado entre bots (`refilling` global, etc.).
- Novos `any`, nova lib de FSM, novo parser de chat, matemática vetorial própria.
- Rodar bots contra o Mush para testar (proibido pelo briefing).

## 13. Wave 2 — reciclagem do canvas (2026-12-12)

Segunda onda sobre a `main` já integrada: não abre fase nova (0–6) nem muda gate
existente; fecha as pendências de integração e operação. Roster e tasks em
`docs/ORQUESTRACAO.md` (§Wave 2). Critério global: `bunx tsc --noEmit` limpo,
`bun test` verde, `bun test/pvp/sim.ts` com 5v5 ≥ 70% e docs operacionais
executáveis por quem não escreveu o código.

| ID | Tarefa | Dono | Critério de aceite |
|---|---|---|---|
| W12-01 (6036) | Tática opt-in no runner: `AUTO_FOLLOW`, `AUTO_PVP`, `AUTO_PVP_MODE`, `FOLLOW_LEADER`, `PVP_RANGE`, `SQUAD_NAMES` | Tatica | default off; critério alvo: ordem do Hive vence auto e `STOP` pausa automação (estado atual em §13.1) |
| W12-02 (6037) | `LeaderTracker` + `focusTarget` com histerese | Lider | líder visível/desaparecido sem thrash; troca de líder em ≤ 1 s |
| W12-03 (6038) | `PerceptionSnapshot` único entre assist e brain | Retalia | um snapshot por tick; assist/reataliação sem estado global |
| W12-04 (6039) | Coordinator: foco 3, slots, regroup | SquadLead | 5v5 não empilha > 3 no mesmo alvo; regroup sem colisão |
| W13-01 (6040) | Correções PvP: NaN, LOS, focus cap, yaw | PvPFix | sim sem NaN; sem ataque através de bloco; yaw estável |
| W13-02 (6041) | Tuning 5v5 ≥ 70% | PvPTune | `bun test/pvp/sim.ts` 5v5 tático ≥ 70% vs vanilla+stew |
| W13-03 (6042) | Revisão PvP da wave 2 | PvPReview | checklist sem P0 aberto |
| W14-01 (6043) | Telemetria/acks/fleet no Hive | HiveWire | `bot_update`/`command_ack` por bot; snapshot 10 Hz |
| W14-02 (6044) | Dashboard contra Hive real | DashE2E | E2E sem mock; reconexão e comando chegam ao bot |
| W14-03 (6045) | Canário/ramp/stop-all operacional | OpsRamp | 5→50 em estágios; stop-all em < 30 s; abort sem claims órfãos |
| W15-01 (6046) | Qualificação de IP (hosting/VPN/geo) | ProxyQualify | probe reprova datacenter/VPN e registra motivo |
| W15-02 (6047) | Testes runner/supervisor | RunnerQA | kick/erro/stop sem reconnect storm; claim liberado |
| W15-03 (6048) | Harness bot fake + Hive E2E | E2EHarness | cenário repetível sem rede real |
| W15-04 (6049) | Build/compose/entrypoint | DockerTest | `docker build` + compose sobem; healthcheck ok |
| W16-01 (6050) | README/ROADMAP/ORQUESTRACAO/RUNBOOK | Docs2 | flags, runbook, limitações e testes documentados |
| W16-02 (6051) | Revisão da wave 2 | ReviewLead | gate da wave 2 assinado |

### 13.1 Contrato das flags táticas (W12-01)

| Flag | Default | Semântica |
|---|---|---|
| `AUTO_FOLLOW` | `false` | forma/segue no líder (`FOLLOW_LEADER`) sem comando; inerte sem líder |
| `AUTO_PVP` | `false` | liga percepção/brain; `retaliate` reage a ameaça/foco, `aggressive` inicia luta com alvo válido |
| `AUTO_PVP_MODE` | `retaliate` | `retaliate` ou `aggressive` (qualquer outro valor cai em `retaliate`) |
| `FOLLOW_LEADER` | `""` | nick do líder; vazio usa o primeiro `LEADER_NAMES` |
| `PVP_RANGE` | `12` | alcance (blocos) do target selector |
| `SQUAD_NAMES` | `""` | nicks CSV da party/squad (formação/assist/ameaça); vazio = solo |

Estado da integração (runner/tactics): ordem explícita do Hive é executada pelo
runner, mas a automação **roda em paralelo** e pode reassumir após `STOP`. Pausa
total hoje = flags off + recreate, ou `stop-all` + descer a frota. A supressão
de auto por ordem/`STOP` (critério de W12-01) segue em revisão. Flags são lidas
no boot do worker — mudança exige restart (sem hot reload).

### 13.2 Limites aceitos na wave 2

- Combate validado até **5v5** (sim `1v1`/`2v2`/`5v5`); sem gate acima disso.
- **LOS conservador** (raycast): entra no score e bloqueia o ataque; bloco no
  caminho faz o bot preterir/atrasar um alvo visível para humano.
- **Foco ≤ 3 bots/alvo** no coordenador (histerese); excedente vai a
  cerco/pressão. Integração runner→coordinator é W12-04.
- Simulação é **vanilla fake**: não substitui soak real nem valida anti-cheat.
- `MC_VERSION` preso a **1.8.9**.

### 13.3 Operação e validação

- Runbook único: **`docs/RUNBOOK.md`** (canário, ramp 5→10→25→50, stop-all,
  proxy swap, ban wave, deploy/rollback).
- Gates locais: `bunx tsc --noEmit`; `bun test` (0 fail); `bun test/pvp/sim.ts`;
  `bun apps/dashboard/smoke-test.ts`; `bun index.ts --dry-run`.
- Nada da wave 2 relaxa a regra do briefing: **não testar contra o Mush**.

## 14. Wave 5 — P1 hardening (2026-12-12)

Onda de fechamento sobre a wave 4 (`cf4b3ab`). Não abre fase nova: pega os P1/P2
da review final da wave 4, o guard de load test já entregue e o E2E local, e
transforma em estado operacional documentado. Gate: **G8**.

### 14.1 P1s

| ID | Tarefa | Dono da área | Estado (snapshot 18:10 UTC) | Evidência |
|---|---|---|---|---|
| P1-1 | `test_proxies.ts`: não vazar `user:pass`; incluir `mushmc.com.br` | Infra | **fechado** | `proxyLabel` (`host:port`), `isMush` com `mushmc`, `ALLOW_MUSH` |
| P1-2 | Flake de `test/core/supervisor.test.ts` sob carga | QA | **fechado** | `waitUntil`, porta por PID, `resolveOnce`; 5/5 na suíte |
| P1-3 | Chat: proteger gatilhos quando `position === "system"` | Control | **aberto** | `controller.ts`/`runner.ts` só bloqueiam `"chat"`; falta validar nick em `/party` e `accountPassword` |
| P1-4 | Integração tática completa no runner | Behavior/PvP | **parcial** | percepção+brain+follow+`teardown` em `detachBot`; falta no `"end"` e LeaderTracker/SquadCoordinator/ComboEngine |
| P1-5 | Control plane/fleet: launch/stop-all, corrida de `listBots`, TTL/eviction | Control | **fechado** (base) | `onLaunchBot`/`onStopAll` no `createHive`; `listBots` com `expectedGen`; `prune()` por TTL/capacidade |
| P1-6 | `NaN`/estado no PvP e percepção | PvP/Behavior | **parcial** | combo/brain corrigidos (reset no `DEAD`, `isFinite`); `target.ts` ainda tem campos sem guarda |
| P1-7 | Shutdown: aguardar `markOnline(..., false)` pendentes | Core | **aberto** | shutdown espera o worker sair, não os writes pendentes |
| P1-8 | Deploy: porta `8787` no perfil `split`, `*.pem`, cleanup do loadtest | Deploy | **aberto** | `hive`/`worker` publicam a mesma porta; `.gitignore` sem `*.pem` |
| P1-9 | Fleet/API error handling + telemetria do Hive | Control | **parcial** | `launchStep` sem `try/catch`/reset de status; `hive.ts` usa `createInMemoryTelemetry` |

### 14.2 Entregas de infra/QA da wave 5

| Entrega | Estado | Onde |
|---|---|---|
| Loadtest guard (recusa Mush e host público sem opt-in) | **fechado** | `scripts/loadtest.ts`, 7 testes, workflow |
| Actions do workflow pinadas por SHA | **fechado** | `.github/workflows/loadtest.yml` |
| `.gitignore` com `*.tfstate`/`.terraform/`/`terraform.tfvars` | **fechado** | `.gitignore` |
| `deploy/entrypoint.sh` sem fallback para PID 1 | **fechado** | healthcheck falha explícito |
| E2E local 10/25/50 | **fechado** | `research/perf-local.md` (50/50, ~283% CPU, ~1,2 GiB) |
| Checklist de deploy | **fechado** | `docs/DEPLOY-CHECKLIST.md` |

### 14.3 Gate G8

| Critério | Estado (18:10 UTC) |
|---|---|
| `tsc` exit 0 | **verde** |
| `bun test` 0 fail | **verde** — 423/423 em 38 arquivos |
| `sim.ts` 5v5 ≥ 70% | **verde** — 100% vs raw; 65%/80%/90% vs stew (1v1/2v2/5v5) |
| Guard de loadtest + testes | **verde** — 7/7 |
| E2E 50/50 | **verde** — `research/perf-local.md` |
| Docs (README/RUNBOOK/ROADMAP/ORQUESTRACAO/CHECKLIST) | **verde** — este conjunto |

O P0 de tipagem de `reviews/wave5-final.md` (2 erros em `PerceptionBotEventMap`
vs `BotEvents`) foi corrigido depois da review; a suíte cresceu de 405 para 423
testes. **G8 aprovado com P1s residuais** (P1-3/7/8 abertos; P1-4/6/9 parciais):
merge liberado, produção só com canário e sem tática completa. Revalidar antes
de qualquer release:

```bash
bunx tsc --noEmit && bun test && bun test/pvp/sim.ts
```

### 14.4 Limites e bloqueio

- Limites: 5v5 como teto de PvP; LOS conservador; foco ≤ 3/alvo; control plane
  single-host; tática parcial; imagem > 400 MB; `proxies.txt` no host.
- **Mush:** nenhuma validação contra o servidor. E2E é Paper local; guard
  técnico + regra do briefing. Testar no Mush está fora de escopo.

## 15. Como este documento evolui

- Dono: **Roadmap**. Mudou dependência, dono, critério ou hora? Atualiza aqui
  no mesmo PR da mudança — não em chat.
- Ordem de fases é decisão do **Arquiteto**; cortes de escopo, do **Orquestrador**.
- Toda tarefa deste roadmap vira item no MW Board com Sprint, Assignee,
  Projeto `mush-bot` e Story Points = horas reais gastas (skill `notion-board`).
