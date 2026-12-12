# Infra Metrics — medição e escolha de proxies (`net-bench`)

> Dono: NetSniff. Artefato de `tools/net-bench.ts`.
> Escopo: medir **qualidade de rede** do pool SOCKS5 e definir critério de escolha.
> Fora de escopo: validar se o proxy "passa" no anti-VPN do Mush — isso é
> reputação de ASN e só o servidor decide (ver `docs/ARQUITETURA.md` §4).

## 1. O que o `net-bench` mede

Para cada linha válida de `proxies.txt` (`host:port:user:pass`, `host:port` ou
`socks5://user:pass@host:port`):

| Métrica | Como é obtida | Unidade |
|---------|---------------|---------|
| **Latência TCP** | `SocksClient.createConnection` (SOCKS5 CONNECT) até o alvo, N amostras; cada amostra é um handshake novo | ms |
| **Jitter** | média de `|x[i] − x[i−1]|` entre amostras consecutivas de latência | ms |
| **Throughput** | uma conexão SOCKS5 nova + `GET` HTTP/1.0; conta bytes recebidos até `--bytes`; relógio começa no envio do GET (handshake excluído) | bytes/s |
| **Taxa de sucesso** | amostras de latência OK ÷ amostras tentadas | 0–1 |
| **Timeouts** | erros de handshake/leitura que estouraram `--timeout` | contagem |

Cada proxy usa no máximo `--samples + 1` conexões TCP (N latências + 1
throughput). Proxies são testados em paralelo com `--concurrency` (pool de
workers, ordem dos resultados preservada), nunca todos de uma vez.

Saídas: tabela no stdout + linha de resumo, JSON (`--json`) e CSV (`--csv`).
JSON inclui `config`, `summary`, `results` e `elapsedMs`; CSV tem uma linha por
proxy. Credenciais **nunca** aparecem nas saídas — só `host:port` e `auth: true|false`.

## 2. Metodologia

1. **Alvo neutro por padrão:** `example.com:80`. É só TCP/HTTP, sem login, sem
   Mush. Um alvo do Mush (`mush.com.br`, `br.mush.com.br`, `131.196.198.49`) é
   bloqueado no CLI; `--allow-mush` existe apenas para experimentos explícitos e
   não deve ser usado em rotina (não mede nada útil sobre anti-VPN e gera
   conexões no servidor).
2. **Amostragem:** `--samples 5` (mínimo útil), `--gap 20` ms entre amostras para
   não virar rajada. Cada amostra refaz o handshake SOCKS5 completo, então a
   métrica já inclui negociação e autenticação — é o custo real de abrir túnel.
3. **Concorrência limitada:** `--concurrency 8` (default). Subir para 16–32 só
   em host dedicado; acima disso a disputa local (CPU, fd, fila do próprio
   provedor) contamina a medição. Para um baseline comparável, use sempre o mesmo
   `--concurrency`, `--samples` e alvo.
4. **Timeout por fase:** `--timeout 5000` ms cobre handshake e leitura. Proxy
   pendurado é classificado como `timeout` e não trava o lote.
5. **Throughput é opcional na prática:** se o alvo não falar HTTP em texto claro
   (ex.: 443/TLS), a fase falha e o resultado registra `throughput: ...` em
   `errors`; latência e status continuam válidos. Use `--path` se quiser um
   endpoint específico.
6. **Execução recomendada:**

```bash
mkdir -p out
bun tools/net-bench.ts \
  --proxies proxies.txt \
  --target example.com:80 \
  --samples 5 --timeout 5000 --concurrency 8 \
  --bytes 65536 \
  --json out/net-bench.json --csv out/net-bench.csv
```

`out/` deve ficar fora do git (dados de infra, não código). Saída: `0` se ao
menos um proxy respondeu, `1` se nenhum, `2` em erro de uso (inclusive alvo
Mush sem `--allow-mush`).

### Interpretando o resultado

- `status: ok` — ≥ 90% das amostras conectaram (constante `OK_SUCCESS_RATE`).
- `status: degraded` — conectou, mas com perda de amostras; não usar em bot novo.
- `status: failed` — nenhuma amostra conectou (auth errada, timeout, CONNECT
  recusado). O motivo fica em `errors`.
- Compare **p50** para o custo típico e **p95** para o pior caso que o bot vai
  sentir em combate. `mean` sozinho esconde cauda.
- Throughput de um proxy compartilhado cai quando vários bots baixam chunks;
  meça com o pool em repouso para ter baseline, e de novo em carga para ver o
  teto real.

## 3. Critério de escolha de proxy

O `net-bench` produz números; a escolha combina **portões rígidos** (não
negociáveis) e um **score** para ordenar os aprovados. Portões primeiro, score
depois — nunca compensar latência ruim com throughput alto.

### 3.1 Portões (reprovação automática)

| Portão | Limite | Justificativa |
|--------|--------|---------------|
| Taxa de sucesso | ≥ 0,9 (ideal 1,0) | amostra perdida = kick/reconexão em produção |
| p95 de latência | ≤ 250 ms | 1.8.9 é sensível a lag; acima disso PvP fica injogável |
| p50 de latência | ≤ 120 ms | acima disso o bot "trava" visualmente e perde trocação |
| Jitter | ≤ 60 ms | jitter alto = rubber-banding mesmo com média boa |
| Throughput | ≥ 1 MiB/s (~8 Mbit/s) | sanidade de link; 50 bots usam pouco, mas link saturado derruba todos |
| Auth SOCKS5 | funcionando (`auth: true` quando exigida) | sem auth não há túnel |
| ASN/geografia | residencial/ISP brasileiro, sticky | datacenter é recusado pelo Mush (Arquitetura §4); medir latência não muda isso |

Reprovado em qualquer portão → `quarantine`: não entra no pool ativo; re-testar
em 24 h ou descartar. Um proxy que passa em latência mas é datacenter continua
reprovado: **qualidade de rede não substitui reputação de IP**.

### 3.2 Score para ordenar os aprovados (0–100)

Normalize cada métrica contra a mediana do lote e combine:

```
latencyScore   = clamp(100 * (p95_mediana / p95_proxy), 0, 100)
jitterScore    = clamp(100 * (jitter_mediana / jitter_proxy), 0, 100)
throughputScore= clamp(100 * (bps_proxy / bps_mediana), 0, 100)
stabilityScore = 100 * successRate

score = 0.40 * latencyScore
      + 0.25 * jitterScore
      + 0.20 * stabilityScore
      + 0.15 * throughputScore
```

Desempate: menor p95; depois menor jitter; depois maior throughput. O score é
**relativo ao lote medido** — não compare scores de execuções com alvos ou
`--concurrency` diferentes. Guarde o JSON com `generatedAt`/`config` para saber
a que baseline o número pertence.

### 3.3 Regras de alocação do pool

- **1 proxy : 1 bot** (sticky por sessão). Dois bots no mesmo IP = sessão
  duplicada derrubada.
- **Headroom de 60%:** se há 50 bots, mantenha ~80 proxies aprovados; os 30%
  melhores ficam ativos, o resto em standby para rotação.
- **Rotação só após cooldown**, nunca a cada kick: 3 kicks em 10 min →
  `quarantine` + re-benchmark; 1 kick isolado → backoff, mantém proxy.
- **Re-benchmark:** a cada 6–12 h, e sempre que o pool mudar de provedor/rede.
  Compare p50/p95 com o baseline; degradação > 50% em p95 → standby.
- **Não misturar sinais:** kick por "Proxy ou VPN" é sinal de ASN, não de
  latência. O `net-bench` não decide isso; o health check de jogo do ProxyLab
  decide. Use os dois em série: `net-bench` filtra lixo de rede, health check
  filtra reputação.

### 3.4 Exemplo de leitura (ilustrativo, localhost fake)

Números de teste com servidor fake local, só para mostrar o formato — não são
medições de provedor:

```
proxy                    status   ok%     p50     p95   jitter   throughput
127.0.0.1:41234          ok       100%     0.8     1.4      0.3   2.1 MiB/s
127.0.0.1:41235          degraded  60%     1.1     2.0      0.6   1.8 MiB/s
127.0.0.1:41236          failed     0%       -       -        -          -
total 3 | ok 1 | degraded 1 | failed 1 | com auth 2 | p50 mediano 1.1 ms
```

`degraded` e `failed` ficam fora do pool ativo mesmo que o número de latência
pareça bom: perda de amostra é o que derruba bot em produção.

## 4. Limites conhecidos

- **Não é health check de jogo.** Não faz login, handshake Minecraft nem detecta
  captcha/anti-bot. Passar aqui não garante entrar no Mush.
- **TCP puro, sem TLS.** Throughput em 443 exige outra ferramenta (ou alvo HTTP
  claro). UDP não é medido (SOCKS5 UDP ASSOCIATE fora de escopo).
- **Um alvo só.** Latência para `example.com` não representa a rota até o
  servidor do jogo; se quiser rota real, use um alvo HTTP neutro na mesma região
  do Mush, nunca o Mush.
- **Mede do host onde roda.** Resultado de uma VPS não vale para outra; rode no
  host que vai hospedar os workers (ou em cada um).
- **Provedor pode limitar por conexão simultânea.** `--concurrency` alto demais
  gera 429/fila e piora artificialmente o lote. Mantenha 8 e compare maçãs com
  maçãs.
- **Throughput de 64 KiB** mede latência de transferência + janela inicial, não
  banda sustentada. Para teto de banda, aumente `--bytes` (ex.: 4 MiB) e reduza
  `--samples`.

## 5. Integração e segurança

- `tools/net-bench.ts` é somente leitura sobre `proxies.txt` (não remove nem
  reescreve linhas; quem muta o pool é o `ProxyPool` do ProxyLab).
- Não toca `src/net/**`; tipos e helpers são exportados para o health check
  consumir (`BenchReport`, `ProxyBenchResult`, `summarize`, `runWithConcurrency`).
- Teste: `bun test test/net-bench.test.ts` (SOCKS5 fake com auth, timeout,
  CONNECT recusado, falha de auth, throughput e CLI JSON/CSV). Nenhum teste abre
  conexão com o Mush.
- Validação: `bunx tsc --noEmit` limpo.
