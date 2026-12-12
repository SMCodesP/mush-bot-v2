/**
 * E2E do control plane (Wave 6): Hive real (`createHive`) com 50 bots fake
 * injetados pela telemetria (`worker_snapshot`), painel/WS reais, `/fleet/ramp`,
 * `/fleet/canary`, `/fleet/stop-all`, `command_ack` e reconexão do WS/painel.
 *
 * Só a API pública de `src/control/` é usada — nenhum mock de HTTP/WS e nenhuma
 * alteração em `src/control/`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { BotSnapshot } from "../../src/control/api.ts";
import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";
import { createDashboardHarness, type DashboardHarness } from "../dashboard/dom-harness.ts";

const TOKEN = "wave6-control-token";
const BOT_COUNT = 50;
const OFFLINE_EVERY = 10; // mush-10, mush-20, ... começam em backoff

const hives: HiveHandle[] = [];
const dashboards: DashboardHarness[] = [];

afterEach(() => {
  while (dashboards.length > 0) dashboards.pop()?.destroy();
  while (hives.length > 0) hives.pop()?.stop(true);
});

type Json = Record<string, unknown>;

interface LaunchRecord {
  index: number;
  botId: string;
  mode: "ramp" | "canary";
}

interface FleetFixture {
  hive: HiveHandle;
  ids: string[];
  launched: LaunchRecord[];
  received: Map<string, DispatchedCommand[]>;
}

function botIds(): string[] {
  return Array.from({ length: BOT_COUNT }, (_, i) => `mush-${String(i + 1).padStart(2, "0")}`);
}

/** Espelha o worker: aplica o comando no estado da telemetria do Hive. */
function applyCommand(hive: HiveHandle, command: DispatchedCommand): void {
  const current = hive.telemetry.getBot(command.botId) as BotSnapshot | undefined;
  const payload = command.payload as Record<string, unknown>;

  let state = current?.state ?? "idle";
  let target = current?.target ?? null;

  switch (command.type) {
    case "FOLLOW":
      state = "follow";
      target = typeof payload["leaderId"] === "string" ? payload["leaderId"] : null;
      break;
    case "ATTACK":
      state = "engage";
      target = typeof payload["targetId"] === "string" ? payload["targetId"] : null;
      break;
    case "STOP":
      state = "idle";
      target = null;
      break;
    case "REGROUP":
      state = "regroup";
      break;
    default:
      break;
  }

  hive.telemetry.upsertBot({
    id: command.botId,
    nick: current?.nick ?? command.botId,
    state,
    online: state !== "offline",
    updatedAt: Date.now(),
    ...(current?.health !== undefined ? { health: current.health } : {}),
    ...(current?.ping !== undefined ? { ping: current.ping } : {}),
    ...(current?.proxy !== undefined ? { proxy: current.proxy } : {}),
    ...(current?.squad !== undefined ? { squad: current.squad } : {}),
    target,
  });
}

/** Sobe um Hive real, injeta 50 bots pela telemetria e registra handlers 1:1. */
function startFleetHive(): FleetFixture {
  const launched: LaunchRecord[] = [];
  const received = new Map<string, DispatchedCommand[]>();
  let hive!: HiveHandle;

  hive = createHive({
    server: {
      port: 0,
      hostname: "127.0.0.1",
      authToken: TOKEN,
      rateLimit: false,
    },
    onLaunchBot: ({ index, botId, mode }) => {
      launched.push({ index, botId, mode });
      // "Sobe" o bot: a próxima leitura da telemetria já o vê online.
      hive.ingestWorkerSnapshot({
        type: "worker_snapshot",
        bots: [{ nick: botId, phase: "online", attempts: 0 }],
      });
    },
  });

  const ids = botIds();
  for (const id of ids) {
    hive.registerBot(id, (command) => {
      const list = received.get(id) ?? [];
      list.push(command);
      received.set(id, list);
      applyCommand(hive, command);
    });
  }

  // Ingestão única via telemetria: 50 bots, 5 em backoff no início.
  const ingested = hive.ingestWorkerSnapshot({
    type: "worker_snapshot",
    pid: 9900,
    bots: ids.map((nick, i) => ({
      nick,
      phase: (i + 1) % OFFLINE_EVERY === 0 ? "backoff" : "online",
      attempts: 0,
      health: 20,
      ping: 40 + i,
      squad: i % 2 === 0 ? "alpha" : "beta",
      proxy: `10.6.0.${i + 1}:1080`,
    })),
  });
  if (!ingested.ok) {
    throw new Error(`ingestão inicial falhou: ${ingested.error ?? "erro desconhecido"}`);
  }

  hives.push(hive);
  return { hive, ids, launched, received };
}

function authHeaders(json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${TOKEN}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function openSocket(url: string, timeoutMs = 3000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      reject(new Error(`timeout abrindo ${url}`));
    }, timeoutMs);

    socket.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`erro abrindo ${url}`));
    });
  });
}

function waitForClose(socket: WebSocket, timeoutMs = 3000): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout aguardando close do WS")), timeoutMs);
    socket.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

interface Inbox {
  messages: Json[];
  next(predicate: (message: Json) => boolean, timeoutMs?: number): Promise<Json>;
}

function inbox(socket: WebSocket): Inbox {
  const messages: Json[] = [];
  const listeners = new Set<(message: Json) => void>();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as Json;
    messages.push(message);
    for (const listener of [...listeners]) listener(message);
  });

  return {
    messages,
    next(predicate, timeoutMs = 4000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(
            new Error(
              `timeout aguardando mensagem; recebidas: ${messages
                .map((m) => String(m["type"]))
                .join(", ")}`,
            ),
          );
        }, timeoutMs);

        const listener = (message: Json): void => {
          if (!predicate(message)) return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve(message);
        };

        listeners.add(listener);
      });
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = "condição",
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timeout esperando ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function welcomeBots(message: Json): BotSnapshot[] {
  return message["bots"] as BotSnapshot[];
}

describe("E2E control plane: 50 bots, WS/painel e reconexão", () => {
  test(
    "telemetria injeta 50 bots; welcome, dashboard real e reconexão entregam a frota",
    async () => {
      const { hive, ids } = startFleetHive();

      const health = (await (await fetch(`${hive.url}/health`)).json()) as Json;
      expect(health["ok"]).toBe(true);
      expect(health["botsTotal"]).toBe(50);
      expect(health["botsOnline"]).toBe(45);

      // Fail-closed continua valendo com a frota cheia.
      expect((await fetch(`${hive.url}/bots`)).status).toBe(401);
      const botsRes = await fetch(`${hive.url}/bots`, { headers: authHeaders() });
      expect(botsRes.status).toBe(200);
      const botsBody = (await botsRes.json()) as { bots: BotSnapshot[]; count: number };
      expect(botsBody.count).toBe(50);
      expect(new Set(botsBody.bots.map((b) => b.id))).toEqual(new Set(ids));

      // Dashboard estático servido pelo próprio Hive.
      const indexRes = await fetch(`${hive.url}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain("Mush");
      const appRes = await fetch(`${hive.url}/app.js`);
      expect(appRes.status).toBe(200);
      expect(await appRes.text()).toContain("WebSocket");

      // Cliente WS (mesmo contrato do painel): welcome com 50 bots.
      const firstSocket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
      const firstBox = inbox(firstSocket);
      const firstWelcome = await firstBox.next((m) => m["type"] === "welcome");
      expect(welcomeBots(firstWelcome)).toHaveLength(50);
      expect(typeof firstWelcome["clientId"]).toBe("string");

      // Reconexão manual: fecha e abre de novo; o novo welcome reconcilia tudo.
      firstSocket.close();
      await waitForClose(firstSocket);
      const secondSocket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
      const secondBox = inbox(secondSocket);
      const secondWelcome = await secondBox.next((m) => m["type"] === "welcome");
      expect(welcomeBots(secondWelcome)).toHaveLength(50);
      secondSocket.send(JSON.stringify({ type: "snapshot", requestId: "snap-reconnect" }));
      const snapshot = await secondBox.next(
        (m) => m["type"] === "fleet_snapshot" && m["requestId"] === "snap-reconnect",
      );
      expect(snapshot["bots"] as BotSnapshot[]).toHaveLength(50);
      secondSocket.close();

      // Painel real (apps/dashboard) conectado ao Hive real.
      const dashboard = createDashboardHarness({
        host: `127.0.0.1:${hive.port}`,
        token: TOKEN,
      });
      dashboards.push(dashboard);
      await dashboard.waitFor(() => dashboard.connState() === "online", 6000, "painel online");
      await dashboard.waitFor(() => dashboard.cards().length === 50, 8000, "50 cards");

      // Derruba o socket do painel e espera o reconnect automático reconciliar.
      const socketsBefore = dashboard.sockets.length;
      dashboard.sockets[0]?.close();
      await dashboard.waitFor(
        () => dashboard.sockets.length > socketsBefore,
        8000,
        "novo socket do painel",
      );
      await dashboard.waitFor(
        () => dashboard.connState() === "online",
        8000,
        "painel online após reconexão",
      );
      await dashboard.waitFor(() => dashboard.cards().length === 50, 5000, "frota reconciliada");
      expect(dashboard.card("mush-01")).toBeDefined();
      expect(dashboard.card("mush-50")).toBeDefined();
    },
    20000,
  );
});

describe("E2E control plane: /fleet ramp, canary e stop-all", () => {
  test(
    "canary e ramp sobem a frota de 50 e stop-all cancela o ramp em curso",
    async () => {
      const { hive, ids, launched, received } = startFleetHive();

      // Estado inicial vindo da telemetria: 45 online, 5 em backoff.
      const initial = (await (
        await fetch(`${hive.url}/fleet`, { headers: authHeaders() })
      ).json()) as Json;
      expect(initial["status"]).toBe("idle");
      const initialCounts = initial["counts"] as Json;
      expect(initialCounts["total"]).toBe(50);
      expect(initialCounts["online"]).toBe(45);
      expect(initialCounts["offline"]).toBe(5);

      // Canary: todos os 50, sem stagger.
      const canaryRes = await fetch(`${hive.url}/fleet/canary`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ count: 50, staggerMs: 0 }),
      });
      expect(canaryRes.status).toBe(200);
      const canary = (await canaryRes.json()) as Json;
      expect(canary["ok"]).toBe(true);
      expect(canary["status"]).toBe("canary");
      expect(canary["launchedCount"]).toBe(50);
      expect((canary["botIds"] as string[]).length).toBe(50);
      expect(typeof canary["completedAt"]).toBe("number");
      expect(launched.filter((l) => l.mode === "canary")).toHaveLength(50);

      const afterCanary = (await (
        await fetch(`${hive.url}/fleet`, { headers: authHeaders() })
      ).json()) as Json;
      expect((afterCanary["canary"] as Json)["active"]).toBe(false);
      expect((afterCanary["canary"] as Json)["launchedCount"]).toBe(50);
      const afterCanaryCounts = afterCanary["counts"] as Json;
      expect(afterCanaryCounts["launched"]).toBe(50);
      expect(afterCanaryCounts["online"]).toBe(50);

      // Ramp completo: a frota inteira é relançada e o status vira "running".
      const rampRes = await fetch(`${hive.url}/fleet/ramp`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ count: 50, staggerMs: 0 }),
      });
      expect(rampRes.status).toBe(200);
      const ramp = (await rampRes.json()) as Json;
      expect(ramp["status"]).toBe("running");
      expect(ramp["launchedCount"]).toBe(50);
      expect(typeof ramp["completedAt"]).toBe("number");

      const afterRamp = (await (
        await fetch(`${hive.url}/fleet`, { headers: authHeaders() })
      ).json()) as Json;
      expect(afterRamp["status"]).toBe("running");
      expect((afterRamp["counts"] as Json)["launched"]).toBe(50);

      // Ramp com stagger + stop-all imediato: cancela sem lançar o restante.
      const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
      const box = inbox(socket);
      await box.next((m) => m["type"] === "welcome");

      const beforeStaggered = launched.length;
      const startedP = box.next(
        (m) => m["type"] === "fleet_ramp_started" && m["count"] === 50,
      );
      const staggeredRes = await fetch(`${hive.url}/fleet/ramp`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ count: 50, staggerMs: 25 }),
      });
      expect(staggeredRes.status).toBe(200);
      const staggered = (await staggeredRes.json()) as Json;
      expect(staggered["status"]).toBe("ramping");
      expect(staggered["launchedCount"]).toBe(1);
      await startedP;

      const stopEventP = box.next((m) => m["type"] === "fleet_stop_all");
      const stopRes = await fetch(`${hive.url}/fleet/stop-all`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ reason: "wave6_abort" }),
      });
      expect(stopRes.status).toBe(200);
      const stop = (await stopRes.json()) as Json;
      expect(stop["ok"]).toBe(true);
      expect(stop["status"]).toBe("stopped");
      expect(stop["cancelledRamp"]).toBe(true);
      expect(stop["cancelledCanary"]).toBe(false);
      expect((stop["acceptedBy"] as string[]).sort()).toEqual([...ids].sort());

      const stopEvent = await stopEventP;
      expect(stopEvent["type"]).toBe("fleet_stop_all");
      expect(stopEvent["reason"]).toBe("wave6_abort");
      expect(stopEvent["cancelledRamp"]).toBe(true);

      // STOP entregue a cada um dos 50 handlers registrados.
      await waitFor(
        () =>
          [...received.values()].filter((commands) =>
            commands.some((c) => c.type === "STOP"),
          ).length === 50,
        4000,
        "STOP nos 50 bots",
      );
      for (const id of ids) {
        const stopCmd = received.get(id)?.find((c) => c.type === "STOP");
        expect(stopCmd?.payload).toEqual({ reason: "wave6_abort" });
      }

      // Nenhum timer de stagger sobrevive ao stop-all.
      const launchedAtStop = launched.length;
      expect(launchedAtStop - beforeStaggered).toBeLessThanOrEqual(1);
      await sleep(120);
      expect(launched.length).toBe(launchedAtStop);

      const finalStatus = (await (
        await fetch(`${hive.url}/fleet`, { headers: authHeaders() })
      ).json()) as Json;
      expect(finalStatus["status"]).toBe("stopped");
      expect((finalStatus["counts"] as Json)["target"]).toBe(0);
      const lastStopAll = finalStatus["lastStopAll"] as Json;
      expect(lastStopAll["reason"]).toBe("wave6_abort");
      expect(typeof lastStopAll["commandId"]).toBe("string");

      socket.close();
    },
    20000,
  );
});

describe("E2E control plane: command_ack e correlação via WS", () => {
  test(
    "comando WS devolve command_ack, conclui no barramento e atualiza a telemetria",
    async () => {
      const { hive, received } = startFleetHive();

      const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
      const box = inbox(socket);
      await box.next((m) => m["type"] === "welcome");

      const ackP = box.next(
        (m) => m["type"] === "command_ack" && m["requestId"] === "req-follow-01",
      );
      const completedP = box.next(
        (m) => m["type"] === "command_completed" && m["botId"] === "mush-01",
      );

      socket.send(
        JSON.stringify({
          type: "command",
          requestId: "req-follow-01",
          command: {
            type: "follow",
            botId: "mush-01",
            payload: { leaderId: "Commander" },
          },
        }),
      );

      const ack = await ackP;
      expect(ack["ok"]).toBe(true);
      expect(ack["requestId"]).toBe("req-follow-01");
      const commandId = ack["commandId"] as string;
      const correlationId = ack["correlationId"] as string;
      expect(typeof commandId).toBe("string");
      expect(typeof correlationId).toBe("string");
      expect((ack["command"] as Json)["type"]).toBe("follow");
      expect(((ack["result"] as Json)["acceptedBy"] as string[])).toEqual(["mush-01"]);

      const completed = await completedP;
      expect(completed["commandId"]).toBe(commandId);
      expect(completed["correlationId"]).toBe(correlationId);

      // Correlação consultável por commandId e por correlationId.
      const statusRes = await fetch(`${hive.url}/commands/${commandId}`, {
        headers: authHeaders(),
      });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as Json;
      const correlation = status["correlation"] as Json;
      expect(correlation["expected"]).toBe(1);
      expect(correlation["completed"]).toBe(1);
      expect(correlation["failed"]).toBe(0);
      expect(correlation["pending"]).toBe(0);
      const entries = correlation["entries"] as Array<Json>;
      expect(entries[0]?.["botId"]).toBe("mush-01");
      expect(entries[0]?.["status"]).toBe("completed");
      expect(
        (await fetch(`${hive.url}/commands/${correlationId}`, { headers: authHeaders() })).status,
      ).toBe(200);

      // O handler fake rodou e o estado refletiu no /bots/:id.
      expect(received.get("mush-01")?.[0]?.type).toBe("FOLLOW");
      const botRes = await fetch(`${hive.url}/bots/mush-01`, { headers: authHeaders() });
      expect(botRes.status).toBe(200);
      const botBody = (await botRes.json()) as { bot: BotSnapshot };
      expect(botBody.bot.state).toBe("follow");
      expect(botBody.bot.target).toBe("Commander");
      expect(botBody.bot.online).toBe(true);

      socket.close();
    },
    15000,
  );
});
