# Review — PvP wave 2 (`src/pvp/**` e `test/pvp/**`)

> **Snapshot:** 2026-12-12 **14:41 -03**, depois dos fixes/tuning da wave 2
> (PvPFix/PvPTune + integração do Tatica). Vários arquivos mudaram durante a revisão;
> `src/pvp/**` e `test/pvp/**` ficaram estáveis desde **14:31:54** (hashes abaixo),
> enquanto `src/worker`/`src/behavior` continuaram mudando. **Nada foi editado neste review.**
>
> Hashes do snapshot (prefixo sha256): `brain e418fdb9`, `combo d5a05376`,
> `predict 02606046`, `surround 9b39d2b1`, `target 448a4d36`;
> `brain.test b1e5ceb3`, `combo.test 109243bd`, `predict.test b3cf3322`,
> `sim.test 5cf7e2a2`, `sim 91589cd1`, `surround.test df2c1985`, `target.test 7cc7c86e`.
>
> **Comandos executados**
> - `bunx tsc --noEmit` → **exit 0**, nenhum erro (global, reconferido 14:41).
> - `bun test` → **379 pass / 0 fail** (34 arquivos, reconferido 14:41).
> - `bun test test/pvp` → **116 pass / 0 fail** (6 arquivos).
> - `bun test/pvp/sim.ts` → exit 0 (tabela na §4).
> - Bench 50 bots: 50 cérebros × 20 ticks = **540 ms → 27,0 ms/tick**.
> - Testes de travamento: `assignSurroundSlots` com `NaN`/`Infinity` **não trava mais**
>   (fail-closed); `createSurroundSlots(..., Infinity)` **ainda trava** (timeout 124).
>
> Escopo: `src/pvp/{brain,target,predict,surround,combo}.ts` e `test/pvp/**`.
> Referências a `src/worker/tactics.ts`, `src/behavior/coordinator.ts` e
> `src/worker/runner.ts` aparecem apenas onde afetam o comportamento/concorrência do PvP.

---

## 0. Sumário executivo

Os achados críticos da wave 1 (**NaN no solver Húngaro**, **LOS no ataque**,
**off-by-one do foco** e **yaw do simulador**) foram corrigidos e têm testes de regressão.
A wave 2 fecha com
`tsc` e testes verdes, e o simulador atinge as metas de win rate contra `Vanilla + Stew`
em 1v1/2v2/5v5.

O que ainda impede escalar para 50 bots com previsibilidade:

| # | Achado | Severidade |
|---|--------|------------|
| 1 | O anel de cerco do brain é dimensionado por **todos** os party members visíveis (até 49), incluindo o líder humano; com 50 slots no raio 3,0 o vão entre slots é **0,38 bloco** (< largura 0,6 do player) | **P1** |
| 2 | **Duas** atribuições de slot independentes: `coordinator` calcula uma e cada `brain` recalcula a sua com outra lista de bots | **P1** |
| 3 | A penalidade de foco é **ilimitada**: com ~50 aliados próximos, o score de todo alvo satura em 0 e o ranking degenera para “mais perto” (ameaça/classe deixam de contar) | **P1** |
| 4 | Hungarian `O(N³)` por bot por tick: **27 ms/tick** só de cérebro para 50 bots (54% do orçamento de 50 ms), sem cap de slots nem teste de performance | **P1** |
| 5 | Vida de outros players **não existe** em `bot.entities[id].health`; eixo “health”/finisher e filtro de mortos ficam inertes em produção, mas os testes injetam vida fake | **P1** |
| 6 | LOS foi aplicado só no **gate do swing**; seleção/aproximação continuam escolhendo alvo atrás de parede, e candidatos sem `threat` (forçado/custom) passam como “LOS desconhecido = visível” | **P1** |
| 7 | Combo (`ComboEngine`) não está ligado ao brain: `sprint`/`jump`/`strafe` do plano são descartados; `combo.ts` só é usado em teste | P2 |
| 8 | `createSurroundSlots` com `slotCount` infinito/fracionário: infinito **congela o worker**; fracionário gera anel desalinhado | P2 |
| 9 | Validações numéricas restantes: opções do brain, `target` (isolation/penalty/threat), `predictPosition` com `leadTicks` enorme, config do combo | P2 |
| 10 | Cobertura: sem cenário 50 bots, sem LOS no caminho do plugin, sem exclusão de líder, sem teste de saturação de foco/perf | P2 |

---

## 1. P0 — bloqueiam operação

**Nenhum P0 aberto neste snapshot.**

Os dois P0 anteriores foram verificados como fechados:

- **Travamento por `NaN`/`Infinity` no Hungarian** — `surround.ts:364-379` sanitiza `cellCost`
  e faz `delta` finito; `assignSurroundSlots` valida target/bots em `surround.ts:423-446` e
  devolve `unassignedBotIds` em vez de montar matriz com `NaN`. Testes em
  `test/pvp/surround.test.ts:298-331`. Reprodução manual: target `NaN`/`Infinity` retorna
  `{slots:[],assignments:[],unassignedBotIds:[...]}` sem travar; `PvpBrain.update()` com
  posição `NaN` retorna `APPROACH` sem `desiredPosition` (não congela).
- **Ataque através de parede** — gate em `brain.ts:442-447` (`hasLineOfSight !== false`),
  testes em `test/pvp/brain.test.ts:550-583`.

Risco residual de travamento: `createSurroundSlots` com `slotCount = Infinity`
(`surround.ts:207-219`) — hoje só alcançável por API/config externa; ver P2-1.

---

## 2. P1 — corrigir antes de rodar 50 bots

### P1-1. Anel de cerco dimensionado por toda a party (inclui o líder) → slots sobrepostos

- **Arquivo:linha:** `src/pvp/brain.ts:632-645` (loop em `snapshot.party`), `:657-660`
  (`slotCount: bots.length`); `src/worker/tactics.ts:137` (`partyNames` inclui
  `leaderNames`), `:142`; `src/behavior/perception.ts:877-885` (party = todos os
  `partyUsernames` visíveis, até 64 blocos).
- **Impacto:** o brain não filtra aliados “engajados” nem exclui o líder humano. Com 50 bots
  visíveis, o anel é criado com 50 slots em raio 2,5–3,5; o vão mínimo medido é **0,38
  bloco** (largura do player ≈ 0,6) e cada bot recebe um slot fisicamente inalcançável.
  O líder (que não executa slot) também “ocupa” uma vaga. O sim não reproduz isso porque
  filtra aliados a ≤5 blocos do alvo (`test/pvp/sim.ts:271-276`).
- **Correção:** montar `bots` só com bots reais a ≤5–6 blocos do alvo (mesmo filtro do sim),
  excluir `snapshot.leader`/humanos e limitar `slotCount` a 6–8
  (`Math.min(bots.length, MAX_RING)`). Ideal: consumir o slot do coordenador (P1-2).
- **Teste:** 10v10/25v25 com 50 party members visíveis; assertar `slots.length <= 8` e vão
  entre slots ≥ 0,7.

### P1-2. Duas atribuições de slot concorrentes: coordinator × brain

- **Arquivo:linha:** `src/behavior/coordinator.ts:577-626` (foco + `assignSurroundSlots`
  sobre `focusedBots`); `src/pvp/brain.ts:657-664` (cada brain chama o Hungarian de novo com
  `snapshot.party` local); `src/worker/tactics.ts:146-160` (brain é criado sem receber os
  slots do coordinator) e `:214-218` (só `setFocusTarget`, sem slot).
- **Impacto:** para o mesmo alvo existem duas soluções de slots por tick: o coordinator usa
  ≤`maxAttackersPerTarget` bots; cada brain usa todos os aliados visíveis. Os índices
  divergem, `previousSlots` de cada brain é privado e o `stickyBonus` puxa para slots
  diferentes → oscilação e ticks perdidos em `orbit`. É exatamente o modo de falha descrito
  em `research/pvp-metrics.md` §2.3 (o sim só recupera 90% porque contorna com
  `engagingAllies` e `phase` especiais).
- **Correção:** uma única fonte de verdade. O coordinator publica `memberId → slot/posição`
  e o brain aceita um `assignedSlot`/`desiredPosition` (override); sem coordinator, o brain
  usa o fallback local capado (P1-1). Nunca rodar os dois Hungarians para o mesmo alvo.
- **Teste:** cross-component (`coordinator` + 5 brains) garantindo que os 5 bots recebem
  slots distintos e estáveis por ≥20 ticks.

### P1-3. Penalidade de foco satura o score em 0 com many bots → foco vira “mais perto”

- **Arquivo:linha:** `src/pvp/target.ts:263-274` (penalidade linear sem cap);
  `src/pvp/target.ts:475-486` (foco = self + **todos** os aliados a ≤5 do alvo, mesmo os que
  atacam outro alvo; inclui líder); `src/pvp/target.ts:408-409` (histerese com `best=0`).
- **Impacto:** `focusPenalty = (focus - 3) × 1,2`, sem teto. Com 50 bots, `focus≈50` →
  penalidade **56,4**, enquanto o score máximo é ~4,5. Todo candidato vira `total = 0`;
  `rankTargets` desempata por distância e **ameaça/classe/HP deixam de importar**. Além
  disso, `threshold = 0 × ... - 1` faz o alvo atual ser mantido para sempre após o
  `minHoldMs`. Em 5v5 o bug não aparece (penalidade ≤2,4), por isso a simulação passa.
- **Correção:** (1) limitar a penalidade (`Math.min(maxPenalty, ...)`) ou normalizar por
  tamanho do squad; (2) usar contagem real de foco (coordinator/LeaderTracker), não
  proximidade; (3) não contar self nem líder; (4) teste com `focus=50` garantindo que um
  alvo de alta ameaça ainda vence.
- **Evidência:** `scoreTarget` com `focus:50` retorna `total:0` para um alvo com
  `threat.explicit:100` e outro a 2 blocos; `rankTargets` escolhe o mais próximo.

### P1-4. Custo `O(N³)` por bot por tick sem cap/throttle → 50 bots estouram o orçamento

- **Arquivo:linha:** `src/pvp/surround.ts:330-409` (Hungarian, aloca `u/v/p/way/minv/used`
  por augmentação), `:453-475` (matriz N×N + objetos), `:415-504`; chamado por
  `src/pvp/brain.ts:388-396` em **todo** tick de `APPROACH`/`SURROUND`;
  `src/worker/tactics.ts:90,241-248` só reduz para 10 Hz por default (`tickEvery=2`).
- **Impacto medido (snapshot):**
  | N bots | ms/chamada | vão mínimo entre slots |
  |---:|---:|---:|
  | 5 | 0,021 | 3,53 |
  | 8 | 0,017 | 2,30 |
  | 16 | 0,037 | 1,17 |
  | 32 | 0,093 | 0,59 |
  | 50 | 0,30–0,56 | 0,38 |

  Bench de 50 brains (snapshot em cache) × 20 ticks = **540 ms → 27,0 ms/tick**, 54% do
  orçamento de 50 ms de um worker. `buildPerception` fake adiciona ~0,45 ms/tick para 50
  bots; com `world.raycast` real e pathfinding/rede, o worker passa de 50 ms → tick lag,
  ataques atrasados e risco de detecção. O default de 10 Hz do `tactics` mascara, mas
  `tickEvery=1`/outros consumidores não têm proteção.
- **Correção:** cap de slots (6–8), throttle do cerco (ex.: a cada 4 ticks/200 ms), cache do
  resultado por alvo, e atribuição incremental (reusar `previousSlots`) em vez de recalcular
  tudo. Se o coordinator já entrega slots, o brain não roda Hungarian.
- **Teste:** bench com budget (ex.: 50 brains < 5 ms/tick com snapshot cacheado) em CI ou
  script `test/pvp/bench`.

### P1-5. Eixo de vida e filtro de mortos inertes: `entity.health` não existe para players

- **Arquivo:linha:** `src/pvp/brain.ts:518-523` (`healthOf` lê `entity.health`);
  `src/pvp/target.ts:236` (filtro `health <= 0`), `:253-255` (healthFactor);
  testes que mascararam: `test/pvp/brain.test.ts:24-34`, `test/pvp/target.test.ts:200-260`
  (injetam `health` fake no `BrainEntity`).
- **Impacto:** o mineflayer 4.39 não popula `health` de outras entidades (só `bot.health`;
  `prismarine-entity` declara `health?` mas não é preenchido para players). Em produção:
  `healthFactor` fica sempre 0,5 e o `TargetSelector` nunca prioriza ferido/finisher; um
  player morto (health ausente) continua elegível até despawn e pode ser atacado. O sim usa
  `lowHpBonus = 6.0` (`test/pvp/sim.ts:156`) e superestima esse eixo.
- **Correção:** obter HP por scoreboard/tab ou estimar por dano acumulado (`attackers` já
  registra `totalDamage`); filtrar por `isValid`/evento de morte e limpar o alvo; declarar
  explicitamente que `health` é “best effort” e não deixar o teste fingir que existe.
- **Teste:** integração com bot fake no formato real (entidade sem `health`) provando que o
  seletor não depende do campo e que alvo morto/inválido é descartado.

### P1-6. LOS cobre o swing, mas não a seleção/aproximação; “desconhecido” = visível

- **Arquivo:linha:** `src/pvp/brain.ts:442-447` (gate `!== false`);
  `src/pvp/target.ts:228-240` (`isEligibleTarget` ignora LOS), `:501-507` (LOS só entra como
  +4 no threat); `src/pvp/brain.ts:483-495` (forced target sem checar LOS).
- **Impacto:** um alvo atrás da parede continua sendo o “melhor” (especialmente com foco
  saturado) e o bot anda/fica em `SURROUND` contra ele, sem atacar — DPS perdido e
  pathfinding inútil. Candidatos criados fora de `candidateFromPerception` (forçado/custom)
  não têm `threat.hasLineOfSight`; `undefined` é tratado como visível e o ataque passa.
- **Correção:** penalizar/descartar LOS=false na seleção quando existir alternativa visível;
  propagar LOS para `ComboContext` (hoje a interface não tem o campo) e para o forced target;
  manter o gate como última linha de defesa. Teste do caminho **com plugin** (o teste atual
  de LOS só usa fallback) e de candidato sem `threat`.

---

## 3. P2 — dívidas e casos de borda

### P2-1. `createSurroundSlots` sem validação de `slotCount` (Infinity congela)
- **Arquivo:linha:** `src/pvp/surround.ts:203-219`.
- **Impacto:** `slotCount = Infinity` → `for (i=0; i<Infinity; i++)` nunca termina (timeout
  confirmado); `1e9` aloca memória sem limite; `2.5` gera 3 slots com espaçamento
  `2π/2.5` (anel torto). `squad.ts:334-336` já valida inteiro ≥1 — `surround` não.
- **Correção:** `if (!Number.isInteger(slotCount) || slotCount < 1) return []` e cap
  (`Math.min(slotCount, MAX_SLOTS)`); teste com `Infinity`, `NaN`, `2.5`.

### P2-2. `createSurroundSlots` chamado direto com posição NaN produz slots NaN
- **Arquivo:linha:** `src/pvp/surround.ts:233-235`.
- **Impacto:** `assignSurroundSlots` já faz fail-closed, mas a API pública (e o coordinator,
  se chamar `createSurroundSlots` antes) pode gerar posições NaN.
- **Correção:** reusar `isFinitePosition(target.position)` no início de
  `createSurroundSlots` e retornar `[]`; idem `target.y`.

### P2-3. `previousSlots` não é escopado por alvo e cresce sem poda
- **Arquivo:linha:** `src/pvp/brain.ts:241`, `:657-664`.
- **Impacto:** ao trocar de alvo, o índice “sticky” do alvo anterior continua valendo no anel
  novo (orientação/yaw diferente), podendo prender o bot num slot pior; entradas de bots que
  saíram nunca são removidas.
- **Correção:** chave `targetId:botId` (ou limpar no `targetChanged`) e podar entradas
  ausentes do snapshot.

### P2-4. Métricas/inputs NaN restantes em `target.ts`
- **Arquivo:linha:** `src/pvp/target.ts:197` (`explicit` NaN/Infinity), `:257-258`
  (`isolation` NaN → score NaN), `:274` (`focusPenalty` NaN), `:251` (Infinity em
  `explicit` vira fator 0), `:307-317` (sort com score NaN).
- **Impacto:** `threatScore`/`score`/ordenação podem virar NaN com config/candidato
  externo; `NaN` em `weights`/`focusPenalty` contamina todo o ranking.
- **Correção:** `finiteOr` em todos os numéricos de config e candidato (como
  `surround`/`predict` já fazem); sanitizar `raw` em `computeRawThreat`; teste de config NaN.

### P2-5. `candidateFromPerception` ignora o `threatMemoryMs` do seletor
- **Arquivo:linha:** `src/pvp/target.ts:495`.
- **Impacto:** usa `DEFAULT_TARGET_SELECTOR_CONFIG.threatMemoryMs` (5000 ms) mesmo quando o
  `TargetSelector` foi construído com outro valor; ameaça expira cedo/tarde de forma
  inconsistente.
- **Correção:** passar o `now`/config do seletor para o adapter ou expor `threatMemoryMs` em
  `PerceptionTargetOptions`.

### P2-6. Relógio regressivo trava a histerese; score 0 mantém alvo para sempre
- **Arquivo:linha:** `src/pvp/target.ts:399` (`now - lockedAt < minHoldMs`), `:408-409`.
- **Impacto:** `now` menor que `lockedAt` (relógio ajustado/teste) mantém o alvo
  indefinidamente; com `best.score = 0` (saturação), `threshold = -switchDelta` e o alvo
  atual nunca é trocado.
- **Correção:** `Math.max(0, now - lockedAt)` e tratar `best.score <= 0` como sem preferência
  (permitir troca por distância/LOS).

### P2-7. Forced target morto/inválido continua bloqueando o alvo real pelo TTL
- **Arquivo:linha:** `src/pvp/brain.ts:486-495`.
- **Impacto:** `forcedCandidate` só valida distância e presença no ranking; sem `entityOf`
  válido/HP, um alvo morto (health desconhecido em produção) fica 3 s como “forçado” e o
  brain não ataca ninguém. O teste usa `health:0` fake (`brain.test.ts:471-477`), que não
  existe no runtime real.
- **Correção:** exigir `entity && entity.isValid !== false` e descartar quando o cérebro não
  conseguir atacar; limpar `forcedTargetId` ao detectar inválido.

### P2-8. `attackWithPlugin` conta promise rejeitada como acerto; `stop()` só se o brain atacou
- **Arquivo:linha:** `src/pvp/brain.ts:540-547`, `:574-585`.
- **Impacto:** `plugin.attack()` rejeitar (alvo despawn/erro do plugin) ainda retorna `true`,
  seta `lastAttackAt` e segura o cooldown; um plugin engajado externamente não é parado por
  `stopEngagement` enquanto `lastAttackTargetId === null`.
- **Correção:** tratar rejeição (async/fire-and-forget com callback) e só marcar ataque após
  sucesso; em `stop` chamar `plugin.stop()` sempre que o plugin existir (ou expor estado
  “engaged” do plugin).

### P2-9. Combo não está conectado ao brain; `sprint`/`jump` do plano são descartados
- **Arquivo:linha:** `src/pvp/brain.ts:104-106`, `:430-439` (usa só `attack`);
  `src/pvp/combo.ts:290-514` (`ComboEngine.tick`, sem adapter `plan`); nenhum import de
  `ComboEngine` fora de `test/pvp/combo.test.ts`.
- **Impacto:** W-tap/crit/strafe/sprint implementados e testados não chegam ao runtime; o
  `ComboPlanner` default só controla cadência e os campos `sprint`/`jump` de
  `ComboDecision` são ignorados. A wave de combo não tem efeito prático.
- **Correção:** adapter explícito (`ComboEngine` → `ComboPlanner`) e aplicar
  `decision.combo.sprint/jump` (ou `ComboEngine` direto no tactics), com teste de integração;
  ou remover os campos do contrato se o plugin for dono.

### P2-10. `predictAim` simula gravidade na origem do próprio bot
- **Arquivo:linha:** `src/pvp/predict.ts:389-398`; `brain.ts:688` sempre passa
  `selfVelocity` (Vec3 zero é truthy).
- **Impacto:** mesmo parado, `predictPosition` roda com `physics.onGround` default `false`,
  aplica gravidade e arrasta a origem para baixo durante o lead (ping/reaction); a mira fica
  sistematicamente deslocada. Com ping alto, erro cresce.
- **Correção:** passar `physics: { onGround: snapshot.self.onGround }` (ou pular predição
  quando `selfVelocity` é zero), e não aplicar gravidade à origem do atacante.

### P2-11. `predictPosition` com `leadTicks` explícito enorme; física de chão imprecisa
- **Arquivo:linha:** `src/pvp/predict.ts:280-309` (loop sem cap absoluto), `:315-319`.
- **Impacto:** `leadTicks=1e9` (API pública) percorre bilhões de iterações; com
  `onGround:true` e `vy>0` a velocidade vertical nunca é zerada (só `if (vel.y < 0)`), e o
  alvo “no chão” não pousa.
- **Correção:** cap duro (ex.: 200 ticks) e, no chão, `vel.y = 0` para qualquer sinal; teste
  de lead absurdo.

### P2-12. Bugs menores do `ComboEngine`
- **Arquivo:linha:** `src/pvp/combo.ts:370` + `:454-455` (S-tap pode setar `forward` e
  `backward` juntos quando `2,6 < dist <= 3,0`); `:408`/`:424` (se o jump não está pronto
  no lead window, no cooldown 0 ele pula em vez de bater, perdendo DPS); `:432`
  (`pendingCrit` mantém sprint off durante a perseguição); `:259-261` (`maxHistory`/
  `aimHeight`/`selfEyeHeight` sem validação: `Infinity`/`NaN` → histórico ilimitado ou mira
  NaN); `:309-310` (`getHistory` copia o array inteiro a cada chamada).
- **Impacto:** controles contraditórios, DPS perdido em edge cases e alocação em telemetria.
- **Correção:** no S-tap forçar `forward=false`; só iniciar jump no lead window; cap
  `maxHistory`; validar alturas com `finiteOr`; expor `getHistory(limit)`/iterador.

### P2-13. Integração/concorrência fora de `src/pvp`
- **Arquivo:linha:** `src/worker/tactics.ts:269-291` (nunca aplica `decision.aim`; só move),
  `:319-323` (ping congelado no construtor), `:405-422` (`stop()` não limpa o goal do
  pathfinder), `:287` (chama `moveTo` de novo no mesmo tick que o brain já moveu);
  `src/worker/runner.ts:141-147` (comando `ATTACK` do control plane também chama
  `swordpvp.attack`, podendo concorrer com o autoPvP do tactics).
- **Impacto:** a mira preditiva do wave 2 não é usada no único consumidor real; ping stale
  degrada o lead; goal residual move o bot após parar; dois caminhos podem disputar o
  plugin/controle.
- **Correção:** aplicar `decision.aim` (look rate-limited) ou remover do contrato; recalcular
  ping por tick; `clearControlStates`/`setGoal(null)` no stop; um único dono do `swordpvp`
  quando autoPvP está ligado.

### P2-14. Simulador não cobre 50 bots, LOS, NaN nem o baseline “justo”
- **Arquivo:linha:** `test/pvp/sim.ts:530` (só 1v1/2v2/5v5), `:704-714` (invariantes só do
  alpha), `:330-333` (tactical usa gate de i-frame; vanilla não, então `hitRate 88% × 13%`
  não é comparável), sem blocos/LOS, sem 10v10+.
- **Impacto:** os 90% do 5v5 não provam nada sobre 50 bots nem sobre LOS; regressões de
  foco/perf passam verdes. `TTK 5v5 = 5,57 s` também ficou levemente acima da meta de 5,5 s
  no snapshot atual.
- **Correção:** cenário 25v25/50 bots com budget de tempo, bloco/parede no mapa, fuzz de
  NaN e invariantes para os dois lados; documentar que `hitRate` do baseline é bruto
  (sem gate) ou dar o mesmo gate aos dois e comparar dano/TTK.

### P2-15. Pré-requisito operacional: squadNames vazio torna aliados hostis
- **Arquivo:linha:** `src/worker/tactics.ts:137-142` (party = squad+leader);
  `src/behavior/perception.ts:780` (`isHostile: !isParty || isAttacker`).
- **Impacto:** subir 50 bots sem preencher `squadNames` faz cada bot ver os outros como
  hostis; o brain ataca a própria frota.
- **Correção:** validar na config (lista obrigatória quando autoPvP ligado) ou derivar party
  do roster do Hive; falhar fechado no boot.

---

## 4. Simulação (`test/pvp/sim.ts`) — snapshot atual

`bun test/pvp/sim.ts` (20 seeds, 20 TPS), após o fix de yaw do sim
(`sim.ts:408-409`, teste `sim.test.ts:43-73`):

| Cenário | Tactical vs Vanilla+Stew | Hit rate | TTK | Mortes (tactical) |
|---|---:|---:|---:|---:|
| 1v1 | **65,0%** (meta ≥60%) | 88,3% | 3,95 s | 7 |
| 2v2 | **80,0%** (meta ≥65%) | 88,6% | 5,24 s | 16 |
| 5v5 | **90,0%** (meta ≥70%) | 88,3% | 5,57 s | 45 |

Contra `Vanilla Raw`: 100% em 1v1/2v2/5v5. Determinismo coberto por `sim.test.ts:75-113`.
**Ressalva:** o resultado usa o controlador do sim, com filtro de aliados a ≤5 blocos,
`phase` especial e gate de i-frame; **não é o caminho do `PvpBrain`** (P1-1/P1-3). O 90% do
5v5 não deve ser lido como “o brain escala para 50”.

---

## 5. O que está bom (não regredir)

- `tsc` limpo e 379 testes verdes; 116 testes de PvP, incluindo regressões de NaN, LOS e
  foco (`surround.test.ts:292+`, `predict.test.ts:264+`, `brain.test.ts:550+`,
  `target.test.ts:298+`).
- `surround` fail-closed para posição NaN/Infinity e solver com guarda de `delta`
  (`surround.ts:330-446`) — o freeze de wave 1 não volta.
- `predict` normaliza e sanitiza entrada, mantém ângulos em zero-distance e não emite NaN
  (`predict.ts:123-150, 258-329, 424-445`).
- Gate de LOS no swing para plugin e fallback (`brain.ts:442-447`).
- Foco com limite correto (penaliza só acima de `maxFocusPerTarget`) e config validada
  (`target.ts:263-274`).
- Yaw do simulador na convenção Mineflayer e teste dedicado; determinismo por seed.
- `forcedTarget` com TTL, trim e fallback para o seletor normal; testes de contrato.

---

## 6. Ordem sugerida de correção

1. **P1-1 + P1-2** (uma única atribuição de slots, cap 6–8, excluir líder e aliados
   distantes) — resolve também boa parte de P1-3 e P1-4.
2. **P1-3** (cap/normalização da penalidade de foco + contagem real) — sem isso o ranking
   ignora ameaça em escala.
3. **P1-4** (throttle/cache + bench 50 bots) antes de subir a frota.
4. **P1-5 + P2-7** (vida/morte e forced target) para não atacar morto/errar finisher.
5. **P1-6 + P2-9** (LOS na seleção e conectar combo) para o comportamento tático refletir o
   que foi testado.
6. P2 restantes (validações numéricas, physica, sim 25v25) em paralelo.
