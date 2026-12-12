// Smoke do dashboard contra o Hive REAL (createHive): serve os estáticos,
// injeta telemetria fake via upsertBot e exercita o contrato WS do painel
// (welcome, snapshot, bot_update, command_ack para follow/attack/stop/regroup,
// command_error). Não fala com o Mush e não usa proxy real.
//
// Uso: bun apps/dashboard/smoke-test.ts   (DASH_PORT=8811 e CONTROL_TOKEN=… opcionais)

import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import type { BotSnapshot } from "../../src/control/api.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";

const PORT = Number(Bun.env["DASH_PORT"] ?? 8811);
const HOST = "127.0.0.1";
const TOKEN = Bun.env["CONTROL_TOKEN"]?.trim() || "smoke-dashboard-token";
const BASE = `http://${HOST}:${PORT}`;
const WS_URL = `ws://${HOST}:${PORT}/ws`;

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`falhou: ${message}`);
  console.log(`ok: ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const NICKS = [
  "Aster", "Boreal", "Caju", "Duna", "Ébano", "Falcão",
  "Girassol", "Hidra", "Ipê", "Junco", "Kappa", "Lótus",
];

const STATES = ["idle", "follow", "assist", "engage", "surround", "regroup", "heal"];

function fakeBot(index: number): BotSnapshot {
  const online = index !== NICKS.length - 1;
  return {
    id: `bot-${index}`,
    nick: NICKS[index] ?? `bot-${index}`,
    state: online ? (STATES[index % STATES.length] ?? "idle") : "offline",
    online,
    health: online ? 20 - (index % 8) : 0,
    food: 18,
    ping: 35 + index * 7,
    // o primeiro carrega credenciais fictícias de propósito: o painel só pode mostrar host:porta
    proxy: index === 0 ? "10.0.0.1:1080:user0:segredo0" : `10.0.0.${index + 1}:1080`,
    squad: index % 3 === 0 ? "alpha" : "beta",
    target: index % 4 === 0 ? "AlvoFake" : null,
    updatedAt: Date.now(),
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

function expectUpgradeRejected(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let opened = false;
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("upgrade sem token não foi rejeitado"));
    }, 2000);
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
          reject(new Error(`timeout; recebidas: ${messages.map((m) => String(m["type"])).join(", ")}`));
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

let hive: HiveHandle | null = null;

try {
  hive = createHive({
    server: { port: PORT, hostname: HOST, authToken: TOKEN },
  });

  const bots = NICKS.map((_, index) => fakeBot(index));
  for (const bot of bots) hive.telemetry.upsertBot(bot);

  const received: DispatchedCommand[] = [];
  for (const bot of bots.slice(0, 2)) {
    hive.registerBot(bot.id, (command) => {
      received.push(command);
      const current = hive?.telemetry.getBot(command.botId) as BotSnapshot | null | undefined;
      if (!current) return;
      const next: BotSnapshot = { ...current, updatedAt: Date.now() };
      if (command.type === "FOLLOW") {
        next.state = "follow";
        next.target = (command.payload as { leaderId: string }).leaderId;
      } else if (command.type === "ATTACK") {
        next.state = "engage";
        next.target = (command.payload as { targetId: string }).targetId;
      } else if (command.type === "STOP") {
        next.state = "idle";
        next.target = null;
      } else if (command.type === "REGROUP") {
        next.state = "regroup";
      }
      hive?.telemetry.upsertBot(next);
    });
  }

  const health = await fetch(`${BASE}/health`);
  assert(health.status === 200, "Hive real responde /health");

  const unauth = await fetch(`${BASE}/bots`);
  assert(unauth.status === 401, "API fail-closed sem token (401)");

  const authorized = await fetch(`${BASE}/bots`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert(authorized.status === 200, "/bots autorizado com Bearer token");
  const botsBody = (await authorized.json()) as { count: number };
  assert(botsBody.count === NICKS.length, `/bots lista ${botsBody.count} bots`);

  const page = await fetch(`${BASE}/`);
  const html = await page.text();
  assert(page.status === 200, "index.html servido pelo Hive (sem mock)");
  assert(
    html.includes('src="app.js"') && html.includes('href="style.css"'),
    "index liga app.js e style.css",
  );
  assert(html.includes('data-action="follow"'), "index tem os botões de comando");
  assert(html.includes('data-action="attack"'), "index tem o botão Attack");

  const css = await fetch(`${BASE}/style.css`);
  assert(
    css.status === 200 && (css.headers.get("content-type") ?? "").includes("text/css"),
    "style.css servido",
  );

  const js = await fetch(`${BASE}/app.js`);
  const jsBody = await js.text();
  assert(js.status === 200 && jsBody.includes("WebSocket"), "app.js servido e usa WebSocket");

  await expectUpgradeRejected(WS_URL);
  assert(true, "/ws recusa conexão sem token");

  const socket = await openSocket(`${WS_URL}?token=${TOKEN}`);
  const messages = inbox(socket);

  const welcome = await messages.next((m) => m["type"] === "welcome");
  assert(
    Array.isArray(welcome["bots"]) && (welcome["bots"] as unknown[]).length === NICKS.length,
    `welcome traz a frota (${(welcome["bots"] as unknown[]).length} bots)`,
  );

  socket.send(JSON.stringify({ type: "snapshot", requestId: "smoke-snapshot" }));
  const snapshot = await messages.next(
    (m) => m["type"] === "fleet_snapshot" && m["requestId"] === "smoke-snapshot",
  );
  assert(
    Array.isArray(snapshot["bots"]) && (snapshot["bots"] as unknown[]).length === NICKS.length,
    `fleet_snapshot sob demanda (${(snapshot["bots"] as unknown[]).length} bots)`,
  );

  const commands: Array<[string, Json]> = [
    ["follow", { payload: { leaderId: "Lider" } }],
    ["attack", { payload: { targetId: "Inimigo" } }],
    ["stop", { payload: {} }],
    ["regroup", { payload: {} }],
  ];

  for (const [type, extra] of commands) {
    const requestId = `smoke-${type}`;
    socket.send(
      JSON.stringify({
        type,
        botId: "bot-0",
        commandId: requestId,
        requestId,
        ...extra,
      }),
    );
    const ack = await messages.next(
      (m) => m["type"] === "command_ack" && m["requestId"] === requestId,
    );
    assert(ack["ok"] === true, `comando ${type} aceito (command_ack ok)`);
  }

  socket.send(JSON.stringify({ type: "bogus", botId: "bot-0", requestId: "smoke-bogus" }));
  const rejected = await messages.next(
    (m) => m["type"] === "command_error" && m["requestId"] === "smoke-bogus",
  );
  assert(
    String(rejected["error"]).includes("Unknown command type"),
    "tipo de comando desconhecido recebe command_error",
  );

  await waitFor(() => received.length >= commands.length, 3000, "workers receberam os comandos");
  assert(
    received.map((command) => command.type).join(",") === "FOLLOW,ATTACK,STOP,REGROUP",
    `workers receberam FOLLOW/ATTACK/STOP/REGROUP (${received.length})`,
  );
  assert(
    received.some(
      (command) =>
        command.type === "FOLLOW" &&
        (command.payload as { leaderId?: string }).leaderId === "Lider",
    ),
    "FOLLOW chegou com leaderId",
  );
  assert(
    received.some(
      (command) =>
        command.type === "ATTACK" &&
        (command.payload as { targetId?: string }).targetId === "Inimigo",
    ),
    "ATTACK chegou com targetId",
  );

  await waitFor(() => {
    const bot = hive?.telemetry.getBot("bot-0") as BotSnapshot | null | undefined;
    return bot?.state === "regroup";
  }, 3000, "telemetria refletir o último comando");

  const updated = await messages.next(
    (m) =>
      m["type"] === "bot_update" &&
      m["botId"] === "bot-0" &&
      (m["bot"] as BotSnapshot).state === "regroup",
  );
  assert(updated["botId"] === "bot-0", "bot_update reflete o comando no /ws");

  socket.close();
  console.log("\nsmoke do dashboard contra o Hive real: tudo certo");
} finally {
  hive?.stop(true);
  await sleep(10);
}
