import { describe, expect, test } from "bun:test";
import {
  NoAvailableProxyError,
  ProxyPool,
  computeBackoffMs,
  parseProxyLine,
  parseProxyList,
  type ProxyConnector,
  type ProxyEndpoint,
} from "../../src/net/proxy-pool.ts";

function makeFakeProxies(count: number): ProxyEndpoint[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `10.0.0.${i + 1}:1080`,
    host: `10.0.0.${i + 1}`,
    port: 1080,
    username: `user${i + 1}`,
    password: `pass${i + 1}`,
  }));
}

describe("proxy parsing", () => {
  test("parses host:port:user:pass and preserves colons in password", () => {
    const p1 = parseProxyLine("192.168.1.10:1080:alice:secret");
    expect(p1).toEqual({
      id: "192.168.1.10:1080",
      host: "192.168.1.10",
      port: 1080,
      username: "alice",
      password: "secret",
    });

    const p2 = parseProxyLine("192.168.1.11:9050:bob:pa:ss:word");
    expect(p2.password).toBe("pa:ss:word");
  });

  test("parses list skipping comments, blanks, duplicates and collects errors", () => {
    const raw = [
      "# comment",
      "",
      "1.1.1.1:1080:u1:p1",
      "1.1.1.1:1080:u1:p1",
      "bad-line",
      "2.2.2.2:99999:u2:p2",
      "3.3.3.3:8080:u3:p3",
    ].join("\n");

    const { proxies, errors } = parseProxyList(raw);
    expect(proxies.map((p) => p.id)).toEqual(["1.1.1.1:1080", "3.3.3.3:8080"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]?.lineNumber).toBe(5);
    expect(errors[1]?.lineNumber).toBe(6);
  });
});

describe("sticky assignment & no collision", () => {
  test("assigns 1 unique IP per bot and keeps sticky binding", () => {
    const proxies = makeFakeProxies(50);
    const pool = new ProxyPool(proxies);

    const assignedIds = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const botName = `bot_${i}`;
      const first = pool.acquire(botName);
      const second = pool.acquire(botName);
      expect(second.id).toBe(first.id);
      assignedIds.add(first.id);
    }

    expect(assignedIds.size).toBe(50);
    expect(pool.tryAcquire("bot_overflow")).toBeNull();
    expect(() => pool.acquire("bot_overflow")).toThrow(NoAvailableProxyError);

    expect(pool.release("bot_0")).toBe(true);
    const reused = pool.acquire("bot_overflow");
    expect(reused.id).toBeDefined();
    expect(pool.getStats().assigned).toBe(50);
  });
});

describe("health check with fake connectors and timeout", () => {
  test("updates scores, latency EMA, and enforces hard timeout on hanging connector", async () => {
    let nowMs = 1_000;
    const proxies = makeFakeProxies(3);

    const fakeConnector: ProxyConnector = async (proxy, _target, _timeoutMs, signal) => {
      if (proxy.host === "10.0.0.1") {
        return { latencyMs: 40 };
      }
      if (proxy.host === "10.0.0.2") {
        throw new Error("ECONNREFUSED");
      }
      // 10.0.0.3 hangs until aborted by timeout
      return new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted by timeout")),
          { once: true },
        );
      });
    };

    const pool = new ProxyPool(proxies, {
      connector: fakeConnector,
      defaultTimeoutMs: 30,
      now: () => nowMs,
      rng: () => 0.5,
    });

    const results = await pool.healthCheckAll({ timeoutMs: 30, concurrency: 2 });
    expect(results).toHaveLength(3);

    const okResult = results.find((r) => r.proxyId === "10.0.0.1:1080");
    const errResult = results.find((r) => r.proxyId === "10.0.0.2:1080");
    const timeoutResult = results.find((r) => r.proxyId === "10.0.0.3:1080");

    expect(okResult?.ok).toBe(true);
    expect(okResult?.latencyMs).toBe(40);
    expect(errResult?.ok).toBe(false);
    expect(timeoutResult?.ok).toBe(false);

    const healthyState = pool.getHealth("10.0.0.1:1080");
    const failedState = pool.getHealth("10.0.0.2:1080");
    expect(healthyState?.score).toBe(90);
    expect(healthyState?.avgLatencyMs).toBe(40);
    expect(failedState?.score).toBe(60);
    expect(failedState?.cooldownUntil).toBeGreaterThan(nowMs);

    // Best proxy is picked first when assigning a bot.
    const picked = pool.acquire("bot_alpha");
    expect(picked.id).toBe("10.0.0.1:1080");
  });
});

describe("backoff with jitter, cooldown, and rotation after N failures", () => {
  test("computes exponential backoff with deterministic jitter", () => {
    const cfg = { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0.25 };
    // rng = 0 -> min factor (0.75), rng = 1 -> max factor (1.25)
    expect(computeBackoffMs(1, cfg, () => 0)).toBe(750);
    expect(computeBackoffMs(1, cfg, () => 1)).toBe(1_250);
    expect(computeBackoffMs(3, cfg, () => 0.5)).toBe(4_000);
    expect(computeBackoffMs(6, cfg, () => 1)).toBe(10_000);
  });

  test("keeps sticky proxy until N failures, then rotates and respects cooldown", () => {
    let nowMs = 10_000;
    const proxies = makeFakeProxies(2);
    const pool = new ProxyPool(proxies, {
      maxFailuresBeforeRotate: 3,
      backoff: { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0 },
      now: () => nowMs,
    });

    const initial = pool.acquire("bot_1");
    expect(initial.id).toBe("10.0.0.1:1080");

    const f1 = pool.reportFailure("bot_1", "connect_error");
    expect(f1.rotated).toBe(false);
    expect(f1.proxy?.id).toBe("10.0.0.1:1080");
    expect(f1.backoffMs).toBe(1_000);

    nowMs += 1_500;
    const f2 = pool.reportFailure("bot_1", "connect_error");
    expect(f2.rotated).toBe(false);
    expect(f2.proxy?.id).toBe("10.0.0.1:1080");
    expect(f2.backoffMs).toBe(2_000);

    nowMs += 2_500;
    const f3 = pool.reportFailure("bot_1", "connect_error");
    expect(f3.rotated).toBe(true);
    expect(f3.previousProxyId).toBe("10.0.0.1:1080");
    expect(f3.proxy?.id).toBe("10.0.0.2:1080");
    expect(f3.backoffMs).toBe(4_000);

    // Old proxy is in cooldown, so another bot cannot acquire it yet.
    expect(pool.tryAcquire("bot_2")).toBeNull();

    // After cooldown expires, old proxy becomes available again.
    nowMs += 4_001;
    const bot2Proxy = pool.acquire("bot_2");
    expect(bot2Proxy.id).toBe("10.0.0.1:1080");
  });

  test("rotates immediately on vpn_kick", () => {
    const proxies = makeFakeProxies(2);
    const pool = new ProxyPool(proxies, {
      maxFailuresBeforeRotate: 3,
      rotateOnVpnKick: true,
    });

    const first = pool.acquire("bot_vpn");
    const res = pool.reportFailure("bot_vpn", "vpn_kick", "Tente remover Proxy ou VPN");
    expect(res.rotated).toBe(true);
    expect(res.previousProxyId).toBe(first.id);
    expect(res.proxy).not.toBeNull();
    expect(res.proxy?.id).not.toBe(first.id);
  });
});

describe("recovery (unban after cooldown), health metrics, ASN diversity, and filter", () => {
  test("auto-unbans temporary bans after cooldown while keeping permanent bans", () => {
    let nowMs = 50_000;
    const proxies = makeFakeProxies(2);
    const pool = new ProxyPool(proxies, {
      scoring: {
        banOnVpnKick: true,
        banCooldownMs: 5_000,
        unbanRecoveryScore: 45,
      },
      now: () => nowMs,
    });

    const p1 = pool.acquire("bot_recover");
    expect(p1.id).toBe("10.0.0.1:1080");

    // VPN kick triggers temporary ban + rotation to 10.0.0.2
    const failure = pool.reportFailure("bot_recover", "vpn_kick", "Tente remover Proxy ou VPN");
    expect(failure.rotated).toBe(true);
    expect(failure.proxy?.id).toBe("10.0.0.2:1080");

    // Permanently ban a manual test? First check 10.0.0.1 is banned before cooldown expires
    expect(pool.tryAcquire("bot_other")).toBeNull();
    expect(pool.getHealth("10.0.0.1:1080")?.banned).toBe(true);
    expect(pool.getHealth("10.0.0.1:1080")?.banCount).toBe(1);

    // Advance past banCooldownMs -> auto-recovers with unbanRecoveryScore
    nowMs += 5_001;
    const recoveredProxy = pool.acquire("bot_other");
    expect(recoveredProxy.id).toBe("10.0.0.1:1080");
    expect(pool.getHealth("10.0.0.1:1080")?.banned).toBe(false);
    expect(pool.getHealth("10.0.0.1:1080")?.score).toBe(45);

    // Permanent ban (Infinity) does NOT auto-unban
    pool.monitor.ban("10.0.0.1:1080", "permanent", Infinity);
    nowMs += 1_000_000;
    expect(pool.recoverBanned()).toEqual([]);
    expect(pool.getHealth("10.0.0.1:1080")?.banned).toBe(true);
  });

  test("reports health metrics and ASN diversity warnings", () => {
    let nowMs = 1_000;
    const proxies: ProxyEndpoint[] = [
      { id: "10.0.0.1:1080", host: "10.0.0.1", port: 1080, asn: "AS100", asnName: "ISP-A" },
      { id: "10.0.0.2:1080", host: "10.0.0.2", port: 1080, asn: "AS100", asnName: "ISP-A" },
      { id: "10.0.0.3:1080", host: "10.0.0.3", port: 1080, asn: "AS100", asnName: "ISP-A" },
      { id: "10.0.0.4:1080", host: "10.0.0.4", port: 1080, asn: "AS200", asnName: "ISP-B" },
    ];

    const pool = new ProxyPool(proxies, { now: () => nowMs });
    pool.monitor.recordSuccess("10.0.0.1:1080", 30);
    pool.monitor.recordSuccess("10.0.0.4:1080", 90);
    pool.monitor.recordFailure("10.0.0.2:1080", "timeout");

    const metrics = pool.getHealthMetrics();
    expect(metrics.total).toBe(4);
    expect(metrics.healthy).toBe(3);
    expect(metrics.inCooldown).toBe(1);
    expect(metrics.totalSuccesses).toBe(2);
    expect(metrics.totalFailures).toBe(1);
    expect(metrics.successRate).toBeCloseTo(0.6667, 3);
    expect(metrics.p50LatencyMs).toBe(90);
    expect(metrics.uniqueAsns).toBe(2);
    expect(metrics.asnDistribution).toEqual({ AS100: 3, AS200: 1 });

    // Concentrated ASN (2 of 3 available are AS100 -> 66% > 50%)
    const diversity = pool.checkAsnDiversity({ maxSharePerAsn: 0.5, minUniqueAsns: 2 });
    expect(diversity.diverse).toBe(false);
    expect(diversity.concentratedAsns).toContain("AS100");
    expect(diversity.warnings.length).toBeGreaterThan(0);

    // Prefer ASN diversity when assigning bots
    const b1 = pool.acquire("bot_a");
    const b2 = pool.acquire("bot_b");
    expect(new Set([b1.asn, b2.asn]).size).toBe(2);
  });

  test("integrates optional qualification filter without duplicating parser", async () => {
    const raw = [
      "10.0.0.1:1080:u1:p1",
      "10.0.0.2:1080:u2:p2",
      "10.0.0.3:1080:u3:p3",
    ].join("\n");

    const pool = await ProxyPool.fromText(raw, {
      filter: async (proxy) => {
        if (proxy.host === "10.0.0.2") {
          return {
            qualified: false,
            asn: "AS999",
            asnName: "HostingCorp",
            isHosting: true,
            reason: "datacenter ASN",
          };
        }
        return {
          qualified: true,
          asn: proxy.host === "10.0.0.1" ? "AS111" : "AS222",
          country: "BR",
          isHosting: false,
        };
      },
    });

    const stats = pool.getStats();
    expect(stats.total).toBe(3);
    expect(stats.available).toBe(2);
    expect(stats.banned).toBe(1);

    const diversity = pool.checkAsnDiversity({ onlyAvailable: true, maxSharePerAsn: 0.5 });
    expect(diversity.diverse).toBe(true);
    expect(diversity.uniqueAsns).toBe(2);
  });
});
