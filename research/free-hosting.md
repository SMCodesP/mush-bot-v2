# Alternativas ao Oracle Always Free para Hospedagem 24/7 (Dez/2026)

> **Contexto:** Avaliação de opções gratuitas (ou quase gratuitas) para rodar a frota `mush-bot` **24/7 sem PC ligado**, considerando a carga-alvo de **50 bots** (~7,5–8 GB RAM, ~2 vCPUs médias / 4 vCPUs pico, ~5–15 GB egress/mês) e o ambiente **canário** (~5 bots, ~600–800 MB RAM).
> **Premissa de rede:** Todos os provedores abaixo usam IPs de datacenter (ASN bloqueado pelo anti-VPN do Mush). Portanto, o uso de **proxies SOCKS5 residenciais/ISP brasileiros** continua obrigatório e é um custo separado da hospedagem (ver [hosting.md](./hosting.md)).

---

## 1. Resumo Comparativo (Dez/2026)

| Provedor / Plano | Recursos Free | Custo Real (24/7) | Limites Críticos & Pegadinhas | Capacidade p/ Frota | Veredito |
|------------------|---------------|-------------------|-------------------------------|---------------------|----------|
| **Oracle Always Free (Ampere A1)** | **2 OCPU ARM, 12 GB RAM** (pool 1.500 OCPU-h / 9.000 GB-h), 200 GB disco, 10 TB egress | **US$ 0/mês** | Reduzido de 4/24 para **2/12 em Jun/2026**; Home Region fixa; falta estoque (*Out of capacity*); **reclaim em 7 dias** se CPU, rede e RAM < 20% | **~45–50 bots** (justo nos 12 GB, ~2 OCPU) | **Recomendado (Principal)** se conseguir capacidade + PAYG anti-reclaim |
| **Oracle Always Free (AMD Micro)** | 2× VMs (`1/8 OCPU`, **1 GB RAM** cada), 10 TB egress | **US$ 0/mês** | CPU muito fraca (burstable 1/8 OCPU) e apenas 1 GB RAM por VM | **~4–6 bots/VM** (total ~8–10 bots) | **Canário / Hive** apenas |
| **GCP `e2-micro` Always Free** | 0,25 vCPU (burst 2), **1 GB RAM**, 30 GB Standard Disk | **US$ 0/mês** (risco **~US$ 3,65/mês** IPv4 + egress) | Só **3 regiões US** (`us-central1`, `us-west1`, `us-east1`); **1 GB egress/mês**; IPv4 externo custa **US$ 0,005/h (~US$ 3,65/mês)** se sair da cota free | **~5 bots (canário)**; egress estoura fácil em 24/7 | **Só Canário** (máx. 5 bots) |
| **AWS Free Tier (12 meses)** | `t2.micro` / `t3.micro` (**1 GB RAM**, 1–2 vCPU), 30 GB EBS, 100 GB egress | **US$ 0** por 12 meses (depois ~US$ 8–10+/mês) | Expira em 12 meses; créditos de CPU (T-series); após 12 meses fica caro | **~5 bots** temporariamente | **Descartado** (temporário e pouca RAM) |
| **Azure Free Account (12 meses)** | VM `B1s` (1 vCPU, **1 GB RAM**), 15 GB egress + US$ 200 (30 dias) | **US$ 0** por 12 meses (depois ~US$ 8+/mês) | Expira em 12 meses; `B1s` com 1 GB RAM é apertado | **~5 bots** temporariamente | **Descartado** (temporário e pouca RAM) |
| **Fly.io Free Plan** | **US$ 5/mês** de crédito (exige cartão); máx. **3 Machines**, volumes até 5 GB | **US$ 0** até US$ 5/mês; 1 GB RAM custa **US$ 6,70/mês** | `shared-cpu-1x`: 256 MB = **US$ 2,19**, 512 MB = **US$ 3,69**, 1 GB = **US$ 6,70**; sem cartão para em 5 min | **~3–8 bots** (dentro dos US$ 5/mês) | **Insuficiente** (50 bots custariam US$ 50+/mês) |
| **Koyeb (Free / Starter)** | **512 MB RAM**, **0,1 vCPU**, 2 GB SSD | **US$ 0** (Pro base **US$ 29/mês**) | **Sleep após 1h** sem tráfego HTTP; hold de US$ 29 no cartão; 0,1 vCPU não aguenta pathfinding | **0** (dorme e falta CPU) | **Descartado** |
| **Render (Free)** | Web Service free (~512 MB RAM, 0,1 CPU compartilhada) | **US$ 0** | **Sleep após 15 min** de inatividade HTTP; cold start ~50s | **0** (dorme) | **Descartado** |
| **Railway (Free)** | ~**500 MB RAM**, até 1 vCPU, até 3 serviços (crédito mensal limitado) | **US$ 0** | **Sleep após 5–10 min** sem tráfego de saída; crédito não sustenta escala 24/7 | **~2–4 bots** (instável) | **Descartado** |
| **Cloud Run / Container Apps** | 180.000 vCPU-s + 360.000 GiB-s/mês (~50 vCPU-h) | **US$ 0** (estoura em ~2 dias se always-on) | **Scale-to-zero** derruba TCP; Cloud Run mata TCP ocioso (20 min); `minReplicas >= 1` ou CPU always-on cobra caro | **0** (incompatível com TCP 24/7 free) | **Descartado** |
| **GitHub Actions** | 2 vCPU, 7 GB RAM (Linux); **$12/mês = 2.000 min** (repo privado) | **US$ 0** (limitado a ~33h/mês em privado) | **Máx. 6h/job**; efêmero; **IP Azure**; viola ToS para bots persistentes | **0** (inadequado) | **Descartado** |
| **Serv00** | **512 MB RAM**, **15 processos**, 3 GB SSD, **FreeBSD** | **US$ 0** | **Proíbe proxy/VPN/tunneling** no ToS (ban imediato); FreeBSD (sem Docker, incompatível com deps Linux) | **0** (incompatível/ban) | **Descartado** |
| **Student Packs (GitHub)** | **Azure for Students US$ 100**; DigitalOcean **descontinuado** | **US$ 0** até acabar crédito | Exige vínculo acadêmico; DO ($200) encerrou no Pack em **Jul–Ago/2026** | **~15–50 bots** por poucos meses | **Temporário** (só para testes/curto prazo) |
| **VPS Pago (Fallback)** | Ex.: **Hetzner CX32** (4 vCPU, 8 GB) ou **Contabo VPS 1/2** (4–6 vCPU, 8–12 GB) | **US$ 5 – 8/mês** | Sem pegadinhas de capacidade/reclaim; arquitetura `x86_64` nativa | **50 bots com folga** | **Recomendado (Fallback)** |

---

## 2. Análise Detalhada por Provedor

### 2.1 Oracle Cloud Always Free (OCI)
- **Especificações atuais (pós-Junho/2026):** Em junho de 2026, a Oracle reduziu silenciosamente a cota gratuita das instâncias **Ampere A1 (ARM64)** pela metade: de 4 OCPUs / 24 GB RAM para **2 OCPUs e 12 GB RAM** (pool mensal de **1.500 OCPU-horas** e **9.000 GB-horas**). Inclui também **2 VMs AMD Micro** (`1/8 OCPU`, 1 GB RAM cada), **200 GB** de Block Volume e **10 TB/mês** de egress.
- **Home Region fixa:** Recursos Always Free só podem ser criados na *Home Region* escolhida no cadastro (não é possível migrar depois). Para o Mush, `sa-saopaulo-1` dá ~5–15 ms de ping, mas sofre escassez crônica de estoque (*"Out of host capacity"*). Regiões nos EUA (`us-ashburn-1` / `us-phoenix-1`) têm mais estoque, porém adicionam ~115–130 ms de RTT até o proxy BR.
- **Política de Reclaim (7 dias):** Contas puramente Free sofrem desligamento/reclaim se **todos os 3 critérios** ficarem **abaixo de 20%** no 95º percentil por **7 dias consecutivos**: CPU < 20%, Rede < 20% e Memória < 20% (regra específica para Ampere A1).
  - *Como evitar:* Migrar a conta para **Pay-As-You-Go (PAYG)** (exige cartão, mas não cobra nada enquanto o uso permanecer dentro dos 2 OCPUs / 12 GB / 200 GB) — contas PAYG são isentas da política de reclaim por ociosidade — ou manter consumo legítimo de RAM acima de 20% (> 2,4 GB).
- **Cabe a frota de 50 bots?**
  - **Sim, no limite:** 50 bots `mineflayer` consomem ~6 GB (120 MB/bot) + Hive/SO/Docker (~1,5 GB) = **~7,5–8 GB RAM** e **~1,5–2,5 vCPUs** médias. Nos **12 GB / 2 OCPU** atuais, os 50 bots cabem (especialmente rodando sem Redis separado, via IPC/single-host, e com zram/swap de segurança), mas sem a folga confortável que existia nos antigos 24 GB / 4 OCPU. Atenção a builds `linux/arm64` para dependências nativas (`canvas`, `bun`).

### 2.2 Google Cloud Platform (GCP) — `e2-micro` Always Free
- **Especificações:** 1 instância `e2-micro` (0,25 vCPU contínua com burst para 2 vCPUs, **1 GB RAM**), até **30 GB** de Standard Persistent Disk (HDD — SSD/Balanced cobram à parte) e **1 GB/mês** de egress (Standard Tier).
- **Restrição regional:** Válido apenas em **3 regiões dos EUA**: `us-central1` (Iowa), `us-west1` (Oregon) e `us-east1` (South Carolina).
- **Custo de IPv4 e Egress:** Embora 1 IPv4 externo em uso seja coberto pelas horas gratuitas *se* todos os parâmetros da VM estiverem estritamente dentro do Always Free, qualquer IP extra, região errada ou alteração fora da cota passa a cobrar **US$ 0,005/hora (~US$ 3,65/mês)**. Além disso, **1 GB/mês de egress** é baixíssimo: mesmo 5 bots ativos 24/7 consomem facilmente 15–45 GB/mês (ou ~0,5–1,5 GB/dia), gerando cobrança excedente (~US$ 0,08–0,12/GB).
- **Uso indicado:** **Apenas canário (até ~5 bots)** ou testes pontuais, monitorando teto de tráfego e billing alert.

### 2.3 AWS Free Tier & Azure Free Account (12 meses)
- **AWS:** 750 h/mês de `t2.micro` ou `t3.micro` (1 GB RAM), 30 GB EBS e 100 GB egress/mês durante os **12 primeiros meses**. Após 1 ano, vira cobrança normal (~US$ 8–10+/mês + egress de US$ 0,09/GB).
- **Azure:** US$ 200 de crédito nos primeiros 30 dias + 750 h/mês de VM `B1s` (1 vCPU, 1 GB RAM) e 15 GB egress/mês por **12 meses**.
- **Veredito:** Não atendem ao requisito de **custo zero perene** nem à escala de 50 bots (1 GB RAM comporta no máximo ~5 bots).

### 2.4 Fly.io (Free Plan & Preços `shared-cpu`)
- **Free Plan:** Sem cartão de crédito, oferece apenas US$ 1 por 7 dias e para Machines após 5 minutos. **Com cartão cadastrado**, concede **US$ 5/mês** de crédito gratuito, limitado a **3 Machines**, volumes de até 5 GB (US$ 0,15/GB/mês) e IPv4 compartilhado (IPv4 dedicado custa US$ 2/mês).
- **Tabela `shared-cpu-1x` (always-on, regiões US baratas):**
  - **256 MB RAM:** ~**US$ 2,19/mês** (~US$ 0,0030/h)
  - **512 MB RAM:** ~**US$ 3,69/mês** (ou ~US$ 4,39/mês dependendo do preset CPU/RAM)
  - **1 GB RAM:** ~**US$ 6,70/mês** (ou ~US$ 8,78/mês em presets com mais vCPU — já ultrapassa os US$ 5/mês gratuitos)
- **Veredito:** Com US$ 5/mês dá para manter apenas 1 Machine de 512 MB ou 2 de 256 MB (~3–8 bots). Para 50 bots (~8 GB RAM), o custo salta para **US$ 50+/mês**, muito acima de um VPS tradicional.

### 2.5 PaaS com Sleep: Koyeb, Render e Railway
- **Koyeb:** Plano Free dá **512 MB RAM / 0,1 vCPU** (2 GB SSD), mas **hiberna (scale-to-zero) após 1 hora** sem requisições HTTP de entrada e exige pré-autorização de US$ 29 no cartão. O plano **Pro custa US$ 29/mês** (inclui US$ 10 de compute).
- **Render:** Free Web Service hiberna após **15 minutos** de inatividade HTTP e leva ~50s para acordar.
- **Railway:** Free Plan (~500 MB RAM, até 1 vCPU, máx. 3 serviços) entra em sleep após **5–10 minutos** sem tráfego de saída e possui teto mensal de crédito que não sustenta workers pesados 24/7.
- **Veredito:** Todos os três são voltados a APIs web HTTP com tráfego intermitente, não a **clientes TCP persistentes 24/7** que precisam de RAM dedicada contínua.

### 2.6 Serverless Containers: Google Cloud Run & Azure Container Apps
- **Google Cloud Run:** Cota Always Free de 2 milhões de req/mês, **180.000 vCPU-s**, **360.000 GiB-s** e 1 GB egress/mês. Por padrão faz **scale-to-zero** (desliga o container e corta os sockets dos bots) e encerra conexões TCP ociosas (20 min internet / 10 min VPC). Se configurar *"CPU always allocated"* para manter os bots vivos 24/7, a cota gratuita de 180.000 vCPU-s (~50 horas de 1 vCPU) acaba em **~2 dias**, gerando fatura integral.
- **Azure Container Apps (ACA):** Cota free idêntica (**180.000 vCPU-s** e **360.000 GiB-s/mês**). Embora suporte triggers TCP via KEDA para escalar *entrada* TCP, bots de Minecraft são **conexões de saída**. Com `minReplicas: 0`, o container dorme e derruba os bots; com `minReplicas >= 1`, queima a cota em ~2 dias e cobra taxa idle/active contínua.

### 2.7 Por que GitHub Actions NÃO serve para bots persistentes
Embora runners Linux padrão ofereçam 2 vCPUs e 7 GB RAM, usar GitHub Actions como hospedagem de bots é inviável por **5 motivos técnicos e contratuais**:
1. **Limite rígido de 6 horas por job:** Todo job é encerrado à força ao atingir **6 horas** de execução, desconectando toda a frota simultaneamente e quebrando sessões 24/7.
2. **Cota de minutos insuficiente em repositórios privados:** O plano Free inclui **US$ 12/mês** de compute para repos privados, o que equivale a **2.000 minutos/mês** em Linux ($0,006/min) — apenas **33,3 horas/mês** (~1,1 hora por dia), contra 720 horas necessárias para 24/7.
3. **Ambiente totalmente efêmero:** Cada execução sobe uma VM limpa e descarta disco, memória e estado ao final. Não há persistência local de sessão/logs nem coordenação contínua sem infraestrutura externa.
4. **IPs de datacenter Azure:** Runners hospedados pelo GitHub rodam em datacenters do Microsoft Azure, cujo ASN é bloqueado pelo anti-VPN do Mush (exigindo proxies da mesma forma).
5. **Violação dos Termos de Serviço (ToS):** O GitHub proíbe expressamente o uso do Actions para hospedagem contínua fora de CI/CD, bots persistentes, proxies ou sobrecarga artificial de runners — o que resulta em suspensão da conta/organização.

### 2.8 Serv00
- **Especificações:** **512 MB RAM**, limite rígido de **15 processos simultâneos**, 3 GB SSD, sistema operacional **FreeBSD** (não Linux), sem Docker e com exigência de login a cada 90 dias.
- **Bloqueio de Proxy/VPN:** Os Termos de Serviço do Serv00 proíbem estritamente qualquer software ou tráfego de **proxy, VPN ou tunneling**, aplicando suspensão imediata e permanente. Além disso, rodar `bun`/Node + dependências nativas (`canvas`) em FreeBSD dentro de 512 MB / 15 processos é incompatível com a frota.

### 2.9 Student Packs (GitHub Student Developer Pack)
- **Microsoft Azure for Students (Ativo):** Concede **US$ 100 de crédito** (sem exigir cartão de crédito) + serviços gratuitos por 12 meses enquanto durar o vínculo acadêmico. Dá para rodar uma VM mediana (ex.: `B2s` ou `B2ms`) por alguns meses como laboratório, mas acaba quando o crédito zera.
- **DigitalOcean ($200 crédito — Descontinuado):** A DigitalOcean **encerrou sua participação** no GitHub Student Developer Pack; o resgate encerrou em **31/07/2026** e os créditos promocionais expiraram em **01/08/2026**. Não está mais disponível.

---

## 3. GitHub Actions para load test efêmero (não 24/7)

> **Aviso explícito:** Esta estratégia **NÃO serve para frota persistente (24/7)**. Cada job é encerrado em no máximo **6 horas**, o ambiente é totalmente efêmero (sem estado/disco entre execuções), os IPs são de datacenter Azure e usar Actions como hospedagem contínua viola os Termos de Serviço do GitHub.

Para **testes de carga pontuais e efêmeros** (ex.: validar pathfinding, combate ou estabilidade do servidor próprio sob 50–100 bots por alguns minutos ou poucas horas), o GitHub Actions em **repositório público** é viável a custo zero:

- **Limites do plano Free em repositório público:**
  - **Minutos:** **Ilimitados** em runners padrão hospedados pelo GitHub (Linux: 2 vCPUs, 7 GB RAM).
  - **Concorrência:** Até **20 jobs concorrentes** simultâneos.
  - **Duração máxima:** **6 horas por job** (após isso, o runner é morto automaticamente).
- **Dimensionamento via `strategy.matrix`:**
  - **50 bots:** `5 jobs × 10 bots` ou `10 jobs × 5 bots` (cabe com folga nos 7 GB RAM / 2 vCPUs de cada runner).
  - **100 bots:** `10 jobs × 10 bots` (dentro do teto de 20 jobs concorrentes).
- **Imagem no GHCR & disparo:**
  - Publicar a imagem pré-compilada no **GitHub Container Registry (`ghcr.io`)** para que cada job apenas faça `docker pull` em segundos, evitando build repetido.
  - Disparar sob demanda via **`workflow_dispatch`** (com inputs como quantidade de jobs, bots por job, alvo e duração do teste).
- **Ressalvas obrigatórias:**
  1. **ToS e abuso:** Os Termos de Serviço do GitHub proíbem usar runners para ataques, *flood*/DDoS contra terceiros ou hospedagem contínua. Execute **apenas** contra servidores próprios/autorizados de teste.
  2. **IPs Azure & anti-VPN:** Runners do GitHub rodam no **Microsoft Azure** (ASN de datacenter bloqueado pelo Mush). Ao testar no **próprio servidor**, **desative o anti-VPN e o limite de conexões por IP** (todos os bots de um mesmo job compartilham o mesmo IP de saída do runner).
  3. **Logs públicos e segredos:** Em repositório público, **qualquer pessoa pode ler os logs do workflow**. Nunca imprima credenciais, tokens, senhas ou IPs/endpoints privados nos logs; use `secrets` apenas quando estritamente necessário e evite vazar dados sensíveis em `stdout`/`stderr`.

---

## 4. Recomendação Final de Arquitetura

1. **Produção — Frota Completa (50 bots, ~8 GB RAM / ~2 vCPUs médias):**
   - **1ª Opção (Custo Zero): Oracle Cloud Always Free (Ampere A1 — 2 OCPU / 12 GB RAM).**
     - Cabe os 50 bots (~7,5–8 GB RAM totais) rodando em host único com Docker Compose / `systemd`, sem Redis separado (usando IPC interno) e com `zram`/swap de margem.
     - **Ação obrigatória:** Converter a conta para **PAYG** (sem sair dos limites 2/12) para impedir o **reclaim de 7 dias** por ociosidade e validar build `linux/arm64`.
   - **2ª Opção (Fallback Previsível — US$ 5–8/mês): VPS x86_64 dedicado.**
     - Se esbarrar na falta de estoque (*Out of capacity*) da Oracle ou precisar de mais folga de CPU/RAM em `x86_64` sem risco de reclaim, contratar **1 VPS de US$ 5–8/mês**:
       - **Hetzner CX32** (4 vCPU, 8 GB RAM, ~US$ 7,50/mês em `ash` US-East) — melhor estabilidade de CPU/rede.
       - **Contabo Cloud VPS 1/2** (4–6 vCPU, 8–12 GB RAM, ~US$ 6–8/mês) — mais RAM por dólar, porém com possível *noisy neighbor* de CPU.

2. **Canário / Staging (máx. 5 bots):**
   - **GCP `e2-micro` Always Free** (1 GB RAM em `us-central1` / `us-west1` / `us-east1` com disco Standard de 30 GB).
   - Usar **exclusivamente para testes curtos ou canário de até 5 bots**, configurando alerta de faturamento para não estourar o limite de **1 GB/mês de egress** nem gerar cobrança de IPv4 fora da cota (~US$ 3,65/mês).

---

## 5. Fontes Consultadas (Dez/2026)

- **Oracle Cloud Always Free (2 OCPU / 12 GB, Jun/2026 & Idle Reclamation):**
  - Oracle OCI Documentation — *Always Free Resources*: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
  - InfoQ (2026) — *Oracle Halves Always Free Ampere A1 Limits to 2 OCPUs / 12 GB*: https://www.infoq.com/
- **Google Cloud Free Tier (`e2-micro`, IPv4, Cloud Run):**
  - Google Cloud — *Free Cloud Features & Always Free Limits*: https://cloud.google.com/free/docs/free-cloud-features
  - Google Cloud VPC Pricing — *External IPv4 Pricing ($0.005/hr)*: https://cloud.google.com/vpc/network-pricing
  - Google Cloud Run — *Pricing & Outbound TCP Limits*: https://cloud.google.com/run/pricing
- **AWS & Azure Free Tiers / Container Apps:**
  - AWS Free Tier: https://aws.amazon.com/free/
  - Azure Free Account & Container Apps Pricing: https://azure.microsoft.com/en-us/pricing/details/container-apps/
- **Fly.io, Koyeb, Render, Railway:**
  - Fly.io Pricing & Free Plan: https://fly.io/docs/about/pricing/
  - Koyeb Pricing (Free / Pro $29): https://www.koyeb.com/pricing
  - Render Pricing & Free Tier Sleep: https://render.com/docs/free
  - Railway Pricing & Free Plan: https://docs.railway.com/reference/pricing/plans
- **GitHub Actions, Serv00 & Student Pack:**
  - GitHub Docs — *Usage limits, billing, and administration for GitHub Actions*: https://docs.github.com/en/actions/administering-github-actions/usage-billing-and-administration
  - Serv00 Terms of Service (FreeBSD, 512 MB, 15 processos, proibição de Proxy/VPN): https://www.serv00.com/tos
  - GitHub Education — *Student Developer Pack* (Azure for Students ativo; saída da DigitalOcean em Jul–Ago/2026): https://education.github.com/pack
