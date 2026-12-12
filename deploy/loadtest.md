# Runbook de Load Test Efêmero (GitHub Actions)

Este runbook descreve como executar testes de carga efêmeros usando [scripts/loadtest.ts](../scripts/loadtest.ts) e o workflow [.github/workflows/loadtest.yml](../.github/workflows/loadtest.yml) contra **o seu próprio servidor Minecraft** (ambiente de staging/lab).

> **Aviso:** Nunca aponte este workflow para o Mush ou qualquer servidor de terceiros. IPs dos runners do GitHub Actions (Azure) são bloqueados no Mush e o uso contra terceiros viola os Termos de Serviço do GitHub.
>
> **Guard técnico:** `scripts/loadtest.ts` recusa `mush.com.br`/`131.196.198.49` e exige `ALLOW_PUBLIC_TARGET=true` para qualquer host público. O workflow expõe esse opt-in como input; sem ele, o job falha antes de conectar.

---

## 1. Matemática `jobs × bots`

O total de bots simultâneos é:

```text
total_bots = jobs × bots_per_job
```

Exemplos:
- Padrão do workflow: `5 jobs × 10 bots_per_job = 50 bots`
- Máximo da matrix (`jobs: 10`): `10 jobs × 10 bots_per_job = 100 bots`
- Aumentando `bots_per_job` (ex.: `10 × 25 = 250 bots`), observe os limites de IP abaixo.

Cada job gera nicks únicos no formato `prefix + runId + jobIndex + índice` (limitado a 16 caracteres `[A-Za-z0-9_]`), garantindo ausência de colisão entre jobs paralelos.

---

## 2. Limites de IP do servidor

Cada job da matrix roda em uma VM separada do GitHub Actions (`ubuntu-latest`), ou seja, **1 IP público por job** (todos os `bots_per_job` daquele job saem pelo mesmo IP).

Antes de subir `bots_per_job`, ajuste no seu servidor de teste:
- `connection-throttle` em `bukkit.yml` (ou equivalente no Velocity/Paper/Waterfall);
- limites por IP em plugins anti-bot/proxy/auth (ex.: `maxConnectionsPerIp`, `maxAccountsPerIp`);
- regras de firewall / `iptables` / `fail2ban` para não bloquear os IPs da Azure durante o teste.

---

## 3. `online-mode` vs `offline-mode`

- **`online-mode=false` (offline):** recomendado para load test com nicks gerados. O `scripts/loadtest.ts` usa `MC_AUTH=offline` por padrão.
  - Se o servidor exigir `/register` ou `/login`, cadastre o secret `MC_ACCOUNT_PASSWORD` no repositório; quando preenchido, `autoLogin` é habilitado automaticamente. Sem o secret, `autoLogin` fica desligado.
- **`online-mode=true` (Microsoft):** nicks sintéticos serão rejeitados na autenticação Mojang/Microsoft. Use apenas `online-mode=false` no servidor de teste.

---

## 4. Como disparar e parar

### Disparar pela UI do GitHub
1. Acesse **Actions → Loadtest → Run workflow**.
2. Preencha `host` (IP/domínio do **seu** servidor) e ajuste `port`, `version`, `bots_per_job`, `jobs`, `duration_seconds`, `prefix` e `mode` (vazio por padrão).

### Disparar via GitHub CLI (`gh`)
```bash
gh workflow run loadtest.yml \
  -f host=seu-servidor.exemplo.com \
  -f port=25565 \
  -f version=1.8.9 \
  -f bots_per_job=10 \
  -f jobs=5 \
  -f duration_seconds=300 \
  -f prefix=lt
```

### Parar um teste em andamento
- **Pela UI:** abra o run em **Actions** e clique em **Cancel workflow**.
- **Via CLI:** `gh run cancel <run_id>`.
- **Por concorrência:** o workflow usa `concurrency.cancel-in-progress: true`, então disparar um novo run cancela automaticamente o anterior.

---

## 5. Como ler os resultados

Ao final de `duration_seconds`, cada job da matrix encerra os bots e imprime um resumo JSON no stdout do step **Run ephemeral loadtest container**:

```json
{
  "host": "seu-servidor.exemplo.com",
  "port": 25565,
  "version": "1.8.9",
  "runId": "123456789",
  "jobIndex": 1,
  "bots": 10,
  "durationMs": 300000,
  "elapsedMs": 300112,
  "online": 10,
  "peakOnline": 10,
  "phases": {
    "idle": 0,
    "connecting": 0,
    "online": 10,
    "backoff": 0,
    "stopped": 0,
    "gave_up": 0
  },
  "attempts": {
    "total": 10,
    "min": 1,
    "max": 1
  }
}
```

Campos principais:
- **`online` / `peakOnline`**: quantos bots estavam conectados ao fim da janela e o pico observado durante o teste.
- **`phases`**: distribuição final dos bots antes do encerramento (`online`, `connecting`, `backoff`, `gave_up`).
- **`attempts`**: total/mínimo/máximo de tentativas de conexão (com `MAX_RECONNECTS=2`, bots que falham 3 vezes vão para `gave_up`).

---

## 6. Riscos e cuidados

1. **ToS do GitHub Actions:** proibido usar runners para testar, varrer ou sobrecarregar infraestrutura de terceiros sem autorização. Pode resultar em suspensão de conta/organização.
2. **IPs de datacenter (Azure):** runners hospedados usam blocos IP da Microsoft Azure, bloqueados por padrão no Mush e na maioria das listas anti-bot.
3. **Limite de 6h/job do GitHub:** runners gratuitos/padrão têm teto de 6 horas por job. O workflow define `timeout-minutes: 30` para evitar consumo acidental de minutos.
4. **Logs públicos em repositórios públicos:** qualquer saída no stdout/stderr de workflows em repositórios públicos fica visível publicamente. Nunca passe senhas em `inputs`; use sempre `secrets.MC_ACCOUNT_PASSWORD`.
