import { afterEach, describe, expect, test } from "bun:test";
import type { BotSnapshot, CommandBus, ControlCommand } from "../../src/control/api.ts";
import {
  createInMemoryTelemetry,
  startControlServer,
  type ControlServerHandle,
} from "../../src/control/server.ts";

const activeServers: ControlServerHandle[] = [];

afterEach(() => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    srv?.stop(true);
  }
});

interface LoadStats {
  label: string;
  total: number;
  elapsedMs: number;
  throughputRps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  avgMs: number;
  statuses: Record<number, number>;
}

function createSeededBots(count = 50): BotSnapshot[] {
  const states = ["idle", "follow", "engage", "retreat"] as const;
  const squads = ["alpha", "beta", "gamma"] as const;
  const now = Date.now();
  return Array.from({ length: count }, (_, idx) => ({
    id: `bot-${idx + 1}`,
    nick: `Mush${String(idx + 1).padStart(2, "0")}`,
    state: states[idx % states.length]!,
    online: idx % 10 !== 0,
    health: 20,
    food: 20,
    ping: 25 + (idx % 40),
    squad: squads[idx % squads.length]!,
    updatedAt: now,
  }));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)]!;
}

async function runLoad(
  label: string,
  total: number,
  concurrency: number,
  fn: (index: number) => Promise<Response>,
): Promise<LoadStats> {
  const latencies: number[] = [];
  const statuses: Record<number, number> = {};
  let nextIndex = 0;

  const t0 = performance.now();
  const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= total) break;

      const reqStart = performance.now();
      const res = await fn(idx);
      await res.arrayBuffer();
      const reqEnd = performance.now();

      latencies.push(reqEnd - reqStart);
      statuses[res.status] = (statuses[res.status] ?? 0) + 1;
    }
  });
  await Promise.all(workers);
  const elapsedMs = performance.now() - t0;

  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const stats: LoadStats = {
    label,
    total,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    throughputRps: Number(((total / elapsedMs) * 1000).toFixed(1)),
    p50Ms: Number(percentile(sorted, 50).toFixed(2)),
    p95Ms: Number(percentile(sorted, 95).toFixed(2)),
    p99Ms: Number(percentile(sorted, 99).toFixed(2)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
    avgMs: Number((sum / Math.max(1, sorted.length)).toFixed(2)),
    statuses,
  };

  console.info(
    `[load] ${stats.label}: total=${stats.total} elapsed=${stats.elapsedMs}ms rps=${stats.throughputRps} p50=${stats.p50Ms}ms p95=${stats.p95Ms}ms p99=${stats.p99Ms}ms max=${stats.maxMs}ms statuses=${JSON.stringify(stats.statuses)}`,
  );
  return stats;
}

describe("Control Plane API load, auth, rate-limit and WS origin", () => {
  test("GET /bots sustains >= 100 req/s with 50 seeded bots", async () => {
    const telemetry = createInMemoryTelemetry(createSeededBots(50));
    const srv = startControlServer({
      port: 0,
      authToken: "load-token",
      telemetry,
      rateLimit: false,
      logRequests: false,
    });
    activeServers.push(srv);

    const headers = { Authorization: "Bearer load-token" };
    const stats = await runLoad("GET /bots (50 bots)", 100, 20, () =>
      fetch(`${srv.url}/bots`, { headers }),
    );

    expect(stats.statuses[200]).toBe(100);
    expect(stats.throughputRps).toBeGreaterThanOrEqual(100);
    expect(stats.p95Ms).toBeLessThan(200);
  });

  test("POST /commands sustains >= 100 req/s with WS broadcast", async () => {
    let dispatchedCount = 0;
    const bus: CommandBus = {
      dispatch(command: ControlCommand) {
        dispatchedCount += 1;
        return { ok: true, commandId: command.commandId };
      },
    };
    const telemetry = createInMemoryTelemetry(createSeededBots(50));
    const srv = startControlServer({
      port: 0,
      authToken: "load-token",
      telemetry,
      bus,
      rateLimit: false,
      logRequests: false,
    });
    activeServers.push(srv);

    const ws = new WebSocket(`${srv.wsUrl}?token=load-token`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WS open failed")), { once: true });
    });

    const headers = {
      Authorization: "Bearer load-token",
      "content-type": "application/json",
    };
    const stats = await runLoad("POST /commands (with WS subscriber)", 100, 20, (i) =>
      fetch(`${srv.url}/commands`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "follow",
          botId: `bot-${(i % 50) + 1}`,
          payload: { leader: "Commander" },
        }),
      }),
    );

    ws.close();
    expect(stats.statuses[200]).toBe(100);
    expect(dispatchedCount).toBe(100);
    expect(stats.throughputRps).toBeGreaterThanOrEqual(100);
  });

  test("GET /fleet sustains >= 100 req/s with 50 seeded bots", async () => {
    const telemetry = createInMemoryTelemetry(createSeededBots(50));
    const srv = startControlServer({
      port: 0,
      authToken: "load-token",
      telemetry,
      rateLimit: false,
      logRequests: false,
    });
    activeServers.push(srv);

    const headers = { Authorization: "Bearer load-token" };
    const stats = await runLoad("GET /fleet (50 bots)", 100, 20, () =>
      fetch(`${srv.url}/fleet`, { headers }),
    );

    expect(stats.statuses[200]).toBe(100);
    expect(stats.throughputRps).toBeGreaterThanOrEqual(100);
  });

  test("enforces 429 rate limit under burst while exempting /health", async () => {
    const telemetry = createInMemoryTelemetry(createSeededBots(10));
    const srv = startControlServer({
      port: 0,
      authToken: "rl-token",
      telemetry,
      rateLimit: { maxRequests: 25, windowMs: 10_000 },
      logRequests: false,
    });
    activeServers.push(srv);

    const headers = { Authorization: "Bearer rl-token" };
    const stats = await runLoad("Rate limit burst (max 25)", 60, 10, () =>
      fetch(`${srv.url}/bots`, { headers }),
    );

    expect(stats.statuses[200]).toBe(25);
    expect(stats.statuses[429]).toBe(35);

    const blockedRes = await fetch(`${srv.url}/bots`, { headers });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("retry-after")).toBeTruthy();

    const healthRes = await fetch(`${srv.url}/health`);
    expect(healthRes.status).toBe(200);
  });

  test("rejects 100% of invalid/missing tokens with 401 across HTTP and WS", async () => {
    const telemetry = createInMemoryTelemetry(createSeededBots(10));
    const srv = startControlServer({
      port: 0,
      authToken: "valid-secret",
      telemetry,
      rateLimit: false,
      logRequests: false,
    });
    activeServers.push(srv);

    const paths = ["/bots", "/fleet", "/commands", "/ws"] as const;
    const stats = await runLoad("Invalid token 401 sweep", 100, 20, (i) => {
      const path = paths[i % paths.length]!;
      return fetch(`${srv.url}${path}`, {
        method: path === "/commands" ? "POST" : "GET",
        headers: {
          Authorization: i % 2 === 0 ? "Bearer wrong-token" : "",
          "content-type": "application/json",
        },
        ...(path === "/commands" ? { body: JSON.stringify({ type: "stop", all: true }) } : {}),
      });
    });

    expect(stats.statuses[401]).toBe(100);
  });

  test("enforces WS Origin allowlist (403 on disallowed, passes allowed)", async () => {
    const telemetry = createInMemoryTelemetry(createSeededBots(5));
    const srv = startControlServer({
      port: 0,
      authToken: "origin-token",
      telemetry,
      wsAllowedOrigins: ["https://panel.example.com"],
      rateLimit: false,
      logRequests: false,
    });
    activeServers.push(srv);

    const evilStats = await runLoad("WS Origin blocked (403)", 30, 10, () =>
      fetch(`${srv.url}/ws?token=origin-token`, {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(evilStats.statuses[403]).toBe(30);

    // Allowed origin without token reaches auth check -> 401
    const allowedNoAuth = await fetch(`${srv.url}/ws`, {
      headers: { Origin: "https://panel.example.com" },
    });
    expect(allowedNoAuth.status).toBe(401);
  });
});
