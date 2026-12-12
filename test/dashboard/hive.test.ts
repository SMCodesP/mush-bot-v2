/**
 * Contrato do Hive real (src/control/hive.ts + server.ts) exercitado por HTTP e
 * WebSocket: auth fail-closed, welcome, fleet_snapshot, bot_update, bot_removed,
 * command_ack para follow/attack/stop/regroup e command_error.
 *
 * Nada aqui toca src/control: o teste só consome a API pública (createHive).
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { BotSnapshot } from "../../src/control/api.ts";
import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";

const TOKEN = "dashboard-test-token";
const hosts: HiveHandle[] = [];

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.stop(true);
});

function makeHive(token: string = TOKEN): HiveHandle {
  const hive = createHive({
    server: { port: 0, hostname: "127.0.0.1", authToken: token },
  });
  hosts.push(hive);
  return hive;
}

function bot(id: string, overrides: Partial<BotSnapshot> = {}): BotSnapshot {
  return {
    id,
    nick: `Nick-${id}`,
    state: "idle",
    online: true,
    health: 20,
    ping: 40,
    proxy: `10.0.0.${id.endsWith("a") ? 1 : 2}:1080`,
    squad: "alpha",
    target: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

type Json = Record<string, unknown>;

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

function expectUpgradeRejected(url: string, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let opened = false;
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("upgrade sem token não foi rejeitado"));
    }, timeoutMs);

    socket.addEventListener("open", () => {
      opened = true;
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      if (opened) reject(new Error("WebSocket abriu sem token"));
      else resolve();
    });
    socket.addEventListener("error", () => {
      /* o close vem em seguida */
    });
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
    next(predicate, timeoutMs = 3000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const listener = (message: Json): void => {
          if (!predicate(message)) return;
          if (timer) clearTimeout(timer);
          listeners.delete(listener);
          resolve(message);
        };
        timer = setTimeout(() => {
          listeners.delete(listener);
          reject(
            new Error(
              `timeout aguardando mensagem; recebidas: ${messages
                .map((m) => String(m["type"]))
                .join(", ")}`,
            ),
          );
        }, timeoutMs);
        listeners.add(listener);
      });
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, label = "condição"): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timeout esperando ${label}`);
}

function commandBody(
  type: string,
  requestId: string,
  extra: Json = {},
): string {
  return JSON.stringify({ type, requestId, commandId: requestId, ...extra });
}

describe("Hive real - HTTP auth e WebSocket", () => {
  test("fail-closed: /bots exige token, /health é público e /ws recusa upgrade sem token", async () => {
    const hive = makeHive();
    hive.telemetry.upsertBot(bot("bot-a"));

    const health = await fetch(`${hive.url}/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as Json;
    expect(healthBody["botsTotal"]).toBe(1);
    expect(healthBody["botsOnline"]).toBe(1);

    const unauthorized = await fetch(`${hive.url}/bots`);
    expect(unauthorized.status).toBe(401);

    const authorized = await fetch(`${hive.url}/bots`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(authorized.status).toBe(200);
    const bots = (await authorized.json()) as { bots: BotSnapshot[]; count: number };
    expect(bots.count).toBe(1);
    expect(bots.bots[0]?.id).toBe("bot-a");

    await expectUpgradeRejected(hive.wsUrl);
    const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
    socket.close();
  });

  test("welcome, snapshot sob demanda, bot_update e bot_removed chegam pelo /ws", async () => {
    const hive = makeHive();
    hive.telemetry.upsertBot(bot("bot-a", { state: "idle", health: 19.5 }));
    hive.telemetry.upsertBot(bot("bot-b", { state: "follow", target: "Lider" }));

    const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
    const messages = inbox(socket);

    const welcome = await messages.next((m) => m["type"] === "welcome");
    expect(typeof welcome["clientId"]).toBe("string");
    const welcomeBots = welcome["bots"] as BotSnapshot[];
    expect(welcomeBots.map((b) => b.id).sort()).toEqual(["bot-a", "bot-b"]);

    socket.send(JSON.stringify({ type: "snapshot", requestId: "snap-1" }));
    const snapshot = await messages.next(
      (m) => m["type"] === "fleet_snapshot" && m["requestId"] === "snap-1",
    );
    expect((snapshot["bots"] as BotSnapshot[]).length).toBe(2);

    hive.telemetry.upsertBot(
      bot("bot-a", { state: "follow", target: "Lider", health: 18, updatedAt: Date.now() }),
    );
    const update = await messages.next(
      (m) =>
        m["type"] === "bot_update" &&
        m["botId"] === "bot-a" &&
        (m["bot"] as BotSnapshot).state === "follow",
    );
    const updatedBot = update["bot"] as BotSnapshot;
    expect(updatedBot.target).toBe("Lider");
    expect(updatedBot.health).toBe(18);

    hive.telemetry.removeBot("bot-b");
    const removed = await messages.next(
      (m) => m["type"] === "bot_removed" && m["botId"] === "bot-b",
    );
    expect(removed["botId"]).toBe("bot-b");

    socket.close();
  });
});

describe("Hive real - comandos do dashboard", () => {
  test("follow/attack/stop/regroup viram DispatchedCommand com payload correto e command_ack ok", async () => {
    const hive = makeHive();
    hive.telemetry.upsertBot(bot("bot-a", { state: "idle" }));
    hive.telemetry.upsertBot(bot("bot-b", { state: "idle" }));

    const received: DispatchedCommand[] = [];
    const unsubA = hive.registerBot("bot-a", (command) => {
      received.push(command);
    });
    const unsubB = hive.registerBot("bot-b", (command) => {
      received.push(command);
    });

    const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
    const messages = inbox(socket);
    await messages.next((m) => m["type"] === "welcome");

    socket.send(
      commandBody("follow", "cmd-follow", {
        botId: "bot-a",
        payload: { leaderId: "Lider" },
      }),
    );
    const followAck = await messages.next(
      (m) => m["type"] === "command_ack" && m["requestId"] === "cmd-follow",
    );
    expect(followAck["ok"]).toBe(true);
    const followResult = followAck["result"] as Json;
    expect(followResult["ok"]).toBe(true);
    expect(followResult["acceptedBy"]).toEqual(["bot-a"]);

    socket.send(
      commandBody("attack", "cmd-attack", {
        botId: "bot-a",
        payload: { targetId: "Inimigo" },
      }),
    );
    const attackAck = await messages.next(
      (m) => m["type"] === "command_ack" && m["requestId"] === "cmd-attack",
    );
    expect(attackAck["ok"]).toBe(true);

    socket.send(
      commandBody("stop", "cmd-stop", {
        botId: "bot-a",
        payload: { reason: "operador" },
      }),
    );
    const stopAck = await messages.next(
      (m) => m["type"] === "command_ack" && m["requestId"] === "cmd-stop",
    );
    expect(stopAck["ok"]).toBe(true);

    socket.send(
      commandBody("regroup", "cmd-regroup", {
        all: true,
        payload: { position: { x: 1, y: 64, z: -2 }, radius: 4 },
      }),
    );
    const regroupAck = await messages.next(
      (m) => m["type"] === "command_ack" && m["requestId"] === "cmd-regroup",
    );
    expect(regroupAck["ok"]).toBe(true);
    expect((regroupAck["result"] as Json)["acceptedBy"]).toEqual(["bot-a", "bot-b"]);

    await waitFor(() => received.length >= 5, 3000, "comandos entregues aos workers");

    const types = received.map((command) => command.type);
    expect(types).toEqual(["FOLLOW", "ATTACK", "STOP", "REGROUP", "REGROUP"]);

    const follow = received.find((c) => c.type === "FOLLOW");
    expect(follow?.botId).toBe("bot-a");
    expect(follow?.payload).toEqual({ leaderId: "Lider" });

    const attack = received.find((c) => c.type === "ATTACK");
    expect(attack?.payload).toEqual({ targetId: "Inimigo" });

    const stop = received.find((c) => c.type === "STOP");
    expect(stop?.payload).toEqual({ reason: "operador" });

    const regroups = received.filter((c) => c.type === "REGROUP");
    expect(regroups.map((c) => c.botId).sort()).toEqual(["bot-a", "bot-b"]);
    for (const regroup of regroups) {
      expect(regroup.payload).toEqual({
        position: { x: 1, y: 64, z: -2 },
        radius: 4,
      });
    }

    unsubA();
    unsubB();
    socket.close();
  });

  test("comando desconhecido e payload inválido são recusados com erro explícito", async () => {
    const hive = makeHive();
    hive.telemetry.upsertBot(bot("bot-a"));

    const socket = await openSocket(`${hive.wsUrl}?token=${TOKEN}`);
    const messages = inbox(socket);
    await messages.next((m) => m["type"] === "welcome");

    const rejectionFor = (requestId: string) =>
      messages.next(
        (m) =>
          m["requestId"] === requestId &&
          (m["type"] === "command_error" ||
            (m["type"] === "command_ack" && m["ok"] === false)),
      );

    socket.send(commandBody("bogus", "bad-type", { botId: "bot-a" }));
    const unknown = await rejectionFor("bad-type");
    const unknownError =
      unknown["type"] === "command_error"
        ? String(unknown["error"])
        : String((unknown["result"] as Json)["error"]);
    expect(unknownError).toContain("Unknown command type");

    socket.send(commandBody("follow", "bad-payload", { botId: "bot-a", payload: {} }));
    const badPayload = await rejectionFor("bad-payload");
    const badPayloadError =
      badPayload["type"] === "command_error"
        ? String(badPayload["error"])
        : String((badPayload["result"] as Json)["error"]);
    expect(badPayloadError).toContain("leaderId");

    socket.send(commandBody("stop", "bad-target"));
    const badTarget = await rejectionFor("bad-target");
    const badTargetError =
      badTarget["type"] === "command_error"
        ? String(badTarget["error"])
        : String((badTarget["result"] as Json)["error"]);
    expect(badTargetError).toContain("alvo ausente");

    socket.close();
  });
});
