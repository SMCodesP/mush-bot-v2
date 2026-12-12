/**
 * Hive: liga o control plane HTTP/WS (`server.ts`) ao barramento tipado
 * (`bus.ts`). Sem este adaptador a API aceitava comandos e não movia ninguém.
 *
 * Também é o ponto de registro dos workers: `registerBot(nick, handler)` faz o
 * worker receber as ordens daquele bot.
 */

import type {
  BotPosition,
  CommandBus,
  CommandEvent,
  CommandResult,
  CommandStatus,
  ControlCommand,
  ValidationResult,
} from "./api.ts";
import { ControlBus } from "./bus.ts";
import {
  startControlServer,
  type ControlServerHandle,
  type ControlServerOptions,
} from "./server.ts";
import { TelemetryCollector } from "./telemetry.ts";
import type {
  CommandHandler,
  CommandInput,
  CommandTarget,
  TelemetryEvent as BusTelemetryEvent,
} from "./types.ts";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function number(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function vec3(value: unknown): { x: number; y: number; z: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const x = number(record["x"]);
  const y = number(record["y"]);
  const z = number(record["z"]);
  return x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : undefined;
}

function targetOf(command: ControlCommand): CommandTarget | null {
  if (command.all === true) return { kind: "all" };
  if (text(command.squad)) return { kind: "squad", squadId: text(command.squad)! };
  if (Array.isArray(command.botIds) && command.botIds.length > 0) {
    const botIds = command.botIds.filter((id) => typeof id === "string" && id.trim() !== "");
    return botIds.length > 0 ? { kind: "bots", botIds } : null;
  }
  if (text(command.botId)) return { kind: "bot", botId: text(command.botId)! };
  return null;
}

function fail(command: ControlCommand, error: string): CommandResult {
  return { ok: false, commandId: command.commandId, error };
}

export class HiveCommandAdapter implements CommandBus {
  private readonly correlationByCommandId = new Map<string, string>();
  private readonly maxTrackedCommands = 500;

  constructor(readonly bus: ControlBus) {}

  dispatch(command: ControlCommand): CommandResult {
    const target = targetOf(command);
    if (!target) {
      return fail(command, "alvo ausente (botId, botIds, squad ou all)");
    }

    const payload = command.payload ?? {};
    const type = command.type.trim().toLowerCase();
    let input: CommandInput;

    switch (type) {
      case "follow": {
        const leaderId =
          text(payload["leaderId"]) ?? text(payload["leader"]) ?? text(payload["player"]);
        if (!leaderId) return fail(command, "FOLLOW precisa de leaderId/leader/player");
        const formation = text(payload["formation"]);
        input = {
          id: command.commandId,
          type: "FOLLOW",
          target,
          payload: {
            leaderId,
            ...(number(payload["distance"]) !== undefined
              ? { distance: number(payload["distance"]) }
              : {}),
            ...(formation === "ring" || formation === "column" ? { formation } : {}),
          },
        };
        break;
      }

      case "attack":
      case "atacar": {
        const targetId =
          text(payload["targetId"]) ?? text(payload["target"]) ?? text(payload["player"]);
        if (!targetId) return fail(command, "ATTACK precisa de targetId/target/player");
        const mode = text(payload["mode"]);
        input = {
          id: command.commandId,
          type: "ATTACK",
          target,
          payload: {
            targetId,
            ...(mode === "focus" || mode === "surround" || mode === "pressure"
              ? { mode }
              : {}),
          },
        };
        break;
      }

      case "stop": {
        input = {
          id: command.commandId,
          type: "STOP",
          target,
          payload: { reason: text(payload["reason"]) },
        };
        break;
      }

      case "regroup": {
        input = {
          id: command.commandId,
          type: "REGROUP",
          target,
          payload: {
            ...(vec3(payload["position"]) !== undefined
              ? { position: vec3(payload["position"]) }
              : {}),
            ...(text(payload["leaderId"]) !== undefined
              ? { leaderId: text(payload["leaderId"]) }
              : {}),
            ...(number(payload["radius"]) !== undefined
              ? { radius: number(payload["radius"]) }
              : {}),
          },
        };
        break;
      }

      case "heal": {
        input = {
          id: command.commandId,
          type: "HEAL",
          target,
          payload: {
            ...(number(payload["minHealth"]) !== undefined
              ? { minHealth: number(payload["minHealth"]) }
              : {}),
            ...(bool(payload["refill"]) !== undefined ? { refill: bool(payload["refill"]) } : {}),
          },
        };
        break;
      }

      case "set_leader": {
        const leaderId = text(payload["leaderId"]) ?? text(payload["leader"]);
        if (!leaderId) return fail(command, "SET_LEADER precisa de leaderId");
        input = { id: command.commandId, type: "SET_LEADER", target, payload: { leaderId } };
        break;
      }

      case "set_target":
      case "set_squad_target": {
        const squadId =
          text(command.squad) ?? text(payload["squadId"]) ?? text(payload["squad"]);
        if (!squadId) return fail(command, "SET_SQUAD_TARGET precisa de squadId");
        const rawTarget = payload["targetId"] ?? payload["target"];
        const targetId = rawTarget === null ? null : text(rawTarget);
        if (targetId === undefined) {
          return fail(command, "SET_SQUAD_TARGET precisa de targetId (ou null para limpar)");
        }
        input = {
          id: command.commandId,
          type: "SET_SQUAD_TARGET",
          target,
          payload: { squadId, targetId },
        };
        break;
      }

      default:
        return fail(command, `comando não suportado: ${command.type}`);
    }

    try {
      // O payload de cada case já foi validado acima; o cast fecha a união.
      const result = this.bus.publish(input as CommandInput);
      this.correlationByCommandId.set(result.commandId, result.correlationId);
      if (this.correlationByCommandId.size > this.maxTrackedCommands) {
        const oldestKey = this.correlationByCommandId.keys().next().value;
        if (oldestKey !== undefined) {
          this.correlationByCommandId.delete(oldestKey);
        }
      }
      return {
        ok: true,
        commandId: result.commandId,
        correlationId: result.correlationId,
        acceptedBy: result.botIds,
        message: `enfileirado para ${result.queuedCount} bot(s)`,
      };
    } catch (error) {
      return fail(command, error instanceof Error ? error.message : String(error));
    }
  }

  getCommand(commandId: string): CommandStatus | undefined {
    const correlationId = this.correlationByCommandId.get(commandId) ?? commandId;
    const summary = this.bus.getCorrelation(correlationId);
    if (!summary) return undefined;
    return {
      commandId: summary.commandId,
      correlationId: summary.correlationId,
      correlation: { ...summary },
      updatedAt: Date.now(),
    };
  }

  subscribe(listener: (event: CommandEvent) => void): () => void {
    const typeMap: Partial<Record<BusTelemetryEvent["type"], CommandEvent["type"]>> = {
      "command:acked": "command_acked",
      "command:completed": "command_completed",
      "command:failed": "command_failed",
      "command:expired": "command_expired",
      "command:dropped": "command_dropped",
    };

    return this.bus.onTelemetry((event) => {
      const mappedType = typeMap[event.type];
      if (!mappedType) return;
      queueMicrotask(() => {
        listener({
          type: mappedType,
          ...("commandId" in event ? { commandId: event.commandId } : {}),
          ...("correlationId" in event ? { correlationId: event.correlationId } : {}),
          ...("botId" in event ? { botId: event.botId } : {}),
          ...("commandType" in event ? { commandType: event.commandType } : {}),
          ...("durationMs" in event ? { durationMs: event.durationMs } : {}),
          ...("error" in event ? { error: event.error } : {}),
          ...("reason" in event ? { error: event.reason } : {}),
          timestamp: event.timestamp,
        });
      });
    });
  }
}

export interface ValidatedWorkerBotSnapshot {
  nick: string;
  phase: string;
  attempts: number;
  proxy?: string;
  health?: number;
  food?: number;
  ping?: number;
  squad?: string;
  target?: string | null;
  position?: BotPosition;
}

export interface ValidatedWorkerSnapshot {
  type: "worker_snapshot";
  pid?: number;
  bots: ValidatedWorkerBotSnapshot[];
}

export interface WorkerSnapshotIngestResult {
  ok: boolean;
  upserted: number;
  online: number;
  onlineNicks: string[];
  error?: string;
  details?: string[];
}

/**
 * Validates an incoming `worker_snapshot` IPC message from a worker process.
 */
export function validateWorkerSnapshot(input: unknown): ValidationResult<ValidatedWorkerSnapshot> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: "worker_snapshot must be a plain object" };
  }
  const record = input as Record<string, unknown>;
  if (record["type"] !== "worker_snapshot") {
    return { ok: false, error: "Message type must be 'worker_snapshot'" };
  }

  let pid: number | undefined;
  if (record["pid"] !== undefined) {
    if (
      typeof record["pid"] !== "number" ||
      !Number.isFinite(record["pid"]) ||
      record["pid"] < 0
    ) {
      return { ok: false, error: "Field 'pid' must be a non-negative finite number" };
    }
    pid = record["pid"];
  }

  const rawBots = record["bots"];
  if (!Array.isArray(rawBots)) {
    return { ok: false, error: "Field 'bots' must be an array" };
  }

  const details: string[] = [];
  const bots: ValidatedWorkerBotSnapshot[] = [];

  for (let i = 0; i < rawBots.length; i += 1) {
    const rawBot = rawBots[i];
    if (typeof rawBot !== "object" || rawBot === null || Array.isArray(rawBot)) {
      details.push(`bots[${i}] must be a plain object`);
      continue;
    }
    const bot = rawBot as Record<string, unknown>;
    const nick = text(bot["nick"]);
    if (!nick) {
      details.push(`bots[${i}].nick must be a non-empty string`);
      continue;
    }
    const phase = text(bot["phase"]);
    if (!phase) {
      details.push(`bots[${i}].phase must be a non-empty string`);
      continue;
    }

    let attempts = 0;
    if (bot["attempts"] !== undefined) {
      const parsedAttempts = number(bot["attempts"]);
      if (parsedAttempts === undefined || parsedAttempts < 0) {
        details.push(`bots[${i}].attempts must be a non-negative number`);
        continue;
      }
      attempts = parsedAttempts;
    }

    const rawProxy = bot["proxy"];
    if (rawProxy !== undefined && rawProxy !== null && typeof rawProxy !== "string") {
      details.push(`bots[${i}].proxy must be a string or null`);
      continue;
    }

    const proxy = typeof rawProxy === "string" && rawProxy.trim().length > 0 ? rawProxy.trim() : undefined;
    const health = number(bot["health"]);
    const food = number(bot["food"]);
    const ping = number(bot["ping"]);
    const squad = text(bot["squad"]);
    const target = bot["target"] === null ? null : text(bot["target"]);
    const position = vec3(bot["position"]);

    bots.push({
      nick,
      phase,
      attempts,
      ...(proxy !== undefined ? { proxy } : {}),
      ...(health !== undefined ? { health } : {}),
      ...(food !== undefined ? { food } : {}),
      ...(ping !== undefined ? { ping } : {}),
      ...(squad !== undefined ? { squad } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(position !== undefined ? { position } : {}),
    });
  }

  if (details.length > 0) {
    return { ok: false, error: "Invalid worker_snapshot bots payload", details };
  }

  return {
    ok: true,
    value: {
      type: "worker_snapshot",
      ...(pid !== undefined ? { pid } : {}),
      bots,
    },
  };
}

export type HiveTelemetry = TelemetryCollector;

export interface HiveOptions {
  bus?: ControlBus;
  telemetry?: HiveTelemetry;
  server?: Omit<ControlServerOptions, "bus" | "telemetry">;
  onLaunchBot?: ControlServerOptions["onLaunchBot"];
  onStopAll?: ControlServerOptions["onStopAll"];
}

export interface HiveHandle extends ControlServerHandle {
  bus: ControlBus;
  adapter: HiveCommandAdapter;
  telemetry: HiveTelemetry;
  registerBot(botId: string, handler: CommandHandler): () => void;
  registerSquad(squadId: string, botIds: string[]): void;
  ingestWorkerSnapshot(input: unknown): WorkerSnapshotIngestResult;
}

export function createHive(options: HiveOptions = {}): HiveHandle {
  const bus = options.bus ?? new ControlBus();
  const telemetry = options.telemetry ?? new TelemetryCollector();
  const adapter = new HiveCommandAdapter(bus);
  const handle = startControlServer({
    ...options.server,
    onLaunchBot: options.onLaunchBot ?? options.server?.onLaunchBot,
    onStopAll: options.onStopAll ?? options.server?.onStopAll,
    bus: adapter,
    telemetry,
  });

  const ingestWorkerSnapshot = (input: unknown): WorkerSnapshotIngestResult => {
    const validation = validateWorkerSnapshot(input);
    if (!validation.ok) {
      return {
        ok: false,
        upserted: 0,
        online: 0,
        onlineNicks: [],
        error: validation.error,
        details: validation.details,
      };
    }

    const now = Date.now();
    const onlineNicks: string[] = [];
    for (const bot of validation.value.bots) {
      const online = bot.phase === "online";
      if (online) {
        onlineNicks.push(bot.nick);
      }
      telemetry.upsertBot({
        id: bot.nick,
        nick: bot.nick,
        state: bot.phase,
        online,
        updatedAt: now,
        ...(bot.proxy !== undefined ? { proxy: bot.proxy } : {}),
        ...(bot.health !== undefined ? { health: bot.health } : {}),
        ...(bot.food !== undefined ? { food: bot.food } : {}),
        ...(bot.ping !== undefined ? { ping: bot.ping } : {}),
        ...(bot.squad !== undefined ? { squad: bot.squad } : {}),
        ...(bot.target !== undefined ? { target: bot.target } : {}),
        ...(bot.position !== undefined ? { position: bot.position } : {}),
        metrics: {
          attempts: bot.attempts,
          ...(validation.value.pid !== undefined ? { pid: validation.value.pid } : {}),
        },
      });
    }

    return {
      ok: true,
      upserted: validation.value.bots.length,
      online: onlineNicks.length,
      onlineNicks,
    };
  };

  return {
    ...handle,
    bus,
    adapter,
    telemetry,
    registerBot: (botId, handler) => bus.subscribe(botId, handler),
    registerSquad: (squadId, botIds) => bus.registerSquad(squadId, botIds),
    ingestWorkerSnapshot,
  };
}

/**
 * Entry point do container `MODE=hive` (Docker) e de `bun src/control/hive.ts`.
 * Sem workers registrados o servidor sobe, mas as ordens ficam na fila.
 */
if (import.meta.main) {
  const port = Number(process.env["CONTROL_PORT"] ?? 8787);
  const hostname = process.env["CONTROL_HOST"] ?? "127.0.0.1";
  const token = process.env["CONTROL_TOKEN"];
  const hive = createHive({
    server: {
      port: Number.isFinite(port) ? port : 8787,
      hostname,
      authToken: token && token.trim() ? token.trim() : undefined,
    },
  });
  console.log(`[hive] ${hive.url} (ws ${hive.wsUrl})`);
  const shutdown = (): void => {
    hive.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
