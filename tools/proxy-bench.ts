import {
  ProxyPool,
  createSocksProxyConnector,
  type ProxyConnector,
  type ProxyEndpoint,
  type ProxyProbeTarget,
} from "../src/net/proxy-pool.ts";

interface BenchOptions {
  live: boolean;
  file: string;
  target: ProxyProbeTarget;
  timeoutMs: number;
  concurrency: number;
  bots: number;
  proxiesCount: number;
  failureRate: number;
}

function parseArgs(argv: string[]): BenchOptions {
  const opts: BenchOptions = {
    live: false,
    file: "proxies.txt",
    target: { host: "1.1.1.1", port: 443 },
    timeoutMs: 3_000,
    concurrency: 10,
    bots: 50,
    proxiesCount: 52,
    failureRate: 0.15,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--live") {
      opts.live = true;
    } else if (arg === "--file" && next) {
      opts.file = next;
      i += 1;
    } else if (arg === "--target" && next) {
      const [host, portStr] = next.split(":");
      const port = Number(portStr);
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        opts.target = { host, port };
      }
      i += 1;
    } else if (arg === "--timeout" && next) {
      opts.timeoutMs = Math.max(100, Number(next) || opts.timeoutMs);
      i += 1;
    } else if (arg === "--concurrency" && next) {
      opts.concurrency = Math.max(1, Number(next) || opts.concurrency);
      i += 1;
    } else if (arg === "--bots" && next) {
      opts.bots = Math.max(1, Number(next) || opts.bots);
      i += 1;
    } else if (arg === "--proxies" && next) {
      opts.proxiesCount = Math.max(1, Number(next) || opts.proxiesCount);
      i += 1;
    } else if (arg === "--fail-rate" && next) {
      opts.failureRate = Math.max(0, Math.min(1, Number(next) || 0));
      i += 1;
    }
  }

  return opts;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function makeSimulatedProxies(count: number): ProxyEndpoint[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `198.51.100.${(i % 250) + 1}:${10000 + i}`,
    host: `198.51.100.${(i % 250) + 1}`,
    port: 10000 + i,
    username: `sim_user_${i}`,
    password: `sim_pass_${i}`,
  }));
}

function createSimulatedConnector(failureRate: number): ProxyConnector {
  return async (_proxy, _target, timeoutMs, signal) => {
    const simulatedMs = 5 + Math.floor(Math.random() * 25);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(() => {
        if (Math.random() < failureRate) {
          reject(new Error("simulated SOCKS5 failure"));
        } else {
          resolve();
        }
      }, Math.min(simulatedMs, timeoutMs));

      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("simulated timeout"));
        },
        { once: true },
      );
    });
    return { latencyMs: simulatedMs * 4 };
  };
}

async function runBench(): Promise<void> {
  const opts = parseArgs(Bun.argv.slice(2));
  const startedAt = performance.now();

  const pool = opts.live
    ? await ProxyPool.fromFile(opts.file, {
        connector: createSocksProxyConnector(),
        defaultProbeTarget: opts.target,
        defaultTimeoutMs: opts.timeoutMs,
      })
    : new ProxyPool(makeSimulatedProxies(opts.proxiesCount), {
        connector: createSimulatedConnector(opts.failureRate),
        defaultProbeTarget: opts.target,
        defaultTimeoutMs: opts.timeoutMs,
      });

  const results = await pool.healthCheckAll({
    target: opts.target,
    timeoutMs: opts.timeoutMs,
    concurrency: opts.concurrency,
  });

  const okLatencies = results
    .filter((r) => r.ok)
    .map((r) => r.latencyMs)
    .sort((a, b) => a - b);

  let assignedBots = 0;
  const seenProxyIds = new Set<string>();
  let collisions = 0;

  for (let i = 0; i < opts.bots; i += 1) {
    const picked = pool.tryAcquire(`bench_bot_${i}`);
    if (picked) {
      assignedBots += 1;
      if (seenProxyIds.has(picked.id)) {
        collisions += 1;
      }
      seenProxyIds.add(picked.id);
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  const stats = pool.getStats();

  const summary = {
    mode: opts.live ? "live" : "simulated",
    target: `${opts.target.host}:${opts.target.port}`,
    elapsedMs,
    healthChecks: {
      total: results.length,
      ok: okLatencies.length,
      failed: results.length - okLatencies.length,
      p50LatencyMs: percentile(okLatencies, 50),
      p95LatencyMs: percentile(okLatencies, 95),
    },
    assignment: {
      requestedBots: opts.bots,
      assignedBots,
      uniqueProxies: seenProxyIds.size,
      collisions,
    },
    poolStats: stats,
  };

  console.log(JSON.stringify(summary, null, 2));
}

await runBench();
