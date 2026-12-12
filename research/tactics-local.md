# Tática no servidor local — Wave 3 (task 6077)

Data: 2026-12-12 · dono: Tatica (W12) · escopo: `src/worker/tactics.ts` + `test/worker/**`

## Resultado curto

- **Não existe** `test/e2e/local-server` (Paper/compose) neste repo no momento da
  execução, e o agente **DockerTest não está conectado** neste canvas
  (`mao ask "DockerTest"` → `no connected agent matches "DockerTest"`).
- Fallback executado conforme a task: cenário de **10 bots por 60 s** no harness
  determinístico `test/worker/tactics-local.test.ts` (bot fake com
  players/entity/inventory/swordpvp/pathfinder, timers manuais e física de
  aproximação de 5 blocos/s).
- Resultado: **15 pass / 0 fail** em `tactics.test.ts` + `tactics-local.test.ts`;
  suíte completa e `tsc --noEmit` verdes.

## Cenário simulado

| Item | Valor |
|------|-------|
| Bots | `bot01`…`bot10` (10 bots) |
| Líder | `bot01` via `FOLLOW_LEADER=bot01` |
| Squad | `SQUAD_NAMES=bot01,…,bot10` (todos party) |
| PvP | `AUTO_PVP=true`, `AUTO_PVP_MODE=retaliate`, `PVP_RANGE=12` |
| Follow | `AUTO_FOLLOW=true` |
| Duração | 60 s simulados = 600 passos de 100 ms (tick do controller) |
| Inimigos | `enemyAlpha` (3,64,1) e `enemyBravo` (0,64,8); entram no render só na fase 2 |

Fases:

1. **0–15 s — follow:** bots convergem ao redor do líder. Aos 5 s cada bot recebe
   `entityHurt` cuja fonte é outro membro da party (teste de friendly fire).
2. **15–40 s — combate forçado:** o líder publica `enemyBravo` como `focusTarget`
   (o LeaderTracker real reemite o TTL a cada segundo); `enemyAlpha`, mais perto,
   não pode roubar o alvo.
3. **40–60 s — reformação:** foco limpo, inimigos removidos do render; bots
   voltam ao follow.

## O que foi validado

### Formação

- O líder **não segue a si mesmo** (`snapshot.follow === null`).
- Os 9 seguidores ocupam **slots distintos** (distância par a par > 0,5 bloco) e
  ficam no anel de 3–5 blocos do líder (validação aceita 2–7 e raio final < 8).
- `TacticsController` agora deriva `slot`/`count` de `SQUAD_NAMES`: ordena os
  seguidores (squad menos o líder), inclui o próprio bot se a lista não o tiver e
  usa o índice como slot. Sem `SQUAD_NAMES`, mantém o comportamento antigo
  (1 seguidor, slot 0).
- Teste unitário cobre `count=3`, `slot=1` para `SQUAD_NAMES=lider,zebra,bot1,alfa`
  com líder `lider`.

### Party nunca atacada

- **0 ataques** antes do foco, mesmo com `entityHurt` de membro da party registrado
  pelo `PerceptionContext`. O `TargetSelector`/`isEligibleTarget` descarta
  party/líder e o cérebro volta a `IDLE`.
- Durante todo o combate, **100% dos ataques** tiveram como alvo `enemyBravo`;
  nenhum ataque a `enemyAlpha`, a aliados ou ao líder.

### forcedTarget do líder

- Depois do foco, **os 10 bots** reportam `targetId=101` (`enemyBravo`) no
  `snapshot()`, apesar de `enemyAlpha` estar mais próximo.
- 7/10 bots entraram no alcance de 3,0 e desferiram golpes; total de ataques
  consistente (~48–49 por bot no intervalo).
- Ao limpar o foco e remover inimigos, **nenhum ataque novo** é emitido e a
  formação volta a ser válida em 20 s.

## Achado para a Wave 3 de PvP (não corrigido aqui)

3/10 bots ficaram oscilando em **3,2–3,6 blocos** do alvo, em `SURROUND`/
`APPROACH`, sem entrar no `attackRange` de 3,0. O cerco usa raio padrão 3,0
(`DEFAULT_SURROUND_RADIUS`) com folga de aproximação, então parte do anel fica
logo fora do alcance. Recomendação para o **PvPTune (6041)**: reduzir a folga do
ponto de aproximação ou aumentar o `attackRange` efetivo em ~0,2–0,5, medindo no
sim 5v5. Não alteramos `src/pvp/**` nesta task (fora do escopo).

## Como reproduzir

```bash
bun test test/worker/tactics-local.test.ts
bun test test/worker/tactics.test.ts
bunx tsc --noEmit
```

O teste é determinístico e roda em ~200 ms; não abre sockets nem toca o Mush.

## Quando o Paper local existir

Plano de execução real (substitui o harness quando `test/e2e/local-server` for
entregue pelo DockerTest):

1. Subir o compose do Paper (`docker compose -f test/e2e/local-server/docker-compose.yml up -d`
   ou comando equivalente documentado pelo DockerTest) e aguardar a porta.
2. Criar `.env` de teste com `MC_HOST=127.0.0.1`, `MC_PORT=<porta>`,
   `MC_AUTH=offline`, `REQUIRE_PROXY=false`, `AUTO_FOLLOW=true`,
   `FOLLOW_LEADER=bot01`, `AUTO_PVP=true`, `AUTO_PVP_MODE=retaliate`,
   `PVP_RANGE=12`, `SQUAD_NAMES=bot01,…,bot10`, `BOTS_PER_WORKER=10`.
3. Rodar 60 s e coletar `snapshot()` por bot via control plane/telemetria:
   - `follow.running` e slots distintos;
   - `targetId`/ataques nunca em username da party;
   - `focusTarget` do líder aplicado em todos os bots e expirando após o TTL.
4. Repetir a fase de combate usando o `LeaderTracker` real no lugar do broadcast
   manual do teste.

## Limitações

- Sem física/pathfinding reais do Paper, anti-cheat, latência ou knockback; o
  teste prova contratos do controller, não a jogabilidade do servidor.
- O movimento é uma aproximação linear até o último goal; não modela colisão,
  saltos ou terreno.
- O broadcast de foco é feito pelo harness; a integração com o LeaderTracker
  (task 6037) deve chamar `TacticsController.setFocusTarget(alvo, ttlMs?)`.
