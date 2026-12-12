# Dashboard da frota

Painel web **sem framework e sem build** para operar a frota de bots do mush-bot: grade de
bots, estado por cor, saúde, alvo, proxy, latência e botões de comando. Fala com o control
plane (Hive) por WebSocket em `/ws` e reconecta sozinho.

Arquivos desta pasta:

| Arquivo | Papel |
|---------|-------|
| `index.html` | estrutura da página (topbar, grade, template do card) |
| `style.css` | dark theme, cores por estado, responsivo, `prefers-reduced-motion` |
| `app.js` | cliente WS, estado da frota, render incremental keyed, comandos, reconexão |
| `mock-server.ts` | servidor de desenvolvimento: estáticos + Hive fake em `/ws` + endpoints `/ops/*` |
| `smoke-test.ts` | validação executável contra o **Hive real** (`createHive`): estáticos + contrato WS |
| `smoke-ops.ts` | validação das operações (`/ops/ramp|canary|stop-all`), resumo e ack por comando |

O protocolo implementado é o de [`src/control/api.ts`](../../src/control/api.ts) e
[`src/control/server.ts`](../../src/control/server.ts) (welcome, `bot_update`,
`fleet_snapshot`, `command_ack`, `command_error`). O painel não importa nada de `src/control`:
só consome as mensagens, então os dois lados evoluem sem acoplamento de build.

## Rodar

```bash
# painel + frota fake (não fala com o Mush, não usa proxy real)
bun apps/dashboard/mock-server.ts          # http://localhost:8787
PORT=9000 bun apps/dashboard/mock-server.ts

# validação automatizada contra o Hive real (sobe e derruba o Hive sozinho)
bun apps/dashboard/smoke-test.ts

# validação das operações (sobe o mock com /ops/* e derruba no fim)
bun apps/dashboard/smoke-ops.ts
```

O Hive (`src/control/server.ts`) serve esta pasta na mesma origem: `GET /` → `index.html`,
`/app.js`, `/style.css`. O dashboard usa `location.host` e escolhe `ws:`/`wss:` conforme a
página; não há passo de build. `mock-server.ts` continua disponível como frota fake de
desenvolvimento, mas o smoke usa o servidor real.

Se `CONTROL_API_TOKEN`/`API_TOKEN` estiver definido, abra o painel com o token na URL
(`http://host/?token=...`): ele repassa o token ao upgrade de `/ws`, que aceita
`?token=` (`allowQueryToken` em `src/control/api.ts`). O token fica no histórico do
navegador — use HTTPS e uma sessão descartável.

## UI

- **Grade**: `grid` responsivo, um card por bot, ordenado por nome.
- **Estado por cor**: bolinha + chip no card, borda esquerda e chips de contagem na topbar.
- **Saúde**: barra 0–20 (verde > 60%, amarelo > 30%, vermelho abaixo) com
  `role="progressbar"` e `aria-valuenow`; valor numérico ao lado.
- **Alvo, proxy e latência**: campos monoespaçados; latência colorida (< 80 ms verde,
  < 160 ms amarelo, acima vermelho).
- **Atualizado**: “agora / 12s / 3m”, calculado do `updatedAt` do Hive; card esmaece
  (`is-stale`) após 15 s sem telemetria daquele bot. Bot `online: false` fica dessaturado.
- **Comando pendente**: card pulsa por até 4 s após o envio, até chegar `command_ack`
  ou `bot_update` daquele bot.
- **Filtro** por nome, alvo, estado ou proxy. **Conexão**: pill clicável (reconecta na hora).
- **Resumo da frota** (barra de operações): `online`, `offline` e `erros`, calculados da
  telemetria (`online:false`/`state:offline` = offline; `error`/`banned` = erros), além do
  total por estado nos chips da topbar.
- **Ack por comando**: cada card mostra o último comando enviado e seu estado real —
  `… aguardando`, `✓ ok 143 ms`, `✗ erro: motivo` ou `! sem resposta` (timeout de 2 s).
  Só `command_ack`/`command_error` confirmam; `bot_update` não conta como ack.
- **Acessibilidade**: labels `sr-only`, foco visível, `aria-live` no status, botões com
  `aria-label` incluindo o nome do bot. Grid continua utilizável com teclado.

### Cores de estado

| Estado | Cor | Estado | Cor |
|--------|-----|--------|-----|
| `idle` | cinza-azulado | `heal` | verde |
| `follow` | azul | `refill` | amarelo |
| `assist` | ciano | `regroup` | azul-céu |
| `engage` (fight/pvp) | vermelho | `spawn` (login) | cinza claro |
| `surround` (cerco) | laranja | `dead` | vinho |
| `retreat` (recuo) | roxo | `offline` | cinza escuro |
| `error` / `banned` | vermelho escuro | desconhecido | neutro |

## Controles

O campo **“Alvo / líder”** alimenta os botões:

| Botão | Payload enviado | Regra |
|-------|-----------------|-------|
| Follow | `{ leaderId }` = campo ou alvo atual do bot | sem campo, segue o alvo atual/líder |
| Stop | `{}` | interrompe a ação atual |
| Regroup | `{}` | agrupa no líder |
| Attack | `{ targetId }` = **somente** o campo | sem alvo o painel bloqueia, avisa e destaca o campo |

## Operações (OpsRamp)

A barra de operações chama o OpsRamp por HTTP na **mesma origem**, com fallback de rota:
o primeiro endpoint que não responder `404/405` é usado (assim o painel funciona antes de o
caminho final estabilizar). Se `?token=` estiver na página, o mesmo token vai no header
`Authorization: Bearer …`.

| Ação | Endpoints tentados (em ordem) | Body | Resposta esperada |
|------|-------------------------------|------|-------------------|
| Ramp | `POST /ops/ramp` → `/fleet/ramp` → `/ramp` | `{ "count": 1..100 }` | `{ "ok": true, "operationId"?: "…", "accepted"?: 5, "queued"?: 5, "message"?: "…" }` |
| Canary | `POST /ops/canary` → `/fleet/canary` → `/canary` | `{}` | `{ "ok": true, "operationId"?: "…", "state"?: "running", "message"?: "…" }` |
| Stop all | `POST /ops/stop-all` → `/ops/stopAll` → `/fleet/stop` → `/stop-all` | `{}` | `{ "ok": true, "operationId"?: "…", "acked"?: 12, "total"?: 12, "message"?: "…" }` |

Regras da UI:

- **Ramp** usa o número do campo (1–100, default 5) e envia `{count}`.
- **Canary** envia `{}`; não depende de corpo.
- **Stop all** é destrutivo: o primeiro clique **arma** (“Confirmar?”, 5 s) e o segundo
  executa; `Esc` ou 5 s cancelam. Nenhum stop-all sai com um clique só.
- Botão fica `disabled` durante a requisição; a linha de status (`role="status"`) mostra
  `enviando…` → resultado (`ok`/`erro`) e resume `accepted/queued`, `acked/total` ou
  `message` da resposta sem exigir um schema rígido.
- Erros: `401` → “não autorizado — abra o painel com ?token=”; `404/405` em todas as rotas
  → “endpoint não encontrado”; outros status mostram `error`/`message` do corpo (ou
  `HTTP <status>`). Falhas também aparecem como toast.
- O **resumo da frota** (online/offline/erros) é independente do OpsRamp: vem da telemetria
  WS, então continua correto mesmo com o serviço de ops fora do ar.

O `mock-server.ts` implementa esses três caminhos e reage: ramp/canary sobem bots offline,
stop-all devolve todos os bots online para `idle` e responde `acked/total`; rota de ops
desconhecida responde `404`. O contrato acima é a proposta do painel para o agente
**OpsRamp** (o `mao ask "OpsRamp"` não encontrou agente conectado durante a implementação).
Se o serviço final usar outros paths/shape, ajuste somente `OPS_ROUTES`/`describeOps` em
`app.js`; a UI não depende de um schema rígido.

## Protocolo WS

### Hive → dashboard

```jsonc
// ao abrir a conexão (src/control/server.ts: open)
{ "type": "welcome", "clientId": "…", "bots": [Bot], "timestamp": 1765570000000 }

// resposta a { "type": "snapshot" } ou broadcast periódico do Hive
{ "type": "fleet_snapshot", "bots": [Bot], "requestId": "opcional", "timestamp": 0 }

// telemetria incremental
{ "type": "bot_update", "botId": "bot-3", "bot": Bot, "timestamp": 0 }
{ "type": "bot_removed", "botId": "bot-3", "timestamp": 0 }

// resposta de comando
{ "type": "command_ack", "requestId": "…", "ok": true,
  "command": { "commandId": "…", "type": "follow", "botId": "bot-3" },
  "result": { "ok": true, "commandId": "…" }, "timestamp": 0 }

{ "type": "command_error", "requestId": "…", "error": "Unknown command type 'x'", "timestamp": 0 }
{ "type": "command_dispatched", "command": { "commandId": "…" }, "result": {}, "timestamp": 0 }
{ "type": "pong", "requestId": "…", "timestamp": 0 }
{ "type": "error", "error": "texto", "timestamp": 0 }
```

O painel também tolera variantes (para não quebrar durante a evolução do control plane):
array puro de bots, `{ "bots": [...] }`, `{ "bots": { "id": Bot } }`, `{ "type": "snapshot" }`
com `data`, e mensagens com `bot` no topo.

```jsonc
// Bot — mesmo formato de BotSnapshot (src/control/api.ts)
{
  "id": "bot-3",
  "nick": "Aster",            // o painel exibe nick (aceita name como fallback)
  "state": "engage",          // aliases aceitos: status, mode, activity
  "online": true,
  "health": 14.5,             // aliases: hp
  "food": 18,                 // recebido, mas não usado no card
  "ping": 72,                 // aliases: latency, rtt (ms)
  "proxy": "10.0.0.4:1080",   // também aceita "host:port:user:pass" / objeto { host, port }
  "squad": "alpha",           // aliases: party (vira a tag do card)
  "target": "AlvoFake",
  "position": { "x": 0, "y": 64, "z": 0 },
  "updatedAt": 1765570000000,
  "metrics": {}
}
```

Sem `state` reconhecido o card fica neutro (`unknown`) em vez de quebrar o render.
`bot_removed` é necessário no modo incremental; `welcome`/`fleet_snapshot` já removem quem
não veio na lista.

### Dashboard → Hive

O Hive valida o comando direto (`validateCommandPayload`) — `type` é a ação, não
`"command"`:

```jsonc
{
  "type": "follow",          // follow | attack | stop | regroup
  "botId": "bot-3",
  "commandId": "6f0c…",
  "requestId": "6f0c…",      // correlaciona o command_ack/command_error
  "payload": { "leaderId": "AlvoFake" }   // attack usa { "targetId": "…" }, stop/regroup {}
}
```

`commandId` e `requestId` usam o mesmo UUID (fallback sem `crypto.randomUUID`).
O painel **não** envia `hello`/`pong`: o Hive trata tipo desconhecido como comando inválido
e emitiria `command_error`.

## Reconexão

- Backoff exponencial com jitter: ~800 ms → 30 s (base 0,8 s, fator 2, jitter ±25%).
- Contador visível (“Reconectando em 7s”) e pill clicável para tentar na hora.
- Sessão que cai < 5 s depois de abrir conta como falha (não zera o backoff) — evita
  storm de reconexão em servidor instável.
- Reconecta também em `online` do navegador e ao voltar para a aba (`visibilitychange`).
- Cards permanecem na tela (esmaecidos) durante a queda; o `welcome` novo reconcilia.

## Segurança e limites

- **Credenciais de proxy nunca são renderizadas**: `host:port:user:pass` e
  `socks5://user:pass@host:port` viram apenas `host:porta`.
- Nenhum segredo, token hardcoded ou URL externa no código; sem `eval`, sem CDN, sem
  telemetria de terceiros. O painel só fala com a própria origem.
- **Autenticação é do Hive/OpsRamp**: `/ws` exige token quando `CONTROL_API_TOKEN`/`API_TOKEN`
  estão definidos; o painel repassa `?token=` no upgrade e no `Authorization: Bearer` das
  chamadas `/ops`. Quem serve os estáticos também deve proteger o acesso (o dashboard em si
  é público).
- Sem ações em massa, histórico de comandos ou gráficos. Os botões são por bot; seleção
  múltipla/broadcast entra quando o Hive expuser `botIds`/`all` na UI (o backend já aceita).
- Render incremental limitado a um frame por lote (`requestAnimationFrame`); textos só são
  escritos quando mudam. Telemetria a 1–2 Hz para 50 bots é barata.

## Validação feita

- `bunx tsc --noEmit`: sem erros nos arquivos desta pasta e em `test/dashboard/`.
- `bun apps/dashboard/smoke-test.ts`: sobe o Hive real com token, injeta 12 bots via
  `upsertBot`, valida estáticos, `welcome`, `fleet_snapshot`, `command_ack` de
  `follow/attack/stop/regroup`, `command_error` e `bot_update`.
- `bun test test/dashboard/`: DOM harness sem dependência (`dom-harness.ts`) roda o
  `app.js`/`index.html` reais contra o Hive real — cards do `welcome`, `bot_update`,
  `fleet_snapshot` substituindo a frota, `bot_removed`, proxy mascarado, barra acessível,
  botões follow/attack/stop/regroup, ack `ok`/`erro` no card, bloqueio de Attack sem alvo,
  follow sem líder exibindo a recusa do Hive e reconexão no mesmo host/porta com
  reconciliação pelo novo `welcome`.
- Smoke test cobre `POST /ops/ramp`, `/ops/canary`, `/ops/stop-all` e 404 de rota
  desconhecida, além do protocolo WS. `bun apps/dashboard/smoke-ops.ts` valida esses
  endpoints (inclusive `operationId`, `accepted`, `acked/total`), o resumo e o
  `command_ack` + `bot_update` depois de um `stop`.
- Teste de reconexão (sobe e derruba um WS local): `reconnecting` → `online` →
  `reconnecting`, sem recarregar a página e mantendo os cards.
