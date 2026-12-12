# BRIEFING — time de agentes (mush-bot)

Leia este arquivo e `docs/ARQUITETURA.md` **antes** de agir.

## Missão

Evoluir o `mush-bot` (farm de bots mineflayer para o servidor Mush, 1.8.9) de um
script frágil movido a comandos de chat para uma frota observável de ~50 bots com:

1. **Infra**: proxy pool sticky/health-check, Docker, deploy barato, anti-VPN.
2. **Comportamento**: seguir o líder naturalmente, retaliação automática, squad.
3. **PvP AI**: alvo, cerco, combo, pressão — não só `swordpvp.attack()`.
4. **Control plane**: dashboard/WS no lugar de comandos por chat.
5. **Deps**: atualizar libs com segurança e typecheck limpo.
6. **Rust**: estudar viabilidade (não reescrever os bots agora).
7. **UX**: escopo do controlador para operar 50 bots.

## Mapa do repo

```
index.ts                 # supervisor atual (chunk de nicks -> bot-create)
bot-create.ts            # cria bots mineflayer, proxy SOCKS5, PvP, listeners
controller.ts            # "controlador" que também é bot (modo 1.21.4)
events/
  bypass-antibot.ts      # captcha de cabeças (textura)
  health.ts              # sopa/refill
  message.ts             # comandos por chat (legado)
  spawn.ts               # /play ctf, Movements
utils/                   # craft, refill, verify-user, heads, get-mode
proxies.txt              # 52 proxies SOCKS5 (datacenter, mesmo provedor)
test_proxies.ts          # teste de proxy (TCP/handshake)
docs/                    # este briefing, arquitetura, roadmap
```

## Regras de trabalho

- **Não rode bots contra o Mush** para testar (risco de ban em massa). Testes são unitários/simulados/localhost.
- **Não faça commit nem push.** O Orquestrador integra.
- **Não edite arquivos fora da sua área** (a tarefa diz quais). Em especial:
  `package.json`, `bun.lock`, `tsconfig.json`, `index.ts` e `bot-create.ts` têm dono.
- **Sem segredos novos** no código. Se encontrar credencial, reporte; não copie.
- Use `bun` (não npm/yarn). TypeScript estrito. `bunx tsc --noEmit` antes de reportar.
- Prefira reutilizar: stdlib/framework/plugin instalado antes de criar do zero.
- Escreva artefatos em arquivos (o Orquestrador lê o arquivo, não o chat).
- Relatório final curto: arquivos criados/alterados, o que funciona, o que ficou pendente, riscos.
- Colaboração: `mao ask "Enxuto" "..."` (reuse map), `mao ask "Arquiteto" "..."` (decisões).

## Donos de arquivos (evitar conflito)

| Área | Dono | Arquivos |
|------|------|----------|
| Infra/rede | ProxyLab, NetSniff, Dockerize, CloudCost, TorWatch | `src/net/**`, `tools/**`, `deploy/**`, `research/infra-*.md` |
| Comportamento | Sentinela, Seguidor, Guarda, Coordenador, Comandante, BehaviorQA | `src/behavior/**`, `test/behavior/**` |
| PvP | Sensei, Estrategista, Cercador, Combo, Preditor, Duelista, PvPQA | `src/pvp/**`, `test/pvp/**`, `research/pvp-*.md` |
| Control plane | Painel, Telemetria, APIControl, UXScout | `src/control/**`, `apps/dashboard/**`, `research/ux.md` |
| Deps | Deps, TypeFix | `package.json`, `bun.lock`, `tsconfig.json` |
| Rust | RustProbe, RustBench | `experiments/rust/**`, `research/rust.md` |
| Docs/review | Arquiteto, Roadmap, Revisor1, Revisor2, Enxuto | `docs/**`, `reviews/**`, `research/reuse-map.md` |

## Convenções de código

- TypeScript ESM, 2 espaços, aspas duplas, `const` por padrão.
- Módulos puros sempre que possível (sem `bot` global); injeção de dependência.
- Todo módulo novo exporta tipos e tem teste mínimo em `test/`.
- Nada de `any` novo sem justificativa; use os tipos de `mineflayer`, `prismarine-entity`, `vec3`.

## Definição de pronto

- Código compila (`bunx tsc --noEmit`).
- Teste/validação executável (mesmo que simulado).
- Documento curto em `research/` ou `docs/` explicando decisão e limites.
- Sem regressão nos fluxos atuais (login, anti-bot, sopa, follow).
