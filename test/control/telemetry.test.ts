import { describe, expect, test } from "bun:test";
import type {
  TelemetryEvent as ApiTelemetryEvent,
  TelemetrySource,
} from "../../src/control/api.ts";
import {
  RingBuffer,
  TelemetryCollector,
  createTelemetryCollector,
} from "../../src/control/telemetry.ts";

describe("RingBuffer", () => {
  test("throws on non-positive or non-integer capacity", () => {
    expect(() => new RingBuffer<number>(0)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(-3)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(1.5)).toThrow(RangeError);
  });

  test("overwrites oldest entries when full and preserves chronological order", () => {
    const rb = new RingBuffer<number>(3);
    expect(rb.size).toBe(0);
    expect(rb.isFull).toBe(false);

    rb.push(1);
    rb.push(2);
    rb.push(3);
    expect(rb.size).toBe(3);
    expect(rb.isFull).toBe(true);
    expect(rb.toArray()).toEqual([1, 2, 3]);

    rb.push(4);
    rb.push(5);
    expect(rb.size).toBe(3);
    expect(rb.toArray()).toEqual([3, 4, 5]);
    expect(rb.latest(2)).toEqual([4, 5]);
    expect(rb.latest(0)).toEqual([]);
    expect(rb.latest(10)).toEqual([3, 4, 5]);

    rb.clear();
    expect(rb.size).toBe(0);
    expect(rb.isFull).toBe(false);
    expect(rb.toArray()).toEqual([]);
  });
});

describe("TelemetryCollector - per-bot metrics", () => {
  test("tracks state, health, target, hits, deaths, proxy, latency, and reconnects", () => {
    let tick = 1000;
    const telemetry = createTelemetryCollector({
      now: () => {
        tick += 100;
        return tick;
      },
      eventBufferSize: 10,
      latencyBufferSize: 3,
    });

    const b1 = telemetry.registerBot("bot-01", {
      squadId: "alpha",
      state: "idle",
      health: 20,
      proxy: "10.0.0.1:1080",
    });

    expect(b1.botId).toBe("bot-01");
    expect(b1.squadId).toBe("alpha");
    expect(b1.state).toBe("idle");
    expect(b1.health).toBe(20);
    expect(b1.proxy).toBe("10.0.0.1:1080");
    expect(b1.updatedAt).toBe(1100);

    telemetry.setState("bot-01", "engage");
    telemetry.setTarget("bot-01", "EnemySteve");
    telemetry.setHealth("bot-01", 14.5);
    telemetry.recordHit("bot-01");
    telemetry.recordHit("bot-01", 3);
    telemetry.recordLatency("bot-01", 42);
    telemetry.recordLatency("bot-01", 55);
    telemetry.recordLatency("bot-01", 38);
    telemetry.recordLatency("bot-01", 61);

    const current = telemetry.getBot("bot-01");
    expect(current).toBeDefined();
    expect(current?.state).toBe("engage");
    expect(current?.target).toBe("EnemySteve");
    expect(current?.health).toBe(14.5);
    expect(current?.hits).toBe(4);
    expect(current?.latencyMs).toBe(61);
    expect(telemetry.getBotLatencyHistory("bot-01")).toEqual([55, 38, 61]);

    // Defensive copy check
    if (current) {
      current.hits = 999;
    }
    expect(telemetry.getBot("bot-01")?.hits).toBe(4);

    telemetry.recordDeath("bot-01");
    const afterDeath = telemetry.getBot("bot-01");
    expect(afterDeath?.deaths).toBe(1);
    expect(afterDeath?.health).toBe(0);
    expect(afterDeath?.state).toBe("dead");
    expect(afterDeath?.target).toBeNull();

    telemetry.recordReconnect("bot-01");
    const afterReconnect = telemetry.getBot("bot-01");
    expect(afterReconnect?.reconnects).toBe(1);
    expect(afterReconnect?.state).toBe("connecting");
  });

  test("bounds event history in ring buffer and records state transitions", () => {
    let ts = 0;
    const telemetry = new TelemetryCollector({
      now: () => ++ts,
      eventBufferSize: 4,
    });

    telemetry.registerBot("bot-a", { state: "idle" });
    telemetry.setState("bot-a", "follow");
    telemetry.setState("bot-a", "engage");
    telemetry.recordHit("bot-a");
    telemetry.recordDeath("bot-a");

    const events = telemetry.getRecentEvents();
    expect(events).toHaveLength(4);
    expect(events.map((e) => e.type)).toEqual([
      "state_change",
      "state_change",
      "hit",
      "death",
    ]);
    expect(events[0]?.detail).toBe("idle->follow");
    expect(events[1]?.detail).toBe("follow->engage");
  });

  test("unregisters bots and resets cleanly", () => {
    const telemetry = new TelemetryCollector();
    telemetry.registerBot("bot-1");
    expect(telemetry.unregisterBot("bot-1")).toBe(true);
    expect(telemetry.unregisterBot("bot-1")).toBe(false);
    expect(telemetry.getBot("bot-1")).toBeUndefined();

    telemetry.registerBot("bot-2");
    telemetry.reset();
    expect(telemetry.listBots()).toEqual([]);
    expect(telemetry.getRecentEvents()).toEqual([]);
  });
});

describe("TelemetryCollector - squad aggregation & snapshots", () => {
  test("aggregates metrics per squad and builds JSON snapshot", () => {
    let now = 5000;
    const telemetry = new TelemetryCollector({ now: () => now });

    telemetry.registerBot("b1", {
      squadId: "alpha",
      state: "engage",
      health: 18,
      target: "TargetA",
      hits: 5,
      deaths: 1,
      latencyMs: 40,
      reconnects: 1,
    });
    telemetry.registerBot("b2", {
      squadId: "alpha",
      state: "dead",
      health: 0,
      target: null,
      hits: 2,
      deaths: 2,
      latencyMs: 100,
      reconnects: 0,
    });
    telemetry.registerBot("b3", {
      squadId: "beta",
      state: "follow",
      health: 20,
      target: "TargetB",
      hits: 1,
      deaths: 0,
      latencyMs: null,
      reconnects: 0,
    });
    telemetry.registerBot("b4", {
      state: "idle",
      health: 16,
    });

    const alpha = telemetry.getSquadMetrics("alpha");
    expect(alpha).toBeDefined();
    expect(alpha?.botCount).toBe(2);
    expect(alpha?.onlineCount).toBe(1);
    expect(alpha?.deadCount).toBe(1);
    expect(alpha?.avgHealth).toBe(9);
    expect(alpha?.minHealth).toBe(0);
    expect(alpha?.totalHits).toBe(7);
    expect(alpha?.totalDeaths).toBe(3);
    expect(alpha?.totalReconnects).toBe(1);
    expect(alpha?.avgLatencyMs).toBe(70);
    expect(alpha?.p95LatencyMs).toBe(100);
    expect(alpha?.targets).toEqual(["TargetA"]);
    expect(alpha?.botIds).toEqual(["b1", "b2"]);
    expect(alpha?.stateCounts).toEqual({ engage: 1, dead: 1 });

    const beta = telemetry.getSquadMetrics("beta");
    expect(beta?.avgLatencyMs).toBeNull();
    expect(beta?.p95LatencyMs).toBeNull();

    const unassigned = telemetry.getSquadMetrics("unassigned");
    expect(unassigned?.botCount).toBe(1);

    const snap = telemetry.snapshot({ eventLimit: 2 });
    expect(snap.timestamp).toBe(5000);
    expect(snap.fleet.botCount).toBe(4);
    expect(snap.fleet.onlineCount).toBe(3);
    expect(snap.fleet.deadCount).toBe(1);
    expect(snap.fleet.totalHits).toBe(8);
    expect(snap.recentEvents).toHaveLength(2);
    expect(snap.bots.map((b) => b.botId)).toEqual(["b1", "b2", "b3", "b4"]);

    const roundTrip = JSON.parse(JSON.stringify(snap));
    expect(roundTrip.fleet.botCount).toBe(4);
    expect(roundTrip.squads.alpha.totalHits).toBe(7);

    const noEventsSnap = telemetry.snapshot({ includeEvents: false });
    expect(noEventsSnap.recentEvents).toEqual([]);
  });
});

describe("TelemetryCollector - Prometheus export", () => {
  test("formats valid Prometheus exposition text with escaped labels", () => {
    const telemetry = new TelemetryCollector();
    telemetry.registerBot('bot-"1"', {
      squadId: "alpha\\1",
      state: "engage",
      health: 17,
      hits: 12,
      deaths: 1,
      reconnects: 2,
      latencyMs: 45,
    });

    const prom = telemetry.toPrometheus({ prefix: "mush_test" });
    expect(prom).toContain("# HELP mush_test_fleet_bots_total");
    expect(prom).toContain("# TYPE mush_test_fleet_bots_total gauge");
    expect(prom).toContain("mush_test_fleet_bots_total 1");
    expect(prom).toContain('mush_test_squad_bots{squad="alpha\\\\1"} 1');
    expect(prom).toContain(
      'mush_test_health{bot="bot-\\"1\\"",squad="alpha\\\\1"} 17',
    );
    expect(prom).toContain(
      'mush_test_latency_ms{bot="bot-\\"1\\"",squad="alpha\\\\1"} 45',
    );
    expect(prom).toContain(
      'mush_test_state_info{bot="bot-\\"1\\"",squad="alpha\\\\1",state="engage"} 1',
    );
  });

  test("supports disabling per-bot or per-squad metrics", () => {
    const telemetry = new TelemetryCollector();
    telemetry.registerBot("bot-1", { squadId: "alpha", hits: 3 });

    const fleetOnly = telemetry.toPrometheus({
      includeBotMetrics: false,
      includeSquadMetrics: false,
    });
    expect(fleetOnly).toContain("mush_bot_fleet_hits_total 3");
    expect(fleetOnly).not.toContain("mush_bot_squad_bots");
    expect(fleetOnly).not.toContain("mush_bot_health{");
  });

  test("exports tactical and squad metrics (state, target, combo, deaths, follow/engage time)", () => {
    let now = 1000;
    const telemetry = new TelemetryCollector({ now: () => now });

    telemetry.registerBot("bot-1", {
      squadId: "alpha",
      state: "follow",
      target: "Enemy1",
      deaths: 1,
    });
    now = 2500; // +1500ms in follow
    telemetry.setState("bot-1", "engage");
    telemetry.recordHit("bot-1", 4);
    now = 4500; // +2000ms in engage

    const prom = telemetry.toPrometheus();
    expect(prom).toContain("mush_bot_fleet_combo_max 4");
    expect(prom).toContain("mush_bot_fleet_follow_time_ms_total 1500");
    expect(prom).toContain("mush_bot_fleet_engage_time_ms_total 2000");

    expect(prom).toContain('mush_bot_squad_combo_avg{squad="alpha"} 4');
    expect(prom).toContain('mush_bot_squad_combo_max{squad="alpha"} 4');
    expect(prom).toContain('mush_bot_squad_targets_active{squad="alpha"} 1');
    expect(prom).toContain('mush_bot_squad_deaths_total{squad="alpha"} 1');
    expect(prom).toContain('mush_bot_squad_follow_time_ms_total{squad="alpha"} 1500');
    expect(prom).toContain('mush_bot_squad_engage_time_ms_total{squad="alpha"} 2000');
    expect(prom).toContain('mush_bot_squad_state_bots{squad="alpha",state="engage"} 1');

    expect(prom).toContain('mush_bot_combo{bot="bot-1",squad="alpha"} 4');
    expect(prom).toContain('mush_bot_combo_max{bot="bot-1",squad="alpha"} 4');
    expect(prom).toContain('mush_bot_follow_time_ms_total{bot="bot-1",squad="alpha"} 1500');
    expect(prom).toContain('mush_bot_engage_time_ms_total{bot="bot-1",squad="alpha"} 2000');
    expect(prom).toContain('mush_bot_target_info{bot="bot-1",squad="alpha",target="Enemy1"} 1');
  });
});

describe("TelemetryCollector - tactical combo & follow/engage time", () => {
  test("tracks combo, maxCombo, and resets combo on resetCombo/death", () => {
    const telemetry = new TelemetryCollector();
    telemetry.registerBot("bot-1", { squadId: "alpha", state: "engage" });
    telemetry.registerBot("bot-2", { squadId: "alpha", state: "engage" });

    telemetry.recordHit("bot-1", 3);
    telemetry.recordHit("bot-1", 2);
    telemetry.recordHit("bot-2", 2);

    expect(telemetry.getBot("bot-1")?.combo).toBe(5);
    expect(telemetry.getBot("bot-1")?.maxCombo).toBe(5);

    const squadBefore = telemetry.getSquadMetrics("alpha");
    expect(squadBefore?.avgCombo).toBe(3.5);
    expect(squadBefore?.maxCombo).toBe(5);

    telemetry.resetCombo("bot-1");
    expect(telemetry.getBot("bot-1")?.combo).toBe(0);
    expect(telemetry.getBot("bot-1")?.maxCombo).toBe(5);

    telemetry.recordDeath("bot-2");
    expect(telemetry.getBot("bot-2")?.combo).toBe(0);
    expect(telemetry.getBot("bot-2")?.maxCombo).toBe(2);
    expect(telemetry.getBot("bot-2")?.deaths).toBe(1);
  });

  test("accumulates followTimeMs and engageTimeMs across transitions and live reads", () => {
    let now = 10_000;
    const telemetry = new TelemetryCollector({ now: () => now });

    telemetry.registerBot("bot-1", { squadId: "alpha", state: "idle" });
    now = 11_000;
    telemetry.setState("bot-1", "follow");
    now = 13_500;
    // Live read while still in follow
    expect(telemetry.getBot("bot-1")?.followTimeMs).toBe(2500);
    expect(telemetry.getBot("bot-1")?.engageTimeMs).toBe(0);

    telemetry.setState("bot-1", "engage");
    now = 17_500;
    // Live read while still in engage
    expect(telemetry.getBot("bot-1")?.followTimeMs).toBe(2500);
    expect(telemetry.getBot("bot-1")?.engageTimeMs).toBe(4000);

    telemetry.setState("bot-1", "retreat");
    now = 20_000;
    // Time in retreat should not add to follow or engage
    const bot = telemetry.getBot("bot-1");
    expect(bot?.followTimeMs).toBe(2500);
    expect(bot?.engageTimeMs).toBe(4000);

    const squad = telemetry.getSquadMetrics("alpha");
    expect(squad?.totalFollowTimeMs).toBe(2500);
    expect(squad?.totalEngageTimeMs).toBe(4000);
    expect(squad?.avgFollowTimeMs).toBe(2500);
    expect(squad?.avgEngageTimeMs).toBe(4000);
  });

  test("produces consistent listBots() and snapshot() under concurrent updates and caller mutations", async () => {
    let now = 1000;
    const telemetry = new TelemetryCollector({ now: () => ++now });

    for (let i = 0; i < 10; i += 1) {
      telemetry.registerBot(`bot-${i}`, {
        squadId: i % 2 === 0 ? "alpha" : "beta",
        state: "follow",
        health: 20,
      });
    }

    const snapshots: ReturnType<TelemetryCollector["snapshot"]>[] = [];
    const writers = Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() => {
        const id = `bot-${i % 10}`;
        telemetry.setState(id, i % 3 === 0 ? "engage" : "follow");
        telemetry.recordHit(id);
        if (i === 5) {
          telemetry.registerBot("bot-extra", { squadId: "alpha", state: "idle" });
        }
        if (i === 12) {
          telemetry.unregisterBot("bot-extra");
        }
      }),
    );

    const readers = Array.from({ length: 20 }, () =>
      Promise.resolve().then(() => {
        const listed = telemetry.listBots();
        // Mutate returned list and object to ensure internal state is isolated
        if (listed[0]) {
          listed[0].hits = 99999;
        }
        listed.pop();

        const snap = telemetry.snapshot();
        snapshots.push(snap);
      }),
    );

    await Promise.all([...writers, ...readers]);

    for (const snap of snapshots) {
      expect(snap.fleet.botCount).toBe(snap.bots.length);
      const squadTotal = Object.values(snap.squads).reduce(
        (acc, sq) => acc + sq.botCount,
        0,
      );
      expect(squadTotal).toBe(snap.fleet.botCount);
      const squadHits = Object.values(snap.squads).reduce(
        (acc, sq) => acc + sq.totalHits,
        0,
      );
      expect(squadHits).toBe(snap.fleet.totalHits);
      for (const bot of snap.bots) {
        expect(bot.hits).toBeLessThan(99999);
      }
    }
  });

  test("implements TelemetrySource directly with aligned BotSnapshot fields, getSummary, and subscribe", async () => {
    let now = 2000;
    const collector = new TelemetryCollector({ now: () => now });
    const source: TelemetrySource = collector;

    const received: ApiTelemetryEvent[] = [];
    const unsubscribe = source.subscribe?.((event) => {
      received.push(event);
    });
    expect(typeof unsubscribe).toBe("function");

    collector.registerBot("bot-src-1", {
      nick: "SteveSrc",
      squad: "alpha",
      state: "follow",
      health: 19,
      food: 20,
      ping: 33,
      proxy: "10.1.0.1:1080",
      target: "EnemyX",
      position: { x: 10, y: 64, z: -5 },
    });

    const bot = await source.getBot("bot-src-1");
    expect(bot).toBeDefined();
    expect(bot?.id).toBe("bot-src-1");
    expect(bot?.nick).toBe("SteveSrc");
    expect(bot?.online).toBe(true);
    expect(bot?.squad).toBe("alpha");
    expect(bot?.ping).toBe(33);
    expect(bot?.proxy).toBe("10.1.0.1:1080");
    expect(bot?.food).toBe(20);
    expect(bot?.position).toEqual({ x: 10, y: 64, z: -5 });
    expect(bot?.metrics?.["hits"]).toBe(0);

    const listed = await source.listBots();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("bot-src-1");

    now = 3500;
    collector.recordHit("bot-src-1", 2);
    const summary = await source.getSummary?.();
    expect(summary?.["total"]).toBe(1);
    expect(summary?.["online"]).toBe(1);

    collector.unregisterBot("bot-src-1");
    expect(received.map((e) => e.type)).toEqual([
      "bot_update",
      "bot_update",
      "bot_removed",
    ]);
    expect(received[2]?.botId).toBe("bot-src-1");

    unsubscribe?.();
    collector.registerBot("bot-src-2", { state: "idle" });
    expect(received).toHaveLength(3);
  });
});
