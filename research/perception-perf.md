# Perception Performance — 50 jogadores @ 20 TPS

> Medição e otimização segura de `buildPerception` em [src/behavior/perception.ts](file:///home/smcodes/personal/mush-bot/src/behavior/perception.ts), validada em [test/behavior/perception-perf.test.ts](file:///home/smcodes/personal/mush-bot/test/behavior/perception-perf.test.ts) com `FakeBot` (sem conexão ao Mush).

## 1. Metodologia

- **Cenário**: 1 bot (`SelfBot`) observando **50 jogadores** (40 dentro de `maxPlayerDistance = 64` blocos, 10 fora de alcance em 80–100 blocos), com líder e 4 membros de party.
- **Cadência**: 200 ticks simulados a **20 TPS** (`now += 50 ms/tick`, budget teórico de **50 ms/tick**).
- **Raycast**: `world.raycast` simulado com custo proporcional ao alcance (`min(64, ceil(range))` iterações).

## 2. Resultados Medidos

| Métrica (200 ticks @ 20 TPS) | Baseline | Otimizado (`losCacheTtlMs: 100`) | Impacto |
|------------------------------|----------|----------------------------------|---------|
| Chamadas `world.raycast`     | 8000     | 4000                             | **-50%** |
| Latência média (`avgMs`)     | 0.1456 ms | 0.1566 ms                       | ~0.3% do budget de 50 ms |
| `p95Ms`                      | 0.7454 ms | 0.7815 ms                       | < 1 ms  |

> **Nota sobre custo real no Mineflayer**: no mock, o raycast é aritmético leve; em produção com `prismarine-world`, cada `world.raycast` consulta chunks e blocos reais, tornando a redução de 50% nas chamadas de raycast o principal ganho de CPU por tick.

## 3. Otimizações Aplicadas (API preservada)

1. **Early-out por distância ao quadrado (`distSq > maxPlayerDistanceSq`)**: rejeita jogadores fora de alcance antes de alocar `Vec3` (`position`/`velocity`), calcular `Math.sqrt`, executar `lookingAt` ou chamar `raycast`.
2. **Cache de LOS por tick/TTL (`losCache` + `losCacheTtlMs`)**:
   - Chave por `entity.id` e coordenadas quantizadas (`0.25` bloco) de `self` e `target`.
   - `losCacheTtlMs` padrão = `50` ms (deduplicação dentro do mesmo tick a 20 TPS; `0` desativa o cache; `100` ms reutiliza entre 2 ticks quando as posições não mudam).
   - Entradas expiradas são podadas a cada tick para evitar crescimento de memória.
3. **Corte de distância para LOS (`maxLosDistance`)**: opcional no `PerceptionContext` (padrão = `maxPlayerDistance`), permitindo pular `raycast` para jogadores muito distantes sem descartá-los de `nearbyPlayers`.
4. **Redução de alocações por tick**:
   - `botEye` e `selfAdapter` pré-calculados uma única vez por chamada de `buildPerception` (antes eram recriados para cada um dos 50 jogadores).
   - `playerById` (`Map<number, NearbyPlayer>`) para atualização O(1) da distância de `attackers`.

## 4. Limites e Recomendações para Frota de 50 Bots

- Com 50 bots rodando a 20 TPS (`1000` chamadas/s de `buildPerception`), manter `maxLosDistance` entre `24` e `32` blocos e `losCacheTtlMs` entre `50` e `100` ms reduz drasticamente o número de raycasts em cenários de aglomeração.
- Se `ctx.hasLineOfSight` customizado for injetado, o cache respeita as mesmas regras de quantização e TTL (pode ser desativado com `losCacheTtlMs: 0`).
