# Dependências — atualização segura (2026-12-12)

Tarefa: atualizar libs sem quebrar o bot 1.8.9, validar `mongodb 7` e `typescript 7`
separadamente, deixar `bun install` + `bunx tsc --noEmit` executáveis e registrar a decisão.
**Nenhum bot foi executado.**

## Resumo

| Decisão | Pacote |
|---------|--------|
| Atualizado (mesmo major) | `mineflayer 4.39`, `@nxg-org/mineflayer-custom-pvp 1.7.16`, `socks 2.8.11`, `canvas 3.2.5`, `minecraft-data 3.119`, `lodash 4.18.1`, `@types/lodash 4.17.28`, `@types/bun 1.4.5` |
| Major atualizado após validação | `mongodb 7.10` |
| Major **não** adotado | `typescript 7.0.2` (mantido `5.9.3`) |
| Sem novidade | `mineflayer-pathfinder 2.4.5`, `prismarine-viewer 1.33.0` |

Ambiente da validação: Bun `1.4.4`, Node `v26.15.0` no PATH (`.tool-versions` fixa
`nodejs 22.14.0`, também compatível), Linux x64.

## Antes → depois

| Pacote | Declarado antes | Resolvido antes | Declarado depois | Resolvido depois |
|--------|-----------------|-----------------|------------------|------------------|
| `mineflayer` | `^4.33.0` | 4.33.0 | `^4.39.0` | 4.39.0 |
| `@nxg-org/mineflayer-custom-pvp` | `^1.7.6` | 1.7.6 | `^1.7.16` | 1.7.16 |
| `socks` | `^2.8.4` | 2.8.7 | `^2.8.11` | 2.8.11 |
| `canvas` | `^3.1.0` | 3.2.0 | `^3.2.5` | 3.2.5 |
| `minecraft-data` | `^3.100.0` | 3.100.0 | `^3.119.0` | 3.119.0 |
| `lodash` | `^4.17.21` | 4.17.21 | `^4.18.1` | 4.18.1 |
| `@types/lodash` | `^4.17.16` | 4.17.20 | `^4.17.28` | 4.17.28 |
| `@types/bun` | `^1.2.11` | 1.3.2 | `^1.4.5` | 1.4.5 |
| `mongodb` | `^6.16.0` | 6.21.0 | `^7.10.0` | 7.10.0 |
| `typescript` (peer) | `^5.0.0` | 5.9.3 | `^5.0.0` | 5.9.3 |
| `mineflayer-pathfinder` | `^2.4.5` | 2.4.5 | igual | 2.4.5 |
| `prismarine-viewer` | `^1.33.0` | 1.33.0 | igual | 1.33.0 |

Transitivos relevantes que mudaram junto: `minecraft-protocol 1.62.0 → 1.68.0`,
`prismarine-chunk 1.39.0 → 1.41.0`, `prismarine-physics 1.10.0 → 1.11.1`,
`prismarine-recipe 1.3.1 → 1.5.0`, `bson 6.10.4 → 7.3.4`.

## Breaking changes e impacto no repo

### `mineflayer 4.33 → 4.39`
- `engines.node >= 22`; `minecraft-protocol ^1.67` (resolveu 1.68), `minecraft-data ^3.114`.
- Mudanças do upstream são majoritariamente suporte a versões novas, correções de
  inventário/física e ajustes de tipos; nenhuma API usada pelo repo foi removida
  (`createBot`, eventos, `bot.swordpvp` continuam iguais).
- **1.8.9 continua aceito**: `createClient({ version: "1.8.9" })` monta o pipeline e falha
  em `ECONNREFUSED` ao apontar para `127.0.0.1:1` (não falha como versão não suportada).
  `minecraft-data("1.8.9")` resolve para os dados de 1.8.8 (protocolo 47), como antes.

### `@nxg-org/mineflayer-custom-pvp 1.7.6 → 1.7.16`
- **Quebra real (patch!)**: `FollowConfig.predict: boolean` foi removido. Agora só existe
  `predictTicks?: number` (default `0`). O runtime lê `predictTicks` diretamente.
- Efeito silencioso: config antiga `{ predict: true }` deixa de prever o alvo (0 ticks).
- Migração aplicada em `src/worker/runner.ts`: `{ ..., predict: true }` →
  `{ ..., predictTicks: 4 }`. O 4 preserva o comportamento antigo
  (`predict ? predictTicks ?? 4 : 0` na 1.7.6).
- `bot-create.ts` usa `followConfig.mode = "jump"`, que continua válido.
- Helpers de `lib/calc/mathUtils` (`lookingAt`, `pointToYawAndPitch`, `euclideanMod`)
  seguem exportados.

### `lodash 4.17.21 → 4.18.1`
- Correções de segurança: CVE-2026-4800 (`_.template` / `imports`) e CVE-2025-13465
  (`_.unset`/`_.omit` prototype pollution). 4.18.0 tinha regressão; **use >= 4.18.1**.
- Mudança de comportamento apenas em `_.template` e `_.unset`/`_.omit`; o repo usa só
  `lodash/chunk` → sem impacto.

### `canvas 3.2.0 → 3.2.5`
- Série de patches de segurança/robustez nos decoders (JPEG/PNG/GIF/EXIF, overflow,
  leak). Continua addon N-API; `createCanvas` validado rodando **dentro do Bun**.

### `socks 2.8.7 → 2.8.11`
- Patches (`ip-address` 10.x, smart-buffer). API `SocksClient.createConnection` inalterada.

### `minecraft-data 3.100 → 3.119`
- Só dados. 1.8.9 → dataset 1.8.8 (198 blocos), igual ao comportamento anterior.

### `@types/bun 1.3.2 → 1.4.5`
- Alinhado ao Bun 1.4.x; `bun:test`/globais `Bun` continuam resolvendo no TS 5.9.

### `mongodb 6.21 → 7.10` (major avaliado e adotado)
Breaking changes da v7 que **não** atingem este repo: auth `MONGODB-AWS` agora exige
`@aws-sdk/credential-providers`; cursor sem `batchSize` default 1000; `stream()` sem
`transform`; remoção de `MONGODB-CR`, `noResponse`, `useNewUrlParser`/`useUnifiedTopology`,
tipos/opções depreciadas; mínimo Node 20.19.
- Uso no repo: `new MongoClient(uri)`, `.db()`, `.collection()`, `findOne`, `updateOne`,
  `deleteOne` — nada afetado.
- Validado por `tsc` + smoke de import/construção do `MongoClient` (sem conexão a produção).

### `typescript 7.0.2` (avaliado, **não** adotado)
Executado com `bunx --package typescript@7.0.2 tsc --noEmit`:
- Sem mudar o `tsconfig`: dezenas de erros falsos (`Cannot find name 'Bun'`,
  `Cannot find module 'bun:test'`) — o TS 7 não carregou `@types/bun` automaticamente
  neste setup.
- Com `--types bun`: 16 erros, todos já presentes no TS 5.9 (nenhum erro novo), e 2 a menos
  por tipos de lib melhores.
- **Decisão**: manter `typescript 5.9.3` (peer `^5.0.0`). Adotar a 7 exigiria
  `"types": ["bun"]` no `tsconfig.json` (restringe a inclusão automática de `@types/*`) e
  bumpar o peer para `^7`; a 7.x é reescrita nativa recém-lançada e o time ainda usa 5.9
  nas demais ferramentas. Reavaliar quando o ecossistema/IDE do time acompanhar.

## Validação executada

```text
bun install                     # ok, lockfile atualizado
bun install --frozen-lockfile   # ok — "Checked 261 installs ... (no changes)"
bunx tsc --noEmit               # 0 erros no checkpoint de deps (ver auditoria)
bun outdated                    # só o major 7 do typescript (adiado de propósito)
```

Smoke tests (sem bots, sem rede Mush):

| Teste | Resultado |
|-------|-----------|
| `import mineflayer` + `createBot` | ok (4.39.0) |
| `createClient({version:"1.8.9"})` contra `127.0.0.1:1` | `ECONNREFUSED` (versão aceita) |
| `minecraft-data("1.8.9")` | dataset 1.8.8, 198 blocos |
| `lodash/chunk` | ok |
| `socks` | `SocksClient.createConnection` presente |
| `canvas` no Bun | `createCanvas(10,10)` ok |
| `@nxg-org/mineflayer-custom-pvp` | import ok (`Shot`, default) |
| `new MongoClient(...)` + `close()` | ok (7.10.0) |

## Erros de typecheck na primeira passada
A atualização **não adicionou** erros de tipo. O `predict` do custom-pvp era a única
quebra de tipo causada pela atualização e foi corrigida. Os erros que restavam no checkpoint
de deps foram resolvidos pelos donos; os que aparecem durante a auditoria são de arquivos
em edição concorrente (`src/behavior`, `src/control`, `src/net`, `test/*`) e não têm
relação com o upgrade.

## Auditoria pós-wave 2 (2026-12-12)

- **Nenhuma dependência nova de builder**: `git diff package.json` contém só as alterações
  desta tarefa de deps; não há outro `package.json` no repo (apps/dashboard não tem um).
- **`bun outdated`**: apenas `typescript (peer)` 5.9.3 → 7.0.2, major já avaliado e adiado.
  Todo o resto está na última versão.
- **Lockfile consistente**: `bun install --frozen-lockfile` → `Checked 261 installs across
  246 packages (no changes)`; `bun.lock` não contém `typescript@7`.
- **`bunx tsc --noEmit`**: 0 erros no checkpoint de dependências. Durante a auditoria o repo
  estava em edição concorrente pesada (behavior/control/net/test): execuções seguintes
  capturaram erros transitórios nesses arquivos, **nenhum relacionado a dependências**.
  A auditoria de deps não alterou código de outros donos.
- **Achado 1 — imports diretos de transitivos** (não declarados no `package.json`):
  `vec3` (runtime, 11 arquivos — o único que pode quebrar em runtime),
  `minecraft-protocol`, `prismarine-chat`, `prismarine-entity`, `prismarine-item`,
  `prismarine-windows` (só `import type`). Hoje resolvem por hoisting do mineflayer e o
  typecheck passa; recomendo declarar `vec3` explicitamente e tratar os `prismarine-*`
  via re-export do mineflayer, para não depender do layout do `node_modules`.
- **Achado 2 — deps declaradas sem uso direto**: `canvas` e `prismarine-viewer`
  (só aparece em comentário em `events/spawn.ts`). O `deploy/README.md` estima ~370 MB de
  imagem por causa delas. Não removi nesta auditoria (o Docker espera `canvas` compilado e
  o anti-bot/skins pode voltar a usar); fica como limpeza recomendada, com ajuste conjunto
  de `deploy/`.
- Nenhum bot foi executado.

## Segurança — estado pós-wave 4 (2026-12-12)
Na primeira passada havia credencial `mongodb+srv` **hardcoded** em `index.ts`,
`bot-create.ts` e `controller.ts`. Hoje a config lê `MONGO_URI`/`MONGO_DB`/
`MONGO_COLLECTION` (`src/core/config.ts`).

Na wave 4:
- `.env.example` ficou só com placeholders (`mongodb+srv://USUARIO:SENHA@SEU_CLUSTER...`,
  senha vazia) — nenhum valor real.
- `docs/ROADMAP.md` e `docs/PLANO-MESTRE.md` deixaram de citar a senha legada.
- `tools/secret-scan.ts` passou a ignorar placeholders de URI do Mongo e de proxy sem
  perder o flag de `proxies.txt`.
- Scan final: **52 achados, só em `proxies.txt`** (credenciais reais, gitignored mas ainda
  no disco/histórico). O `exit 1` é intencional até rotacionar e apagar o arquivo.
- O valor da senha/URI não foi reproduzido neste documento.

## Rollback
```bash
git checkout package.json bun.lock && bun install
```
Se for necessário voltar o custom-pvp, restaure também `predict: true` em
`src/worker/runner.ts` (na 1.7.6 `predictTicks` só vale com `predict`).
