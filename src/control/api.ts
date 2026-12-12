/**
 * Control plane HTTP/WebSocket API layer, validation, and adapter interfaces
 * for Comandante (`src/control/bus.ts`) and Telemetria (`src/control/telemetry.ts`).
 */

import {
  createFleetController,
  validateCanaryPayload,
  validateRampPayload,
  validateStopAllPayload,
  type FleetController,
} from "./fleet.ts";

export interface BotPosition {
  x: number;
  y: number;
  z: number;
}

export interface BotSnapshot {
  id: string;
  nick?: string;
  state: string;
  online: boolean;
  health?: number;
  food?: number;
  ping?: number;
  proxy?: string;
  squad?: string;
  target?: string | null;
  position?: BotPosition;
  updatedAt: number;
  metrics?: Record<string, unknown>;
}

export interface TelemetryEvent {
  type: "bot_update" | "bot_removed" | "fleet_snapshot" | string;
  botId?: string;
  bot?: BotSnapshot;
  bots?: BotSnapshot[];
  timestamp: number;
  data?: Record<string, unknown>;
}

/**
 * Interface compatible with `src/control/telemetry.ts` (Telemetria).
 */
export interface TelemetrySource {
  listBots(): BotSnapshot[] | Promise<BotSnapshot[]>;
  getBot(id: string): BotSnapshot | undefined | null | Promise<BotSnapshot | undefined | null>;
  getSummary?(): Record<string, unknown> | Promise<Record<string, unknown>>;
  subscribe?(listener: (event: TelemetryEvent) => void): () => void;
}

export const KNOWN_COMMAND_TYPES = new Set<string>([
  "follow",
  "attack",
  "atacar",
  "stop",
  "retreat",
  "assist",
  "heal",
  "recraft",
  "refill",
  "regroup",
  "lobby",
  "spawn",
  "skin",
  "say",
  "set_target",
  "set_squad",
  "set_leader",
  "set_squad_target",
  "ping",
]);

export interface ControlCommand {
  commandId: string;
  type: string;
  botId?: string;
  botIds?: string[];
  squad?: string;
  all?: boolean;
  payload?: Record<string, unknown>;
  issuedAt: number;
}

export interface CommandResult {
  ok: boolean;
  commandId: string;
  correlationId?: string;
  acceptedBy?: string[];
  message?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export interface CommandStatus {
  commandId: string;
  correlationId: string;
  command?: ControlCommand;
  result?: CommandResult;
  correlation?: Record<string, unknown>;
  updatedAt: number;
}

export interface CommandEvent {
  type:
    | "command_dispatched"
    | "command_completed"
    | "command_failed"
    | "command_expired"
    | "command_dropped"
    | string;
  command?: ControlCommand;
  commandId?: string;
  correlationId?: string;
  botId?: string;
  commandType?: string;
  durationMs?: number;
  error?: string;
  result?: CommandResult;
  timestamp: number;
}

/**
 * Interface compatible with `src/control/bus.ts` (Comandante).
 */
export interface CommandBus {
  dispatch(command: ControlCommand): CommandResult | Promise<CommandResult>;
  getCommand?(commandId: string): CommandStatus | undefined | Promise<CommandStatus | undefined>;
  subscribe?(listener: (event: CommandEvent) => void): () => void;
}

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

export interface RequestLogEntry {
  timestamp: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ip: string;
  clientId?: string;
}

export interface ControlApiDeps {
  telemetry: TelemetrySource;
  bus: CommandBus;
  fleet?: FleetController;
  broadcast?: (topic: string, message: unknown) => void;
  getHealthExtras?: () => Record<string, unknown>;
  getClientIp?: (req: Request) => string;
}

export interface ControlApiOptions {
  authToken?: string;
  allowUnauthenticated?: boolean;
  allowedCommands?: ReadonlySet<string>;
  corsOrigin?: string | string[] | null;
  wsAllowedOrigins?: string | string[];
  requireWsOrigin?: boolean;
  rateLimit?: RateLimitConfig | false;
  logger?: (entry: RequestLogEntry) => void;
  logRequests?: boolean;
  maxFleetSize?: number;
}

export interface WsClientData {
  clientId: string;
  connectedAt: number;
}

export interface WsSender {
  data: WsClientData;
  send(data: string | Uint8Array): number | void;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; details?: string[] };

const DEFAULT_CORS_ORIGIN = "*";
const DEFAULT_RATE_LIMIT_MAX = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

function parseOriginList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Resolves CORS origin configuration from `CONTROL_CORS_ORIGINS` or `CONTROL_CORS_ORIGIN`.
 * Supports `"*"` (default), `"none"` (disabled), or comma-separated origin list.
 */
export function resolveCorsConfigFromEnv(): string | string[] | null {
  const raw = process.env["CONTROL_CORS_ORIGINS"] ?? process.env["CONTROL_CORS_ORIGIN"];
  if (raw === undefined) {
    return DEFAULT_CORS_ORIGIN;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "none") {
    return null;
  }
  if (trimmed === "*") {
    return "*";
  }
  const list = parseOriginList(trimmed);
  return list.length > 0 ? list : null;
}

/**
 * Resolves allowed WebSocket origins from `CONTROL_WS_ALLOWED_ORIGINS`.
 */
export function resolveWsAllowedOriginsFromEnv(): string | string[] | undefined {
  const raw = process.env["CONTROL_WS_ALLOWED_ORIGINS"];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return [];
  }
  if (trimmed === "*") {
    return "*";
  }
  return parseOriginList(trimmed);
}

/**
 * Resolves IP rate limit configuration from `CONTROL_RATE_LIMIT_MAX` and `CONTROL_RATE_LIMIT_WINDOW_MS`.
 */
export function resolveRateLimitFromEnv(): RateLimitConfig | false {
  const rawMax = process.env["CONTROL_RATE_LIMIT_MAX"];
  const rawWindow = process.env["CONTROL_RATE_LIMIT_WINDOW_MS"];
  const maxRequests =
    rawMax !== undefined ? Number(rawMax) : DEFAULT_RATE_LIMIT_MAX;
  const windowMs =
    rawWindow !== undefined ? Number(rawWindow) : DEFAULT_RATE_LIMIT_WINDOW_MS;

  if (!Number.isFinite(maxRequests) || maxRequests <= 0) {
    return false;
  }
  return {
    maxRequests: Math.floor(maxRequests),
    windowMs: Number.isFinite(windowMs) && windowMs > 0 ? Math.floor(windowMs) : DEFAULT_RATE_LIMIT_WINDOW_MS,
  };
}

/**
 * Validates the `Origin` header on WebSocket upgrade requests to prevent CSWSH.
 * When `allowedOrigins` is undefined, allows missing `Origin` (non-browser clients)
 * or same-origin/localhost origins when `Origin` is present.
 */
export function isWsOriginAllowed(
  req: Request,
  allowedOrigins?: string | string[],
  requireOrigin = false,
): boolean {
  const origin = req.headers.get("origin")?.trim();
  if (!origin) {
    return !requireOrigin;
  }

  if (allowedOrigins === "*") {
    return true;
  }

  if (Array.isArray(allowedOrigins)) {
    const normalizedOrigin = origin.toLowerCase();
    return allowedOrigins.some((allowed) => allowed.trim().toLowerCase() === normalizedOrigin);
  }

  // Default: allow same-origin against Host header or localhost/127.0.0.1
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  const hostHeader = req.headers.get("host")?.trim().toLowerCase();
  if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader) {
    return true;
  }

  const hostname = parsedOrigin.hostname.toLowerCase();
  return hostname === "127.0.0.1" || hostname === "localhost";
}

export function buildCorsHeaders(
  req: Request,
  corsConfig: string | string[] | null | undefined,
): Record<string, string> {
  const base: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization",
  };

  if (corsConfig === null) {
    return base;
  }

  const resolved = corsConfig === undefined ? DEFAULT_CORS_ORIGIN : corsConfig;
  if (resolved === "*") {
    base["access-control-allow-origin"] = "*";
    return base;
  }

  const allowed = Array.isArray(resolved) ? resolved : parseOriginList(resolved);
  const reqOrigin = req.headers.get("origin")?.trim();
  base["vary"] = "Origin";
  if (reqOrigin && allowed.some((o) => o.toLowerCase() === reqOrigin.toLowerCase())) {
    base["access-control-allow-origin"] = reqOrigin;
  }
  return base;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterMs: number;
}

export interface IpRateLimiter {
  check(ip: string): RateLimitCheckResult;
}

/**
 * Fixed-window in-memory rate limiter keyed by client IP.
 */
export function createIpRateLimiter(config: RateLimitConfig): IpRateLimiter {
  const hits = new Map<string, { count: number; resetAt: number }>();

  function pruneExpired(now: number): void {
    if (hits.size < 1000) {
      return;
    }
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }

  return {
    check(ip: string): RateLimitCheckResult {
      const now = Date.now();
      pruneExpired(now);
      const existing = hits.get(ip);
      if (!existing || now >= existing.resetAt) {
        const resetAt = now + config.windowMs;
        hits.set(ip, { count: 1, resetAt });
        return {
          allowed: true,
          limit: config.maxRequests,
          remaining: Math.max(0, config.maxRequests - 1),
          resetAt,
          retryAfterMs: 0,
        };
      }

      existing.count += 1;
      const allowed = existing.count <= config.maxRequests;
      const remaining = Math.max(0, config.maxRequests - existing.count);
      const retryAfterMs = allowed ? 0 : Math.max(0, existing.resetAt - now);

      return {
        allowed,
        limit: config.maxRequests,
        remaining,
        resetAt: existing.resetAt,
        retryAfterMs,
      };
    },
  };
}

export function defaultRequestLogger(entry: RequestLogEntry): void {
  const clientPart = entry.clientId ? ` client=${entry.clientId}` : "";
  console.log(
    `[control] ${entry.timestamp} ${entry.method} ${entry.path} ${entry.status} ${entry.durationMs}ms ip=${entry.ip}${clientPart}`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts a bearer token from the `Authorization` header, or optionally from
 * the `token` query parameter (used for browser WebSocket upgrades).
 */
export function extractAuthToken(req: Request, allowQueryToken = false): string | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  if (allowQueryToken) {
    const url = new URL(req.url);
    const queryToken = url.searchParams.get("token");
    if (queryToken && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
  }

  return null;
}

/**
 * Constant-time string comparison for auth tokens.
 */
function safeTokenEquals(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isRequestAuthorized(
  req: Request,
  expectedToken: string | undefined,
  options?: { allowQueryToken?: boolean; allowUnauthenticated?: boolean },
): boolean {
  const normalized = expectedToken?.trim();
  if (!normalized) {
    return options?.allowUnauthenticated ?? false;
  }
  const provided = extractAuthToken(req, options?.allowQueryToken ?? false);
  if (!provided) {
    return false;
  }
  return safeTokenEquals(provided, normalized);
}

/**
 * Validates and normalizes an incoming command payload from HTTP or WebSocket.
 */
export function validateCommandPayload(
  input: unknown,
  allowedCommands: ReadonlySet<string> = KNOWN_COMMAND_TYPES,
): ValidationResult<ControlCommand> {
  if (!isPlainObject(input)) {
    return { ok: false, error: "Command body must be a JSON object" };
  }

  const rawType = input["type"];
  if (typeof rawType !== "string" || rawType.trim().length === 0) {
    return { ok: false, error: "Field 'type' is required and must be a non-empty string" };
  }

  const type = rawType.trim();
  if (allowedCommands.size > 0 && !allowedCommands.has(type)) {
    return {
      ok: false,
      error: `Unknown command type '${type}'`,
      details: [`Allowed commands: ${Array.from(allowedCommands).join(", ")}`],
    };
  }

  const details: string[] = [];

  const botId = input["botId"];
  if (botId !== undefined && (typeof botId !== "string" || botId.trim().length === 0)) {
    details.push("Field 'botId' must be a non-empty string when provided");
  }

  const botIds = input["botIds"];
  if (botIds !== undefined) {
    if (
      !Array.isArray(botIds) ||
      botIds.some((id) => typeof id !== "string" || id.trim().length === 0)
    ) {
      details.push("Field 'botIds' must be an array of non-empty strings when provided");
    }
  }

  const squad = input["squad"];
  if (squad !== undefined && (typeof squad !== "string" || squad.trim().length === 0)) {
    details.push("Field 'squad' must be a non-empty string when provided");
  }

  const all = input["all"];
  if (all !== undefined && typeof all !== "boolean") {
    details.push("Field 'all' must be a boolean when provided");
  }

  const payload = input["payload"];
  if (payload !== undefined && !isPlainObject(payload)) {
    details.push("Field 'payload' must be a plain object when provided");
  }

  if (type === "say") {
    const message = isPlainObject(payload) ? payload["message"] : input["message"];
    if (typeof message !== "string" || message.trim().length === 0) {
      details.push("Command 'say' requires a non-empty 'message' string");
    }
  }

  if (details.length > 0) {
    return { ok: false, error: "Invalid command payload", details };
  }

  const rawCommandId = input["commandId"];
  const commandId =
    typeof rawCommandId === "string" && rawCommandId.trim().length > 0
      ? rawCommandId.trim()
      : crypto.randomUUID();

  const normalizedPayload: Record<string, unknown> | undefined = isPlainObject(payload)
    ? payload
    : undefined;

  const command: ControlCommand = {
    commandId,
    type,
    issuedAt: Date.now(),
    ...(typeof botId === "string" ? { botId: botId.trim() } : {}),
    ...(Array.isArray(botIds) ? { botIds: botIds.map((id) => (id as string).trim()) } : {}),
    ...(typeof squad === "string" ? { squad: squad.trim() } : {}),
    ...(typeof all === "boolean" ? { all } : {}),
    ...(normalizedPayload ? { payload: normalizedPayload } : {}),
  };

  return { ok: true, value: command };
}

function jsonResponse(
  req: Request,
  data: unknown,
  status = 200,
  corsConfig: string | string[] | null | undefined = DEFAULT_CORS_ORIGIN,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...buildCorsHeaders(req, corsConfig),
      ...extraHeaders,
    },
  });
}

function filterBots(bots: BotSnapshot[], url: URL): BotSnapshot[] {
  const onlineParam = url.searchParams.get("online");
  const stateParam = url.searchParams.get("state");
  const squadParam = url.searchParams.get("squad");

  return bots.filter((bot) => {
    if (onlineParam === "true" && !bot.online) {
      return false;
    }
    if (onlineParam === "false" && bot.online) {
      return false;
    }
    if (stateParam && bot.state !== stateParam) {
      return false;
    }
    if (squadParam && bot.squad !== squadParam) {
      return false;
    }
    return true;
  });
}

export interface ControlApiHandler {
  handleHttp(req: Request): Promise<Response>;
  handleWsMessage(ws: WsSender, raw: string | Buffer | ArrayBuffer | Uint8Array): Promise<void>;
  buildWelcomePayload(clientId: string): Promise<Record<string, unknown>>;
  checkRateLimit(ip: string): RateLimitCheckResult | null;
  logRequest(entry: RequestLogEntry): void;
}

/**
 * Creates HTTP and WebSocket handlers backed by `TelemetrySource` and `CommandBus`.
 */
export function createControlApi(
  deps: ControlApiDeps,
  options: ControlApiOptions = {},
): ControlApiHandler {
  const startedAt = Date.now();
  const corsConfig =
    options.corsOrigin !== undefined ? options.corsOrigin : resolveCorsConfigFromEnv();
  const allowedCommands = options.allowedCommands ?? KNOWN_COMMAND_TYPES;
  const rateLimitConfig =
    options.rateLimit !== undefined ? options.rateLimit : resolveRateLimitFromEnv();
  const rateLimiter = rateLimitConfig ? createIpRateLimiter(rateLimitConfig) : null;
  const logEnabled =
    options.logRequests ??
    (process.env["CONTROL_LOG_REQUESTS"] !== "false" && process.env["NODE_ENV"] !== "test");
  const logger = options.logger ?? (logEnabled ? defaultRequestLogger : undefined);
  const commandHistory = new Map<string, CommandStatus>();
  const MAX_COMMAND_HISTORY = 500;

  function recordCommand(command: ControlCommand, result: CommandResult): void {
    const correlationId = result.correlationId ?? command.commandId;
    commandHistory.set(command.commandId, {
      commandId: command.commandId,
      correlationId,
      command,
      result,
      updatedAt: Date.now(),
    });
    if (commandHistory.size > MAX_COMMAND_HISTORY) {
      const oldestKey = commandHistory.keys().next().value;
      if (oldestKey !== undefined) {
        commandHistory.delete(oldestKey);
      }
    }
  }

  const fleet =
    deps.fleet ??
    createFleetController(
      {
        telemetry: deps.telemetry,
        bus: deps.bus,
        broadcast: deps.broadcast,
      },
      { maxFleetSize: options.maxFleetSize },
    );

  function checkRateLimit(ip: string): RateLimitCheckResult | null {
    return rateLimiter ? rateLimiter.check(ip) : null;
  }

  function logRequest(entry: RequestLogEntry): void {
    logger?.(entry);
  }

  async function dispatchAndBroadcast(command: ControlCommand): Promise<CommandResult> {
    const result = await deps.bus.dispatch(command);
    recordCommand(command, result);
    if (result.ok) {
      deps.broadcast?.("fleet", {
        type: "command_dispatched",
        command,
        commandId: result.commandId,
        correlationId: result.correlationId ?? result.commandId,
        result,
        timestamp: Date.now(),
      });
    }
    return result;
  }

  async function routeHttp(
    req: Request,
    url: URL,
    rateHeaders: Record<string, string>,
  ): Promise<Response> {
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(req, corsConfig),
      });
    }

    if (req.method === "GET" && pathname === "/health") {
      const bots = await deps.telemetry.listBots();
      const botsOnline = bots.filter((b) => b.online).length;
      const extras = deps.getHealthExtras ? deps.getHealthExtras() : {};
      return jsonResponse(
        req,
        {
          ok: true,
          status: "healthy",
          uptimeMs: Date.now() - startedAt,
          botsTotal: bots.length,
          botsOnline,
          timestamp: Date.now(),
          ...extras,
        },
        200,
        corsConfig,
      );
    }

    const authorized = isRequestAuthorized(req, options.authToken, {
      allowQueryToken: false,
      allowUnauthenticated: options.allowUnauthenticated,
    });
    if (!authorized) {
      return jsonResponse(req, { error: "Unauthorized" }, 401, corsConfig, rateHeaders);
    }

    if (req.method === "GET" && pathname === "/bots") {
      const bots = filterBots(await deps.telemetry.listBots(), url);
      return jsonResponse(
        req,
        {
          bots,
          count: bots.length,
          timestamp: Date.now(),
        },
        200,
        corsConfig,
        rateHeaders,
      );
    }

    if (req.method === "GET" && pathname.startsWith("/bots/")) {
      const rawId = pathname.slice("/bots/".length);
      if (!rawId || rawId.includes("/")) {
        return jsonResponse(req, { error: "Invalid bot id" }, 400, corsConfig, rateHeaders);
      }
      let botId: string;
      try {
        botId = decodeURIComponent(rawId).trim();
      } catch {
        return jsonResponse(req, { error: "Invalid bot id" }, 400, corsConfig, rateHeaders);
      }
      if (!botId) {
        return jsonResponse(req, { error: "Invalid bot id" }, 400, corsConfig, rateHeaders);
      }
      const bot = await deps.telemetry.getBot(botId);
      if (!bot) {
        return jsonResponse(req, { error: "Bot not found", botId }, 404, corsConfig, rateHeaders);
      }
      return jsonResponse(req, { bot, timestamp: Date.now() }, 200, corsConfig, rateHeaders);
    }

    if (req.method === "GET" && pathname.startsWith("/commands/")) {
      const rawId = pathname.slice("/commands/".length);
      if (!rawId || rawId.includes("/")) {
        return jsonResponse(req, { error: "Invalid command id" }, 400, corsConfig, rateHeaders);
      }
      let commandId: string;
      try {
        commandId = decodeURIComponent(rawId).trim();
      } catch {
        return jsonResponse(req, { error: "Invalid command id" }, 400, corsConfig, rateHeaders);
      }
      if (!commandId) {
        return jsonResponse(req, { error: "Invalid command id" }, 400, corsConfig, rateHeaders);
      }
      const busStatus = await deps.bus.getCommand?.(commandId);
      const localStatus = commandHistory.get(commandId);
      if (!busStatus && !localStatus) {
        return jsonResponse(
          req,
          { error: "Command not found", commandId },
          404,
          corsConfig,
          rateHeaders,
        );
      }
      const merged: CommandStatus = {
        commandId,
        correlationId: busStatus?.correlationId ?? localStatus?.correlationId ?? commandId,
        ...(localStatus?.command ? { command: localStatus.command } : {}),
        ...(localStatus?.result ? { result: localStatus.result } : {}),
        ...busStatus,
        updatedAt: busStatus?.updatedAt ?? localStatus?.updatedAt ?? Date.now(),
      };
      return jsonResponse(
        req,
        {
          ...merged,
          timestamp: Date.now(),
        },
        200,
        corsConfig,
        rateHeaders,
      );
    }

    if (req.method === "GET" && pathname === "/fleet") {
      const allBots = await deps.telemetry.listBots();
      const bots = filterBots(allBots, url);
      const telemetrySummary = deps.telemetry.getSummary
        ? await deps.telemetry.getSummary()
        : undefined;
      const snapshot = await fleet.getStatus();
      const bySquad: Record<string, { total: number; online: number }> = {};
      for (const bot of allBots) {
        if (bot.squad) {
          const entry = bySquad[bot.squad] ?? { total: 0, online: 0 };
          entry.total += 1;
          if (bot.online) entry.online += 1;
          bySquad[bot.squad] = entry;
        }
      }
      return jsonResponse(
        req,
        {
          ...snapshot,
          fleet: {
            ...snapshot.counts,
            bySquad,
            ...(telemetrySummary ?? {}),
          },
          bots,
          count: bots.length,
        },
        200,
        corsConfig,
        rateHeaders,
      );
    }

    if (req.method === "POST" && pathname === "/fleet/ramp") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse(req, { error: "Invalid JSON body" }, 400, corsConfig, rateHeaders);
      }

      const validation = validateRampPayload(body, { maxFleetSize: fleet.maxFleetSize });
      if (!validation.ok) {
        return jsonResponse(
          req,
          {
            error: validation.error,
            ...(validation.details ? { details: validation.details } : {}),
          },
          400,
          corsConfig,
          rateHeaders,
        );
      }

      try {
        const result = await fleet.ramp(validation.value);
        return jsonResponse(req, result, 200, corsConfig, rateHeaders);
      } catch {
        return jsonResponse(req, { error: "Fleet ramp failed" }, 500, corsConfig, rateHeaders);
      }
    }

    if (req.method === "POST" && pathname === "/fleet/canary") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse(req, { error: "Invalid JSON body" }, 400, corsConfig, rateHeaders);
      }

      const validation = validateCanaryPayload(body, { maxFleetSize: fleet.maxFleetSize });
      if (!validation.ok) {
        return jsonResponse(
          req,
          {
            error: validation.error,
            ...(validation.details ? { details: validation.details } : {}),
          },
          400,
          corsConfig,
          rateHeaders,
        );
      }

      try {
        const result = await fleet.canary(validation.value);
        return jsonResponse(req, result, 200, corsConfig, rateHeaders);
      } catch {
        return jsonResponse(req, { error: "Fleet canary failed" }, 500, corsConfig, rateHeaders);
      }
    }

    if (req.method === "POST" && pathname === "/fleet/stop-all") {
      let body: unknown = undefined;
      try {
        const rawText = await req.text();
        if (rawText.trim().length > 0) {
          body = JSON.parse(rawText);
        }
      } catch {
        return jsonResponse(req, { error: "Invalid JSON body" }, 400, corsConfig, rateHeaders);
      }

      const validation = validateStopAllPayload(body);
      if (!validation.ok) {
        return jsonResponse(
          req,
          {
            error: validation.error,
            ...(validation.details ? { details: validation.details } : {}),
          },
          400,
          corsConfig,
          rateHeaders,
        );
      }

      try {
        const result = await fleet.stopAll(validation.value);
        const status = result.ok ? 200 : 422;
        return jsonResponse(req, result, status, corsConfig, rateHeaders);
      } catch {
        return jsonResponse(req, { error: "Fleet stop-all failed" }, 500, corsConfig, rateHeaders);
      }
    }

    if (req.method === "POST" && pathname === "/commands") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse(req, { error: "Invalid JSON body" }, 400, corsConfig, rateHeaders);
      }

      const validation = validateCommandPayload(body, allowedCommands);
      if (!validation.ok) {
        return jsonResponse(
          req,
          {
            error: validation.error,
            ...(validation.details ? { details: validation.details } : {}),
          },
          400,
          corsConfig,
          rateHeaders,
        );
      }

      try {
        const result = await dispatchAndBroadcast(validation.value);
        const status = result.ok ? 200 : 422;
        return jsonResponse(
          req,
          {
            ok: result.ok,
            commandId: result.commandId,
            correlationId: result.correlationId ?? result.commandId,
            command: validation.value,
            result,
          },
          status,
          corsConfig,
          rateHeaders,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : "Command dispatch failed";
        return jsonResponse(req, { error: message }, 500, corsConfig, rateHeaders);
      }
    }

    return jsonResponse(req, { error: "Not found" }, 404, corsConfig, rateHeaders);
  }

  async function handleHttp(req: Request): Promise<Response> {
    const startMs = Date.now();
    const url = new URL(req.url);
    const ip = deps.getClientIp ? deps.getClientIp(req) : "unknown";
    let rateHeaders: Record<string, string> = {};
    let response: Response;

    const shouldRateLimit = req.method !== "OPTIONS" && url.pathname !== "/health";
    if (shouldRateLimit) {
      const rateResult = checkRateLimit(ip);
      if (rateResult) {
        rateHeaders = {
          "x-ratelimit-limit": String(rateResult.limit),
          "x-ratelimit-remaining": String(rateResult.remaining),
          "x-ratelimit-reset": String(Math.ceil(rateResult.resetAt / 1000)),
        };
        if (!rateResult.allowed) {
          const retryAfterSec = Math.max(1, Math.ceil(rateResult.retryAfterMs / 1000));
          response = jsonResponse(
            req,
            { error: "Too Many Requests", retryAfterMs: rateResult.retryAfterMs },
            429,
            corsConfig,
            {
              ...rateHeaders,
              "retry-after": String(retryAfterSec),
            },
          );
          logRequest({
            timestamp: new Date().toISOString(),
            method: req.method,
            path: url.pathname,
            status: response.status,
            durationMs: Date.now() - startMs,
            ip,
          });
          return response;
        }
      }
    }

    response = await routeHttp(req, url, rateHeaders);
    logRequest({
      timestamp: new Date().toISOString(),
      method: req.method,
      path: url.pathname,
      status: response.status,
      durationMs: Date.now() - startMs,
      ip,
    });
    return response;
  }

  async function buildWelcomePayload(clientId: string): Promise<Record<string, unknown>> {
    const bots = await deps.telemetry.listBots();
    return {
      type: "welcome",
      clientId,
      bots,
      timestamp: Date.now(),
    };
  }

  async function handleWsMessage(
    ws: WsSender,
    raw: string | Buffer | ArrayBuffer | Uint8Array,
  ): Promise<void> {
    const text =
      typeof raw === "string"
        ? raw
        : new TextDecoder().decode(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "Invalid JSON", timestamp: Date.now() }));
      return;
    }

    if (!isPlainObject(parsed)) {
      ws.send(
        JSON.stringify({
          type: "error",
          error: "WebSocket message must be a JSON object",
          timestamp: Date.now(),
        }),
      );
      return;
    }

    const msgType = parsed["type"];
    const requestId =
      typeof parsed["requestId"] === "string" ? parsed["requestId"] : undefined;

    if (msgType === "ping") {
      ws.send(
        JSON.stringify({
          type: "pong",
          ...(requestId ? { requestId } : {}),
          timestamp: Date.now(),
        }),
      );
      return;
    }

    if (msgType === "snapshot") {
      const bots = await deps.telemetry.listBots();
      ws.send(
        JSON.stringify({
          type: "fleet_snapshot",
          bots,
          ...(requestId ? { requestId } : {}),
          timestamp: Date.now(),
        }),
      );
      return;
    }

    // Accept either `{ type: "command", command: { ... } }` or a direct command object.
    const candidate =
      msgType === "command" && parsed["command"] !== undefined ? parsed["command"] : parsed;

    const validation = validateCommandPayload(candidate, allowedCommands);
    if (!validation.ok) {
      ws.send(
        JSON.stringify({
          type: "command_error",
          ...(requestId ? { requestId } : {}),
          error: validation.error,
          ...(validation.details ? { details: validation.details } : {}),
          timestamp: Date.now(),
        }),
      );
      return;
    }

    try {
      const result = await dispatchAndBroadcast(validation.value);
      const correlationId = result.correlationId ?? result.commandId;
      if (!result.ok) {
        ws.send(
          JSON.stringify({
            type: "command_error",
            ...(requestId ? { requestId } : {}),
            commandId: result.commandId,
            correlationId,
            error: result.error ?? "Command dispatch failed",
            command: validation.value,
            result,
            timestamp: Date.now(),
          }),
        );
        return;
      }
      ws.send(
        JSON.stringify({
          type: "command_ack",
          ...(requestId ? { requestId } : {}),
          commandId: result.commandId,
          correlationId,
          ok: true,
          command: validation.value,
          result,
          timestamp: Date.now(),
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Command dispatch failed";
      ws.send(
        JSON.stringify({
          type: "command_error",
          ...(requestId ? { requestId } : {}),
          error: message,
          timestamp: Date.now(),
        }),
      );
    }
  }

  return {
    handleHttp,
    handleWsMessage,
    buildWelcomePayload,
    checkRateLimit,
    logRequest,
  };
}
