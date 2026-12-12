import {
  COMMAND_TYPES,
  type AckOutcome,
  type CommandEnvelope,
  type CommandHandler,
  type CommandInput,
  type CommandPayloadMap,
  type CommandPriority,
  type CommandTarget,
  type CommandType,
  type ControlBusMetrics,
  type ControlBusOptions,
  type CorrelationEntry,
  type CorrelationListener,
  type CorrelationSummary,
  type DispatchedCommand,
  type PruneResult,
  type PublishResult,
  type TelemetryEvent,
  type TelemetryListener,
  type ValidationResult,
} from "./types.ts";

const DEFAULT_MAX_QUEUE_SIZE = 100;
const DEFAULT_CORRELATION_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_CORRELATIONS = 10_000;
const DEFAULT_QUEUE_IDLE_TTL_MS = 5 * 60_000;
const AUTO_PRUNE_INTERVAL = 128;

const PRIORITY_WEIGHT: Record<CommandPriority, number> = {
  high: 2,
  normal: 1,
  low: 0,
};

const TERMINAL_STATUSES = new Set<CorrelationEntry["status"]>([
  "completed",
  "failed",
  "expired",
  "dropped",
]);

export class CommandValidationError extends Error {
  readonly errors: string[];
  readonly correlationId?: string;

  constructor(errors: string[], correlationId?: string) {
    super(`Invalid command: ${errors.join("; ")}`);
    this.name = "CommandValidationError";
    this.errors = errors;
    this.correlationId = correlationId;
  }
}

export class QueueFullError extends Error {
  readonly botId: string;
  readonly maxQueueSize: number;

  constructor(botId: string, maxQueueSize: number) {
    super(`Command queue full for bot "${botId}" (max=${maxQueueSize})`);
    this.name = "QueueFullError";
    this.botId = botId;
    this.maxQueueSize = maxQueueSize;
  }
}

export class DuplicateCommandIdError extends Error {
  readonly commandId: string;
  readonly correlationId?: string;

  constructor(commandId: string, correlationId?: string) {
    super(`Duplicate command id "${commandId}"`);
    this.name = "DuplicateCommandIdError";
    this.commandId = commandId;
    this.correlationId = correlationId;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCommandType(value: unknown): value is CommandType {
  return (
    typeof value === "string" &&
    (COMMAND_TYPES as readonly string[]).includes(value)
  );
}

function validateTarget(target: unknown, errors: string[]): target is CommandTarget {
  if (!isRecord(target)) {
    errors.push("target must be an object");
    return false;
  }

  const kind = target["kind"];
  switch (kind) {
    case "bot": {
      if (!isNonEmptyString(target["botId"])) {
        errors.push("target.botId must be a non-empty string");
        return false;
      }
      return true;
    }
    case "bots": {
      const botIds = target["botIds"];
      if (!Array.isArray(botIds) || botIds.length === 0) {
        errors.push("target.botIds must be a non-empty array of strings");
        return false;
      }
      if (!botIds.every((id) => isNonEmptyString(id))) {
        errors.push("target.botIds must contain only non-empty strings");
        return false;
      }
      return true;
    }
    case "squad": {
      if (!isNonEmptyString(target["squadId"])) {
        errors.push("target.squadId must be a non-empty string");
        return false;
      }
      return true;
    }
    case "all": {
      return true;
    }
    default: {
      errors.push("target.kind must be one of: bot, bots, squad, all");
      return false;
    }
  }
}

function validatePayload(
  type: CommandType,
  payload: unknown,
  errors: string[],
): boolean {
  if (!isRecord(payload)) {
    errors.push("payload must be an object");
    return false;
  }

  const before = errors.length;

  switch (type) {
    case "FOLLOW": {
      if (!isNonEmptyString(payload["leaderId"])) {
        errors.push("FOLLOW payload.leaderId must be a non-empty string");
      }
      if (
        payload["distance"] !== undefined &&
        (!isFiniteNumber(payload["distance"]) || payload["distance"] <= 0)
      ) {
        errors.push("FOLLOW payload.distance must be a positive number");
      }
      if (
        payload["formation"] !== undefined &&
        payload["formation"] !== "ring" &&
        payload["formation"] !== "column"
      ) {
        errors.push("FOLLOW payload.formation must be 'ring' or 'column'");
      }
      break;
    }
    case "ATTACK": {
      if (!isNonEmptyString(payload["targetId"])) {
        errors.push("ATTACK payload.targetId must be a non-empty string");
      }
      if (
        payload["mode"] !== undefined &&
        payload["mode"] !== "focus" &&
        payload["mode"] !== "surround" &&
        payload["mode"] !== "pressure"
      ) {
        errors.push("ATTACK payload.mode must be 'focus', 'surround', or 'pressure'");
      }
      break;
    }
    case "STOP": {
      if (payload["reason"] !== undefined && typeof payload["reason"] !== "string") {
        errors.push("STOP payload.reason must be a string");
      }
      break;
    }
    case "REGROUP": {
      const pos = payload["position"];
      if (pos !== undefined) {
        if (
          !isRecord(pos) ||
          !isFiniteNumber(pos["x"]) ||
          !isFiniteNumber(pos["y"]) ||
          !isFiniteNumber(pos["z"])
        ) {
          errors.push("REGROUP payload.position must have finite x, y, z numbers");
        }
      }
      if (payload["leaderId"] !== undefined && !isNonEmptyString(payload["leaderId"])) {
        errors.push("REGROUP payload.leaderId must be a non-empty string");
      }
      if (
        payload["radius"] !== undefined &&
        (!isFiniteNumber(payload["radius"]) || payload["radius"] <= 0)
      ) {
        errors.push("REGROUP payload.radius must be a positive number");
      }
      break;
    }
    case "HEAL": {
      const minHealth = payload["minHealth"];
      if (
        minHealth !== undefined &&
        (!isFiniteNumber(minHealth) || minHealth <= 0 || minHealth > 20)
      ) {
        errors.push("HEAL payload.minHealth must be a number in (0, 20]");
      }
      if (payload["refill"] !== undefined && typeof payload["refill"] !== "boolean") {
        errors.push("HEAL payload.refill must be a boolean");
      }
      break;
    }
    case "SET_LEADER": {
      if (!isNonEmptyString(payload["leaderId"])) {
        errors.push("SET_LEADER payload.leaderId must be a non-empty string");
      }
      break;
    }
    case "SET_SQUAD_TARGET": {
      if (!isNonEmptyString(payload["squadId"])) {
        errors.push("SET_SQUAD_TARGET payload.squadId must be a non-empty string");
      }
      const targetId = payload["targetId"];
      if (targetId !== null && !isNonEmptyString(targetId)) {
        errors.push("SET_SQUAD_TARGET payload.targetId must be null or a non-empty string");
      }
      break;
    }
  }

  return errors.length === before;
}

export function validateCommand<T extends CommandType = CommandType>(
  input: CommandInput<T> | unknown,
  options?: {
    now?: () => number;
    idGenerator?: () => string;
    defaultTtlMs?: number;
  },
): ValidationResult<CommandEnvelope<T>> {
  const errors: string[] = [];

  if (!isRecord(input)) {
    return { ok: false, errors: ["command must be an object"] };
  }

  const rawType = input["type"];
  if (!isCommandType(rawType)) {
    errors.push(`type must be one of: ${COMMAND_TYPES.join(", ")}`);
  }

  if (input["id"] !== undefined && !isNonEmptyString(input["id"])) {
    errors.push("id must be a non-empty string");
  }

  if (input["correlationId"] !== undefined && !isNonEmptyString(input["correlationId"])) {
    errors.push("correlationId must be a non-empty string");
  }

  if (input["issuedBy"] !== undefined && !isNonEmptyString(input["issuedBy"])) {
    errors.push("issuedBy must be a non-empty string");
  }

  const priority = input["priority"] ?? "normal";
  if (priority !== "low" && priority !== "normal" && priority !== "high") {
    errors.push("priority must be 'low', 'normal', or 'high'");
  }

  const ttlMs = input["ttlMs"] ?? options?.defaultTtlMs;
  if (ttlMs !== undefined && (!isFiniteNumber(ttlMs) || ttlMs <= 0)) {
    errors.push("ttlMs must be a positive number");
  }

  validateTarget(input["target"], errors);

  if (isCommandType(rawType)) {
    validatePayload(rawType, input["payload"], errors);
  }

  if (errors.length > 0 || !isCommandType(rawType)) {
    return { ok: false, errors };
  }

  const genId = options?.idGenerator ?? (() => crypto.randomUUID());
  const nowFn = options?.now ?? (() => Date.now());

  const envelope: CommandEnvelope<T> = {
    id: isNonEmptyString(input["id"]) ? input["id"] : genId(),
    correlationId: isNonEmptyString(input["correlationId"])
      ? input["correlationId"]
      : genId(),
    type: rawType as T,
    target: input["target"] as CommandTarget,
    payload: input["payload"] as CommandPayloadMap[T],
    priority: priority as CommandPriority,
    ttlMs: ttlMs as number | undefined,
    issuedBy: isNonEmptyString(input["issuedBy"]) ? input["issuedBy"] : undefined,
    createdAt: nowFn(),
  };

  return { ok: true, value: envelope };
}

interface QueuedBotCommand {
  envelope: CommandEnvelope;
  botId: string;
}

interface BotQueueState {
  handler: CommandHandler | null;
  items: QueuedBotCommand[];
  processing: boolean;
  lastActivityAt: number;
}

interface CorrelationRecord {
  commandId: string;
  correlationId: string;
  entries: Map<string, CorrelationEntry>;
  createdAt: number;
  settledAt?: number;
}

interface CommandIndexEntry {
  envelope: CommandEnvelope;
  dispatchedAt: Map<string, number>;
}

export class ControlBus {
  private readonly maxQueueSize: number;
  private readonly defaultTtlMs?: number;
  private readonly correlationTtlMs: number;
  private readonly maxCorrelations: number;
  private readonly queueIdleTtlMs: number;
  private readonly now: () => number;
  private readonly idGenerator: () => string;

  private readonly queues = new Map<string, BotQueueState>();
  private readonly squads = new Map<string, string[]>();
  private readonly telemetryListeners = new Set<TelemetryListener>();
  private readonly correlations = new Map<string, CorrelationRecord>();
  private readonly commandIndex = new Map<string, CommandIndexEntry>();
  private readonly correlationListeners = new Map<string, Set<CorrelationListener>>();
  private publishCount = 0;

  private readonly counters = {
    published: 0,
    rejected: 0,
    queued: 0,
    dispatched: 0,
    acked: 0,
    completed: 0,
    failed: 0,
    expired: 0,
    dropped: 0,
  };

  constructor(options: ControlBusOptions = {}) {
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.defaultTtlMs = options.defaultTtlMs;
    this.correlationTtlMs = options.correlationTtlMs ?? DEFAULT_CORRELATION_TTL_MS;
    this.maxCorrelations = options.maxCorrelations ?? DEFAULT_MAX_CORRELATIONS;
    this.queueIdleTtlMs = options.queueIdleTtlMs ?? DEFAULT_QUEUE_IDLE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
  }

  registerSquad(squadId: string, botIds: string[]): void {
    const unique = Array.from(new Set(botIds.filter((id) => id.trim().length > 0)));
    this.squads.set(squadId, unique);
  }

  unregisterSquad(squadId: string): void {
    this.squads.delete(squadId);
  }

  getSquadBots(squadId: string): string[] {
    return [...(this.squads.get(squadId) ?? [])];
  }

  subscribe(botId: string, handler: CommandHandler): () => void {
    if (!isNonEmptyString(botId)) {
      throw new Error("botId must be a non-empty string");
    }

    const state = this.getOrCreateQueue(botId);
    state.handler = handler;
    state.lastActivityAt = this.now();

    this.emitTelemetry({
      type: "bot:subscribed",
      timestamp: this.now(),
      botId,
    });

    if (state.items.length > 0 && !state.processing) {
      void this.drainBot(botId);
    }

    return () => {
      const current = this.queues.get(botId);
      if (current && current.handler === handler) {
        this.unsubscribe(botId);
      }
    };
  }

  unsubscribe(botId: string): void {
    const state = this.queues.get(botId);
    if (!state || state.handler === null) {
      return;
    }
    state.handler = null;
    state.lastActivityAt = this.now();
    this.emitTelemetry({
      type: "bot:unsubscribed",
      timestamp: this.now(),
      botId,
    });
    if (this.queueIdleTtlMs === 0 && state.items.length === 0 && !state.processing) {
      this.queues.delete(botId);
    }
  }

  publish<T extends CommandType>(input: CommandInput<T>): PublishResult {
    const validation = validateCommand(input, {
      now: this.now,
      idGenerator: this.idGenerator,
      defaultTtlMs: this.defaultTtlMs,
    });

    if (!validation.ok) {
      this.counters.rejected += 1;
      const rawCorrelationId =
        isRecord(input) && isNonEmptyString(input["correlationId"])
          ? input["correlationId"]
          : undefined;
      const rawType =
        isRecord(input) && typeof input["type"] === "string"
          ? input["type"]
          : undefined;

      this.emitTelemetry({
        type: "command:rejected",
        timestamp: this.now(),
        correlationId: rawCorrelationId,
        commandType: rawType,
        errors: validation.errors,
      });

      throw new CommandValidationError(validation.errors, rawCorrelationId);
    }

    const envelope = validation.value;

    this.publishCount += 1;
    if (
      this.correlations.size >= this.maxCorrelations ||
      this.publishCount % AUTO_PRUNE_INTERVAL === 0
    ) {
      this.prune();
    }

    if (this.commandIndex.has(envelope.id)) {
      this.counters.rejected += 1;
      this.emitTelemetry({
        type: "command:rejected",
        timestamp: this.now(),
        correlationId: envelope.correlationId,
        commandType: envelope.type,
        errors: [`duplicate command id: ${envelope.id}`],
      });
      throw new DuplicateCommandIdError(envelope.id, envelope.correlationId);
    }

    const botIds = this.resolveTargetBots(envelope.target);

    this.counters.published += 1;
    this.emitTelemetry({
      type: "command:published",
      timestamp: this.now(),
      commandId: envelope.id,
      correlationId: envelope.correlationId,
      commandType: envelope.type,
      target: envelope.target,
      botIds,
    });

    const record: CorrelationRecord = {
      commandId: envelope.id,
      correlationId: envelope.correlationId,
      entries: new Map(),
      createdAt: this.now(),
      settledAt: botIds.length === 0 ? this.now() : undefined,
    };
    this.correlations.set(envelope.correlationId, record);
    this.commandIndex.set(envelope.id, {
      envelope,
      dispatchedAt: new Map(),
    });
    if (this.correlations.size > this.maxCorrelations) {
      this.prune();
    }

    // Pre-check queue capacity for atomic reject if any targeted bot is full.
    for (const botId of botIds) {
      const state = this.getOrCreateQueue(botId);
      if (state.items.length >= this.maxQueueSize) {
        this.counters.dropped += 1;
        this.updateCorrelation(envelope, botId, "dropped", undefined, "queue_full");
        this.emitTelemetry({
          type: "command:dropped",
          timestamp: this.now(),
          commandId: envelope.id,
          correlationId: envelope.correlationId,
          commandType: envelope.type,
          botId,
          reason: "queue_full",
        });
        throw new QueueFullError(botId, this.maxQueueSize);
      }
    }

    for (const botId of botIds) {
      const state = this.getOrCreateQueue(botId);
      this.insertByPriority(state.items, { envelope, botId });
      this.counters.queued += 1;
      this.updateCorrelation(envelope, botId, "queued");
      this.emitTelemetry({
        type: "command:queued",
        timestamp: this.now(),
        commandId: envelope.id,
        correlationId: envelope.correlationId,
        commandType: envelope.type,
        botId,
        queueDepth: state.items.length,
      });
    }

    for (const botId of botIds) {
      const state = this.queues.get(botId);
      if (state && state.handler && !state.processing) {
        void this.drainBot(botId);
      }
    }

    return {
      commandId: envelope.id,
      correlationId: envelope.correlationId,
      botIds,
      queuedCount: botIds.length,
    };
  }

  getQueueDepth(botId: string): number {
    return this.queues.get(botId)?.items.length ?? 0;
  }

  clearQueue(botId: string): number {
    const state = this.queues.get(botId);
    if (!state || state.items.length === 0) {
      return 0;
    }

    const cleared = state.items.splice(0, state.items.length);
    for (const item of cleared) {
      this.counters.dropped += 1;
      this.updateCorrelation(item.envelope, botId, "dropped", undefined, "queue_cleared");
      this.emitTelemetry({
        type: "command:dropped",
        timestamp: this.now(),
        commandId: item.envelope.id,
        correlationId: item.envelope.correlationId,
        commandType: item.envelope.type,
        botId,
        reason: "queue_cleared",
      });
    }

    return cleared.length;
  }

  getCorrelation(correlationId: string): CorrelationSummary | undefined {
    const record = this.correlations.get(correlationId);
    if (!record) {
      return undefined;
    }

    const entries = Array.from(record.entries.values());
    let completed = 0;
    let failed = 0;
    let expired = 0;
    let dropped = 0;
    let pending = 0;

    for (const entry of entries) {
      switch (entry.status) {
        case "completed":
          completed += 1;
          break;
        case "failed":
          failed += 1;
          break;
        case "expired":
          expired += 1;
          break;
        case "dropped":
          dropped += 1;
          break;
        case "queued":
        case "dispatched":
          pending += 1;
          break;
      }
    }

    return {
      correlationId: record.correlationId,
      commandId: record.commandId,
      expected: entries.length,
      completed,
      failed,
      expired,
      dropped,
      pending,
      entries,
    };
  }

  pending(correlationId: string): CorrelationEntry[] {
    const record = this.correlations.get(correlationId);
    if (!record) {
      return [];
    }

    const result: CorrelationEntry[] = [];
    for (const entry of record.entries.values()) {
      if (entry.status === "queued" || entry.status === "dispatched") {
        result.push(entry);
      }
    }
    return result;
  }

  ack(commandId: string, botId: string, outcome: AckOutcome): boolean {
    const indexed = this.commandIndex.get(commandId);
    if (!indexed) {
      return false;
    }

    const { envelope, dispatchedAt } = indexed;
    const record = this.correlations.get(envelope.correlationId);
    const existing = record?.entries.get(botId);
    if (!existing) {
      return false;
    }

    const nowTs = this.now();
    const startTs = dispatchedAt.get(botId) ?? envelope.createdAt;
    const computedDuration = Math.max(0, nowTs - startTs);

    const isOk =
      outcome === "ok" ||
      outcome === "completed" ||
      (typeof outcome === "object" && outcome.ok);

    const durationMs =
      typeof outcome === "object" && outcome.durationMs !== undefined
        ? outcome.durationMs
        : computedDuration;

    const errorMessage = isOk
      ? undefined
      : typeof outcome === "object" && !outcome.ok && outcome.error
        ? outcome.error
        : "command_failed";

    const wasTerminal = TERMINAL_STATUSES.has(existing.status);
    this.counters.acked += 1;

    if (isOk) {
      if (!wasTerminal) {
        this.counters.completed += 1;
      }
      this.updateCorrelation(envelope, botId, "completed", durationMs);
      this.emitTelemetry({
        type: "command:acked",
        timestamp: nowTs,
        commandId,
        correlationId: envelope.correlationId,
        commandType: envelope.type,
        botId,
        ok: true,
        durationMs,
      });
    } else {
      if (!wasTerminal) {
        this.counters.failed += 1;
      }
      this.updateCorrelation(envelope, botId, "failed", durationMs, errorMessage);
      this.emitTelemetry({
        type: "command:acked",
        timestamp: nowTs,
        commandId,
        correlationId: envelope.correlationId,
        commandType: envelope.type,
        botId,
        ok: false,
        durationMs,
        error: errorMessage,
      });
      this.emitTelemetry({
        type: "command:failed",
        timestamp: nowTs,
        commandId,
        correlationId: envelope.correlationId,
        commandType: envelope.type,
        botId,
        durationMs,
        error: errorMessage ?? "command_failed",
      });
    }

    return true;
  }

  onCorrelation(correlationId: string, listener: CorrelationListener): () => void {
    let listeners = this.correlationListeners.get(correlationId);
    if (!listeners) {
      listeners = new Set();
      this.correlationListeners.set(correlationId, listeners);
    }
    listeners.add(listener);

    return () => {
      const current = this.correlationListeners.get(correlationId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.correlationListeners.delete(correlationId);
      }
    };
  }

  waitForCorrelation(
    correlationId: string,
    timeoutMs = 5000,
  ): Promise<CorrelationSummary> {
    const current = this.getCorrelation(correlationId);
    if (!current) {
      return Promise.reject(new Error(`Unknown correlationId: ${correlationId}`));
    }
    if (current.pending === 0) {
      return Promise.resolve(current);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const unsubscribe = this.onCorrelation(correlationId, () => {
        if (settled) {
          return;
        }
        const summary = this.getCorrelation(correlationId);
        if (summary && summary.pending === 0) {
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          unsubscribe();
          resolve(summary);
        }
      });

      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        unsubscribe();
        reject(
          new Error(`Timed out waiting for correlationId "${correlationId}" after ${timeoutMs}ms`),
        );
      }, timeoutMs);
    });
  }

  onTelemetry(listener: TelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  }

  getMetrics(): ControlBusMetrics {
    let activeBots = 0;
    let totalQueueDepth = 0;

    for (const state of this.queues.values()) {
      if (state.handler !== null) {
        activeBots += 1;
      }
      totalQueueDepth += state.items.length;
    }

    return {
      ...this.counters,
      activeBots,
      totalQueueDepth,
    };
  }

  getCorrelationCount(): number {
    return this.correlations.size;
  }

  getQueueCount(): number {
    return this.queues.size;
  }

  prune(nowTs = this.now()): PruneResult {
    let correlationsEvicted = 0;
    let queuesEvicted = 0;

    // 1. Evict terminal correlations past correlationTtlMs
    for (const [cid, record] of this.correlations.entries()) {
      if (
        record.settledAt !== undefined &&
        nowTs - record.settledAt >= this.correlationTtlMs
      ) {
        this.correlations.delete(cid);
        this.commandIndex.delete(record.commandId);
        this.correlationListeners.delete(cid);
        correlationsEvicted += 1;
      }
    }

    // 2. Enforce maxCorrelations cap (evict oldest terminal first, then oldest)
    if (this.correlations.size > this.maxCorrelations) {
      for (const [cid, record] of this.correlations.entries()) {
        if (this.correlations.size <= this.maxCorrelations) break;
        if (record.settledAt !== undefined) {
          this.correlations.delete(cid);
          this.commandIndex.delete(record.commandId);
          this.correlationListeners.delete(cid);
          correlationsEvicted += 1;
        }
      }
      for (const [cid, record] of this.correlations.entries()) {
        if (this.correlations.size <= this.maxCorrelations) break;
        this.correlations.delete(cid);
        this.commandIndex.delete(record.commandId);
        this.correlationListeners.delete(cid);
        correlationsEvicted += 1;
      }
    }

    // 3. Evict idle unsubscribed queues past queueIdleTtlMs
    for (const [botId, state] of this.queues.entries()) {
      if (
        state.handler === null &&
        state.items.length === 0 &&
        !state.processing &&
        nowTs - state.lastActivityAt >= this.queueIdleTtlMs
      ) {
        this.queues.delete(botId);
        queuesEvicted += 1;
      }
    }

    return { correlationsEvicted, queuesEvicted };
  }

  private getOrCreateQueue(botId: string): BotQueueState {
    let state = this.queues.get(botId);
    if (!state) {
      state = {
        handler: null,
        items: [],
        processing: false,
        lastActivityAt: this.now(),
      };
      this.queues.set(botId, state);
    } else {
      state.lastActivityAt = this.now();
    }
    return state;
  }

  private resolveTargetBots(target: CommandTarget): string[] {
    switch (target.kind) {
      case "bot":
        return [target.botId];
      case "bots":
        return Array.from(new Set(target.botIds));
      case "squad":
        return [...(this.squads.get(target.squadId) ?? [])];
      case "all": {
        const ids = new Set<string>();
        for (const [botId, state] of this.queues.entries()) {
          if (state.handler !== null || state.items.length > 0) {
            ids.add(botId);
          }
        }
        return Array.from(ids);
      }
    }
  }

  private insertByPriority(items: QueuedBotCommand[], item: QueuedBotCommand): void {
    const weight = PRIORITY_WEIGHT[item.envelope.priority];
    if (items.length === 0 || weight === PRIORITY_WEIGHT.low) {
      items.push(item);
      return;
    }

    let insertAt = items.length;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const existing = items[i];
      if (existing && PRIORITY_WEIGHT[existing.envelope.priority] >= weight) {
        break;
      }
      insertAt = i;
    }
    items.splice(insertAt, 0, item);
  }

  private async drainBot(botId: string): Promise<void> {
    const state = this.queues.get(botId);
    if (!state || state.processing || state.handler === null) {
      return;
    }

    state.processing = true;

    try {
      while (state.items.length > 0 && state.handler !== null) {
        const next = state.items.shift();
        if (!next) {
          break;
        }

        const { envelope } = next;
        const currentNow = this.now();

        if (
          envelope.ttlMs !== undefined &&
          currentNow - envelope.createdAt > envelope.ttlMs
        ) {
          const ageMs = currentNow - envelope.createdAt;
          this.counters.expired += 1;
          this.updateCorrelation(envelope, botId, "expired");
          this.emitTelemetry({
            type: "command:expired",
            timestamp: currentNow,
            commandId: envelope.id,
            correlationId: envelope.correlationId,
            commandType: envelope.type,
            botId,
            ageMs,
          });
          continue;
        }

        const dispatchedAt = this.now();
        const dispatched: DispatchedCommand = {
          id: envelope.id,
          correlationId: envelope.correlationId,
          type: envelope.type,
          botId,
          payload: envelope.payload,
          priority: envelope.priority,
          ttlMs: envelope.ttlMs,
          issuedBy: envelope.issuedBy,
          createdAt: envelope.createdAt,
          dispatchedAt,
        };

        this.counters.dispatched += 1;
        this.commandIndex.get(envelope.id)?.dispatchedAt.set(botId, dispatchedAt);
        this.updateCorrelation(envelope, botId, "dispatched");
        this.emitTelemetry({
          type: "command:dispatched",
          timestamp: dispatchedAt,
          commandId: envelope.id,
          correlationId: envelope.correlationId,
          commandType: envelope.type,
          botId,
        });

        try {
          await state.handler(dispatched);
          const currentStatus = this.correlations
            .get(envelope.correlationId)
            ?.entries.get(botId)?.status;
          if (!currentStatus || !TERMINAL_STATUSES.has(currentStatus)) {
            const finishedAt = this.now();
            const durationMs = Math.max(0, finishedAt - dispatchedAt);
            this.counters.completed += 1;
            this.updateCorrelation(envelope, botId, "completed", durationMs);
            this.emitTelemetry({
              type: "command:completed",
              timestamp: finishedAt,
              commandId: envelope.id,
              correlationId: envelope.correlationId,
              commandType: envelope.type,
              botId,
              durationMs,
            });
          }
        } catch (err) {
          const currentStatus = this.correlations
            .get(envelope.correlationId)
            ?.entries.get(botId)?.status;
          if (!currentStatus || !TERMINAL_STATUSES.has(currentStatus)) {
            const finishedAt = this.now();
            const durationMs = Math.max(0, finishedAt - dispatchedAt);
            const errorMessage = err instanceof Error ? err.message : String(err);
            this.counters.failed += 1;
            this.updateCorrelation(envelope, botId, "failed", durationMs, errorMessage);
            this.emitTelemetry({
              type: "command:failed",
              timestamp: finishedAt,
              commandId: envelope.id,
              correlationId: envelope.correlationId,
              commandType: envelope.type,
              botId,
              durationMs,
              error: errorMessage,
            });
          }
        }
      }
    } finally {
      state.processing = false;
      state.lastActivityAt = this.now();
    }
  }

  private updateCorrelation(
    envelope: CommandEnvelope,
    botId: string,
    status: CorrelationEntry["status"],
    durationMs?: number,
    error?: string,
  ): void {
    const record = this.correlations.get(envelope.correlationId);
    if (!record) {
      return;
    }

    const nowTs = this.now();
    const entry: CorrelationEntry = {
      commandId: envelope.id,
      correlationId: envelope.correlationId,
      botId,
      status,
      updatedAt: nowTs,
      durationMs,
      error,
    };

    record.entries.set(botId, entry);

    let allTerminal = record.entries.size > 0;
    for (const item of record.entries.values()) {
      if (!TERMINAL_STATUSES.has(item.status)) {
        allTerminal = false;
        break;
      }
    }
    record.settledAt = allTerminal ? (record.settledAt ?? nowTs) : undefined;

    const listeners = this.correlationListeners.get(envelope.correlationId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(entry);
        } catch {
          // Isolate faulty correlation listener so other listeners and dispatch flow continue.
        }
      }
    }
  }

  private emitTelemetry(event: TelemetryEvent): void {
    for (const listener of [...this.telemetryListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate faulty telemetry listener so other listeners and dispatch flow continue.
      }
    }
  }
}
