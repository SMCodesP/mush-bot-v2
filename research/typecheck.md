# Typecheck (`bunx tsc --noEmit`) — Mapeamento de Erros Restantes

> Gerado em 2026-12-12 após correção de tipagem em `events/**` e `utils/**` (0 erros restantes nessas pastas).
> Restam **17 erros em 5 arquivos** fora do escopo desta tarefa.

## Resumo por arquivo

| Arquivo | Erros | Dono provável (BRIEFING.md) |
|---------|-------|-----------------------------|
| `bot-create.ts` | 6 | Integrador / Orquestrador |
| `controller.ts` | 8 | Integrador / Orquestrador |
| `index.ts` | 1 | Integrador / Orquestrador |
| `test/behavior/perception.test.ts` | 1 | Behavior (`test/behavior/**`) |
| `test_proxies.ts` | 1 | Infra/rede / Integrador |

---

## Erros pendentes (`arquivo:linha`, causa, correção)

### `bot-create.ts`

- **`bot-create.ts:10`** (`TS6133`)
  - **Causa**: `getMode` é importado, mas só é usado dentro de um bloco comentado (`// if (message.includes("Enviando ao lobby..."))`). Com `noUnusedLocals: true`, gera erro.
  - **Correção**: Remover ou comentar o `import { getMode } from "./utils/get-mode";`.

- **`bot-create.ts:57`** (`TS6133`)
  - **Causa**: Parâmetro `err` do callback `(err, info) =>` de `SocksClient.createConnection` não é lido (`noUnusedParameters: true`).
  - **Correção**: Verificar `if (err || !info)` antes de usar `info.socket` (ex.: `if (err || !info) return client.destroy(err ?? new Error("SOCKS5 sem socket"));`), ou prefixar `_err` se intencionalmente ignorado.

- **`bot-create.ts:58`** (`TS18048`)
  - **Causa**: `info` pode ser `undefined` no callback de `SocksClient.createConnection`.
  - **Correção**: Tratar `if (err || !info)` com early return antes de chamar `client.setSocket(info.socket)`.

- **`bot-create.ts:73`** (`TS2345`)
  - **Causa**: `bot.on("kicked", (type) => { ... return process.send?.(...); })` retorna `boolean | undefined` (porque `process.send` retorna `boolean`), mas o listener espera `void | Promise<void>`.
  - **Correção**: Não retornar o valor de `process.send?.(...)` — chamar `process.send?.(...); return;`.

- **`bot-create.ts:180`** (`TS2554`)
  - **Causa**: `jsonMsg?.extra?.[2]?.getText()` chama `ChatMessage.getText(idx, language?)` sem o argumento obrigatório `idx: number`.
  - **Correção**: Usar `jsonMsg?.extra?.[2]?.toString()` (ou `jsonMsg?.getText(2)`).

- **`bot-create.ts:181`** (`TS2345`)
  - **Causa**: `process.send?.("userSended", userSended)` passa `string | undefined` como segundo argumento, onde `process.send` espera `SendHandle` opcional.
  - **Correção**: Enviar um único payload (ex.: `process.send?.({ type: "userSended", userSended })` ou `process.send?.(\`userSended ${userSended}\`)`).

---

### `controller.ts`

- **`controller.ts:4`** (`TS6133`)
  - **Causa**: `SocksClient` é importado mas só usado no bloco `connect:` comentado (`noUnusedLocals: true`).
  - **Correção**: Remover ou comentar o `import { SocksClient } from "socks";`.

- **`controller.ts:17`** (`TS6133`)
  - **Causa**: Variável local `proxy` é declarada dentro de `createController`, mas não é usada enquanto `connect:` está comentado.
  - **Correção**: Remover ou comentar `const proxy = ...`.

- **`controller.ts:61`** (`TS6133`)
  - **Causa**: Parâmetro `type` de `bot.on("kicked", (type) => ...)` não é usado porque os `console.log` estão comentados (`noUnusedParameters: true`).
  - **Correção**: Renomear para `_type` ou remover o parâmetro `() =>`.

- **`controller.ts:72`** (`TS6133`)
  - **Causa**: Parâmetro `error` de `bot.on("error", (error) => ...)` não é usado porque os `console.log` estão comentados.
  - **Correção**: Renomear para `_error` ou remover o parâmetro `() =>`.

- **`controller.ts:94`** (`TS2554`)
  - **Causa**: `jsonMsg?.extra?.[2]?.getText()` sem argumento `idx: number`.
  - **Correção**: Usar `jsonMsg?.extra?.[2]?.toString()` (ou `jsonMsg?.getText(2)`).

- **`controller.ts:118`** (`TS4111`)
  - **Causa**: `account.nick` acessa propriedade de `WithId<Document>` (que usa index signature `[key: string]: any`) com ponto, violando `noPropertyAccessFromIndexSignature: true`.
  - **Correção**: Tipar a collection `database.collection<{ nick: string; online?: boolean; party?: boolean }>("created")` ou usar `account["nick"]`.

- **`controller.ts:142`** (`TS2349`)
  - **Causa**: `process.env("bot.inventory.slots", ...)` tenta invocar `process.env` (`ProcessEnv`) como função.
  - **Correção**: Substituir por `process.send?.(...)` (payload único) ou `console.log(...)`.

- **`controller.ts:145`** (`TS2349`)
  - **Causa**: Mesmo erro da linha 142: `process.env(...)` chamado como função.
  - **Correção**: Substituir por `process.send?.(...)` ou `console.log(...)`.

---

### `index.ts`

- **`index.ts:23`** (`TS4111`)
  - **Causa**: `account.nick` acessa propriedade de `WithId<Document>` com ponto, violando `noPropertyAccessFromIndexSignature: true`.
  - **Correção**: Tipar a collection `database.collection<{ nick: string; online?: boolean }>("created")` ou usar `account["nick"]`.

---

### `test/behavior/perception.test.ts`

- **`test/behavior/perception.test.ts:49`** (`TS2322`)
  - **Causa**: `overrides.inventory?.slots` vem de `Partial<...>` (ou array com elementos possivelmente `undefined`), resultando em `(PerceptionItem | null | undefined)[]`, incompatível com `Array<PerceptionItem | null>`.
  - **Correção**: Normalizar elementos `undefined` para `null` (ex.: `overrides.inventory?.slots?.map((s) => s ?? null) ?? []`) ou ajustar o tipo de `overrides.inventory`.

---

### `test_proxies.ts`

- **`test_proxies.ts:49`** (`TS18048`)
  - **Causa**: `info` pode ser `undefined` no callback de `SocksClient.createConnection` (a guarda na linha 45 checa apenas `if (err)`).
  - **Correção**: Alterar a guarda da linha 45 para `if (err || !info)`.

---

## Arquivos corrigidos nesta tarefa (`events/**` e `utils/**`)

- `events/bypass-antibot.ts`: tipado `bot: Bot`, adicionado type guard `hasWithdraw` para `Window` e helper `getSkullTexture` com interface `SkullNbtValue` para leitura segura de `nbt.value`.
- `events/health.ts`: tipado `bot: Bot` e estreitado `slot` para `Item` no filtro de inventário.
- `events/message.ts`: substituído `jsonMsg?.extra?.[2]?.getText()` por `jsonMsg?.extra?.[2]?.toString()`.
- `events/spawn.ts`: comentado `mineflayerViewer` não utilizado.
- `utils/craft-item.ts`: tipado `bot: Bot`, `name: string`, `amount: number | string` e ajustado 3º argumento de `bot.craft` para `undefined`.
- `utils/dropBowl.ts`: tipado `bot: Bot`, estreitado `slot` para `Item` e removido argumento extra `console.log` de `bot.tossStack(slot)`.
- `utils/recraft.ts`: tipado `bot: Bot` e adicionado `await` em `craftItem`.
- `utils/refil.ts`: tipado `bot: Bot`, importado `recraft`, estreitado `slot` para `Item`, usado `bot.inventory.hotbarStart` como fallback de `QUICK_BAR_START` e removido argumento extra `console.log` de `bot.moveSlotItem`.
