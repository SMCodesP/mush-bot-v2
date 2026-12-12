import { afterEach, describe, expect, test } from "bun:test";
import {
  createFleetController,
  validateCanaryPayload,
  validateRampPayload,
  validateStopAllPayload,
  type FleetController,
} from "../../src/control/fleet.ts";
import { createControlApi, type BotSnapshot, type CommandBus } from "../../src/control/api.ts";
import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import {
  createInMemoryTelemetry,
  startControlServer,
  type ControlServerHandle,
} from "../../src/control/server.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";

const activeServers: Array<ControlServerHandle | HiveHandle> = [];

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop(true);
  }
});

function nextWsMessage(ws: WebSocket, timeoutMs = 2000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);

    const onMessage = (event: MessageEvent): void => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      resolve(JSON.parse(String(event.data)) as Record<string, unknown>);
    };

    const onError = (): void => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      reject(new Error("WebSocket error"));
    };

    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
  });
}

function waitForOpen(ws: WebSocket, timeoutMs = 2000): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket open timeout")), timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("WebSocket failed to open"));
      },
      { once: true },
    );
  });
}

describe("Fleet payload validation", () => {
  test("validateRampPayload validates count, staggerMs, and bounds", () => {
    expect(validateRampPayload({ count: 10, staggerMs: 250 })).toEqual({
      ok: true,
      value: { count: 10, staggerMs: 250 },
    });
    expect(validateRampPayload({ count: 5 })).toEqual({
      ok: true,
      value: { count: 5, staggerMs: 1000 },
    });

    expect(validateRampPayload(null).ok).toBe(false);
    expect(validateRampPayload([]).ok).toBe(false);
    expect(validateRampPayload({ count: 0, staggerMs: 100 }).ok).toBe(false);
    expect(validateRampPayload({ count: -3, staggerMs: 100 }).ok).toBe(false);
    expect(validateRampPayload({ count: 2.5, staggerMs: 100 }).ok).toBe(false);
    expect(validateRampPayload({ count: 10, staggerMs: -1 }).ok).toBe(false);
    expect(validateRampPayload({ count: 10, staggerMs: "100" }).ok).toBe(false);
    expect(validateRampPayload({ count: 51, staggerMs: 0 }, { maxFleetSize: 50 }).ok).toBe(false);
  });

  test("validateCanaryPayload validates count and optional staggerMs", () => {
    expect(validateCanaryPayload({ count: 2 })).toEqual({
      ok: true,
      value: { count: 2, staggerMs: 0 },
    });
    expect(validateCanaryPayload({ count: 3, staggerMs: 50 })).toEqual({
      ok: true,
      value: { count: 3, staggerMs: 50 },
    });

    expect(validateCanaryPayload("bad").ok).toBe(false);
    expect(validateCanaryPayload({ count: 0 }).ok).toBe(false);
    expect(validateCanaryPayload({ count: 1.5 }).ok).toBe(false);
    expect(validateCanaryPayload({ count: 2, staggerMs: -10 }).ok).toBe(false);
  });

  test("validateStopAllPayload accepts empty or valid reason and rejects invalid values", () => {
    expect(validateStopAllPayload(undefined)).toEqual({ ok: true, value: {} });
    expect(validateStopAllPayload(null)).toEqual({ ok: true, value: {} });
    expect(validateStopAllPayload({})).toEqual({ ok: true, value: {} });
    expect(validateStopAllPayload({ reason: "  manual halt  " })).toEqual({
      ok: true,
      value: { reason: "manual halt" },
    });

    expect(validateStopAllPayload([]).ok).toBe(false);
    expect(validateStopAllPayload({ reason: "" }).ok).toBe(false);
    expect(validateStopAllPayload({ reason: 123 }).ok).toBe(false);
  });
});

describe("Control Plane Fleet HTTP + Hive/Bus integration", () => {
  test("enforces auth on all /fleet endpoints and validates HTTP requests", async () => {
    const srv = startControlServer({
      port: 0,
      authToken: "fleet-secret",
      maxFleetSize: 20,
      rateLimit: false,
    });
    activeServers.push(srv);

    // Unauthorized requests -> 401
    expect((await fetch(`${srv.url}/fleet`)).status).toBe(401);
    expect(
      (
        await fetch(`${srv.url}/fleet/ramp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ count: 2, staggerMs: 0 }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${srv.url}/fleet/canary`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ count: 1 }),
        })
      ).status,
    ).toBe(401);
    expect((await fetch(`${srv.url}/fleet/stop-all`, { method: "POST" })).status).toBe(401);

    const authHeaders = {
      Authorization: "Bearer fleet-secret",
      "content-type": "application/json",
    };

    // Validation errors -> 400
    expect(
      (
        await fetch(`${srv.url}/fleet/ramp`, {
          method: "POST",
          headers: authHeaders,
          body: "{bad-json",
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${srv.url}/fleet/ramp`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ count: 21, staggerMs: 10 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${srv.url}/fleet/canary`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ count: 0 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${srv.url}/fleet/stop-all`, {
          method: "POST",
          headers: authHeaders,
          body: "{bad-json",
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${srv.url}/fleet/stop-all`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ reason: "" }),
        })
      ).status,
    ).toBe(400);
  });

  test("GET /fleet returns status and counts, POST /fleet/ramp staggers launches, POST /fleet/canary targets subset", async () => {
    const telemetry = createInMemoryTelemetry([
      { id: "bot-1", nick: "Mush01", state: "idle", online: true, updatedAt: 1000 },
      { id: "bot-2", nick: "Mush02", state: "engage", online: true, updatedAt: 1000 },
      { id: "bot-3", nick: "Mush03", state: "offline", online: false, updatedAt: 1000 },
    ]);

    const launched: Array<{ index: number; botId: string; mode: "ramp" | "canary" }> = [];
    const srv = startControlServer({
      port: 0,
      authToken: "tok-fleet",
      telemetry,
      rateLimit: false,
      onLaunchBot: (info) => {
        launched.push(info);
      },
    });
    activeServers.push(srv);

    const headers = {
      Authorization: "Bearer tok-fleet",
      "content-type": "application/json",
    };

    // Initial GET /fleet
    const initialRes = await fetch(`${srv.url}/fleet`, { headers });
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as {
      ok: boolean;
      status: string;
      counts: {
        total: number;
        online: number;
        offline: number;
        target: number;
        launched: number;
        byState: Record<string, number>;
      };
    };
    expect(initial.ok).toBe(true);
    expect(initial.status).toBe("idle");
    expect(initial.counts).toEqual({
      total: 3,
      online: 2,
      offline: 1,
      target: 0,
      launched: 0,
      byState: { idle: 1, engage: 1, offline: 1 },
    });

    // POST /fleet/canary { count: 2 }
    const canaryRes = await fetch(`${srv.url}/fleet/canary`, {
      method: "POST",
      headers,
      body: JSON.stringify({ count: 2 }),
    });
    expect(canaryRes.status).toBe(200);
    const canaryBody = (await canaryRes.json()) as {
      ok: boolean;
      status: string;
      count: number;
      launchedCount: number;
      botIds: string[];
    };
    expect(canaryBody.ok).toBe(true);
    expect(canaryBody.status).toBe("canary");
    expect(canaryBody.count).toBe(2);
    expect(canaryBody.launchedCount).toBe(2);
    expect(canaryBody.botIds).toEqual(["bot-1", "bot-2"]);
    expect(launched.filter((x) => x.mode === "canary")).toHaveLength(2);

    // POST /fleet/ramp { count: 3, staggerMs: 25 }
    const rampRes = await fetch(`${srv.url}/fleet/ramp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ count: 3, staggerMs: 25 }),
    });
    expect(rampRes.status).toBe(200);
    const rampBody = (await rampRes.json()) as {
      ok: boolean;
      status: string;
      count: number;
      staggerMs: number;
      launchedCount: number;
    };
    expect(rampBody.ok).toBe(true);
    expect(rampBody.status).toBe("ramping");
    expect(rampBody.launchedCount).toBe(1);

    // Wait for staggered launches to finish
    await new Promise((r) => setTimeout(r, 90));

    const afterRampRes = await fetch(`${srv.url}/fleet`, { headers });
    expect(afterRampRes.status).toBe(200);
    const afterRamp = (await afterRampRes.json()) as {
      status: string;
      counts: { target: number; launched: number };
      ramp: { active: boolean; launchedCount: number; completedAt: number | null };
    };
    expect(afterRamp.status).toBe("running");
    expect(afterRamp.counts.target).toBe(3);
    expect(afterRamp.counts.launched).toBe(3);
    expect(afterRamp.ramp.active).toBe(false);
    expect(afterRamp.ramp.completedAt).not.toBeNull();
  });

  test("POST /fleet/stop-all integrates with Hive/ControlBus, cancels active ramp, and broadcasts WS events", async () => {
    const launched: string[] = [];
    const receivedByBot1: DispatchedCommand[] = [];
    const receivedByBot2: DispatchedCommand[] = [];

    const hive = createHive({
      server: {
        port: 0,
        authToken: "hive-tok",
        rateLimit: false,
        onLaunchBot: ({ botId }) => {
          launched.push(botId);
        },
      },
    });
    activeServers.push(hive);

    hive.registerBot("bot-1", (cmd) => {
      receivedByBot1.push(cmd);
    });
    hive.registerBot("bot-2", (cmd) => {
      receivedByBot2.push(cmd);
    });

    const ws = new WebSocket(`${hive.wsUrl}?token=hive-tok`);
    const welcomeP = nextWsMessage(ws);
    await waitForOpen(ws);
    expect((await welcomeP)["type"]).toBe("welcome");

    const headers = {
      Authorization: "Bearer hive-tok",
      "content-type": "application/json",
    };

    const rampEventP = nextWsMessage(ws);
    const rampRes = await fetch(`${hive.url}/fleet/ramp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ count: 5, staggerMs: 120 }),
    });
    expect(rampRes.status).toBe(200);
    expect((await rampEventP)["type"]).toBe("fleet_ramp_started");
    expect(launched).toHaveLength(1);

    const stopEventP = nextWsMessage(ws);
    const stopRes = await fetch(`${hive.url}/fleet/stop-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "emergency" }),
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as {
      ok: boolean;
      status: string;
      commandId: string;
      acceptedBy: string[];
      cancelledRamp: boolean;
      cancelledCanary: boolean;
    };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.status).toBe("stopped");
    expect(stopBody.cancelledRamp).toBe(true);
    expect(stopBody.cancelledCanary).toBe(false);
    expect(stopBody.acceptedBy?.sort()).toEqual(["bot-1", "bot-2"]);

    const stopWsEvent = await stopEventP;
    expect(stopWsEvent["type"]).toBe("fleet_stop_all");

    // Allow ControlBus async drain to deliver STOP to both handlers
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedByBot1).toHaveLength(1);
    expect(receivedByBot1[0]?.type).toBe("STOP");
    expect(receivedByBot1[0]?.payload).toEqual({ reason: "emergency" });
    expect(receivedByBot2).toHaveLength(1);
    expect(receivedByBot2[0]?.type).toBe("STOP");

    // Ensure cancelled ramp does not launch remaining bots
    await new Promise((r) => setTimeout(r, 150));
    expect(launched).toHaveLength(1);

    const statusRes = await fetch(`${hive.url}/fleet`, { headers });
    const statusBody = (await statusRes.json()) as {
      status: string;
      counts: { target: number };
      lastStopAll: { reason?: string; commandId: string } | null;
    };
    expect(statusBody.status).toBe("stopped");
    expect(statusBody.counts.target).toBe(0);
    expect(statusBody.lastStopAll?.reason).toBe("emergency");

    ws.close();
  });

  test("handles concurrent listBots() during canary/ramp vs stopAll without stale launch or mutation", async () => {
    const liveBots: BotSnapshot[] = [
      { id: "bot-1", online: true, state: "idle", updatedAt: 1000 },
      { id: "bot-2", online: true, state: "idle", updatedAt: 1000 },
    ];
    let resolveListBots: ((bots: BotSnapshot[]) => void) | undefined;
    const launched: string[] = [];

    const bus: CommandBus = {
      dispatch: async (cmd) => ({ ok: true, commandId: cmd.commandId, acceptedBy: [] }),
    };

    const fleet = createFleetController({
      bus,
      telemetry: {
        listBots: () =>
          new Promise<BotSnapshot[]>((resolve) => {
            resolveListBots = resolve;
          }),
        getBot: () => undefined,
      },
      onLaunchBot: ({ botId }) => {
        launched.push(botId);
      },
    });

    const canaryPromise = fleet.canary({ count: 2, staggerMs: 0 });
    // Yield so canary() reaches await deps.telemetry.listBots()
    await Promise.resolve();

    const stopPromise = fleet.stopAll({ reason: "race_abort" });
    await stopPromise;

    // Now resolve the pending listBots() and mutate liveBots right after
    resolveListBots?.(liveBots);
    liveBots.push({ id: "bot-3", online: false, state: "offline", updatedAt: 2000 });

    const canaryRes = await canaryPromise;
    expect(launched).toEqual([]);
    expect(canaryRes.status).toBe("stopped");

    const statusPromise = fleet.getStatus();
    await Promise.resolve();
    resolveListBots?.(liveBots);
    const snap = await statusPromise;
    expect(snap.status).toBe("stopped");
    expect(snap.canary.active).toBe(false);
    expect(snap.counts.total).toBe(3);

    fleet.dispose();
  });

  test("settles status and cancels pending timers when staggered launchStep fails (staggerMs > 0)", async () => {
    const launched: string[] = [];
    const broadcasts: Array<Record<string, unknown>> = [];
    const bus: CommandBus = {
      dispatch: async (cmd) => ({ ok: true, commandId: cmd.commandId, acceptedBy: [] }),
    };

    const fleet = createFleetController({
      bus,
      telemetry: createInMemoryTelemetry([
        { id: "bot-1", online: false, state: "offline", updatedAt: 1000 },
        { id: "bot-2", online: false, state: "offline", updatedAt: 1000 },
        { id: "bot-3", online: false, state: "offline", updatedAt: 1000 },
      ]),
      broadcast: (_topic, msg) => {
        broadcasts.push(msg as Record<string, unknown>);
      },
      onLaunchBot: async ({ index, botId }) => {
        if (index === 1) {
          throw new Error("spawn_failed_bot_2");
        }
        launched.push(botId);
      },
    });

    const rampRes = await fleet.ramp({ count: 3, staggerMs: 20 });
    expect(rampRes.ok).toBe(true);
    expect(rampRes.launchedCount).toBe(1);

    // Wait past all scheduled timers (i=1 at 20ms, i=2 at 40ms)
    await new Promise((r) => setTimeout(r, 80));

    expect(launched).toEqual(["bot-1"]);
    const snap = await fleet.getStatus();
    expect(snap.status).not.toBe("ramping");
    expect(snap.status).not.toBe("canary");
    expect(snap.status).toBe("running");
    expect(snap.ramp.active).toBe(false);
    expect(snap.ramp.completedAt).not.toBeNull();
    expect(snap.ramp.launchedCount).toBe(1);

    const failedEvent = broadcasts.find((e) => e["type"] === "fleet_ramp_failed");
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.["error"]).toBe("spawn_failed_bot_2");
    expect(failedEvent?.["index"]).toBe(1);
    expect(failedEvent?.["botId"]).toBe("bot-2");

    fleet.dispose();
  });

  test("settles status to idle when canary/ramp fails on step 0 (never stuck in canary/ramping)", async () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const bus: CommandBus = {
      dispatch: async (cmd) => ({ ok: true, commandId: cmd.commandId, acceptedBy: [] }),
    };

    const fleet = createFleetController({
      bus,
      telemetry: createInMemoryTelemetry([
        { id: "bot-1", online: false, state: "offline", updatedAt: 1000 },
        { id: "bot-2", online: false, state: "offline", updatedAt: 1000 },
      ]),
      broadcast: (_topic, msg) => {
        broadcasts.push(msg as Record<string, unknown>);
      },
      onLaunchBot: async () => {
        throw new Error("proxy_unavailable");
      },
    });

    const canaryRes = await fleet.canary({ count: 2, staggerMs: 25 });
    expect(canaryRes.ok).toBe(false);
    expect(canaryRes.error).toBe("proxy_unavailable");
    expect(canaryRes.status).toBe("idle");
    expect(canaryRes.launchedCount).toBe(0);

    await new Promise((r) => setTimeout(r, 50));
    const snap = await fleet.getStatus();
    expect(snap.status).toBe("idle");
    expect(snap.canary.active).toBe(false);
    expect(snap.canary.completedAt).not.toBeNull();
    expect(broadcasts.some((e) => e["type"] === "fleet_canary_failed")).toBe(true);

    fleet.dispose();
  });

  test("does not schedule orphan timers if stopAll runs while step 0 onLaunchBot is pending", async () => {
    let resolveStep0: (() => void) | undefined;
    const launched: string[] = [];
    const bus: CommandBus = {
      dispatch: async (cmd) => ({ ok: true, commandId: cmd.commandId, acceptedBy: [] }),
    };

    const fleet = createFleetController({
      bus,
      telemetry: createInMemoryTelemetry([
        { id: "bot-1", online: false, state: "offline", updatedAt: 1000 },
        { id: "bot-2", online: false, state: "offline", updatedAt: 1000 },
        { id: "bot-3", online: false, state: "offline", updatedAt: 1000 },
      ]),
      onLaunchBot: ({ index, botId }) => {
        if (index === 0) {
          return new Promise<void>((resolve) => {
            resolveStep0 = resolve;
          });
        }
        launched.push(botId);
      },
    });

    const rampPromise = fleet.ramp({ count: 3, staggerMs: 15 });
    await Promise.resolve();
    await Promise.resolve();

    const stopRes = await fleet.stopAll({ reason: "abort_during_step0" });
    expect(stopRes.status).toBe("stopped");

    resolveStep0?.();
    await rampPromise;
    await new Promise((r) => setTimeout(r, 60));

    expect(launched).toEqual([]);
    const snap = await fleet.getStatus();
    expect(snap.status).toBe("stopped");
    expect(snap.ramp.active).toBe(false);

    fleet.dispose();
  });

  test("/fleet/ramp, /fleet/canary, and /fleet/stop-all catch thrown errors without leaking internal details", async () => {
    const failingFleet: FleetController = {
      maxFleetSize: 10,
      getStatus: async () => {
        throw new Error("should not be called");
      },
      ramp: async () => {
        throw new Error("secret-db-password-leaked-in-ramp");
      },
      canary: async () => {
        throw new Error("secret-token-leaked-in-canary");
      },
      stopAll: async () => {
        throw new Error("secret-stack-leaked-in-stop-all");
      },
      dispose: () => {},
    };

    const api = createControlApi(
      {
        telemetry: createInMemoryTelemetry(),
        bus: { dispatch: async (cmd) => ({ ok: true, commandId: cmd.commandId }) },
        fleet: failingFleet,
      },
      { authToken: "fleet-err-tok", rateLimit: false },
    );

    const headers = {
      Authorization: "Bearer fleet-err-tok",
      "content-type": "application/json",
    };

    const rampRes = await api.handleHttp(
      new Request("http://localhost/fleet/ramp", {
        method: "POST",
        headers,
        body: JSON.stringify({ count: 2 }),
      }),
    );
    expect(rampRes.status).toBe(500);
    const rampBody = (await rampRes.json()) as { error: string };
    expect(rampBody.error).toBe("Fleet ramp failed");
    expect(JSON.stringify(rampBody)).not.toContain("secret-db-password-leaked-in-ramp");

    const canaryRes = await api.handleHttp(
      new Request("http://localhost/fleet/canary", {
        method: "POST",
        headers,
        body: JSON.stringify({ count: 1 }),
      }),
    );
    expect(canaryRes.status).toBe(500);
    const canaryBody = (await canaryRes.json()) as { error: string };
    expect(canaryBody.error).toBe("Fleet canary failed");
    expect(JSON.stringify(canaryBody)).not.toContain("secret-token-leaked-in-canary");

    const stopRes = await api.handleHttp(
      new Request("http://localhost/fleet/stop-all", {
        method: "POST",
        headers,
      }),
    );
    expect(stopRes.status).toBe(500);
    const stopBody = (await stopRes.json()) as { error: string };
    expect(stopBody.error).toBe("Fleet stop-all failed");
    expect(JSON.stringify(stopBody)).not.toContain("secret-stack-leaked-in-stop-all");
  });
});
