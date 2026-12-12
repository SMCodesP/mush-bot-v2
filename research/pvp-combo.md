# PvP Combo 1.8.9 — `src/pvp/combo.ts`

## Objetivo

Camada de decisão de combo por tick: transforma posição/física do bot e do alvo em
controles concretos (`attack`, `sprint`, `jump`, `forward/backward`, `strafe`,
`lookAt`/`aim`). Não toca em `bot`, não seleciona alvo e não calcula posicionamento —
isso fica com `target-selector`/`surround`/`predict`.

## Mecânicas e timings

| Mecânica | Implementação |
|----------|---------------|
| Cadência de hit | 1 ataque a cada `attackIntervalTicks` (padrão **10 ticks = 0,5 s**, a janela de hurt-immunity do 1.8.9). Ataque antecipado nunca é emitido. |
| W-tap | No tick do hit: `sprint: false`, `tap: "wtap"`, `forward: true`; no tick seguinte o sprint volta a `true`. Reseta o sprint para o próximo hit manter o knockback. |
| S-tap | Igual ao W-tap, mas `backward: true` no tick do hit (`tapMode: "stap"`). |
| Crit de pulo | Pula `critJumpLeadTicks` (6) antes do cooldown zerar e ataca na descida (`!onGround && velocity.y < 0`, fora de água/escada). `crit: true`; o sprint fica desligado durante toda a janela do pulo para o hit valer como crit. Fallback para hit normal se a janela de queda não chegar em `critMaxWaitTicks`. |
| Estilo | `hitStyle: "tap"` (só tap), `"crit"` (todo hit tenta crit) ou `"auto"` (tap, com crit a cada `critEveryNthAttack`, padrão 3). |
| Strafe | Em alcance: alterna esquerda/direita a cada `strafeSwitchTicks` (12). Modo `off` desliga (ex.: perfil que já usa cerco do `surround`). |
| Pressão | Score 0..1: `pressure = pressure * 0.97 + 0.3` a cada ataque, decai por tick. `combo` conta hits consecutivos com gap ≤ `attackIntervalTicks + 4`. |

Alcance usa distância **horizontal (XZ) ≤ 3.0** e limita o delta vertical a 2.5
(evita acertar alvo através de escada/andar). Combo guarda um registro por tick em
`getHistory()` (limitado a `maxHistory`, padrão 200) e `getState()` expõe cooldown,
strafe, pressão, combo, etc. O motor é determinístico (sem RNG), então entradas podem
ser reproduzidas em teste/simulador.

## Uso

```ts
const combo = new ComboEngine({ hitStyle: "auto", tapMode: "wtap" });

// em cada physicsTick, com o alvo já escolhido (e posição predita, se houver):
const a = combo.tick({
  self: {
    position: bot.entity.position,
    velocity: bot.entity.velocity,
    onGround: bot.entity.onGround,
    inWater: bot.entity.inWater,
    onLadder: bot.entity.onLadder,
  },
  target: target
    ? { position: target.position, health: target.health, hasLineOfSight: true }
    : null,
});

if (a.attack) bot.attack(target);
bot.setControlState("sprint", a.sprint);
bot.setControlState("jump", a.jump);
bot.setControlState("forward", a.forward);
bot.setControlState("back", a.backward);
bot.setControlState("left", a.strafe === "left");
bot.setControlState("right", a.strafe === "right");
if (a.aim) bot.look(a.aim.yaw, a.aim.pitch, true);
```

`computeAim(eye, point)` segue a convenção do `bot.lookAt` do Mineflayer
(`yaw = atan2(-dx, -dz)`, `pitch = atan2(dy, distXZ)`), então o `aim` pode ser
aplicado direto na rotação. Aplique `a.attack` **antes** de atualizar `sprint`: no
W-tap o ataque precisa sair com o sprint do tick anterior para manter o knockback;
o `sprint: false` do tick do hit é o "release" que será re-pressionado no próximo.

## Limites e decisões

- **Não** faz target selection, positioning/cerco, pathfinding, cura ou métricas de
  dano — módulos separados. Também não prevê a posição do alvo: quem integra pode
  passar a posição de `predict.ts` em `target.position`.
- Crit de pulo depende de física real do servidor (`onGround`, `velocity.y`). Em
  água/escada o crit é desabilitado e o motor cai para tap.
- O tick é a unidade de tempo; não há relógio interno. Chame exatamente 1 `tick()`
  por `physicsTick` (20 TPS) para a cadência de 10 ticks valer 0,5 s.
- `pressure` é heurística de cadência de ataque, não substitui métricas de hit rate.
- Sem jitter de aim: variação humana fica para a camada de rotação.
- `tick` pode ser informado; se omitido, o motor incrementa sozinho. Mudança de alvo
  não zera cooldown/combo; zere com `reset()` se a troca exigir um ciclo novo.
- **Sem espada / vida baixa não são entradas do motor** (`ComboSelf` não tem weapon
  nem health). O ataque continua saindo; a integração precisa gatear por arma
  equipada (`checkForWeapon`) e ceder prioridade para cura/recuo.
- **Timers por delta de tick:** `attackCooldown`, `jumpCooldown`, `ticksSinceJump`,
  `critWaitTicks`, strafe e o decay de `pressure` avançam por
  `tick - tickAnterior`, não por chamada. Um salto grande (lag) recupera o tempo
  correto sem burst; tick repetido/para trás conta como zero e os contadores são
  limitados a `Number.MAX_SAFE_INTEGER`.
- **Guards `Number.isFinite`:** config inválida (`NaN`/`Infinity`) cai no default;
  tick, posições, `health`, `velocity.y` e `eyeHeight` não-finitos degradam para
  idle/neutro, e `computeAim`/`horizontalDistance` nunca devolvem `NaN`.
- Em `hitStyle: "crit"`, se o bot já está no ar subindo (knockback/pulo ignorado) e
  o cooldown zerou, o motor dá um hit normal em vez de esperar a descida; crit só é
  planejado a partir do chão.

## Validação

`test/pvp/combo.test.ts` cobre ticks simulados com física de pulo:

- cadência exata (0, 10, 20, 30), W-tap/S-tap, sprint re-pressionado;
- crit: pula antes, ataca descendo, sem atacar no chão, cooldown de pulo ≥ 12;
- `auto` com crit a cada 3º hit; strafe alternando 12/12 e modo off;
- pressão/combo subindo em combate e decaindo sem alvo;
- histórico limitado a `maxHistory`, aim nas convenções do Mineflayer, LOS e delta
  vertical;
- edge cases: sem espada e vida baixa (motor agnóstico), alvo com 1 HP, alvo
  morto/despawn no meio do crit, respawn sem burst, lag/ticks perdidos, crit falhando
  em água/escada/sem janela de queda/pulo ignorado/alvo fugindo;
- robustez numérica: config `NaN`/`Infinity` cai no default, inputs não-finitos
  viram idle/neutro sem envenenar estado, timers por delta (tick repetido/para trás
  = 0) e `computeAim`/`horizontalDistance` finitos.

Rodar: `bun test test/pvp/combo.test.ts` (32 testes) e
`bunx tsc --noEmit` (o repo pode ter erros de outros donos em arquivos fora de
`src/pvp/combo.ts`/`test/pvp/combo.test.ts`; esses arquivos isolados compilam limpos).
