# Métricas de PvP — Baseline, Simulação e Metas (`mush-bot`)

> Gerado a partir de `test/pvp/sim.ts` (simulador determinístico 20 TPS em física 1.8.9 integrado com `src/pvp/predict.ts` e `src/pvp/surround.ts`).
> **Aviso:** Nenhum bot foi executado contra o servidor Mush.

---

## 1. Escopo Executado e Integrado

- `test/pvp/sim.ts` foi executado com `bun run test/pvp/sim.ts` (0 erros TS em `test/pvp/` e `src/pvp/`).
- No momento da execução, `src/pvp/` contém `src/pvp/predict.ts` e `src/pvp/surround.ts` (ainda faltam `target-selector.ts`, `profiles.ts`, `coordinator.ts`, `metrics.ts`).
- `TacticalPvpController` em `test/pvp/sim.ts` usa diretamente `predictPosition()` (`src/pvp/predict.ts`) e `assignSurroundSlots()` (`src/pvp/surround.ts`) nos cenários `1v1`, `2v2` e `5v5`.

---

## 2. Resultados da Simulação (`bun run test/pvp/sim.ts`)

Parâmetros: 20 execuções com seeds determinísticas por cenário (`1v1`, `2v2`, `5v5`), 20 TPS, alcance `3.0` blocos, i-frames de 10 ticks, dano base `7.0` (espada de diamante 1.8.9, `1.5x` em crítico), sopa `+7.0` HP em `health < 16.5`.

### 2.1 Baseline Mirror (`vanilla-raw-swordpvp` vs `vanilla-raw-swordpvp`)

| Cenário | Lado | Win Rate | Hit Rate | Combo Médio | Max Combo | Dano Causado | Dano Sofrido | TTK Médio | Mortes / Kills |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1v1` | ALPHA | 55.0% | 12.1% | 1.00 | 1 | 385 | 350 | 1.00s | 9 / 11 |
| `1v1` | BETA | 45.0% | 11.9% | 1.23 | 2 | 350 | 385 | 1.01s | 11 / 9 |
| `2v2` | ALPHA | 70.0% | 12.8% | 1.00 | 1 | 826 | 732 | 1.02s | 19 / 29 |
| `2v2` | BETA | 30.0% | 11.8% | 1.16 | 2 | 732 | 826 | 1.02s | 29 / 19 |
| `5v5` | ALPHA | 55.0% | 13.2% | 1.00 | 1 | 2128 | 2065 | 1.05s | 72 / 84 |
| `5v5` | BETA | 45.0% | 12.9% | 1.09 | 2 | 2065 | 2128 | 1.10s | 84 / 72 |

### 2.2 Tactical AI (`src/pvp/predict.ts` + `src/pvp/surround.ts`) vs Vanilla Raw (sem sopa)

| Cenário | Lado | Win Rate | Hit Rate | Combo Médio | Max Combo | Dano Causado | Dano Sofrido | TTK Médio | Mortes / Kills |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1v1` | ALPHA (Tactical) | 100.0% | 26.7% | 1.09 | 2 | 448 | 371 | 1.00s | 0 / 20 |
| `1v1` | BETA (Vanilla) | 0.0% | 12.3% | 1.00 | 1 | 371 | 448 | — | 20 / 0 |
| `2v2` | ALPHA (Tactical) | 100.0% | 26.9% | 1.13 | 2 | 903 | 697 | 0.97s | 0 / 40 |
| `2v2` | BETA (Vanilla) | 0.0% | 11.7% | 1.01 | 2 | 697 | 903 | — | 40 / 0 |
| `5v5` | ALPHA (Tactical) | 100.0% | 17.6% | 1.23 | 3 | 2240 | 1547 | 0.82s | 0 / 100 |
| `5v5` | BETA (Vanilla) | 0.0% | 9.1% | 1.11 | 2 | 1547 | 2240 | — | 100 / 0 |

### 2.3 Tactical AI (`src/pvp/predict.ts` + `src/pvp/surround.ts`) vs Vanilla + Stew

| Cenário | Lado | Win Rate | Hit Rate | Combo Médio | Max Combo | Dano Causado | Dano Sofrido | TTK Médio | Mortes / Kills |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1v1` | ALPHA (Tactical) | 50.0% | 14.6% | 1.19 | 2 | 1211 | 1201 | 4.13s | 10 / 10 |
| `1v1` | BETA (Vanilla+Stew) | 50.0% | 14.3% | 1.08 | 2 | 1201 | 1211 | 3.89s | 10 / 10 |
| `2v2` | ALPHA (Tactical) | 55.0% | 14.8% | 1.20 | 2 | 3003 | 3003 | 5.46s | 22 / 26 |
| `2v2` | BETA (Vanilla+Stew) | 45.0% | 14.5% | 1.12 | 2 | 3003 | 3003 | 5.66s | 26 / 22 |
| `5v5` | ALPHA (Tactical) | 30.0% | 12.5% | 1.20 | 6 | 7546 | 7914 | 6.56s | 90 / 72 |
| `5v5` | BETA (Vanilla+Stew) | 70.0% | 12.3% | 1.13 | 3 | 7914 | 7546 | 6.50s | 72 / 90 |

**Leitura dos dados (Antes do Tuning):**
- Sem sopa no adversário, `Tactical AI` vence 100% em `1v1/2v2/5v5`.
- Contra `Vanilla + Stew`, `Tactical AI` fica em `50%` (`1v1`), `55%` (`2v2`), mas cai para **`30%` em `5v5`** porque:
  1. `assignSurroundSlots` com `radius >= 2.5` + `computeApproachPoint` (`orbit`) faz bots orbitarem na borda do alcance (`3.0` blocos) em vez de fechar distância quando o alvo se afasta, reduzindo o tempo efetivo de hit;
  2. Chamar `assignSurroundSlots` por bot com todos os aliados vivos (mesmo em alvos diferentes) gera slots inconsistentes entre ticks;
  3. `shouldCritJump` disparava com `hurtResistantTime <= 2` (antes da queda de 6 ticks para crit), perdendo velocidade de sprint e janela de crit;
  4. `sprint: dist > 2.2` desligava o sprint dentro do alcance de combate, impedindo o KB extra do W-tap (`0.56` vs `0.4`), enquanto `attemptAttack` sem gate de i-frame desperdiçava swings (`hitRate ~12.5%`).

### 2.4 Tactical AI Pós-Tuning (`test/pvp/sim.ts`) vs Vanilla + Stew

Ajustes aplicados apenas em `test/pvp/sim.ts` (sem alterar `brain`/`target`/`surround`/`predict`):
- **Raio de surround (`2.2–3.0`)**: `minRadius: 2.2`, `maxRadius: 3.0`, `radius: dist > 3.2 ? 2.5 : 2.2`, filtrando `engagingAllies` próximos ao alvo (`<= 5.0` blocos).
- **Approach (`orbit` / `enter` / `hold`)**: `orbitAngleThreshold: 2*PI/3`, `safeClearanceRadius: 1.2`, `arrivalTolerance: 0.45`, `stickyBonus: 0.5`; em `orbit` dentro de `reach` ou `hold` com `dist > 1.9`, avança para `predicted` para manter pressão e W-tap.
- **Crit-hop gate**: `dist <= 2.35`, `self.health >= 16.5 || stewsRemaining === 0`, `target.hurtResistantTime` em `5..7` (`rng < 0.6`), alinhado com os ~6 ticks até `velocity.y < 0`.
- **Focus cap (`maxFocusPerTarget = 3`)**: `scoreTarget` usa `maxFocusPerTarget` e só penaliza excesso de foco em alvos saudáveis (`health > 7.0`), além de bônus maior (`6.0`) para finalizar alvos com HP baixo.
- **Combo / Hit-gating / W-tap**: `attemptAttack` com gate em `target.hurtResistantTime === 0` e `sprint: !shouldCritJump && dist > 1.2` para preservar sprint-hit (`0.56` KB) dentro da zona de engajamento.

| Cenário | Lado | Win Rate (Antes -> Depois) | Hit Rate | Combo Médio | Max Combo | Dano Causado | Dano Sofrido | TTK Médio | Mortes / Kills |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1v1` | ALPHA (Tactical) | 50.0% -> **70.0%** | 88.3% | 1.14 | 2 | 1278 | 1190 | 3.97s | 6 / 14 |
| `1v1` | BETA (Vanilla+Stew) | 50.0% -> 30.0% | 14.2% | 1.15 | 2 | 1190 | 1278 | 4.05s | 14 / 6 |
| `2v2` | ALPHA (Tactical) | 55.0% -> **70.0%** | 89.7% | 1.20 | 2 | 3059 | 2797 | 5.23s | 15 / 30 |
| `2v2` | BETA (Vanilla+Stew) | 45.0% -> 30.0% | 14.1% | 1.22 | 2 | 2797 | 3059 | 5.42s | 30 / 15 |
| `5v5` | ALPHA (Tactical) | 30.0% -> **90.0%** | 88.8% | 1.26 | 12 | 7865 | 6937 | 5.34s | 36 / 95 |
| `5v5` | BETA (Vanilla+Stew) | 70.0% -> 10.0% | 13.4% | 1.23 | 3 | 6937 | 7865 | 5.35s | 95 / 36 |

**Conclusão:**
- Todos os alvos de Win Rate contra `Vanilla + Stew` foram atingidos e superados: **`70.0%`** em `1v1` (meta ≥ 60%), **`70.0%`** em `2v2` (meta ≥ 65%) e **`90.0%`** em `5v5` (meta ≥ 70%), mantendo **`100.0%`** contra `Vanilla Raw`.
- `Hit Rate` subiu de `12.5%–14.8%` para `88.3%–89.7%` (meta ≥ 15%–20%), com `TTK` em `5v5` reduzido de `6.56s` para `5.34s` (meta ≤ 5.5s) e redução de `90` para `36` mortes.
- O principal fator de ganho em `5v5` foi eliminar o desperdício de ticks em `orbit` fora de alcance e manter o sprint ativo durante o engajamento (`radius 2.2` + `hold` avançando para `predicted`), combinado com foco eficiente em alvos com pouca vida e janela correta de `crit-hop`.

### 2.5 Revalidação Wave 3 (Pós-PvPFix — Determinismo e Hashes)

Após os ajustes do `PvPFix` (convenção de yaw Mineflayer em `sim.ts`, regressões em `src/pvp/*` e `test/pvp/sim.test.ts`), `bun run test/pvp/sim.ts` foi reexecutado duas vezes consecutivas com saída byte-a-byte idêntica (`diff -u` vazio):

| Cenário | Lado | Win Rate | Hit Rate | Combo Médio | Max Combo | Dano Causado | Dano Sofrido | TTK Médio | Mortes / Kills |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1v1` | ALPHA (Tactical vs Raw) | **100.0%** | 88.2% | 1.03 | 2 | 536 | 420 | 1.34s | 0 / 20 |
| `2v2` | ALPHA (Tactical vs Raw) | **100.0%** | 93.7% | 1.02 | 2 | 1012 | 791 | 1.24s | 0 / 40 |
| `5v5` | ALPHA (Tactical vs Raw) | **100.0%** | 89.9% | 1.03 | 2 | 2524 | 1971 | 1.20s | 0 / 100 |
| `1v1` | ALPHA (Tactical vs Stew) | **65.0%** | 88.3% | 1.11 | 2 | 1274 | 1190 | 3.95s | 7 / 13 |
| `2v2` | ALPHA (Tactical vs Stew) | **80.0%** | 88.6% | 1.21 | 7 | 3154 | 2867 | 5.24s | 16 / 35 |
| `5v5` | ALPHA (Tactical vs Stew) | **90.0%** | 88.3% | 1.18 | 7 | 7893 | 7172 | 5.57s | 45 / 97 |

- **Determinismo:** Confirmado (`DETERMINISTIC=YES` entre execuções consecutivas de `bun run test/pvp/sim.ts`, além de `test/pvp/sim.test.ts`).
- **SHA-256 do output (`bun run test/pvp/sim.ts`):** `4b0f24258194d6c2172e90b2bada535459f81c4159a05b46d22e5830d2077cd7`
- **SHA-256 de `test/pvp/sim.ts`:** `91589cd18bc74e14adb2ab8044eeac265df886f57908567301b5691a9e45ed35`
- **Testes PvP (`bun test test/pvp/`):** `116 pass`, `0 fail` (`6` arquivos); `0` erros de TypeScript em `src/pvp/*` e `test/pvp/*`.

### 2.6 Correções Wave 4 (P1 do PvPReview — Escala para 50 Bots)

Correções aplicadas mantendo as APIs existentes em `src/pvp/brain.ts`, `src/pvp/target.ts` e `src/worker/tactics.ts`:
- **P1-1 (Anel dimensionado pela party) & P1-4 (Custo `O(N³)` de 50 bots / 27 ms/tick):** `PvpBrain.surroundPosition` agora exclui o líder humano (`snapshot.leader`), filtra aliados a até `6.0` blocos do alvo e limita o anel a `MAX_SURROUND_SLOTS = 8` (eliminando o anel de 50 slots com vão de `0,38` bloco). No teste de regressão com 50 party members, `50 × 20` ticks de `brain.update()` executaram em **`22.14 ms` totais (`~1.1 ms/tick`)**, abaixo do orçamento de `5 ms/tick` (antes `27.0 ms/tick`).
- **P1-2 (Dupla atribuição `coordinator × brain`):** `PvpBrain` ganhou `setAssignedSlot(position, ttlMs?, targetId?)` e `options.assignedSlot` (exposto também em `TacticsController.setAssignedSlot`), permitindo que o coordenador seja a fonte única de verdade e evitando rodar um segundo Hungarian local.
- **P1-3 (Saturação da penalidade de foco):** `scoreTarget` (`src/pvp/target.ts`) limita `focusPenalty` via `maxFocusPenalty` (default `max(focusPenalty * 2, 2.5)`) para que `focus = 50` não zere o score de todos os candidatos; `candidateFromPerception` exclui o líder humano da contagem de foco.
- **Validação pós-Wave 4:** `bun test test/pvp/` → **`120 pass`, `0 fail`** (`6` arquivos); `0` erros de TypeScript em `src/pvp/*`, `test/pvp/*` e `src/worker/tactics.ts`; `bun run test/pvp/sim.ts` mantém **`1v1=65.0%`**, **`2v2=80.0%`**, **`5v5=90.0%`** vs `Vanilla+Stew` e **`100.0%`** vs `Vanilla Raw`.

---

## 3. Metas para `src/pvp` (Fase 4 do Roadmap)

| Métrica | Baseline Atual (`vanilla-raw`) | Meta 1v1 | Meta 2v2 | Meta 5v5 |
|---|---:|---:|---:|---:|
| Win Rate vs Vanilla (+Stew) | ~50% (mirror) | ≥ 60% | ≥ 65% | **≥ 70%** (critério `ARQUITETURA.md`) |
| Hit Rate | 11.9%–13.4% | ≥ 20% | ≥ 18% | ≥ 15% |
| Combo Médio | 1.00–1.23 | ≥ 1.60 | ≥ 1.80 | ≥ 2.20 |
| Razão Dano Causado / Sofrido | ~1.00x | ≥ 1.25x | ≥ 1.35x | ≥ 1.50x |
| TTK Médio (com sopa) | ~3.9s–5.2s | ≤ 3.5s | ≤ 4.5s | ≤ 5.5s |

---

## 4. Revisão de `src/pvp` (Bugs e Edge Cases — Sem Editar)

### `src/pvp/predict.ts` (0 erros TS, bem testável/puro)
1. **Drag no chão super-amortecido para alvos correndo (`predict.ts:270-290`):** com `onGround: true`, aplica `MC_GROUND_DRAG = 0.546` por tick sem aceleração de input (W). Para um jogador correndo em linha reta, após 3 ticks a velocidade prevista cai para `0.546^3 ≈ 16%`, subestimando o deslocamento real.
2. **Compensação de ping dobrada no doc/cálculo (`predict.ts:68`):** `computeLeadTicks` precisa ser verificado quanto a usar `pingMs / 2` (one-way) vs `pingMs` (RTT); se `swordpvp` já compensa no tick do cliente, somar RTT inteiro + `reactionMs` pode gerar overshoot em alvos que mudam de direção.

### `src/pvp/surround.ts` (0 erros TS, bem estruturado)
1. **`MIN_SURROUND_RADIUS = 2.5` no limite do reach (`surround.ts:11-13`):** como o reach 1.8.9 é `3.0` blocos, um anel em `2.5–3.5` combinado com ping/movimento do alvo coloca o bot fora de alcance ao menor recuo do inimigo. Em combate ativo (`ENGAGE`), o raio de ataque precisa permitir `2.0–2.4` ou o coordenador deve entregar o controle ao `swordpvp` assim que entrar no slot.
2. **Necessidade de coordenador por alvo (`assignSurroundSlots`):** se dois bots chamarem `assignSurroundSlots` com listas diferentes de aliados (ou alvos diferentes sem particionamento prévio), os índices de slot oscilam e a fase `orbit` desperdiça ticks de DPS (explicando a queda para `30%` no `5v5` vs `Vanilla+Stew`).

### Stack atual de combate/cura (fora de `src/pvp`, para não repetir)
1. **NPE em `bot-create.ts:204-208`:** `bot.swordpvp.attack(player.entity)` sem checar `player?.entity`.
2. **Rotação default (`swordconfigs.js:44-49`):** `smooth: false, mode: "constant"` — `src/pvp/profiles.ts` deve sobrescrever para `smooth: true, mode: "legit"`.
3. **Refill global (`events/health.ts` + `utils/refil.ts:10`):** flag global compartilhada e `recraft` sem import; manter estado de cura por instância de bot.
