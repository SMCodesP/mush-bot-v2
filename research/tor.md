# Pesquisa: Viabilidade de TOR para Bots (`mush-bot`)

> Contexto: frota de ~50 bots Mineflayer (Minecraft 1.8.9) operando no Mush (`br.mush.com.br` / `131.196.198.49:25568`), conforme [BRIEFING.md](../docs/BRIEFING.md) e [ARQUITETURA.md](../docs/ARQUITETURA.md).
> Ferramenta complementar: [tools/tor-probe.ts](../tools/tor-probe.ts) (probe SOCKS5 em `127.0.0.1:9050`, **sem conectar ao Mush**).

---

## Veredito Executivo

| Caso de uso | Veredito | Motivo principal |
|---|---|---|
| **Gameplay / PvP (1.8.9)** | **NÃO SERVE** | Latência alta e variável (100–500+ ms, jitter severo), quedas/rotação de circuito TCP em sessão persistente, e bloqueio em massa de exit nodes por anti-VPN. |
| **Frota simultânea (50 bots)** | **NÃO SERVE** | Exit nodes limitados (~1.000–2.000 IPs públicos conhecidos), colisão de IP entre bots, e alta chance de kick/ban em cascata. |
| **Cadastro / registro throttled (HTTP/API)** | **SERVE COM RESSALVAS** | Útil apenas para isolar IP de origem em registros espaçados (com backoff/jitter e rotação via `SocksPort` / `IsolateSOCKSAuth`), **desde que** o alvo não bloqueie exit nodes Tor nem exija verificação de reputação estrita (CAPTCHA agressivo / ASN residencial). |

---

## 1. Latência e Jitter (Impacto no Minecraft 1.8.9 / PvP)

- **Arquitetura de 3 saltos (Guard → Middle → Exit):** todo pacote trafega por pelo menos três relays voluntários geograficamente distribuídos antes de atingir o destino (e retorna pelo mesmo caminho).
- **RTT típico:** 150 ms a 600+ ms (comparado a ~15–40 ms em ISP residencial brasileiro até São Paulo/BR).
- **Jitter e picos:** circuitos compartilham banda com outros usuários da rede Tor; congestionamento em um único relay causa spikes de >800 ms.
- **Impacto no PvP 1.8.9:**
  - O combate 1.8.9 depende de timing de 10 ticks (~500 ms de invulnerabilidade), W-tap, strafe e predição de posição por velocidade + ping (`ARQUITETURA.md`, §8).
  - Com RTT de 250–500 ms e jitter alto, o bot perde janela de hitstun, erra predição de knockback, sofre rubberbanding e toma timeout (`keepalive` do protocolo Minecraft) sob carga.
  - Além disso, o protocolo Minecraft sobre TCP sofre com *head-of-line blocking*: perda de pacote em qualquer salto da rede Tor trava a leitura de chunks, entidades e dano até retransmissão.

## 2. Estabilidade de Circuito TCP

- **Duração e rotação padrão (`MaxCircuitDirtiness`):** por padrão, o Tor cria novos circuitos a cada ~10 minutos para novas conexões, mas conexões TCP já abertas permanecem no circuito antigo até fecharem ou o relay cair.
- **Quedas involuntárias:** relays são operados por voluntários; reinícios, saturação de CPU/descritores ou perda de conectividade em qualquer um dos 3 nós derruba o stream TCP imediatamente (`EOF` / `ECONNRESET`).
- **Efeito em bots persistentes:**
  - Sessões alvo do `mush-bot` são de 20–90 minutos contínuos (`ARQUITETURA.md`, §4). A probabilidade de um circuito de 3 saltos cair ou degradar drasticamente dentro de 60 minutos é significativamente maior que em uma conexão direta ou proxy ISP estático.
  - Quando o circuito cai, o bot reconecta em um **novo exit node** (outro IP). Para servidores de jogo, troca súbita de IP para a mesma conta em segundos é um sinal clássico de proxy/account-sharing e dispara anti-bot/kick.
- **Nota sobre `IsolateSOCKSAuth`:** o Tor suporta isolamento de circuito por credencial SOCKS5 (`username:password` distintos na porta `127.0.0.1:9050`), o que permite dar um circuito diferente por bot/tarefa sem subir 50 daemons. Porém, isso **não** impede dois circuitos diferentes de escolherem o mesmo exit node popular (especialmente filtrando por país, ex.: `ExitNodes {br}`, onde há pouquíssimos exits).

## 3. Exit Nodes Bloqueados (Anti-VPN / Reputação de IP)

- **Lista pública e determinística:** todos os exit nodes da rede Tor são públicos no consenso Tor e listados em feeds gratuitos (Tor Project `exit-addresses`, Dan.me.uk, MaxMind, IP2Proxy, Spur, Cloudflare, etc.).
- **Bloqueio trivial no Mush:**
  - Conforme `ARQUITETURA.md` (§2 e §4), o Mush já bloqueia ASNs de datacenter (`test_proxies.ts` detecta `"Tente remover Proxy ou VPN"` e `"IP está restrito de entrar"`).
  - Exit nodes Tor têm reputação ainda pior que datacenters comuns: além de estarem em ASNs de hosting/VPS, aparecem em 100% das blacklists de anti-VPN/proxy.
  - Em `ExitNodes {br}`, o número de exits disponíveis é minúsculo (frequentemente < 10–20 IPs estáveis), tornando inevitável a colisão de IPs entre bots e o bloqueio imediato.

## 4. Risco de Abuso e Operação

- **Risco para o projeto (`mush-bot`):**
  - Ban em massa de contas do estoque (`accounts.created`) se usadas atrás de exit nodes já marcados pelo servidor.
  - Falso positivo de saúde no `Proxy Pool`: um exit node pode responder ao handshake TCP/SOCKS5 normalmente (como ocorre nos proxies de datacenter atuais) e ser chutado apenas na camada de login/anti-VPN do Minecraft.
- **Risco ético / de infraestrutura compartilhada:**
  - Exit nodes Tor são recursos comunitários mantidos por voluntários para privacidade e evasão de censura. Gerar tráfego contínuo de 50 bots persistentes ou tentativas repetidas de bypass/reconexão em storm degrada a rede e gera *abuse complaints* para os operadores de exit.
  - Limitar qualquer uso ao mínimo estritamente necessário (ex.: requisições HTTP esporádicas com backoff e baixa taxa) evita sobrecarregar os relays.

## 5. Onde Tor Serve vs. Onde Não Serve

### Onde NÃO serve
1. **Gameplay e PvP (1.8.9):** latência/jitter inviabilizam W-tap/strafe/combo; queda de circuito derruba partida e troca IP no meio da sessão.
2. **Qualquer conexão persistente ao `br.mush.com.br`:** exit nodes são bloqueados em massa por anti-VPN; colisão de IPs entre 50 bots é garantida.
3. **Substituto de proxy residencial/ISP:** para gameplay, a arquitetura correta continua sendo **proxy residencial/ISP estático brasileiro com sessão sticky (1 IP por bot)**, conforme `ARQUITETURA.md` §4.

### Onde PODE servir (com restrições)
1. **Cadastro / registro de contas (HTTP/API) com throttling rigoroso:**
   - Separação de contexto (`ARQUITETURA.md` §4 item 5: *"IP de cadastro diferente do IP de gameplay"*).
   - Útil apenas se o fluxo de registro aceitar IPs de exit nodes sem bloquear por ASN/reputação e sem exigir interação humana pesada.
   - Boas práticas se usado para esse fim:
     - Usar `IsolateSOCKSAuth` (credencial SOCKS5 única por tentativa) para isolar circuitos.
     - Aplicar rate-limit estrito (1 requisição a cada vários segundos/minutos, com jitter) e backoff exponencial em erros/429.
     - Nunca reutilizar o exit node de cadastro para conectar o bot ao servidor de jogo.

---

## 6. Validação local sem conectar ao Mush

O script [tools/tor-probe.ts](../tools/tor-probe.ts) verifica localmente a disponibilidade do daemon Tor em `127.0.0.1:9050` (SOCKS5) e mede:
- Conectividade TCP à porta SOCKS5 local (`127.0.0.1:9050`).
- Handshake SOCKS5 e resolução/conexão via Tor a um endpoint de diagnóstico benigno (por padrão `check.torproject.org:443` ou alvo configurável via CLI/env, **nunca** o Mush).
- Latência (RTT em ms) em múltiplas amostras para observar jitter e estabilidade de circuito.
- Detecção clara quando o serviço Tor local não está em execução (`ECONNREFUSED`), sem falhas silenciosas.
