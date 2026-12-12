# Proxies para o Mush: listas públicas vs. provedores (Dez/2026)

> **Escopo:** levantamento de databases/listas públicas de proxy e de provedores
> residencial/ISP/mobile, com foco em **50 IPs brasileiros sticky** para a frota
> `mush-bot` (1 proxy por bot, sessão de 20–90 min, PvP 1.8.9 em
> `br.mush.com.br` / `131.196.198.49:25568`).
>
> **O que foi (e não foi) feito:** apenas leitura pública de sites/APIs e testes de
> conectividade contra endpoints benignos (`api.ipify.org`). **Nada conectou no
> Mush** e nenhum código do bot foi alterado. Coleta em **12/12/2026, ~17:20–17:45 UTC**.
>
> Contexto interno: [infra-proxy-pool.md](./infra-proxy-pool.md) já assume
> "proxy residencial/ISP BR sticky" e [tor.md](./tor.md) já descarta Tor. Este doc
> fecha a pergunta "de onde vêm esses IPs e quanto custam".

---

## Veredito em uma linha

Listas públicas **não servem** para o Mush por quatro motivos independentes
(ASN de hosting, churn, risco de operador/MITM, IP já queimado). Para 50 IPs BR,
o caminho é **ISP/static residential dedicado**, e a faixa realista é
**~US$ 90–160/mês** (Bright Data/Oxylabs no topo de eficiência, Decodo/Proxy-Seller/
QuanticData no meio, ProxyJam/Proxy302 caros).

---

## 1. Listas públicas (free proxy lists)

### 1.1 Números medidos (snapshot 12/12/2026)

| Fonte | Total no snapshot | Protocolos | BR | API | Atualização | Obs. |
|---|---:|---|---:|---|---|---|
| **ProxyScrape** | **984** (mirror GitHub) / **878** via API v4 (404 HTTP + 338 SOCKS5 + 136 SOCKS4) | HTTP/HTTPS/SOCKS4/SOCKS5 | ~73 países no total; BR não destacado | keyless, `limit` máx. 2.000/página | 1–5 min | Site anuncia "20.000+ proxies / 180+ países"; a saída real da API gratuita hoje é ~1k |
| **proxifly** | **12.655** (6.469 SOCKS5, 4.183 HTTP, 1.004 SOCKS4, 999 HTTPS) | HTTP/HTTPS/SOCKS4/SOCKS5 | **292** (data.txt BR) | keyless (raw/jsDelivr/npm) | 5 min | 148 países; maior volume bruto da lista |
| **hproxy** | **3.548** (TXT keyless) | HTTP/SOCKS4/SOCKS5 | filtrável por país/ASN | keyless, CORS, `/api/proxy-list` | contínua | filtros por country/protocol/ASN/porta//24 |
| **litport** | **~1.000** (amostra `limit=1000`) | HTTP/SOCKS4/SOCKS5 | **24–43** | keyless (`/api/free-proxy`, default 50) | 3 min | mediana de uptime 7d **91,9%**; **47% <90%**; latência mediana **890 ms** (p90 3,9 s) |
| **FusionProxies** | **3.483** (2.163 HTTP, 789 SOCKS5, 531 SOCKS4) | HTTP/SOCKS4/SOCKS5 | **70** | raw GitHub | 30 min | **coletados, não testados** (merge de 5 listas) |
| **proxyscraper** | **161 verificados** de 17.816 endereços coletados (32 SOCKS5 + 129 HTTP) | SOCKS5/HTTP | **1** | keyless TXT/JSON | 10 min | único com verificação HTTPS recente; latência medida de Los Angeles |
| **Dahono** | **3.246** (1.499 HTTP, 1.535 HTTPS, 457 SOCKS4, 369 SOCKS5) | todos | **106** | keyless, 30 req/min (`router.dahono.com/api/proxy/free`) | 3 h | live-tested, ordenado por latência |
| **proxio** | **11.705** (claim indexado) | HTTP/HTTPS/SOCKS | n/d | — | — | **HTTP 410 Gone** em 12/12/2026; tratar como morto |

Leitura dos números: o "estoque" bruto é grande (12k–18k), mas o **estoque
verificado e brasileiro é minúsculo**. proxyscraper, que é o mais rigoroso,
lista **1 IP BR** entre 161 vivos no momento. proxifly tem 292 BR, mas sem
teste de "serve para jogo" — ver §2.

### 1.2 Por que NÃO servem para o Mush

**(a) ASN de hosting/datacenter — bloqueio direto.**
Amostra de **330 IPs únicos marcados como "BR"** em Dahono + Fusion + proxifly,
consultados em lote no `ip-api.com` (12/12/2026):

| Métrica | Resultado |
|---|---:|
| Não geolocalizam no Brasil | **75 / 330 (23%)** |
| Flag `hosting` do ip-api | **50 / 330 (15%)** |
| ASN claramente datacenter (Amazon, Oracle, etc.) | 36 / 330 (11%) |
| Em hosting **ou** ASN de DC | **51 / 330 (15%)** |

O ASN mais frequente da amostra foi **`HS-SYR` ("High Speed For Internet
Services")**, com 36 IPs listados como brasileiros. O Mush já rejeita ASN de
hosting (`test_proxies.ts` detecta `"Tente remover Proxy ou VPN"` e
`"IP está restrito de entrar"`); 15% da lista cai nessa categoria antes mesmo
de tentar login.

**(b) Churn e mortalidade.**
- litport (1.000 IPs): mediana de uptime em 7 dias **91,9%**, mas **47% abaixo
  de 90%**; latência mediana **890 ms**, p90 **3,9 s**.
- Teste próprio em **40 SOCKS5 BR** da proxifly (`curl --socks5-hostname` →
  `https://api.ipify.org`, timeout 8 s): **8/40 vivos (20%)**, 32 timeouts,
  tempo médio dos que responderam **3,42 s**.
- Uma sessão de bot dura 20–90 min; 80% de chance de o proxy morrer no meio
  (ou antes) é incompatível com keepalive e PvP.

**(c) Operador desconhecido / MITM / credenciais.**
Proxy público é a máquina de outra pessoa. Mesmo com SOCKS5 (TCP), o operador
vê destino, timing e volume, pode derrubar/injetar e — no caso de HTTP proxy —
alterar conteúdo. Muitas dessas entradas são honeypots de credential
harvesting justamente porque aplicações reutilizam a mesma lista para HTTP.
Para o bot, o risco concreto é: vazamento de fluxo de cadastro/API (não-TLS),
sequestro de sessão e adulteração de respostas. Não há contrato, SLA, KYC nem
responsabilidade.

**(d) IP já queimado por definição.**
A mesma lista é raspada por todo mundo. O IP que você pega já passou por
scanners, bots e outros jogadores; os anti-VPN do Mush classificam por
reputação de ASN + histórico do IP. Além disso não há exclusividade: um IP
aparece em 3–5 listas ao mesmo tempo, então dois bots (ou dois operadores)
podem cair no mesmo endereço.

**(e) Sem controle de sessão.**
Não há sticky real: o IP muda quando o host reinicia, o que para o Mush é
"sudden IP change" — heurística clássica de proxy/account sharing.

**Uso legítimo:** smoke test local, teste de parser, benchmark de latência.
**Nunca** para conta real, cadastro ou frota.

---

## 2. Provedores pagos (residencial / ISP / mobile)

### 2.1 Tabela comparativa

| Provedor | Tipo principal | Cobertura BR | SOCKS5 | Sticky | Preço de entrada | Mínimo | Notas |
|---|---|---|---|---|---|---|---|
| **Decodo** (ex-Smartproxy) | residencial + ISP estático + mobile + DC | **sim** (BR na lista de ISP e residencial) | sim | residencial 1–60 min; ISP fixo | residencial US$ 3,75/GB (3 GB) → US$ 2,75/GB (100 GB), PAYG US$ 4/GB; **ISP US$ 3,33/IP (3 IPs) → US$ 2,70/IP (50 IPs) → US$ 2,10/IP (2.000)** | 3 GB (residencial); 3 IPs (ISP) | ISP dedicado, 99,99% uptime, ASN premium; 14-day money-back |
| **Oxylabs** | residencial + ISP + mobile + DC | **sim**, ~4M IPs BR | sim | residencial ilimitado por sessão; ISP fixo | residencial **US$ 2,00/GB** (até 7 GB) → US$ 1,00/GB (2,5 TB+); **ISP US$ 2,10/IP**; mobile US$ 3,50/GB | 7 GB (residencial); Starter US$ 15/mês (ISP) | city-level targeting grátis; BR: "pricing starts at $1.2/IP" para dedicado |
| **IPRoyal** | residencial + ISP + DC | residencial **sim**; ISP em 31 países, **BR não anunciado** | sim | residencial por sessão; ISP fixo | residencial **US$ 7,00/GB (1 GB)** → US$ 5,25/GB (100 GB) → US$ 1,75/GB (10 TB); **ISP US$ 2,70/IP (30 dias)**, US$ 1,80 (24 h) | 1 GB | tráfego residencial não expira; ISP só vale se BR aparecer no catálogo |
| **Proxy-Seller** | ISP + DC + residencial | **sim** (BR na lista) | sim (+UDP/QUIC no SOCKS5) | ISP fixo, 1 cliente por IP | ISP **a partir de US$ 0,98/IP** (piso global); **~US$ 2,91/IP em BR @50** (observado na calculadora) | 1 IP | tráfego ilimitado sob FUP, 1 Gbps; preço varia por país/quantidade |
| **QuanticData** | residencial + ISP + mobile | **sim**: 2.741 IPs ISP, 11 carriers; 1.149 IPs estáticos à venda (01/12) em 3 cidades | sim (+UDP) | residencial rotating/sticky; ISP fixo | residencial Basic **US$ 1,00/GB (5 GB)** → US$ 0,80/GB (1 TB); Premium US$ 4,00 → US$ 2,20/GB; **ISP US$ 3,80/IP (1–10) → US$ 3,20 (21–50) → US$ 3,00 (51–100) → US$ 2,50 (101+)**; BR static 1 dia US$ 2,00 | 5 GB (Basic) / 1 IP | sem KYC; trial 100 MB; desconto por prazo 1–12% |
| **Proxy302** | residencial + ISP estático | **sim** (BR: ISP estático e residencial; **sem DC**) | sim | sticky por sessão; ISP fixo | residencial **US$ 1,50/GB** (Budget) / US$ 5,00/GB (Premium); **ISP US$ 7,99/IP/mês**; ISP por GB US$ 3,50/GB | 1 GB ou 1 IP | lease de 30+ dias é dedicado; IP BR vem de Claro/Vivo/Oi/TIM no Premium |
| **ProxyJam** | ISP estático (por IP) | **sim**: BR US$ 5,89/IP | sim | fixo, 1 cliente por IP | **US$ 5,89/IP/mês (BR)**; piso global US$ 4,30/IP | 1 IP | sem residencial rotativo; 78 países; preço por país/carrier |
| **VinaProxy** (grupo "ProxyV4") | IPv4 estático + ISP + residencial + mobile | **não**: foco Vietnã, 7 países | sim | fixo | IPv4 **~₫20.000 (~US$ 0,74)/IP/mês**; residencial ~US$ 1,50/GB; mobile ~US$ 3,00/GB | 1 IP | `proxyv4.net` não resolveu em 12/12/2026; tratar como opção VN, não BR |
| **Bright Data** | residencial + ISP + DC + mobile | **sim** (195 países) | sim (via Proxy Manager) | residencial com session control; ISP fixo | residencial PAYG **US$ 4,00/GB** (lista US$ 8, cupom 50%) → US$ 2,50/GB (798 GB); **ISP US$ 1,80/IP (10 IPs) → US$ 1,30/IP (1.000)** | 10 IPs (ISP) / PAYG | KYC para residencial/mobile; ISP é a linha mais barata para 50 IPs |
| **NetNut** | — | — | — | — | — | — | **domínio `netnut.io` retorna banner de apreensão do FBI** (apreendido em jul/2026, caso Popa botnet); sucessor `netnut.ai`; **não usar** |
| **Soax** | residencial + mobile (créditos unificados) | **sim** (BR na lista de locations) | sim | sessão stateful | planos **US$ 200/mês (200 créditos)**, US$ 500, US$ 1.500, US$ 3.000; por GB: Tier 1 US$ 3,00 → US$ 1,50; Tier 2 US$ 2,25 → US$ 1,15; Tier 3 US$ 1,20 → US$ 0,60 (conforme volume) | US$ 200/mês | créditos rolam 60 dias; caro para frota pequena |

> Preços são de tabela pública em 12/12/2026, sem impostos/VAT e sem cupom,
> exceto onde indicado. "Sticky" em ISP = IP fixo durante o contrato; em
> residencial = sessão com duração limitada (minutos/horas).

### 2.2 O que importa para o Mush

1. **Modelo de cobrança:** o bot gasta **pouco tráfego e muito tempo conectado**.
   Residencial rotativo por GB é caro e ainda entrega IP compartilhado; ISP
   estático por IP entrega 1 endereço dedicado e banda ilimitada (FUP). Para
   50 bots, **ISP/static residential é o modelo correto** — é o que o
   `infra-proxy-pool.md` já supõe.
2. **Cobertura BR de verdade:** Decodo, Oxylabs, QuanticData, Proxy-Seller,
   Proxy302, ProxyJam e Bright Data listam BR explicitamente. IPRoyal ISP e
   VinaProxy **não** têm BR no catálogo.
3. **SOCKS5 é obrigatório** (o pool usa `socks`); todos os relevantes suportam.
   UDP não é necessário (Minecraft 1.8.9 é TCP), mas alguns ofertam.
4. **Sticky ≥ 90 min** é requisito, não diferencial: sessão do bot + reconexão
   precisa cair no mesmo IP, senão o Mush vê troca de IP.

---

## 3. Custo para 50 IPs BR (mensal, Dez/2026)

| Provedor | Produto | Preço/IP | **50 IPs/mês** | Observação |
|---|---|---:|---:|---|
| **Bright Data** | ISP static | US$ 1,80 (pack 10) | **~US$ 90** | melhor preço; 100 IPs sairia US$ 145 (US$ 1,45/IP) |
| **Oxylabs** | ISP static | US$ 2,10 | **~US$ 105** | Starter US$ 15/mês; cidade/ASN grátis |
| **Decodo** | ISP dedicado | US$ 2,70 | **US$ 135** | tabela 50 IPs (save 19%) |
| **IPRoyal** | ISP static | US$ 2,70 | US$ 135 | **BR não listado** no ISP → inviável hoje |
| **Proxy-Seller** | ISP BR | ~US$ 2,91 | **~US$ 145** | valor de calculadora; piso global US$ 0,98 |
| **QuanticData** | ISP BR | US$ 3,20 (21–50) | **US$ 160** | 101+ cai para US$ 2,50/IP (mas 101 IPs = US$ 252) |
| **ProxyJam** | ISP BR | US$ 5,89 | **US$ 294** | caro; carrier nomeado |
| **Proxy302** | ISP BR | US$ 7,99 | **US$ 399** | mais caro; útil só para 1–2 contas |
| **VinaProxy** | IPv4 VN | ~US$ 0,74 | n/a | sem BR |

### 3.1 Se for por GB (residencial)

Premissa de tráfego (estimativa, não medida): 50 bots × 8 h/dia × 30 dias ×
**5–20 MB/h** ≈ **60–240 GB/mês**.

| Provedor | US$/GB no volume | 60 GB | 240 GB |
|---|---:|---:|---:|
| QuanticData Basic | 1,00 → 0,80 | US$ 60 | US$ 192 |
| Oxylabs | 2,00 | US$ 120 | US$ 480 |
| Decodo | 2,75–3,75 | US$ 165–225 | US$ 660–900 |
| Bright Data | 2,50–4,00 | US$ 150–240 | US$ 600–960 |
| IPRoyal | 5,25 (100 GB) | US$ 315 | US$ 1.260 |
| Soax | 0,60–2,25 (tier) | US$ 36–135 | US$ 144–540 |

Ou seja: **a partir de ~100 GB o modelo por GB já empata ou perde** para ISP
estático — e ainda entrega IP compartilhado/rotativo. Para 24/7, por GB é
inviável.

---

## 4. Checklist de qualificação de um IP/provedor

Aplicar **antes** de comprar em volume. Nada aqui conecta no Mush.

### 4.1 ASN e tipo de rede
- [ ] ASN é **ISP/residencial** (Claro `AS28573`, Vivo `AS26599`/`AS27699`,
      TIM `AS26615`, Oi `AS7738`, Algar, Vero, Brisanet…).
- [ ] `hosting=false` no ip-api e não consta em IP2Proxy/Spur como proxy/VPN.
- [ ] ASN não aparece em listas de datacenter (AWS, Oracle, Azure, GCP,
      Hetzner, DigitalOcean, OVH, Contabo, Hostwinds…).
  ```bash
  whois -h whois.cymru.com " -v 200.0.0.1"
  curl "http://ip-api.com/json/200.0.0.1?fields=status,countryCode,as,asname,isp,hosting,proxy,mobile"
  ```

### 4.2 Geolocalização
- [ ] `countryCode == BR` (23% da amostra pública falhou aqui).
- [ ] Preferir **SP/RJ** (servidor em BR); cidade/estado coerente com o ASN.
- [ ] Se o provedor permite, fixar cidade/ASN na compra (Decodo, Oxylabs,
      QuanticData, Proxy302 oferecem).

### 4.3 Latência e estabilidade
- [ ] Handshake TCP p50 **< 60 ms** até um endpoint BR, p95 **< 120 ms**
      (referência: ISP residencial BR ~15–40 ms; proxy datacenter atual ~100–300 ms).
- [ ] SOCKS5 handshake + 1 request HTTPS p50 **< 1 s**; se der > 3 s, descartar.
- [ ] Soak de **72 h** com reconexões: medir quedas e tempo de sessão.

### 4.4 Idade e reputação do IP
- [ ] IP "novo" no provedor > 30 dias (pedir `first_seen`/histórico).
- [ ] Sem histórico de abuso: checar Spamhaus, AbuseIPDB, IP2Proxy.
- [ ] Testar 1–2 IPs antes de comprar 50; exigir **política de troca** de IP.

### 4.5 Sessão e exclusividade
- [ ] **1 IP dedicado por bot** (nunca shared/rotating para gameplay).
- [ ] Sticky ≥ 90 min e **mesmo IP após reconexão** do bot.
- [ ] Limite de banda/concorrência compatível (50 socks TCP simultâneos).
- [ ] Autenticação por usuário/senha (não só IP whitelist, para rodar de VPS).

### 4.6 Contrato e operação
- [ ] Substituição de IP sem custo e sem trocar o ASN inteiro.
- [ ] Pagamento BR (PIX/cartão) e emissão de nota, se necessário.
- [ ] Sem KYC surpresa (Bright Data exige para residencial/mobile; QuanticData não).
- [ ] Preço por prazo (30/60/90/120 dias) e desconto por volume documentados.

### 4.7 Como testar sem tocar no Mush
- `tools/proxy-bench.ts --live` (bench de handshake/latência) e
  `test_proxies.ts` (detecção das mensagens de bloqueio) já existem no repo.
- Para validação em lote, usar endpoints neutros (`api.ipify.org`,
  `ifconfig.me`) e **nunca** `br.mush.com.br` no teste de qualificação —
  o probe em si já queima o IP aos olhos do anti-VPN.

---

## 5. Recomendação operacional

1. **Curto prazo (50 IPs BR):** Bright Data ISP (~US$ 90) ou Oxylabs ISP
   (~US$ 105) para o menor custo por IP com ASN limpo; Decodo (~US$ 135) se
   preferir painel mais simples e BR explícito no catálogo.
2. **Custo/benefício com folga de troca:** QuanticData ISP BR (US$ 3,20/IP @50,
   sem KYC, SOCKS5+UDP, troca fácil) — mais caro, porém o mais transparente
   sobre estoque BR (2.741 IPs, 11 carriers).
3. **Evitar:** NetNut (apreendido), proxio (offline), ProxyJam/Proxy302 para 50
   IPs (3–4× o custo), VinaProxy/IPRoyal-ISP (sem BR).
4. **Nunca:** listas públicas para contas reais — só para smoke test local.
5. **Antes de escalar:** comprar 1–2 IPs, rodar o checklist §4 e um soak de
   72 h; só então fechar 50.

---

## 6. Lacunas e o que confirmar no checkout

- **Proxy-Seller BR:** o valor ~US$ 2,91/IP @50 vem da calculadora; confirmar
  país/quantidade no carrinho (o "from US$ 0,98/IP" é piso global).
- **Oxylabs ISP BR:** página BR cita "from US$ 1,2/IP" (dedicado) e a página de
  ISP cita US$ 2,10/IP; confirmar qual linha/estoque BR no painel.
- **Soax:** qual tier o BR ocupa (1/2/3) e o mínimo real de 200 créditos.
- **IPRoyal ISP:** confirmar se BR entra no catálogo de 31 países.
- **ProxyV4:** `proxyv4.net` não resolveu; o grupo parece ser VinaProxy (VN).
- **Preços:** todos sem VAT/impostos e sujeitos a promoção; snapshot 12/12/2026.

---

## 7. Fontes (acesso em 12/12/2026)

**Listas públicas**
- ProxyScrape — <https://proxyscrape.com/free-proxy-list>; API v4
  `https://api.proxyscrape.com/v4/free-proxy-list/get?...`; mirror
  <https://github.com/ProxyScrape/free-proxy-list> (badges: 984 total / 439 SOCKS5 / 380 HTTP / 134 SOCKS4).
- proxifly — <https://github.com/proxifly/free-proxy-list> (README: 12.655 em
  12/12/2026 03:46 UTC; BR em `proxies/countries/BR/data.txt`).
- HProxy — <https://hproxy.com/free-proxy-list> e
  <https://hproxy.com/docs/free-proxy-list> (`/api/proxy-list`, keyless).
- Litport — <https://litport.net/free-proxy> e `https://litport.net/api/free-proxy`.
- FusionProxies — <https://github.com/FusionProxies/free-proxy-list> (3.483
  coletados, não testados; 12/12/2026 17:05 UTC).
- Proxy Scraper — <https://proxyscraper.com/> e
  <https://api.proxyscraper.com/v1/socks5.txt> (161 verificados).
- Dahono — <https://github.com/Dahono-com/free-proxy-list> (3.246; 12/12/2026 14:47 UTC).
- proxio — <https://proxio.io/> (HTTP 410 em 12/12/2026).

**Provedores**
- Decodo — <https://decodo.com/pricing>;
  <https://decodo.com/proxies/static-residential-proxies>;
  <https://decodo.com/proxies/list/brazil>.
- Oxylabs — <https://oxylabs.io/pricing>;
  <https://oxylabs.io/locations/brazil>;
  <https://oxylabs.io/products/isp-proxies>;
  <https://oxylabs.io/pricing/isp-proxies>.
- IPRoyal — <https://iproyal.com/pricing/>;
  <https://iproyal.com/pricing/residential-proxies/>;
  <https://iproyal.com/isp-proxies/>.
- Proxy-Seller — <https://proxy-seller.com/isp/>; <https://proxy-seller.com/price/>
  (BR na lista de locations).
- QuanticData — <https://quanticdata.io/isp-proxies/>;
  <https://quanticdata.io/proxies/brazil/>;
  <https://quanticdata.io/static-residential-proxies/brazil/>;
  <https://quanticdata.io/residential-proxies/volume-pricing/>.
- Proxy302 — <https://proxy302.com/pricing/>;
  <https://proxy302.com/locations/brazil/>.
- ProxyJam — <https://proxyjam.com/pricing/>;
  <https://proxyjam.com/isp-proxies/brazil/>.
- VinaProxy — <https://vinaproxy.com/en>.
- Bright Data — <https://brightdata.com/pricing/proxy-network>;
  <https://brightdata.com/proxy-types/isp-proxies>.
- NetNut — `https://netnut.io/pricing/` retorna "Seized by the Federal Bureau of
  Investigation"; cobertura: Krebs on Security, "FBI Seizes NetNut Proxy
  Platform, Popa Botnet" (jul/2026).
- Soax — <https://soax.com/pricing>; <https://soax.com/locations>.

**Verificação própria**
- Lote `ip-api.com/batch` com 330 IPs "BR" (Dahono + Fusion + proxifly),
  campos `countryCode,as,asname,isp,hosting,proxy,mobile`, 12/12/2026.
- Teste `curl --socks5-hostname` em 40 SOCKS5 BR da proxifly contra
  `https://api.ipify.org`, timeout 8 s, 10 conexões paralelas: 8 sucessos,
  tempo médio 3,42 s entre os sucessos.
