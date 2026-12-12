# Orquestração — 32 agentes no canvas MAO

> Estado em 2026-12-12. Fonte: `mao tasks`. Workstreams: W6 Infra, W7 Behavior,
> W8 PvP, W9 Control/UX, W10 Deps/Rust, W11 Docs/QA.

## Roster e tarefas

| # | Agente | Preset | Papel | Workstream | Tarefa | Status |
|---|--------|--------|-------|------------|--------|--------|
| 1 | Enxuto | Antigravity | Lean Reviewer | W11 | `research/reuse-map.md` | ✅ |
| 2 | ProxyLab | Antigravity | Mush Infra | W6 | `src/net/proxy-pool.ts`, `proxy-health.ts`, bench | ✅ |
| 3 | NetSniff | OpenCode | Mush Infra | W6 | `tools/net-bench.ts`, `research/infra-metrics.md` | ✅ |
| 4 | AntiDetect | OpenCode | Mush Infra | W6 | `research/antibot.md` | ✅ |
| 5 | Dockerize | OpenCode | Mush Infra | W6 | `deploy/Dockerfile`, compose, entrypoint | ✅ |
| 6 | CloudCost | Antigravity | Mush Infra | W6 | `research/hosting.md`, `deploy/provision.sh`, terraform | ✅ |
| 7 | TorWatch | Antigravity | Mush Infra | W6 | `research/tor.md`, `tools/tor-probe.ts` | ✅ |
| 8 | Sentinela | Antigravity | Mush Behavior | W7 | `src/behavior/perception.ts` | ✅ |
| 9 | Seguidor | OpenCode | Mush Behavior | W7 | `src/behavior/follow.ts` | ✅ |
| 10 | Guarda | Antigravity | Mush Behavior | W7 | `src/behavior/assist.ts` | ✅ |
| 11 | Coordenador | OpenCode | Mush Behavior | W7 | `src/behavior/squad.ts` | ✅ |
| 12 | Comandante | Antigravity | Mush Control | W9 | `src/control/types.ts`, `bus.ts` | ✅ |
| 13 | BehaviorQA | OpenCode | Mush Behavior QA | W11 | `test/behavior/**` | ✅ |
| 14 | Sensei | Antigravity | Mush PvP Research | W8 | `research/pvp-techniques.md` | ✅ |
| 15 | Estrategista | OpenCode | Mush PvP Research | W8 | `docs/pvp-design.md` | ✅ |
| 16 | Cercador | Antigravity | Mush PvP Dev | W8 | `src/pvp/surround.ts` | ✅ |
| 17 | Preditor | Antigravity | Mush PvP Dev | W8 | `src/pvp/predict.ts` | ✅ |
| 18 | Combo | OpenCode | Mush PvP Dev | W8 | `src/pvp/combo.ts` | ✅ |
| 19 | Duelista | OpenCode | Mush PvP Dev | W8 | `src/pvp/target.ts`, `brain.ts` | ✅ |
| 20 | PvPQA | Antigravity | Mush PvP QA | W8 | `test/pvp/sim.ts`, `research/pvp-metrics.md` | ✅ |
| 21 | Painel | OpenCode | Mush Control | W9 | `apps/dashboard/**` | ✅ |
| 22 | Telemetria | Antigravity | Mush Control | W9 | `src/control/telemetry.ts` | ✅ |
| 23 | APIControl | Antigravity | Mush Control | W9 | `src/control/api.ts`, `server.ts` | ✅ |
| 24 | UXScout | OpenCode | Mush Docs | W9 | `research/ux.md` | ✅ |
| 25 | Deps | OpenCode | Mush Deps | W10 | `package.json`, `bun.lock`, `research/deps.md` | ✅ |
| 26 | TypeFix | Antigravity | Mush TypeFix | W10 | `events/**`, `utils/**`, `research/typecheck.md` | ✅ |
| 27 | RustProbe | OpenCode | Mush Rust | W10 | `research/rust.md`, `experiments/rust/supervisor` | ✅ |
| 28 | RustBench | Antigravity | Mush Rust | W10 | `experiments/rust-bench`, `research/rust-bench.md` | ✅ |
| 29 | Arquiteto | OpenCode | Mush Docs | W11 | `docs/PLANO-MESTRE.md` | ✅ |
| 30 | Roadmap | OpenCode | Mush Docs | W11 | `docs/ROADMAP.md` | ✅ |
| 31 | Revisor1 | OpenCode | Mush QA | W11 | `reviews/infra-control.md` | ✅ |
| 32 | Revisor2 | Antigravity | Mush QA | W11 | `reviews/behavior-pvp.md`, `reviews/security.md` | ✅ |

## O que já foi entregue (destaques)

- **Arquitetura**: `docs/ARQUITETURA.md`, `docs/PLANO-MESTRE.md` (27 decisões), `docs/ROADMAP.md` (43 tarefas).
- **Rede**: pool sticky com health/score/cooldown e 1 IP por bot; bench.
- **Behavior**: percepção, retaliação/assist, squad reducer.
- **PvP**: predição, cerco (Hungarian + histerese), design de FSM, métricas simuladas.
- **Control**: bus tipado, telemetria, API HTTP/WS, dashboard (em andamento), UX.
- **Deps**: mineflayer 4.39, custom-pvp 1.7.16, mongodb 7.10, TS 5.9; `predictTicks`.
- **Rust**: bench mostra Bun com folga; Rust só acima de ~100 bots.

## Próximos passos

1. Fechar as 9 tarefas em andamento (✅).
2. Cleaners por área (Net, Behavior, PvP, Control, Core) — um novo por área, builders já entregues são dispensados para abrir vaga.
3. Revisar relatórios dos Cleaners e aplicar itens P0/P1.
4. `bunx tsc --noEmit` + `bun test` verdes.
5. Integrar `Hive → worker → behavior → PvP` e subir 5 → 50 com ramp.
6. Rotacionar credenciais vazadas (Mongo/proxies) e validar `.env`.

## Cleaners (pós-integração)

| Cleaner | Área | Resultado |
|---------|------|-----------|
| LimpaNet | `src/net`, `tools`, `deploy`, `test/net` | −3 linhas, docs alinhados |
| LimpaBehavior | `src/behavior`, `test/behavior` | −36 linhas, contratos mantidos |
| LimpaPvP | `src/pvp`, `test/pvp` | −84 linhas, sim determinístico igual |
| LimpaControl | `src/control`, `apps/dashboard` | −63 linhas, auth fail-closed mantido |
| LimpaCore | `src/core`, `src/worker`, `index.ts`, `events`, `utils` | −12 linhas, claim/backoff/redaction intactos |

Validação final: `bunx tsc --noEmit` limpo; `bun test` 182 pass / 0 fail.

## P0 corrigidos após as revisões

- Token único (`CONTROL_TOKEN`) e API **fail-closed** sem token.
- `src/control/hive.ts` liga HTTP/WS ao `ControlBus` (comando deixa de ser aceito sem efeito).
- Credenciais de proxy não vazam mais em IPC/logs (`host:port` apenas).
- Claim de conta atômico + capacidade real + heartbeat/reaper de contas órfãs.
- Túnel SOCKS5 com timeout, teardown em erro/kick e keepalive configurável.
- Segredos removidos do código (`MONGO_URI`, senha de conta); `proxies.txt` fora do git.
- Dashboard servido pelo próprio Hive (sem CORS/build) e `hive.ts` executável.

## Wave 2 — reciclagem do canvas (2026-12-12)

Dispensados 16 agentes com trabalho concluído (5 Cleaners + 11 builders/pesquisadores).
Mantidos 16 donos de área. Recrutados 16 novos (8 Antigravity + 8 OpenCode).

| Workstream | Agente | Foco | Task |
|------------|--------|------|------|
| W12 Tática | Tatica | integra perception + brain + follow no runner (opt-in) | 6036 |
| W12 Tática | Lider | LeaderTracker, focusTarget, histerese | 6037 |
| W12 Tática | Retalia | unifica PerceptionSnapshot do assist | 6038 |
| W12 Tática | SquadLead | coordinator: foco 3, slots, regroup | 6039 |
| W13 PvP | PvPFix | NaN, LOS, focus cap, yaw | 6040 |
| W13 PvP | PvPTune | 5v5 ≥70% no sim | 6041 |
| W13 PvP | PvPReview | revisão PvP | 6042 |
| W14 Control | HiveWire | telemetria/acks/fleet | 6043 |
| W14 Control | DashE2E | dashboard contra Hive real | 6044 |
| W14 Control | OpsRamp | ramp/canary/stop-all | 6045 |
| W15 Infra/QA | ProxyQualify | qualificação de IP (hosting/VPN/geo) | 6046 |
| W15 Infra/QA | RunnerQA | testes do runner/supervisor | 6047 |
| W15 Infra/QA | E2EHarness | bot fake + Hive E2E | 6048 |
| W15 Infra/QA | DockerTest | build/compose/entrypoint | 6049 |
| W16 Docs/Review | Docs2 | README/runbook/roadmap | 6050 |
| W16 Docs/Review | ReviewLead | revisão da wave 2 | 6051 |

Regra de reciclagem: ao fechar uma task, o agente é dispensado (ou recebe follow-up se for dono
da área); o slot é preenchido por um novo agente da próxima frente. O canvas fica em ~32.

### Wave 2 — contrato de entrega (docs)

Documentado em `README.md`, `docs/ROADMAP.md` (§13) e **`docs/RUNBOOK.md`**:

| Tema | Onde | Conteúdo |
|---|---|---|
| Flags táticas | README + ROADMAP §13.1 | `AUTO_FOLLOW`, `AUTO_PVP`, `AUTO_PVP_MODE`, `FOLLOW_LEADER`, `PVP_RANGE`, `SQUAD_NAMES`; default off/retaliate; auto pode reassumir após `STOP` (limite documentado) |
| Operação | `docs/RUNBOOK.md` | canário 5 → ramp 10/25/50, stop-all, proxy swap, ban wave, deploy/rollback |
| Limitações | README + ROADMAP §13.2 | teto 5v5, LOS conservador, foco ≤ 3/alvo, sim vanilla fake, 1.8.9 |
| Testes/sim | README + RUNBOOK §8 | `bun test` (0 fail), `tsc --noEmit`, `bun test/pvp/sim.ts`, smoke do dashboard, `--dry-run` |

Regra da wave 2 que não muda: **nada roda contra o Mush** para validar; evidência
é simulação, mock de Hive e/ou bot fake. O gate G7 (ReviewLead) só fecha com
`tsc`/`test` verdes, 5v5 ≥ 70% e runbook executável.

Status 6050: README, ROADMAP §13, ORQUESTRACAO e `docs/RUNBOOK.md` atualizados.

## Waves 3–4 — P0 hardening (mergeada em `cf4b3ab`)

| Frente | Entrega | Estado |
|---|---|---|
| Chat auth | `Set.has(username)` exato + gate `position === "chat"` | fechado |
| `test_proxies.ts` | default `127.0.0.1`, `ALLOW_MUSH`, `proxies.dead.txt` não destrutivo | fechado (P1 de log na wave 5) |
| Proxy sharding | `shardProxies` via `PROXY_SHARD_INDEX`/`PROXY_SHARD_COUNT` | fechado |
| ACK real | `command_ack` → `hive.bus.ack` com timeout e rejeição no `exit` | fechado |
| Terraform SSH | `allowed_ssh_cidrs` explícito; recusa `0.0.0.0/0`/`::/0` | fechado |
| Loadtest guard | `assertAuthorizedTarget` + 7 testes + input `allow_public_target=false` | fechado |
| E2E local | Paper em Docker, 10/25/50 bots, 50/50 online | fechado |
| Review | `reviews/wave4.md`, `reviews/wave4-final.md` — merge aprovado com P1s | fechado |

## Wave 5 — P1 hardening e docs finais (2026-12-12)

Onda de fechamento: P1s da review final + infra/QA + documentação operacional.
Não há roster novo registrado; o trabalho é por **dono de área**.

| Área | Item | Estado (snapshot 18:10 UTC) | Evidência |
|---|---|---|---|
| Infra | P1-1 `test_proxies.ts` sem `user:pass`, com `mushmc.com.br` | **fechado** | `proxyLabel`, `isMush`, `ALLOW_MUSH` |
| QA | P1-2 flake do `supervisor.test.ts` | **fechado** | `waitUntil`, porta por PID, `resolveOnce` |
| Control | P1-3 chat `position === "system"` + nick/`accountPassword` | **aberto** | só `"chat"` é bloqueado |
| Behavior/PvP | P1-4 integração tática completa + teardown no `end` | **parcial** | percepção+brain+follow; sem Leader/Squad/Combo |
| Control | P1-5 fleet wiring + TTL/eviction | **fechado** (base) | `onLaunchBot`/`onStopAll`, `prune()` |
| PvP | P1-6 `NaN`/estado | **parcial** | combo/brain ok; `target.ts` residual |
| Core | P1-7 flush de `markOnline` no shutdown | **aberto** | espera worker, não writes |
| Deploy | P1-8 porta `8787` no split, `*.pem`, cleanup do loadtest | **aberto** | compose/gitignore/workflow |
| Control | P1-9 `try/catch` do fleet/API + `TelemetryCollector` no Hive | **parcial** | `launchStep`/`hive.ts` |
| Infra/QA | Loadtest guard + actions pinadas + entrypoint/Terraform | **fechado** | workflow e testes |
| Docs | README/RUNBOOK/ROADMAP/ORQUESTRACAO + `DEPLOY-CHECKLIST.md` | **fechado** | este conjunto |

**Gate G8:** aprovado com P1s residuais. Medição: `tsc` 0, 423/423 testes,
`sim.ts` 100%/65–90%, secret scan `--tracked-only` exit 0, E2E 50/50. O P0 de
tipagem de `reviews/wave5-final.md` foi corrigido depois da review.

**Bloqueio do Mush:** wave 5 não muda a regra — nenhuma validação contra o
servidor; E2E é Paper local, guard no loadtest, sim/bot fake para o resto.
