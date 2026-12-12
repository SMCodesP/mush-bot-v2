# PvP — TargetSelector + Brain (src/pvp/target.ts, src/pvp/brain.ts)

## TargetSelector

`TargetSelector` pontua candidatos hostis em cinco eixos (todos normalizados 0..1
antes do peso):

| Eixo | Como calcula | Peso padrão |
|------|--------------|-------------|
| distância | `1 - distância/maxDistance` | 1.0 |
| ameaça | dano causado a mim/líder, ataque recente, `lookingAtMe`, LOS | 1.4 |
| vida | `1 - vida/vidaMax` (alvo ferido sobe) | 0.8 |
| isolamento | `1/(1+qtdInimigosNoRaio)` (alvo sem peelers sobe) | 0.7 |
| classe | healer > archer > mage > melee (item na mão) | 0.6 |

Histerese: mantém o alvo atual por `minHoldMs` (1,5 s) e enquanto a pontuação
dele ficar dentro de `switchMargin`/`switchDelta` do melhor. Também penaliza
foco excessivo (`maxFocusPerTarget`), para 5 bots não empilharem no mesmo alvo.

`candidatesFromPerception(snapshot)` adapta `PerceptionSnapshot`
(`src/behavior/perception.ts`, não editado): usa `nearbyPlayers`, `attackers`,
`lastDamage`, `party` e `self`. Como o snapshot não expõe vida por jogador, o
brain injeta um resolver que lê `bot.entities[id].health`.

## Brain

`PvpBrain.update()` roda um tick:

1. `PerceptionSnapshot` injetado ou `buildPerception(bot, ctx)`;
2. seleção de alvo com `TargetSelector`;
3. cerco: `assignSurroundSlots` com self + party visível -> `desiredPosition`;
4. mira: `predictAim` (velocidade + ping + ruído humano + clamp de rotação);
5. combo: `ComboPlanner.plan(context)` decide ataque; default = cadência de
   10 ticks (500 ms), sprint acima de 2,2 blocos; W-tap/strafe/crit ficam com o
   plugin;
6. ataque: `bot.swordpvp.attack(entity)` e `stop()`; se o plugin não estiver
   carregado, fallback `bot.lookAt(pontoPrevisto)` + `bot.attack(entity)`;
7. vida baixa (`<= 8`) -> `RETREAT`, `stop()` e ponto de recuo a 8 blocos.

O brain **não** move o bot por conta própria: devolve `desiredPosition` e chama
opcionalmente `moveTo`. Movimento pertence ao pathfinder/controller, então não
disputa `setControlState` com o plugin.

## Alvo forçado (control plane)

`brain.setForcedTarget(targetId, ttlMs?)` aceita id de entidade (`"42"`) ou
username. Enquanto o alvo for elegível (hostil, não-party, vivo, dentro do
range), ele vence o `TargetSelector` e a decisão sai com `reason:
"forced_target"`. Fora disso o seletor normal assume. Expira por TTL
(`PvpBrainOptions.forcedTargetTtlMs`, padrão 3000 ms); `null`/string vazia
limpam na hora. `brain.getState()` devolve `{ state, targetId, targetUsername,
forcedTargetId, forcedUntil, forcedTargetActive, lastDecision }` para o
dashboard. Sem alvo forçado, o comportamento é idêntico ao anterior.

## Combo

`ComboPlanner` é uma interface mínima (`plan(ctx) -> { attack, sprint, jump }`).
`src/pvp/combo.ts` ainda não existia na entrega; a implementação do Combo pode
ser injetada via `PvpBrainOptions.combo` sem mudar o brain. O default cobre só a
cadência de hit; mecânicas de 1.8.9 continuam no `SwordPvp`.

## Limites conhecidos

- Entradas numéricas (distância, vida, isolamento, foco, ameaça, configuração e
  relógio) passam por `Number.isFinite` com fallback; NaN/Infinity não viram
  score/decision NaN.
- `DEAD` limpa o `TargetSelector` e os `previousSlots` do cerco para o respawn
  não herdar alvo/histerese/anel antigos.
- `PerceptionSnapshot` não tem vida/vidaMax/armadura por jogador: vida é
  resolvida via `bot.entities` e `maxHealth` assume 20 quando ausente.
- Sem informação de dano no líder no snapshot; ameaça usa `attackers`/`lastDamage`
  do próprio bot.
- Crit/W-tap/strafe não são reimplementados (plugin já entrega).
- Testes com entidades fake: `test/pvp/target.test.ts`, `test/pvp/brain.test.ts`.
