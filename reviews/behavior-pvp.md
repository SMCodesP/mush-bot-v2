# Review: `src/behavior/**` e `src/pvp/**`

> Revisão realizada sobre `HEAD` + arquivos atuais do workspace em 2026-12-12.  
> Arquivos revisados: `src/behavior/assist.ts`, `src/pvp/predict.ts`, `src/pvp/surround.ts` (além do legado em `bot-create.ts`, `events/*`, `utils/*`).

---

## 1. Resumo Executivo & Cobertura

- **Módulos presentes**: `src/behavior/assist.ts` (retaliação/assistência) e `src/pvp/predict.ts`, `src/pvp/surround.ts` (predição de mira e cerco em anel).
- **Módulos do roadmap ainda ausentes**: `src/behavior/{perception,follow,retreat,squad,brain}.ts` e `src/pvp/{target-selector,coordinator,profiles,metrics}.ts`.
- **Typecheck (`bunx tsc --noEmit`)**: **0 erros em `src/**`**. Falha geral com **18 erros em 6 arquivos** legados/experimentos (`bot-create.ts` [6], `controller.ts` [8], `events/bypass-antibot.ts` [1], `experiments/bun-bench/index.ts` [1], `index.ts` [1], `test_proxies.ts` [1]).

---

## 2. Achados Críticos e Médios

### [CRÍTICO] Loop infinito no algoritmo Húngaro com `NaN` (`src/pvp/surround.ts:307-376`, `406-428`)
- Em `assignSurroundSlots`, se `bot.position` ou `target.position` (ou `target.yaw`) contiver `NaN`, `costMatrix` recebe `NaN`.
- Em `solveMinCostAssignment`, `if (cur < minv[j]!)` (`surround.ts:339`) e `if (minv[j]! < delta)` (`surround.ts:343`) avaliam `false` para `NaN`, mantendo `j1 = 0` e podendo travar o loop `do { ... } while (p[j0] !== 0)` (`surround.ts:328-359`) indefinidamente, congelando o processo worker inteiro.
- **Correção recomendada**: validar `Number.isFinite` nas posições/ângulos de entrada e sanitizar `cost` antes de montar `costMatrix`.

### [ALTO] Divisão por zero e propagação de `NaN` em `detectEscape` (`src/pvp/surround.ts:463-540`)
- `detectEscape` protege `bots.length === 0`, `speedXZ < 1e-6` e `awayLen > 1e-6`, porém:
  1. Se `options.speedThreshold <= 0`, `speedXZ / (speedThreshold * 1.5)` (`surround.ts:526`) divide por zero (`NaN` ou `Infinity`).
  2. Se `target.velocity` contiver `NaN`, `speedXZ` é `NaN`, `speedXZ < 1e-6` é `false`, e `ux`, `uz`, `escapeYaw` propagam `NaN`.

### [ALTO] Propagação de `NaN` em `predict.ts` (`src/pvp/predict.ts:123-137`, `205-213`, `376`)
- `clampNumber(value, min, max)` (`predict.ts:123-128`): `Math.min(max, Math.max(min, NaN))` retorna `NaN`, propagando `NaN` em `clampPitch`, `clampAngles` e `leadTicks`.
- `computeLeadTicks` (`predict.ts:205-213`): `pingMs` ou `reactionMs` `NaN`/`Infinity` produzem `NaN` em `leadTicks`.
- `normalizeYaw` (`predict.ts:133-137`): não trata `NaN` / `±Infinity`.
- `predictAim` (`predict.ts:376`): chama `pointToYawAndPitch(predictedOrigin, predictedTarget)` sem guard para o caso `predictedOrigin` == `predictedTarget` (`distance === 0`).

### [ALTO] Alvos mortos / desconectados em `src/behavior/assist.ts`
- `PerceivedPlayer` (`assist.ts:12-37`) **não possui** `health`, `isAlive` ou `isValid`. Se o módulo de percepção (ainda não implementado) não filtrar entidades mortas/despawned antes de montar `PerceptionSnapshot`, `evaluateAssist` continuará selecionando alvos mortos.
- `PerceptionSnapshot` possui `health?: number` do próprio bot (`assist.ts:49`), mas `evaluateAssist` **não verifica** se o próprio bot está morto (`health <= 0`).
- Em `computeThreatScore` (`assist.ts:154-204`), `player.distance` ou `threatScore` `NaN` produzem `score = NaN`, quebrando a ordenação em `rankCandidates` (`assist.ts:227-232`) e a histerese (`best.score < requiredScore` em `assist.ts:270` vira `false` com `NaN`).

### [MÉDIO] LOS em `ENGAGE` e `ASSIST` (`src/behavior/assist.ts:294-303`, `336`)
- `resolveEngageTarget` exige `p.hasLos` para iniciar `ENGAGE`, mas mantém o alvo travado mesmo com `hasLos === false` durante toda a janela `engageDurationMs` (5s) sem um timeout específico de perda de LOS.
- `resolveAssistTarget` (`assist.ts:336`) **não verifica `p.hasLos`**, permitindo `ASSIST` contra atacante atrás de paredes dentro de `maxAssistDistance` (24 blocos).

### [MÉDIO] Janela de tempo e clock em `evaluateAssist` (`src/behavior/assist.ts:375-424`)
- `engageUntil` / `assistUntil` são calculados como `timestamp + durationMs` e comparados com `now <= engageUntil`. Se `now` regredir ou `durationMs` for reduzido em runtime, o estado pode ficar preso até `now` ultrapassar o `engageUntil` antigo.

### [MÉDIO] `createSurroundSlots` com `slotCount` não-inteiro / `NaN` (`src/pvp/surround.ts:185`)
- `if (slotCount <= 0) return [];` não rejeita `slotCount` fracionário (gera slots desalinhados).

---

## 3. Tick, Race Conditions & Performance para 50 Bots

- **Estado e Race Conditions**:
  - `assist.ts`, `predict.ts` e `surround.ts` são puros e determinísticos (sem estado global compartilhado).
  - **Atenção ao legado**: `events/health.ts:4` ainda mantém `let refilling = false` global no módulo (um bot bloqueia todos os outros do mesmo worker) e `setTimeout` sem cleanup; `bot-create.ts:146,208` ainda permite `pathfinder` e `swordpvp` disputarem `setControlState`.
- **Performance para 50 bots**:
  - `assignSurroundSlots` usa algoritmo Húngaro `O(N³)` alocando `Float64Array`/`Int32Array`/`Uint8Array` + `costMatrix` + `metaMatrix` a cada chamada.
  - Para squads de 5–8 bots por alvo: custo desprezível.
  - **Risco em escala**: se os 50 bots forem passados juntos para `assignSurroundSlots` a 20 ticks/s, serão `50³ × 20 = 2,5M` iterações/s + `50.000` alocações/s de objetos em `metaMatrix`. Recomenda-se limitar o anel a 6–8 bots por alvo (foco de fogo) e throttlear `reassignSurround` (ex.: a cada 4–5 ticks / 200–250 ms).
  - `assist.ts` aloca um `Set` (`toIgnoredSet`) e array `scored` por chamada; em 50 bots a 20 Hz (1000 chamadas/s) é aceitável, mas ideal rodar a percepção/assistência em 5–10 Hz.
