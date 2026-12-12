# Squad compartilhada — `src/behavior/squad.ts`

## Decisão

O estado de squad é um valor imutável (`SquadState`) e toda mudança passa por um
reducer puro (`reduceSquad`). Não há `bot`, timer, filesystem, Redis ou WS no
módulo: o mesmo código roda no Hive, no worker ou em teste, e o estado pode ser
serializado e reconstruído por replay.

## Modelo

| Campo | Papel |
|-------|-------|
| `leaderId` / `memberOrder` | Líder atual e ordem estável para foco/sucessão. |
| `members` | Vida, dano acumulado, último atacante, `alive` e `healing` por membro. |
| `target` | Alvo primário: id, posição, ameaça, quem selecionou e quando. |
| `focus` | Foco de fogo: alvo e no máximo `MAX_FOCUS_PER_TARGET` (3) ativos. |
| `siege` | Raio, centro do alvo e slots angulares (`angle`, `memberId`). |
| `regroup` | Ponto/razão de reunião; `null` quando a squad está engajada. |
| `revision` | Cresce uma vez por evento aplicado; no-ops não incrementam. |

`slot.angle` é local ao alvo (0 = frente) e não depende de yaw global. O módulo
de PvP traduz o ângulo para posição no mundo; assim a squad não duplica a
convenção de coordenadas do mineflayer.

## Eventos

- `target_set`: só é aceito quando `by` é o líder atual; sem `by`, vale como
  ordem do Hive/sistema. Com alvo novo, define alvo, foco (até 3 ativos) e
  assenta os ativos na ordem de `memberOrder`. Com o mesmo alvo, atualiza
  posição/ameaça; se houver slot vago (após morte/HEAL), reassenta o anel sem
  mover nada quando todos os ativos já têm assento. Com `targetId: null`, limpa
  combate. Um alvo novo encerra `regroup`.
- `member_damaged`: atualiza vida (usa `health` quando enviado; senão desconta
  `amount`), acumula dano e último atacante. Se o atacante é o alvo primário, a
  ameaça do alvo sobe pelo dano. Dano em membro morto/desconhecido é ignorado.
- `member_died`: marca morto, libera o slot, recompõe o foco com até 3 ativos
  (reserva assume) e, se era o líder, promove o próximo vivo da ordem (com
  wrap). O assento liberado só é preenchido no próximo `target_set` (DEC-26).
- `member_heal`: `healing: true` (padrão) tira o membro do foco/assento e deixa
  um reserva assumir o foco; `healing: false` devolve o membro ao pool ativo. O
  assento só é reposto no `target_set` seguinte (DEC-26).
- `regroup`: desengaja (limpa alvo, foco e assentos) e grava razão, ponto de
  reunião e timestamp. Um `target_set` posterior do líder reengaja.

O lote `applySquadEvents(state, events)` aplica eventos na ordem recebida e
serve de base para replay do bus.

## Adaptação para bus

Publicar `SquadEvent` (JSON) e manter `SquadState` no Hive é suficiente para o
caso single-host. Para multi-host, a mesma sequência de eventos pode ser
consumida por worker via IPC/WS/Redis; a ordenação/autoridade fica no Hive.
`revision` ajuda a detectar estado divergente. Nenhuma mudança é necessária no
módulo para trocar o transporte.

## Limites conhecidos

- Um alvo primário por squad; multi-alvo/ameaças secundárias ficam no
  `TargetSelector` de PvP.
- Não há eventos de entrada/saída de membro: o roster é definido em
  `createSquadState`. Reforços exigem recriar/estender o estado no Hive.
- A posição do alvo só muda em `target_set`; tracking contínuo deve emitir
  `target_set` novamente (mesmo id) ou evoluir para um evento próprio.
- Slots liberados por morte/HEAL só são preenchidos quando o PvP reemite
  `target_set` (mesmo id), conforme DEC-26. O reducer não inventa reposição
  sozinho no evento de morte/HEAL.
- A sucessão de líder considera vivos, inclusive quem está em HEAL; não há
  eleição por HP/role.
- Vida inicial é `null` (desconhecida) até o primeiro `member_damaged`.

## Validação

`bun test test/behavior/squad.test.ts` — 28 testes, cobrindo criação, alvo,
foco máximo de 3, autoridade do líder, dano, morte/sucessão, HEAL, reposição de
slot, regroup, imutabilidade, validação e replay em lote.
Typecheck estrito dos dois arquivos passa; erros legados do repo não são deste
módulo.
