# Hospedagem e Capacidade — Frota de 50 Bots (`mush-bot`)

> Documento de referência para decisão de infraestrutura (baseado em [docs/ARQUITETURA.md](../docs/ARQUITETURA.md)).
> Preços estimados em **USD/mês** (referência de tabela pública; não inclui custo de proxies residenciais/ISP).

---

## 1. Perfil de Recursos por Bot (50 Bots)

Cada instância `mineflayer` (Minecraft 1.8.9) mantém em memória chunks ao redor do jogador, entidades próximas, física/pathfinding (`mineflayer-pathfinder`) e estado de combate (`@nxg-org/mineflayer-custom-pvp`).

| Componente | RAM por unidade | CPU por unidade | Observação |
|------------|-----------------|-----------------|------------|
| **Bot `mineflayer` (1.8.9)** | 80 – 150 MB | 0.03 – 0.08 vCPU | Picos durante carregamento de chunks, pathfinding e combate em grupo |
| **Worker (5–10 bots/processo)** | 500 MB – 1.2 GB | 0.25 – 0.6 vCPU | Isola falhas e limita pausas de GC; 5 a 10 workers para 50 bots |
| **Hive (control plane + WS)** | 150 – 300 MB | 0.1 – 0.2 vCPU | Processo único sem bots; gerencia estado, ordens e proxy pool |
| **Redis (pub/sub + estado)** | 64 – 128 MB | < 0.1 vCPU | Opcional em single-host (IPC resolve), necessário em multi-host |
| **SO + Docker + margem GC** | 800 MB – 1.2 GB | 0.2 – 0.4 vCPU | Evita OOM killer em picos simultâneos |

### Dimensionamento Total para 50 Bots

- **RAM mínima segura:** `50 × 120 MB` (6 GB) + Hive/Redis/SO (~1.5 GB) = **~7.5–8 GB RAM** (recomendado **8–16 GB** para folga de GC e pathfinding).
- **CPU:** **4 vCPUs** dedicadas ou compartilhadas com boa disponibilidade (carga média ~1.5–2.5 vCPUs; picos no login/spawn e PvP em massa).
- **Rede:** ~10–30 KB/s por bot em jogo (~0.5–1.5 MB/s total ≈ 4–12 Mbps). Tráfego mensal estimado: **5–15 GB/mês** (dependendo do tempo ativo).
- **Gargalo real:** **Reputação de IP / anti-VPN** (ASN de datacenter é bloqueado pelo Mush) e **latência até `br.mush.com.br`** (São Paulo), **não** CPU bruta.

> **Nota sobre custo de proxies:** Como todo provedor de cloud/VPS usa IPs de datacenter (bloqueados pelo anti-VPN do Mush), os bots precisam sair via **proxies SOCKS5 residenciais ou ISP estáticos brasileiros** (1 IP sticky por bot). Estime **US$ 50–150/mês** para 50 IPs ISP dedicados ou **US$ 3–8/GB** em residencial rotativo/sticky (~US$ 15–120/mês). Esse custo é **ortogonal** à hospedagem.

---

## 2. Comparativo de Opções de Hospedagem (50 Bots)

| Opção | Spec sugerida (50 bots) | Custo Compute/mês | Latência p/ Mush (BR) | Adequação | Veredito |
|-------|-------------------------|-------------------|-----------------------|-----------|----------|
| **VPS Único — Hetzner** | CX32 (4 vCPU, 8 GB RAM) ou CX42 (8 vCPU, 16 GB) | **~US$ 7.50 – 18** | ~180–210 ms (EU) / ~120 ms (US-East) | Excelente custo/RAM; requer proxy BR para mascarar rota/IP | **Recomendado** (se usar proxy BR) |
| **VPS Único — Contabo** | Cloud VPS 2 (6 vCPU, 12 GB RAM) ou VPS 1 (4 vCPU, 8 GB) | **~US$ 6 – 12** | ~180–220 ms (EU) | Muita RAM por dólar; CPU "noisy neighbor" possível | **Bom** (alternativa barata) |
| **VPS Único — Oracle Always Free** | Ampere A1 ARM (4 OCPU, 24 GB RAM, até 200 GB disco) | **US$ 0** (Free Tier) | **~5–15 ms** (região São Paulo `sa-saopaulo-1`) | Melhor hardware gratuito + região BR nativa; risco de disponibilidade/encerramento de conta Free | **Recomendado** (melhor custo-benefício, com backup) |
| **Fly.io** | 5–10 MicroVMs `shared-cpu-2x` / `performance-1x` (1–2 GB cada) | **~US$ 35 – 75** | **~5–15 ms** (região `gru` São Paulo) | Deploy rápido, escala por worker, mas caro por GB de RAM comparado a VPS | **Opcional** (bom se quiser PaaS em `gru`) |
| **AWS EC2** | `t3.large` / `t3a.large` (2 vCPU, 8 GB) ou `c6i.xlarge` (4 vCPU, 8 GB) | **~US$ 55 – 125** (+ egress US$ 0.09/GB) | **~5–15 ms** (`sa-east-1` São Paulo) | Confiável, porém **4–8x mais caro** que VPS equivalente; `sa-east-1` tem ágio de preço | **Não recomendado** (caro) |
| **1 EC2 por bot** | 50× `t3.nano`/`t3.micro` | **~US$ 190 – 420** | ~5–15 ms (`sa-east-1`) | Operação complexa, desperdício de RAM de SO ×50, IPs ainda são AWS (datacenter) | **Descartado** |
| **Lambda / Cloud Run** | 50 invocações/containers | **~US$ 40 – 120+** | Variável | Incompatível com conexões TCP/Minecraft longas, timeout (15–60 min), cold start e sem estado persistente | **Descartado** |
| **Multi-VPS** | 2–3× VPS (4 GB cada) + Hive separado | **~US$ 15 – 40** | Depende da região | Reduz raio de falha e permite distribuir carga; adiciona Redis/WS entre hosts e complexidade operacional | **Opcional** (só acima de 100 bots ou redundância) |

---

## 3. Análise Detalhada (Prós e Contras)

### 3.1 VPS Único (Hetzner / Contabo / Oracle Always Free)

- **Oracle Cloud Always Free (Ampere A1 — `sa-saopaulo-1`):**
  - **Prós:** Custo zero, 24 GB RAM / 4 OCPUs ARM64 (sobra RAM para 50+ bots, Hive, Redis e métricas), região em São Paulo com latência mínima até o Mush.
  - **Contras:** Estoque de instâncias A1 Free costuma esgotar em `sa-saopaulo-1`; contas Free Tier podem ser reclamadas se ficarem ociosas ou violarem ToS; arquitetura `arm64` exige atenção em dependências nativas (ex.: `canvas` no Docker).
- **Hetzner (CX32 / CX42):**
  - **Prós:** Melhor estabilidade de CPU/rede na faixa de preço, Terraform/API excelentes, 20 TB de tráfego incluso, rede limpa e rápida.
  - **Contras:** Sem região na América do Sul (somente Alemanha, Finlândia, EUA Leste/Oeste). Como o tráfego dos bots passará por proxies SOCKS5 brasileiros, o caminho será `VPS (US/EU) -> Proxy (BR) -> Mush (BR)`, adicionando ~110–190 ms de RTT ao PvP.
- **Contabo (VPS 1 / VPS 2):**
  - **Prós:** 8–12 GB de RAM por ~US$ 6–12/mês; aceita pagamento internacional com facilidade.
  - **Contras:** Overbooking de CPU em horários de pico (steal time alto), suporte lento, sem datacenter no Brasil.

### 3.2 Fly.io

- **Prós:** Possui PoP em São Paulo (`gru`), deploy nativo com `Dockerfile`, isolamento natural por máquina (1 worker por Machine), restart automático e rede privada WireGuard (`6pn`) entre Hive e Workers.
- **Contras:** Preço por GB de RAM é significativamente maior que um VPS (50 bots precisam de ~8 GB dedicados = ~US$ 50+/mês só de RAM); IPs de saída ainda são datacenter (exige proxy pool da mesma forma).

### 3.3 AWS EC2

- **Prós:** Presença em São Paulo (`sa-east-1`), ecossistema maduro (IAM, EBS, CloudWatch, Terraform).
- **Contras:** `sa-east-1` é uma das regiões mais caras da AWS (~30–50% acima de `us-east-1`), além de cobrança de egress (~US$ 0.09–0.15/GB). Subir 1 EC2 por bot multiplica custo de SO/EBS sem resolver o bloqueio de ASN.

### 3.4 Lambda / Cloud Run

- **Prós:** Nenhum relevante para bots persistentes.
- **Contras:**
  - **AWS Lambda:** Limite rígido de **15 minutos** por execução; sem socket TCP persistente entre invocações.
  - **Cloud Run:** Orientado a HTTP/request; instâncias sem tráfego HTTP recebem throttling de CPU (`cpu-throttling`) e podem ser recicladas a qualquer momento, derrubando sessões do Minecraft. Mesmo com `min-instances` e CPU always-on, sai mais caro que um VPS e tem limite de timeout/ciclo de vida.

### 3.5 Multi-VPS

- **Prós:** Isolamento físico (se 1 VPS cair ou sofrer throttling, parte da frota continua ativa); facilita escalar além de 100 bots ou separar o Hive dos Workers.
- **Contras:** Exige Redis exposto em rede privada (WireGuard/VPN), orquestração distribuída (Docker Swarm / Ansible / scripts SSH em N hosts) e monitoramento agregado. Para 50 bots, é complexidade desnecessária.

---

## 4. Recomendação Final

1. **Cenário Principal (Melhor Custo-Benefício + Baixa Latência):**
   - **Oracle Cloud Always Free (Ampere A1 — 4 OCPU / 24 GB RAM em `sa-saopaulo-1`)** rodando **Docker Compose** (Hive + 5–10 Workers de 5–10 bots cada + Redis).
   - **Custo de compute:** **US$ 0/mês** (ou ~US$ 10–15/mês se usar Pay-As-You-Go caso não haja estoque Free em `sa-saopaulo-1`, ou rodar o Hive no Oracle Free e workers em VPS pago).
   - **Atenção:** Construir imagem Docker multi-arch (`linux/arm64`) validando `canvas` e `bun`.

2. **Cenário Fallback / Previsível (x86_64 sem fila de estoque):**
   - **1 VPS único Hetzner CX32 (4 vCPU, 8 GB RAM, US-East Ashburn `ash`)** ou **CX42 (8 vCPU, 16 GB RAM)** para folga de memória.
   - **Custo de compute:** **~US$ 7.50 – 18/mês**.
   - Escolher **US-East (`ash`)** em vez de Europa reduz o RTT base até o Brasil (~115–130 ms vs ~190–210 ms).

3. **Arquitetura de Deploy Recomendada:**
   - **1 host único** com **Docker + Docker Compose + `systemd`** (via `deploy/provision.sh`), executando **5 a 10 containers/processos Worker** (5–10 bots por worker) + **1 Hive** + **1 Redis**.
   - **Não** usar 1 EC2 por bot, **não** usar serverless (Lambda/Cloud Run) e **não** usar Multi-VPS até ultrapassar ~100 bots.
   - **Obrigatório em qualquer opção:** Pool de **50 proxies SOCKS5 residenciais/ISP brasileiros** com sessão sticky (1 IP por bot) e health-check de handshake antes do login.
