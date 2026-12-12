# UX do Controlador — Frota de ~50 Bots (Mush 1.8.9)

> Dono: UXScout. Base: `docs/BRIEFING.md`, `docs/ARQUITETURA.md`, `research/reuse-map.md`,
> código atual (`index.ts`, `bot-create.ts`, `controller.ts`, `events/*`).
> Escopo: **produto/UX do control plane** (dashboard + ordens), não implementação.
> Nada aqui autoriza rodar bots contra o Mush; validação é com frota simulada.

---

## 0. Problema e proposta

Hoje o operador controla os bots digitando `follow`, `atacar`, `stop` no chat do jogo
(`bot-create.ts:141-251`, `events/message.ts`). Isso é: (a) inseguro — qualquer jogador que
digite a palavra controla o bot; (b) cego — não há estado, ack, nem histórico; (c) inviável
em escala — 50 bots não cabem numa linha de chat.

A proposta de UX é uma **sala de comando de frota**: o operador vê os 50 bots como um
painel de estado ao vivo, emite **ordens tipadas com escopo** (seleção, squad ou frota),
recebe **ack por bot**, e é avisado de problemas (kick, ban, storm, proxy queimado) com
**causa e próxima ação** — não com 50 linhas de log.

### Não-escopo (explícito)

- Não é um client de jogo nem um mapa 3D fiel; o mapa é esquemático (posições XZ, anel de cerco).
- Não substitui o jogo: nada de controle manual frame-a-frame de um bot.
- Não é mobile-first; mobile (P2) só vê estado + STOP ALL.
- Não é multi-tenant/SaaS; um operador, uma frota.
- Não expõe credenciais, senhas de conta ou strings do Mongo na UI.
- Não usa comandos de chat como transporte de controle (chat vira só log/telemetria).

---

## 1. Personas e jobs

| Persona | Contexto | Jobs principais | Dores atuais | Implicação de design |
|---|---|---|---|---|
| **Operador solo** (primária) | 1 pessoa, 1 VPS, 50 bots, olha o painel entre outras tarefas | Subir a frota com segurança, ver quem caiu, parar tudo em pânico, não tomar ban wave | Cegueira de estado; kick silencioso; medo de apertar o botão errado | Estado sempre visível, alerta agrupado, ação de pânico confiável, poucos cliques |
| **Comandante de squad** (secundária) | Em combate, 2ª tela, decide alvo e formação | Escolher alvo, montar cerco, recuar, trocar foco | Bots brigam 1v1 e morrem; sem feedback de engajamento | Console de squad com alvo/formação/abort conditions e telemetria de combate |
| **Dev / on-call** (secundária) | Investiga ban, proxy morto, crash de worker | Achar causa raiz, decidir rotação/retirada, provar o que aconteceu | Log cru espalhado no stdout; sem timeline | Drawer de incidente com evidência (kick, proxy, retries, últimas linhas) + export |

Jobs-to-be-done, em ordem: **"não perder a frota"** > **"saber o que está acontecendo"** >
**"dar ordens rápido"** > **"investigar depois"**.

---

## 2. Princípios

1. **Segurança antes de velocidade, velocidade antes de beleza.** Ação destrutiva tem
   confirmação proporcional; ação de pânico é rápida mas não acidental.
2. **Nenhum comando silencioso.** Toda ordem tem `orderId`, estado (pendente/ok/falhou) e
   motivo por bot. Falha parcial é exibida, nunca engolida.
3. **O estado é a interface.** O operador deve entender a frota em 3 segundos: quantos ok,
   quantos com problema, qual o problema dominante.
4. **Agrupar, não inundar.** 40 kicks iguais = 1 alerta "ban wave", com contador, não 40 toasts.
5. **Causa + ação, sempre juntas.** Todo diagnóstico termina numa ação sugerida e clicável.
6. **Teclado primeiro.** É ferramenta de operação; tudo alcançável sem mouse.
7. **Densidade com hierarquia.** 50 tiles cabem sem rolagem em 1440p; detalhe sob demanda.
8. **Sem retry mágico.** A UI nunca reconecta em loop por conta própria; mostra backoff e
   deixa o operador decidir quando o risco é de frota.
9. **Cor nunca é o único canal.** Estado = ícone + texto + forma + cor.

---

## 3. Modelo mental e vocabulário

```
FROTA (50 bots)
 └─ SQUAD (subconjunto com alvo/formação compartilhados)
     └─ BOT (estado + proxy + conta + posição)
LÍDER = jogador (real ou bot) que a frota/squad segue
ALVO  = jogador inimigo do engajamento
ORDEM = (verbo, escopo, parâmetros, validade) → ack por bot
```

- **Escopo de ordem**: `seleção` (bots marcados), `squad`, `frota` (todos online). Padrão =
  seleção; se nada selecionado, a barra de ordens explica e oferece "aplicar à frota".
- **Líder ≠ comandante.** O líder é seguido no mundo; o operador comanda pelo painel.
- **Squad é primeira classe** (não uma tag): tem alvo, formação, abort conditions e métricas.
- **Ordem tem validade**: `follow` vale até nova ordem/stop; `attack` vale até alvo morto,
  fora de alcance por N s, recuo por vida, ou stop. A UI mostra a condição de saída.

### 3.1 Vocabulário de estado (mapeia o brain de `ARQUITETURA.md` §7)

| Estado interno | Rótulo na UI | Grupo | Ícone | Ação primária |
|---|---|---|---|---|
| `connecting`, `auth` | Entrando | Entrando | ◌ (spinner) | Ver motivo / abortar |
| `captcha` (windowOpen) | Resolvendo captcha | Entrando | ◌ | Ver tentativa |
| `idle`, `regroup` | Pronto | OK | ● | Dar ordem |
| `follow` | Seguindo | Executando | ➜ | Parar / trocar líder |
| `assist`, `engage`, `surround` | Em combate | Executando | ⚔ | Recuar / stop |
| `retreat`, `heal`, `refill` | Recuperando | Executando | ✚ | Apoiar / stop |
| `dead` | Morto | Problema | ✖ | Respawnar (fluxo) |
| `kicked` | Caiu | Problema | ⚠ | Diagnosticar |
| `backoff` | Em espera (backoff) | Problema | ⧗ | Ver cooldown / forçar |
| `banned` | Banido | Crítico | ⛔ | Retirar conta |
| `offline` | Desconectado | Offline | ○ | Conectar |

Regra: o rótulo diz **o que o bot está fazendo**, não o nome interno. `kicked` sempre carrega
a causa classificada (§7.6) no tooltip e no drawer.

---

## 4. Arquitetura de informação e telas

Navegação global (topbar + abas): **Frota · Squad · Proxies · Incidentes · Ajustes**, com
busca/command palette (`Ctrl/⌘+K`) e o botão **STOP ALL** sempre no canto superior direito.

```
┌────────────────────────────────────────────────────────────────────────────┐
│ mush://frota   43/50 online · 4 com problema · 1 ban wave ⚠   [⌘K] [STOP ALL]│
├────────────────────────────────────────────────────────────────────────────┤
│  Frota | Squad | Proxies | Incidentes | Ajustes            (aba ativa)      │
├──────────────────────────────┬───────────────────────────────┬─────────────┤
│ GRID DA FROTA                │ MAPA / FOCO                   │ ORDENS      │
│ [filtro] [grid|tabela]       │ (XZ, anel de cerco, líder)    │ Líder  [..] │
│ ┌────┐┌────┐┌────┐┌────┐     │                               │ Alvo   [..] │
│ │bot ││bot ││bot ││bot │     │  ⚑ alvo   ◉ líder            │ Formação    │
│ └────┘└────┘└────┘└────┘     │   ○ ○ ○                       │ Escopo      │
│ ┌────┐┌────┐┌────┐┌────┐     │  ○  ⚔  ○                      │ [Aplicar]   │
│ └────┘└────┘└────┘└────┘     │                               │             │
├──────────────────────────────┴───────────────────────────────┴─────────────┤
│ FEED / ALERTAS   [Tudo] [Problemas] [Combate] [Sistema]        [⏸ pausar]   │
│ 12:04:03  Zeta_07 caiu — proxy queimado (VPN)         [Rotacionar] [Ignorar]│
│ 12:03:58  3 bots morreram no engajamento com Capitao  [Ver squad]           │
└────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 Telas

**S1 — Onboarding (primeira execução).** Checklist de 7 passos, estado persistido:
1. Importar proxies (colar/arquivo `host:port:user:pass`) → 2. Validar (TCP+SOCKS5+handshake,
   score) → 3. Importar contas (Mongo/CSV) → 4. **Canário**: conectar 1 bot e confirmar login,
   anti-bot, sopa, follow → 5. Definir perfil de combate e formação padrão → 6. Definir limiares
   de alerta → 7. **Testar STOP ALL** no canário (obrigatório).
   Só depois o botão "Conectar frota" habilita. Reaproveita `test_proxies.ts` e `spawn.ts`.

**S2 — Frota (home).** Grid/tabela + KPIs (online, em combate, problemas, IPs saudáveis) +
feed. Estado default de quem opera. Colunas da tabela: nick, estado, HP, líder/dist, alvo,
proxy+score, latência, squad, uptime, último evento.

**S3 — Squad.** Alvo (com HP/dist/ameaça), slots (frente/flanco/retaguarda), raio do anel,
perfil (pressão/combo), abort conditions, telemetria (hit rate, dano, mortes, TTK), botões
Recuar / Focar / Trocar alvo. Visão mapa 2D com anel e posições.

**S4 — Bot (drawer lateral).** Identidade (nick, conta, worker), estado + histórico de
estados (timeline), HP/comida/inventário (sopa, espada, armadura), posição, proxy (IP mascarado
parcialmente, ASN, score, sessão), últimas 200 linhas de log, ações: Seguir / Atacar / Stop /
Rotacionar proxy / Pausar / Desconectar / Retirar conta.

**S5 — Proxies.** Tabela: IP, ASN/tipo, score, latência, bot sticky, cooldown, último kick,
classificação (ok / suspeito / queimado). Ações: revalidar, rotacionar, bloquear. Alerta de
"faltam IPs saudáveis para N bots" com déficit explícito.

**S6 — Incidentes.** Lista agrupada por causa (ban wave, proxy queimado, storm, crash de
worker, captcha, auth), com contadores, linha do tempo e evidência. Ações em lote: pausar
frota, rotacionar proxies, retirar contas, exportar JSON.

**S7 — Ajustes.** Limiares de alerta, política de ramp/backoff, perfis de combate, formação
padrão, atalhos (remapeáveis), acessibilidade (tema, movimento, densidade, som), modo
observador (somente leitura).

### 4.2 Anatomia do tile (grid da frota)

```
┌──────────────────────────────┐
│ Zeta_07        ● Seguindo  ⚔ │  nome · estado · badge de squad
│ ████████░░ 16.5/20   🍲×3    │  HP (barra+número) · sopa
│ líder Cap  4.2m   32ms       │  líder/dist · latência
│ 45.7.•.•  score 87  P1       │  proxy (IP parcial) · score · worker
└──────────────────────────────┘
```
Estados visuais do tile: normal, selecionado (borda 2px + ✓), com problema (faixa lateral
âmbar/vermelha + ícone), morto (dessaturado), sem telemetria (hachurado + "sem sinal há 12s").
O tile tem alvo de toque ≥ 44×44 px em telas de toque e 24×24 mínimos em densidade alta.

### 4.3 Layout e densidade

- 1440p: 8 colunas de tiles; 1080p: 6; abaixo de 1280: tabela compacta por padrão.
- Preferência de visão (grid/tabela) e densidade (confortável/compacta) persistida.
- Feed fixo no rodapé, altura ajustável, virtualizado.
- Nada essencial depende de hover (tooltip é reforço, não informação única).

---

## 5. Fluxos

Cada fluxo lista gatilho, caminho, erros e critério de aceite. Prioridade marcada.

### 5.1 Onboarding — **P0**

**Objetivo:** sair de zero para "frota pronta para escalar", sem mass-login acidental.

1. Wizard abre no primeiro acesso (sem proxies/contas válidos) e fica reabrível em Ajustes.
2. **Proxies:** importar; validar em lote com progresso (n de m), mostrando falha por proxy e
   motivo (TCP, auth, handshake, kick VPN). Não bloqueia avançar, mas mostra "N saudáveis".
3. **Contas:** origem (Mongo/CSV), deduplicação, contagem de disponíveis.
4. **Canário:** escolhe 1 conta + 1 proxy, conecta, e a UI mostra os marcos reais: socket →
   login/registro → anti-bot (captcha de cabeças) → spawn → `/play` → sopa/refill → follow.
   Cada marco ✓/✗ com o texto do servidor. Falha no canário não permite escalar.
5. **Perfis e alertas:** defaults pré-preenchidos (formação anel, raio 3.5, abort em HP < 10,
   alerta de ban wave ≥ 5 kicks/2 min), editáveis.
6. **Teste de STOP ALL** no canário: o operador executa o gesto real; o app confirma
   "bot voltou a IDLE em 180 ms".
7. Conclusão: resumo ("43 IPs saudáveis · 50 contas · canário ok") + CTA "Conectar frota".

**Erros:** canário falha → diagnóstico do canário (usa o mesmo drawer de incidente); sem IPs
suficientes → segue para conexão parcial consciente (§5.2); wizard interrompido → retoma no
passo salvo.

**Aceite:** um operador novo chega ao canário ok em < 15 min sem ler código; nenhuma frota
pode ser iniciada sem canário aprovado e sem teste de STOP ALL.

### 5.2 Conectar frota (ramp) — **P0**

**Objetivo:** subir N bots com 1 IP por bot, em ramp, com progresso e aborto.

1. Clique "Conectar frota" → painel com: contas disponíveis, proxies saudáveis, **prévia do
   déficit** ("50 bots · 43 IPs → 43 conectam, 7 ficam de fora"), política de ramp
   (lote 1–5, intervalo 2–5 s com jitter, máx. tentativas), estimativa de duração.
2. Confirmação explícita (o texto repete os números; nada de botão genérico "OK").
3. Execução: lista por bot com estado (na fila → entrando → online / falhou + motivo),
   progresso global, botões **Pausar ramp** e **Abortar**.
4. Concluído: os que falharam vão para "Fila com problema" com causa e ação (rotacionar
   proxy, backoff, retirar conta).

**Regras:** 1:1 proxy↔bot garantido (nunca dois bots no mesmo IP); respeitar cooldown e
circuit breaker; abortar impede novos spawns e oferece encerrar os já iniciados (com
confirmação); nada de reconexão automática em loop.

**Aceite:** prévia nunca superestima capacidade; em frota simulada de 50, nenhum IP repetido;
abortar para a fila em ≤ 1 s e não cria novos sockets; falhas individuais sempre com motivo.

### 5.3 Seguir líder — **P0**

1. `F` (ou botão) abre o **seletor de líder**: busca com autocomplete de jogadores visíveis +
   bots da frota, mostrando distância/HP.
2. Escolher formação (anel/coluna/cunha), raio/espaçamento (default 3–5), opção "assistir o
   líder quando ele apanhar".
3. Escopo (seleção/squad/frota) + **Aplicar** → barra de progresso de acks.
4. Feedback: tiles mudam para "Seguindo", distância ao líder ao vivo; chip persistente
   "Frota seguindo **Cap** · anel 3.5 · [Parar]".

**Erros:** líder não encontrado/offline → botão desabilitado com motivo; líder desaparece
(entity gone > 10 s) → alerta "líder perdido" e os bots caem para `regroup` (não ficam
parados no vazio); bot falha no ack → marcado e listado no resumo da ordem.

**Aceite:** aplicar em 50 bots mostra ack individual; líder inválido nunca gera no-op
silencioso; perda de líder visível em ≤ 10 s com ação de trocar líder em 1 clique.

### 5.4 Atacar alvo — **P0**

1. `T` abre o **seletor de alvo**: busca de jogador + lista de ameaças (distância, HP, dano
   causado a mim/líder); mapa clicável como alternativa.
2. Painel de engajamento: nº de bots, slots (frente/flanco/retaguarda), perfil (pressão/combo),
   abort conditions (alvo morto, fora de alcance > N s, HP < X, líder sob ataque).
3. **Aplicar** → tiles "Em combate"; mapa mostra anel e alvo; HUD do squad mostra hit rate,
   dano, mortes, TTK e alvo atual.
4. **Recuar** (um clique) tira todos do engajamento para `retreat`/`regroup`.

**Guardrails:** alvo na party/frota é recusado com mensagem explícita ("Cap é da sua party");
alvo fora do servidor/dimensão desabilita; engajamento nunca ignora STOP ALL; sem alvo válido
o botão fica desabilitado com motivo.

**Erros:** alvo morre → ordem encerra com resumo (quem matou, dano, mortes); alvo foge > N s →
bots voltam a `follow`/`regroup` conforme configuração; bot não alcança → marcado
"sem alcance" e não fica preso em loop.

**Aceite:** ordem de ataque recusa alvo aliado; abort conditions visíveis antes de aplicar;
após o fim, resumo do engajamento com números em ≤ 1 s; nenhum bot permanece em ENGAGE após
stop.

### 5.5 STOP ALL — **P0**

Dois níveis, propositalmente distintos:

| Nível | Gesto | Efeito | Confirmação |
|---|---|---|---|
| **Parar ordens** (soft) | **`X`** para a seleção / botão "Parar" | cancela pathfinder, `swordpvp.stop()`, solta controles, estado `IDLE`; mantém conexão | nenhuma (é seguro e reversível) |
| **STOP ALL** (pânico) | botão vermelho fixo **ou** `Shift+X` | soft stop em toda a frota, pausa squads, congela novas ordens | **hold 500 ms** (mouse) / hold de 500 ms na tecla, com anel de progresso e "solte para cancelar" |
| **Desconectar frota** (destrutivo) | menu do STOP ALL | `bot.quit()` gracioso, estado `offline` | confirmação digitando `DESCONECTAR` |

Feedback: banner "Ordens paradas às 12:04:07 · 50/50 ok" com link "retomar última ordem";
qualquer bot que não confirme em 5 s aparece em destaque com "não respondeu" e ação
"forçar desconexão".

**Aceite:** p95 de toda a frota em `IDLE` ≤ 2 s após o gesto; hold-to-confirm não dispara por
clique único (teste automatizado de falso positivo); bot sem ack é destacado, nunca assumido ok.

### 5.6 Diagnosticar ban / kick — **P0 (mínimo) / P1 (central completa)**

**Gatilho:** alerta agrupado (ex.: ≥ 5 kicks/2 min), tile com problema, ou `N` (próximo
problema) no teclado.

**Tela de incidente** (drawer/página):

```
┌ Incidente INC-0142 — BAN WAVE? ────────────── 12:04:03 · 12 bots ─┐
│ Causa provável: proxy queimado (ASN datacenter)   Confiança: alta │
│ Evidência:                                                        │
│  · 12× kick "Tente remover Proxy ou VPN"                          │
│  · IPs: 9 de 12 do mesmo /24, score < 40 após 12:03               │
│  · Contas: nenhuma "banida permanentemente"                       │
│  · Retries: backoff ativo, 0 reconexões em loop                   │
│ Ações: [Rotacionar 12 proxies] [Pausar frota] [Retirar contas]    │
│        [Ver bots] [Exportar JSON]                                 │
└───────────────────────────────────────────────────────────────────┘
```

Classificação de causa (deriva de `bot-create.ts:73-95`):

| Causa | Sinal | Ação recomendada |
|---|---|---|
| Proxy queimado / VPN | "Tente remover Proxy ou VPN" | Rotacionar proxy do bot, colocar IP em cooldown |
| Conta banida | "banida permanentemente" | Retirar conta do pool (não reconectar), registrar |
| Sessão duplicada | "já está conectado" | Encerrar sessão fantasma, esperar, reconectar 1× |
| Proxy morto/latência | timeout, handshake, `end` sem kick | Revalidar proxy, trocar se falhar 2× |
| Captcha/anti-bot | `windowOpen` repetido, falha de textura | Desacelerar ramp, investigar skin/cabeça |
| Auth/credencial | `/login` falhando, registro | Corrigir credencial; não tentar em massa |
| Storm de reconexão | N retries/5 min no mesmo bot | Backoff + circuit breaker (não "forçar") |

**Circuit breaker:** se > 20% da frota cai em 5 min, a UI **pausa novas conexões
automaticamente**, mostra banner "storm detectado — frota pausada" e exige ação explícita
para retomar.

**Aceite:** em 60 s o operador identifica a causa dominante sem abrir log cru; toda causa tem
ação sugerida; alerta de 40 kicks aparece como **1** item agrupado; nenhuma ação da UI
(rotacionar/reconectar) viola cooldown ou cria retry em loop.

---

## 6. Componentes

| Componente | Papel | Estados/variantes | Notas de reuso |
|---|---|---|---|
| `TopBar` | Resumo da frota + STOP ALL | normal, incidente | KPIs derivados do snapshot |
| `FleetGrid` | 50 tiles | grid/tabela, filtros, virtualização | roving tabindex, `role=grid` |
| `BotTile` | Estado por bot | ok/executando/problema/morto/sem-sinal/selecionado | 1 s de atualização; sem animação >3 Hz |
| `SelectionBar` | Escopo das ordens | nada/seleção/squad/frota | mostra "aplicar à frota" se vazio |
| `OrderPanel` | Líder/alvo/formação/perfil | follower, attacker | valida antes de habilitar |
| `LeaderPicker` / `TargetPicker` | Autocomplete + ameaças | vazio, carregando, sem resultado, alvo inválido | lista com distância/HP |
| `AckStrip` | Resultado por bot de uma ordem | pendente/ok/parcial/falhou | clique filtra os que falharam |
| `MapCanvas` | XZ esquemático, anel, líder, alvo | 50 pts, seleção | canvas 2D, alternativa textual em tabela |
| `EventFeed` | Log de eventos | todos/problemas/combate/sistema | virtualizado, `role=log` |
| `AlertBanner` | Incidente crítico | ban wave, storm, pool baixo | persistente até resolver |
| `IncidentDrawer` | Diagnóstico + ações | por causa | evidência + export JSON |
| `BotDrawer` | Detalhe do bot | online/offline | log tail 200 linhas |
| `ProxyTable` | Saúde do pool | ok/suspeito/queimado | cooldown e sticky visíveis |
| `RampWizard` | Conectar frota | prévia/execução/concluído | déficit explícito |
| `OnboardingChecklist` | Setup | passo atual/concluído | gate do canário |
| `HoldButton` | Ação destrutiva | idle/armando/confirmado | 500 ms, cancelável |
| `CommandPalette` | Verbos por texto | — | `follow Cap`, `attack X 5`, `stop all` |
| `Toast` | Feedback curto | info/atenção/erro | máx. 1/s, crítico persistente |
| `EmptyState` | Frota vazia/offline | variantes | CTA para onboarding |

Regras transversais: toda ação assíncrona tem estado de carregando e de erro; todo número
tem tooltip com o valor absoluto e o instante; nenhum componente depende de cor sozinho.

---

## 7. Atalhos de teclado

Ativos quando o foco não está em um campo de texto; remapeáveis; visíveis em `?`.

| Tecla | Ação | Escopo |
|---|---|---|
| `?` | Ajuda de atalhos | global |
| `Ctrl/⌘+K` | Command palette | global |
| `1`–`5` | Abas Frota/Squad/Proxies/Incidentes/Ajustes | global |
| `/` | Focar filtro/busca | global |
| `←↑→↓` ou `J/K` | Navegar tiles | grid |
| `Space` | Marcar/desmarcar tile | grid |
| `Shift+↑/↓` | Estender seleção | grid |
| `A` | Selecionar todos visíveis | grid |
| `Enter` | Abrir drawer do bot | grid |
| `F` | Seguir líder (abre seletor) | seleção/frota |
| `T` | Atacar alvo | squad/seleção |
| `R` | Recuar do combate | squad |
| `X` | Parar ordens (soft stop) | seleção |
| `Shift+X` | STOP ALL (hold 500 ms) | frota |
| `P` | Pausar/retomar bot | seleção |
| `O` | Rotacionar proxy | seleção |
| `N` | Ir ao próximo bot com problema | frota |
| `M` | Silenciar alertas sonoros | global |
| `Esc` | Fechar drawer/palette; desmarcar | global |

Conflitos: nenhum atalho de letra única dispara com foco em input, textarea ou palette; `X`
não interrompe digitação de chat (não há chat de controle na UI).

---

## 8. Alertas

### 8.1 Regras (default, editáveis em Ajustes)

| ID | Condição | Severidade | Agrupamento | Canais | Ação |
|---|---|---|---|---|---|
| `ban_wave` | ≥5 kicks/2 min OU ≥20% da frota em 5 min | Crítico | 1 item, contador | banner + feed + som + circuit breaker | Pausar frota / rotacionar |
| `proxy_burned` | kick classe VPN | Atenção | por IP | tile + feed | Rotacionar proxy |
| `account_banned` | "banida permanentemente" | Crítico | por conta | banner + feed | Retirar conta |
| `reconnect_storm` | ≥3 retries do mesmo bot/5 min | Atenção | por bot | tile + feed | Ver backoff |
| `proxy_pool_low` | saudáveis < bots online | Atenção | 1 | banner | Abrir Proxies |
| `worker_crash` | worker saiu | Crítico | por worker | banner | Reiniciar worker |
| `telemetry_stale` | sem snapshot > 5 s | Atenção | 1 | banner | Ver Hive/worker |
| `leader_lost` | líder não visível > 10 s | Atenção | 1 | feed + chip | Trocar líder |
| `squad_wipe` | ≥50% do squad morre em 30 s | Atenção | 1 | feed | Recuar / ver combate |
| `heal_failed` | HP < 10 e sem sopa > 30 s | Atenção | por bot | tile | Ir ao bot |
| `captcha_loop` | ≥2 captchas falhos seguidos | Atenção | por bot | tile + feed | Desacelerar / investigar |
| `engage_timeout` | alvo fora de alcance > N s | Info | 1 | feed | — (auto-abort) |
| `bot_dead` | morte isolada | Info | agregado 1/min | feed | — |

### 8.2 Comportamento

- **Dedupe por chave** (`causa:escopo`) com janela de agrupamento; contador e "última vez".
- **Escada de severidade**: Info (feed), Atenção (tile + feed, toast opcional), Crítico
  (banner persistente + som se ligado). Crítico ignora "não perturbe".
- **Máx. 1 toast por segundo**; toasts informativos somem em ≥ 8 s e têm fechar; crítico não
  expira sozinho.
- **Som opcional** e distinto para crítico; nunca é o único canal.
- **Silenciar** (`M`) silencia som/toast por 15 min, não o banner nem o feed; estado visível.
- **Canais externos (P2):** webhook/Discord para Crítico, com o mesmo payload do incidente.
- Todo alerta tem link direto para a evidência e para a ação (§5.6).

---

## 9. Acessibilidade

Meta: **WCAG 2.2 AA** na operação essencial, com foco em uso prolongado.

- **Teclado**: 100% das ações alcançáveis; foco visível (anel ≥ 2 px, contraste ≥ 3:1);
  `FleetGrid` com `role=grid`/`gridcell` e roving tabindex; `Esc` fecha overlays; sem
  armadilha de foco; ordem de foco = ordem visual.
- **Leitor de tela**: cada tile tem nome acessível completo ("Zeta_07, seguindo, HP 16,5 de
  20, líder Cap a 4,2 metros, proxy score 87"); feed como `role=log` com `aria-live=polite`;
  mudanças em massa são **resumidas** ("12 bots caíram") para não spammar; crítico usa
  `assertive` uma única vez; STOP ALL anuncia o resultado.
- **Cor**: estado = ícone + texto + cor; paleta segura para daltonismo (azul/âmbar/vermelho
  com formas distintas); contraste de texto ≥ 4,5:1 (≥ 3:1 para texto grande e ícones).
- **Movimento**: respeitar `prefers-reduced-motion` (desliga pulsos do mapa e transições);
  nada pisca > 3×/s (WCAG 2.3.1); animação de "sem sinal" é estática quando reduzida.
- **Zoom/reflow**: 200% sem perda de função; reflow a 320 px de largura (vira tabela/lista);
  unidades em `rem`; números tabulares.
- **Alvos**: ≥ 24×24 px (grid dense) e ≥ 44×44 px em toque; espaçamento adequado.
- **Sem dependência de hover/drag**: tooltips têm equivalente em foco e no drawer; mapa tem
  controles de teclado e visão em tabela.
- **Tempo**: nada expira sem aviso; cooldowns e "hold to confirm" têm alternativa por teclado
  com a mesma duração e feedback; sem timeout de sessão que derrube a operação.
- **Texto**: pt-BR, datas/horas com locale, relativo + absoluto no tooltip; erros dizem o que
  aconteceu, por quê e o que fazer (sem código de erro cru sozinho).
- **Modo observador**: somente leitura (sem STOP ALL), útil para acompanhar sem risco.

---

## 10. Contrato de dados que a UI exige (requisitos para Hive/Telemetria)

Não é código; é o mínimo que o dashboard precisa para os fluxos acima. Deve bater com
`src/control/protocol.ts` (dono: APIControl) — se divergir, o protocolo vence e este doc é
atualizado.

**`BotSnapshot`** (1 Hz por bot; posição 2 Hz quando mapa/seleção ativos): `botId`, `nick`,
`workerId`, `state` (vocabulário §3.1), `health`, `food`, `position{x,y,z}`, `yaw`,
`server/mode`, `proxy{id, ipMasked, score, latencyMs, asnType}`, `session{connectedAt,
retries, cooldownUntil, kickCause?}`, `squad{id, slot}`, `leader{name, dist}`, `target{name,
dist, hp}`, `inventory{stew, sword, armor}`, `metrics{kills, deaths, hits, damageDealt,
damageTaken, ttk}`, `lastEventAt`.

**Eventos** (push): `bot.state.changed`, `bot.kicked{cause, text}`, `bot.dead`, `bot.auth`,
`bot.captcha`, `proxy.health`, `order.ack{orderId, botId, ok, reason}`, `worker.crashed`,
`telemetry.stale`, `squad.engagement.ended{summary}`, `fleet.circuit_breaker`.

**Ordens** (com `orderId` e ack por bot): `fleet.connect{count, rampPolicy}`,
`fleet.stop{level: soft|hard}`, `fleet.pause`, `bot.follow{leaderId, formation, radius}`,
`bot.attack{targetId, slots, profile, abort}`, `bot.stop`, `bot.pause`,
`bot.rotateProxy`, `bot.disconnect`, `account.retire`, `proxy.revalidate`, `proxy.block`.

**Requisitos**: ack dentro de 2 s (timeout gera "não respondeu", nunca ok implícito); todo
evento com timestamp e causa classificada; log tail por demanda (ring buffer 200 linhas/bot);
nenhum campo sensível (senha, string de conexão) no payload; erros sempre com `reason`
legível, não stack trace cru.

---

## 11. Performance e escala

| Alvo | Meta |
|---|---|
| Frota | 50 bots (projetar para 100 sem redesenho) |
| Carga de telemetria | 50 snaps/s + 100 posições/s; UI agrupa por frame (rAF) |
| Latência ordem → ack visível | ≤ 2 s p95 (50 bots) |
| STOP ALL → todos em IDLE | ≤ 2 s p95, com destaque de não respondedores em 5 s |
| Atualização de tile | ≤ 250 ms após mensagem WS |
| Render inicial (frota cheia) | ≤ 1 s em rede local |
| Feed | virtualizado (200 linhas em tela), suporta 5k eventos/min sem travar |
| Reconexão de WS | automática com backoff visível ("reconectando…"), sem perder ordem em voo (fila) |

---

## 12. Priorização

### P0 — operar 50 bots com segurança

1. Grid/tabela da frota com estados, HP, proxy e latência (S2).
2. Seleção multi-bot (clique, shift, `A`) + barra de escopo.
3. Ordens: **seguir líder**, **atacar alvo**, **parar** com ack por bot e falha visível.
4. **STOP ALL** com hold-to-confirm + "desconectar frota" separado.
5. Conectar frota com prévia de déficit, ramp, 1:1 proxy, pausar/abortar.
6. Canário obrigatório no onboarding antes de escalar.
7. Event feed + alertas críticos (ban wave, storm, pool baixo) agrupados.
8. Diagnóstico mínimo de kick/ban: causa classificada + ação sugerida (S4/S6 reduzidos).
9. Drawer do bot com estado, HP, proxy e ações imediatas.
10. Teclado: `?`, `Ctrl/⌘+K`, `F`, `T`, `X`, `Shift+X`, `N`, `Esc`, navegação no grid.
11. Contrato de dados §10 implementado; detecção de telemetria parada.
12. Acessibilidade base: foco visível, teclado, cor não exclusiva, `aria-live`, contraste AA.

### P1 — eficiência e diagnóstico completo

1. Console de Squad (S3): slots, anel, abort conditions, métricas de engajamento.
2. Mapa 2D com líder/alvo/anel e visão tabular equivalente.
3. Central de Incidentes (S6): agrupamento, timeline, circuit breaker, export JSON.
4. Tabela de Proxies (S5) com score, cooldown, sticky, revalidar/rotacionar/bloquear.
5. Command palette com verbos (`follow Cap`, `attack X 5`, `stop all`).
6. Onboarding completo com checklist persistido e retomada.
7. Fila "com problema" pós-ramp com ações em lote.
8. Filtros/sort (estado, squad, proxy, HP) e visão tabela densa.
9. Leitor de tela polido (resumos de mudança em massa), tema claro, densidade.
10. Modo observador (somente leitura) e modo demo com frota simulada (base de validação de UX).
11. Regras de alerta editáveis, silenciar, som opcional.

### P2 — conveniência e escala

1. Webhook/Discord para alertas críticos.
2. Histórico/replay de sessão e comparação de perfis de combate.
3. Visão multi-host (Hive + workers em hosts diferentes).
4. Mobile: status + STOP ALL + alertas.
5. i18n (EN) e tema alto contraste dedicado.
6. Export de relatório de operação (uptime, kicks, bans, win rate por squad).

---

## 13. Critérios de aceite globais

Validáveis com **frota simulada** (mock de Hive/worker), sem tocar no Mush:

1. **Estado**: com 50 bots simulados, a home mostra 50 tiles/tabela em ≤ 1 s, com estado,
   HP, proxy e latência corretos.
2. **Ordens com ack**: toda ordem exibe resultado por bot; nenhuma ordem termina "ok" sem ack;
   timeout vira "não respondeu" com ação.
3. **Pânico**: STOP ALL coloca 50/50 em IDLE em ≤ 2 s p95; clique único não dispara; bot
   travado é destacado em 5 s.
4. **Ramp seguro**: prévia mostra déficit; nenhum IP com dois bots; abortar interrompe a fila
   em ≤ 1 s; falha individual sempre com causa.
5. **Ban/kick**: 40 kicks iguais geram 1 alerta agrupado; causa dominante identificável em
   ≤ 60 s; toda causa tem ação; circuit breaker pausa a frota sem retry em loop.
6. **Alvo/líder**: alvo aliado é recusado com mensagem clara; líder perdido gera alerta e
   fallback, nunca no-op silencioso; abort conditions visíveis antes de aplicar.
7. **Onboarding**: canário + teste de STOP ALL são gates; nenhuma frota escala sem eles.
8. **Teclado**: todos os fluxos P0 executáveis sem mouse; foco visível; nenhum atalho
   dispara dentro de input.
9. **A11y**: contraste AA verificado; leitor de tela anuncia mudança de estado sem spam;
   200% zoom e 320 px sem perda de função; `prefers-reduced-motion` respeitado.
10. **Resiliência**: queda do WS mostra "reconectando", reidrata o estado e não perde a ordem
    em voo; telemetria parada > 5 s vira alerta explícito.
11. **Sem segredos**: nenhuma senha/conexão exposta em UI, log do dashboard ou export.

### Plano de validação (P0)

- Harness de frota simulada (50 bots fake) alimentando o contrato §10.
- Cenários roteirizados: ramp com déficit → follow → attack com 10 bots → stop all →
  40 kicks simultâneos → reconexão de WS → 200% zoom/teclado.
- Medir: tempo até estado correto (1/2/3/5), taxas de ack, falsos positivos do hold,
  contagem de alertas (deve ser 1 para o incidente em massa), navegação só-teclado.

---

## 14. Riscos e questões abertas

- **Ação destrutiva vs pânico**: hold de 500 ms pode atrasar um stop real. Mitigação: soft
  stop (`X`) instantâneo na seleção; STOP ALL é frota inteira e vale o atraso. Validar com o
  operador.
- **Líder real (jogador)**: jogador pode sair/entrar; definir fallback padrão (`regroup` vs
  `idle`) com o time de comportamento.
- **Alerta de ban**: classificação depende do texto de kick; mudanças de mensagem do servidor
  exigem mapeamento tolerante e "desconhecido" com evidência, nunca ação automática.
- **Modo demo**: precisa ser claramente rotulado para ninguém confundir frota simulada com real.
- **Multi-operador**: escopo é 1 operador; se houver 2, definir dono do STOP ALL e trilha de
  auditoria (P2).
- **Custo de telemetria**: posição 2 Hz × 50 é barato, mas log streaming pode pesar; manter
  tail por demanda.
