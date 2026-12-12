import { describe, expect, it } from "bun:test";
import { Vec3 } from "vec3";
import {
  buildPerception,
  createPerceptionContext,
  type PerceptionBot,
  type PerceptionItem,
  type PerceptionPlayer,
} from "../../src/behavior/perception";

function createPerfBot(playerCount: number, outOfRangeCount: number): {
  bot: PerceptionBot;
  getRaycastCalls: () => number;
  resetRaycastCalls: () => void;
} {
  let raycastCalls = 0;
  const players: Record<string, PerceptionPlayer> = {};

  for (let i = 0; i < playerCount; i++) {
    const isOutOfRange = i >= playerCount - outOfRangeCount;
    const angle = (i / playerCount) * Math.PI * 2;
    const radius = isOutOfRange ? 80 + (i % 20) : 5 + (i % 45);
    const username = i === 0 ? "Leader" : `Player_${i}`;

    players[username] = {
      username,
      entity: {
        id: 100 + i,
        username,
        position: new Vec3(Math.cos(angle) * radius, 64, Math.sin(angle) * radius),
        velocity: new Vec3(0.1, 0, -0.1),
        yaw: angle + Math.PI,
        pitch: 0,
        height: 1.8,
        width: 0.6,
        heldItem: { name: "diamond_sword" },
      },
    };
  }

  const slots: Array<PerceptionItem | null> = Array.from({ length: 45 }, (_, idx) => {
    if (idx === 36) return { name: "diamond_sword", count: 1, slot: 36 };
    if (idx >= 37 && idx <= 44) return { name: "mushroom_stew", count: 1, slot: idx };
    if (idx >= 9 && idx <= 20) return { name: "mushroom_stew", count: 1, slot: idx };
    if (idx === 21) return { name: "red_mushroom", count: 32, slot: 21 };
    if (idx === 22) return { name: "brown_mushroom", count: 32, slot: 22 };
    if (idx === 23) return { name: "bowl", count: 32, slot: 23 };
    return null;
  });

  const bot: PerceptionBot = {
    username: "SelfBot",
    health: 20,
    food: 20,
    entity: {
      id: 1,
      username: "SelfBot",
      position: new Vec3(0, 64, 0),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      onGround: true,
    },
    players,
    heldItem: { name: "diamond_sword" },
    inventory: { slots },
    world: {
      raycast: (_from: Vec3, _dir: Vec3, range: number) => {
        raycastCalls += 1;
        // Simula custo leve de DDA por bloco ao longo do raio
        let acc = 0;
        const steps = Math.min(64, Math.ceil(range));
        for (let s = 0; s < steps; s++) {
          acc += s * 0.1;
        }
        return acc < 0 ? {} : null;
      },
    },
  };

  return {
    bot,
    getRaycastCalls: () => raycastCalls,
    resetRaycastCalls: () => {
      raycastCalls = 0;
    },
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

describe("perception performance (50 players @ 20 TPS)", () => {
  it("skips raycast for players beyond maxPlayerDistance (early-out)", () => {
    const { bot, getRaycastCalls } = createPerfBot(50, 15);
    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      partyUsernames: ["Player_1", "Player_2", "Player_3", "Player_4"],
      maxPlayerDistance: 64,
    });

    const snap = buildPerception(bot, ctx);
    expect(snap.nearbyPlayers).toHaveLength(35);
    expect(snap.leader?.username).toBe("Leader");
    expect(snap.party).toHaveLength(4);
    expect(getRaycastCalls()).toBe(35);
  });

  it("caches LOS across ticks within losCacheTtlMs and meets 20 TPS budget", () => {
    const { bot, getRaycastCalls, resetRaycastCalls } = createPerfBot(50, 10);
    let now = 10_000;

    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      partyUsernames: ["Player_1", "Player_2", "Player_3", "Player_4"],
      maxPlayerDistance: 64,
      losCacheTtlMs: 100,
      now: () => now,
    });

    // Warm-up
    buildPerception(bot, ctx);
    resetRaycastCalls();

    const ticks = 200; // 10 segundos a 20 TPS (50 ms/tick)
    const durationsMs: number[] = [];

    for (let t = 0; t < ticks; t++) {
      now += 50; // 20 TPS
      // Move um subconjunto de jogadores a cada 4 ticks
      if (t % 4 === 0) {
        const p = bot.players["Player_5"]?.entity;
        if (p) {
          p.position = new Vec3(p.position.x + 0.5, p.position.y, p.position.z);
        }
      }

      const start = performance.now();
      const snap = buildPerception(bot, ctx);
      const elapsed = performance.now() - start;
      durationsMs.push(elapsed);

      expect(snap.nearbyPlayers).toHaveLength(40);
    }

    const sorted = [...durationsMs].sort((a, b) => a - b);
    const totalMs = durationsMs.reduce((sum, v) => sum + v, 0);
    const avgMs = totalMs / ticks;
    const p95Ms = percentile(sorted, 0.95);
    const p99Ms = percentile(sorted, 0.99);

    // Com cache de 100ms a 20 TPS (50ms/tick), raycasts devem cair ~50% ou mais
    // (40 players * 200 ticks = 8000 sem cache; com cache < 4500)
    expect(getRaycastCalls()).toBeLessThan(4500);

    // Budget a 20 TPS é 50 ms por tick; percepção deve ficar bem abaixo de 5 ms (ideal < 1 ms)
    expect(avgMs).toBeLessThan(5);
    expect(p95Ms).toBeLessThan(10);
    expect(p99Ms).toBeLessThan(15);
  });
});
