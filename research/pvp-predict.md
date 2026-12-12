# PvP Prediction & Aim Lead (`src/pvp/predict.ts`)

## Decisões

1. **Módulo puro sem `bot` global**:
   - Todas as funções (`predictPosition`, `predictAim`, `estimateKnockback`, `applyAimNoise`, `clampAngles`) operam sobre `Vec3` (`vec3`) e estruturas planas, sem mutar vetores de entrada.
   - Reutiliza `pointToYawAndPitch` e `euclideanMod` de `@nxg-org/mineflayer-custom-pvp/lib/calc/mathUtils` (evitando reimplementar trigonometria de yaw/pitch do Mineflayer, e evitando o bug de mutação in-place de `getPremonition`).

2. **Física 1.8.9 + Ping + Knockback**:
   - `leadTicks = min(maxLeadTicks, (pingMs + reactionMs) / 50)` (compensa ida + volta do pacote).
   - Integração tick-a-tick com gravidade (`-0.08` b/tick²), drag vertical (`0.98`) e drag horizontal (`0.91` no ar / `0.546` no chão), com modo linear opcional (`usePhysics: false`).
   - Compensação de knockback tanto do alvo (`targetKnockback`) quanto do próprio atacante (`selfKnockback` + `selfVelocity`) e helper `estimateKnockback`.

3. **Ruído humano configurável e testável**:
   - `HumanNoiseConfig` (`reactionMs`, `reactionJitterMs`, `aimError`, `aimErrorPitch`, `rng`) permite simular imperfeição humana para anti-cheat e injetar PRNG determinístico nos testes.

4. **Clamp de yaw/pitch**:
   - `normalizeYaw` mantém yaw em `[-π, π]`, `clampPitch` limita pitch em `[-π/2, π/2]`, e `clampAngles` suporta limites absolutos e delta máximo por tick (`maxYawDelta`, `maxPitchDelta`) usando menor diferença angular (`shortestAngleDiff`).

## Limites

- Não faz raycast de colisão com blocos (se o alvo bater numa parede durante `leadTicks`, a predição assume trajetória livre no curto horizonte).
- `maxLeadTicks` padrão é `20` (1000 ms) para evitar overshoot em picos de latência.
