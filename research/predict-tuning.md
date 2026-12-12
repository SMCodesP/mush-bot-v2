# Tuning & Validação de `src/pvp/predict.ts`

> Validação executada sobre `src/pvp/predict.ts` e `test/pvp/sim.ts` (73/73 testes em `test/pvp/*.test.ts` + script de validação vetorial). `src/pvp/predict.ts` não foi modificado.

## 1. Estado no `sim.ts`

- `test/pvp/sim.ts` (`SimCombatController`, linhas 252–257) usa `predictPosition` com `leadTicks: 2` fixo e `physics: { onGround: target.onGround }`, sem `pingMs`, `reactionMs`, `targetKnockback` nem `predictAim`.
- Resultado atual do `bun run test/pvp/sim.ts`:
  - **Tactical AI vs Vanilla Raw (sem sopa)**: `100%` win rate em `1v1`, `2v2` e `5v5` (20 runs cada).
  - **Tactical AI vs Vanilla + Stew**: `50.0%` (`1v1`), `55.0%` (`2v2`), `30.0%` (`5v5`).

---

## 2. Análise por cenário

### 2.1 Lead por `pingMs` / `reactionMs`

`computeLeadTicks(pingMs, reactionMs, maxLeadTicks)` converte `(pingMs + reactionMs) / 50` em ticks (até `DEFAULT_MAX_LEAD_TICKS = 20`).

Medição com alvo em sprint contínuo (`0.28 b/tick`):

| Ping + Reaction | Lead | Real (sprint contínuo) | `onGround: false` (drag `0.91`) | `onGround: true` (drag `0.546`) | `usePhysics: false` |
|-----------------|------|------------------------|----------------------------------|-----------------------------------|---------------------|
| `50ms + 0ms` | `1t` | `0.2800` | `0.2800` (erro `0.0000`) | `0.2800` (erro `0.0000`) | `0.2800` |
| `100ms + 0ms` | `2t` | `0.5600` | `0.5348` (erro `0.0252`) | `0.4329` (erro `0.1271`) | `0.5600` |
| `100ms + 100ms` | `4t` | `1.1200` | `0.9777` (erro `0.1423`) | `0.5619` (erro `0.5581`) | `1.1200` |
| `150ms + 100ms` | `5t` | `1.4000` | `1.1697` (erro `0.2303`) | `0.5868` (erro `0.8132`) | `1.4000` |
| `250ms + 100ms` | `7t` | `1.9600` | `1.5034` (erro `0.4566`) | `0.6078` (erro `1.3522`) | `1.9600` |

**Achado**: `predictPosition` com `onGround: true` aplica `MC_GROUND_DRAG = 0.546` sem manter aceleração de sprint, subestimando alvos correndo no chão a partir de `3–4` ticks (`0.56m` de erro em `4t`).
**Tuning recomendado**:
- Para alvo correndo/strafing no chão com `leadTicks <= 4`, usar `usePhysics: false` (ou `horizontalDrag: 0.91`) para não sub-prever.
- `reactionMs`: `50–100 ms` (`1–2` ticks) para PvP competitivo; `100–150 ms` com `reactionJitterMs: 15–30 ms` para perfil mais humano.

### 2.2 Ruído humano (`aimError`, `reactionMs`)

A `3.0` blocos (alcance melee) e hitbox de jogador `0.6` blocos (meia-largura `±0.30 m`):

| `aimError` (rad) | Graus | Desvio lateral máx. a `3.0m` | Status |
|------------------|-------|------------------------------|--------|
| `0.02` | `1.15°` | `0.0600 m` | `HITBOX_OK` |
| `0.05` | `2.86°` | `0.1499 m` | `HITBOX_OK` |
| `0.08` | `4.58°` | `0.2397 m` | `HITBOX_OK` |
| `0.12` | `6.88°` | `0.3591 m` | `RISK_MISS` |
| `0.15` | `8.59°` | `0.4483 m` | `RISK_MISS` |

**Tuning recomendado**:
- `aimError`: `0.02–0.05 rad` (`aimErrorPitch`: `0.015–0.03 rad`). Acima de `0.08 rad` começa a perder hits no limite da hitbox.
- `maxYawDelta`: `0.35–0.55 rad/tick` (`20°–31°/tick` a 20 TPS) e `maxPitchDelta`: `0.25–0.40 rad/tick` para evitar snap anti-cheat.

### 2.3 Distância zero (`origin == targetPosition`)

- `predictAim` com `origin = (10, 64, 10)`, `targetPosition = (10, 64, 10)`, `targetVelocity = (0, 0, 0)`, `pingMs = 100`:
  - `yaw = 3.1416`, `pitch = -1.5708`, `distance = 0.0784`, `NaN = false`.
- `estimateKnockback(origin, origin)` retorna `(0, 0.36, 0)` sem divisão por zero.
- **Observação**: quando `distance < 0.2` e `leadTicks == 0`, `dir = (0,0,0)` faz `pointToYawAndPitch` retornar `yaw = π` fixo. Chamadores devem manter o `yaw/pitch` atual se `distance < 0.2` para evitar giro brusco de `180°` quando hitboxes se sobrepõem.

### 2.4 Alvo em knockback

Simulação com `estimateKnockback` (`horizontalImpulse: 0.4`, `verticalImpulse: 0.36`):

| Tick | `onGround: false` (correto) | `onGround: true` (bug de uso) |
|------|-----------------------------|-------------------------------|
| `t=1` | `y=64.3600, z=-3.4000` | `y=64.3600, z=-3.4000` |
| `t=2` | `y=64.6344, z=-3.7640` | `y=64.7200, z=-3.6184` |
| `t=4` | `y=64.9332, z=-4.3967` | `y=65.4400, z=-3.8028` |
| `t=6` | `y=64.9097, z=-4.9206` | `y=66.1600, z=-3.8577` |

**Achado crítico para `PvPFix` / chamadores**: em `predictPosition` (linhas 281–285), quando `onGround: true`, a gravidade (`-0.08`) não é aplicada, mas `pos.y += vel.y * dt` continua somando `vel.y > 0` sem cair. Em `t=6`, isso gera `1.25 m` de erro vertical (`66.16` vs `64.91`) e `1.06 m` de erro horizontal.
**Recomendação**: sempre passar `targetOnGround: false` quando `targetKnockback` (ou `vel.y > 0`) estiver presente, ou tratar `knockback.y > 0` como airborne automaticamente em `predictPosition`.

### 2.5 Overshoot (reversão de strafe / pico de ping)

Quando o alvo reverte direção no tick 1 (`+0.28` -> `-0.28 b/tick`):

| `pingMs` | `leadTicks` | `predicted.x` | `actualReversed.x` | Overshoot |
|----------|-------------|---------------|--------------------|-----------|
| `50ms` | `1t` | `0.2800` | `-0.2800` | `0.5600 m` |
| `100ms` | `2t` | `0.5348` | `-0.5600` | `1.0948 m` |
| `150ms` | `3t` | `0.7667` | `-0.8400` | `1.6067 m` |
| `300ms` | `6t` | `1.3444` | `-1.6800` | `3.0244 m` |
| `500ms` | `10t` | `1.8996` | `-2.8000` | `4.6996 m` |

- `DEFAULT_MAX_LEAD_TICKS = 20` (`1000 ms`) protege contra picos extremos (`1200ms+`), mas em combate melee (`<= 3.5` blocos) `leadTicks >= 6` já gera overshoot maior que o alcance da espada em reversão de strafe.
- **Tuning recomendado**: usar `maxLeadTicks: 6` (até `8` em perseguição) para melee PvP.

---

## 3. Preset sugerido para bots (1.8.9 Mush)

```ts
{
  maxLeadTicks: 6,            // 300ms cap para evitar overshoot em strafe
  humanNoise: {
    reactionMs: 75,           // 1.5 ticks base
    reactionJitterMs: 25,     // [50, 100] ms
    aimError: 0.035,          // ~2.0 deg (~0.10m @ 3 blocos)
    aimErrorPitch: 0.02,      // ~1.1 deg
  },
  clampLimits: {
    maxYawDelta: 0.45,        // ~25.8 deg/tick
    maxPitchDelta: 0.30,      // ~17.2 deg/tick
  },
}
```
