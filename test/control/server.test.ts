import { afterEach, describe, expect, test } from "bun:test";
import {
  createControlApi,
  isRequestAuthorized,
  type CommandBus,
  type ControlCommand,
  type RequestLogEntry,
} from "../../src/control/api.ts";
import {
  createInMemoryTelemetry,
  resolveAuthTokenFromEnv,
  startControlServer,
  type ControlServerHandle,
} from "../../src/control/server.ts";

const activeServers: ControlServerHandle[] = [];

afterEach(() => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    srv?.stop(true);
  }
  delete process.env["CONTROL_API_TOKEN"];
  delete process.env["CONTROL_CORS_ORIGINS"];
  delete process.env["CONTROL_WS_ALLOWED_ORIGINS"];
  delete process.env["CONTROL_RATE_LIMIT_MAX"];
  delete process.env["CONTROL_RATE_LIMIT_WINDOW_MS"];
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

function recordingBus(dispatched: ControlCommand[]): CommandBus {
  return {
    dispatch(command) {
      dispatched.push(command);
      return { ok: true, commandId: command.commandId };
    },
  };
}

describe("Control Plane HTTP + WebSocket server", () => {
  test("reads auth token from CONTROL_API_TOKEN env and enforces 401 on protected routes", async () => {
    process.env["CONTROL_API_TOKEN"] = "secret-env-token";
    expect(resolveAuthTokenFromEnv()).toBe("secret-env-token");

    const telemetry = createInMemoryTelemetry([
      { id: "bot-1", nick: "Mush01", state: "idle", online: true, squad: "alpha", updatedAt: 1000 },
      { id: "bot-2", nick: "Mush02", state: "follow", online: false, squad: "beta", updatedAt: 1000 },
    ]);

    const srv = startControlServer({ port: 0, telemetry });
    activeServers.push(srv);

    // /health is accessible without auth
    const healthRes = await fetch(`${srv.url}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health["ok"]).toBe(true);
    expect(health["botsTotal"]).toBe(2);
    expect(health["botsOnline"]).toBe(1);

    // Protected endpoints reject missing or invalid token
    const unauthBots = await fetch(`${srv.url}/bots`);
    expect(unauthBots.status).toBe(401);

    const wrongTokenBots = await fetch(`${srv.url}/bots`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongTokenBots.status).toBe(401);

    // Valid token succeeds
    const authHeaders = { Authorization: "Bearer secret-env-token" };
    const botsRes = await fetch(`${srv.url}/bots?online=true`, { headers: authHeaders });
    expect(botsRes.status).toBe(200);
    const botsBody = (await botsRes.json()) as { bots: Array<{ id: string }>; count: number };
    expect(botsBody.count).toBe(1);
    expect(botsBody.bots[0]?.id).toBe("bot-1");

    // /bots/:id found and 404
    const bot1Res = await fetch(`${srv.url}/bots/bot-1`, { headers: authHeaders });
    expect(bot1Res.status).toBe(200);
    const bot1Body = (await bot1Res.json()) as { bot: { id: string; nick: string } };
    expect(bot1Body.bot.nick).toBe("Mush01");

    const missingBotRes = await fetch(`${srv.url}/bots/non-existent`, { headers: authHeaders });
    expect(missingBotRes.status).toBe(404);
  });

  test("POST /commands validates input, dispatches to Comandante bus, and broadcasts to WS", async () => {
    const dispatched: ControlCommand[] = [];
    const bus = recordingBus(dispatched);

    const telemetry = createInMemoryTelemetry([
      { id: "bot-1", state: "idle", online: true, updatedAt: Date.now() },
    ]);

    const srv = startControlServer({
      port: 0,
      authToken: "tok-123",
      telemetry,
      bus,
    });
    activeServers.push(srv);

    // Invalid JSON -> 400
    const badJsonRes = await fetch(`${srv.url}/commands`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-123",
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);

    // Unknown command -> 400
    const unknownCmdRes = await fetch(`${srv.url}/commands`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-123",
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "nuke_server" }),
    });
    expect(unknownCmdRes.status).toBe(400);

    // Connect WS client to observe broadcast
    const ws = new WebSocket(`${srv.wsUrl}?token=tok-123`);
    const welcomePromise = nextWsMessage(ws);
    await waitForOpen(ws);
    const welcome = await welcomePromise;
    expect(welcome["type"]).toBe("welcome");

    const broadcastPromise = nextWsMessage(ws);

    // Valid command -> 200 + broadcast
    const cmdRes = await fetch(`${srv.url}/commands`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-123",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "follow",
        botId: "bot-1",
        payload: { leader: "Commander" },
      }),
    });
    expect(cmdRes.status).toBe(200);
    const cmdBody = (await cmdRes.json()) as { ok: boolean; command: ControlCommand };
    expect(cmdBody.ok).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.type).toBe("follow");
    expect(dispatched[0]?.botId).toBe("bot-1");

    const broadcasted = await broadcastPromise;
    expect(broadcasted["type"]).toBe("command_dispatched");
    ws.close();
  });

  test("WS /ws rejects unauthorized, supports ping/command, and broadcasts telemetry updates", async () => {
    const dispatched: ControlCommand[] = [];
    const bus = recordingBus(dispatched);
    const telemetry = createInMemoryTelemetry();

    const srv = startControlServer({
      port: 0,
      authToken: "ws-secret",
      telemetry,
      bus,
    });
    activeServers.push(srv);

    // Unauthorized HTTP upgrade check via fetch
    const unauthUpgrade = await fetch(`${srv.url}/ws`);
    expect(unauthUpgrade.status).toBe(401);

    const ws1 = new WebSocket(`${srv.wsUrl}?token=ws-secret`);
    const ws1Welcome = nextWsMessage(ws1);
    await waitForOpen(ws1);
    expect((await ws1Welcome)["type"]).toBe("welcome");

    const ws2 = new WebSocket(`${srv.wsUrl}?token=ws-secret`);
    const ws2Welcome = nextWsMessage(ws2);
    await waitForOpen(ws2);
    expect((await ws2Welcome)["type"]).toBe("welcome");

    // Ping / Pong
    const pongPromise = nextWsMessage(ws1);
    ws1.send(JSON.stringify({ type: "ping", requestId: "p-1" }));
    const pong = await pongPromise;
    expect(pong["type"]).toBe("pong");
    expect(pong["requestId"]).toBe("p-1");

    // Telemetry update broadcast to both clients
    const ws1Update = nextWsMessage(ws1);
    const ws2Update = nextWsMessage(ws2);
    telemetry.upsertBot({
      id: "bot-7",
      nick: "Mush07",
      state: "engage",
      online: true,
      health: 18,
      updatedAt: Date.now(),
    });
    expect((await ws1Update)["type"]).toBe("bot_update");
    expect((await ws2Update)["type"]).toBe("bot_update");

    // Command over WS -> ack to sender + broadcast to peer
    const ws1Ack = nextWsMessage(ws1);
    const ws2Broadcast = nextWsMessage(ws2);
    ws1.send(
      JSON.stringify({
        type: "command",
        requestId: "cmd-req-1",
        command: { type: "stop", all: true },
      }),
    );

    const ackMsg = await ws1Ack;
    const peerMsg = await ws2Broadcast;
    // ws1 is also subscribed to "fleet", so it receives either command_dispatched or command_ack first
    const typesSeen = new Set([ackMsg["type"]]);
    if (ackMsg["type"] !== "command_ack") {
      const second = await nextWsMessage(ws1);
      typesSeen.add(second["type"]);
    }
    expect(typesSeen.has("command_ack")).toBe(true);
    expect(peerMsg["type"]).toBe("command_dispatched");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.type).toBe("stop");
    expect(dispatched[0]?.all).toBe(true);

    // Invalid command over WS -> command_error
    const errPromise = nextWsMessage(ws1);
    ws1.send(JSON.stringify({ type: "command", requestId: "bad-1", command: { type: "say" } }));
    const errMsg = await errPromise;
    expect(errMsg["type"]).toBe("command_error");
    expect(errMsg["requestId"]).toBe("bad-1");

    ws1.close();
    ws2.close();
  });

  test("WS Origin validation blocks disallowed origins with 403", async () => {
    process.env["CONTROL_WS_ALLOWED_ORIGINS"] = "https://panel.example.com";
    const srv = startControlServer({
      port: 0,
      authToken: "tok-origin",
      telemetry: createInMemoryTelemetry(),
    });
    activeServers.push(srv);

    const evilRes = await fetch(`${srv.url}/ws?token=tok-origin`, {
      headers: {
        Origin: "https://evil.example.com",
        Connection: "Upgrade",
        Upgrade: "websocket",
      },
    });
    expect(evilRes.status).toBe(403);

    // Non-matching origin on default same-origin policy also blocked
    delete process.env["CONTROL_WS_ALLOWED_ORIGINS"];
    const srvDefault = startControlServer({
      port: 0,
      authToken: "tok-origin",
      telemetry: createInMemoryTelemetry(),
    });
    activeServers.push(srvDefault);

    const crossSiteRes = await fetch(`${srvDefault.url}/ws?token=tok-origin`, {
      headers: { Origin: "https://attacker.tld" },
    });
    expect(crossSiteRes.status).toBe(403);

    // Same-origin / localhost allowed
    const localRes = await fetch(`${srvDefault.url}/ws`, {
      headers: { Origin: srvDefault.url },
    });
    // Authorized is checked after Origin -> 401 proves Origin passed
    expect(localRes.status).toBe(401);
  });

  test("CORS is configurable via CONTROL_CORS_ORIGINS env", async () => {
    process.env["CONTROL_CORS_ORIGINS"] = "https://panel.example.com, http://localhost:5173";
    const srv = startControlServer({
      port: 0,
      authToken: "tok-cors",
      telemetry: createInMemoryTelemetry(),
    });
    activeServers.push(srv);

    const allowedRes = await fetch(`${srv.url}/health`, {
      headers: { Origin: "https://panel.example.com" },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get("access-control-allow-origin")).toBe("https://panel.example.com");
    expect(allowedRes.headers.get("vary")).toBe("Origin");

    const disallowedRes = await fetch(`${srv.url}/health`, {
      headers: { Origin: "https://other.example.com" },
    });
    expect(disallowedRes.status).toBe(200);
    expect(disallowedRes.headers.get("access-control-allow-origin")).toBeNull();

    const preflightRes = await fetch(`${srv.url}/commands`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  test("IP rate limiter returns 429 with Retry-After and exempts /health", async () => {
    process.env["CONTROL_RATE_LIMIT_MAX"] = "2";
    process.env["CONTROL_RATE_LIMIT_WINDOW_MS"] = "10000";

    const srv = startControlServer({
      port: 0,
      authToken: "tok-rl",
      telemetry: createInMemoryTelemetry(),
    });
    activeServers.push(srv);

    const headers = { Authorization: "Bearer tok-rl" };
    const r1 = await fetch(`${srv.url}/bots`, { headers });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-ratelimit-limit")).toBe("2");
    expect(r1.headers.get("x-ratelimit-remaining")).toBe("1");

    const r2 = await fetch(`${srv.url}/bots`, { headers });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-ratelimit-remaining")).toBe("0");

    const r3 = await fetch(`${srv.url}/bots`, { headers });
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBeTruthy();

    // /health remains accessible
    const health = await fetch(`${srv.url}/health`);
    expect(health.status).toBe(200);
  });

  test("request logger records HTTP and WS requests without leaking query tokens", async () => {
    const logs: RequestLogEntry[] = [];
    const srv = startControlServer({
      port: 0,
      authToken: "secret-log-tok",
      telemetry: createInMemoryTelemetry(),
      logger: (entry) => logs.push(entry),
    });
    activeServers.push(srv);

    await fetch(`${srv.url}/bots`, {
      headers: { Authorization: "Bearer secret-log-tok" },
    });

    const ws = new WebSocket(`${srv.wsUrl}?token=secret-log-tok`);
    await waitForOpen(ws);
    ws.close();

    expect(logs.length).toBeGreaterThanOrEqual(2);
    const httpLog = logs.find((l) => l.method === "GET" && l.path === "/bots");
    expect(httpLog).toBeDefined();
    expect(httpLog?.status).toBe(200);
    expect(httpLog?.durationMs).toBeGreaterThanOrEqual(0);
    expect(httpLog?.ip).toBeTruthy();

    const wsLog = logs.find((l) => l.method === "WS" && l.path === "/ws");
    expect(wsLog).toBeDefined();
    expect(wsLog?.status).toBe(101);
    expect(wsLog?.clientId).toBeTruthy();
    expect(JSON.stringify(logs)).not.toContain("secret-log-tok");
  });

  test("isRequestAuthorized fails closed when expectedToken is missing unless allowUnauthenticated is true", async () => {
    const req = new Request("http://localhost/bots");
    expect(isRequestAuthorized(req, undefined)).toBe(false);
    expect(isRequestAuthorized(req, "")).toBe(false);
    expect(isRequestAuthorized(req, "   ")).toBe(false);
    expect(isRequestAuthorized(req, undefined, { allowUnauthenticated: false })).toBe(false);
    expect(isRequestAuthorized(req, undefined, { allowUnauthenticated: true })).toBe(true);

    const api = createControlApi(
      {
        telemetry: createInMemoryTelemetry(),
        bus: { dispatch: () => ({ ok: true, commandId: "cmd-1" }) },
      },
      { rateLimit: false },
    );
    const unauthRes = await api.handleHttp(new Request("http://localhost/bots"));
    expect(unauthRes.status).toBe(401);
  });

  test("dispatchAndBroadcast does not emit command_dispatched when bus.dispatch returns ok: false", async () => {
    const broadcasts: Array<{ topic: string; message: unknown }> = [];
    const api = createControlApi(
      {
        telemetry: createInMemoryTelemetry(),
        bus: {
          dispatch: (cmd) => ({
            ok: false,
            commandId: cmd.commandId,
            error: "bot offline",
          }),
        },
        broadcast: (topic, message) => {
          broadcasts.push({ topic, message });
        },
      },
      { authToken: "tok-fail", rateLimit: false },
    );

    const res = await api.handleHttp(
      new Request("http://localhost/commands", {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-fail",
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "stop", all: true }),
      }),
    );

    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean; result: { ok: boolean; error?: string } };
    expect(body.ok).toBe(false);
    expect(body.result.ok).toBe(false);
    expect(broadcasts).toHaveLength(0);
  });
});
