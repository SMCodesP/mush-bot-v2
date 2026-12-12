import { describe, expect, test } from "bun:test";
import {
  CommandValidationError,
  ControlBus,
  DuplicateCommandIdError,
  QueueFullError,
  validateCommand,
} from "../../src/control/bus.ts";
import type { DispatchedCommand, TelemetryEvent } from "../../src/control/types.ts";

describe("validateCommand", () => {
  test("validates all 7 command types with valid payloads", () => {
    const cases = [
      {
        type: "FOLLOW" as const,
        target: { kind: "bot" as const, botId: "bot-1" },
        payload: { leaderId: "leader-1", distance: 4, formation: "ring" as const },
      },
      {
        type: "ATTACK" as const,
        target: { kind: "bot" as const, botId: "bot-1" },
        payload: { targetId: "enemy-1", mode: "surround" as const },
      },
      {
        type: "STOP" as const,
        target: { kind: "all" as const },
        payload: { reason: "manual halt" },
      },
      {
        type: "REGROUP" as const,
        target: { kind: "squad" as const, squadId: "alpha" },
        payload: { position: { x: 10, y: 64, z: -20 }, radius: 3 },
      },
      {
        type: "HEAL" as const,
        target: { kind: "bots" as const, botIds: ["bot-1", "bot-2"] },
        payload: { minHealth: 16.5, refill: true },
      },
      {
        type: "SET_LEADER" as const,
        target: { kind: "all" as const },
        payload: { leaderId: "leader-2" },
      },
      {
        type: "SET_SQUAD_TARGET" as const,
        target: { kind: "squad" as const, squadId: "alpha" },
        payload: { squadId: "alpha", targetId: null },
      },
    ];

    for (const input of cases) {
      const res = validateCommand(input);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.type).toBe(input.type);
        expect(res.value.id.length).toBeGreaterThan(0);
        expect(res.value.correlationId.length).toBeGreaterThan(0);
        expect(res.value.priority).toBe("normal");
      }
    }
  });

  test("rejects invalid command types, targets, and payloads", () => {
    const unknownType = validateCommand({
      type: "FLY",
      target: { kind: "bot", botId: "bot-1" },
      payload: {},
    });
    expect(unknownType.ok).toBe(false);

    const badFollow = validateCommand({
      type: "FOLLOW",
      target: { kind: "bot", botId: "" },
      payload: { leaderId: "", distance: -2, formation: "triangle" },
    });
    expect(badFollow.ok).toBe(false);
    if (!badFollow.ok) {
      expect(badFollow.errors.length).toBeGreaterThanOrEqual(3);
    }

    const badHeal = validateCommand({
      type: "HEAL",
      target: { kind: "bot", botId: "bot-1" },
      payload: { minHealth: 25, refill: "yes" },
    });
    expect(badHeal.ok).toBe(false);

    const badRegroup = validateCommand({
      type: "REGROUP",
      target: { kind: "bot", botId: "bot-1" },
      payload: { position: { x: Number.NaN, y: 64, z: 0 }, radius: 0 },
    });
    expect(badRegroup.ok).toBe(false);

    const badSquadTarget = validateCommand({
      type: "SET_SQUAD_TARGET",
      target: { kind: "squad", squadId: "alpha" },
      payload: { squadId: "", targetId: "" },
    });
    expect(badSquadTarget.ok).toBe(false);
  });
});

describe("ControlBus", () => {
  test("publishes and dispatches commands to subscribed bots with correlation", async () => {
    const bus = new ControlBus();
    const received: DispatchedCommand[] = [];
    const telemetry: TelemetryEvent[] = [];

    bus.onTelemetry((ev) => telemetry.push(ev));
    bus.subscribe("bot-1", (cmd) => {
      received.push(cmd);
    });

    const res = bus.publish({
      correlationId: "corr-123",
      type: "FOLLOW",
      target: { kind: "bot", botId: "bot-1" },
      payload: { leaderId: "capitan", distance: 3.5, formation: "column" },
    });

    expect(res.correlationId).toBe("corr-123");
    expect(res.botIds).toEqual(["bot-1"]);

    const summary = await bus.waitForCorrelation("corr-123", 1000);
    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.pending).toBe(0);

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("FOLLOW");
    expect(received[0]?.correlationId).toBe("corr-123");

    const eventTypes = telemetry.map((e) => e.type);
    expect(eventTypes).toContain("bot:subscribed");
    expect(eventTypes).toContain("command:published");
    expect(eventTypes).toContain("command:queued");
    expect(eventTypes).toContain("command:dispatched");
    expect(eventTypes).toContain("command:completed");
  });

  test("emits command:rejected and throws CommandValidationError on invalid publish", () => {
    const bus = new ControlBus();
    const telemetry: TelemetryEvent[] = [];
    bus.onTelemetry((ev) => telemetry.push(ev));

    expect(() =>
      bus.publish({
        correlationId: "bad-corr",
        type: "ATTACK",
        target: { kind: "bot", botId: "bot-1" },
        payload: { targetId: "" },
      }),
    ).toThrow(CommandValidationError);

    const rejected = telemetry.find((e) => e.type === "command:rejected");
    expect(rejected).toBeDefined();
    if (rejected?.type === "command:rejected") {
      expect(rejected.correlationId).toBe("bad-corr");
      expect(rejected.errors.length).toBeGreaterThan(0);
    }
    expect(bus.getMetrics().rejected).toBe(1);
  });

  test("processes per-bot queue sequentially while isolating different bots", async () => {
    const bus = new ControlBus();
    const bot1Order: string[] = [];
    const bot2Order: string[] = [];
    let releaseBot1First!: () => void;

    const bot1Gate = new Promise<void>((resolve) => {
      releaseBot1First = resolve;
    });

    bus.subscribe("bot-1", async (cmd) => {
      bot1Order.push(`start:${cmd.type}`);
      if (cmd.type === "FOLLOW") {
        await bot1Gate;
      }
      bot1Order.push(`end:${cmd.type}`);
    });

    bus.subscribe("bot-2", (cmd) => {
      bot2Order.push(cmd.type);
    });

    const p1 = bus.publish({
      type: "FOLLOW",
      target: { kind: "bot", botId: "bot-1" },
      payload: { leaderId: "leader" },
    });
    const p2 = bus.publish({
      type: "ATTACK",
      target: { kind: "bot", botId: "bot-1" },
      payload: { targetId: "enemy" },
    });
    const p3 = bus.publish({
      type: "STOP",
      target: { kind: "bot", botId: "bot-2" },
      payload: {},
    });

    // bot-2 finishes immediately even though bot-1 is blocked on FOLLOW.
    await bus.waitForCorrelation(p3.correlationId, 1000);
    expect(bot2Order).toEqual(["STOP"]);
    expect(bot1Order).toEqual(["start:FOLLOW"]);

    releaseBot1First();
    await Promise.all([
      bus.waitForCorrelation(p1.correlationId, 1000),
      bus.waitForCorrelation(p2.correlationId, 1000),
    ]);

    expect(bot1Order).toEqual([
      "start:FOLLOW",
      "end:FOLLOW",
      "start:ATTACK",
      "end:ATTACK",
    ]);
  });

  test("queues commands before subscribe and drains by priority on subscribe", async () => {
    const bus = new ControlBus();
    const order: string[] = [];

    const c1 = bus.publish({
      type: "FOLLOW",
      target: { kind: "bot", botId: "bot-late" },
      payload: { leaderId: "leader" },
      priority: "low",
    });
    const c2 = bus.publish({
      type: "STOP",
      target: { kind: "bot", botId: "bot-late" },
      payload: {},
      priority: "high",
    });
    const c3 = bus.publish({
      type: "HEAL",
      target: { kind: "bot", botId: "bot-late" },
      payload: { minHealth: 16 },
      priority: "normal",
    });

    expect(bus.getQueueDepth("bot-late")).toBe(3);

    bus.subscribe("bot-late", (cmd) => {
      order.push(cmd.type);
    });

    await Promise.all([
      bus.waitForCorrelation(c1.correlationId, 1000),
      bus.waitForCorrelation(c2.correlationId, 1000),
      bus.waitForCorrelation(c3.correlationId, 1000),
    ]);

    expect(order).toEqual(["STOP", "HEAL", "FOLLOW"]);
    expect(bus.getQueueDepth("bot-late")).toBe(0);
  });

  test("enforces maxQueueSize and supports clearQueue", () => {
    const bus = new ControlBus({ maxQueueSize: 2 });

    bus.publish({
      type: "STOP",
      target: { kind: "bot", botId: "bot-q" },
      payload: {},
    });
    bus.publish({
      type: "HEAL",
      target: { kind: "bot", botId: "bot-q" },
      payload: {},
    });

    expect(() =>
      bus.publish({
        type: "FOLLOW",
        target: { kind: "bot", botId: "bot-q" },
        payload: { leaderId: "l" },
      }),
    ).toThrow(QueueFullError);

    const cleared = bus.clearQueue("bot-q");
    expect(cleared).toBe(2);
    expect(bus.getQueueDepth("bot-q")).toBe(0);
    expect(bus.getMetrics().dropped).toBe(3);
  });

  test("expires commands past ttlMs and emits command:expired", async () => {
    let clock = 1000;
    const bus = new ControlBus({ now: () => clock });
    const received: string[] = [];
    const telemetry: TelemetryEvent[] = [];
    bus.onTelemetry((ev) => telemetry.push(ev));

    const res = bus.publish({
      type: "ATTACK",
      target: { kind: "bot", botId: "bot-ttl" },
      payload: { targetId: "enemy" },
      ttlMs: 500,
    });

    // Advance clock past TTL before bot subscribes.
    clock = 2000;
    bus.subscribe("bot-ttl", (cmd) => {
      received.push(cmd.id);
    });

    const summary = await bus.waitForCorrelation(res.correlationId, 1000);
    expect(summary.expired).toBe(1);
    expect(summary.completed).toBe(0);
    expect(received).toHaveLength(0);
    expect(telemetry.some((e) => e.type === "command:expired")).toBe(true);
  });

  test("supports squad and all targets plus failure correlation", async () => {
    const bus = new ControlBus();
    const seen = new Map<string, string[]>();

    for (const botId of ["b1", "b2", "b3"]) {
      seen.set(botId, []);
      bus.subscribe(botId, (cmd) => {
        if (botId === "b2" && cmd.type === "ATTACK") {
          throw new Error("no weapon");
        }
        seen.get(botId)?.push(cmd.type);
      });
    }

    bus.registerSquad("alpha", ["b1", "b2"]);

    const squadPub = bus.publish({
      type: "ATTACK",
      target: { kind: "squad", squadId: "alpha" },
      payload: { targetId: "boss", mode: "focus" },
    });

    const squadSummary = await bus.waitForCorrelation(squadPub.correlationId, 1000);
    expect(squadSummary.expected).toBe(2);
    expect(squadSummary.completed).toBe(1);
    expect(squadSummary.failed).toBe(1);
    expect(seen.get("b1")).toEqual(["ATTACK"]);
    expect(seen.get("b3")).toEqual([]);

    const allPub = bus.publish({
      type: "SET_LEADER",
      target: { kind: "all" },
      payload: { leaderId: "b1" },
    });

    const allSummary = await bus.waitForCorrelation(allPub.correlationId, 1000);
    expect(allSummary.expected).toBe(3);
    expect(allSummary.completed).toBe(3);
    expect(seen.get("b3")).toEqual(["SET_LEADER"]);

    const metrics = bus.getMetrics();
    expect(metrics.activeBots).toBe(3);
    expect(metrics.failed).toBe(1);
    expect(metrics.completed).toBe(4);
  });

  test("tracks pending(correlationId) and updates on ack(commandId, botId, outcome)", async () => {
    let clock = 100;
    const bus = new ControlBus({ now: () => clock });
    const telemetry: TelemetryEvent[] = [];
    bus.onTelemetry((ev) => telemetry.push(ev));

    const pub = bus.publish({
      correlationId: "corr-ack-1",
      type: "REGROUP",
      target: { kind: "bots", botIds: ["b1", "b2"] },
      payload: { leaderId: "leader-1", radius: 4 },
    });

    expect(bus.pending("corr-ack-1").map((e) => e.botId)).toEqual(["b1", "b2"]);
    expect(bus.pending("unknown-corr")).toEqual([]);

    clock = 145;
    expect(bus.ack(pub.commandId, "b1", { ok: true })).toBe(true);
    expect(bus.pending("corr-ack-1").map((e) => e.botId)).toEqual(["b2"]);

    clock = 210;
    expect(
      bus.ack(pub.commandId, "b2", { ok: false, error: "path_blocked", durationMs: 110 }),
    ).toBe(true);
    expect(bus.pending("corr-ack-1")).toEqual([]);

    expect(bus.ack("missing-cmd", "b1", "ok")).toBe(false);
    expect(bus.ack(pub.commandId, "missing-bot", "ok")).toBe(false);

    const summary = await bus.waitForCorrelation("corr-ack-1", 1000);
    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.pending).toBe(0);

    const ackEvents = telemetry.filter((e) => e.type === "command:acked");
    expect(ackEvents).toHaveLength(2);
    if (ackEvents[0]?.type === "command:acked") {
      expect(ackEvents[0].botId).toBe("b1");
      expect(ackEvents[0].ok).toBe(true);
      expect(ackEvents[0].durationMs).toBe(45);
    }
    if (ackEvents[1]?.type === "command:acked") {
      expect(ackEvents[1].botId).toBe("b2");
      expect(ackEvents[1].ok).toBe(false);
      expect(ackEvents[1].error).toBe("path_blocked");
      expect(ackEvents[1].durationMs).toBe(110);
    }

    const failEvents = telemetry.filter((e) => e.type === "command:failed");
    expect(failEvents).toHaveLength(1);
    expect(bus.getMetrics().acked).toBe(2);
    expect(bus.getMetrics().completed).toBe(1);
    expect(bus.getMetrics().failed).toBe(1);
  });

  test("does not overwrite explicit ack made inside handler", async () => {
    const bus = new ControlBus();
    const telemetry: TelemetryEvent[] = [];
    bus.onTelemetry((ev) => telemetry.push(ev));

    bus.subscribe("b1", (cmd) => {
      bus.ack(cmd.id, cmd.botId, { ok: false, error: "aborted_by_bot" });
    });

    const pub = bus.publish({
      correlationId: "corr-in-handler",
      type: "HEAL",
      target: { kind: "bot", botId: "b1" },
      payload: { minHealth: 16 },
    });

    const summary = await bus.waitForCorrelation(pub.correlationId, 1000);
    expect(summary.failed).toBe(1);
    expect(summary.completed).toBe(0);
    expect(telemetry.some((e) => e.type === "command:completed")).toBe(false);
    expect(telemetry.some((e) => e.type === "command:acked" && !e.ok)).toBe(true);
    expect(telemetry.some((e) => e.type === "command:failed")).toBe(true);
  });

  test("waitForCorrelation rejects on ACK timeout and unknown correlationId", async () => {
    const bus = new ControlBus();
    bus.subscribe("b1", () => new Promise(() => {
      // Intencionalmente nunca resolve nem envia ack
    }));

    const pub = bus.publish({
      correlationId: "corr-timeout",
      type: "STOP",
      target: { kind: "bot", botId: "b1" },
      payload: {},
    });

    await expect(bus.waitForCorrelation(pub.correlationId, 25)).rejects.toThrow(
      /Timed out waiting for correlationId "corr-timeout" after 25ms/,
    );
    await expect(bus.waitForCorrelation("corr-missing", 25)).rejects.toThrow(
      /Unknown correlationId: corr-missing/,
    );
  });

  test("evicts terminal correlations and idle unsubscribed queues by TTL", async () => {
    let clock = 1000;
    const bus = new ControlBus({
      now: () => clock,
      correlationTtlMs: 500,
      queueIdleTtlMs: 300,
    });

    const unsub1 = bus.subscribe("b1", () => {});
    const p1 = bus.publish({
      id: "cmd-settled",
      correlationId: "corr-settled",
      type: "STOP",
      target: { kind: "bot", botId: "b1" },
      payload: {},
    });
    await bus.waitForCorrelation(p1.correlationId, 1000);

    // Pending correlation (no subscriber on b2) must NOT be evicted by TTL
    bus.publish({
      id: "cmd-pending",
      correlationId: "corr-pending",
      type: "STOP",
      target: { kind: "bot", botId: "b2" },
      payload: {},
    });

    unsub1();
    expect(bus.getCorrelationCount()).toBe(2);
    expect(bus.getQueueCount()).toBe(2);

    // Before TTL
    clock = 1200;
    expect(bus.prune()).toEqual({ correlationsEvicted: 0, queuesEvicted: 0 });

    // Past queueIdleTtlMs (300ms) for b1, but before correlationTtlMs (500ms)
    clock = 1350;
    expect(bus.prune()).toEqual({ correlationsEvicted: 0, queuesEvicted: 1 });
    expect(bus.getQueueCount()).toBe(1); // b2 still has pending item

    // Past correlationTtlMs (500ms) for corr-settled
    clock = 1600;
    expect(bus.prune()).toEqual({ correlationsEvicted: 1, queuesEvicted: 0 });
    expect(bus.getCorrelation("corr-settled")).toBeUndefined();
    expect(bus.getCorrelation("corr-pending")).toBeDefined();
    expect(bus.getCorrelationCount()).toBe(1);
  });

  test("enforces maxCorrelations cap by evicting oldest correlations", async () => {
    const bus = new ControlBus({ maxCorrelations: 3, correlationTtlMs: 60_000 });
    bus.subscribe("b1", () => {});

    for (let i = 0; i < 5; i += 1) {
      const res = bus.publish({
        id: `cmd-${i}`,
        correlationId: `corr-${i}`,
        type: "STOP",
        target: { kind: "bot", botId: "b1" },
        payload: {},
      });
      await bus.waitForCorrelation(res.correlationId, 1000);
    }

    expect(bus.getCorrelationCount()).toBeLessThanOrEqual(3);
    expect(bus.getCorrelation("corr-0")).toBeUndefined();
    expect(bus.getCorrelation("corr-4")).toBeDefined();
  });

  test("rejects duplicate command.id to protect pendingAcks and correlation state", () => {
    let clock = 1000;
    const bus = new ControlBus({ now: () => clock, correlationTtlMs: 500 });
    const telemetry: TelemetryEvent[] = [];
    bus.onTelemetry((ev) => telemetry.push(ev));

    bus.publish({
      id: "dup-cmd-1",
      correlationId: "corr-dup-a",
      type: "FOLLOW",
      target: { kind: "bot", botId: "b1" },
      payload: { leaderId: "leader" },
    });

    expect(() =>
      bus.publish({
        id: "dup-cmd-1",
        correlationId: "corr-dup-b",
        type: "STOP",
        target: { kind: "bot", botId: "b1" },
        payload: {},
      }),
    ).toThrow(DuplicateCommandIdError);

    expect(bus.getMetrics().rejected).toBe(1);
    const rejected = telemetry.find((e) => e.type === "command:rejected");
    expect(rejected).toBeDefined();
    if (rejected?.type === "command:rejected") {
      expect(rejected.errors[0]).toContain("dup-cmd-1");
    }

    // After ack + TTL eviction, the same id is no longer active and can be reused
    expect(bus.ack("dup-cmd-1", "b1", { ok: true })).toBe(true);
    clock = 1600;
    bus.prune();
    expect(() =>
      bus.publish({
        id: "dup-cmd-1",
        correlationId: "corr-dup-c",
        type: "STOP",
        target: { kind: "bot", botId: "b1" },
        payload: {},
      }),
    ).not.toThrow();
  });

  test("isolates throwing telemetry and correlation listeners without aborting flow", async () => {
    const bus = new ControlBus();
    const healthyTelemetry: string[] = [];
    const healthyCorrelation: string[] = [];
    const handled: string[] = [];

    bus.onTelemetry(() => {
      throw new Error("boom telemetry");
    });
    bus.onTelemetry((ev) => {
      healthyTelemetry.push(ev.type);
    });

    bus.onCorrelation("corr-resilient", () => {
      throw new Error("boom correlation");
    });
    bus.onCorrelation("corr-resilient", (entry) => {
      healthyCorrelation.push(entry.status);
    });

    bus.subscribe("b1", (cmd) => {
      handled.push(cmd.id);
    });

    const pub = bus.publish({
      id: "cmd-resilient",
      correlationId: "corr-resilient",
      type: "STOP",
      target: { kind: "bot", botId: "b1" },
      payload: {},
    });

    const summary = await bus.waitForCorrelation(pub.correlationId, 1000);
    expect(summary.completed).toBe(1);
    expect(handled).toEqual(["cmd-resilient"]);
    expect(healthyTelemetry).toContain("command:published");
    expect(healthyTelemetry).toContain("command:completed");
    expect(healthyCorrelation).toContain("queued");
    expect(healthyCorrelation).toContain("completed");
  });
});
