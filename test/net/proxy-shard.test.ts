import { describe, expect, test } from "bun:test";
import {
  StickyProxyAssigner,
  shardProxies,
  type ProxyEndpoint as CoreProxyEndpoint,
} from "../../src/core/proxy-file.ts";
import {
  ProxyPool,
  parseProxyLine,
  type ProxyEndpoint as NetProxyEndpoint,
} from "../../src/net/proxy-pool.ts";

function makeCoreProxies(count: number): CoreProxyEndpoint[] {
  return Array.from({ length: count }, (_, i) => {
    const raw = `10.10.${Math.floor(i / 250)}.${(i % 250) + 1}:${1080 + i}:user${i}:pass${i}`;
    return {
      raw,
      host: `10.10.${Math.floor(i / 250)}.${(i % 250) + 1}`,
      port: 1080 + i,
      username: `user${i}`,
      password: `pass${i}`,
    };
  });
}

function toNetProxies(coreProxies: readonly CoreProxyEndpoint[]): NetProxyEndpoint[] {
  return coreProxies.map((p) => parseProxyLine(p.raw));
}

describe("shardProxies: disjointness, coverage, and invalid indices", () => {
  test("produces pairwise disjoint shards with 100% coverage across shard counts", () => {
    const proxies = makeCoreProxies(52);

    for (const shardCount of [1, 2, 3, 5, 7, 10, 52, 60]) {
      const shards = Array.from({ length: shardCount }, (_, idx) =>
        shardProxies(proxies, idx, shardCount),
      );

      const seen = new Set<string>();
      for (let i = 0; i < shards.length; i += 1) {
        const shardA = shards[i]!;
        for (const p of shardA) {
          expect(seen.has(p.raw)).toBe(false);
          seen.add(p.raw);
        }
        for (let j = i + 1; j < shards.length; j += 1) {
          const shardB = shards[j]!;
          const setB = new Set(shardB.map((p) => p.raw));
          for (const p of shardA) {
            expect(setB.has(p.raw)).toBe(false);
          }
        }
      }

      expect(seen.size).toBe(proxies.length);
    }
  });

  test("handles invalid, negative, out-of-range, fractional, and empty inputs safely", () => {
    const proxies = makeCoreProxies(6);

    // shardCount <= 1 returns a shallow copy of all proxies
    expect(shardProxies(proxies, 0, 1)).toHaveLength(6);
    expect(shardProxies(proxies, 0, 0)).toHaveLength(6);
    expect(shardProxies(proxies, 2, -3)).toHaveLength(6);
    expect(shardProxies(proxies, 0, 1)).not.toBe(proxies);

    // Negative shardIndex wraps modulo shardCount without throwing
    expect(shardProxies(proxies, -1, 3).map((p) => p.raw)).toEqual(
      shardProxies(proxies, 2, 3).map((p) => p.raw),
    );
    expect(shardProxies(proxies, -4, 3).map((p) => p.raw)).toEqual(
      shardProxies(proxies, 2, 3).map((p) => p.raw),
    );

    // shardIndex >= shardCount wraps modulo shardCount
    expect(shardProxies(proxies, 3, 3).map((p) => p.raw)).toEqual(
      shardProxies(proxies, 0, 3).map((p) => p.raw),
    );
    expect(shardProxies(proxies, 7, 3).map((p) => p.raw)).toEqual(
      shardProxies(proxies, 1, 3).map((p) => p.raw),
    );

    // Fractional indices/counts are truncated
    expect(shardProxies(proxies, 1.9, 3.8).map((p) => p.raw)).toEqual(
      shardProxies(proxies, 1, 3).map((p) => p.raw),
    );

    // Empty proxy list returns []
    expect(shardProxies([], 0, 3)).toEqual([]);
    expect(shardProxies([], -1, 0)).toEqual([]);

    // NaN indices fail closed to [] without throwing
    expect(shardProxies(proxies, Number.NaN, 3)).toEqual([]);
    expect(shardProxies(proxies, 0, Number.NaN)).toEqual([]);
  });
});

describe("StickyProxyAssigner + shardProxies: zero cross-worker collisions", () => {
  test("assigns 50 bots across 5 sharded workers with 0 collisions even after markBad rotation", () => {
    const allProxies = makeCoreProxies(52);
    const workerCount = 5;
    const botsPerWorker = 10;

    const workers = Array.from({ length: workerCount }, (_, workerIdx) => ({
      shard: shardProxies(allProxies, workerIdx, workerCount),
      assigner: new StickyProxyAssigner(),
    }));

    const globalAssigned = new Map<string, string>();
    let nowMs = 10_000;

    for (let w = 0; w < workerCount; w += 1) {
      const worker = workers[w]!;
      for (let b = 0; b < botsPerWorker; b += 1) {
        const nick = `bot_w${w}_${b}`;
        const picked = worker.assigner.assign(nick, worker.shard, nowMs);
        expect(picked).not.toBeNull();
        expect(worker.shard.some((p) => p.raw === picked!.raw)).toBe(true);

        // Sticky check
        const again = worker.assigner.assign(nick, worker.shard, nowMs);
        expect(again?.raw).toBe(picked!.raw);

        // Global zero-collision check
        expect(globalAssigned.has(picked!.raw)).toBe(false);
        globalAssigned.set(picked!.raw, nick);
      }
    }

    expect(globalAssigned.size).toBe(50);

    // Mark one proxy bad on worker 0 and re-assign; must stay inside worker 0's shard and never collide globally
    const victimNick = "bot_w0_0";
    const badProxyRaw = workers[0]!.assigner.assignmentOf(victimNick)!;
    const badProxy = workers[0]!.shard.find((p) => p.raw === badProxyRaw)!;

    workers[0]!.assigner.markBad(badProxy, 30_000, nowMs);
    globalAssigned.delete(badProxyRaw);

    const replacement = workers[0]!.assigner.assign(victimNick, workers[0]!.shard, nowMs);
    expect(replacement).not.toBeNull();
    expect(replacement!.raw).not.toBe(badProxyRaw);
    expect(workers[0]!.shard.some((p) => p.raw === replacement!.raw)).toBe(true);
    expect(globalAssigned.has(replacement!.raw)).toBe(false);
  });

  test("releases stale assignment when a nick moves to a different shard", () => {
    const allProxies = makeCoreProxies(6);
    const shard0 = shardProxies(allProxies, 0, 2);
    const shard1 = shardProxies(allProxies, 1, 2);
    const assigner = new StickyProxyAssigner();

    const first = assigner.assign("migrating_bot", shard0, 1_000);
    expect(first).not.toBeNull();
    expect(shard0.some((p) => p.raw === first!.raw)).toBe(true);

    const moved = assigner.assign("migrating_bot", shard1, 1_000);
    expect(moved).not.toBeNull();
    expect(shard1.some((p) => p.raw === moved!.raw)).toBe(true);
    expect(moved!.raw).not.toBe(first!.raw);
  });
});

describe("ProxyPool + shardProxies: zero cross-pool collisions", () => {
  test("assigns 50 bots across 5 sharded ProxyPools with 0 collisions and safe rotation", () => {
    const allProxies = makeCoreProxies(52);
    const workerCount = 5;
    const botsPerWorker = 10;

    const pools = Array.from({ length: workerCount }, (_, workerIdx) => {
      const shard = shardProxies(allProxies, workerIdx, workerCount);
      return {
        shardIds: new Set(shard.map((p) => `${p.host}:${p.port}`)),
        pool: new ProxyPool(toNetProxies(shard), {
          maxFailuresBeforeRotate: 2,
          rotateOnVpnKick: true,
        }),
      };
    });

    const globalAssigned = new Map<string, string>();
    for (let w = 0; w < workerCount; w += 1) {
      const { pool, shardIds } = pools[w]!;
      for (let b = 0; b < botsPerWorker; b += 1) {
        const nick = `pool_w${w}_${b}`;
        const picked = pool.acquire(nick);
        expect(shardIds.has(picked.id)).toBe(true);
        expect(pool.acquire(nick).id).toBe(picked.id);
        expect(globalAssigned.has(picked.id)).toBe(false);
        globalAssigned.set(picked.id, nick);
      }
    }

    expect(globalAssigned.size).toBe(50);

    // Trigger rotation on pool 0 via vpn_kick; replacement must remain inside pool 0's shard with 0 global collisions
    const targetNick = "pool_w0_0";
    const oldId = pools[0]!.pool.getAssignment(targetNick)!.id;
    globalAssigned.delete(oldId);

    const rotated = pools[0]!.pool.reportFailure(targetNick, "vpn_kick", "Tente remover Proxy ou VPN");
    expect(rotated.rotated).toBe(true);
    expect(rotated.proxy).not.toBeNull();
    expect(rotated.proxy!.id).not.toBe(oldId);
    expect(pools[0]!.shardIds.has(rotated.proxy!.id)).toBe(true);
    expect(globalAssigned.has(rotated.proxy!.id)).toBe(false);
  });
});
