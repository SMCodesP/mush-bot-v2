import type { BotSnapshot, CommandBus, TelemetrySource, ValidationResult } from "./api.ts";

export type FleetStatus = "idle" | "ramping" | "running" | "canary" | "stopped";

export interface FleetRampInput {
  count: number;
  staggerMs: number;
}

export interface FleetCanaryInput {
  count: number;
  staggerMs: number;
}

export interface FleetStopAllInput {
  reason?: string;
}

export interface FleetCounts {
  total: number;
  online: number;
  offline: number;
  target: number;
  launched: number;
  byState: Record<string, number>;
}

export interface FleetRampState {
  active: boolean;
  targetCount: number;
  launchedCount: number;
  staggerMs: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface FleetCanaryState {
  active: boolean;
  targetCount: number;
  launchedCount: number;
  staggerMs: number;
  botIds: string[];
  startedAt: number | null;
  completedAt: number | null;
}

export interface FleetStopAllRecord {
  timestamp: number;
  reason?: string;
  commandId: string;
  acceptedBy?: string[];
}

export interface FleetSnapshot {
  ok: true;
  status: FleetStatus;
  counts: FleetCounts;
  ramp: FleetRampState;
  canary: FleetCanaryState;
  lastStopAll: FleetStopAllRecord | null;
  timestamp: number;
}

export interface FleetRampResult {
  ok: boolean;
  status: FleetStatus;
  count: number;
  staggerMs: number;
  launchedCount: number;
  startedAt: number;
  completedAt: number | null;
  error?: string;
}

export interface FleetCanaryResult {
  ok: boolean;
  status: FleetStatus;
  count: number;
  staggerMs: number;
  launchedCount: number;
  botIds: string[];
  startedAt: number;
  completedAt: number | null;
  error?: string;
}

export interface FleetStopAllResult {
  ok: boolean;
  status: FleetStatus;
  commandId: string;
  acceptedBy?: string[];
  error?: string;
  cancelledRamp: boolean;
  cancelledCanary: boolean;
  timestamp: number;
}

export interface FleetValidationOptions {
  maxFleetSize?: number;
  defaultStaggerMs?: number;
}

export interface FleetControllerDeps {
  telemetry: TelemetrySource;
  bus: CommandBus;
  broadcast?: (topic: string, message: unknown) => void;
  onLaunchBot?: (info: {
    index: number;
    botId: string;
    mode: "ramp" | "canary";
  }) => void | Promise<void>;
  onStopAll?: (info: { reason?: string }) => void | Promise<void>;
}

export interface FleetControllerOptions {
  maxFleetSize?: number;
  now?: () => number;
}

export interface FleetController {
  readonly maxFleetSize: number;
  getStatus(): Promise<FleetSnapshot>;
  ramp(input: FleetRampInput): Promise<FleetRampResult>;
  canary(input: FleetCanaryInput): Promise<FleetCanaryResult>;
  stopAll(input?: FleetStopAllInput): Promise<FleetStopAllResult>;
  dispose(): void;
}

const DEFAULT_MAX_FLEET_SIZE = 500;
const DEFAULT_RAMP_STAGGER_MS = 1000;
const DEFAULT_CANARY_STAGGER_MS = 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateCount(
  rawCount: unknown,
  maxFleetSize: number,
  details: string[],
): number | undefined {
  if (typeof rawCount !== "number" || !Number.isInteger(rawCount)) {
    details.push("Field 'count' is required and must be an integer");
    return undefined;
  }
  if (rawCount < 1 || rawCount > maxFleetSize) {
    details.push(`Field 'count' must be between 1 and ${maxFleetSize}`);
    return undefined;
  }
  return rawCount;
}

function validateStaggerMs(
  rawStagger: unknown,
  defaultStaggerMs: number,
  details: string[],
): number | undefined {
  if (rawStagger === undefined) {
    return defaultStaggerMs;
  }
  if (typeof rawStagger !== "number" || !Number.isFinite(rawStagger) || rawStagger < 0) {
    details.push("Field 'staggerMs' must be a finite non-negative number");
    return undefined;
  }
  return rawStagger;
}

export function validateRampPayload(
  input: unknown,
  options: FleetValidationOptions = {},
): ValidationResult<FleetRampInput> {
  if (!isPlainObject(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const maxFleetSize = options.maxFleetSize ?? DEFAULT_MAX_FLEET_SIZE;
  const defaultStaggerMs = options.defaultStaggerMs ?? DEFAULT_RAMP_STAGGER_MS;
  const details: string[] = [];

  const count = validateCount(input["count"], maxFleetSize, details);
  const staggerMs = validateStaggerMs(input["staggerMs"], defaultStaggerMs, details);

  if (details.length > 0 || count === undefined || staggerMs === undefined) {
    return { ok: false, error: "Invalid ramp payload", details };
  }

  return { ok: true, value: { count, staggerMs } };
}

export function validateCanaryPayload(
  input: unknown,
  options: FleetValidationOptions = {},
): ValidationResult<FleetCanaryInput> {
  if (!isPlainObject(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const maxFleetSize = options.maxFleetSize ?? DEFAULT_MAX_FLEET_SIZE;
  const defaultStaggerMs = options.defaultStaggerMs ?? DEFAULT_CANARY_STAGGER_MS;
  const details: string[] = [];

  const count = validateCount(input["count"], maxFleetSize, details);
  const staggerMs = validateStaggerMs(input["staggerMs"], defaultStaggerMs, details);

  if (details.length > 0 || count === undefined || staggerMs === undefined) {
    return { ok: false, error: "Invalid canary payload", details };
  }

  return { ok: true, value: { count, staggerMs } };
}

export function validateStopAllPayload(input: unknown): ValidationResult<FleetStopAllInput> {
  if (input === undefined || input === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(input)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const rawReason = input["reason"];
  if (rawReason !== undefined) {
    if (typeof rawReason !== "string" || rawReason.trim().length === 0) {
      return {
        ok: false,
        error: "Invalid stop-all payload",
        details: ["Field 'reason' must be a non-empty string when provided"],
      };
    }
    return { ok: true, value: { reason: rawReason.trim() } };
  }

  return { ok: true, value: {} };
}

function snapshotBots(bots: readonly BotSnapshot[]): BotSnapshot[] {
  return Array.from(bots, (bot) => ({ ...bot }));
}

function summarizeBots(
  bots: readonly BotSnapshot[],
  target: number,
  launched: number,
): FleetCounts {
  let online = 0;
  const byState: Record<string, number> = {};

  for (const bot of bots) {
    if (bot.online) {
      online += 1;
    }
    byState[bot.state] = (byState[bot.state] ?? 0) + 1;
  }

  return {
    total: bots.length,
    online,
    offline: bots.length - online,
    target,
    launched,
    byState,
  };
}

export function createFleetController(
  deps: FleetControllerDeps,
  options: FleetControllerOptions = {},
): FleetController {
  const maxFleetSize = options.maxFleetSize ?? DEFAULT_MAX_FLEET_SIZE;
  const now = options.now ?? (() => Date.now());

  let status: FleetStatus = "idle";
  let targetCount = 0;
  let launchedCount = 0;
  let generation = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  let rampState: FleetRampState = {
    active: false,
    targetCount: 0,
    launchedCount: 0,
    staggerMs: DEFAULT_RAMP_STAGGER_MS,
    startedAt: null,
    completedAt: null,
  };

  let canaryState: FleetCanaryState = {
    active: false,
    targetCount: 0,
    launchedCount: 0,
    staggerMs: DEFAULT_CANARY_STAGGER_MS,
    botIds: [],
    startedAt: null,
    completedAt: null,
  };

  let lastStopAll: FleetStopAllRecord | null = null;

  function clearTimers(): void {
    generation += 1;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
  }

  function settleFailure(
    mode: "ramp" | "canary",
    index: number,
    botId: string,
    total: number,
    err: unknown,
  ): string {
    const errorMessage = err instanceof Error ? err.message : String(err);
    clearTimers();
    const failedAt = now();
    status = launchedCount > 0 ? "running" : "idle";
    if (mode === "ramp") {
      rampState = {
        ...rampState,
        active: false,
        completedAt: failedAt,
      };
    } else {
      canaryState = {
        ...canaryState,
        active: false,
        completedAt: failedAt,
      };
    }
    deps.broadcast?.("fleet", {
      type: mode === "ramp" ? "fleet_ramp_failed" : "fleet_canary_failed",
      index,
      botId,
      launchedCount,
      targetCount: total,
      error: errorMessage,
      timestamp: failedAt,
    });
    return errorMessage;
  }

  async function launchStep(
    expectedGen: number,
    index: number,
    total: number,
    botId: string,
    mode: "ramp" | "canary",
  ): Promise<{ ok: boolean; error?: string }> {
    if (expectedGen !== generation) {
      return { ok: false };
    }

    try {
      if (deps.onLaunchBot) {
        await deps.onLaunchBot({ index, botId, mode });
      }
    } catch (err) {
      if (expectedGen !== generation) {
        return { ok: false };
      }
      const error = settleFailure(mode, index, botId, total, err);
      return { ok: false, error };
    }

    if (expectedGen !== generation) {
      return { ok: false };
    }

    launchedCount += 1;
    if (mode === "ramp") {
      rampState = {
        ...rampState,
        launchedCount,
        ...(launchedCount >= total ? { active: false, completedAt: now() } : {}),
      };
      if (launchedCount >= total) {
        status = "running";
        deps.broadcast?.("fleet", {
          type: "fleet_ramp_completed",
          count: total,
          launchedCount,
          timestamp: now(),
        });
      }
    } else {
      canaryState = {
        ...canaryState,
        launchedCount,
        ...(launchedCount >= total ? { active: false, completedAt: now() } : {}),
      };
      if (launchedCount >= total) {
        deps.broadcast?.("fleet", {
          type: "fleet_canary_completed",
          count: total,
          launchedCount,
          botIds: canaryState.botIds,
          timestamp: now(),
        });
      }
    }
    return { ok: true };
  }

  async function scheduleStaggered(
    mode: "ramp" | "canary",
    botIds: string[],
    staggerMs: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const expectedGen = generation;
    const total = botIds.length;

    if (staggerMs === 0) {
      for (let i = 0; i < total; i += 1) {
        if (expectedGen !== generation) {
          return { ok: false };
        }
        const stepResult = await launchStep(expectedGen, i, total, botIds[i]!, mode);
        if (!stepResult.ok) {
          return stepResult;
        }
      }
      return { ok: true };
    }

    // Launch the first bot immediately, then stagger the remaining ones.
    const firstResult = await launchStep(expectedGen, 0, total, botIds[0]!, mode);
    if (!firstResult.ok || expectedGen !== generation) {
      return firstResult;
    }

    for (let i = 1; i < total; i += 1) {
      const botId = botIds[i]!;
      const timer = setTimeout(() => {
        timers.delete(timer);
        void launchStep(expectedGen, i, total, botId, mode);
      }, i * staggerMs);
      timers.add(timer);
    }
    return { ok: true };
  }

  async function getStatus(): Promise<FleetSnapshot> {
    const bots = snapshotBots(await deps.telemetry.listBots());
    return {
      ok: true,
      status,
      counts: summarizeBots(bots, targetCount, launchedCount),
      ramp: { ...rampState },
      canary: { ...canaryState, botIds: [...canaryState.botIds] },
      lastStopAll: lastStopAll
        ? {
            ...lastStopAll,
            ...(lastStopAll.acceptedBy ? { acceptedBy: [...lastStopAll.acceptedBy] } : {}),
          }
        : null,
      timestamp: now(),
    };
  }

  async function ramp(input: FleetRampInput): Promise<FleetRampResult> {
    clearTimers();
    const expectedGen = generation;
    const startedAt = now();
    status = "ramping";
    targetCount = input.count;
    launchedCount = 0;

    canaryState = {
      ...canaryState,
      active: false,
    };
    rampState = {
      active: true,
      targetCount: input.count,
      launchedCount: 0,
      staggerMs: input.staggerMs,
      startedAt,
      completedAt: null,
    };

    deps.broadcast?.("fleet", {
      type: "fleet_ramp_started",
      count: input.count,
      staggerMs: input.staggerMs,
      timestamp: startedAt,
    });

    let bots: BotSnapshot[];
    try {
      bots = snapshotBots(await deps.telemetry.listBots());
    } catch (err) {
      if (expectedGen === generation) {
        const error = settleFailure("ramp", 0, "telemetry", input.count, err);
        return {
          ok: false,
          status,
          count: input.count,
          staggerMs: input.staggerMs,
          launchedCount: rampState.launchedCount,
          startedAt,
          completedAt: rampState.completedAt,
          error,
        };
      }
      return {
        ok: true,
        status,
        count: input.count,
        staggerMs: input.staggerMs,
        launchedCount: rampState.launchedCount,
        startedAt,
        completedAt: rampState.completedAt,
      };
    }

    if (expectedGen !== generation) {
      return {
        ok: true,
        status,
        count: input.count,
        staggerMs: input.staggerMs,
        launchedCount: rampState.launchedCount,
        startedAt,
        completedAt: rampState.completedAt,
      };
    }

    const botIds = Array.from({ length: input.count }, (_, i) => bots[i]?.id ?? `bot-${i + 1}`);
    const scheduled = await scheduleStaggered("ramp", botIds, input.staggerMs);

    return {
      ok: scheduled.error === undefined,
      status,
      count: input.count,
      staggerMs: input.staggerMs,
      launchedCount: rampState.launchedCount,
      startedAt,
      completedAt: rampState.completedAt,
      ...(scheduled.error !== undefined ? { error: scheduled.error } : {}),
    };
  }

  async function canary(input: FleetCanaryInput): Promise<FleetCanaryResult> {
    clearTimers();
    const expectedGen = generation;
    const startedAt = now();
    status = "canary";
    targetCount = input.count;
    launchedCount = 0;

    rampState = {
      ...rampState,
      active: false,
    };

    let bots: BotSnapshot[];
    try {
      bots = snapshotBots(await deps.telemetry.listBots());
    } catch (err) {
      if (expectedGen === generation) {
        const error = settleFailure("canary", 0, "telemetry", input.count, err);
        return {
          ok: false,
          status,
          count: input.count,
          staggerMs: input.staggerMs,
          launchedCount: canaryState.launchedCount,
          botIds: [...canaryState.botIds],
          startedAt,
          completedAt: canaryState.completedAt,
          error,
        };
      }
      return {
        ok: true,
        status,
        count: input.count,
        staggerMs: input.staggerMs,
        launchedCount: canaryState.launchedCount,
        botIds: [...canaryState.botIds],
        startedAt,
        completedAt: canaryState.completedAt,
      };
    }

    if (expectedGen !== generation) {
      return {
        ok: true,
        status,
        count: input.count,
        staggerMs: input.staggerMs,
        launchedCount: canaryState.launchedCount,
        botIds: [...canaryState.botIds],
        startedAt,
        completedAt: canaryState.completedAt,
      };
    }

    const botIds = Array.from({ length: input.count }, (_, i) => bots[i]?.id ?? `canary-${i + 1}`);

    canaryState = {
      active: true,
      targetCount: input.count,
      launchedCount: 0,
      staggerMs: input.staggerMs,
      botIds,
      startedAt,
      completedAt: null,
    };

    deps.broadcast?.("fleet", {
      type: "fleet_canary_started",
      count: input.count,
      staggerMs: input.staggerMs,
      botIds,
      timestamp: startedAt,
    });

    const scheduled = await scheduleStaggered("canary", botIds, input.staggerMs);

    return {
      ok: scheduled.error === undefined,
      status,
      count: input.count,
      staggerMs: input.staggerMs,
      launchedCount: canaryState.launchedCount,
      botIds: [...canaryState.botIds],
      startedAt,
      completedAt: canaryState.completedAt,
      ...(scheduled.error !== undefined ? { error: scheduled.error } : {}),
    };
  }

  async function stopAll(input: FleetStopAllInput = {}): Promise<FleetStopAllResult> {
    const cancelledRamp = rampState.active;
    const cancelledCanary = canaryState.active;
    clearTimers();

    const timestamp = now();
    status = "stopped";
    targetCount = 0;
    rampState = {
      ...rampState,
      active: false,
    };
    canaryState = {
      ...canaryState,
      active: false,
    };

    const commandId = crypto.randomUUID();
    const result = await deps.bus.dispatch({
      commandId,
      type: "stop",
      all: true,
      payload: input.reason ? { reason: input.reason } : { reason: "fleet_stop_all" },
      issuedAt: timestamp,
    });

    if (deps.onStopAll) {
      await deps.onStopAll({ reason: input.reason });
    }

    lastStopAll = {
      timestamp,
      ...(input.reason ? { reason: input.reason } : {}),
      commandId: result.commandId,
      ...(result.acceptedBy ? { acceptedBy: result.acceptedBy } : {}),
    };

    deps.broadcast?.("fleet", {
      type: "fleet_stop_all",
      commandId: result.commandId,
      ...(result.acceptedBy ? { acceptedBy: result.acceptedBy } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      cancelledRamp,
      cancelledCanary,
      timestamp,
    });

    return {
      ok: result.ok,
      status,
      commandId: result.commandId,
      ...(result.acceptedBy ? { acceptedBy: result.acceptedBy } : {}),
      ...(result.error ? { error: result.error } : {}),
      cancelledRamp,
      cancelledCanary,
      timestamp,
    };
  }

  return {
    maxFleetSize,
    getStatus,
    ramp,
    canary,
    stopAll,
    dispose: clearTimers,
  };
}
