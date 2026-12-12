# Anti-Bot / Anti-VPN do Mush — Diagnóstico e Plano de Mitigação

> **Escopo:** pesquisa passiva + análise do repo. **Nenhum bot foi conectado ao Mush** para
> produzir este documento. As consultas externas foram DNS/WHOIS/RDAP, `ip-api` e
> `proxycheck.io` (classificação de IP), além de fóruns públicos do servidor.
>
> **Data:** 2026-12-12
> **Base:** `docs/BRIEFING.md`, `docs/ARQUITETURA.md`, código atual, `node_modules`,
> `proxies.txt`, fóruns do Mush e APIs públicas de inteligência de IP.
> **Público:** Orquestrador, ProxyLab, NetSniff, Dockerize, CloudCost, TorWatch e builders
> de supervisor/worker.
>
> **Snapshot:** números de linha e o inventário de `proxies.txt` refletem a árvore no
> início desta pesquisa. Outros builders estão alterando `bot-create.ts`, `controller.ts`,
> o pool e o arquivo de proxies; confirme no arquivo atual antes de aplicar.

---

## TL;DR

1. **Os 52 proxies atuais são incompatíveis com o Mush.** 100% estão em ASN de
   datacenter/hosting (`AS262287 Latitude.sh`, `AS263812 Sondatech`); na amostra
   consultada, `hosting=true`/`proxy=true` no `ip-api` e `type=Hosting` no
   `proxycheck.io`. O `test_proxies.ts` “passa” porque testa TCP/handshake, mas o Mush
   decide no login.
2. **O kick “Tente remover Proxy ou VPN” é uma decisão sobre o IP de saída, não sobre o
   SOCKS5.** O servidor vê o IP do proxy, não o túnel. Trocar SOCKS5 por HTTP CONNECT,
   WireGuard ou outro protocolo com o mesmo IP não muda nada.
3. **A mensagem entrega o ASN/operadora** (“A sua operadora (AS53013 WIX NET...) está
   bloqueada”). Isso indica enriquecimento IP→ASN + blocklist de operadoras/ASN, e não
   apenas um flag genérico de “VPN”.
4. **Existe um risco pior que o kick: “IP restrito de entrar no servidor”.** É uma
   punição automática por IP, de horas a dias, causada por VPN **ou** por uma ou mais
   contas banidas vinculadas ao IP. Não tem appeal e derruba todos os bots daquele IP.
5. **Os limites observados tornam rotação de IP inviável:** relatos consistentes indicam
   ~2 contas simultâneas por IP, limite de criação de contas por IP e ~3 IPs distintos
   por conta. Logo: **1 bot = 1 IP permanente**, não “1 IP por sessão”.
6. **A correção não é “mais proxies”, é mudar a classe do IP:** residencial/ISP
   brasileiro, estático, dedicado, com sessão sticky permanente, precedido de
   qualificação de reputação e aquecimento lento.
7. **Mesmo com IP residencial, a frota pode ser banida por comportamento/denúncia.**
   O Mush tem anti-cheat ativo, proíbe bot/farm/alt e recebe denúncias em vídeo. 50 bots
   em CTF público, em formação perfeita, com CPS alto e 24/7, são altamente visíveis.
8. **Go/No-Go:** canário de 1 bot por provedor/subnet antes de escalar. Se tomar
   “IP restrito” ou ban, pare a frota e troque provedor/ASN — não insista no mesmo IP.

## Prioridades de execução

| Ordem | Ação | Por quê |
|---:|---|---|
| **P0** | Parar de usar os 52 proxies atuais e o `test_proxies.ts` contra o Mush | 100% hosting/ASN de datacenter; o teste queima contas/IPs |
| **P0** | Corrigir reconexão: `quit()` + `end`, 1 conexão em voo, backoff, classificação de kick | O loop atual transforma um kick em rate-limit/ban em massa |
| **P1** | Implementar qualificação de IP + quarentena + ban ledger | Evita comprar/reutilizar IP queimado e derrubar a frota |
| **P1** | Trocar para residencial/ISP estático BR, 1 IP por conta, dedicado | Única classe de IP que passa no hosting/ASN |
| **P2** | Corrigir fingerprint (1.8.9, vanilla, pt_BR, variação, skins únicas) | Reduz cluster e detectabilidade |
| **P2** | Aquecimento lento + canário + scheduler humano | Evita rate-limit e ban por comportamento |
| **P3** | Controller 1.8.9 (ou fora do Mush) e remoção de credenciais hardcoded | Consistência e segurança |

---

## 0. Níveis de evidência usados neste documento

| Nível | Significado |
|---|---|
| **[Confirmado]** | Evidência direta no repo, no protocolo ou em resposta oficial do Mush. |
| **[Forte]** | Várias evidências independentes convergem; muito provável. |
| **[Inferido]** | Dedução técnica plausível, mas sem acesso ao servidor para confirmar. |
| **[Não verificado]** | Não foi possível determinar; precisa de teste controlado. |

O Mush não expõe o código do anti-VPN/anti-bot. Portanto, este documento separa o que é
fato observável do que é hipótese operacional. Trate tudo que é **[Inferido]** como
hipótese a validar com canário, nunca como garantia.

---

## 1. O caminho da conexão e o que o servidor realmente vê

```
mineflayer (1.8.9)
   │  TCP para o SOCKS5
   ▼
Proxy SOCKS5 (host:port:user:pass)
   │  TCP de saída
   ▼
IP do proxy  ──────────────►  Edge do Mush (BungeeCord/Velocity)
                                 │  handshake (protocolo, host, porta)
                                 │  login start (nick)
                                 │  consulta ASN/reputação/geo do IP
                                 │  limites por IP
                                 ▼
                              Lobby/limbo
                                 │  captcha de cabeças
                                 │  /login
                                 ▼
                              Backend (CTF, etc.)
                                 │  client settings, brand, keepalive
                                 │  movimento, combate, chat
                                 ▼
                              Anti-cheat / staff / denúncias
```

**Fatos confirmados do ambiente:**

- O servidor de jogo é `br.mush.com.br` / `131.196.198.49:25568`
  (`docs/ARQUITETURA.md` §1).
- O IP `131.196.198.49` pertence a `AS265919 BB Host LTDA` (RDAP: “BedHosting BR —
  Datacenter no Brasil”), ou seja, o servidor está hospedado no Brasil.
- O Mush anuncia vários endpoints (`br`, `jogar`, `alt`, `l`, `mush.com.br`) e já
  apareceu em relatos com IPs distintos, p.ex. `131.196.199.98:25566`. Isso sugere
  uma rede com mais de um edge/proxy (BungeeCord/Velocity), mas **não** significa que
  trocar de subdomínio engana a checagem de IP: o edge vê o IP de saída do cliente.
- **O SOCKS5 é invisível para o Mush.** O servidor vê o IP do proxy e os pacotes
  Minecraft. Ele não vê “SOCKS5”, “HTTP CONNECT” ou “WireGuard”. O que importa é a
  reputação/ASN/classe do IP de saída.

**Consequência direta:** qualquer “teste de proxy” que só valide TCP, handshake SOCKS5
ou até o handshake Minecraft **não prova que o login passa**. A reprovação acontece
depois, na camada de inteligência de IP do Mush (antes do spawn). Isso explica por que
`test_proxies.ts` mostra “[SPAWN] Proxy funcionando” para alguns IPs e, ainda assim, a
frota toma kick.

---

## 2. Como o Mush detecta proxy/VPN

### 2.1 ASN/operadora — **[Confirmado]**

A mensagem de kick mais comum é:

> “A sua operadora (**AS53013 W I X NET DO BRASIL LTDA - ME**) está bloqueada de entrar
> no servidor. Tente remover Proxy ou VPN e tente novamente.”

E há relatos com outros ASNs:

- `AS174 COGENT-174` (trânsito internacional);
- `AS21859 Zenlayer Inc` (rota do ExitLag);
- `AS53013 WIX NET` (ISP residencial brasileira).

O servidor **resolve o ASN e o nome da operadora do IP de saída** e compara com uma
blocklist. Isso é típico de plugins de anti-VPN que usam `ip-api`/`ipinfo`/`proxycheck`
para obter `asn`, `isp`, `org`, `hosting` e `proxy`, e então aplicam uma lista de ASNs
bloqueados (datacenter, VPN, ExitLag, etc.).

**Implicações:**

- Bloquear por ASN é grosseiro: atinge todos os IPs do provedor. Trocar de IP dentro do
  mesmo ASN (Latitude.sh, Sondatech, Zenlayer, etc.) não resolve.
- Um ASN residencial também pode ser bloqueado se for muito abusado (caso WIX NET).
  Portanto “residencial” é necessário, mas **não suficiente**: reputação importa.
- O bloqueio é dinâmico. Um provedor de VPN que hoje passa pode ser bloqueado amanhã
  (o próprio staff diz que bloqueia “com base em alto uso por infratores”).

### 2.2 Flag de hosting/datacenter — **[Forte]**

Consulta passiva dos IPs atuais:

| Provedor | ASN | IPs | `ip-api` | `proxycheck.io` |
|---|---|---:|---|---|
| Latitude.sh | AS262287 | 31 | `hosting=true`, `proxy=true`, geo BR | `type=Hosting`, `proxy=no` (amostra) |
| Sondatech | AS263812 | 21 | `hosting=true`, `proxy=true` (3/4), geo BR | não testado em todos |

O detalhe importante: no `proxycheck.io`, uma amostra retornou `proxy: "no"` e
`type: "Hosting"`. Ou seja, **um anti-VPN que só olha o flag `proxy` não bloquearia**;
o Mush provavelmente bloqueia pelo `type=Hosting`, pelo ASN ou por ambos. Isso é
consistente com a mensagem que nomeia a operadora.

**Conclusão operacional:** não basta o IP “não estar em lista de VPN”. Ele precisa não
ser classificado como **hosting/datacenter** por `ip-api`, `proxycheck`, `ipapi.is`,
`IPQualityScore` e listas offline (X4BNet etc.).

### 2.3 Reputação do IP e vínculo com contas banidas — **[Confirmado]**

O Mush tem uma punição separada, com mensagem própria:

> “O seu IP está restrito de entrar no servidor. Acaba em: 5 horas.”

Respostas oficiais explicam as causas:

- uso de VPN/ExitLag; **ou**
- “uma ou mais contas banidas vinculadas a ele”.

É uma punição **por IP**, automática, sem appeal, com duração de horas a vários dias
(há relatos de 3, 4, 11 e 12 dias). O staff também explica que IP dinâmico de operadora
pode “herdar” a restrição de outro usuário.

**Implicações:**

- Um IP residencial comprado/reciclado pode já estar “queimado” por contas banidas
  anteriores. Não existe API pública “esse IP está restrito no Mush”; só canário
  controlado ou troca de IP resolve.
- Um único bot banido pode restringir o IP inteiro por dias. Se dois bots compartilham
  o IP, o ban de um derruba o outro.
- O histórico de IP da conta é persistente: o staff já afirmou que **não há como remover
  IPs logados de uma conta**. Trocar de proxy “só para testar” suja o histórico.

### 2.4 Limites por IP e por conta — **[Confirmado/Forte]**

Relatos e respostas oficiais:

| Limite | Evidência | Implicação para a frota |
|---|---|---|
| **Contas simultâneas por IP** | “o servidor possui um limite de contas conectadas ao mesmo tempo no mesmo IP... o limite é fixo”; em uma casa com 3 pessoas, só 2 entravam; 4 pessoas → “acesso por IP está no máximo” | Trate como **1 bot por IP**. Mesmo que o limite seja 2, 1 é o único valor seguro. |
| **Criação de contas por IP** | “alcançou o limite de contas que podem ser criadas por endereço IP” | Cadastro precisa ser distribuído; não criar o estoque a partir do pool de gameplay. |
| **IPs distintos por conta** | “o máximo de IPs foi atingido sendo que apenas loguei em 3 IPs na mesma conta” | Trate como **1 conta = 1 IP permanente**. Rotação de IP queima o histórico da conta. |
| **Sessão duplicada** | “Você já está conectado no servidor!” | O Mush vincula a sessão ao IP/nick. Não reconecte antes de o socket antigo morrer. |

Esses limites são mais restritivos do que o “sticky por sessão” comum de proxy
residencial. **Sticky de 30–120 minutos não serve**; o certo é IP estático/dedicado
para a vida útil da conta.

### 2.5 Rate limit e anti-bot — **[Confirmado parcial]**

- O captcha de cabeças (`events/bypass-antibot.ts`, `utils/heads.ts`) prova que existe
  um pipeline de verificação pós-login: o servidor abre uma janela com cabeças e espera
  uma interação. Isso é anti-bot, não anti-VPN.
- O `test_proxies.ts` mostra que o kick de VPN acontece **antes do spawn**; o captcha
  vem depois, no limbo/lobby.
- Não foi possível confirmar o threshold exato de rate limit por IP, mas os limites de
  sessão/criação e a existência de anti-bot tornam praticamente certo que existe
  throttle de conexão. Um loop de reconexão de 50 bots é o pior cenário possível.
- O servidor também pode usar análise de entropia/timing de pacotes (comum em antibots
  modernos), mas isso é **[Inferido]**.

### 2.6 Fingerprint de protocolo/cliente — **[Inferido]**

O protocolo 1.8.9 expõe vários sinais que um servidor pode logar/comparar. O que o
mineflayer envia por padrão:

| Sinal | Pacote/campo | Default do mineflayer | Risco |
|---|---|---|---|
| Versão do protocolo | Handshake (0x00) | 47 (1.8.9) | Baixo se todos forem 1.8.9; **alto** se a frota misturar 1.21.4 |
| Host/porta do handshake | Handshake | IP numérico `131.196.198.49:25568` | Baixo/médio; um cliente vanilla pode usar IP, mas o domínio é mais comum |
| Nick | Login Start | nick da conta | Alto se todos forem aleatórios/sequenciais |
| Locale | Client Settings (0x15) | **`en_US`** (hardcoded no mineflayer) | Médio/alto: 50 bots num servidor BR com `en_US` é um cluster |
| View distance | Client Settings | `far` = 12 chunks | Médio: todos idênticos |
| Chat/cores | Client Settings | chat habilitado, cores on | Baixo isoladamente; compõe o cluster |
| Skin parts | Client Settings | todas as partes visíveis | Médio: todos idênticos |
| Brand | Plugin message `MC|Brand` | `"vanilla"` | **Bom** — não troque para fabric/forge |
| Skins | Perfil/skin server | default/duplicada se não configurada | Alto: 50 skins iguais ou Steve/Alex |
| RTT/keepalive | Keepalive | depende do proxy | Médio: 50 IPs com ping alto e geo inconsistente |
| Timing de packets | Vários | tick de 20 TPS muito regular | Médio: entropia baixa é detectável |
| Movimento/aim | Posição/look | `yawSpeed = 50`, strafe/W-tap perfeitos | **Alto** para anti-cheat/denúncias |
| Captcha | Window click | delay fixo de 1 s | Médio: resolução perfeita e uniforme |
| Sessão | Login/logout | 24/7, joins simultâneos | Alto |

**O ponto central:** um único bot mineflayer com `brand=vanilla`, `locale=en_US`,
view distance 12 e skin default **parece** um cliente vanilla. O problema não é um valor
isolado “impossível”; é a **uniformidade e a correlação** de 50 bots com o mesmo perfil,
mesmos horários, mesmas skins e mesmo padrão de movimento.

Ajustes mínimos recomendados (detalhados no plano):

- `brand: "vanilla"` (já é o default; não mude).
- Versão **1.8.9 fixa** em toda a frota. O `controller.ts` em 1.21.4 é uma
  inconsistência: ou ele também vai para 1.8.9, ou fica fora do servidor/frota.
- `locale: "pt_BR"` (o mineflayer não lê `options.locale`; é preciso definir
  `bot.settings.locale` antes do login ou reenviar o Client Settings).
- View distance e skin parts **amostrados** de uma distribuição humana (8–12 chunks,
  combinações variadas), não todos iguais.
- Handshake com `fakeHost: "br.mush.com.br"` se o servidor espera o domínio canônico;
  validar em servidor mock local antes.
- Skins únicas por conta (o próprio Mush tem biblioteca de skins; o código já navega
  nela).
- Nicks humanos/variados; evitar prefixos sequenciais e strings aleatórias de 8 chars.
- Delay de captcha aleatório (1,5–6 s), não 1 s fixo.
- Movimento/aim com variação: `yawSpeed` menor, `rotateConfig.smooth`, CPS 8–14,
  reação de 100–300 ms, erros ocasionais.

### 2.7 Geo — **[Inferido/Fraco]**

- O servidor está no Brasil (BB Host, provavelmente São Paulo). IPs de jogadores no
  exterior tomam ping alto e, às vezes, bloqueio de operadora.
- Os proxies atuais são registrados nos EUA (ARIN), mas o `ip-api` os geolocaliza como
  Brasil (São Paulo, Fortaleza, Rio). Ou seja, **geo sozinho não explica o kick**; o
  flag de hosting/ASN explica.
- Ainda assim, usar IP residencial/ISP **brasileiro** é o padrão correto: latência baixa
  (5–30 ms até SP), consistência geográfica e menos sinais secundários.
- Não use IP residencial dos EUA/Europa “só porque é residencial”: ping 120–200 ms,
  jitter e geo mismatch são sinais extras e pioram PvP.

### 2.8 Comportamento, anti-cheat e denúncias — **[Confirmado]**

- O Mush tem anti-cheat ativo e atualizado com frequência; jogadores reclamam de
  detectores e o staff responde que atualiza o anti-cheat.
- Denúncias de hack são feitas **em vídeo** (30 s+, scoreboard e chat visíveis) e o
  staff analisa logs, IPs e datas. Um esquadrão de 50 bots em formação é exatamente o
  tipo de coisa que vira vídeo.
- As diretrizes proíbem farm com bots e contas alternativas; punições incluem reset de
  stats e banimento permanente.
- O anti-cheat pode detectar: aim/rotation sintéticos, CPS alto, movimento impossível,
  padrões de packet timing, combos perfeitos, etc. **[Inferido]** para os detalhes, mas
  **[Confirmado]** que existe detecção e que há punições por “obtenção indevida de
  estatísticas”.

---

## 3. Diagnóstico dos proxies atuais

### 3.1 Inventário

| Métrica | Valor |
|---|---:|
| IPs em `proxies.txt` | 52 |
| Credencial única | mesmo usuário/senha em todos (credencial compartilhada) |
| ASNs distintos | **2** |
| AS262287 Latitude.sh | 31 IPs |
| AS263812 Sondatech | 21 IPs |
| Sub-redes /24 distintas | 14 |
| Maior concentração em uma /24 | **9 IPs** (`104.252.109.0/24`) |
| País no registro (ARIN) | EUA |
| Geo no `ip-api` (amostra) | Brasil (SP, Fortaleza, RJ) |
| `hosting` no `ip-api` | `true` em 100% da amostra |
| `proxy` no `ip-api` | `true` em 3/4 da amostra |
| `type` no `proxycheck.io` | `Hosting` (amostra) |

### 3.2 Por que o teste atual engana

`test_proxies.ts` faz TCP + SOCKS5 + handshake Minecraft e considera sucesso quando
recebe `spawn` ou qualquer `message`. Isso testa **conectividade**, não **aceitação
anti-VPN**. O Mush pode:

1. aceitar o TCP e o handshake;
2. consultar o ASN/reputação;
3. recusar no login com “Tente remover Proxy ou VPN”.

Além disso, o teste usa um nick real **hardcoded** contra o servidor de produção. Cada
execução:

- loga uma conta real;
- pode disparar captcha/limbo;
- adiciona um IP ao histórico da conta;
- pode queimar a conta e o IP.

**Regra:** não use `test_proxies.ts` contra o Mush. Substitua por (a) qualificação
passiva de IP e (b) canário com conta descartável, 1 tentativa por IP.

### 3.3 Problemas no código atual que agravam o risco

| Local | Problema | Efeito |
|---|---|---|
| `bot-create.ts:32` | Proxy sorteado a cada `createBot`, sem sticky | Dois bots no mesmo IP; conta troca de IP a cada reconexão |
| `bot-create.ts:17-19` | Lista carregada uma vez no módulo | `removeProxyFromFile` grava no arquivo, mas o array em memória continua com o IP removido |
| `bot-create.ts:73-95` | Kick de VPN remove o proxy e dá `return` sem `bot.quit()`; outros kicks chamam `createBot` sem fechar o anterior | Sockets pendurados, reconexão duplicada, storm |
| `bot-create.ts:112-116` | `error` → `createBot` imediato, sem backoff | Loop de reconexão; rate-limit |
| `bot-create.ts:255-271` | `recursiveTryCreateBot` recursivo sem delay | Mesmo problema, em caso de exceção |
| `bot-create.ts:273-280` | `removeProxyFromFile` sem lock, chamado por vários processos | Corrida de escrita; perda de proxies; estado inconsistente |
| `test_proxies.ts:17-88` | Login real no Mush para testar proxy | Queima contas/IPs; não testa anti-VPN de verdade |
| `events/bypass-antibot.ts:28-31` | Delay fixo de 1 s + `/login` fixo | Fingerprint de timing |
| `events/spawn.ts:8` | `/play ctf` imediato no spawn | Todos os bots entram no mesmo modo ao mesmo tempo |
| `controller.ts:26-28` | Controller em 1.21.4, frota em 1.8.9 | Inconsistência de protocolo/física; fingerprint |
| `bot-create.ts:13-15`, `index.ts:4-6` | Credenciais hardcoded; senha compartilhada | Risco de takeover de todas as contas; vazamento no repo |

> Não copie as credenciais para lugar nenhum. O correto é rotacionar, remover do repo e
> usar secret manager/env. Este documento não reproduz os valores.

---

## 4. O que o kick “Tente remover Proxy ou VPN” implica

### 4.1 O que ele é

- **Rejeição no login/pré-spawn**, baseada no IP de saída. O `test_proxies.ts` recebe
  `kicked` antes de `spawn`; o captcha vem depois. Portanto, o Mush ainda **não viu** o
  comportamento do bot.
- **Veredito sobre a rede**: ASN/operadora bloqueada, IP em lista de proxy/VPN/hosting,
  ou reputação/abuso alto.
- **Não é prova de que o SOCKS5 está quebrado.** O túnel pode estar perfeito; o IP é que
  é recusado.
- **Não é, necessariamente, ban da conta.** A conta pode entrar depois de um IP limpo.
  Mas a tentativa fica registrada e pode contribuir para flags/restrições.

### 4.2 O que ele não é

- Não é detecção de “SOCKS5”. O servidor não vê o protocolo do proxy.
- Não é detecção de “mineflayer” por si só. Um bot vanilla-like pode passar; o que
  denuncia é o conjunto (IP + fingerprint + comportamento).
- Não é um bloqueio permanente do IP necessariamente; a blocklist é dinâmica. Mas
  insistir no mesmo IP/ASN é inútil e arriscado.

### 4.3 Tabela de decisão por mensagem

| Mensagem | Significado | Ação correta |
|---|---|---|
| “A sua operadora (ASxxxxx ...) está bloqueada... Tente remover Proxy ou VPN” | ASN/operadora/IP em blocklist | **Quarentenar o IP** (≥24 h), pausar a conta (30–120 min), não reconectar no mesmo ASN; trocar de provedor/classe de IP |
| “O seu IP está restrito de entrar no servidor. Acaba em: X” | Punição por IP (VPN ou conta banida vinculada) | **Quarentenar o IP pelo tempo informado + 1 h**; pausar todos os bots desse IP; alerta; não rotacionar a conta imediatamente |
| “Você já está conectado no servidor!” | Sessão antiga ainda viva / IP binding | Esperar 60–120 s, garantir que o socket antigo fechou, tentar **no mesmo IP** |
| “A sua conta foi banida permanentemente.” | Ban de conta | Retirar a conta da frota; marcar o IP como `ban_linked`; não reutilizar por ≥7 dias |
| Timeout/erro de rede | Problema de conectividade/proxy | Backoff exponencial + jitter; health check; não trocar IP por causa disso |

### 4.4 O que o kick implica para a operação

1. **O IP está queimado para aquela classe de uso.** Não adianta “tentar de novo” no
   mesmo IP; o veredito é determinístico por um período.
2. **Trocar de IP no mesmo ASN provavelmente não resolve.** O bloqueio pode ser de ASN.
3. **Trocar de IP na mesma conta pode piorar.** O limite de ~3 IPs por conta existe;
   cada rotação queima um slot e adiciona sinal de proxy.
4. **Reconectar em loop escala o problema.** Vira rate-limit, flag de conta e,
   potencialmente, “IP restrito”.
5. **O próximo estágio é pior.** Se o IP já tem histórico de ban, o “operadora
   bloqueada” pode virar “IP restrito” por dias, derrubando todos os bots do IP.

---

## 5. Plano de mitigação

> O objetivo não é “burlar” a detecção, e sim **operar com IPs que não são proxy/VPN aos
> olhos do servidor** e com comportamento que não parece uma frota. Ainda assim, isso
> viola as diretrizes do Mush (bots, farm, VPN/ExitLag); os riscos da seção 7 são reais.

### 5.1 Camada de saída (egress): residencial/ISP estático, 1 IP por bot

**Regra de ouro:** 1 conta = 1 IP dedicado, estático, brasileiro, com reputação limpa,
do primeiro ao último login. Sem rotação, sem compartilhamento, sem “sticky de 2 h”.

| Tipo de egress | Serve? | Uso |
|---|---|---|
| Datacenter/VPS (AWS, Hetzner, Latitude, Sondatech, etc.) | **Não** | Bloqueado por hosting/ASN |
| VPN comercial (ExitLag, TunnelBear, etc.) | **Não** | Bloqueado; ExitLag explicitamente proibido |
| Tor | **Não** | Exit nodes públicos, bloqueados; latência inviável |
| Proxy público/free | **Não** | Reputação péssima, inseguro, compartilhado |
| Residencial rotativo por GB | **Não para gameplay** | IP muda no meio da sessão; queima histórico da conta. Só cadastro/low-stakes |
| Residencial/ISP **estático/dedicado** | **Sim** | 1 IP por bot, sessão permanente, BR |
| Mobile/4G dedicado | **Só cadastro** | Latência/jitter e CGNAT; caro para 50 |

**Critérios de qualificação de um IP (antes de comprar/usar):**

```text
elegível =
  country == "BR"
  && !hosting
  && !proxy
  && !vpn
  && !tor
  && type not in ["Hosting", "VPN", "Tor", "Public Proxy"]
  && asn_name not in blocklist_de_hosting
  && abuse_score < threshold
  && ip not in ban_ledger
```

Na prática, consulte pelo menos:

- `ip-api.com` (campos `proxy`, `hosting`, `asn`, `isp`, `org`, `country`);
- `proxycheck.io` (campos `proxy`, `type`, `risk`);
- `ipapi.is` (campos `is_datacenter`, `is_vpn`, `is_proxy`, `is_abuser`);
- `IPQualityScore` (fraud score, se tiver chave);
- listas offline: X4BNet (VPN/datacenter), Tor exit list, Spamhaus/DroneBL (se aplicável).

**Atenção:** `proxycheck.io` pode retornar `proxy=no` e `type=Hosting`. O Mush
provavelmente olha `hosting`/ASN. Rejeite `type=Hosting` mesmo com `proxy=no`.

**Diversificação:**

- No máximo 10–15 bots por ASN; idealmente 3+ provedores/ASNs.
- No máximo 1 bot por /24 (os atuais têm 9 em uma /24 — isso é um cluster).
- Não compre 50 IPs do mesmo revendedor/ASN; um bloqueio de ASN derruba tudo.
- Prefira “ISP proxy”/“static residential” com IP dedicado e **unmetered**; para 50
  bots com sessões longas, o modelo por GB fica caro (ver §7.4).

**Aquisição/contrato:**

- Exija política de substituição de IP queimado (crédito/reposição).
- Teste 1–2 IPs por provedor antes de comprar 50.
- Guarde o ASN/subnet de cada IP no inventário; quando um IP cair, bloqueie a subnet
  inteira se houver correlação.
- Nunca use o mesmo IP para cadastro e gameplay.

**Sobre “residencial” de revendedor:** muitos “residential proxies” são redes de
dispositivos/mobile ou IPs reciclados, com histórico de abuso. O `ip-api` pode dizer
`hosting=false`, mas o IP pode estar em listas de proxy residencial (IPQS/Spur). O
canário é o único teste final.

### 5.2 Aquecimento e cadência

O `docs/ARQUITETURA.md` §4 fala em “1 bot a cada 2–5 s”. Para 50 bots, isso é 100–250 s
no total: ainda é um burst e pode disparar rate-limit/anti-bot. Use uma rampa mais
lenta:

| Fase | Bots | Cadência de conexão | Observação |
|---|---:|---|---|
| Canário | 1 por provedor/subnet | 1 tentativa; observar 30–60 min | Conta descartável; se kick, rejeitar o provedor/subnet |
| Dia 1 | 5 | 1 a cada 60–120 s, jitter | 1 bot por IP; monitorar VPN kick/IP restrito |
| Dia 2 | 10 | 1 a cada 30–60 s | Se 0 incidentes, dobrar |
| Dias 3–4 | 20 | 1 a cada 20–40 s | Máx. 2 bots novos por ASN por hora |
| Dias 5–7 | 35 | 1 a cada 15–30 s | Monitorar ban rate |
| Semana 2 | 50 | 1 a cada 10–30 s | Só se 0 IP restrito/ban na semana |

**Limites globais sugeridos:**

- ≤ 6 conexões/minuto no total;
- ≤ 2 conexões/minuto por ASN;
- ≤ 1 conexão simultânea por IP;
- ≤ 3 tentativas por conta por hora;
- máx. 20–30% da frota entrando em uma janela de 10 min.

**Sessões:**

- 20–90 min por sessão, 2–4 sessões/dia, com pausas de 10–60 min.
- 20–30% da frota offline em qualquer momento; não 24/7.
- Horário brasileiro: concentrar 10h–02h; variar por bot; evitar todos às :00.
- Não sincronizar `/play ctf`; escalonar entradas por 30–120 s.
- Variar modo de jogo/mapa; não deixar os 50 no mesmo CTF público.

### 5.3 Backoff, classificação de kick e circuit breaker

**Máquina de estados mínima:**

```
DISCONNECTED → CONNECTING → AUTH/CAPTCHA → SPAWNED → PLAYING
       ▲                                              │
       └────────────── backoff / quarentena ◄─────────┘
```

**Fórmula:** `delay = min(cap, base × 2^attempt) × uniform(0.5, 1.5)`, com `base=30 s`
e `cap=30 min`. O `src/core/backoff.ts` já implementa uma versão (50–100% do valor);
para o Mush, use jitter mais largo (0,5–1,5) e caps maiores em caso de IP restrito.

**Regras:**

- **Nunca** chame `createBot` dentro de `kicked`/`error` sem `bot.quit()` e sem aguardar
  `end`. Uma conexão em voo por conta.
- **VPN/operadora:** quarentenar o IP (≥24 h), pausar a conta (30–120 min), não
  rotacionar para outro IP aleatório. Se a conta precisar de novo IP, use um IP **já
  qualificado** e conte no orçamento de IPs da conta (≤3).
- **IP restrito:** parsear “Acaba em: X”; quarentenar o IP por `X + 1 h`; pausar todos
  os bots do IP; alerta. Não mover a conta para outro IP imediatamente (parece evasão e
  gasta slot).
- **Já conectado:** esperar 60–120 s; garantir socket antigo fechado; tentar no mesmo
  IP. Não trocar de IP por isso.
- **Ban de conta:** retirar do estoque ativo; nunca recriar; marcar IP como
  `ban_linked`; não reutilizar por ≥7 dias; alerta.
- **Erro/timeout:** backoff normal; health check; se 3 falhas seguidas, quarentenar.
- **Circuit breaker global:** se VPN kick > 20% em 10 min, ou > 5 bans/hora, ou qualquer
  “IP restrito”, **parar de conectar a frota**, alertar e revisar provedor/ASN.

**Ajuste no pool atual (`src/net/proxy-pool.ts`):**

- `rotateOnVpnKick: false` — rotação imediata no kick é errada para o Mush: queima outro
  IP e adiciona um IP ao histórico da conta.
- `scoring.banOnVpnKick: true` — o IP deve ser banido/quarentenado para todos, não só
  para aquele bot (o `ProxyPoolOptions` recebe isso via `scoring`).
- `maxFailuresBeforeRotate` não deve ser o gatilho principal; use classificação de kick.
- O `research/infra-proxy-pool.md` descreve `rotateOnVpnKick: true` como default. Para o
  Mush, **inverta** essa decisão.

### 5.4 Fingerprint de protocolo/cliente

Checklist de configuração (para o builder do worker):

| Item | Recomendação | Como validar |
|---|---|---|
| Versão | 1.8.9 fixa (protocolo 47) em toda a frota | Mock local captura handshake |
| Brand | `"vanilla"` | Não envie fabric/forge/mineflayer |
| Locale | `"pt_BR"` | Client Settings no mock |
| View distance | Amostrar 8–12 (não todos 12) | Distribuição no mock |
| Skin parts | Amostrar combinações (cape/jacket/etc.) | Distribuição no mock |
| Chat/cores | Habilitado/true (padrão humano) | Mock |
| Handshake host | `br.mush.com.br` via `fakeHost` (se o servidor espera domínio) | Mock captura `serverHost` |
| Porta | 25568 | Mock |
| Skins | Única por conta, via biblioteca do servidor | Inspeção visual/log |
| Nicks | Humanos/variados; sem prefixo sequencial | Auditoria do estoque |
| Captcha | Delay 1,5–6 s, 1 clique correto | Simulação de `windowOpen` |
| Movimento | `yawSpeed` menor, rotação suave, variação por bot | Perfil de PvP |
| CPS | 8–14, com variância; evitar 16–20 fixo | Config do custom-pvp |
| Reação | 100–300 ms de atraso; erros ocasionais | Simulação |
| Sessão | 20–90 min, pausas, horários humanos | Scheduler |

**Detalhes do mineflayer:**

- `options.brand` já é `"vanilla"` por default (`node_modules/mineflayer/lib/loader.js:72`).
- `client settings` default: `locale` cai em `"en_US"` se `bot.settings.locale` não for
  definido (`node_modules/mineflayer/lib/plugins/settings.js:56-93`). O `options.locale`
  **não** é lido. Para `pt_BR`, defina `bot.settings.locale` antes do login ou reenvie o
  packet depois.
- O handshake usa `options.host` como `serverHost` e `options.port` como `serverPort`
  (`node_modules/minecraft-protocol/src/client/setProtocol.js:20-27`). Existe
  `options.fakeHost` para enviar um host diferente do usado na conexão TCP.
- `checkTimeoutInterval: 0` em `bot-create.ts:39` é falsy; o client usa o default de
  30 s (`node_modules/minecraft-protocol/src/client/keepalive.js:7`). Não é “desligar
  timeout”; se a intenção era desligar, o código está enganado.
- O controller em 1.21.4 (`controller.ts:26-28`) deve ser separado: ou vira 1.8.9, ou
  não entra no Mush/frota. Misturar protocolos é um sinal óbvio e quebra física/PvP.

### 5.5 Separação cadastro × jogo

- **Cadastro:** IP residencial/mobile limpo, 1–2 contas por IP, espaçado por dias.
  Nunca use o pool de gameplay para registrar.
- **Jogo:** IP dedicado e estático, diferente do IP de cadastro. O IP de cadastro não
  deve aparecer no histórico de gameplay da conta.
- **Envelhecimento:** espere 3–7 dias (ou mais) entre cadastro e uso em frota; se
  possível, faça algumas sessões curtas e “humanas” antes de entrar em CTF.
- **Credenciais:** senha única por conta; secret manager, não repo. O código atual usa
  senha compartilhada e credenciais hardcoded — rotacione e remova.
- **Skins/nomes:** únicos no cadastro; não crie 50 contas com o mesmo padrão.
- **Limite de criação:** se o IP já criou contas, não insista; troque de IP. O Mush
  bloqueia criação por IP.
- **Após ban:** não reuse a conta nem o IP; não crie conta nova no mesmo IP (risco de
  ban por evasão/conta alternativa).

### 5.6 Comportamento e PvP

- **Não** opere 50 bots 24/7. Sessões curtas, pausas, horários humanos, 20–30% offline.
- **Não** faça formação perfeita de 50 bots em CTF público. Isso é visível para
  jogadores e vira denúncia em vídeo. Varie slots, distâncias, timing e rotas.
- **Não** farme stats/kills/wins com bots ou alts; é proibido e leva a reset/ban.
- **PvP:** reduza CPS, adicione reação e erros; evite combos perfeitos e aim snap.
  Use `rotateConfig.smooth`, `mode: "legit"`, `tapConfig` variado por bot.
- **Chat:** não spame; respostas sociais ocasionais podem ajudar, mas também chamam
  atenção. Prefira silêncio consistente a frases repetidas.
- **Skins:** únicas; evite default Steve/Alex.
- **Entradas:** escalone `/play ctf` e trocas de lobby; não entre todos no mesmo segundo.
- **Se possível:** evite modos públicos competitivos; o risco de denúncia é menor em
  áreas menos observadas (mas a ToS continua valendo).

### 5.7 Observabilidade e operação

**Métricas por IP:**

- ASN, operadora, país, `hosting`, `proxy`, `vpn`, `type`, abuse score (na aquisição);
- estado: `clean`, `probation`, `quarantined`, `ban_linked`;
- bots atribuídos (deve ser 0 ou 1);
- VPN kicks, IP restrictions, bans, spawn success, p95 login.

**Métricas por conta:**

- IP atual, histórico de IPs (≤3), última sessão, tempo online;
- kicks por tipo, bans, captcha success/time;
- status no estoque (ativa, pausada, aposentada).

**Alertas:**

- qualquer “IP restrito” → página/Telegram;
- VPN kick > 5%/hora → revisar provedor/ASN;
- ban > 1/dia → parar frota;
- dois bots no mesmo IP → bug crítico;
- conta com > 1 IP/dia → bloquear rotação;
- concentração > 20 bots no mesmo ASN → diversificar.

**Ban ledger:**

| Campo | Exemplo |
|---|---|
| timestamp | 2026-12-12T14:03Z |
| conta | `nick` |
| IP/ASN | `45.x.x.x` / `AS262287` |
| provedor | Latitude.sh |
| motivo | `vpn_kick` / `ip_restricted` / `banned` |
| mensagem | texto do kick |
| ação | quarentena 24 h / aposentar conta |
| duração | 24 h / 7 d / permanente |

Use o ledger para bloquear provedores/subnets reincidentes e para correlacionar bans.

### 5.8 Stop-loss e Go/No-Go

| Fase | Frota | Critério de sucesso | Se falhar |
|---|---:|---|---|
| 0. Canário | 1 por provedor/subnet | Spawn OK, 0 VPN kick em 30–60 min | Rejeitar provedor/subnet |
| 1. Piloto | 10 | 2 h, 0 VPN kick, 0 IP restrito, 0 ban, p95 login < 15 s | Parar; revisar IP/classe |
| 2. Rampa | 25 | 24 h, 0 IP restrito/ban, 0 sessão duplicada | Voltar para 10; revisar cadência |
| 3. Escala | 50 | 48 h, 0 ban, 0 IP restrito, 30% de folga de IPs | Congelar; trocar provedor/ASN |

**Regra de parada:** qualquer “IP restrito” ou ban → **parar de conectar**, quarentenar
o IP/ASN, revisar ledger e comportamento. Não “tentar mais um pouco” no mesmo pool.

---

## 6. Checklist testável

> Todos os itens abaixo podem ser validados **sem conectar ao Mush**: testes unitários,
> fixtures, simuladores e um servidor Minecraft mock em localhost.

### 6.1 Classificação de kick

- [ ] `classifyKick(reason)` retorna `vpn_operator` para “Tente remover Proxy ou VPN” e
      “operadora ... bloqueada”.
- [ ] Retorna `ip_restricted` para “IP está restrito” / “Acaba em:”.
- [ ] Retorna `already_connected` para “Você já está conectado”.
- [ ] Retorna `account_banned` para “banida permanentemente”.
- [ ] Retorna `unknown` para mensagens desconhecidas; `unknown` **não** reconecta
      automaticamente.
- [ ] Tabela de fixtures com ≥10 mensagens reais (incluindo as dos fóruns) passa 100%.
- [ ] Nenhuma classificação usa `includes` ambíguo que confunda “banida” com “IP
      restrito”; testar precedência.

### 6.2 Backoff e reconexão

- [ ] Após 10 falhas consecutivas, os delays seguem exponencial + jitter, com cap.
- [ ] Nenhuma conta tenta > 5 conexões/hora.
- [ ] `kicked`/`error` nunca chamam `createBot` antes de `bot.quit()` + `end`.
- [ ] Existe no máximo 1 conexão em voo por conta (teste com fake timers).
- [ ] VPN kick: IP quarentenado ≥24 h; conta pausada ≥30 min; sem rotação imediata.
- [ ] IP restrito: IP quarentenado pelo tempo + 1 h; todos os bots do IP pausados.
- [ ] Já conectado: retry no mesmo IP após 60–120 s; não troca de IP.
- [ ] Ban: conta removida; IP marcado; sem retry; alerta.
- [ ] Circuit breaker: 20% de VPN kicks em 10 min → frota para de conectar.

### 6.3 Pool e sticky

- [ ] Invariante: nenhum `proxyId` atribuído a 2 contas simultaneamente.
- [ ] Invariante: nenhum `proxyId` reutilizado por outra conta na mesma execução.
- [ ] Sticky permanece estável até `release`/quarentena; não muda a cada kick.
- [ ] `rotateOnVpnKick=false` e `scoring.banOnVpnKick=true` no perfil Mush.
- [ ] Proxy em quarentena não é retornado por `acquire`/`tryAcquire`.
- [ ] Teste property-based com 1.000 sequências aleatórias de acquire/release/failure.
- [ ] `proxies.txt` nunca é mutado em runtime; estado fica no pool.

### 6.4 Qualificação de IP (fixtures, sem rede)

- [ ] `isEligibleProxy` rejeita `hosting=true`, `proxy=true`, `vpn=true`,
      `type=Hosting`, país ≠ BR, ASN na blocklist.
- [ ] Aceita fixture `hosting=false, proxy=false, type=Residential/ISP, country=BR`.
- [ ] Rejeita os IPs atuais usados como fixture (amostra; esperado: 52/52 rejeitados
      pela regra de hosting/ASN).
- [ ] Rejeita `proxycheck` com `type=Hosting` mesmo se `proxy=no`.
- [ ] Rejeita IP em lista X4BNet/Tor (fixture).
- [ ] Teste de regressão: nenhum IP do `ban_ledger` é elegível.

### 6.5 Fingerprint de protocolo (mock local)

- [ ] Subir `minecraft-protocol.createServer` em `127.0.0.1:25599`, versão 1.8.9,
      offline mode; capturar handshake, login start, Client Settings e `MC|Brand`.
- [ ] Todos os bots: protocolo 47, brand `vanilla`, locale `pt_BR`, porta 25568.
- [ ] Handshake `serverHost` = `br.mush.com.br` quando `fakeHost` configurado.
- [ ] Distribuição de view distance com ≥3 valores entre 8–12.
- [ ] Distribuição de skin parts com ≥4 máscaras distintas.
- [ ] Nenhum bot envia `fabric`, `forge`, `lunar`, `mineflayer` no brand.
- [ ] Nicks sem padrão sequencial (auditoria do estoque).
- [ ] Skins únicas por conta (≥95% distintas).
- [ ] Controller não mistura 1.21.4 com a frota 1.8.9 (ou está fora do Mush).

### 6.6 Captcha e timing

- [ ] Simular `windowOpen` com títulos “Clique no bloco Vermelho/Amarelo/Verde”.
- [ ] Delay de resolução amostrado entre 1,5–6 s (não fixo em 1 s).
- [ ] 1 clique correto; sem cliques extras.
- [ ] Falha de captcha → backoff, não loop.
- [ ] Nenhum `/login` duplicado em sequência.

### 6.7 Scheduler e comportamento

- [ ] Simular 50 bots por 7 dias: sessões 20–90 min, pausas ≥10 min.
- [ ] Nenhum bot 24/7; 20–30% offline em média.
- [ ] Janela 10h–02h BRT; variância por bot.
- [ ] Conexões ≤ 6/min global; ≤ 2/min por ASN; ≤ 1 por IP.
- [ ] `/play ctf` escalonado; sem 50 no mesmo minuto.
- [ ] CPS 8–14 com variância; `yawSpeed` e rotação variados.
- [ ] Nenhuma formação perfeita repetida em CTF público (auditoria de trajetória).

### 6.8 Observabilidade e operação

- [ ] Dashboard mostra IP, ASN, provedor, estado, bot atribuído, último kick.
- [ ] Alerta para qualquer `ip_restricted`.
- [ ] Alerta para VPN kick > 5%/h.
- [ ] Alerta para ban > 1/dia.
- [ ] Alerta para 2 bots no mesmo IP.
- [ ] Ban ledger preenchido em todos os incidentes.
- [ ] Custo por bot/mês e GB/bot-hora medidos.

### 6.9 Go/No-Go (fase 1)

- [ ] 10 bots em 10 IPs distintos, ≥3 ASNs/provedores.
- [ ] 2 h contínuas, 0 VPN kick, 0 IP restrito, 0 ban.
- [ ] p95 de login < 15 s; spawn success ≥ 95%.
- [ ] 0 sessão duplicada.
- [ ] Todos os testes de fingerprint passando.
- [ ] Se qualquer IP restrito/ban → **No-Go**, revisar provedor/ASN/comportamento.

---

## 7. Riscos de ban

### 7.1 Matriz de riscos

| Risco | Gatilho | Prob. | Impacto | Mitigação | Sinal precoce |
|---|---|---|---|---|---|
| **IP restrito** | IP com conta banida vinculada ou VPN | Alta se IP compartilhado/reciclado | Alto: derruba todos os bots do IP por horas/dias | 1 IP/bot, canário, ledger, quarentena | Mensagem “IP restrito” |
| **Ban de conta** | Bot/farm/alt, comportamento, denúncia | Alta ao longo de semanas | Alto: perda da conta/stats | Comportamento humano, não farmar stats, evitar CTF público | Kick de ban, vídeo/denúncia |
| **Ban em massa** | Frota detectada por ASN/fingerprint | Média/alta se concentrada | Muito alto: 50 contas + IPs | Diversificar ASN/subnet, rampa, canário, 30% de folga | Aumento súbito de kicks/bans |
| **Vínculo de alts** | Mesmo IP/fingerprint/nome/timing | Alta | Alto: ban retroativo em todas | Diversificar fingerprint, nomes, skins, horários | Ban de contas “limpas” |
| **Provedor encerra conta** | Uso de bot/gaming viola ToS | Média | Alto: perda do pool | Múltiplos provedores, contrato, uso moderado | Aviso do provedor, IPs caindo |
| **IP já queimado** | Revendedor recicla IP | Alta | Médio/alto | Canário, reposição, ledger | VPN kick no primeiro login |
| **Detecção melhora** | Server adota residential proxy/entropy | Média | Alto: plano atual falha | Monitorar, arquitetura plugável, não apostar em 1 provedor | Aumento de kicks sem mudança |
| **Econômico** | GB de residential + burn de IPs | Alta | Médio | Preferir ISP unmetered; orçar 1,5× | Custo/GB acima do previsto |
| **ToS/legal** | Evasão de anti-VPN, bot farm | Certa (viola ToS) | Alto: ban/perda; possível questionamento legal | Contas descartáveis, sem ataques, parar se notificado | — |

### 7.2 Cenário de pior caso

1. Um bot é banido por comportamento (ou denúncia em vídeo).
2. O IP é marcado como `ban_linked`; o Mush aplica “IP restrito” por 3–12 dias.
3. Se outro bot compartilha o IP (ou o mesmo ASN é bloqueado), ele também cai.
4. A conta que tentar trocar de IP queima um dos ~3 slots e pode ser sinalizada.
5. A frota entra em loop de reconexão; o rate-limit/anti-bot agrava.
6. Em uma ban wave, 50 contas e 50 IPs são perdidos; o custo de reposição inclui
   contas, IPs e tempo de aquecimento.

**Probabilidade:** alta com datacenter (o cenário atual é 100% inviável); média com
residencial/ISP se o comportamento for descuidado; baixa apenas com canário, diversidade
e comportamento realmente humano — e mesmo assim não é zero.

### 7.3 Riscos específicos do repo

- **Credenciais hardcoded** em `bot-create.ts`/`index.ts` e senha compartilhada: se o
  repo vazar, todas as contas podem ser tomadas. Rotacione e mova para secret manager.
- **`removeProxyFromFile`** não atualiza o array em memória; o IP “removido” continua
  sendo sorteado no mesmo processo. Corrija antes de operar.
- **`test_proxies.ts`** usa nick real no Mush; pode queimar contas/IPs. Não rode.
- **Controller 1.21.4** misturado com 1.8.9: inconsistência de protocolo/física.
- **Nick/credencial do controller hardcoded**: mais um elo entre contas.

### 7.4 Custo e capacidade

- 50 IPs ISP estáticos: ~US$ 50–150/mês (estimativa do `ARQUITETURA.md`), dependendo do
  provedor; IP dedicado costuma ser unmetered.
- Residencial por GB: US$ 3–8/GB. A estimativa de “5–15 GB/mês” do `research/hosting.md`
  parece **otimista** para 50 bots com sessões longas. Se cada bot gera 10–30 KB/s
  (36–108 MB/h) e fica 4 h/dia, são ~6000 bot-horas/mês → **216–648 GB/mês** →
  US$ 648–5.184/mês. Mesmo com 2 h/dia, 108–324 GB → US$ 324–2.592/mês.
- Conclusão: para 50 bots, **ISP estático/unmetered** tende a ser mais barato que
  residencial por GB. Meça GB/bot-hora antes de escolher.
- Orce 1,3–1,5× para reposição de IPs queimados (20–30% de burn no primeiro mês é
  plausível).

### 7.5 ToS e ética

As diretrizes do Mush proíbem bots, farm de stats e contas alternativas; o uso de
VPN/ExitLag é explicitamente bloqueado. A punição por IP restrito não tem appeal. Este
documento é pesquisa técnica, não autorização: operar a frota é violação de ToS e pode
resultar em ban permanente, reset de stats e perda de contas/IPs. Não use os bots para
ataques, exploits ou para prejudicar outros jogadores. Se o servidor notificar/banir,
pare — não escale a evasão.

---

## 8. Lacunas e o que não foi possível confirmar

| Pergunta | Status | Como confirmar (com custo controlado) |
|---|---|---|
| O Mush usa `ip-api`, `proxycheck`, `IPQS` ou lista própria? | **[Inferido]** | Não há acesso ao servidor; a mensagem com ASN sugere ASN lookup + blocklist |
| Limite exato de contas simultâneas por IP | **[Forte: ~2]** | Relatos; confirmar com 1 canário + 1 conta de teste (arriscado) |
| Limite exato de criação por IP | **[Confirmado que existe]** | Não testar em produção; assumir 1–2 |
| Limite exato de IPs por conta | **[Forte: ~3]** | Relato; assumir 1 permanente |
| Duração da restrição de IP | **[Confirmado variável]** | Relatos 3–12 dias/horas; parsear “Acaba em” |
| Client Settings/brand são realmente pontuados? | **[Inferido]** | Teste A/B com mock não prova; só canário |
| Rate limit exato de conexão | **[Inferido]** | Não testar em massa; assumir conservador |
| Detecção de entropia/timing | **[Inferido]** | Anti-cheat moderno; assumir que sim |
| Limites por edge/subdomínio | **[Não verificado]** | Staff sugere trocar subdomínio para household; não confiar nisso para frota |

---

## 9. Referências

### Repo

- `docs/BRIEFING.md` — regras de trabalho, proibição de rodar bots contra o Mush.
- `docs/ARQUITETURA.md` — §2 (por que poucos bots entram), §4 (anti-VPN/proxy),
  §10 (riscos).
- `bot-create.ts` — proxy aleatório, kick/erro/reconexão, `removeProxyFromFile`.
- `test_proxies.ts` — teste de proxy com login real; detecção de VPN/IP restrito.
- `events/bypass-antibot.ts`, `utils/heads.ts` — captcha de cabeças.
- `events/spawn.ts` — `/play ctf` imediato.
- `controller.ts` — controller 1.21.4 vs frota 1.8.9.
- `src/core/backoff.ts` — backoff exponencial com jitter.
- `src/net/proxy-health.ts`, `src/net/proxy-pool.ts` — pool sticky/quarentena.
- `research/infra-proxy-pool.md` — implementação do pool (atenção ao
  `rotateOnVpnKick: true`; para o Mush, inverter).
- `research/hosting.md` — estimativa de tráfego (revisar §7.4).
- `research/tor.md` — Tor inviável para gameplay.
- `node_modules/mineflayer/lib/loader.js:72` — brand default `"vanilla"`.
- `node_modules/mineflayer/lib/plugins/settings.js:56-93` — Client Settings default
  (`en_US`, `far`, skin parts).
- `node_modules/minecraft-protocol/src/client/setProtocol.js:20-27` — handshake
  `serverHost`/`serverPort`/`fakeHost`.
- `node_modules/minecraft-protocol/src/client/keepalive.js:7` — timeout default 30 s.

### Fóruns do Mush (públicos)

- Operadora bloqueada / ASN: tópicos 316621 (AS53013), 242465 (AS174), 385706
  (AS21859), 391091 (IP/rede).
- IP restrito: tópicos 126940, 130824, 219013, 160913, 282916, 338878.
- Limite por IP: tópicos 389156 (4 pessoas), 219424 (criação), 307618 (3 IPs),
  231487 (histórico de IPs), 366625 (já conectado).
- Anti-VPN dinâmico: tópico 283760 (TunnelBear BR passava; bloqueio por abuso).
- Regras/bots/alts: tópicos 376052 (diretrizes), 303792, 334304, 377507 (anti-cheat),
  381124 (denúncias em vídeo), 221478 (ExitLag proibido).

### APIs/consultas passivas usadas

- Team Cymru DNS (`origin.asn.cymru.com`, `asn.cymru.com`) para ASN/país/registry.
- RDAP ARIN para `131.196.198.49` (BB Host) e amostras de proxies.
- `ip-api.com` (proxy/hosting/ASN/geo).
- `proxycheck.io` (proxy/type/ASN).
- `ipapi.is` (ASN; flags completas exigem chave).

### Protocolo

- Minecraft 1.8.9, protocolo 47: handshake, Login Start, Client Settings (0x15),
  `MC|Brand`, Keepalive. Referência: `mc-packet-reference.netlify.app/1.8.9/`.

---

## Apêndice A — Auditoria passiva dos proxies (reproduzível)

Sem conectar ao Mush:

```bash
# ASN/país/registry de cada IP (Team Cymru via DNS)
for ip in $(awk -F: '{print $1}' proxies.txt | tr -d '\r'); do
  rev=$(echo "$ip" | awk -F. '{print $4"."$3"."$2"."$1}')
  printf "%s " "$ip"
  dig +short TXT "$rev.origin.asn.cymru.com" | head -1
done

# Classificação hosting/proxy (ip-api; respeite o rate limit de 45/min)
for ip in $(awk -F: '{print $1}' proxies.txt | head -4 | tr -d '\r'); do
  curl -s "http://ip-api.com/json/$ip?fields=status,country,isp,org,as,asname,proxy,hosting"
  echo
done

# Tipo no proxycheck.io (100 consultas/dia sem chave)
curl -s "https://proxycheck.io/v2/45.38.101.95?vpn=1&asn=1"
```

**Resultado esperado para o pool atual:** todos rejeitados por `hosting=true` /
`type=Hosting` / ASN de datacenter. Não use esses IPs para gameplay.

## Apêndice B — Perfil mínimo de um IP aprovado

```json
{
  "country": "BR",
  "hosting": false,
  "proxy": false,
  "vpn": false,
  "type": "Residential/ISP",
  "asn_name": "operadora residencial/ISP (não hosting)",
  "abuse_score": "baixo",
  "ban_ledger": "não encontrado",
  "canary": "spawn OK, 0 kick em 30–60 min"
}
```

Se qualquer campo falhar, o IP não entra no pool. Um IP “residencial” com histórico de
abuso ou ASN de hosting continua sendo reprovado.

---

## Apêndice C — Resumo de uma linha por camada

| Camada | O que o Mush vê | Como passar |
|---|---|---|
| ASN/operadora | ASN + nome da operadora | IP de ASN residencial/ISP, não hosting/VPN |
| Hosting | flag `hosting`/`type` | IP não classificado como datacenter |
| Reputação | histórico de abuso/ban | IP limpo, dedicado, canário, ledger |
| Limites | sessões/criação/IPs por conta | 1 bot/IP, 1 IP/conta, cadastro separado |
| Rate limit | taxa de conexão | rampa lenta, jitter, circuit breaker |
| Fingerprint | protocolo, settings, brand, timing | 1.8.9, vanilla, pt_BR, variação, skins únicas |
| Comportamento | movimento, PvP, sessão, chat | humano, curto, imperfeito, sem formação óbvia |
