# Infra: Proxy Pool Sticky + Health Check (`src/net/`)

## Resumo

Implementação do pool de proxies SOCKS5 com atribuição sticky 1-para-1 por `username`, health check com timeout rígido, pontuação por latência/falhas, cooldown com backoff exponencial + jitter e rotação após N falhas.

Arquivos entregues:
- `src/net/proxy-health.ts` — parser `host:port:user:pass`, conector SOCKS5 (`socks`), `ProxyHealthMonitor`, score, cooldown e `computeBackoffMs`.
- `src/net/proxy-pool.ts` — `ProxyPool` com bijeção estrita `username <-> proxyId` (zero colisão), `acquire`/`tryAcquire`/`release`/`rotate`, `reportSuccess`/`reportFailure`.
- `test/net/proxy-pool.test.ts` — testes unitários com conectores fake (sem rede real).
- `tools/proxy-bench.ts` — benchmark/simulador CLI (`--sim` padrão, `--live` opcional).

---

## API Principal

### Parsing (`src/net/proxy-health.ts`)
- `parseProxyLine(rawLine: string): ProxyEndpoint` — valida `host:port:user:pass` (ou `host:port`), porta `1..65535`, preserva `:` em senhas.
- `parseProxyList(content: string): { proxies, errors }` — ignora linhas vazias e `#`, deduplica por `host:port`.
- `loadProxiesFromFile(filePath: string): Promise<ProxyEndpoint[]>` — usa `Bun.file().text()`.

### Health & Backoff (`src/net/proxy-health.ts`)
- `computeBackoffMs(attempt, config?, rng?)`: `min(maxMs, baseMs * 2^(attempt - 1))` com jitter simétrico `±jitterRatio` (padrão `baseMs = 1000`, `maxMs = 60000`, `jitterRatio = 0.3`).
- `createSocksProxyConnector()`: encapsula `SocksClient.createConnection` com `AbortSignal.timeout(timeoutMs)` e destrói o socket imediatamente após o handshake.
- `ProxyHealthMonitor`:
  - `checkOne(proxyId, { target, timeoutMs, signal })`
  - `checkAll({ target, timeoutMs, concurrency, signal })` (concorrência limitada, padrão 10)
  - `recordSuccess(proxyId, latencyMs)` — zera falhas consecutivas, limpa cooldown, atualiza EMA de latência (`alpha = 0.3`) e soma recompensa no score (`+10` se `<=150ms`, `+6` se `<=400ms`, `+2` acima).
  - `recordFailure(proxyId, reason, errorMessage?)` — aplica penalidade (`-20` normal, `-50` em `vpn_kick`), calcula `cooldownUntil = now + computeBackoffMs(...)`.

### Pool Sticky (`src/net/proxy-pool.ts`)
- `ProxyPool.fromFile(path, options)` / `ProxyPool.fromText(text, options)`
- `acquire(username)` / `tryAcquire(username)` — retorna sempre o mesmo IP enquanto disponível; se entrar em cooldown/ban/score baixo, desvincula e escolhe o proxy livre de maior score e menor latência média. Lança `NoAvailableProxyError` no `acquire` se não houver IP livre.
- `reportSuccess(username, latencyMs)` / `reportFailure(username, reason, errorMessage?)`:
  - Mantém o sticky IP com backoff até atingir `maxFailuresBeforeRotate` (padrão `3`), evitando rotação a cada kick isolado.
  - Em `vpn_kick` com `rotateOnVpnKick: true` (padrão), rotaciona imediatamente para outro IP disponível.
- `rotate(username)` / `release(username)` / `getStats()` / `healthCheckAll()`.

---

## Decisões de Arquitetura

1. **Injeção de `ProxyConnector`, `now` e `rng`**: permite testar timeouts, backoff com jitter, cooldown e rotação de forma 100% determinística sem subir servidor SOCKS5 nem tocar o Mush.
2. **Bijeção `botToProxy` + `proxyToBot`**: garante invariante de zero colisão (nunca dois bots no mesmo IP simultaneamente).
3. **Sem mutação de `proxies.txt`**: estado de falha/ban/cooldown fica em memória no `ProxyPool`, evitando race conditions de escrita em disco apontadas no `research/reuse-map.md`.
4. **Reuso de `socks` e stdlib Bun**: zero dependências novas em `package.json`.

---

## Como integrar depois (fora do escopo atual)

- No `Hive` / `Worker`, instanciar `ProxyPool.fromFile("proxies.txt")` e usar `pool.acquire(account.nick)` antes de passar o socket `SocksClient.createConnection` para `mineflayer.createBot`.
- Nos eventos `spawn`, `kicked` e `error` do bot, chamar `pool.reportSuccess(nick, latency)` ou `pool.reportFailure(nick, reason)` (classificando `"Tente remover Proxy ou VPN"` como `"vpn_kick"`).
- **Atenção operacional**: os IPs atuais de `proxies.txt` são de datacenter; para produção no Mush, alimentar o pool com proxies residenciais/ISP BR sticky.
