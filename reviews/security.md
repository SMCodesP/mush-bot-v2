# Review de Segurança — Segredos e Auth do Control Plane

> Revisão realizada sobre `HEAD` + arquivos atuais do workspace em 2026-12-12.  
> Escopo: segredos no repositório, controle legado por chat e autenticação/autorização de `src/control/**` e `src/core/config.ts`.

---

## 1. Segredos e Credenciais Expostos no Repositório

> Conforme `docs/BRIEFING.md`, nenhuma credencial é copiada neste relatório — apenas os locais exatos e o risco.

| Severidade | Tipo | Localização | Problema |
|------------|------|-------------|----------|
| **CRÍTICA** | String de conexão MongoDB Atlas (usuário + senha) | `index.ts:4-6`, `bot-create.ts:13-15`, `controller.ts:8-10` | URI `mongodb+srv://...` hardcoded no código versionado. Dá acesso direto à coleção `accounts.created`. |
| **CRÍTICA** | Credenciais de 52 proxies SOCKS5 (`host:port:user:pass`) | `proxies.txt:1-52` | Arquivo com IPs, portas, usuários e senhas versionado no Git e ausente do `.gitignore`. |
| **ALTA** | Senhas de contas Minecraft hardcoded | `bot-create.ts:126,130,137-138`, `controller.ts:82,86,89-90`, `events/message.ts:12,16`, `events/bypass-antibot.ts:30` | Senhas em texto claro usadas em `/register`, `/login` e `/mudarsenha`. |

**Observação positiva**: `src/core/config.ts` já centraliza `MONGO_URI` e `CONTROL_TOKEN` via `process.env` sem segredos hardcoded, mas os arquivos legados na raiz ainda não foram migrados para ele.

### Ações recomendadas
1. Rotacionar senha do MongoDB Atlas, credenciais dos proxies e senhas das contas.
2. Remover `proxies.txt` do tracking do Git (`git rm --cached proxies.txt`) e adicioná-lo ao `.gitignore`.
3. Migrar `index.ts`, `bot-create.ts` e `controller.ts` para `loadConfig()` (`src/core/config.ts`).

---

## 2. Auth do Control Plane (`src/control/server.ts`, `src/control/api.ts`, `src/core/config.ts`)

### [CRÍTICO] Falha de segurança por padrão (`allowUnauthenticated = !authToken`) + divergência de env var
- `src/control/server.ts:113-114` define:
  ```ts
  const authToken = options.authToken ?? resolveAuthTokenFromEnv();
  const allowUnauthenticated = options.allowUnauthenticated ?? !authToken;
  ```
  Se nenhum token for encontrado no ambiente, o servidor **desabilita a autenticação silenciosamente** (`allowUnauthenticated = true`).
- **Agravo grave**: `src/core/config.ts:115` lê o token de **`CONTROL_TOKEN`**, enquanto `src/control/server.ts:102` lê **`CONTROL_API_TOKEN`** ou **`API_TOKEN`**. Se o operador configurar `CONTROL_TOKEN` seguindo `config.ts`, `startControlServer()` sobe **sem autenticação nenhuma**!

### [ALTO] CORS aberto (`*`) e ausência de validação de `Origin` no WebSocket (CSWSH)
- `src/control/api.ts:130, 291, 356` usa `DEFAULT_CORS_ORIGIN = "*"`.
- `src/control/server.ts:150-167` faz upgrade de `/ws` sem checar o header `Origin`. Se o servidor estiver sem token (ou com token fraco/vazado), qualquer página web aberta no navegador do operador pode abrir um WebSocket para `ws://127.0.0.1:8787/ws` (Cross-Site WebSocket Hijacking) e controlar toda a frota.

### [MÉDIO] Token na query string (`?token=...`) no WebSocket
- `src/control/server.ts:152` passa `allowQueryToken: true` em `/ws` (`isRequestAuthorized`).
- Tokens em URL vazam em logs de acesso, proxies reversos e histórico do navegador. Se usado apenas para browser WS, preferir envio do token na primeira mensagem pós-conexão (ou subprotocolo) com timeout curto antes de inscrever em `"fleet"`.

### [MÉDIO] `safeTokenEquals` vaza comprimento do token e falta de rate-limit
- `src/control/api.ts:163-172` retorna imediatamente quando `a.length !== b.length`. Usar `crypto.timingSafeEqual` sobre digests SHA-256 (ou padding de tamanho fixo).
- Não há rate-limit em tentativas de autenticação falhas nem em envio de comandos HTTP/WS.

### [MÉDIO] Validação de `payload` e comando `say` (`src/control/api.ts:247-252`)
- `validateCommandPayload` valida que `say` tem `message` não-vazio, mas **não restringe tamanho máximo** nem bloqueia comandos `/` (ex.: `/party`, `/lobby`, `/mudarsenha`) caso o executor downstream envie `message` direto para `bot.chat(...)`.
- Outros comandos (`follow`, `attack`, `set_target`, `set_squad`) não têm validação de campos obrigatórios no `payload` em `validateCommandPayload`.

---

## 3. Falhas de Autorização no Controle Legado por Chat

1. **Bypass por substring** (`bot-create.ts:23-25`, `utils/verify-user.ts:3-5`): `permmited.some((p) => message.includes(p))` permite que qualquer jogador digite o nick autorizado no chat para executar `atacar`, `say`, `recraft`, `lobby`, etc.
2. **Comandos sem verificação alguma**:
   - `bot-create.ts:141-147` (`follow`) e `167-183` (`convidou você para uma party`) rodam **antes** de `verifyUserPermmited` (`bot-create.ts:185`).
   - `controller.ts:93-147` (`aceitar`, `convida eles`, `fala`, `skin`) **não possui nenhuma** verificação de remetente.
