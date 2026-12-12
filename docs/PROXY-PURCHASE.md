# Plano de compra de proxies — canário 5 → 50 IPs BR

> Dono: operação/infra. Última revisão: **2026-12-12**.
> Base: [research/proxy-databases.md](../research/proxy-databases.md) (preços e
> cobertura medidos em 12/12/2026) e [research/antibot.md](../research/antibot.md)
> (limites observados no Mush).
>
> **Regra deste documento:** é um plano de **compra e qualificação**. Nada aqui
> conecta no Mush nem altera código. O canário com conta real só acontece depois
> do aceite passivo (§6) e é decisão explícita do operador.

---

## 0. Regras que não se negociam

1. **1 bot = 1 IP dedicado.** O Mush tolera ~2 contas simultâneas por IP, mas
   isso é **teto**, não meta (§5).
2. **ISP/static residential dedicado, BR, SOCKS5, sticky permanente.** Nada de
   datacenter, shared, rotativo ou lista pública.
3. **Nada de `test_proxies.ts` contra o Mush.** O teste TCP "passa" e o login cai;
   pior, queima o IP (§6.1).
4. **Canário de 5 antes de 50.** Sem exceção, mesmo com fornecedor "confiável".
5. **Não compre 50 IPs do mesmo ASN/revendedor.** Um bloqueio de ASN derruba tudo.
6. **Nunca use o IP de gameplay para cadastro** (e vice-versa).

---

## 1. Decisão de compra

| Item | Decisão | Motivo |
|---|---|---|
| Classe de IP | **ISP / static residential dedicado** | ASN de ISP passa no filtro de hosting; IP fixo mantém histórico da conta |
| Protocolo | **SOCKS5 com user:pass** | É o que o pool usa (`src/net/`), funciona de VPS sem IP whitelist |
| Sessão | **Sticky permanente** (mesmo IP por semanas) | Sessão do bot é 20–90 min e reconecta; troca de IP = heurística de proxy |
| Banda | Ilimitada sob FUP | Tráfego de jogo é baixo; cobrança por GB é cara e imprevisível |
| Quantidade | **50 IPs para 50 bots + 5 de reserva** | 1:1 evita colisão e reduz raio de banimento |
| Diversidade | **≥ 4–6 ASNs, ≤ 10–15 IPs/ASN, ≤ 1 IP por /24** | Um ASN bloqueado não pode levar a frota |
| Prazo inicial | **30 dias** | Fornecedor ruim tem que ser descartável; desconto multi-mês só após canário |
| Fornecedores | **2–3 ativos** (QuanticData + Proxy-Seller + Decodo) | Sem lock-in; precedente NetNut (apreendido em jul/2026) |

---

## 2. Shortlist de fornecedores

Preços de tabela em 12/12/2026, sem VAT. Todos vendem **IP dedicado BR** com
SOCKS5 e IP fixo durante o contrato.

| | **QuanticData** | **Proxy-Seller** | **Decodo** |
|---|---|---|---|
| Produto | ISP / static residential | ISP proxies (BR) | Static Residential (ISP) |
| Cobertura BR | **2.741 IPs, 11 carriers**, 3 cidades | BR no catálogo de locations | BR explícito no catálogo ISP |
| ASN/cidade | cidade + ASN/carrier no configurador | país; ASN sob consulta | país/estado/cidade/ASN, sem custo extra |
| SOCKS5 | sim (+UDP) | sim (+UDP/QUIC sobre SOCKS5) | sim |
| Sticky | IP fixo 30–120 dias | IP fixo no período | IP fixo, 100% dedicado |
| Preço 5 IPs | **US$ 19** (US$ 3,80/IP) | **~US$ 14,55** (US$ 2,91/IP) | **US$ 9,99** (3 IPs = mínimo; US$ 3,33/IP) |
| Preço 50 IPs | **US$ 160** (US$ 3,20/IP, faixa 21–50) | **~US$ 145** (US$ 2,91/IP) | **US$ 135** (US$ 2,70/IP) |
| Piso por volume | US$ 2,50/IP (101+) | desconto por quantidade (cotar) | US$ 2,10/IP (2.000) |
| Mínimo | 1 IP (1 dia US$ 2,00) | 1 IP (~US$ 3/mês) | 3 IPs |
| Contrato/troca | sem KYC; troca pelo painel; desconto 1–12% por prazo | refund em 1 dia (crédito ou troca); FUP de banda | 14 dias money-back; FUP 100 GB/IP/mês |
| Risco principal | estoque BR pode variar por cidade | preço BR só aparece no checkout; estoque por país | linha "shared" barata (US$ 0,47/IP) **não serve** |

**Leitura:** Proxy-Seller é o melhor custo por IP; Decodo tem o melhor
autoatendimento de ASN/cidade; QuanticData é o mais transparente sobre estoque
BR e o mais fácil de trocar IP. Comprar dos três também entrega a diversidade de
ASN que o §1 exige.

> **Não confundir:** "shared ISP" (Decodo US$ 0,47/IP) é IP usado por vários
> clientes — barato, mas colide com outros bots/usuários e derruba a sessão.
> Para a frota, só **dedicated**.

---

## 3. Custo

### 3.1 Canário (5 IPs, 1 mês)

| Fornecedor | IPs | Custo/mês |
|---|---:|---:|
| QuanticData | 1 | US$ 3,80 |
| Proxy-Seller | 1 | ~US$ 2,91 |
| Decodo | 3 (mínimo da grade) | US$ 9,99 |
| **Total** | **5** | **~US$ 16,70** |

> O Decodo não vende menos de 3 IPs; por isso ele entra com 3 no canário. Se
> preferir 2 IPs por fornecedor, use QuanticData + Proxy-Seller (ambos vendem 1)
> e deixe o Decodo para o lote de 50.

Custo real do canário inclui as contas descartáveis (5) e o tempo de operação —
o proxy é a parte barata. O caro é descobrir tarde que o ASN não passa.

### 3.2 Frota (50 IPs, 1 mês)

| Cenário | Composição | Custo/mês | Comentário |
|---|---|---:|---|
| Monofornecedor barato | Decodo 50 @ 2,70 | **US$ 135** | menor custo, um único ASN/fornecedor |
| Monofornecedor meio | Proxy-Seller 50 @ 2,91 | **US$ 145** | bom custo; confirmar ASNs no checkout |
| Monofornecedor flexível | QuanticData 50 @ 3,20 | **US$ 160** | troca fácil, sem KYC |
| **Mix recomendado** | 20 QD + 20 PS + 10 Decodo | **~US$ 157** | 3 fornecedores, mais ASNs distintos |
| Com reserva | QuanticData 55 @ 3,00 (faixa 51–100) | **US$ 165** | 50 em uso + 5 spares; melhor US$/IP que 50 |
| Agressivo 2 contas/IP | 25 IPs (10 QD + 10 PS + 5 Decodo) | **~US$ 84** | **não recomendado** (§5) |

### 3.3 Custos escondidos

- **VAT/imposto** (Decodo "+ VAT"; QuanticData/Proxy-Seller variam por país).
- **Câmbio e IOF** se pagar em cartão internacional.
- **Substituição de IP** fora da janela de refund (alguns cobram por troca).
- **Tempo de operação:** qualificação, soak de 72 h e canário consomem ~1 dia
  de trabalho por lote.
- **Retrabalho:** comprar 50 de um ASN bloqueado custa 100% do valor + 50 contas.

---

## 4. ASN, cidade e diversidade

**Regras de compra (pedir por escrito antes de pagar):**

- Lista dos IPs com **IP, ASN, operadora, cidade/UF e /24** antes do pagamento.
- **≥ 4 ASNs distintos** em 50 IPs; **≤ 10–15 IPs por ASN**.
- **≤ 1 IP por /24** (o erro atual é 9 IPs na mesma /24 — cluster).
- Cidades: priorizar **SP/RJ** (latência e volume de rotas), mas **não** exigir
  cidade única: 50 IPs só em SP tende a concentrar ASN. Geo BR é o critério
  duro; cidade é otimização.
- Operadoras desejáveis: **Claro/Vivo/TIM/Oi/Algar/Brisanet/Vero** (ASNs
  residenciais reais). Rejeitar ASN de hosting.
- Se o fornecedor não garante diversidade, reduzir o lote (ex.: 10 IPs) e
  completar com outro fornecedor.

**Alvo de latência** (do VPS que roda o bot até um endpoint BR):
TCP p50 **< 60 ms**, p95 **< 120 ms**; SOCKS5 + HTTPS p50 **< 1 s**.
Acima de 3 s de mediana, o IP não serve para PvP.

---

## 5. O limite ~2 contas/IP do Mush (e por que não usá-lo)

Evidências de [research/antibot.md](../research/antibot.md) §1 e §5.1:

| Limite observado | Implicação |
|---|---|
| **~2 contas simultâneas por IP** | 50 contas caberiam em 25 IPs — mas cada IP vira ponto único de falha para 2 bots |
| **~3 IPs distintos por conta** (histórico) | Trocar IP "para balancear" consome a cota da conta; cada troca é um evento suspeito |
| **Limite de criação de contas por IP** | Cadastro **nunca** no pool de gameplay |
| **"IP restrito de entrar"** | Punição por IP (horas a dias) derruba **todos** os bots daquele IP, sem appeal |

**Decisão:** operar **1 conta/IP** e tratar as 2 contas/IP como buffer apenas em
emergência (fornecedor atrasou entrega), nunca como projeto. Com 2 contas/IP:

- um "IP restrito" derruba 2 bots e pode contaminar 2 contas;
- as duas contas passam a ter o mesmo histórico de IP (e de ban, se houver);
- a economia é de ~US$ 80/mês — menos que o custo de uma onda de ban.

**Cota por conta:** manter o **mesmo IP** durante toda a vida útil. Se precisar
trocar (IP morto/queimado), registrar no ledger e assumir que 1 das ~3 trocas
foi consumida. Não rotacionar por carga, latência ou "limpeza".

**Contagem para 50 bots:**

| Modelo | IPs | Contas/IP | Risco |
|---|---:|---:|---|
| Alvo | 50 (+5 spare) | 1 | baixo; falha isolada |
| Buffer | 40 | 1,25 | aceitável só em transição |
| Agressivo | 25 | 2 | **não recomendado**; raio de ban dobrado |

---

## 6. Canário: 5 IPs antes de 50

### 6.1 Fase A — qualificação passiva (sem Mush)

Rodar em cada um dos 5 IPs, **sem abrir conexão com o servidor**:

```bash
IP=203.0.113.10   # exemplo

# 1) ASN / geo / hosting / proxy
curl -s "http://ip-api.com/json/$IP?fields=status,countryCode,regionName,city,as,asname,isp,org,hosting,proxy,mobile"

# 2) classificação de proxy/VPN (keyless, ~100 consultas/dia)
curl -s "https://proxycheck.io/v2/$IP?vpn=1&asn=1&risk=1"

# 3) ASN e org
curl -s "https://ipinfo.io/$IP/json"

# 4) flags de datacenter/abuso (keyless)
curl -s "https://api.ipapi.is/?q=$IP"
```

**Aceite (todos obrigatórios):**

- `countryCode == "BR"` (idealmente SP/RJ);
- `hosting == false`, `proxy == false`, `mobile == false` no ip-api;
- `type` do proxycheck **não** em `Hosting`, `VPN`, `Tor`, `Public Proxy` —
  mesmo que venha `proxy: no` (o Mush olha `type`/ASN);
- `is_datacenter`, `is_vpn`, `is_proxy`, `is_abuser` falsos no ipapi.is;
- ASN na allowlist de ISP, **fora** da blocklist de hosting;
- `/24` único no lote; ASN dentro do teto do §4.

### 6.2 Fase B — sticky e latência (sem Mush)

```bash
# exit IP e latência por 20 amostras
for i in $(seq 20); do
  curl -s -o /dev/null -w "%{http_code} %{time_connect} %{time_total}\n" \
    --proxy "socks5h://USER:PASS@HOST:PORT" https://api.ipify.org
  sleep 2
done
```

- [ ] Exit IP é o mesmo nas 20 amostras e igual ao IP vendido.
- [ ] Handshake SOCKS5 + HTTPS com p50 < 1 s, p95 < 3 s.
- [ ] Teste de reconexão: fechar o socket, esperar 5 min, repetir 5× em 6 h —
      **mesmo IP** sempre.
- [ ] Autenticação user:pass funciona de um VPS limpo (sem IP whitelist).
- [ ] Soak de 72 h: ping a cada 5 min, medir quedas. Alvo: **≥ 99% de sucesso**.

### 6.3 Fase C — canário com conta descartável (decisão explícita)

Só depois de A e B aprovados, e ciente de que **este é o único teste que o Mush
pode ver**. Regras:

- 1 conta descartável por IP; **1 tentativa** por IP; sem retry em loop.
- Entrada escalonada (≥ 2 min entre conexões), sessão curta (15–30 min).
- Observar as mensagens de kick: `"Tente remover Proxy ou VPN"`,
  `"IP restrito de entrar"`, `"A sua operadora (ASxxxxx ...) está bloqueada"`.
- Se qualquer IP tomar "IP restrito" ou ban: **rejeitar o provedor/subnet
  inteiro** e não comprar os 50.
- Nunca usar contas do estoque principal neste teste.

### 6.4 Go/No-Go

| Resultado (5 IPs) | Decisão |
|---|---|
| 5/5 passam A + B, 0 incidente em C | **Go** para 50 (mix §3.2) |
| 4/5 passam A + B, 0 incidente em C | Go com 1 substituto; monitorar ASN do IP reprovado |
| Qualquer "IP restrito" em C | **No-Go** no fornecedor/subnet; trocar e recomeçar |
| 2+ IPs com `hosting`/`VPN` ou latência p95 > 3 s | No-Go no lote; pedir novos IPs antes de pagar |

### 6.5 Cronograma

| Dia | Ação | Critério de avanço |
|---|---|---|
| D0 | Contratar 5 IPs (1 QD + 1 PS + 3 Decodo), exigir lista com ASN//24 | lista entregue |
| D0 | Fase A (passiva) nos 5 | 5/5 aceitos |
| D0–D1 | Fase B (sticky, latência, soak curto de 6 h) | 5/5 sticky; p95 ok |
| D1 | Soak 24 h | ≥ 99% de sucesso |
| D2 | Fase C (canário, conta descartável) | 0 incidente |
| D3 | Soak 72 h fecha | ≥ 99% de sucesso |
| D4 | Pedir cotação de 45–50 IPs com diversidade de ASN | proposta com ASN//24 por IP |
| D5–D7 | Ramp 5 → 10 → 20 (ver RUNBOOK) | 0 IP restrito/ban |
| Semana 2 | 50 IPs | 0 incidente na semana |

---

## 7. Contrato: o que exigir por escrito

Pedido de cotação (copiar para o fornecedor):

1. **Produto:** ISP/static residential **dedicado** (1 cliente por IP), não
   shared, não rotativo.
2. **Lista prévia:** IP, ASN, operadora, cidade/UF e /24 de cada endereço
   **antes do pagamento**; direito de recusar IP em ASN de hosting.
3. **Diversidade:** ≥ 4 ASNs e ≤ 1 IP por /24 no lote de 50; informar se o
   estoque BR está concentrado em um ASN.
4. **Sticky:** IP fixo por todo o período; mesmo IP após reconexão; sem rotação
   automática.
5. **Banda:** ilimitada sob FUP; informar o limite real (Decodo cita 100 GB/IP/mês).
6. **Troca:** substituição de IP queimado/defeituoso sem custo, com prazo
   (ex.: 48 h) e sem obrigar a trocar o ASN inteiro.
7. **SLA:** uptime ≥ 99%; o que acontece em caso de queda (crédito/proporcional).
8. **Prazo:** 30 dias inicial; preço travado por 90 dias; desconto só depois do
   canário.
9. **Pagamento/nota:** PIX/cartão, invoice, VAT explícito no checkout.
10. **KYC:** informar antes se há verificação (Bright Data exige para
    residencial/mobile; QuanticData não).
11. **Baixa:** como cancelar e se o IP é liberado/reciclado para outro cliente
    (importante: IP reciclado volta queimado).

---

## 8. Riscos

| Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|
| IP já queimado/reciclado | média | alto | lista prévia + Fase A + troca gratuita; ledger de IP |
| ASN bloqueado pelo Mush | média | alto | ≥ 4 ASNs; ≤ 10–15 IPs/ASN; canário por ASN |
| "Residencial" de revendedor é proxy listado | média | alto | ipapi.is/IPQS/Spur; amostra antes do lote |
| Sticky quebra e IP muda | baixa | alto | teste de reconexão 5×; cláusula de IP fixo |
| Lote concentrado em 1 /24 | alta | alto | exigir /24 na lista; recusar cluster |
| Cobrança por GB estoura | média | médio | ISP com banda ilimitada/FUP; medir GB/bot |
| Fornecedor desaparece/apreensão | baixa | alto | 2–3 fornecedores ativos (caso NetNut) |
| Tentação de 2 contas/IP | alta | alto | §5: 1:1; buffer só emergencial |
| Canário queima conta/IP | certa | baixo | conta descartável, 1 tentativa, sem retry |
| ToS/abuso do provedor | média | médio | uso de jogo; checar AUP; não usar para cadastro em massa |
| Latência/jitter BR | média | médio | p50/p95 no aceite; preferir SP/RJ |

---

## 9. Pós-compra (operacional)

- **Inventário:** planilha/ledger com `proxyId, ip, asn, operadora, cidade,
  /24, fornecedor, data, conta, status (active/quarantine/burned), motivo`.
- **`proxies.txt`:** formato `host:port:user:pass` (o pool já parseia); **nunca**
  escrever o arquivo a partir do bot — estado fica em memória
  ([PLANO-MESTRE.md](./PLANO-MESTRE.md), DEC-17).
- **Ban ledger:** IP/conta que tomou "IP restrito"/VPN kick entra em quarentena
  ≥ 24 h e não volta para o pool sem revisão.
- **Substituição:** ao trocar IP, atualizar ledger e registrar que a conta
  consumiu 1 dos ~3 IPs históricos.
- **Cadastro:** pool separado e descartável; nunca o IP de gameplay.

---

## 10. Fontes

- Preços/cobertura: [research/proxy-databases.md](../research/proxy-databases.md)
  (12/12/2026), com páginas de QuanticData, Proxy-Seller, Decodo, Oxylabs,
  Bright Data e IPRoyal.
- Preço Proxy-Seller ISP BR (US$ 2,91/IP em 10 IPs) e Decodo dedicated
  (US$ 2,90/IP em 10): proxycosts.com/locations/brazil, leitura de 02–12/12/2026.
- Limites do Mush (~2 contas/IP, ~3 IPs/conta, "IP restrito") e critérios de
  qualificação: [research/antibot.md](../research/antibot.md) §1, §5.1.
- Política de pool/sticky: [research/infra-proxy-pool.md](../research/infra-proxy-pool.md)
  e [PLANO-MESTRE.md](./PLANO-MESTRE.md) DEC-17/DEC-34.
- Rampa de conexão e kick handling: [RUNBOOK.md](./RUNBOOK.md).

> Preços e estoque mudam; revalidar a lista prévia e o checkout antes de pagar.
