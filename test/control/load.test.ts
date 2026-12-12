import { describe, expect, test } from "bun:test";
import { ControlBus, QueueFullError } from "../../src/control/bus.ts";
import { HiveCommandAdapter } from "../../src/control/hive.ts";
import type { CommandType, TelemetryEvent } from "../../src/control/types.ts";

interface LoadReport {
  totalCommands: number;
  botCount: number;
  publishMs: number;
  totalMs: number;
  throughputCmdPerSec: number;
  dispatchLatencyP50Ms: number;
  dispatchLatencyP95Ms: number;
  dispatchLatencyMaxMs: number;
  maxQueueDepth: number;
  completed: number;
  acked: number;
  failed: number;
  dropped: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

async function runBurst(options: {
  totalCommands: number;
  botCount: number;
  maxQueueSize?: number;
  explicitAck?: boolean;
}): Promise<LoadReport> {
  const { totalCommands, botCount, maxQueueSize = 1000, explicitAck = false } = options;
  const bus = new ControlBus({ maxQueueSize });
  const dispatchLatencies: number[] = [];
  let maxQueueDepth = 0;

  bus.onTelemetry((ev: TelemetryEvent) => {
    if (ev.type === "command:queued" && ev.queueDepth > maxQueueDepth) {
      maxQueueDepth = ev.queueDepth;
    }
  });

  const botIds = Array.from({ length: botCount }, (_, i) => `bot-${i + 1}`);
  for (const botId of botIds) {
    bus.subscribe(botId, (cmd) => {
      dispatchLatencies.push(Math.max(0, cmd.dispatchedAt - cmd.createdAt));
      if (explicitAck) {
        bus.ack(cmd.id, cmd.botId, { ok: true });
      }
    });
  }

  const commandTypes: readonly CommandType[] = ["FOLLOW", "ATTACK", "STOP"];
  const correlationIds: string[] = [];

  const t0 = performance.now();
  for (let i = 0; i < totalCommands; i += 1) {
    const botId = botIds[i % botCount]!;
    const cmdType = commandTypes[i % commandTypes.length]!;
    let res;
    if (cmdType === "FOLLOW") {
      res = bus.publish({
        type: "FOLLOW",
        target: { kind: "bot", botId },
        payload: { leaderId: "leader-1", distance: 3.5, formation: "ring" },
      });
    } else if (cmdType === "ATTACK") {
      res = bus.publish({
        type: "ATTACK",
        target: { kind: "bot", botId },
        payload: { targetId: "enemy-1", mode: "surround" },
      });
    } else {
      res = bus.publish({
        type: "STOP",
        target: { kind: "bot", botId },
        payload: { reason: "burst_stop" },
      });
    }
    correlationIds.push(res.correlationId);
  }
  const tPublish = performance.now();

  await Promise.all(correlationIds.map((cid) => bus.waitForCorrelation(cid, 10_000)));
  const tEnd = performance.now();

  for (const cid of correlationIds) {
    expect(bus.pending(cid)).toHaveLength(0);
  }

  dispatchLatencies.sort((a, b) => a - b);
  const totalMs = Math.max(0.001, tEnd - t0);
  const metrics = bus.getMetrics();

  return {
    totalCommands,
    botCount,
    publishMs: Number((tPublish - t0).toFixed(2)),
    totalMs: Number(totalMs.toFixed(2)),
    throughputCmdPerSec: Math.round((totalCommands / totalMs) * 1000),
    dispatchLatencyP50Ms: Number(percentile(dispatchLatencies, 50).toFixed(3)),
    dispatchLatencyP95Ms: Number(percentile(dispatchLatencies, 95).toFixed(3)),
    dispatchLatencyMaxMs: Number(percentile(dispatchLatencies, 100).toFixed(3)),
    maxQueueDepth,
    completed: metrics.completed,
    acked: metrics.acked,
    failed: metrics.failed,
    dropped: metrics.dropped,
  };
}

describe("ControlBus / Hive load tests (Wave 3)", () => {
  test("handles 1,000 FOLLOW/ATTACK/STOP burst across 50 handlers with 0 drops", async () => {
    const report = await runBurst({
      totalCommands: 1000,
      botCount: 50,
      maxQueueSize: 500,
    });

    console.info("[load:1k]", JSON.stringify(report));

    expect(report.completed).toBe(1000);
    expect(report.failed).toBe(0);
    expect(report.dropped).toBe(0);
    expect(report.throughputCmdPerSec).toBeGreaterThan(1000);
    expect(report.dispatchLatencyP95Ms).toBeLessThan(100);
  });

  test("handles 10,000 FOLLOW/ATTACK/STOP burst across 50 handlers with 0 drops", async () => {
    const report = await runBurst({
      totalCommands: 10_000,
      botCount: 50,
      maxQueueSize: 500,
    });

    console.info("[load:10k]", JSON.stringify(report));

    expect(report.completed).toBe(10_000);
    expect(report.failed).toBe(0);
    expect(report.dropped).toBe(0);
    expect(report.throughputCmdPerSec).toBeGreaterThan(1000);
    expect(report.dispatchLatencyP95Ms).toBeLessThan(500);
  });

  test("handles 1,000 burst with explicit ack() and correlation drain", async () => {
    const report = await runBurst({
      totalCommands: 1000,
      botCount: 50,
      maxQueueSize: 500,
      explicitAck: true,
    });

    console.info("[load:1k-ack]", JSON.stringify(report));

    expect(report.completed).toBe(1000);
    expect(report.acked).toBe(1000);
    expect(report.failed).toBe(0);
    expect(report.dropped).toBe(0);
  });

  test("measures queue drops under tight maxQueueSize when handlers are stalled", async () => {
    const bus = new ControlBus({ maxQueueSize: 5 });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const botIds = Array.from({ length: 50 }, (_, i) => `bot-${i + 1}`);
    for (const botId of botIds) {
      bus.subscribe(botId, async () => {
        await gate;
      });
    }

    let queueFullErrors = 0;
    let accepted = 0;
    const acceptedCorrelations: string[] = [];

    for (let i = 0; i < 1000; i += 1) {
      const botId = botIds[i % 50]!;
      try {
        const res = bus.publish({
          type: "ATTACK",
          target: { kind: "bot", botId },
          payload: { targetId: "boss" },
        });
        accepted += 1;
        acceptedCorrelations.push(res.correlationId);
      } catch (err) {
        if (err instanceof QueueFullError) {
          queueFullErrors += 1;
        } else {
          throw err;
        }
      }
    }

    // First command per bot is immediately shifted into processing, plus 5 queued = 6 max in flight/queued per bot => 300 accepted, 700 dropped.
    expect(accepted).toBe(300);
    expect(queueFullErrors).toBe(700);
    expect(bus.getMetrics().dropped).toBe(700);

    releaseGate();
    await Promise.all(acceptedCorrelations.map((cid) => bus.waitForCorrelation(cid, 5000)));
    expect(bus.getMetrics().completed).toBe(300);
  });

  test("dispatches 1,000 commands through HiveCommandAdapter across 50 bots", async () => {
    const bus = new ControlBus({ maxQueueSize: 500 });
    const adapter = new HiveCommandAdapter(bus);
    const botIds = Array.from({ length: 50 }, (_, i) => `bot-${i + 1}`);
    let handled = 0;

    for (const botId of botIds) {
      bus.subscribe(botId, () => {
        handled += 1;
      });
    }

    const t0 = performance.now();
    const commandIds: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const botId = botIds[i % 50]!;
      const mod = i % 3;
      const cmdId = `hive-cmd-${i}`;
      const res = adapter.dispatch(
        mod === 0
          ? {
              commandId: cmdId,
              type: "follow",
              botId,
              payload: { leaderId: "capitan" },
              issuedAt: Date.now(),
            }
          : mod === 1
            ? {
                commandId: cmdId,
                type: "attack",
                botId,
                payload: { targetId: "enemy" },
                issuedAt: Date.now(),
              }
            : {
                commandId: cmdId,
                type: "stop",
                botId,
                payload: {},
                issuedAt: Date.now(),
              },
      );
      expect(res.ok).toBe(true);
      commandIds.push(cmdId);
    }

    // Drain microtasks
    await new Promise((resolve) => setTimeout(resolve, 20));
    const elapsedMs = performance.now() - t0;

    console.info(
      "[load:hive-1k]",
      JSON.stringify({ handled, elapsedMs: Number(elapsedMs.toFixed(2)) }),
    );

    expect(handled).toBe(1000);
    expect(bus.getMetrics().completed).toBe(1000);
  });
});
