// Servidor de desenvolvimento/mock do painel: serve os estáticos e simula o Hive em /ws
// seguindo o contrato real de src/control/api.ts (welcome, bot_update, command_ack...).
// Uso: bun apps/dashboard/mock-server.ts   (PORT=8787 opcional)
// Não fala com o Mush e não usa proxy real.

const ROOT = import.meta.dir;
const PORT = Number(Bun.env["PORT"] ?? 8787);

const ASSETS: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css",
};

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
};

const KNOWN_COMMANDS = new Set([
  "follow",
  "attack",
  "stop",
  "regroup",
  "heal",
  "refill",
  "retreat",
  "assist",
]);

type BotState =
  | "idle"
  | "follow"
  | "assist"
  | "engage"
  | "surround"
  | "retreat"
  | "heal"
  | "refill"
  | "regroup"
  | "spawn"
  | "dead"
  | "offline";

/** Mesmo formato de BotSnapshot em src/control/api.ts. */
type BotSnapshot = {
  id: string;
  nick: string;
  state: BotState;
  online: boolean;
  health: number;
  food: number;
  ping: number;
  proxy: string;
  squad: string;
  target: string | null;
  updatedAt: number;
};

const NICKS = [
  "Aster", "Boreal", "Caju", "Duna", "Ébano", "Falcão",
  "Girassol", "Hidra", "Ipê", "Junco", "Kappa", "Lótus",
];

const STATES: BotState[] = ["idle", "follow", "follow", "follow", "assist", "engage", "regroup", "heal"];

function random(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pick<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)]!;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeBot(index: number): BotSnapshot {
  const online = index !== 11;
  return {
    id: `bot-${index}`,
    nick: NICKS[index % NICKS.length]!,
    state: online ? pick(STATES) : "offline",
    online,
    health: Math.round(random(8, 20) * 10) / 10,
    food: Math.round(random(6, 20)),
    ping: Math.round(random(35, 210)),
    // o primeiro carrega credenciais fictícias de propósito: o painel só pode mostrar host:porta
    proxy: index === 0 ? `10.0.0.1:1080:user0:segredo0` : `10.0.0.${index + 1}:1080`,
    squad: index % 3 === 0 ? "alpha" : "beta",
    target: Math.random() < 0.4 ? "AlvoFake" : null,
    updatedAt: Date.now(),
  };
}

const fleet = new Map<string, BotSnapshot>(NICKS.map((_, index) => [`bot-${index}`, makeBot(index)]));

const FLEET_TOPIC = "fleet";

function tick(): void {
  const now = Date.now();
  for (const bot of fleet.values()) {
    if (!bot.online || bot.state === "dead" || bot.state === "offline") {
      if (!bot.online && Math.random() < 0.3) {
        bot.online = true;
        bot.state = "idle";
        bot.health = 20;
        bot.target = null;
      }
      continue;
    }
    const regen = bot.state === "heal" || bot.state === "refill" ? 2.4 : 0.4;
    bot.health = Math.min(20, Math.max(0, Math.round((bot.health + regen + random(-1.2, 1.4)) * 10) / 10));
    bot.ping = Math.max(20, Math.round(bot.ping + random(-25, 25)));
    bot.food = Math.min(20, Math.max(0, Math.round(bot.food + random(-1, 0.5))));
    if (Math.random() < 0.12) bot.state = pick(STATES);
    if (Math.random() < 0.05) bot.target = Math.random() < 0.5 ? "AlvoFake" : null;
    if (bot.health <= 0) {
      bot.state = "dead";
      bot.target = null;
    }
    bot.updatedAt = now;
  }
  for (const bot of fleet.values()) {
    server.publish(FLEET_TOPIC, JSON.stringify({ type: "bot_update", botId: bot.id, bot, timestamp: now }));
  }
}

type WsData = { clientId: string };

type CommandEnvelope = {
  commandId: string;
  type: string;
  botId: string;
  payload: Record<string, unknown>;
  issuedAt: number;
};

const RAMP_PATHS = new Set(["/ops/ramp", "/fleet/ramp", "/ramp"]);
const CANARY_PATHS = new Set(["/ops/canary", "/fleet/canary", "/canary"]);
const STOP_ALL_PATHS = new Set(["/ops/stop-all", "/ops/stopAll", "/fleet/stop", "/stop-all"]);

function broadcastBot(bot: BotSnapshot): void {
  server.publish(FLEET_TOPIC, JSON.stringify({ type: "bot_update", botId: bot.id, bot, timestamp: Date.now() }));
}

/**
 * Mock dos endpoints do OpsRamp. O contrato está documentado em README.md; aqui a frota
 * reage de verdade para o dashboard mostrar o efeito (rampa sobe offline, stop-all zera).
 */
async function handleOps(pathname: string, request: Request): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await request.json();
    if (isPlainObject(parsed)) body = parsed;
  } catch {
    /* corpo vazio (canary/stop-all) */
  }

  const operationId = `op-${Math.random().toString(36).slice(2, 10)}`;
  const timestamp = Date.now();

  if (RAMP_PATHS.has(pathname)) {
    const raw = Number(body["count"]);
    const count = Number.isFinite(raw) ? Math.min(100, Math.max(1, Math.round(raw))) : 5;
    const revived: BotSnapshot[] = [];
    for (const bot of fleet.values()) {
      if (revived.length >= count) break;
      if (bot.online) continue;
      bot.online = true;
      bot.state = "spawn";
      bot.health = 20;
      bot.updatedAt = Date.now();
      revived.push(bot);
      broadcastBot(bot);
      setTimeout(() => {
        const current = fleet.get(bot.id);
        if (current && current.state === "spawn") {
          current.state = "idle";
          current.updatedAt = Date.now();
          broadcastBot(current);
        }
      }, 800);
    }
    return Response.json({
      ok: true,
      operationId,
      accepted: revived.length,
      queued: revived.length,
      count,
      message: "ramp agendada",
      timestamp,
    });
  }

  if (CANARY_PATHS.has(pathname)) {
    let canary: BotSnapshot | undefined;
    for (const bot of fleet.values()) {
      if (!bot.online) {
        canary = bot;
        break;
      }
    }
    if (canary) {
      canary.online = true;
      canary.state = "spawn";
      canary.health = 20;
      canary.target = null;
      canary.updatedAt = Date.now();
      broadcastBot(canary);
    }
    return Response.json({
      ok: true,
      operationId,
      canary: canary?.id ?? "nenhum",
      state: "running",
      message: "canário iniciado",
      timestamp,
    });
  }

  if (STOP_ALL_PATHS.has(pathname)) {
    let acked = 0;
    for (const bot of fleet.values()) {
      if (!bot.online) continue;
      bot.state = "idle";
      bot.target = null;
      bot.updatedAt = Date.now();
      acked += 1;
      broadcastBot(bot);
    }
    return Response.json({
      ok: true,
      operationId,
      acked,
      total: fleet.size,
      message: "STOP ALL aplicado",
      timestamp,
    });
  }

  return Response.json({ ok: false, error: "endpoint de ops desconhecido", timestamp }, { status: 404 });
}

const server = Bun.serve<WsData>({
  port: PORT,
  async fetch(request, srv) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const upgraded = srv.upgrade(request, { data: { clientId: crypto.randomUUID() } });
      if (!upgraded) return new Response("upgrade esperado", { status: 400 });
      return undefined;
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, status: "healthy", botsTotal: fleet.size, timestamp: Date.now() });
    }

    if (request.method === "POST" && url.pathname.startsWith("/ops/")) {
      return handleOps(url.pathname, request);
    }

    if (request.method === "POST" && (RAMP_PATHS.has(url.pathname) || CANARY_PATHS.has(url.pathname) || STOP_ALL_PATHS.has(url.pathname))) {
      return handleOps(url.pathname, request);
    }

    const asset = ASSETS[url.pathname];
    if (!asset) return new Response("não encontrado", { status: 404 });
    const extension = asset.split(".").pop() ?? "html";
    return new Response(Bun.file(`${ROOT}/${asset}`), {
      headers: { "content-type": TYPES[extension] ?? "application/octet-stream" },
    });
  },
  websocket: {
    open(ws) {
      ws.subscribe(FLEET_TOPIC);
      ws.send(
        JSON.stringify({
          type: "welcome",
          clientId: ws.data.clientId,
          bots: [...fleet.values()],
          timestamp: Date.now(),
        }),
      );
    },
    message(ws, raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "Invalid JSON", timestamp: Date.now() }));
        return;
      }
      if (!isPlainObject(parsed)) {
        ws.send(JSON.stringify({ type: "error", error: "Mensagem deve ser objeto", timestamp: Date.now() }));
        return;
      }

      const requestId = typeof parsed["requestId"] === "string" ? parsed["requestId"] : undefined;

      if (parsed["type"] === "ping") {
        ws.send(JSON.stringify({ type: "pong", requestId, timestamp: Date.now() }));
        return;
      }
      if (parsed["type"] === "snapshot") {
        ws.send(
          JSON.stringify({
            type: "fleet_snapshot",
            bots: [...fleet.values()],
            requestId,
            timestamp: Date.now(),
          }),
        );
        return;
      }

      // aceita comando direto ou embrulhado em { type: "command", command: {...} }
      const envelope =
        parsed["type"] === "command" && isPlainObject(parsed["command"]) ? parsed["command"] : parsed;
      const commandType = typeof envelope["type"] === "string" ? envelope["type"].trim() : "";

      if (!KNOWN_COMMANDS.has(commandType)) {
        ws.send(
          JSON.stringify({
            type: "command_error",
            requestId,
            error: `Unknown command type '${commandType}'`,
            timestamp: Date.now(),
          }),
        );
        return;
      }

      const botId = typeof envelope["botId"] === "string" ? envelope["botId"].trim() : "";
      const bot = botId ? fleet.get(botId) : undefined;
      if (!bot) {
        ws.send(
          JSON.stringify({
            type: "command_error",
            requestId,
            error: "botId obrigatório no mock",
            timestamp: Date.now(),
          }),
        );
        return;
      }

      const payload = isPlainObject(envelope["payload"]) ? envelope["payload"] : {};
      const targetValue = (key: string): string | null =>
        typeof payload[key] === "string" && String(payload[key]).trim() !== ""
          ? String(payload[key]).trim()
          : null;

      switch (commandType) {
        case "follow":
          bot.state = "follow";
          bot.target = targetValue("leaderId") ?? bot.target ?? "Líder";
          break;
        case "attack":
          bot.state = "engage";
          bot.target = targetValue("targetId") ?? bot.target;
          break;
        case "stop":
          bot.state = "idle";
          bot.target = null;
          break;
        case "regroup":
          bot.state = "regroup";
          setTimeout(() => {
            const current = fleet.get(bot.id);
            if (current && current.state === "regroup") current.state = "follow";
          }, 4000);
          break;
        case "heal":
          bot.state = "heal";
          break;
        case "refill":
          bot.state = "refill";
          break;
        case "retreat":
          bot.state = "retreat";
          break;
        case "assist":
          bot.state = "assist";
          break;
        default:
          break;
      }
      bot.updatedAt = Date.now();

      const command: CommandEnvelope = {
        commandId:
          typeof envelope["commandId"] === "string" && envelope["commandId"] !== ""
            ? envelope["commandId"]
            : crypto.randomUUID(),
        type: commandType,
        botId: bot.id,
        payload,
        issuedAt: Date.now(),
      };
      const result = { ok: true, commandId: command.commandId, message: `Command '${commandType}' accepted` };

      ws.send(JSON.stringify({ type: "command_ack", requestId, ok: true, command, result, timestamp: Date.now() }));
      server.publish(FLEET_TOPIC, JSON.stringify({ type: "command_dispatched", command, result, timestamp: Date.now() }));
      server.publish(FLEET_TOPIC, JSON.stringify({ type: "bot_update", botId: bot.id, bot, timestamp: Date.now() }));
    },
  },
});

setInterval(tick, 1500);

console.log(`Dashboard mock em http://localhost:${PORT} (frota fake de ${fleet.size} bots)`);
