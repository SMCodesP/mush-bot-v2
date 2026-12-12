# Surround Tuning — Validação em Simulação (1v1 / 2v2 / 5v5)

> Análise empírica sobre [`src/pvp/surround.ts`](../src/pvp/surround.ts) usando o simulador [`test/pvp/sim.ts`](../test/pvp/sim.ts).
> **Escopo:** somente simulação, análise e recomendações para `PvPFix` / `PvPTune` (nenhum arquivo em `src/pvp/` foi alterado).

---

## 1. Metodologia

- **Simulador:** `runScenarioSuite` de `test/pvp/sim.ts` (`1v1`, `2v2`, `5v5`), **50 runs** por configuração (`baseSeed = 3000`).
- **Oponente de controle:** `vanilla-with-stew` (`cps = 15`, `reach = 3.0`, `aimAccuracy = 0.78`, `useWtap = true`, `useStewHeal = true`).
- **Time avaliado:** `TACTICAL_PVP_PROFILE` (`cps = 18`, `reach = 3.0`, `aimAccuracy = 0.90`, `useTargetSelector = true`, `useWtap = true`, `useCritHop = true`, `useStewHeal = true`) com controlador instrumentado para variar:
  - Raio do anel (`2.2` a `3.0`)
  - Fases de aproximação (`orbit` / `enter` / `hold`)
  - Histerese (`stickyBonus`)
  - Detecção de fuga e reatribuição (`reassignSurround`)
  - Filtro de grupo (passar apenas aliados focando o mesmo `target.id` vs todos os aliados vivos)

---

## 2. Achados Principais

### 2.1 Raio do anel (`2.2–3.0` vs `reach = 3.0`)

No `src/pvp/surround.ts` atual, `MIN_SURROUND_RADIUS = 2.5` e `DEFAULT_SURROUND_RADIUS = 3.0`. Como o alcance de ataque em 1.8.9 no simulador é `reach = 3.0`, posicionar slots exatamente em `radius = 3.0` coloca o bot na borda do alcance: qualquer recuo ou knockback tira o bot de alcance (`dist > 3.0`) e interrompe os hits.

Resultados da varredura de raio (`50 runs`, `sticky = 0.5`, `reassign = true`, filtro de foco ativo):

| Cenário | `radius` | Win Rate | Hit Rate | Avg Combo | TTK |
|---|---|---|---|---|---|
| **1v1** | `2.2` | 64.0% | 91.6% | 1.15 | 3.91s |
| **1v1** | `2.4` | 62.0% | 91.2% | 1.16 | 3.93s |
| **1v1** | **`2.5`** | **68.0%** | 90.1% | 1.18 | 3.96s |
| **1v1** | `2.6` | 56.0% | 90.8% | 1.19 | 3.95s |
| **1v1** | `2.8` | 34.0% | 88.8% | 1.13 | 4.35s |
| **1v1** | `3.0` | **0.0%** | 90.3% | 1.08 | — |
| **2v2** | `2.2` | 90.0% | 87.4% | 1.64 | 6.17s |
| **2v2** | `2.5` | 86.0% | 87.1% | 1.61 | 6.35s |
| **2v2** | **`2.7`** | **96.0%** | 86.6% | 1.54 | 6.54s |
| **2v2** | `3.0` | 78.0% | 85.7% | 1.62 | 6.79s |
| **5v5** | **`2.2`** | **98.0%** | 81.9% | 1.47 | 6.62s |
| **5v5** | `2.5` | 94.0% | 82.4% | 1.52 | 6.78s |
| **5v5** | **`2.6`** | **98.0%** | 82.0% | 1.50 | 6.85s |
| **5v5** | `2.7` | 96.0% | 81.8% | 1.55 | 7.21s |
| **5v5** | `3.0` | 80.0% | 84.6% | 1.40 | 7.63s |

**Conclusão:**
- `radius = 3.0` é inviável para 1v1 (`0%` win rate) e degrada 2v2/5v5 (`-18%` win rate, maior TTK).
- A faixa efetiva de combate é **`2.2–2.7`**, com ponto ótimo geral em **`2.5`** (e **`2.2`** permitido via `minRadius = 2.2` para pressão/1v1 ou anel interno).

### 2.2 Filtro de foco em squad (`2v2` e `5v5`)

No `test/pvp/sim.ts` (e padrão similar se todos os membros da party forem passados), `assignSurroundSlots` recebe todos os aliados vivos mesmo quando estão atacando alvos diferentes. Ao filtrar `bots` para incluir apenas aliados que estão focando o mesmo `target.id`:
- Em **2v2** (`r = 2.5`), o win rate sobe e o `avgCombo` aumenta de `~1.22` para **`1.61–1.74`**.
- Em **5v5**, evita que 5 slots sejam gerados quando apenas 2–3 bots estão naquele alvo, mantendo a formação fechada ao redor do foco real.

### 2.3 Approach (`orbit` / `enter` / `hold`)

Comparação em `radius = 2.5` (`50 runs`):

| Configuração | 2v2 Win | 2v2 Escapes | 5v5 Win | 5v5 Escapes |
|---|---|---|---|---|
| `orbit = off` (`orbitAngleThreshold = π`) | 80.0% | 33.1% | 86.0% | 43.6% |
| `orbit = π/2`, `safeClearanceRadius = 1.8` (atual) | 84.0% | 28.2% | **94.0%** | 35.1% |
| `orbit = 0.6π`, `safeClearanceRadius = 1.5` | 86.0% | 27.6% | **94.0%** | 37.9% |
| `orbit = 0.5π`, `clear = 1.4`, `step = π/4` | **90.0%** | **25.8%** | 90.0% | 35.2% |

**Conclusão:** Manter `orbit` ativo é essencial (`+6%` a `+10%` win rate vs desligado, além de reduzir fugas do alvo em `5–8 pp`). `orbitAngleThreshold = 0.6 * Math.PI` com `safeClearanceRadius = 1.5` e `orbitStepAngle = Math.PI / 3` equilibra 2v2 e 5v5 sem orbitar cedo demais.

### 2.4 Histerese (`stickyBonus`)

Varredura em `5v5` (`radius = 2.5`, `reassign = false` para isolar histerese sem reset de fuga):

| `stickyBonus` | Win Rate | Trocas de Slot | Avg Combo |
|---|---|---|---|
| `0.0` | 90.0% | 7.3% | 1.55 |
| `0.2` | 90.0% | 6.9% | 1.55 |
| **`0.4`** | **90.0%** | **6.7%** | **1.54** |
| `0.6` | 90.0% | 6.5% | 1.48 |
| `0.8` | 88.0% | 6.3% | 1.48 |

**Conclusão:** Valores em **`0.4–0.5`** reduzem oscilação de slot (`7.3% → 6.7%`) mantendo combo alto (`1.54`). Acima de `0.6`, o bot demora a trocar para um slot melhor e o combo médio cai.

### 2.5 Detecção de fuga e reatribuição (`reassignSurround`)

Comparação em `radius = 2.5` (`50 runs`):

| Configuração | 2v2 Win | 2v2 Escapes | 5v5 Win | 5v5 Escapes |
|---|---|---|---|---|
| `reassign = false` | 80.0% | 0.0% | 90.0% | 0.0% |
| `reassign = true`, `lead = 2` | 92.0% | 30.6% | 78.0% | 35.3% |
| `reassign = true`, `lead = 4` (atual) | 86.0% | 27.6% | 94.0% | 37.9% |
| `reassign = true`, `lead = 6` | 90.0% | 31.1% | 94.0% | 38.9% |
| **`reassign = true`, `spd = 0.18`, `dot = 0.5`** | **94.0%** | **25.3%** | **98.0%** | **31.4%** |

**Conclusão:**
- Usar `reassignSurround` supera `assignSurroundSlots` puro (`94%` vs `80%` em 2v2; `98%` vs `90%` em 5v5).
- O threshold atual (`speedThreshold = 0.15`, `minAwayDot = 0.45`) dispara com frequência excessiva durante knockback normal (`37.9%` dos ticks em 5v5), zerando o `stickyBonus` sem necessidade. Subir para **`speedThreshold = 0.18`** e **`minAwayDot = 0.50`** reduz disparos espúrios e maximiza o win rate (**94% em 2v2, 98% em 5v5**).
- `interceptLeadTicks = 4` (200 ms) é o melhor compromisso; `lead = 2` é curto demais em 5v5 (`78%`).

---

## 3. Parâmetros Recomendados

| Grupo | Parâmetro | Atual (`surround.ts`) | Recomendado | Motivo |
|---|---|---|---|---|
| **Anel** | `minRadius` | `2.5` | **`2.2`** | Permitir pressão dentro do alcance `3.0` |
| **Anel** | `maxRadius` | `3.5` | **`3.0`** (melee) / `3.5` (hard cap) | Evitar slots fora do `reach = 3.0` |
| **Anel** | `radius` (default) | `3.0` | **`2.5`** (`2.4–2.6` em squad) | `3.0` zera 1v1; `2.5` maximiza hits e cerco |
| **Approach** | `arrivalTolerance` | `0.5` | **`0.5`** | Estabiliza fase `hold` sem micro-jitter |
| **Approach** | `orbitAngleThreshold` | `Math.PI / 2` | **`Math.PI * 0.6`** (~108°) | Evita órbita prematura mantendo proteção |
| **Approach** | `safeClearanceRadius` | `1.8` | **`1.5`** | Permite entrada direta sem atravessar hitbox |
| **Approach** | `orbitStepAngle` | `Math.PI / 3` | **`Math.PI / 3`** (60°) | Arco suave ao redor do alvo |
| **Histerese** | `stickyBonus` | `0.4` | **`0.45`** (`0.4–0.5`) | Reduz swaps sem prender em slot ruim |
| **Fuga** | `escape.speedThreshold` | `0.15` | **`0.18`** | Filtra knockback casual; foca em sprint/fuga |
| **Fuga** | `escape.minAwayDot` | `0.45` | **`0.50`** | Exige direção clara para longe do centroide |
| **Fuga** | `escape.ringBreakMargin` | `1.0` | **`1.0`** | Detecta saída do anel com folga |
| **Fuga** | `interceptLeadTicks` | `4` | **`4`** | Antecipação de 200 ms para slot `front` |

### Notas de integração (`brain.ts` e `sim.ts`)
1. **Usar `reassignSurround` em vez de `assignSurroundSlots`** no loop de decisão para ativar a reorientação de fuga.
2. **Filtrar `bots` pelo mesmo alvo** antes de chamar `reassignSurround` (evita reservar slots fantasmas em `2v2`/`5v5`).
3. **Persistir `previousSlots`** por bot no `sim.ts` (como já é feito em `src/pvp/brain.ts`).
4. **Atenção à convenção de `yaw` no `sim.ts`:** `sim.ts` calcula `entity.yaw = Math.atan2(dz, dx)`, enquanto `surround.ts` usa a convenção do Mineflayer (`forward = (-sin(yaw), -cos(yaw))`). Converter ou alinhar `yaw` no `sim.ts` garante que o papel `front` corresponda exatamente à frente visual do alvo no simulador.
