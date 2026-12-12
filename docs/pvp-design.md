# PvP AI — Design Técnico

> Documento de arquitetura da camada tática de PvP do `mush-bot` (Minecraft 1.8.9).
> Complementa `docs/ARQUITETURA.md` §7–§8 e `research/reuse-map.md` §(c).
> Escopo: **1v1, 2v2, 5v5 e cerco**. Não cobre proxy, login, anti-bot nem control plane.
> Status: proposta para implementação. Nenhum código foi alterado por este documento.

---

## 1. Objetivo e escopo

O plugin `@nxg-org/mineflayer-custom-pvp` já resolve **mecânica** de duelo: strafe,
W-tap, crit de pulo, predição e rotação suave. O que falta — e o que este design define —
é a **camada tática** por cima dele:

1. **Quem** atacar (TargetSelector) e **quando** trocar de alvo.
2. **Onde** ficar (Positioning): aproximação, anel de cerco, corte de fuga, slot por papel.
3. **Como** engajar (Combat): handoff seguro para o plugin, perfil de combate por papel,
   pressão contínua, troca de alvo sem perder o combo.
4. **Quando sair** (Recovery): sopa, recuo, refill, regroup.
5. **Coordenação** (Squad): foco de fogo, papéis, recuo coletivo, cerco de objetivo.

Fora de escopo: pathfinding A* próprio, cliente SOCKS5, parser de chat, reimplementação
de W-tap/crit/rotação. Tudo isso já existe (ver `research/reuse-map.md`).

### Princípios

- **Reutilizar antes de criar.** `SwordPvp`, `mineflayer-pathfinder`, `vec3`,
  `mathUtils` do plugin, `EventEmitter`/IPC já instalados. Zero dependência nova.
- **Módulos puros com injeção de dependência.** Nada de `bot` global dentro da lógica;
  o `bot` só aparece no adaptador (`CombatDriver`/`SquadBus`).
- **Determinismo testável.** Toda decisão é função de um `CombatSnapshot` + RNG com seed.
  O mesmo snapshot produz a mesma decisão. Isso permite simular 1v1/2v2/5v5 sem servidor.
- **Humano e não óbvio.** Jitter de reação, troca de alvo com histerese, ruído de aim
  delegado ao `rotateConfig.smooth`. Nada de decisão a 20 Hz idêntica para 50 bots.
- **Orçamento de CPU.** 50 bots × 20 TPS. Nenhum tick pode fazer raycast/LOS para todos
  os pares; usar caches e cadências diferentes por camada (§8).

---

## 2. Pipeline e diagrama

```
                     ┌─────────────────────────────┐
                     │  Percepção (behavior)        │
                     │  bot.entities/players/health │
                     └──────────────┬──────────────┘
                                    │ CombatSnapshot (imutável)
        ┌───────────────────────────▼───────────────────────────┐
        │                    PvpBrain (orquestrador)            │
        │   FSM macro + scheduler de cadências + telemetria      │
        └───┬───────────────┬───────────────┬───────────────┬───┘
            │               │               │               │
    ┌───────▼──────┐ ┌──────▼───────┐ ┌─────▼──────┐ ┌──────▼──────┐
    │ TargetSelector│ │ Positioning  │ │  Combat    │ │  Recovery   │
    │ score+hist.   │ │ slot/anel    │ │ handoff    │ │ sopa/recuo  │
    └───────┬──────┘ └──────┬───────┘ └─────┬──────┘ └──────┬──────┘
            │               │               │               │
            └───────────────┴───────┬───────┴───────────────┘
                                    │
                          ┌─────────▼──────────┐
                          │  SquadCoordinator  │
                          │  blackboard+bus    │
                          └─────────┬──────────┘
                                    │ IPC / Redis (Hive)
                                    ▼
                          estado compartilhado da squad
```

Cada camada é **pura** exceto pelos adaptadores de borda:

| Camada | Entrada | Saída | Efeito colateral |
|--------|---------|-------|------------------|
| Perception (behavior) | `bot` | `CombatSnapshot` | nenhum |
| TargetSelector | snapshot | `TargetChoice \| null` | nenhum |
| Positioning | snapshot + alvo | `PositionPlan` | nenhum |
| Combat | snapshot + plano | `CombatCommand` | `swordpvp.attack/stop`, pathfinder |
| Recovery | snapshot | `RecoveryDecision` | sopa/refill (via `events/health.ts`) |
| SquadCoordinator | snapshot + ordens | `SquadView` | publica no bus |
| PvpBrain | todos | decisão + telemetria | orquestra os acima |

### Layout de arquivos (área `src/pvp/**`)

```
src/pvp/
  types.ts            # CombatSnapshot, EnemyState, TargetChoice, SquadView, comandos
  config.ts           # perfis de combate + pesos de utilidade por cenário
  target-selector.ts  # score de alvo + histerese de troca
  positioning.ts      # aproximação, anel, slots, separação
  combat.ts           # handoff pathfinder <-> swordpvp, aplica perfil
  recovery.ts         # limiares de sopa/recuo/refill/regroup
  squad.ts            # blackboard, assignment, foco de fogo, recuo coletivo
  brain.ts            # FSM macro + scheduler + wiring
  metrics.ts          # contadores e eventos de telemetria
  index.ts            # factory: createPvpBrain(bot, deps)
```

Testes em `test/pvp/**` (bun test). `brain.ts` é o único que recebe `Bot`.

---

## 3. Contratos de dados

Tipos centrais (esboço; nomes finais em `src/pvp/types.ts`):

```ts
type Ticks = number;
type EntityId = number;

interface SelfState {
  id: EntityId;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  health: number;          // 0..20
  food: number;
  hasWeapon: boolean;
  weaponName: string | null;
  soups: number;
  onGround: boolean;
  inWater: boolean;
  blocking: boolean;
  lastHurtTick: Ticks;     // p/ detectar combo recebido
}

interface EnemyState {
  id: EntityId;
  username: string;
  position: Vec3;
  velocity: Vec3;
  health: number | null;   // null se desconhecido (sem tab/scoreboard)
  heldItem: string | null;
  distance: number;
  hDistance: number;
  hasLos: boolean;         // linha de visão calculada com cache
  lastSeenTick: Ticks;
  threatScore: number;     // §6, normalizado 0..1
  alliesNear: number;      // inimigos ao redor dele (isolamento)
  nearLedge: boolean;      // parede/void a <= 1.5 bloco (empurrar)
}

interface CombatSnapshot {
  tick: Ticks;
  self: SelfState;
  allies: AllyState[];     // squad + líder
  enemies: EnemyState[];
  leader: { id: EntityId; health: number; position: Vec3 } | null;
  squad: SquadView | null;
  underAttack: boolean;
  attackerId: EntityId | null;
  pingMs: number;
  rngSeed: number;
}

interface TargetChoice {
  targetId: EntityId;
  score: number;
  runnerUpScore: number;
  switched: boolean;
  reason: "focus" | "threat" | "lowhp" | "role" | "isolated" | "persist";
}

type MacroState =
  | "IDLE" | "FOLLOW" | "ASSIST" | "ENGAGE" | "SURROUND"
  | "RETREAT" | "HEAL" | "REFILL" | "REGROUP" | "DEAD";

interface PositionPlan {
  mode: "path" | "plugin" | "hold";
  goal?: { x: number; y: number; z: number; range: number };
  desiredYaw?: number;
  slotAngle?: number;      // anel de cerco
  separation?: Vec3;       // vetor anti-colisão
}

type CombatCommand =
  | { kind: "attack"; targetId: EntityId }
  | { kind: "stop" }
  | { kind: "hold" };
```

`CombatSnapshot` é montado uma vez por tick e passado congelado para todas as camadas.
Nenhuma camada lê `bot` diretamente: isso mantém os testes determinísticos.

---

## 4. Máquina de estados

### 4.1 FSM macro (PvpBrain)

```
                 ┌──────────┐  ameaça/ordem   ┌──────────┐
      sem alvo   │   IDLE   │────────────────▶│  FOLLOW  │
     ┌──────────▶│          │◀────────────────│          │
     │           └────┬─────┘   sem ameaça    └────┬─────┘
     │                │ ordem assist               │ aliado/líder atacado
     │                ▼                            ▼
     │           ┌──────────┐   alvo válido   ┌──────────┐
     │           │  ASSIST  │────────────────▶│  ENGAGE  │
     │           └────┬─────┘                 └────┬─────┘
     │                │ hp baixo                  │ squad>=2 e slot
     │                ▼                            ▼
     │           ┌──────────┐   hp baixo      ┌──────────┐
     │           │ RETREAT  │◀────────────────│ SURROUND │
     │           └────┬─────┘                 └────┬─────┘
     │                │ seguro                    │ combate resolvido
     │       ┌────────┴────────┐                  ▼
     │       ▼                 ▼             ┌──────────┐
     │  ┌─────────┐      ┌──────────┐        │ REGROUP  │
     │  │  HEAL   │      │  REFILL  │        └────┬─────┘
     │  └────┬────┘      └────┬─────┘             │
     │       │ curado         │ reabastecido      │
     └───────┴────────────────┴───────────────────┘
                          (volta a FOLLOW/ENGAGE)
```

`DEAD` é estado terminal até o evento de respawn; o brain zera alvo, contadores de
combo e timer de histerese.

### 4.2 Tabela de transições

Prioridade **P0 (hard override) > P1 (squad) > P2 (utility)**. Histerese mínima de
10 ticks no estado e cooldown de 20 ticks para reentrar em `ENGAGE` após `RETREAT`.

| De | Para | Guarda | Prioridade |
|----|------|--------|-----------|
| qualquer | `DEAD` | `bot.health <= 0` / `entityDead(self)` | P0 |
| qualquer | `REFILL` | sem arma **ou** `soups == 0` e sem combate imediato | P0 |
| qualquer | `RETREAT` | `hp <= criticalHp` **e** ameaça a <= 8 blocos **e** sem suporte | P0 |
| qualquer | `REGROUP` | `squad.retreat` **e** `hp > criticalHp` | P1 |
| `FOLLOW`/`IDLE` | `ASSIST` | líder/aliado com `lastHurtTick` recente **e** ameaça identificada | P1 |
| `ASSIST`/`FOLLOW` | `ENGAGE` | melhor score >= `engageThreshold` **e** alvo válido | P2 |
| `ENGAGE` | `SURROUND` | `squad.size >= 2` **e** `squad.assignments[self].slot` definido | P1 |
| `SURROUND` | `ENGAGE` | slot inválido, alvo fugiu do anel ou squad perdeu foco | P1 |
| `ENGAGE`/`SURROUND` | `RETREAT` | `hp <= retreatHp` **ou** (desvantagem numérica **e** `hp < 14`) | P2 |
| `ENGAGE`/`SURROUND` | `FOLLOW` | nenhum alvo a <= `disengageRange` por 30 ticks | P2 |
| `ENGAGE`/`SURROUND` | `REGROUP` | alvo morto **e** `squad.regroup` | P1 |
| `RETREAT` | `HEAL` | distância de ameaça > 12 **e** `soups > 0` **e** `hp < 16.5` | P2 |
| `RETREAT` | `REGROUP` | distância segura **e** squad viva por perto | P1 |
| `HEAL` | `ENGAGE`/`FOLLOW` | `hp >= healExitHp` (padrão 18) | P2 |
| `REFILL` | `FOLLOW`/`ENGAGE` | arma equipada **e** `soups > 0` | P0 |
| `REGROUP` | `FOLLOW`/`ENGAGE` | `dist(líder) <= 4` **e** squad reunida | P1 |

Limiares default (configuráveis em `config.ts`):

| Limiar | Valor | Justificativa |
|--------|-------|---------------|
| `criticalHp` | 8 | 2–3 hits de espada de ferro; abaixo disso, recuar. |
| `retreatHp` | 11 | Recuo tático antes de morrer; ainda dá tempo de sopa. |
| `healTriggerHp` | 16.5 | Mesmo limiar de `events/health.ts` (reuso). |
| `healExitHp` | 18 | Evita oscilar HEAL↔ENGAGE. |
| `engageThreshold` | 2.2 | Score mínimo (§6). Abaixo disso, seguir/recuar. |
| `disengageRange` | 20 | Alvo além disso por 30 ticks = desengajar. |
| `minStateTicks` | 10 | Anti-oscilação. |
| `attackSwitchCooldown` | 20 | Não trocar alvo a cada tick. |

### 4.3 Micro-estados de combate

Dentro de `ENGAGE`/`SURROUND`, o `CombatController` usa um sub-FSM curto e explícito:

```
APPROACH ──dist<=handoffRange──▶ HANDOFF ──plugin pronto──▶ STRIKE
   ▲                               │                          │
   │        dist>5 ou alvo foge     │                          │ alvo morreu/fugiu
   └───────────────────────────────┴──────────────────────────┘
                 RELEASE ◀── precisa recuar/curar ── STRIKE
```

- **APPROACH** — `pathfinder` ligado, `GoalNearXZ` no slot (raio 3.0). Sem `swordpvp.attack`.
- **HANDOFF** (1–2 ticks) — `pathfinder.stop()`, `clearControlStates` mínimo necessário,
  `swordpvp.attack(alvo)`. Evita disputa de `setControlState`.
- **STRIKE** — plugin no controle. Nossa camada só monitora alcance, alvo vivo, HP e
  eventos; não chama pathfinder nem `lookAt` (rotação é do `rotateConfig`).
- **RELEASE** — `swordpvp.stop()`, aguarda 2 ticks antes de religar pathfinder
  (evita o plugin "puxar" o bot de volta no mesmo tick).

`handoffRange = 4.2` (abaixo do `attackRange` efetivo + margem de ping). Para ping
alto (>120 ms), reduzir para 3.6 e aumentar `predictTicks`.

---

## 5. Percepção

A percepção é responsabilidade de `src/behavior/perception.ts`, mas o PvP define o
**contrato** `CombatSnapshot` e as regras de custo:

- **Entidades**: varrer `bot.entities` a cada 2 ticks, filtrar `type === "player"` e
  `username !== bot.username`, raio 24 blocos (24 é o limite útil de engajamento;
  além disso é navegação, não PvP).
- **LOS**: raycast (`lookingAtFromRay`/AABB) no máximo 1× a cada 4 ticks por inimigo
  próximo (< 8 blocos); para os demais, usar `hasLos` do último cálculo e invalidar por
  movimento > 2 blocos. Cache por `entityId`.
- **Dano recebido**: `health` delta + `entityHurt`. `underAttack` se dano nos últimos
  40 ticks; `attackerId` = quem causou dano (evento) ou, na ausência, o inimigo mais
  próximo com LOS e `movingTowards`/`lookingAt` (via `mathUtils`).
- **Ameaça** (`threatScore`): ver §6.2.
- **Inventário**: contar `mushroom_stew` no hotbar/inventário a cada 20 ticks ou em
  `heldItemChanged`/`windowUpdate`.

Custo alvo: < 2 ms por bot por tick no pior caso (10 inimigos visíveis).

---

## 6. Utility AI e pesos

### 6.1 Score de alvo

Todos os componentes normalizados em `[0,1]`. O score final é uma soma ponderada;
pesos default abaixo, com deltas por cenário (§6.4).

```
score(alvo) =
    w_prox      * prox          // 1 - dist/24
  + w_threat    * threat        // dano/agressão recente contra mim/líder
  + w_weak      * weak          // 1 - hp/20 (hp desconhecido => 0.5)
  + w_isolated  * isolated      // 1/(1 + aliadosDoAlvo)
  + w_role      * role          // healer 1.0 | archer 0.8 | diver 0.6 | tank 0.3
  + w_los       * los           // 1 se visível
  + w_focus     * focus         // 1 se é o alvo focado da squad
  + w_ledges    * nearLedge     // 1 se pode ser empurrado p/ parede/void
  + w_persist   * persist       // 1 se é o alvo atual
  - w_switch    * switchPenalty // 1 se troca fora do cooldown
  - w_group     * groupDanger   // aliados do alvo por perto (peel)
```

| Peso | Default | Nota |
|------|---------|------|
| `w_prox` | 1.00 | Base. Evita perseguir alvo longe. |
| `w_threat` | 1.20 | Prioriza quem está te machucando. |
| `w_weak` | 0.90 | Finaliza feridos. |
| `w_isolated` | 0.50 | Dive em alvo separado do grupo. |
| `w_role` | 0.80 | Suporte primeiro (healer/archer). |
| `w_los` | 0.60 | Sem LOS, score cai. |
| `w_focus` | 0.70 | Foco de fogo da squad. |
| `w_ledges` | 0.30 | Kill por knockback. |
| `w_persist` | 0.40 | Continuidade (não "pular" de alvo). |
| `w_switch` | 0.70 | Penalidade de troca. |
| `w_group` | 0.50 | Evita entrar no meio de 3 inimigos. |

**Histerese de troca:** troca só se `best.score >= current.score * 1.15` **e**
`ticksSinceSwitch >= 20`, ou se o alvo atual estiver morto/inválido. Empate: menor
distância, depois menor `id` (determinismo).

### 6.2 Ameaça (`threatScore`)

```
threat = clamp01(
    0.45 * danoRecebidoNormalizado   // dano dele em mim/líder nos últimos 60 ticks / 20
  + 0.20 * agressão                  // movingTowards/lookingAt eu ou o líder
  + 0.15 * proximidadeRelativa       // 1 - dist/24
  + 0.10 * letalidade                // arma na mão (espada > machado > arco > nada)
  + 0.10 * histórico                 // já me matou / está com killstreak
)
```

Agressão chega de graça via `mathUtils.movingTowards`/`lookingAt` (reuso).

### 6.3 Utilidade de estado

Além do score de alvo, o brain compara utilidades para escolher entre estados "soft"
(FOLLOW, ASSIST, ENGAGE, RETREAT, HEAL):

```
U_engage  = bestTargetScore
U_assist  = 0.9 * allyThreat + 0.5 * proximidadeAliado - 0.3 * distância
U_follow  = 1.0 - bestTargetScore/engageThreshold        (quando não há alvo)
U_retreat = 1.6 * hpDeficit + 0.8 * outnumbered + 0.5 * noSoup
U_heal    = 1.2 * (healTriggerHp - hp)/healTriggerHp + 0.4 * soups
```

Gates (P0/P1) têm precedência; a utilidade só decide entre opções permitidas. Isso
evita "recuar" com HP cheio só porque a fórmula gostou do número.

### 6.4 Deltas por cenário

| Cenário | Ajustes |
|---------|---------|
| **1v1** | `w_focus = 0`, `w_group = 0.2`, `w_persist = 0.8`, `w_threat = 1.4`. Sem anel. |
| **2v2** | `w_focus = 1.0`, `w_isolated = 0.8`; 1 flanker + 1 anchor; troca de alvo em 3 ticks após morte. |
| **5v5** | `w_focus = 0.9`, `w_group = 0.8`; máx. 2–3 atacantes por alvo; papéis obrigatórios. |
| **Cerco** | `w_focus = 1.2`, `w_los = 0.4`; prioridade a quem sai do objetivo; `w_ledges = 0.6`. |

---

## 7. Decisão por tick

O `PvpBrain` roda no evento `physicsTick` (20 Hz), mas cada camada tem cadência própria:

| Camada | Cadência | Motivo |
|--------|----------|--------|
| Percepção básica (posição/HP) | 1 tick | Barato e crítico. |
| Percepção LOS/inventário | 4 ticks / 20 ticks | Raycast e varredura de inventário são caros. |
| Squad sync | 4 ticks (200 ms) ou evento | Latência de rede aceitável; eventos para morte/recuo. |
| TargetSelector | 5 ticks ou invalidação | Score muda devagar; evita troca nervosa. |
| Positioning | 2 ticks ou alvo moveu > 1.5 bloco | Recalcular goal é barato; replanejar path é caro. |
| Combat (handoff/estado) | 1 tick | Alcance e alvo vivo mudam rápido. |
| Recovery | 4 ticks + eventos de dano | Sopa é event-driven. |
| Telemetria | 5 s (agregação) | Evita spam no Hive. |

### 7.1 Pseudocódigo do tick

```ts
function tick(snapshot: CombatSnapshot): void {
  const brain = this;
  brain.metrics.onTick(snapshot);

  // P0 — segurança
  if (snapshot.self.health <= 0) return brain.to("DEAD");
  if (!snapshot.self.hasWeapon) return brain.to("REFILL");
  if (brain.shouldRetreat(snapshot)) return brain.execute("RETREAT", snapshot);

  // P1 — ordens da squad (só se mudou)
  if (brain.squadDue(snapshot.tick)) brain.squad.update(snapshot);

  // P2 — seleção de alvo (cadência própria)
  const choice = brain.selectorDue(snapshot.tick)
    ? brain.selector.select(snapshot)
    : brain.selector.current;

  // P2 — FSM macro
  const next = brain.decideState(snapshot, choice);
  if (next !== brain.state) brain.transition(next, snapshot);

  // Execução por estado
  switch (brain.state) {
    case "FOLLOW":   brain.follow(snapshot); break;
    case "ASSIST":   brain.assist(snapshot); break;
    case "ENGAGE":
    case "SURROUND": brain.combat.step(snapshot, choice, brain.positioning.plan(snapshot, choice)); break;
    case "RETREAT":  brain.recovery.retreat(snapshot); break;
    case "HEAL":     brain.recovery.heal(snapshot); break;
    case "REFILL":   brain.recovery.refill(snapshot); break;
    case "REGROUP":  brain.follow(snapshot, /*rally*/ true); break;
    default:         brain.idle(snapshot);
  }

  brain.metrics.onDecision(snapshot, brain.state, choice);
}
```

### 7.2 Regras de determinismo e humanização

- RNG com seed `hash(botId, tick)`; usado só para jitter de reação (0–2 ticks),
  escolha de strafe inicial e offset angular, nunca para violar guards.
- `debounce` de transição: `minStateTicks`, `attackSwitchCooldown`.
- Atraso de reação: `reactionTicks = clamp(round(pingMs/50), 1, 3)` aplicado à
  primeira reação a dano (não a cura, que é P0).
- Nada de decisão síncrona entre bots: cada brain tem seu tick offset (`botIndex % 4`)
  para espalhar CPU e evitar movimento idêntico.

### 7.3 Orçamento

| Métrica | Alvo por bot/tick |
|---------|-------------------|
| Percepção | < 2 ms p95 |
| Decisão (selector+FSM) | < 0.5 ms p95 |
| Positioning | < 0.3 ms p95 |
| Nenhum tick | > 8 ms p99 |

Se estourar, primeiro reduzir cadência de LOS e squad; nunca a de combate.

---

## 8. Positioning

### 8.1 Aproximação (APPROACH)

- Alvo a > `handoffRange`: `GoalNearXZ(alvo.x, alvo.z, 2.8)` via pathfinder, com
  `Movements` já configurado em `events/spawn.ts` (free motion, parkour, sprint).
- Alvo em altura diferente (> 1.5): `GoalNear` com raio 2 para permitir salto.
- Repath a cada 500 ms no máximo; se path falhar 2×, cair para `GoalXZ` linear.
- **Separação**: somar vetor repulsivo dos aliados a < 1.2 bloco (peso 0.6) ao goal,
  clampado a 1 bloco. Evita os bots se empurrarem na aproximação.

### 8.2 Anel de cerco (SURROUND)

Para `squad.size >= 2` e alvo único:

```
ângulo_i = baseAngle + 2π * slotIndex / n
raio     = 3.0 ± 0.3 (jitter por bot)
posição  = alvo.position + (cos, sin) * raio
baseAngle = yaw da rota de fuga do alvo (ou yaw do líder)
```

- `n = min(squad.size, 4)`; com 5+ bots, 3 no anel + 2 em pressão/backstab.
- **Frente** (`slot 0`): corta a direção de fuga (entre alvo e a saída dele).
- **Flancos** (`slot 1..n-2`): fecham o círculo.
- **Backstab** (`slot n-1`): atrás, maior dano de knockback.
- Slots são recalculados quando o alvo se move > 2 blocos ou a squad perde membro;
  caso contrário, manter (evita dança de posições).
- **Anti-amontoamento**: mínimo 1.2 bloco entre bots; se dois slots colidirem,
  deslocar angularmente `±15°`.

### 8.3 Cerco de objetivo (siege)

Dois sub-modos, escolhidos por `squad.objective.type`:

1. **`surround`** (cercar jogadores) — anel acima, raio 2.5–3.5.
2. **`siege`** (base/ponto fortificado) — perímetro do objetivo:
   - `breach` (1–2 bots): abrir entrada, focar blocos/porta.
   - `anchor` (1): segurar o ponto de entrada, não perseguir.
   - `pressure` (restante): negar saída, punir quem atravessa a porta.
   - `overwatch` (se houver arco): ângulo elevado, suprimir quem aparece.
   - Posições derivadas do bounding box do objetivo + offsets fixos por papel;
     `hold` (sem pathfinder) quando já está no posto.
   - Se o objetivo for perdido (`objective.lost`), todos vão a `REGROUP`.

### 8.4 Conflito com o plugin

Regra de ouro: **pathfinder e `swordpvp` nunca controlam o bot ao mesmo tempo.**

- `swordpvp.attack()` internamente usa `followEntity` + `setControlState`.
- Portanto, `Positioning` só emite `mode: "path"` em APPROACH/RETREAT/FOLLOW.
- Em STRIKE, `Positioning` emite `mode: "plugin"` e não toca em goal/controle.
- Após `swordpvp.stop()`, esperar 2 ticks antes de `pathfinder.setGoal`.

---

## 9. Integração com `@nxg-org/mineflayer-custom-pvp`

### 9.1 Handoff

| Fase | Pathfinder | SwordPvp | Nossa camada |
|------|-----------|----------|--------------|
| APPROACH | ativo | parado | goal no slot |
| HANDOFF | `stop()` | `attack(alvo)` | aguarda 1–2 ticks |
| STRIKE | parado | ativo | monitora + métricas |
| RELEASE | parado | `stop()` | aguarda 2 ticks |
| RETREAT | ativo | parado | goal de recuo |

### 9.2 Perfis de combate por papel

Configuração base (`bot.swordpvp.options`), derivada de `FullConfig`. Perfis default:

| Papel | `cps` | `tapConfig.mode` | `strafeConfig` | `critConfig` | `followConfig` | Uso |
|-------|-------|------------------|----------------|--------------|----------------|-----|
| `DUELIST` | 18 | `wtap` | `intelligent` | `hop` | `jump`, predict | 1v1, frente |
| `FLANKER` | 20 | `stap` | `circle` (maxOffset 0.4) | `hop` | `standard`, predict | 2v2/5v5 flanco |
| `ANCHOR` | 16 | `sprintcancel` | `intelligent` | `hop` | `standard`, predict | segurar ponto, cerco |
| `PRESSURE` | 20 | `wtap` | `random` | `shorthop` | `jump`, predict | punir fuga, backstab |
| `SUPPORT` | 14 | `wtap` | `intelligent` | desligado | `standard` | healer/arqueiro da squad |

Todos com:

```ts
rotateConfig: { enabled: true, smooth: true, mode: "legit", lookAtHidden: false }
genericConfig: { attackRange: 3.0, tooCloseRange: 1.6, enemyReach: 3.0, hitThroughWalls: false }
```

`cps` alto não significa DPS alto: em 1.8 o alvo tem ~10 ticks de imunidade pós-dano.
O plugin (`OldPVPTicks`) já limita o hit efetivo; `cps` serve para timing de strafe/tap
e para pressão em múltiplos alvos. Não aumentar acima de 20 (detecção/anti-cheat).

### 9.3 Eventos consumidos (métricas e reação)

| Evento / campo | Uso |
|----------------|-----|
| `startedAttacking(target)` | marca início de engajamento, `engagementId`. |
| `attackedTarget(target)` | conta swing/hit, atualiza combo. |
| `stoppedAttacking()` | fecha engajamento, calcula TTK/dano. |
| `targetBlockingUpdate(target, blocking)` | ajusta alvo (bloqueando = menos dano; trocar ou quebrar escudo). |
| `ticksSinceLastTargetHit` | detecta whiff/combo perdido; se > 30, reavaliar posição. |
| `ticksSinceLastHurt` | detecta combo recebido; se <= 10 e HP caindo, priorizar recuo. |
| `target` / `lastTarget` | sincroniza nosso estado com o plugin (fonte de verdade do alvo em STRIKE). |

### 9.4 Invariantes de integração

1. Nunca chamar `swordpvp.attack()` com entidade morta/despawnada (checar
   `isValid`, `health > 0`, `lastSeenTick` recente).
2. Nunca chamar `pathfinder.setGoal` em STRIKE.
3. `equipWeapon` (slot 0) antes de `attack`; se falhar, ir a `REFILL`.
4. Um único dono do alvo por bot: o `TargetSelector` decide, o plugin obedece.
5. Em `RETREAT`, `swordpvp.stop()` **antes** de qualquer goal.
6. Não usar `GoalFollow` em combate (conflito direto com o plugin).

---

## 10. Recovery

Reaproveita `events/health.ts`, `utils/refil.ts`, `utils/recraft.ts`, `utils/dropBowl.ts`,
mas corrigindo o estado global `refilling` para **estado por bot** no brain.

| Situação | Ação | Estado |
|----------|------|--------|
| `hp < 16.5` e `soups > 0` e seguro | trocar para sopa, `activateItem`, drop bowl, voltar à espada | `HEAL` (fora de combate) ou "sopa tática" em STRIKE |
| `hp < 16.5` e em combate | sopa tática: 1 tick de troca, beber, voltar; só se alvo a > 3.5 ou após whiff | `ENGAGE` |
| `hp < 11` | recuar para trás do líder / longe do dano; sopa em movimento | `RETREAT` |
| `hp < 8` | recuo imediato, prioridade absoluta; squad cobre | `RETREAT` |
| `soups == 0` | ir ao baú/refill mais próximo; não engajar | `REFILL` |
| sem arma | `checkForWeapon`/`equipWeapon`; se falhar, refill | `REFILL` |
| alvo morto e squad dispersa | voltar ao líder | `REGROUP` |

Regras:
- Sopa não interrompe um hit confirmado no mesmo tick; janela de 2 ticks após swing.
- `REGROUP` para no raio 3 do líder e espera 80% da squad (ou 1.5 s).
- Recuo usa `GoalXZ` para o ponto seguro (atrás do líder, longe do inimigo), não foge
  em linha reta para trás (facilita perseguição).
- `HEAL` não cancela `RETREAT` até `hp >= 18`.

---

## 11. Squad

### 11.1 Blackboard

```ts
interface SquadView {
  id: string;
  leaderId: number;
  members: number[];              // ids vivos
  focusTargetId: number | null;
  assignments: Map<number, { targetId: number; slot: number; role: Role }>;
  retreat: boolean;
  regroup: boolean;
  objective: { type: "none" | "surround" | "siege"; position: Vec3; lost: boolean } | null;
  updatedTick: number;
}
```

Transporte por interface `SquadBus`:

- **Single-host**: `EventEmitter` + objeto em memória no Hive/worker.
- **Multi-host**: Redis pub/sub (canal `squad:<id>`), snapshot a cada 200 ms e eventos
  (`memberDied`, `retreatCall`, `focusChanged`).
- O brain **não** conhece Redis: recebe `SquadView` no snapshot e publica intenções
  (`requestFocus`, `callRetreat`).

### 11.2 Atribuição de alvos (focus fire)

A cada 4 ticks (ou em morte de alvo):

1. Ranquear inimigos por `score` (mesma fórmula, sem `w_persist`).
2. `maxAttackers = 3` para 5v5, `2` para 2v2, `1` para 1v1.
3. Atribuir os `maxAttackers` melhores bots (por distância e papel) ao alvo top;
   o restante ao segundo alvo, depois flanco/pressão.
4. `focusTargetId` = alvo com mais atribuições (desempate por score).
5. Papéis: `front` (1), `flank` (1–2), `back` (1), `support` (1 se houver).
6. Reatribuir imediatamente quando o alvo focado morre; não esperar cadência.

Garantias: nenhum alvo recebe mais que `maxAttackers`; ninguém fica sem alvo se
houver inimigo; atribuição determinística (ordenar por `(score desc, dist asc, id asc)`).

### 11.3 Foco de fogo e overkill

- Todos os `maxAttackers` chamam `attack` no mesmo alvo; os demais **não** atacam o
  mesmo alvo (evita overkill e dano desperdiçado na imunidade).
- Se `ticksSinceLastTargetHit > 25` para 2+ atacantes, o alvo está fugindo/em parede:
  líder de foco chama troca para o próximo.
- `overkillTicks`: ticks com > `maxAttackers` bots mirando alvo já morto; métrica dura.

### 11.4 Recuo coletivo

- Qualquer membro pode chamar `callRetreat` se `hp < 8` e sem suporte.
- Líder (ou bot com maior HP) agrega: `retreat = true` se ≥ 40% da squad com `hp < 12`
  **ou** desvantagem numérica (inimigos ≥ 1.5× aliados) **e** objetivo não crítico.
- Em `retreat`, ninguém engaja; todos vão ao rally point (atrás do líder, 8–12 blocos).
- Reengajar só com `hp >= 16` em ≥ 70% da squad e `retreatCooldown` (100 ticks) vencido.

### 11.5 Cerco coordenado

- `objective.type = "siege"`: papéis `breach/anchor/pressure/overwatch` (§8.3);
  `focus` em quem cruza a entrada; `anchor` nunca persegue além de 6 blocos do posto.
- `objective.type = "surround"`: anel §8.2; se o alvo romper o anel, o slot mais
  próximo vira `pressure` e persegue por no máximo 8 blocos; os demais recompõem.
- Cerco falha se: alvo escapar por 3 s, 2+ bots presos em parede, ou squad < 50% viva.
  Nesses casos: `REGROUP` e reavaliar.

---

## 12. Cenários

### 12.1 1v1

- FSM: `FOLLOW → ENGAGE` (sem SURROUND).
- TargetSelector: um inimigo; score só decide **se** engaja (não **quem**).
- Posicionamento: aproximação direta; em STRIKE, plugin cuida de strafe/crit.
- Recuo: `hp < 8` ou sem sopa; reengaja com `hp >= 16`.
- Sopa tática liberada (padrão de 1.8 soup PvP): beber quando alvo está a > 3.5 ou
  após whiff, nunca no meio de um combo recebido.
- Perfil: `DUELIST`.
- Meta: vencer vanilla; não morrer por greed de perseguição.

### 12.2 2v2

- Squad de 2: `front` (DUELIST) e `flank` (FLANKER).
- Foco: os dois no mesmo alvo (`maxAttackers = 2`); ao matar, troca em ≤ 3 ticks.
- Se um aliado cai a `hp < 10`, o outro vira `support` (peel) por 40 ticks.
- Recuo: se um morrer, o outro recua para o líder (não tenta 1v2 com HP baixo).
- Cerco: anel de 2 (frente + backstab), raio 3.0.

### 12.3 5v5

- Composição default: 2 `front` (DUELIST), 1 `flank` (FLANKER), 1 `pressure`
  (PRESSURE), 1 `support` (SUPPORT; arco/sopa).
- Foco: 2–3 atacantes no alvo top; demais em alvos secundários para negar peel.
- Prioridade de alvo: healer > archer > diver > tank (`w_role`).
- Formação: anel quando o time adversário está agrupado; linha quando está disperso.
- Recuo agregado (§11.4); `REGROUP` com 80% da squad.
- Anti-furball: ninguém entra sozinho em grupo de 3+ (`w_group`); separação 1.2.
- Meta: foco de fogo e sobrevivência, não duelos isolados.

### 12.4 Cerco

Dois casos:

1. **Cercar jogadores** (`surround`): anel 2.5–3.5; frente corta fuga; backstab
   empurra para parede/void; troca de alvo quando o cercado rompe; máximo 4 no anel.
2. **Tomar/segurar objetivo** (`siege`): perímetro com `breach`/`anchor`/`pressure`/
   `overwatch`; `anchor` não persegue; `breach` foca entrada; `pressure` pune quem sai;
   `overwatch` suprime com arco se disponível. Se objetivo cai, `REGROUP`.

Regras de cerco: nunca todos no mesmo ponto (amontoamento), nunca todos perseguindo
um fugitivo (deixar 2 no posto), recuar se < 50% vivos.

---

## 13. Métricas

### 13.1 Por bot (janela de engajamento + sessão)

| Métrica | Definição | Uso |
|---------|-----------|-----|
| `swings` | chamadas de `attackedTarget` | volume |
| `hits` | `attackedTarget` com dano confirmado (delta de HP do alvo ou `hurt`) | hit rate |
| `hitRate` | `hits / swings` | qualidade mecânica |
| `comboMax` | hits consecutivos sem levar dano | pressão |
| `damageDealt` | soma de dano causado (estimado por HP/armadura) | eficiência |
| `damageTaken` | delta de HP recebido | exposição |
| `ttk` | ticks do `startedAttacking` até morte do alvo | letalidade |
| `targetSwitches` | trocas de alvo por engajamento | nervosismo |
| `timeInState` | ticks por estado | distribuição tática |
| `soupsUsed` | sopas consumidas | sustain |
| `deaths` / `kills` / `assists` | eventos | K/D/A |
| `pathReplans` | goals emitidos / min | custo de navegação |

### 13.2 Por squad

| Métrica | Definição | Alvo |
|---------|-----------|------|
| `focusFireRate` | % do tempo de engajamento com ≥ 2 no mesmo alvo | ≥ 80% (5v5) |
| `overkillTicks` | ticks atacando alvo já morto | ~0 |
| `avgTtk` | TTK médio da squad | menor que baseline |
| `wipeRate` | derrotas totais / engajamentos | < 30% |
| `retreatSuccess` | recuos com ≥ 70% sobreviventes | ≥ 70% |
| `regroupTime` | ticks até 80% reunida | ≤ 100 ticks |
| `formationError` | distância mediana ao slot | < 1.5 bloco |
| `stuckBots` | bots sem deslocamento > 3 s em combate | 0 |

### 13.3 Por cenário/composição

`winRate`, `kd`, `survivalTime`, `objectiveHoldTime` (cerco), `breachTime` (siege),
agrupados por `scenario ∈ {1v1, 2v2, 5v5, siege}`, `role`, `configHash` e `squadSize`.

### 13.4 Telemetria

- Evento NDJSON por engajamento + agregado a cada 5 s:
  `{ ts, botId, squadId, scenario, role, state, targetId, metrics, configHash }`.
- Envio pelo mesmo canal do control plane (IPC/WS). Em simulação, gravar em memória
  e assertar nos testes.
- `configHash` = hash dos pesos + perfil do plugin, para comparar experimentos.

### 13.5 Saúde do loop

`decisionMs` p50/p95/p99, `ticksOverBudget`, `snapshotAgeMs`, `staleTargetTicks`.
Alerta se p95 > 5 ms ou `ticksOverBudget > 1%` em 1 min.

---

## 14. Critérios de aceite

### 14.1 Globais (bloqueiam merge)

- `bunx tsc --noEmit` limpo; sem `any` novo sem justificativa.
- Testes unitários em `test/pvp/` para TargetSelector, Positioning, FSM, Recovery e
  Squad, com bots/entidades simulados e RNG com seed. `bun test` verde.
- Nenhuma dependência nova; nenhum acesso a rede/servidor real nos testes
  (regra do BRIEFING: não rodar contra o Mush).
- Módulos puros não importam `mineflayer` (só `brain.ts`/adaptadores).
- Sem regressão em login, anti-bot, sopa e follow (testes existentes continuam verdes).
- Loop dentro do orçamento §7.3 em simulação de 50 bots.

### 14.2 1v1

- ≥ 65% de vitórias contra baseline vanilla em ≥ 1.000 duelos simulados (mesmo kit,
  mesmo mapa), com IC 95% acima de 60%.
- `hitRate` ≥ 55%, `ttk` ≤ baseline, `deaths` por greed ≤ 5% dos duelos.
- ≤ 3 trocas de alvo por duelo; zero oscilação ENGAGE↔RETREAT em < 10 ticks.
- Recuo e reengajamento funcionam: sobrevive a `hp <= 8` em ≥ 60% dos casos com sopa.

### 14.3 2v2

- ≥ 70% de vitórias contra 2 vanilla em ≥ 500 simulações.
- `focusFireRate` ≥ 80%; troca de alvo ≤ 3 ticks após morte.
- Zero caso de dois bots batendo em alvos diferentes por > 2 s sem ordem.
- Peel funcional: aliado com `hp < 10` recebe suporte em ≤ 20 ticks em ≥ 70% dos casos.

### 14.4 5v5

- ≥ 70% de vitórias contra 5 vanilla (critério da fase 4 do roadmap), ≥ 300 simulações.
- `formationError` mediano < 1.5 bloco; `overkillTicks` < 1% dos ticks de combate.
- `retreatSuccess` ≥ 70%; `regroupTime` ≤ 100 ticks; `stuckBots = 0`.
- Prioridade de papel: healer/archer mortos antes do tank em ≥ 60% dos engajamentos.

### 14.5 Cerco

- `surround`: alvo isolado morto em ≤ 12 s em ≥ 70% dos cercos com 3+ bots;
  fuga pelo anel em ≤ 20%.
- `siege`: `objectiveHoldTime` ≥ 80% do tempo com squad ≥ 3 vivos; `breachTime`
  ≤ 30 s; nenhum bot parado > 3 s fora de `hold`; recuo se < 50% vivos em 100%.
- Zero amontoamento: distância mínima entre bots ≥ 1.0 bloco em ≥ 95% dos ticks.

### 14.6 Anti-regressão e operação

- 50 bots simulados por 10 min: sem crash, memória estável, p95 do loop < 5 ms.
- Matar/despawnar alvo no meio do STRIKE não gera exceção nem bot travado.
- `swordpvp.stop()` sempre precede recuo; nenhum goal durante STRIKE (assert em teste).
- Logs/telemetria não vazam credenciais nem dados de conta.

---

## 15. Riscos e não-objetivos

| Risco | Mitigação |
|-------|-----------|
| Disputa pathfinder × swordpvp (`setControlState`) | Handoff explícito §9.1; invariante testada. |
| Anti-cheat detectar aim/rotação sintética | `rotateConfig.smooth`, jitter de reação, `cps` ≤ 20, ruído angular. |
| Sopa no meio de combo (morrer bebendo) | Janela de 2 ticks pós-swing; só beber com alvo longe/whiff. |
| Simulação divergir do servidor real | Modelo de física 1.8 do mineflayer; validar em localhost/fake server, nunca no Mush. |
| Plugin GPL-3.0 | Já é dependência do projeto; não copiar código para módulo proprietário. |
| 50 bots decidindo em sincronia | Tick offset por bot + RNG seedado; cadências diferentes. |
| Overkill / imunidade de 10 ticks | `maxAttackers` por alvo e troca em 25 ticks sem hit. |
| Alvo com HP desconhecido | `weak = 0.5` neutro; priorizar threat/LOS. |

Não-objetivos: reescrever mecânica do plugin, A* próprio, aprendizado de máquina,
PvP com arco como build principal (arco é suporte/overwatch), combate em 1.21.4.

---

## 16. Ordem de implementação sugerida

1. `types.ts` + `config.ts` + `target-selector.ts` (puro, testável sem bot).
2. `positioning.ts` (funções puras de slot/anel; goal como dado).
3. `combat.ts` (handoff + perfis) com fake `SwordPvp`.
4. `recovery.ts` (reuso de `events/health.ts` com estado por bot).
5. `squad.ts` (blackboard + assignment; bus em memória primeiro).
6. `brain.ts` (FSM, scheduler, wiring) + `metrics.ts`.
7. Simulador de ticks em `test/pvp/sim/` para 1v1/2v2/5v5/cerco.
8. Medir critérios §14 e ajustar pesos por cenário.

Cada etapa entrega teste próprio e não altera `index.ts`/`bot-create.ts` (donos:
Orquestrador).
