import {
  createControlApi,
  isRequestAuthorized,
  isWsOriginAllowed,
  resolveWsAllowedOriginsFromEnv,
  type BotSnapshot,
  type CommandBus,
  type CommandResult,
  type ControlApiOptions,
  type ControlCommand,
  type TelemetryEvent,
  type TelemetrySource,
  type WsClientData,
} from "./api.ts";
import {
  createFleetController,
  type FleetController,
  type FleetControllerDeps,
} from "./fleet.ts";

export interface ControlServerOptions extends ControlApiOptions {
  port?: number;
  hostname?: string;
  telemetry?: TelemetrySource;
  bus?: CommandBus;
  fleet?: FleetController;
  onLaunchBot?: FleetControllerDeps["onLaunchBot"];
  onStopAll?: FleetControllerDeps["onStopAll"];
  /** Optional interval (ms) to broadcast fleet_snapshot to `/ws` subscribers. */
  snapshotIntervalMs?: number;
}

export interface ControlServerHandle {
  server: Bun.Server<WsClientData>;
  url: string;
  wsUrl: string;
  port: number;
  fleet: FleetController;
  broadcast(topic: string, message: unknown): void;
  broadcastTelemetry(event: TelemetryEvent): void;
  stop(closeActiveConnections?: boolean): void;
}

/** Estáticos do dashboard servidos na mesma origem do Hive (sem build). */
const DASHBOARD_FILES: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css",
};

/**
 * Fallback in-memory TelemetrySource used when `src/control/telemetry.ts` is not injected.
 */
export function createInMemoryTelemetry(initialBots: BotSnapshot[] = []): TelemetrySource & {
  upsertBot(bot: BotSnapshot): void;
  removeBot(id: string): void;
} {
  const bots = new Map<string, BotSnapshot>(initialBots.map((b) => [b.id, b]));
  const listeners = new Set<(event: TelemetryEvent) => void>();

  const emit = (event: TelemetryEvent): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    listBots: () => Array.from(bots.values()),
    getBot: (id: string) => {
      const direct = bots.get(id);
      if (direct) return direct;
      for (const bot of bots.values()) {
        if (bot.nick === id) return bot;
      }
      return undefined;
    },
    getSummary: () => {
      const all = Array.from(bots.values());
      return {
        total: all.length,
        online: all.filter((b) => b.online).length,
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    upsertBot: (bot: BotSnapshot) => {
      const prev = bots.get(bot.id);
      const merged: BotSnapshot = prev
        ? {
            ...prev,
            ...bot,
            ...(bot.nick === undefined && prev.nick !== undefined ? { nick: prev.nick } : {}),
            ...(bot.proxy === undefined && prev.proxy !== undefined ? { proxy: prev.proxy } : {}),
            ...(bot.squad === undefined && prev.squad !== undefined ? { squad: prev.squad } : {}),
            ...(bot.health === undefined && prev.health !== undefined ? { health: prev.health } : {}),
            ...(bot.food === undefined && prev.food !== undefined ? { food: prev.food } : {}),
            ...(bot.ping === undefined && prev.ping !== undefined ? { ping: prev.ping } : {}),
            ...(bot.target === undefined && prev.target !== undefined ? { target: prev.target } : {}),
            ...(bot.position === undefined && prev.position !== undefined
              ? { position: prev.position }
              : {}),
            ...(prev.metrics || bot.metrics
              ? { metrics: { ...(prev.metrics ?? {}), ...(bot.metrics ?? {}) } }
              : {}),
          }
        : bot;
      bots.set(bot.id, merged);
      emit({
        type: "bot_update",
        botId: merged.id,
        bot: merged,
        timestamp: Date.now(),
      });
    },
    removeBot: (id: string) => {
      if (bots.delete(id)) {
        emit({
          type: "bot_removed",
          botId: id,
          timestamp: Date.now(),
        });
      }
    },
  };
}

/**
 * Fallback in-memory CommandBus used when `src/control/bus.ts` is not injected.
 */
export function createInMemoryCommandBus(): CommandBus {
  return {
    dispatch(command: ControlCommand): CommandResult {
      return {
        ok: true,
        commandId: command.commandId,
        message: `Command '${command.type}' accepted`,
      };
    },
  };
}

export function resolveAuthTokenFromEnv(): string | undefined {
  const token =
    process.env["CONTROL_TOKEN"] ??
    process.env["CONTROL_API_TOKEN"] ??
    process.env["API_TOKEN"];
  return token && token.trim().length > 0 ? token.trim() : undefined;
}

/**
 * Starts the Control Plane HTTP + WebSocket server using `Bun.serve`.
 */
export function startControlServer(options: ControlServerOptions = {}): ControlServerHandle {
  const envPort = Number(process.env["CONTROL_PORT"] ?? process.env["PORT"] ?? 8787);
  const port = options.port ?? (Number.isFinite(envPort) ? envPort : 8787);
  const hostname = options.hostname ?? process.env["CONTROL_HOST"] ?? "127.0.0.1";
  const authToken = options.authToken ?? resolveAuthTokenFromEnv();
  // Fail-closed: sem token, a API recusa tudo. Só abre com opt-in explícito.
  const allowUnauthenticated =
    options.allowUnauthenticated ??
    process.env["CONTROL_ALLOW_UNAUTHENTICATED"] === "true";

  const wsAllowedOrigins = options.wsAllowedOrigins ?? resolveWsAllowedOriginsFromEnv();
  const requireWsOrigin =
    options.requireWsOrigin ?? process.env["CONTROL_WS_REQUIRE_ORIGIN"] === "true";

  const telemetry = options.telemetry ?? createInMemoryTelemetry();
  const bus = options.bus ?? createInMemoryCommandBus();

  let wsClients = 0;
  let serverRef: Bun.Server<WsClientData> | null = null;

  const getClientIp = (req: Request): string =>
    serverRef?.requestIP(req)?.address ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";

  const broadcast = (topic: string, message: unknown): void => {
    if (!serverRef) {
      return;
    }
    const serialized = typeof message === "string" ? message : JSON.stringify(message);
    serverRef.publish(topic, serialized);
  };

  const fleet =
    options.fleet ??
    createFleetController(
      {
        telemetry,
        bus,
        broadcast,
        onLaunchBot: options.onLaunchBot,
        onStopAll: options.onStopAll,
      },
      { maxFleetSize: options.maxFleetSize },
    );

  const api = createControlApi(
    {
      telemetry,
      bus,
      fleet,
      broadcast,
      getHealthExtras: () => ({ wsClients }),
      getClientIp,
    },
    {
      authToken,
      allowUnauthenticated,
      allowedCommands: options.allowedCommands,
      corsOrigin: options.corsOrigin,
      wsAllowedOrigins,
      requireWsOrigin,
      rateLimit: options.rateLimit,
      logger: options.logger,
      logRequests: options.logRequests,
      maxFleetSize: options.maxFleetSize,
    },
  );

  const server = Bun.serve<WsClientData>({
    port,
    hostname,
    async fetch(req, srv) {
      const url = new URL(req.url);

      // Dashboard estático (mesmo servidor, sem build). Dados continuam no
      // /bots e no /ws, que exigem token.
      if (req.method === "GET") {
        const dashboardFile = DASHBOARD_FILES[url.pathname];
        if (dashboardFile) {
          // Resolve relativo a este módulo, não ao CWD do processo.
          const file = Bun.file(
            new URL(`../../apps/dashboard/${dashboardFile}`, import.meta.url),
          );
          if (await file.exists()) return new Response(file);
        }
      }

      if (url.pathname === "/ws") {
        const startMs = Date.now();
        const ip = getClientIp(req);

        const rateResult = api.checkRateLimit(ip);
        if (rateResult && !rateResult.allowed) {
          const retryAfterSec = Math.max(1, Math.ceil(rateResult.retryAfterMs / 1000));
          api.logRequest({
            timestamp: new Date().toISOString(),
            method: "WS",
            path: url.pathname,
            status: 429,
            durationMs: Date.now() - startMs,
            ip,
          });
          return new Response(
            JSON.stringify({ error: "Too Many Requests", retryAfterMs: rateResult.retryAfterMs }),
            {
              status: 429,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "retry-after": String(retryAfterSec),
              },
            },
          );
        }

        if (!isWsOriginAllowed(req, wsAllowedOrigins, requireWsOrigin)) {
          api.logRequest({
            timestamp: new Date().toISOString(),
            method: "WS",
            path: url.pathname,
            status: 403,
            durationMs: Date.now() - startMs,
            ip,
          });
          return new Response(JSON.stringify({ error: "Forbidden: Origin not allowed" }), {
            status: 403,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }

        const authorized = isRequestAuthorized(req, authToken, {
          allowQueryToken: true,
          allowUnauthenticated,
        });
        if (!authorized) {
          api.logRequest({
            timestamp: new Date().toISOString(),
            method: "WS",
            path: url.pathname,
            status: 401,
            durationMs: Date.now() - startMs,
            ip,
          });
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }

        const clientId = crypto.randomUUID();
        const upgraded = srv.upgrade(req, {
          data: {
            clientId,
            connectedAt: Date.now(),
          },
        });
        if (upgraded) {
          api.logRequest({
            timestamp: new Date().toISOString(),
            method: "WS",
            path: url.pathname,
            status: 101,
            durationMs: Date.now() - startMs,
            ip,
            clientId,
          });
          return undefined;
        }
        api.logRequest({
          timestamp: new Date().toISOString(),
          method: "WS",
          path: url.pathname,
          status: 400,
          durationMs: Date.now() - startMs,
          ip,
        });
        return new Response(JSON.stringify({ error: "WebSocket upgrade failed" }), {
          status: 400,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      return api.handleHttp(req);
    },
    websocket: {
      async open(ws) {
        wsClients += 1;
        ws.subscribe("fleet");
        try {
          const welcome = await api.buildWelcomePayload(ws.data.clientId);
          ws.send(JSON.stringify(welcome));
        } catch (err) {
          const message = err instanceof Error ? err.message : "Failed to build welcome payload";
          ws.send(JSON.stringify({ type: "error", error: message, timestamp: Date.now() }));
        }
      },
      async message(ws, raw) {
        await api.handleWsMessage(ws, raw);
      },
      close(ws) {
        wsClients = Math.max(0, wsClients - 1);
        ws.unsubscribe("fleet");
      },
    },
  });

  serverRef = server;

  const unsubTelemetry = telemetry.subscribe?.((event) => {
    broadcast("fleet", event);
  });

  const unsubBus = bus.subscribe?.((event) => {
    broadcast("fleet", event);
  });

  const snapshotTimer =
    options.snapshotIntervalMs && options.snapshotIntervalMs > 0
      ? setInterval(async () => {
          if (wsClients === 0) {
            return;
          }
          const bots = await telemetry.listBots();
          broadcast("fleet", {
            type: "fleet_snapshot",
            bots,
            timestamp: Date.now(),
          });
        }, options.snapshotIntervalMs)
      : null;

  const actualPort = server.port ?? port;
  const hostForUrl = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;

  return {
    server,
    port: actualPort,
    url: `http://${hostForUrl}:${actualPort}`,
    wsUrl: `ws://${hostForUrl}:${actualPort}/ws`,
    fleet,
    broadcast,
    broadcastTelemetry: (event: TelemetryEvent) => broadcast("fleet", event),
    stop: (closeActiveConnections = true) => {
      fleet.dispose();
      unsubTelemetry?.();
      unsubBus?.();
      if (snapshotTimer) {
        clearInterval(snapshotTimer);
      }
      server.stop(closeActiveConnections);
    },
  };
}

if (import.meta.main) {
  const handle = startControlServer();
  console.log(`[control] listening on ${handle.url} (ws: ${handle.wsUrl})`);
  const shutdown = (): void => {
    handle.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
