# Wave 4 — Validação do Shard de Proxies (`shardProxies`)

## Escopo

Validação da função `shardProxies(proxies, shardIndex, shardCount)` em `src/core/proxy-file.ts` e da invariante de zero colisão quando combinada com `StickyProxyAssigner` (`src/core/proxy-file.ts`) e `ProxyPool` (`src/net/proxy-pool.ts`).

Arquivos adicionados:
- `test/net/proxy-shard.test.ts` — suíte de testes de disjunção, cobertura, índices inválidos e zero colisão multi-worker.
- `research/infra-proxy-shard.md` — este relatório.

Nenhum arquivo de `index.ts` ou `bot-create.ts` foi alterado.

---

## Comportamento Verificado

### 1. Disjunção e Cobertura (`shardProxies`)
- Para qualquer `shardCount >= 1` (testado com `1, 2, 3, 5, 7, 10, 52, 60` sobre 52 proxies):
  - A interseção par-a-par entre shards `0 .. shardCount - 1` é sempre vazia (`∅`).
  - A união de todos os shards `0 .. shardCount - 1` cobre 100% da lista original sem duplicatas.

### 2. Índices Inválidos e Casos de Borda
- `shardCount <= 1` (`1`, `0`, `-3`): retorna cópia rasa completa `[...proxies]`.
- `shardIndex < 0` (ex.: `-1`, `-4`): faz wrap modular positivo `((Math.trunc(shardIndex) % count) + count) % count` sem lançar exceção (equivale a `count - 1`, `count - (4 % count)`).
- `shardIndex >= shardCount`: faz wrap modular para `0 .. count - 1`.
- Índices/contagens fracionários (`1.9`, `3.8`): truncados via `Math.trunc`.
- Lista vazia `[]`: retorna `[]`.
- `NaN`: falha fechado retornando `[]` sem lançar exceção.

> **Observação operacional**: Como índices negativos ou `>= shardCount` fazem wrap modular (em vez de retornar `[]`), o supervisor/worker deve sempre passar `0 <= shardIndex < shardCount` distintos por worker para não atribuir dois workers ao mesmo shard.

### 3. Zero Colisão com `StickyProxyAssigner` e `ProxyPool`
- Simulação de 50 bots distribuídos em 5 workers (52 proxies divididos em 5 shards):
  - **50 IPs distintos** atribuídos (0 colisões intra-worker e 0 colisões cross-worker).
  - Reconexão mantém o IP sticky dentro do shard.
  - Rotação após `markBad` (`StickyProxyAssigner`) ou `reportFailure(..., "vpn_kick")` (`ProxyPool`) seleciona apenas proxies do próprio shard, preservando 0 colisões globais.
  - Mudança de shard libera o vínculo antigo quando o proxy anterior não pertence ao shard atual (`StickyProxyAssigner`).
