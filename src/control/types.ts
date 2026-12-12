export const COMMAND_TYPES = [
  "FOLLOW",
  "ATTACK",
  "STOP",
  "REGROUP",
  "HEAL",
  "SET_LEADER",
  "SET_SQUAD_TARGET",
] as const;

export type CommandType = (typeof COMMAND_TYPES)[number];

export type CommandPriority = "low" | "normal" | "high";

export type FollowFormation = "ring" | "column";

export type AttackMode = "focus" | "surround" | "pressure";

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface CommandPayloadMap {
  FOLLOW: {
    leaderId: string;
    distance?: number;
    formation?: FollowFormation;
  };
  ATTACK: {
    targetId: string;
    mode?: AttackMode;
  };
  STOP: {
    reason?: string;
  };
  REGROUP: {
    position?: Vec3Like;
    leaderId?: string;
    radius?: number;
  };
  HEAL: {
    minHealth?: number;
    refill?: boolean;
  };
  SET_LEADER: {
    leaderId: string;
  };
  SET_SQUAD_TARGET: {
    squadId: string;
    targetId: string | null;
  };
}

export type CommandTarget =
  | { kind: "bot"; botId: string }
  | { kind: "bots"; botIds: string[] }
  | { kind: "squad"; squadId: string }
  | { kind: "all" };

export interface CommandInput<T extends CommandType = CommandType> {
  id?: string;
  correlationId?: string;
  type: T;
  target: CommandTarget;
  payload: CommandPayloadMap[T];
  priority?: CommandPriority;
  ttlMs?: number;
  issuedBy?: string;
}

export interface CommandEnvelope<T extends CommandType = CommandType> {
  id: string;
  correlationId: string;
  type: T;
  target: CommandTarget;
  payload: CommandPayloadMap[T];
  priority: CommandPriority;
  ttlMs?: number;
  issuedBy?: string;
  createdAt: number;
}

export interface DispatchedCommand<T extends CommandType = CommandType> {
  id: string;
  correlationId: string;
  type: T;
  botId: string;
  payload: CommandPayloadMap[T];
  priority: CommandPriority;
  ttlMs?: number;
  issuedBy?: string;
  createdAt: number;
  dispatchedAt: number;
}

export type CommandHandler = (command: DispatchedCommand) => void | Promise<void>;

export interface PublishResult {
  commandId: string;
  correlationId: string;
  botIds: string[];
  queuedCount: number;
}

export type AckOutcome =
  | { ok: true; durationMs?: number }
  | { ok: false; error?: string; durationMs?: number }
  | "ok"
  | "completed"
  | "failed";

export interface CorrelationEntry {
  commandId: string;
  correlationId: string;
  botId: string;
  status: "queued" | "dispatched" | "completed" | "failed" | "expired" | "dropped";
  updatedAt: number;
  durationMs?: number;
  error?: string;
}

export interface CorrelationSummary {
  correlationId: string;
  commandId: string;
  expected: number;
  completed: number;
  failed: number;
  expired: number;
  dropped: number;
  pending: number;
  entries: CorrelationEntry[];
}

export type TelemetryEvent =
  | {
      type: "command:published";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      target: CommandTarget;
      botIds: string[];
    }
  | {
      type: "command:rejected";
      timestamp: number;
      correlationId?: string;
      commandType?: string;
      errors: string[];
    }
  | {
      type: "command:queued";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      queueDepth: number;
    }
  | {
      type: "command:dispatched";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
    }
  | {
      type: "command:acked";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      ok: boolean;
      durationMs: number;
      error?: string;
    }
  | {
      type: "command:completed";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      durationMs: number;
    }
  | {
      type: "command:failed";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      durationMs: number;
      error: string;
    }
  | {
      type: "command:expired";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      ageMs: number;
    }
  | {
      type: "command:dropped";
      timestamp: number;
      commandId: string;
      correlationId: string;
      commandType: CommandType;
      botId: string;
      reason: string;
    }
  | {
      type: "bot:subscribed";
      timestamp: number;
      botId: string;
    }
  | {
      type: "bot:unsubscribed";
      timestamp: number;
      botId: string;
    };

export type TelemetryListener = (event: TelemetryEvent) => void;

export type CorrelationListener = (entry: CorrelationEntry) => void;

export interface ControlBusMetrics {
  published: number;
  rejected: number;
  queued: number;
  dispatched: number;
  acked: number;
  completed: number;
  failed: number;
  expired: number;
  dropped: number;
  activeBots: number;
  totalQueueDepth: number;
}

export interface ControlBusOptions {
  maxQueueSize?: number;
  defaultTtlMs?: number;
  correlationTtlMs?: number;
  maxCorrelations?: number;
  queueIdleTtlMs?: number;
  now?: () => number;
  idGenerator?: () => string;
}

export interface PruneResult {
  correlationsEvicted: number;
  queuesEvicted: number;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };
