import { afterEach, describe, expect, test } from "bun:test";
import type { TelemetrySource } from "../../src/control/api.ts";
import { createHive, validateWorkerSnapshot, type HiveHandle } from "../../src/control/hive.ts";
import { TelemetryCollector } from "../../src/control/telemetry.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";

const activeHives: HiveHandle[] = [];

afterEach(() => {
  while (activeHives.length > 0) {
    activeHives.pop()?.stop(true);
  }
  delete process.env["CONTROL_CORS_ORIGINS"];
  delete process.env["CONTROL_WS_ALLOWED_ORIGINS"];
});

function waitForOpen(ws: WebSocket, timeoutMs = 2000): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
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

function nextWsMessage(
  ws: WebSocket,
  predicate?: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 2000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);

    const onMessage = (event: MessageEvent): void => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (!predicate || predicate(parsed)) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("error", onError);
        resolve(parsed);
      }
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

describe("Hive integration with fake worker", () => {
  test("validates worker_snapshot and upserts into hive.telemetry consistently", async () => {
    expect(validateWorkerSnapshot(null).ok).toBe(false);
    expect(validateWorkerSnapshot({ type: "other", bots: [] }).ok).toBe(false);
    expect(validateWorkerSnapshot({ type: "worker_snapshot", bots: "bad" }).ok).toBe(false);
    expect(
      validateWorkerSnapshot({
        type: "worker_snapshot",
        bots: [{ nick: "", phase: "online", attempts: 0 }],
      }).ok,
    ).toBe(false);
    expect(
      validateWorkerSnapshot({
        type: "worker_snapshot",
        bots: [{ nick: "BotA", phase: "online", attempts: -1 }],
      }).ok,
    ).toBe(false);

    const hive = createHive({
      server: {
        port: 0,
        authToken: "hive-secret",
        rateLimit: false,
      },
    });
    activeHives.push(hive);

    const badIngest = hive.ingestWorkerSnapshot({ type: "worker_snapshot", bots: [{}] });
    expect(badIngest.ok).toBe(false);
    expect(badIngest.upserted).toBe(0);

    // Pre-populate squad/health metadata to verify merge consistency across snapshots
    hive.telemetry.upsertBot({
      id: "BotA",
      nick: "BotA",
      state: "connecting",
      online: false,
      squad: "alpha",
      health: 20,
      updatedAt: Date.now() - 1000,
    });

    const ws = new WebSocket(`${hive.wsUrl}?token=hive-secret`);
    const welcomeP = nextWsMessage(ws, (m) => m["type"] === "welcome");
    await waitForOpen(ws);
    await welcomeP;

    const botUpdateP = nextWsMessage(
      ws,
      (m) => m["type"] === "bot_update" && m["botId"] === "BotA",
    );

    const ingested = hive.ingestWorkerSnapshot({
      type: "worker_snapshot",
      pid: 4321,
      bots: [
        { nick: "BotA", phase: "online", attempts: 1, proxy: "127.0.0.1:1080" },
        { nick: "BotB", phase: "backoff", attempts: 3, proxy: null },
      ],
    });

    expect(ingested.ok).toBe(true);
    expect(ingested.upserted).toBe(2);
    expect(ingested.online).toBe(1);
    expect(ingested.onlineNicks).toEqual(["BotA"]);

    const wsUpdate = await botUpdateP;
    expect(wsUpdate["type"]).toBe("bot_update");

    const headers = { Authorization: "Bearer hive-secret" };

    // GET /fleet reflects worker_snapshot
    const fleetRes = await fetch(`${hive.url}/fleet`, { headers });
    expect(fleetRes.status).toBe(200);
    const fleetBody = (await fleetRes.json()) as {
      ok: boolean;
      counts: { total: number; online: number; offline: number; byState: Record<string, number> };
    };
    expect(fleetBody.ok).toBe(true);
    expect(fleetBody.counts.total).toBe(2);
    expect(fleetBody.counts.online).toBe(1);
    expect(fleetBody.counts.offline).toBe(1);
    expect(fleetBody.counts.byState).toEqual({ online: 1, backoff: 1 });

    // GET /bots/:id is consistent and preserves squad/health across worker_snapshot updates
    const botARes = await fetch(`${hive.url}/bots/BotA`, { headers });
    expect(botARes.status).toBe(200);
    const botABody = (await botARes.json()) as {
      bot: {
        id: string;
        nick: string;
        state: string;
        online: boolean;
        squad?: string;
        health?: number;
        proxy?: string;
        metrics?: { attempts?: number; pid?: number };
      };
    };
    expect(botABody.bot.id).toBe("BotA");
    expect(botABody.bot.state).toBe("online");
    expect(botABody.bot.online).toBe(true);
    expect(botABody.bot.squad).toBe("alpha");
    expect(botABody.bot.health).toBe(20);
    expect(botABody.bot.proxy).toBe("127.0.0.1:1080");
    expect(botABody.bot.metrics?.attempts).toBe(1);
    expect(botABody.bot.metrics?.pid).toBe(4321);

    // Malformed / invalid / missing /bots/:id
    expect((await fetch(`${hive.url}/bots/%E0%A4%A`, { headers })).status).toBe(400);
    expect((await fetch(`${hive.url}/bots/%20`, { headers })).status).toBe(400);
    expect((await fetch(`${hive.url}/bots/MissingBot`, { headers })).status).toBe(404);

    ws.close();
  });

  test("command ack/correlation via /commands/:id and WS command_ack/command_error with fake worker", async () => {
    const hive = createHive({
      server: {
        port: 0,
        authToken: "cmd-secret",
        rateLimit: false,
      },
    });
    activeHives.push(hive);

    const receivedByA: DispatchedCommand[] = [];
    const receivedByB: DispatchedCommand[] = [];

    hive.registerBot("BotA", (cmd) => {
      receivedByA.push(cmd);
    });
    hive.registerBot("BotB", (cmd) => {
      receivedByB.push(cmd);
      if (cmd.type === "ATTACK") {
        throw new Error("target out of range");
      }
    });
    hive.registerSquad("alpha", ["BotA", "BotB"]);

    const headers = {
      Authorization: "Bearer cmd-secret",
      "content-type": "application/json",
    };

    const ws = new WebSocket(`${hive.wsUrl}?token=cmd-secret`);
    const welcomeP = nextWsMessage(ws, (m) => m["type"] === "welcome");
    await waitForOpen(ws);
    await welcomeP;

    // 1) HTTP POST /commands -> GET /commands/:id correlation
    const completedAP = nextWsMessage(
      ws,
      (m) => m["type"] === "command_completed" && m["botId"] === "BotA",
    );
    const failedBP = nextWsMessage(
      ws,
      (m) => m["type"] === "command_failed" && m["botId"] === "BotB",
    );

    const postRes = await fetch(`${hive.url}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "attack",
        squad: "alpha",
        payload: { targetId: "Enemy1", mode: "focus" },
      }),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as {
      ok: boolean;
      commandId: string;
      correlationId: string;
    };
    expect(postBody.ok).toBe(true);
    expect(typeof postBody.commandId).toBe("string");
    expect(typeof postBody.correlationId).toBe("string");
    expect(postBody.correlationId.length).toBeGreaterThan(0);

    const completedA = await completedAP;
    expect(completedA["commandId"]).toBe(postBody.commandId);
    expect(completedA["correlationId"]).toBe(postBody.correlationId);
    const failedB = await failedBP;
    expect(failedB["commandId"]).toBe(postBody.commandId);
    expect(failedB["correlationId"]).toBe(postBody.correlationId);
    expect(failedB["error"]).toBe("target out of range");

    const statusRes = await fetch(`${hive.url}/commands/${postBody.commandId}`, { headers });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      commandId: string;
      correlationId: string;
      correlation: {
        expected: number;
        completed: number;
        failed: number;
        pending: number;
        entries: Array<{ botId: string; status: string; error?: string }>;
      };
    };
    expect(statusBody.commandId).toBe(postBody.commandId);
    expect(statusBody.correlationId).toBe(postBody.correlationId);
    expect(statusBody.correlation.expected).toBe(2);
    expect(statusBody.correlation.completed).toBe(1);
    expect(statusBody.correlation.failed).toBe(1);
    expect(statusBody.correlation.pending).toBe(0);

    expect((await fetch(`${hive.url}/commands/${postBody.correlationId}`, { headers })).status).toBe(200);
    expect((await fetch(`${hive.url}/commands/missing-id`, { headers })).status).toBe(404);
    expect((await fetch(`${hive.url}/commands/%E0%A4%A`, { headers })).status).toBe(400);

    // 2) WS valid command -> command_ack with requestId + commandId + correlationId
    const ackP = nextWsMessage(
      ws,
      (m) => m["type"] === "command_ack" && m["requestId"] === "req-ok",
    );
    ws.send(
      JSON.stringify({
        type: "command",
        requestId: "req-ok",
        command: {
          type: "follow",
          botId: "BotA",
          payload: { leaderId: "Commander" },
        },
      }),
    );
    const ack = await ackP;
    expect(ack["ok"]).toBe(true);
    expect(typeof ack["commandId"]).toBe("string");
    expect(typeof ack["correlationId"]).toBe("string");

    // 3) WS adapter rejection (missing target) -> command_error (not command_ack)
    const errP = nextWsMessage(
      ws,
      (m) => m["type"] === "command_error" && m["requestId"] === "req-bad",
    );
    ws.send(
      JSON.stringify({
        type: "command",
        requestId: "req-bad",
        command: {
          type: "follow",
          payload: { leaderId: "Commander" },
        },
      }),
    );
    const errMsg = await errP;
    expect(errMsg["type"]).toBe("command_error");
    expect(typeof errMsg["error"]).toBe("string");

    expect(receivedByA.map((c) => c.type)).toEqual(["ATTACK", "FOLLOW"]);
    expect(receivedByB.map((c) => c.type)).toEqual(["ATTACK"]);

    ws.close();
  });

  test("enforces WS auth/origin and configurable CORS", async () => {
    process.env["CONTROL_CORS_ORIGINS"] = "https://panel.example.com";
    process.env["CONTROL_WS_ALLOWED_ORIGINS"] = "https://panel.example.com";

    const hive = createHive({
      server: {
        port: 0,
        authToken: "origin-secret",
        rateLimit: false,
      },
    });
    activeHives.push(hive);

    // CORS allows configured origin and omits disallowed origin
    const allowedCors = await fetch(`${hive.url}/health`, {
      headers: { Origin: "https://panel.example.com" },
    });
    expect(allowedCors.status).toBe(200);
    expect(allowedCors.headers.get("access-control-allow-origin")).toBe("https://panel.example.com");
    expect(allowedCors.headers.get("vary")).toBe("Origin");

    const blockedCors = await fetch(`${hive.url}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(blockedCors.status).toBe(200);
    expect(blockedCors.headers.get("access-control-allow-origin")).toBeNull();

    // WS auth: 401 without token
    const unauthWs = await fetch(`${hive.url}/ws`, {
      headers: { Origin: "https://panel.example.com" },
    });
    expect(unauthWs.status).toBe(401);

    // WS origin: 403 on disallowed origin even with token
    const badOriginWs = await fetch(`${hive.url}/ws?token=origin-secret`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(badOriginWs.status).toBe(403);

    // WS allowed origin + valid token connects
    const ws = new WebSocket(`${hive.wsUrl}?token=origin-secret`, {
      headers: { Origin: "https://panel.example.com" },
    } as unknown as string[]);
    const welcomeP = nextWsMessage(ws, (m) => m["type"] === "welcome");
    await waitForOpen(ws);
    const welcome = await welcomeP;
    expect(welcome["type"]).toBe("welcome");
    ws.close();
  });

  test("createHive wires onLaunchBot and onStopAll to fleet ramp, canary, and stop-all", async () => {
    const launched: Array<{ index: number; botId: string; mode: "ramp" | "canary" }> = [];
    const stoppedReasons: Array<string | undefined> = [];
    const receivedStopByBot = new Map<string, DispatchedCommand[]>();

    let hive!: HiveHandle;
    hive = createHive({
      server: {
        port: 0,
        authToken: "fleet-secret",
        rateLimit: false,
      },
      onLaunchBot: ({ index, botId, mode }) => {
        launched.push({ index, botId, mode });
        hive.registerBot(botId, (cmd) => {
          if (cmd.type === "STOP") {
            const list = receivedStopByBot.get(botId) ?? [];
            list.push(cmd);
            receivedStopByBot.set(botId, list);
          }
        });
        hive.ingestWorkerSnapshot({
          type: "worker_snapshot",
          bots: [{ nick: botId, phase: "online", attempts: 0 }],
        });
      },
      onStopAll: ({ reason }) => {
        stoppedReasons.push(reason);
      },
    });
    activeHives.push(hive);

    const headers = {
      Authorization: "Bearer fleet-secret",
      "content-type": "application/json",
    };

    // Canary launches 2 bots via onLaunchBot
    const canaryRes = await fetch(`${hive.url}/fleet/canary`, {
      method: "POST",
      headers,
      body: JSON.stringify({ count: 2, staggerMs: 0 }),
    });
    expect(canaryRes.status).toBe(200);
    expect(launched).toHaveLength(2);
    expect(launched.map((l) => l.mode)).toEqual(["canary", "canary"]);

    // Ramp launches 2 more bots with stagger, then stop-all cancels & calls onStopAll
    const rampRes = await fetch(`${hive.url}/fleet/ramp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ count: 3, staggerMs: 50 }),
    });
    expect(rampRes.status).toBe(200);
    expect(launched.length).toBeGreaterThanOrEqual(3);
    expect(launched[2]?.mode).toBe("ramp");

    const stopRes = await fetch(`${hive.url}/fleet/stop-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "operator_abort" }),
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as {
      ok: boolean;
      status: string;
      cancelledRamp: boolean;
      acceptedBy?: string[];
    };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.status).toBe("stopped");
    expect(stopBody.cancelledRamp).toBe(true);
    expect(stoppedReasons).toEqual(["operator_abort"]);

    // Wait briefly for ControlBus microtask dispatch + confirm cancelled ramp stopped launching
    const launchedAtStop = launched.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(launched).toHaveLength(launchedAtStop);
    expect((receivedStopByBot.get(launched[0]!.botId) ?? [])[0]?.type).toBe("STOP");
  });

  test("createHive uses TelemetryCollector as TelemetrySource and exposes squad/prometheus metrics", () => {
    const hive = createHive({
      server: { port: 0, authToken: "collector-secret", rateLimit: false },
    });
    activeHives.push(hive);

    expect(hive.telemetry).toBeInstanceOf(TelemetryCollector);
    const source: TelemetrySource = hive.telemetry;
    expect(typeof source.listBots).toBe("function");
    expect(typeof source.getBot).toBe("function");

    const res = hive.ingestWorkerSnapshot({
      type: "worker_snapshot",
      pid: 99,
      bots: [
        { nick: "Bot1", phase: "online", attempts: 0, squad: "alpha", health: 18, ping: 25 },
        { nick: "Bot2", phase: "backoff", attempts: 2, squad: "alpha", health: 20 },
      ],
    });
    expect(res.ok).toBe(true);

    const squad = hive.telemetry.getSquadMetrics("alpha");
    expect(squad?.botCount).toBe(2);
    expect(squad?.onlineCount).toBe(1);
    expect(squad?.avgHealth).toBe(19);
    expect(squad?.avgLatencyMs).toBe(25);

    const prom = hive.telemetry.toPrometheus();
    expect(prom).toContain('mush_bot_squad_bots{squad="alpha"} 2');
    expect(prom).toContain('mush_bot_latency_ms{bot="Bot1",squad="alpha"} 25');
  });
});
