# Pesquisa Técnica: PvP 1.8.9 com Mineflayer e `@nxg-org/mineflayer-custom-pvp`

> Documento de referência para a camada PvP (`src/pvp/` e `test/pvp/`).  
> Baseado em `docs/BRIEFING.md`, `docs/ARQUITETURA.md`, `research/reuse-map.md` e na inspeção da versão instalada de `@nxg-org/mineflayer-custom-pvp` (`1.7.6`) e `mineflayer` (`4.33.0`).  
> **Escopo:** pesquisa e especificação técnica (sem código de produção; testes apenas unitários/simulados/localhost).

---

## Sumário Rápido: Cobertura do `@nxg-org/mineflayer-custom-pvp` (1.8.9)

| Técnica | Suporte nativo em `custom-pvp` (1.7.6) | Observação crítica |
|---------|------------------------------------------|--------------------|
| Hit timing (~10 ticks / CPS) | Sim (`OldPVPTicks` + `options.cps`) | Em 1.8.9 (`doesntHaveOffHandSlot`), usa CPS (padrão `15`), não cooldown 1.9+. |
| W-tap | Sim (`tapConfig.mode: "wtap"`) | Alterna `forward`/`sprint` `false -> true` no mesmo tick do ataque. |
| S-tap | Parcial (`tapConfig.mode: "stap"`) | Entra em loop `while (botReach() < attackRange + 0.1)` segurando `back`; pode conflitar com strafe/cerco. |
| Sprint reset | Parcial (`tapConfig.mode: "sprintcancel"` é no-op) | `wtap` reseta sprint; `sprintcancel` cai no `default: break` em `swordpvp.js`. |
| Strafe | Sim (`strafeConfig.mode`: `intelligent` \| `circle` \| `random`) | `intelligent` para de strafar após `ticksSinceLastTargetHit > 40`. |
| Crit de pulo | Sim (`critConfig.mode`: `hop` \| `shorthop` \| `packet`) | `reaction` é desabilitado automaticamente em 1.8.9 por `getConfig(bot)`. |
| Rod (vara de pesca) | Não | Precisa de módulo próprio com `bot.equip`, `bot.activateItem()`, `bot.lookAt()` e troca rápida para espada. |
| Block-hit (espada) | Não | `shieldConfig` é para escudo (offhand 1.9+) e é desligado em 1.8.9; usar `bot.activateItem()` com espada. |
| Sopa (Soup PvP) | Não (já existe base em `events/health.ts`) | Precisa de pausa coordenada do `swordpvp`, `setQuickBarSlot`, `activateItem`, `dropBowl` e `refil`/`recraft`. |
| Knockback (controle/KB cancel) | Sim (`onHitConfig.kbCancel`: `jump` \| `jumpshift` \| `shift` \| `velocity`) | `velocity` altera velocidade local (risco de flag em anti-cheat); `jump`/`jumpshift` são legítimos. |
| Combo | Indireto (junção de reach, W-tap, strafe, predict) | Requer controle de espaçamento (`attackRange` vs `tooCloseRange`) e predição de movimento. |
| Cerco / Flanco | Não | Camada tática multi-bot (`src/pvp/` + `pathfinder` `GoalNearXZ`) antes de engajar `swordpvp`. |
| Foco de fogo | Não | Coordenação via Hive/Squad (`TargetSelector` compartilhado + prioridade de alvo). |
| Negação de reação | Não | Soma de cerco + quebra de sprint + pressão de KB + troca rápida contra fuga/cura. |

---

## 1. Hit Timing (~10 ticks / Invulnerability Frames)

### Mecânica (1.8.9)
- Ao sofrer dano no Minecraft 1.8.9, a entidade entra em **invulnerabilidade de dano** (`hurtResistantTime = 20`, metade efetiva = **10 ticks = 500 ms**).
- Durante esses 10 ticks, novos ataques só causam dano se o novo dano bruto for **estritamente maior** que o anterior (aplicando apenas a diferença). Ataques com a mesma espada são ignorados para dano e **não** renovam knockback completo.
- Jogadores humanos clicam em 10–16 CPS para garantir que o próximo hit registre no **primeiro tick útil** após o fim dos 10 ticks (absorvendo jitter de ping/TPS), enquanto bots podem escolher entre:
  1. **Janela de CPS alto (14–18 CPS)**: garante acerto no tick 10–11 mesmo com latência variável.
  2. **Janela sincronizada (~10 ticks)**: economiza pacotes `UseEntity`/swing e reduz risco de anti-cheat por CPS constante, usando `ticksSinceLastTargetHit` ou `entityHurt`.

### Como implementar (`mineflayer` / `custom-pvp`)
- No `SwordPvp` (`sworddata.js` / `swordpvp.js`):
  - Em 1.8.9 (`bot.supportFeature("doesntHaveOffHandSlot")`), `meleeAttackRate` instancia `OldPVPTicks(bot, options.cps ?? 15)`.
  - `OldPVPTicks.getTicks()` calcula `ticksBetweenAttacks = 20 / cps` com variância de `±10%` e probabilidade `cps / 20`.
  - `SwordPvp` decrementa `ticksToNextAttack` a cada `physicsTick`; quando `<= -1`, executa `attemptAttack("normal")`.
  - Para timing estrito de ~10 ticks sem spam de pacotes (opcional via wrapper ou ajuste de CPS): monitorar `bot.on("entityHurt", entity => ...)` ou `bot.swordpvp.ticksSinceLastTargetHit` e só liberar ataque/swing quando `ticksSinceLastTargetHit >= 9` (compensando RTT/2) ou manter `cps` entre `12` e `16` com jitter.

### Parâmetros
- `bot.swordpvp.options.cps`: `12–18` (padrão `15`; Mush tolera bem `14–17` com variância natural; evitar `>= 20` constante).
- `genericConfig.attackRange`: `2.9–3.0` blocos (reach vanilla 1.8.9 é `3.0` blocos da hitbox).
- `genericConfig.missChancePerTick`: `0.02–0.05` para simular erro humano e reduzir detecção de killaura.

### Como testar
- Teste unitário/simulado de `physicsTick`: emitir `entityHurt` no alvo no tick `T` e verificar que ataques efetivos com dano completo ocorrem em `T + 10` (ou dentro da janela `[T + 9, T + 11]` considerando compensação de ping).
- Em servidor local (Paper/Spigot 1.8.9), medir `hits_landed / swings` e intervalo médio entre eventos `entityHurt` do alvo.

---

## 2. W-tap e S-tap

### Mecânica (1.8.9)
- No Minecraft 1.8.9, o **primeiro hit enquanto você está sprintando** aplica **knockback extra** (Sprint Knockback / W-tap bonus) além do KB base.
- Enquanto você continua segurando `W` + `sprint` sem soltar após o hit, o servidor **não** reseta o estado de "primeiro hit de sprint", reduzindo o KB aplicado nos hits seguintes.
- **W-tap**: soltar `forward` (e `sprint`) por 1–2 ticks logo após/no momento do hit e pressionar novamente, reiniciando o estado de sprint para o próximo hit (~10 ticks depois).
- **S-tap**: pressionar `back` (`S`) brevemente após o hit em vez de só soltar `W`. Além de resetar o sprint, recua 0.2–0.4 blocos para manter o alvo na borda do seu `attackRange` (~2.8–3.0 blocos), evitando que o alvo entre no seu alcance ou atravesse sua hitbox.

### Como implementar (`mineflayer` / `custom-pvp`)
- `bot.swordpvp.options.tapConfig`:
  - `enabled: true`
  - `mode: "wtap" | "stap"`
  - `delay: number` (definido no tipo `TapConfig`, embora em `swordpvp.js:530-578` `wtap` execute no mesmo tick sem aguardar `delay`).
- **Comportamento real em `custom-pvp` (`1.7.6`)**:
  - `"wtap"`: chama `setControlState("forward", false); setControlState("sprint", false); setControlState("forward", true); setControlState("sprint", true);` quando `bot.entity.onGround` no tick de ataque.
  - `"stap"`: desativa `forward`/`sprint`, ativa `back` e espera tick a tick até `botReach() >= attackRange + 0.1` ou o alvo parar de avançar (`movingAt`).
- **Nota de implementação**: para S-tap mais seguro contra queda no void/parede, adicionar checagem de bloco atrás (`bot.blockAt`) e limitar duração máxima do `back` (ex.: `2–4 ticks`) antes de delegar ao `tapConfig`.

### Parâmetros
- `tapConfig.mode`: `"wtap"` para pressão contínua/agressiva; `"stap"` para 1v1 de troca franca onde manter distância `2.7–3.0` é prioritário.
- Duração de soltura (se customizado fora do `swordpvp`): `1–2 ticks` (50–100 ms) para W-tap; `2–3 ticks` para S-tap.
- `genericConfig.tooCloseRange`: `2.3–2.5` (complementa o S-tap impedindo aproximação excessiva).

### Como testar
- Simulador de ticks com mock de `bot.setControlState`: validar sequência `forward: false, sprint: false -> forward: true, sprint: true` disparada no tick do ataque (`attackedTarget`).
- Em arena local: comparar distância de knockback recebida pelo boneco/alvo com `tapConfig.enabled: false` vs `mode: "wtap"` (esperar aumento consistente de deslocamento horizontal por hit).

---

## 3. Sprint Reset

### Mecânica (1.8.9)
- **Sprint reset** é o conceito geral (do qual W-tap, S-tap, block-hit e shift-tap são técnicas específicas) de enviar ao servidor uma transição `STOP_SPRINTING` -> `START_SPRINTING` (ou perda momentânea de sprint) entre hits consecutivos.
- Sem sprint reset, após o primeiro hit o servidor trata ataques subsequentes como hits sem bônus de sprint (`knockback` menor), facilitando que o oponente tradeie de volta.

### Como implementar (`mineflayer` / `custom-pvp`)
- **Atenção ao bug/omissão na lib (`1.7.6`)**: em `swordconfigs.d.ts`, `TapConfig.mode` aceita `"wtap" | "stap" | "sprintcancel"`, porém em `swordpvp.js:529-581` apenas `"wtap"` e `"stap"` possuem `case`; `"sprintcancel"` cai no `default: break` (não faz nada).
- **Formas funcionais em 1.8.9**:
  1. Usar `tapConfig.mode: "wtap"` (reseta `forward` + `sprint` no tick do hit).
  2. Reset explícito via `bot.setControlState("sprint", false)` por 1 tick após `attackedTarget` e `bot.setControlState("sprint", true)` no tick seguinte (ou pacote `entity_action` via `bot._client.write` apenas se necessário — preferir `setControlState` para manter física/anti-cheat consistentes).
  3. Block-hit / troca rápida de item (ver seção 7) também interrompe sprint naturalmente.

### Parâmetros
- Janela entre `STOP_SPRINTING` e `START_SPRINTING`: `1–2 ticks` (50–100 ms).
- Não resetar sprint quando `bot.food <= 6` (não pode sprintar) ou quando perseguindo alvo fora do `attackRange` (`botReach() > 3.2`).

### Como testar
- Teste unitário espionando chamadas a `bot.setControlState("sprint", ...)` após evento `attackedTarget`: confirmar transição `false` seguida de `true` antes do próximo hit (~10 ticks).
- Verificar que `tapConfig.mode: "sprintcancel"` **não** deve ser usado diretamente sem wrapper próprio, pois é no-op na `1.7.6`.

---

## 4. Strafe

### Mecânica (1.8.9)
- Mover-se lateralmente (`left` / `right`) mantendo sprint e mira no alvo.
- Objetivos em 1.8.9:
  1. Sair do cone de mira do oponente (forçar o oponente a girar o yaw constantemente).
  2. Reduzir a chance de o oponente acertar o primeiro hit e facilitar **combos** angulares.
  3. Em grupo, evitar que bots fiquem na mesma linha de visão/colisão.

### Como implementar (`mineflayer` / `custom-pvp`)
- `bot.swordpvp.options.strafeConfig`:
  - `enabled: true`
  - `mode: { mode: "circle" | "random" | "intelligent", maxOffset?: number }`
- Comportamento em `swordpvp.js:438-515`:
  - Só ativa se `Math.abs(targetYawToBot - target.yaw) < (maxOffset ?? Math.PI / 3)` (ou seja, quando o alvo está olhando na direção do bot).
  - `"circle"`: orbita continuamente para o lado oposto à mira do alvo (`diff < 0 ? "right" : "left"`).
  - `"random"`: alterna `left`/`right` a cada `5–24` ticks (`Math.floor(Math.random() * 20) + 5`).
  - `"intelligent"`: igual ao `"random"`, mas desliga o strafe se `ticksSinceLastTargetHit > 40` (2 s sem acertar o alvo, indicando perseguição).
- Para rotação acompanhando o strafe: `rotateConfig: { enabled: true, smooth: true, mode: "legit", lookAtHidden: false }`.

### Parâmetros
- `strafeConfig.mode.mode`: `"intelligent"` (padrão recomendado para 1v1) ou `"circle"` (quando flanqueando).
- `strafeConfig.mode.maxOffset`: `Math.PI / 3` (60°) a `Math.PI / 2` (90°).
- `rotateConfig.smooth`: `true` + `bot.physics.yawSpeed` variado por bot para evitar detecção de aimbot/scaffold.

### Como testar
- Simulação de `physicsTick` com alvo parado olhando para o bot (`diff ≈ 0`): validar ativação de `left` ou `right` quando `distance <= attackRange + 3`.
- Validar que quando o alvo olha para longe (`|diff| > maxOffset`), o bot desliga `left`/`right` e fecha distância em linha reta.

---

## 5. Crit de Pulo (Jump Criticals)

### Mecânica (1.8.9)
- Um **acerto crítico** no Minecraft 1.8.9 causa **1.5x (150%) do dano base** da arma (antes de encantamentos/armadura).
- Condições exatas no servidor 1.8.9 para crit:
  1. Atacante está **caindo** (`fallDistance > 0`, `velocity.y < 0`, `!onGround`).
  2. Não está em água, lava, escada, teia ou montado.
  3. Não está com efeito de cegueira (`Blindness`).
  4. **Não está sprintando** no momento exato do hit (em 1.8.9 vanilla, hit enquanto sprinta prioriza sprint-KB em vez de crit; por isso `swordpvp.js:207-208` faz `if (velocity.y <= -0.25) setControlState("sprint", false)`).
- **Trade-off**: pular reduz seu controle horizontal e facilita ser combado (você toma mais knockback no ar!). Por isso, crit de pulo deve ser usado quando você já tem vantagem de HP/combo, contra alvo de costas, ou em foco de fogo (quando outro bot segura o agro).

### Como implementar (`mineflayer` / `custom-pvp`)
- `bot.swordpvp.options.critConfig`:
  - `enabled: true`
  - `mode: "hop" | "shorthop" | "packet"`
  - `attemptRange: 2.0` (ou `2.5`)
  - `reaction: { enabled: false }` (em 1.8.9, `getConfig(bot)` já força `reaction.enabled = false`).
- **Modos em `swordpvp.js:341-402`**:
  - `"hop"`: pula (`setControlState("jump", true/false)`) quando `ticksToNextAttack === 8` (ou primeiro hit) dentro de `attemptRange`, acertando na descida. **Recomendado para Mush (legítimo).**
  - `"shorthop"`: altera `entity.position.y += 0.25` diretamente — **não usar** em servidor com anti-cheat (movimento inválido).
  - `"packet"`: envia pacotes falsos de `position` (`+0.1625`, `+0.11`, etc.) — **não usar** no Mush (detectado por NCP/Grim/anti-cheat).

### Parâmetros
- `critConfig.mode`: `"hop"` (único seguro contra anti-cheat).
- `critConfig.attemptRange`: `2.0–2.5` blocos.
- Regra tática recomendada (camada `src/pvp/`): habilitar `critConfig.enabled = true` apenas quando `bot.health > 14` e (`targetIsFleeing` ou `alliesAttackingTarget >= 2` ou `targetLookingAway`), desabilitando durante troca franca para não perder chão.

### Como testar
- Teste unitário: verificar que `critConfig.mode` nunca é `"packet"` ou `"shorthop"` na config de produção, e que `sprint` é desativado quando `velocity.y <= -0.25` antes do ataque.
- Em servidor local: checar presença de partículas de crítico (`crit` / `entity_status` ou dano 1.5x no log) ao usar `"hop"`.

---

## 6. Rod (Vara de Pesca / Fishing Rod)

### Mecânica (1.8.9)
- Na 1.8.9, o anzol (`fishing_rod`) causa **0 de dano**, mas aplica **knockback** e **tick de invulnerabilidade visual/hitstun** sem bloquear a espada se usado antes do engajamento ou no meio do espaçamento (3.5–7 blocos).
- Efeitos táticos do rod:
  1. **Cancelar o sprint do oponente** e parar o avanço dele antes que ele alcance `3.0` blocos.
  2. **Iniciar combo**: acertar o rod a ~4–5 blocos empurra/trava o alvo, permitindo que o bot entre em `3.0` blocos já com o primeiro hit garantido.
  3. **Interromper fuga/cura**: atrasar jogador correndo.

### Como implementar (`mineflayer` / `custom-pvp`)
- `@nxg-org/mineflayer-custom-pvp` **não** implementa `fishing_rod` (nem no `swordpvp`, nem no `bowpvp`).
- Implementação recomendada em módulo próprio (`src/pvp/rod.ts`):
  1. Localizar `fishing_rod` na hotbar (`slots 36..44`) via `bot.inventory`.
  2. Verificar pré-condições: distância ao alvo entre `3.5` e `7.5` blocos, linha de visão livre, cooldown próprio de rod (ex.: `600–1200 ms`), bot não está curando/sopa.
  3. Calcular ponto de mira com predição linear simples: `aimPos = target.position.offset(0, target.height * 0.65, 0).plus(target.velocity.scaled(leadTicks))` + compensação leve de gravidade (`+0.03 * dist^2`).
  4. Pausar temporariamente ataque de espada (ou trocar slot: `bot.setQuickBarSlot(rodSlot)`), chamar `await bot.lookAt(aimPos, true)`, chamar `bot.activateItem()` (lança o anzol).
  5. Aguardar colisão/tempo curto (`4–8 ticks` ou detectar entidade `fishing_bobber` próxima ao alvo) e recolher/trocar imediatamente para o slot da espada (`bot.setQuickBarSlot(swordSlot)`), o que cancela o anzol sem puxar o alvo para cima de você.

### Parâmetros
- Distância ideal de disparo: `3.6–6.5` blocos (nunca usar dentro de `< 3.0` blocos em troca franca para não perder ticks de espada).
- Cooldown entre rods: `800–1500 ms` (16–30 ticks).
- Tempo máximo no slot da vara antes de voltar à espada: `150–300 ms` (3–6 ticks).

### Como testar
- Teste unitário com mock de `Bot`: verificar sequência `setQuickBarSlot(rodSlot)` -> `lookAt` -> `activateItem` -> retorno garantido para `swordSlot` mesmo se o alvo sair de alcance ou morrer (`finally`).
- Verificar que nunca dispara rod quando `distance < 3.2` ou durante estado `HEAL`.

---

## 7. Block-Hit (Bloqueio com Espada 1.8.9)

### Mecânica (1.8.9)
- Na 1.8.9, segurar clique direito com a espada reduz o dano recebido em **50%** (e reduz velocidade de movimento para ~`0.2x` enquanto bloqueia).
- **Block-hit** é clicar direito por **1–3 ticks** logo após acertar um hit (durante os 10 ticks de invulnerabilidade do alvo ou exatamente quando o oponente vai contra-atacar), soltando antes do seu próximo hit.
- Benefícios:
  1. Mitiga 50% do dano em trocas fechadas (trade/tunnel/canto).
  2. Reseta o sprint (efeito equivalente ao W-tap).
  3. Reduz momentaneamente sua velocidade para não ultrapassar o alvo no combo.

### Como implementar (`mineflayer` / `custom-pvp`)
- **Importante**: `custom-pvp` possui `shieldConfig` e `toggleShield()`, mas `getConfig(bot)` desativa ambos em 1.8.9 porque não há offhand (`doesntHaveOffHandSlot`). Portanto, block-hit em 1.8.9 **deve** ser implementado fora do `shieldConfig`.
- Implementação via `mineflayer` (`src/pvp/blockhit.ts`):
  1. Escutar evento `bot.swordpvp.on("attackedTarget", ...)` ou checar `bot.swordpvp.ticksSinceLastHurt` / proximidade de contra-ataque (`targetReach() <= 3.1` e `lookingAt(target, bot.entity)`).
  2. Segurando espada no slot ativo: chamar `bot.activateItem()` (em 1.8.9 envia pacote de uso/bloqueio com a espada na mão principal).
  3. Aguardar `1–2 ticks` (`await bot.waitForTicks(2)` ou timer de `50–100 ms`).
  4. Chamar `bot.deactivateItem()` antes do próximo ataque.
- **Cuidado**: nunca manter `activateItem()` ativo enquanto persegue alvo longe (`distance > 3.2`), pois trava a velocidade de corrida.

### Parâmetros
- Duração do bloqueio: `1–2 ticks` (50–100 ms).
- Cooldown mínimo entre block-hits: `8–10 ticks` (para não reduzir DPS nem parecer macro fixo).
- Condição de ativação: `botReach() <= 3.1` e (`bot.health < 14` ou troca simultânea detectada).

### Como testar
- Teste unitário: simular `attackedTarget` com inimigo em alcance `<= 3.1`, confirmar `activateItem()` -> `waitForTicks(1..2)` -> `deactivateItem()`, e garantir `deactivateItem()` no `cleanup`/`stop()` para o bot não ficar travado bloqueando.

---

## 8. Sopa (Soup PvP / Refill / Recraft)

### Mecânica (1.8.9 / Mush)
- No Mush (Soup PvP), consumir `mushroom_stew` (clique direito) cura instantaneamente **3.5 corações (7.0 HP)** (ou preenche fome se HP estiver cheio) e transforma o item em `bowl` (tigela vazia).
- Em combate intenso, tomar sopa precisa ser **rápido (quick-drop)** para não ficar sem espada na mão e não encher a hotbar de tigelas vazias.
- Quando a hotbar acaba, é necessário fazer **refil** (mover sopas do inventário interno para a hotbar) e **recraft** (craftar mais sopas com `bowl` + `red_mushroom`/`brown_mushroom` ou `cocoa_beans`/`cactus` conforme o kit).

### Como implementar (`mineflayer` / `custom-pvp`)
- O repo já tem base em `events/health.ts`, `utils/dropBowl.ts`, `utils/refil.ts`, `utils/recraft.ts`.
- **Problemas atuais em `events/health.ts` a corrigir na evolução**:
  1. `let refilling = false` é variável global do módulo (quebra com múltiplos bots se compartilhado).
  2. `bot.inventory.slots.filter(slot => slot?.slot > 36)` pula o **slot 36 (hotbar slot 0)** — tudo bem se slot 0 for espada, mas deve checar `slot >= 36 && slot <= 44`.
  3. Usa `setTimeout(400)` + `setTimeout(200)` (600 ms total sem espada!) em paralelo com `swordpvp` rodando, o que faz `swordpvp` tentar bater com a tigela ou trocar de volta antes da sopa ser consumida.
- **Implementação correta**:
  1. Estado por bot (`isHealing` / `isRefilling`).
  2. Antes de tomar sopa: sinalizar pausa ao `swordpvp` (ou `bot.swordpvp.stop()` / lock de slot) por `1–2 ticks`.
  3. `bot.setQuickBarSlot(soupSlot - 36)` -> `bot.activateItem()` -> aguardar `1–2 ticks` (no Soup PvP a cura é instantânea no pacote `use_item`) -> `bot.tossStack` / `dropBowl` (ou deixar acumular para recraft se tiver cogumelo!) -> `bot.setQuickBarSlot(swordSlot)` -> retomar `swordpvp.attack(target)`.
  4. Se não houver sopa na hotbar: transicionar FSM para `REFILL` / `RETREAT` (recuar enquanto abre inventário, pois abrir inventário/mover itens reduz movimento e impede ataque).

### Parâmetros
- Threshold de sopa normal: `bot.health <= 13.0` (6.5 corações; evita desperdiçar sopa quando `16.5` porque `13 + 7 = 20 HP` cheio — nota: `events/health.ts` usa `< 16.5`, o que desperdiça metade da cura; ajustar para `<= 13.5` em PvP ou `<= 15.0` sob foco pesado).
- Threshold de recuo para `REFILL`: `soupsInHotbar === 0` e `bot.health < 14`.
- Tempo de quick-soup (troca -> usa -> dropa/volta espada): `2–3 ticks` (100–150 ms).

### Como testar
- Teste unitário do gerenciador de sopa: simular `health` caindo para `12`, verificar seleção do slot de `mushroom_stew`, chamada de `activateItem()`, retorno ao slot `0` (espada) e disparo de `REFILL` quando não há sopas na hotbar.
- Garantir que `refilling` é isolado por instância de bot (dois bots em paralelo não bloqueiam um ao outro).

---

## 9. Knockback (Mecânica, Cálculo e Redução/Controle)

### Mecânica (1.8.9)
- Ao receber um hit no 1.8.9:
  - O servidor calcula o vetor horizontal `(dx, dz)` do atacante para a vítima, normaliza e aplica impulso base (`~0.4` blocos/tick horizontal e `~0.36–0.4` vertical).
  - Se o atacante estiver sprintando ou com encantamento *Knockback I/II*, o impulso horizontal é multiplicado.
  - Se a vítima estiver **no ar**, o atrito horizontal é muito menor (fator `0.91` no ar vs `0.546` no chão), fazendo a vítima voar muito mais longe e facilitando ser **juggled** (mantida no ar em combo).
- **Redução legítima de KB (anti-KB humano)**:
  - **Jump reset**: pular no mesmo tick em que recebe o hit (ou logo antes) pode cancelar parte do vetor vertical/horizontal dependendo da janela de `entity_velocity` + física de solo.
  - **Shift/Sneak ou W-forward**: manter `forward` + `sprint` pressionados contra o atacante reduz a perda de momento.
  - **Nunca alterar `bot.entity.velocity` diretamente** em servidor com anti-cheat (o modo `kbCancel.mode: "velocity"` do `custom-pvp` modifica velocidade client-side, causando dessincronização/kick por Velocity).

### Como implementar (`mineflayer` / `custom-pvp`)
- `bot.swordpvp.options.onHitConfig`:
  - `enabled: true`
  - `mode: "backoff"` (recua por `tickCount` ticks após ser acertado, padrão `5`, para resetar alcance)
  - `kbCancel`:
    - `enabled: true`, `mode: "jump"` (pula para frente se o atacante estiver olhando para o bot) ou `mode: "jumpshift"` / `"shift"` (`delay: 3–5` ticks).
    - **Proibido em produção**: `mode: "velocity"` (alteração direta de `velocity` gera flag de anti-cheat).
- Escutar `bot._client.on("entity_velocity", ...)` apenas para **telemetria/predição** (saber que o bot levou KB e ajustar `doMove`).

### Parâmetros
- `onHitConfig.tickCount`: `3–5` ticks de `backoff` ao tomar hit.
- `kbCancel.mode`: `"jump"` (mais agressivo) ou `"shift"` com `delay: 3` (mais seguro perto de bordas/void).
- Em borda de void (checar blocos abaixo atrás do bot): desabilitar `backoff` e `jump`, forçar `forward` + `strafe` perpendicular à borda.

### Como testar
- Teste unitário de `hurtUpdate`: simular queda de `bot.health` + pacote `entity_velocity` e verificar que com `mode: "jump"` o bot aciona `forward/sprint/jump` e **não** muta `bot.entity.velocity` diretamente.

---

## 10. Combo

### Mecânica (1.8.9)
- **Combo** ocorre quando um jogador acerta hits consecutivos (~a cada 10 ticks) mantendo o oponente **fora do alcance de contra-ataque** (`> 3.0` blocos da cabeça do oponente até a hitbox do bot, mas `<= 3.0` blocos da cabeça do bot até a hitbox do oponente — vantagem de ângulo/elevação/espaçamento).
- Fatores que sustentam um combo em 1.8.9:
  1. **First hit**: quem acerta primeiro empurra o alvo para trás.
  2. **W-tap / S-tap**: mantém o alvo a `2.6–2.95` blocos (nunca colado em `< 2.0`, onde os dois se acertam).
  3. **Strafe**: impede o alvo de alinhar a mira durante o knockback.
  4. **No-jump em troca**: ficar no chão dá maior controle de distância e menor KB recebido.
  5. **Low-ground advantage**: estar ligeiramente abaixo do alvo (ou mantê-lo no ar) dá vantagem geométrica de reach (a distância do olho do atacante até o ponto mais próximo da hitbox do alvo é menor que o inverso).

### Como implementar (`mineflayer` / `custom-pvp`)
- Configuração combinada no `bot.swordpvp.options`:
  - `genericConfig: { attackRange: 3.0, tooCloseRange: 2.5, enemyReach: 3.0 }`
  - `tapConfig: { enabled: true, mode: "wtap", delay: 0 }`
  - `strafeConfig: { enabled: true, mode: { mode: "intelligent", maxOffset: Math.PI / 2 } }`
  - `followConfig: { mode: "standard", distance: 2.8, predict: true, predictTicks: 2 }`
  - `critConfig`: desligado durante combo no chão se `bot.health <= 14`, ou `mode: "hop"` apenas quando alvo está de costas.
- Métrica de combo na camada `src/pvp/`: contar hits seguidos (`comboCount`) via `attackedTarget` sem sofrer `entityHurt` do alvo; se `comboCount >= 2`, manter `wtap` + `strafe` e evitar `jump`.

### Parâmetros
- `tooCloseRange`: `2.4–2.6` (essencial para não "entrar dentro" do oponente e quebrar o combo).
- `followConfig.distance`: `2.7–2.9`.
- `followConfig.predictTicks`: `2–3` ticks (ajustar proporcionalmente ao ping: `Math.round(pingMs / 50)`).

### Como testar
- Simulador de duelo 1v1: medir `maxCombo` e `avgCombo` em 20 trocas; validar que `tooCloseRange` impede aproximação `< 2.4` blocos enquanto o alvo está em hitstun.

---

## 11. Cerco / Flanco (Multi-Bot)

### Mecânica (Tática de Grupo)
- Em 1vN, se todos os bots correrem em linha reta para o alvo (`GoalFollow` ou `swordpvp` puro):
  1. Os bots colidem entre si e empurram uns aos outros para fora do reach.
  2. Todos ficam na frente do campo de visão do alvo, permitindo que o alvo dê **sweep/trade** ou fuja para trás.
- **Cerco em anel**: distribuir $N$ bots em **slots angulares** ao redor do alvo a um raio de `2.5–3.2` blocos:
  - **Frente (0°)**: bloqueia a rota de fuga e mantém agro frontal.
  - **Flancos (±90°)**: fecham as laterais e forçam rotação extrema do alvo.
  - **Costas (180°)**: aplica dano livre e empurra o alvo **de volta** para os aliados da frente.

### Como implementar (`mineflayer` / `custom-pvp`)
- `custom-pvp` não coordena múltiplos bots. Implementar em `src/pvp/positioning.ts` (ou `src/behavior/squad.ts`):
  1. O **Hive / Squad Coordinator** atribui a cada bot engajado um `slotIndex` de `0..N-1` para o `targetId`.
  2. Ângulo do slot: $\theta_i = \text{target.yaw} + \frac{2\pi \cdot i}{N}$ (com `i = 0` à frente do alvo para cortar fuga).
  3. Posição desejada: `slotPos = target.position.offset(Math.sin(-θ) * R, 0, Math.cos(-θ) * R)`, onde `R ≈ 2.6–3.0`.
  4. Se a distância do bot até seu `slotPos` for `> 1.5` blocos, usar `mineflayer-pathfinder` (`goals.GoalNearXZ(slotPos.x, slotPos.z, 1)`) **sem** rodar `swordpvp.doMove()` ao mesmo tempo (evitar disputa de `setControlState`).
  5. Ao entrar no `attackRange` (`<= 3.1`) perto do ângulo do seu slot, parar `pathfinder` (`bot.pathfinder.stop()`) e ativar `bot.swordpvp.attack(target)` com vetor de separação leve entre aliados próximos (`distAlly < 1.0`).

### Parâmetros
- Raio do anel `R`: `2.6–3.0` blocos (máximo `3.5` durante aproximação).
- Máximo de bots simultâneos no anel interno (`R <= 3.0`): `3–4` bots por alvo (bots excedentes ficam em anel externo `R = 4.5–5.5` prontos para substituir quem recuar para `HEAL` ou interceptar fuga).
- Taxa de recálculo de slot: a cada `4–5 ticks` (200–250 ms) para não sobrecarregar o pathfinder.

### Como testar
- Teste unitário puro de geometria (`Vec3`): dado `targetPos`, `targetYaw` e `N = 4` bots, verificar que os 4 slots gerados têm distância `R` do alvo, separação angular de `90°` e distância mínima entre slots `> 3.5` blocos.
- Teste de integração simulado: garantir que `pathfinder` e `swordpvp` nunca chamam `setControlState` simultaneamente para o mesmo bot.

---

## 12. Foco de Fogo (Focus Fire)

### Mecânica (Tática de Grupo)
- Dividir dano entre vários inimigos reduz drasticamente a eficiência porque cada inimigo sobrevive para tomar sopa/curar.
- **Foco de fogo** concentra **2–3 bots** no **mesmo alvo prioritário** até eliminá-lo, enquanto outros bots (se houver) seguram ou distraem o restante.
- Critérios de seleção de alvo (`TargetSelector`):
  1. **Menor vida / sem armadura** (menor TTK).
  2. **Ameaça imediata** (quem está batendo no líder ou em aliado com pouca vida).
  3. **Isolamento** (inimigo afastado do time dele).
  4. **Inimigo fugindo / recarregando** (tentando fazer `refill` ou tomar sopa).

### Como implementar (`mineflayer` / `custom-pvp`)
- Implementar `TargetSelector` (`src/pvp/target-selector.ts`) rodando no Hive (para coordenação global) com fallback local no bot:
  - Função de score por candidato:
    `score = wDist * (1 / dist) + wHealth * (20 - estHealth) + wThreat * damageToLeaderOrSelf + wIsolated * isolationScore - wCrowded * Math.max(0, assignedBots - 3)`
  - O termo `- wCrowded` evita que 10 bots tentem bater no mesmo jogador (o que causa colisão e desperdício de ticks de invulnerabilidade — lembrar que o alvo só toma 1 hit a cada 10 ticks no total!).
  - **Escalonamento de hits no foco**: com 2–3 bots no mesmo alvo, apenas 1 hit registra a cada 10 ticks, mas ataques contínuos de ângulos opostos garantem hit no tick exato `T + 10` e mantêm o alvo preso no lugar (knockback cruzado).
  - Publicar `squadTarget` via IPC/Redis para os workers; cada bot chama `bot.swordpvp.attack(targetEntity)` quando o alvo entra no alcance.

### Parâmetros
- Cap de bots por alvo: `2–3` bots em combate corpo a corpo (`maxAttackersPerTarget = 3`).
- Stickiness (histerese de troca de alvo): só trocar de alvo se o novo alvo tiver score `>= 1.25x` maior que o atual ou se o atual morrer/fugir `> 12` blocos (evita ping-pong de alvo).
- Janela de memória de ameaça: `5–8 s` após o último dano causado ao líder/aliado.

### Como testar
- Teste unitário de `TargetSelector`:
  1. Dado 2 inimigos (um com `HP = 6` a `4m`, outro com `HP = 20` a `3m`), validar seleção do alvo de `HP = 6`.
  2. Dado 6 bots e 2 inimigos, validar distribuição equilibrada (`3` bots no alvo A, `3` bots no alvo B) respeitando `maxAttackersPerTarget = 3`.
  3. Validar histerese (não trocar de alvo por oscilação de `0.2` blocos de distância).

---

## 13. Negação de Reação ("Sem Reação")

### Mecânica (Tática Combinada)
- Deixar o oponente "sem reação" significa eliminar todas as saídas dele simultaneamente:
  1. **Negar espaço**: cerco em anel (frente bloqueia fuga, costas empurra de volta).
  2. **Quebrar sprint / velocidade**: hits constantes de lados alternados + rod se tentar abrir distância, impedindo que ele ganhe velocidade de fuga.
  3. **Negar cura (anti-sopa / anti-refill)**: pressão contínua (~10 ticks por hit + críticos de pulo pelos flancos) força o alvo a gastar sopas em pânico e impede que ele pare para abrir o inventário (`refill`).
  4. **Controle ambiental**: empurrar o alvo contra paredes, cantos ou borda de void usando o ângulo do hit (W-tap direcionado).
  5. **Troca instantânea em fuga**: se o alvo conseguir quebrar o cerco e correr, o bot da frente usa sprint puro (sem strafe/crit) ou rod para travá-lo, ou o squad troca imediatamente para o próximo alvo vulnerável.

### Como implementar (`mineflayer` / `custom-pvp`)
- Camada de orquestração (`src/pvp/pressure.ts` + FSM `ENGAGE` / `SURROUND`):
  1. **Detectar tentativa de fuga**: `movingAway(target, bot)` (`velocity` do alvo apontando para fora do centro do cerco e distância aumentando) -> desligar `strafe` e `crit` nos bots perseguidores, ativar `sprint` contínuo + disparo de `rod` (`src/pvp/rod.ts`) para cancelar o sprint do alvo.
  2. **Detectar alvo vulnerável/curando**: se o alvo trocar para item não-arma (`entityWeapon(target)` não é espada) ou ficar lento/parado -> ativar `critConfig.enabled = true` (`mode: "hop"`) nos bots de flanco/costas para maximizar DPS e punir a janela de cura.
  3. **Empurrar para parede/void**: ao calcular slots do cerco, priorizar o slot oposto à parede/void mais próxima para que o vetor de knockback empurre o alvo contra o obstáculo.
  4. **Rotação de pressão**: quando um bot do cerco cai para `HEAL` (`health <= 13.5`), ele recua para o anel externo enquanto um bot reserva do anel externo assume o slot vazio, mantendo pressão constante de `2–3` atacantes.

### Parâmetros
- Distância de gatilho de perseguição/rod: `targetMovingAway && distance > 3.2 && distance < 7.0`.
- Multiplicador de agressividade (habilitar `hop` crit nos flancos): `alliesInRange >= 2` e `targetFacingAway || targetNotHoldingSword`.
- Raio de busca de obstáculo/parede para direcionar KB: `6` blocos.

### Como testar
- Teste de máquina de estados / comportamento simulado:
  1. Simular alvo virando de costas e acelerando (`movingAway = true`): verificar que perseguidores desligam `strafe`/`crit` e disparam `rod` quando `distance` passa de `3.5`.
  2. Simular alvo segurando `mushroom_stew` (não-espada): verificar habilitação de `critConfig.mode = "hop"` no bot de flanco.
  3. Simular 1 de 3 bots entrando em `HEAL`: verificar que bot reserva assume o slot de cerco em `<= 5 ticks` sem deixar o alvo escapar.
