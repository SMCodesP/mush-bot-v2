/**
 * Pure telemetry module for tracking per-bot metrics, bounded history (ring buffer),
 * squad aggregations, JSON snapshots, and optional Prometheus exposition.
 */

import type {
  BotPosition,
  BotSnapshot,
  TelemetryEvent as ApiTelemetryEvent,
  TelemetrySource,
} from "./api.ts";

export type BotState =
  | "offline"
  | "connecting"
  | "online"
  | "backoff"
  | "idle"
  | "follow"
  | "assist"
  | "engage"
  | "surround"
  | "retreat"
  | "heal"
  | "refill"
  | "regroup"
  | "fight"
  | "dead"
  | "kicked"
  | (string & {});

export interface BotMetrics extends BotSnapshot {
  readonly id: string;
  readonly botId: string;
  nick?: string;
  squadId: string | null;
  squad?: string;
  state: BotState;
  online: boolean;
  health: number;
  food?: number;
  target: string | null;
  hits: number;
  combo: number;
  maxCombo: number;
  deaths: number;
  proxy?: string;
  latencyMs: number | null;
  ping?: number;
  reconnects: number;
  followTimeMs: number;
  engageTimeMs: number;
  position?: BotPosition;
  metrics?: Record<string, unknown>;
  updatedAt: number;
}

export interface BotMetricsInput {
  nick?: string;
  squadId?: string | null;
  squad?: string | null;
  state?: BotState;
  online?: boolean;
  health?: number;
  food?: number;
  target?: string | null;
  hits?: number;
  combo?: number;
  maxCombo?: number;
  deaths?: number;
  proxy?: string | null;
  latencyMs?: number | null;
  ping?: number | null;
  reconnects?: number;
  followTimeMs?: number;
  engageTimeMs?: number;
  position?: BotPosition;
  metrics?: Record<string, unknown>;
}

export type TelemetryEventType =
  | "register"
  | "unregister"
  | "state_change"
  | "hit"
  | "death"
  | "reconnect"
  | "latency"
  | "update";

export interface TelemetryEvent {
  readonly timestamp: number;
  readonly botId: string;
  readonly type: TelemetryEventType;
  readonly detail?: string;
  readonly value?: number;
}

export interface SquadMetrics {
  readonly squadId: string;
  readonly botCount: number;
  readonly onlineCount: number;
  readonly deadCount: number;
  readonly stateCounts: Record<string, number>;
  readonly avgHealth: number;
  readonly minHealth: number;
  readonly totalHits: number;
  readonly avgCombo: number;
  readonly maxCombo: number;
  readonly totalDeaths: number;
  readonly totalReconnects: number;
  readonly totalFollowTimeMs: number;
  readonly totalEngageTimeMs: number;
  readonly avgFollowTimeMs: number;
  readonly avgEngageTimeMs: number;
  readonly avgLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly targets: string[];
  readonly botIds: string[];
}

export interface FleetMetrics {
  readonly botCount: number;
  readonly onlineCount: number;
  readonly deadCount: number;
  readonly stateCounts: Record<string, number>;
  readonly avgHealth: number;
  readonly minHealth: number;
  readonly totalHits: number;
  readonly avgCombo: number;
  readonly maxCombo: number;
  readonly totalDeaths: number;
  readonly totalReconnects: number;
  readonly totalFollowTimeMs: number;
  readonly totalEngageTimeMs: number;
  readonly avgFollowTimeMs: number;
  readonly avgEngageTimeMs: number;
  readonly avgLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
}

export interface TelemetrySnapshot {
  readonly timestamp: number;
  readonly fleet: FleetMetrics;
  readonly squads: Record<string, SquadMetrics>;
  readonly bots: BotMetrics[];
  readonly recentEvents: TelemetryEvent[];
}

export interface SnapshotOptions {
  includeEvents?: boolean;
  eventLimit?: number;
}

export interface PrometheusOptions {
  prefix?: string;
  includeBotMetrics?: boolean;
  includeSquadMetrics?: boolean;
}

export interface TelemetryCollectorOptions {
  now?: () => number;
  eventBufferSize?: number;
  latencyBufferSize?: number;
  unassignedSquadId?: string;
}

const OFFLINE_STATES: ReadonlySet<BotState> = new Set([
  "offline",
  "backoff",
  "dead",
  "kicked",
]);

const DEFAULT_EVENT_BUFFER_SIZE = 256;
const DEFAULT_LATENCY_BUFFER_SIZE = 32;
const DEFAULT_UNASSIGNED_SQUAD = "unassigned";

/**
 * Fixed-capacity circular buffer with O(1) push and chronological reads.
 */
export class RingBuffer<T> {
  private readonly buffer: Array<T | undefined>;
  private head = 0;
  private count = 0;
  public readonly capacity: number;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`RingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.capacity = capacity;
    this.buffer = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  push(item: T): void {
    const writeIndex = (this.head + this.count) % this.capacity;
    this.buffer[writeIndex] = item;
    if (this.count === this.capacity) {
      this.head = (this.head + 1) % this.capacity;
    } else {
      this.count += 1;
    }
  }

  toArray(): T[] {
    const result: T[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const idx = (this.head + i) % this.capacity;
      const item = this.buffer[idx];
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  latest(limit?: number): T[] {
    if (limit === undefined || limit >= this.count) {
      return this.toArray();
    }
    if (limit <= 0) {
      return [];
    }
    const result: T[] = [];
    const start = this.count - limit;
    for (let i = start; i < this.count; i += 1) {
      const idx = (this.head + i) % this.capacity;
      const item = this.buffer[idx];
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

function clampHealth(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, value);
}

function computePercentile(sortedAsc: number[], percentile: number): number | null {
  if (sortedAsc.length === 0) {
    return null;
  }
  const index = Math.ceil((percentile / 100) * sortedAsc.length) - 1;
  const clamped = Math.max(0, Math.min(sortedAsc.length - 1, index));
  return sortedAsc[clamped] ?? null;
}

function aggregateBots(bots: BotMetrics[]): FleetMetrics {
  const botCount = bots.length;
  if (botCount === 0) {
    return {
      botCount: 0,
      onlineCount: 0,
      deadCount: 0,
      stateCounts: {},
      avgHealth: 0,
      minHealth: 0,
      totalHits: 0,
      avgCombo: 0,
      maxCombo: 0,
      totalDeaths: 0,
      totalReconnects: 0,
      totalFollowTimeMs: 0,
      totalEngageTimeMs: 0,
      avgFollowTimeMs: 0,
      avgEngageTimeMs: 0,
      avgLatencyMs: null,
      p95LatencyMs: null,
    };
  }

  let onlineCount = 0;
  let deadCount = 0;
  let healthSum = 0;
  let minHealth = Number.POSITIVE_INFINITY;
  let totalHits = 0;
  let comboSum = 0;
  let maxCombo = 0;
  let totalDeaths = 0;
  let totalReconnects = 0;
  let totalFollowTimeMs = 0;
  let totalEngageTimeMs = 0;
  const latencies: number[] = [];
  const stateCounts: Record<string, number> = {};

  for (const bot of bots) {
    if (!OFFLINE_STATES.has(bot.state)) {
      onlineCount += 1;
    }
    if (bot.state === "dead") {
      deadCount += 1;
    }
    stateCounts[bot.state] = (stateCounts[bot.state] ?? 0) + 1;

    healthSum += bot.health;
    if (bot.health < minHealth) {
      minHealth = bot.health;
    }
    totalHits += bot.hits;
    comboSum += bot.combo;
    if (bot.maxCombo > maxCombo) {
      maxCombo = bot.maxCombo;
    }
    totalDeaths += bot.deaths;
    totalReconnects += bot.reconnects;
    totalFollowTimeMs += bot.followTimeMs;
    totalEngageTimeMs += bot.engageTimeMs;

    if (bot.latencyMs !== null && Number.isFinite(bot.latencyMs)) {
      latencies.push(bot.latencyMs);
    }
  }

  latencies.sort((a, b) => a - b);
  const avgLatencyMs =
    latencies.length > 0
      ? latencies.reduce((acc, v) => acc + v, 0) / latencies.length
      : null;

  return {
    botCount,
    onlineCount,
    deadCount,
    stateCounts,
    avgHealth: healthSum / botCount,
    minHealth: Number.isFinite(minHealth) ? minHealth : 0,
    totalHits,
    avgCombo: comboSum / botCount,
    maxCombo,
    totalDeaths,
    totalReconnects,
    totalFollowTimeMs,
    totalEngageTimeMs,
    avgFollowTimeMs: totalFollowTimeMs / botCount,
    avgEngageTimeMs: totalEngageTimeMs / botCount,
    avgLatencyMs,
    p95LatencyMs: computePercentile(latencies, 95),
  };
}

function escapePrometheusLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return "";
  }
  const parts = entries.map(
    ([key, val]) => `${key}="${escapePrometheusLabel(val)}"`,
  );
  return `{${parts.join(",")}}`;
}

function sanitizePrefix(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_:]/g, "_").replace(/_+$/g, "");
  return cleaned.length > 0 ? cleaned : "mush_bot";
}

/**
 * Central in-memory telemetry collector for a bot fleet.
 * Pure, dependency-injected clock, bounded memory via RingBuffer.
 */
export class TelemetryCollector implements TelemetrySource {
  private readonly bots = new Map<string, BotMetrics>();
  private readonly stateEnteredAt = new Map<string, number>();
  private readonly latencyBuffers = new Map<string, RingBuffer<number>>();
  private readonly extraMetrics = new Map<string, Record<string, unknown>>();
  private readonly onlineOverrides = new Map<string, boolean>();
  private readonly events: RingBuffer<TelemetryEvent>;
  private readonly apiListeners = new Set<(event: ApiTelemetryEvent) => void>();
  private readonly now: () => number;
  private readonly latencyBufferSize: number;
  private readonly unassignedSquadId: string;

  constructor(options: TelemetryCollectorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.events = new RingBuffer<TelemetryEvent>(
      options.eventBufferSize ?? DEFAULT_EVENT_BUFFER_SIZE,
    );
    this.latencyBufferSize =
      options.latencyBufferSize ?? DEFAULT_LATENCY_BUFFER_SIZE;
    this.unassignedSquadId =
      options.unassignedSquadId ?? DEFAULT_UNASSIGNED_SQUAD;
  }

  subscribe(listener: (event: ApiTelemetryEvent) => void): () => void {
    this.apiListeners.add(listener);
    return () => {
      this.apiListeners.delete(listener);
    };
  }

  getSummary(): Record<string, unknown> {
    const snap = this.snapshot({ includeEvents: false });
    return {
      total: snap.fleet.botCount,
      online: snap.fleet.onlineCount,
      dead: snap.fleet.deadCount,
      offline: snap.fleet.botCount - snap.fleet.onlineCount,
      fleet: snap.fleet,
      squads: snap.squads,
      timestamp: snap.timestamp,
    };
  }

  upsertBot(snapshot: BotSnapshot): BotMetrics {
    return this.updateBot(snapshot.id, {
      ...(snapshot.nick !== undefined ? { nick: snapshot.nick } : {}),
      state: snapshot.state,
      online: snapshot.online,
      ...(snapshot.health !== undefined ? { health: snapshot.health } : {}),
      ...(snapshot.food !== undefined ? { food: snapshot.food } : {}),
      ...(snapshot.ping !== undefined ? { ping: snapshot.ping } : {}),
      ...(snapshot.proxy !== undefined ? { proxy: snapshot.proxy } : {}),
      ...(snapshot.squad !== undefined ? { squad: snapshot.squad } : {}),
      ...(snapshot.target !== undefined ? { target: snapshot.target } : {}),
      ...(snapshot.position !== undefined ? { position: snapshot.position } : {}),
      ...(snapshot.metrics !== undefined ? { metrics: snapshot.metrics } : {}),
    });
  }

  removeBot(botId: string): boolean {
    return this.unregisterBot(botId);
  }

  registerBot(botId: string, initial: BotMetricsInput = {}): BotMetrics {
    const existing = this.bots.get(botId);
    if (existing) {
      return this.updateBot(botId, initial);
    }

    const timestamp = this.now();
    const initialCombo = Math.max(0, initial.combo ?? 0);
    const squadId = initial.squadId !== undefined ? initial.squadId : (initial.squad ?? null);
    const latencyMs = initial.latencyMs !== undefined ? initial.latencyMs : (initial.ping ?? null);
    const state = initial.state ?? "offline";
    const proxy = initial.proxy ?? undefined;
    const online = initial.online ?? !OFFLINE_STATES.has(state);

    if (initial.online !== undefined) {
      this.onlineOverrides.set(botId, initial.online);
    }
    if (initial.metrics !== undefined) {
      this.extraMetrics.set(botId, { ...initial.metrics });
    }

    const metrics: BotMetrics = {
      id: botId,
      botId,
      ...(initial.nick !== undefined ? { nick: initial.nick } : {}),
      squadId,
      ...(squadId !== null ? { squad: squadId } : {}),
      state,
      online,
      health: clampHealth(initial.health ?? 20),
      ...(initial.food !== undefined ? { food: initial.food } : {}),
      target: initial.target ?? null,
      hits: Math.max(0, initial.hits ?? 0),
      combo: initialCombo,
      maxCombo: Math.max(initialCombo, initial.maxCombo ?? 0),
      deaths: Math.max(0, initial.deaths ?? 0),
      ...(proxy !== undefined ? { proxy } : {}),
      latencyMs,
      ...(latencyMs !== null ? { ping: latencyMs } : {}),
      reconnects: Math.max(0, initial.reconnects ?? 0),
      followTimeMs: Math.max(0, initial.followTimeMs ?? 0),
      engageTimeMs: Math.max(0, initial.engageTimeMs ?? 0),
      ...(initial.position !== undefined ? { position: { ...initial.position } } : {}),
      updatedAt: timestamp,
    };

    this.bots.set(botId, metrics);
    this.stateEnteredAt.set(botId, timestamp);
    const latBuffer = new RingBuffer<number>(this.latencyBufferSize);
    if (metrics.latencyMs !== null && Number.isFinite(metrics.latencyMs)) {
      latBuffer.push(metrics.latencyMs);
    }
    this.latencyBuffers.set(botId, latBuffer);

    this.pushEvent({
      timestamp,
      botId,
      type: "register",
      detail: metrics.state,
    });

    const view = this.buildBotView(metrics, timestamp);
    this.emitApiEvent({
      type: "bot_update",
      botId,
      bot: view,
      timestamp,
    });
    return view;
  }

  unregisterBot(botId: string): boolean {
    const removed = this.bots.delete(botId);
    this.stateEnteredAt.delete(botId);
    this.latencyBuffers.delete(botId);
    this.extraMetrics.delete(botId);
    this.onlineOverrides.delete(botId);
    if (removed) {
      const timestamp = this.now();
      this.pushEvent({
        timestamp,
        botId,
        type: "unregister",
      });
      this.emitApiEvent({
        type: "bot_removed",
        botId,
        timestamp,
      });
    }
    return removed;
  }

  updateBot(botId: string, patch: BotMetricsInput): BotMetrics {
    const current = this.bots.get(botId);
    if (!current) {
      return this.registerBot(botId, patch);
    }

    const timestamp = this.now();
    const prevState = current.state;

    if (patch.nick !== undefined) {
      current.nick = patch.nick;
    }
    const nextSquadId = patch.squadId !== undefined ? patch.squadId : patch.squad;
    if (nextSquadId !== undefined) {
      current.squadId = nextSquadId;
      if (nextSquadId === null) {
        delete current.squad;
      } else {
        current.squad = nextSquadId;
      }
    }
    if (patch.followTimeMs !== undefined) {
      current.followTimeMs = Math.max(0, patch.followTimeMs);
      if (patch.state === undefined || patch.state === prevState) {
        this.stateEnteredAt.set(botId, timestamp);
      }
    }
    if (patch.engageTimeMs !== undefined) {
      current.engageTimeMs = Math.max(0, patch.engageTimeMs);
      if (patch.state === undefined || patch.state === prevState) {
        this.stateEnteredAt.set(botId, timestamp);
      }
    }
    if (patch.state !== undefined) {
      this.transitionState(current, patch.state, timestamp);
    }
    if (patch.health !== undefined) {
      current.health = clampHealth(patch.health);
    }
    if (patch.food !== undefined) {
      current.food = patch.food;
    }
    if (patch.target !== undefined) {
      current.target = patch.target;
    }
    if (patch.hits !== undefined) {
      current.hits = Math.max(0, patch.hits);
    }
    if (patch.combo !== undefined) {
      current.combo = Math.max(0, patch.combo);
      if (patch.maxCombo === undefined && current.combo > current.maxCombo) {
        current.maxCombo = current.combo;
      }
    }
    if (patch.maxCombo !== undefined) {
      current.maxCombo = Math.max(current.combo, patch.maxCombo);
    }
    if (patch.deaths !== undefined) {
      current.deaths = Math.max(0, patch.deaths);
    }
    if (patch.proxy !== undefined) {
      if (patch.proxy === null) {
        delete current.proxy;
      } else {
        current.proxy = patch.proxy;
      }
    }
    const nextLatency = patch.latencyMs !== undefined ? patch.latencyMs : patch.ping;
    if (nextLatency !== undefined) {
      current.latencyMs = nextLatency;
      if (nextLatency === null) {
        delete current.ping;
      } else {
        current.ping = nextLatency;
        if (Number.isFinite(nextLatency)) {
          this.getOrCreateLatencyBuffer(botId).push(nextLatency);
        }
      }
    }
    if (patch.reconnects !== undefined) {
      current.reconnects = Math.max(0, patch.reconnects);
    }
    if (patch.position !== undefined) {
      current.position = { ...patch.position };
    }
    if (patch.metrics !== undefined) {
      const prevExtra = this.extraMetrics.get(botId) ?? {};
      this.extraMetrics.set(botId, { ...prevExtra, ...patch.metrics });
    }
    if (patch.online !== undefined) {
      this.onlineOverrides.set(botId, patch.online);
      current.online = patch.online;
    } else if (patch.state !== undefined) {
      this.onlineOverrides.delete(botId);
      current.online = !OFFLINE_STATES.has(current.state);
    } else {
      current.online = this.onlineOverrides.get(botId) ?? !OFFLINE_STATES.has(current.state);
    }
    current.updatedAt = timestamp;

    if (patch.state !== undefined && patch.state !== prevState) {
      this.pushEvent({
        timestamp,
        botId,
        type: "state_change",
        detail: `${prevState}->${patch.state}`,
      });
    } else {
      this.pushEvent({
        timestamp,
        botId,
        type: "update",
      });
    }

    const view = this.buildBotView(current, timestamp);
    this.emitApiEvent({
      type: "bot_update",
      botId,
      bot: view,
      timestamp,
    });
    return view;
  }

  setState(botId: string, state: BotState): BotMetrics {
    return this.updateBot(botId, { state });
  }

  setHealth(botId: string, health: number): BotMetrics {
    return this.updateBot(botId, { health });
  }

  setTarget(botId: string, target: string | null): BotMetrics {
    return this.updateBot(botId, { target });
  }

  recordHit(botId: string, count = 1): BotMetrics {
    const bot = this.ensureBot(botId);
    const timestamp = this.now();
    const delta = Math.max(0, count);
    bot.hits += delta;
    bot.combo += delta;
    if (bot.combo > bot.maxCombo) {
      bot.maxCombo = bot.combo;
    }
    bot.updatedAt = timestamp;
    this.pushEvent({
      timestamp,
      botId,
      type: "hit",
      value: delta,
    });
    const view = this.buildBotView(bot, timestamp);
    this.emitApiEvent({ type: "bot_update", botId, bot: view, timestamp });
    return view;
  }

  resetCombo(botId: string): BotMetrics {
    const bot = this.ensureBot(botId);
    const timestamp = this.now();
    bot.combo = 0;
    bot.updatedAt = timestamp;
    this.pushEvent({
      timestamp,
      botId,
      type: "update",
      detail: "combo_reset",
    });
    const view = this.buildBotView(bot, timestamp);
    this.emitApiEvent({ type: "bot_update", botId, bot: view, timestamp });
    return view;
  }

  recordDeath(botId: string): BotMetrics {
    const bot = this.ensureBot(botId);
    const timestamp = this.now();
    bot.deaths += 1;
    bot.combo = 0;
    bot.health = 0;
    this.transitionState(bot, "dead", timestamp);
    bot.online = false;
    bot.target = null;
    bot.updatedAt = timestamp;
    this.pushEvent({
      timestamp,
      botId,
      type: "death",
      value: bot.deaths,
    });
    const view = this.buildBotView(bot, timestamp);
    this.emitApiEvent({ type: "bot_update", botId, bot: view, timestamp });
    return view;
  }

  recordReconnect(botId: string): BotMetrics {
    const bot = this.ensureBot(botId);
    const timestamp = this.now();
    bot.reconnects += 1;
    bot.combo = 0;
    this.transitionState(bot, "connecting", timestamp);
    bot.online = true;
    bot.updatedAt = timestamp;
    this.pushEvent({
      timestamp,
      botId,
      type: "reconnect",
      value: bot.reconnects,
    });
    const view = this.buildBotView(bot, timestamp);
    this.emitApiEvent({ type: "bot_update", botId, bot: view, timestamp });
    return view;
  }

  recordLatency(botId: string, latencyMs: number): BotMetrics {
    const bot = this.ensureBot(botId);
    const timestamp = this.now();
    const sanitized = Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : 0;
    bot.latencyMs = sanitized;
    bot.ping = sanitized;
    bot.updatedAt = timestamp;
    this.getOrCreateLatencyBuffer(botId).push(sanitized);
    this.pushEvent({
      timestamp,
      botId,
      type: "latency",
      value: sanitized,
    });
    const view = this.buildBotView(bot, timestamp);
    this.emitApiEvent({ type: "bot_update", botId, bot: view, timestamp });
    return view;
  }

  getBot(botId: string): BotMetrics | undefined {
    const bot = this.bots.get(botId);
    return bot ? this.buildBotView(bot, this.now()) : undefined;
  }

  listBots(): BotMetrics[] {
    return this.listBotsAt(this.now());
  }

  getBotLatencyHistory(botId: string): number[] {
    const buf = this.latencyBuffers.get(botId);
    return buf ? buf.toArray() : [];
  }

  getRecentEvents(limit?: number): TelemetryEvent[] {
    return this.events.latest(limit).map((event) => ({ ...event }));
  }

  aggregateSquads(timestamp = this.now()): Record<string, SquadMetrics> {
    return this.aggregateSquadsFromBots(this.listBotsAt(timestamp));
  }

  getSquadMetrics(squadId: string): SquadMetrics | undefined {
    const squads = this.aggregateSquads();
    return squads[squadId];
  }

  snapshot(options: SnapshotOptions = {}): TelemetrySnapshot {
    const timestamp = this.now();
    const includeEvents = options.includeEvents ?? true;
    const bots = this.listBotsAt(timestamp);
    const fleet = aggregateBots(bots);
    const squads = this.aggregateSquadsFromBots(bots);
    const recentEvents = includeEvents
      ? this.events.latest(options.eventLimit).map((event) => ({ ...event }))
      : [];

    return {
      timestamp,
      fleet,
      squads,
      bots,
      recentEvents,
    };
  }

  private listBotsAt(timestamp: number): BotMetrics[] {
    const raw = Array.from(this.bots.values());
    return raw
      .map((bot) => this.buildBotView(bot, timestamp))
      .sort((a, b) => a.botId.localeCompare(b.botId));
  }

  private aggregateSquadsFromBots(bots: readonly BotMetrics[]): Record<string, SquadMetrics> {
    const grouped = new Map<string, BotMetrics[]>();

    for (const bot of bots) {
      const key = bot.squadId ?? this.unassignedSquadId;
      const list = grouped.get(key);
      if (list) {
        list.push(bot);
      } else {
        grouped.set(key, [bot]);
      }
    }

    const result: Record<string, SquadMetrics> = {};
    const sortedSquadIds = Array.from(grouped.keys()).sort((a, b) =>
      a.localeCompare(b),
    );

    for (const squadId of sortedSquadIds) {
      const squadBots = grouped.get(squadId) ?? [];
      const base = aggregateBots(squadBots);
      const targetSet = new Set<string>();
      const botIds: string[] = [];

      for (const bot of squadBots) {
        botIds.push(bot.botId);
        if (bot.target !== null && bot.target.length > 0) {
          targetSet.add(bot.target);
        }
      }

      botIds.sort((a, b) => a.localeCompare(b));

      result[squadId] = {
        squadId,
        ...base,
        targets: Array.from(targetSet).sort((a, b) => a.localeCompare(b)),
        botIds,
      };
    }

    return result;
  }

  toPrometheus(options: PrometheusOptions = {}): string {
    const prefix = sanitizePrefix(options.prefix ?? "mush_bot");
    const includeBots = options.includeBotMetrics ?? true;
    const includeSquads = options.includeSquadMetrics ?? true;
    const snap = this.snapshot({ includeEvents: false });
    const lines: string[] = [];

    const botLabels = (bot: BotMetrics): Record<string, string> => ({
      bot: bot.botId,
      squad: bot.squadId ?? this.unassignedSquadId,
    });

    const pushBotSeries = (
      name: string,
      help: string,
      type: "gauge" | "counter",
      value: (bot: BotMetrics) => number,
      bots: BotMetrics[] = snap.bots,
    ): void => {
      lines.push(`# HELP ${prefix}_${name} ${help}`, `# TYPE ${prefix}_${name} ${type}`);
      for (const bot of bots) {
        lines.push(`${prefix}_${name}${formatLabels(botLabels(bot))} ${value(bot)}`);
      }
    };

    lines.push(
      `# HELP ${prefix}_fleet_bots_total Total registered bots in the fleet`,
      `# TYPE ${prefix}_fleet_bots_total gauge`,
      `${prefix}_fleet_bots_total ${snap.fleet.botCount}`,
      `# HELP ${prefix}_fleet_bots_online Online bots in the fleet`,
      `# TYPE ${prefix}_fleet_bots_online gauge`,
      `${prefix}_fleet_bots_online ${snap.fleet.onlineCount}`,
      `# HELP ${prefix}_fleet_hits_total Total hits dealt across the fleet`,
      `# TYPE ${prefix}_fleet_hits_total counter`,
      `${prefix}_fleet_hits_total ${snap.fleet.totalHits}`,
      `# HELP ${prefix}_fleet_combo_max Max combo achieved across the fleet`,
      `# TYPE ${prefix}_fleet_combo_max gauge`,
      `${prefix}_fleet_combo_max ${snap.fleet.maxCombo}`,
      `# HELP ${prefix}_fleet_deaths_total Total deaths across the fleet`,
      `# TYPE ${prefix}_fleet_deaths_total counter`,
      `${prefix}_fleet_deaths_total ${snap.fleet.totalDeaths}`,
      `# HELP ${prefix}_fleet_reconnects_total Total reconnects across the fleet`,
      `# TYPE ${prefix}_fleet_reconnects_total counter`,
      `${prefix}_fleet_reconnects_total ${snap.fleet.totalReconnects}`,
      `# HELP ${prefix}_fleet_follow_time_ms_total Total time spent in follow state across the fleet`,
      `# TYPE ${prefix}_fleet_follow_time_ms_total counter`,
      `${prefix}_fleet_follow_time_ms_total ${snap.fleet.totalFollowTimeMs}`,
      `# HELP ${prefix}_fleet_engage_time_ms_total Total time spent in engage state across the fleet`,
      `# TYPE ${prefix}_fleet_engage_time_ms_total counter`,
      `${prefix}_fleet_engage_time_ms_total ${snap.fleet.totalEngageTimeMs}`,
    );

    if (includeSquads) {
      const squadList = Object.values(snap.squads);
      if (squadList.length > 0) {
        const pushSquadSeries = (
          name: string,
          help: string,
          value: (squad: SquadMetrics) => number,
          squads: SquadMetrics[] = squadList,
          type: "gauge" | "counter" = "gauge",
        ): void => {
          lines.push(`# HELP ${prefix}_${name} ${help}`, `# TYPE ${prefix}_${name} ${type}`);
          for (const squad of squads) {
            lines.push(
              `${prefix}_${name}${formatLabels({ squad: squad.squadId })} ${value(squad)}`,
            );
          }
        };

        pushSquadSeries("squad_bots", "Number of bots per squad", (sq) => sq.botCount);
        pushSquadSeries("squad_health_avg", "Average health per squad", (sq) => sq.avgHealth);
        pushSquadSeries("squad_combo_avg", "Average active combo per squad", (sq) => sq.avgCombo);
        pushSquadSeries("squad_combo_max", "Max combo achieved per squad", (sq) => sq.maxCombo);
        pushSquadSeries(
          "squad_targets_active",
          "Number of distinct active targets per squad",
          (sq) => sq.targets.length,
        );
        pushSquadSeries(
          "squad_deaths_total",
          "Total deaths per squad",
          (sq) => sq.totalDeaths,
          squadList,
          "counter",
        );
        pushSquadSeries(
          "squad_follow_time_ms_total",
          "Total time spent in follow state per squad in ms",
          (sq) => sq.totalFollowTimeMs,
          squadList,
          "counter",
        );
        pushSquadSeries(
          "squad_engage_time_ms_total",
          "Total time spent in engage state per squad in ms",
          (sq) => sq.totalEngageTimeMs,
          squadList,
          "counter",
        );

        lines.push(
          `# HELP ${prefix}_squad_state_bots Number of bots per squad and state`,
          `# TYPE ${prefix}_squad_state_bots gauge`,
        );
        for (const sq of squadList) {
          for (const state of Object.keys(sq.stateCounts).sort((a, b) => a.localeCompare(b))) {
            lines.push(
              `${prefix}_squad_state_bots${formatLabels({ squad: sq.squadId, state })} ${sq.stateCounts[state] ?? 0}`,
            );
          }
        }

        const squadsWithLatency = squadList.filter((sq) => sq.avgLatencyMs !== null);
        if (squadsWithLatency.length > 0) {
          pushSquadSeries(
            "squad_latency_ms_avg",
            "Average latency in ms per squad",
            (sq) => sq.avgLatencyMs ?? 0,
            squadsWithLatency,
          );
        }
      }
    }

    if (includeBots && snap.bots.length > 0) {
      pushBotSeries("health", "Current bot health", "gauge", (bot) => bot.health);
      pushBotSeries("hits_total", "Total hits dealt by bot", "counter", (bot) => bot.hits);
      pushBotSeries("combo", "Current active hit combo per bot", "gauge", (bot) => bot.combo);
      pushBotSeries("combo_max", "Max hit combo achieved per bot", "gauge", (bot) => bot.maxCombo);
      pushBotSeries("deaths_total", "Total deaths per bot", "counter", (bot) => bot.deaths);
      pushBotSeries(
        "reconnects_total",
        "Total reconnects per bot",
        "counter",
        (bot) => bot.reconnects,
      );
      pushBotSeries(
        "follow_time_ms_total",
        "Total time spent in follow state per bot in ms",
        "counter",
        (bot) => bot.followTimeMs,
      );
      pushBotSeries(
        "engage_time_ms_total",
        "Total time spent in engage state per bot in ms",
        "counter",
        (bot) => bot.engageTimeMs,
      );

      const botsWithLatency = snap.bots.filter((bot) => bot.latencyMs !== null);
      if (botsWithLatency.length > 0) {
        pushBotSeries(
          "latency_ms",
          "Last observed latency in ms per bot",
          "gauge",
          (bot) => bot.latencyMs ?? 0,
          botsWithLatency,
        );
      }

      const botsWithTarget = snap.bots.filter(
        (bot) => bot.target !== null && bot.target.length > 0,
      );
      if (botsWithTarget.length > 0) {
        lines.push(
          `# HELP ${prefix}_target_info Current bot target indicator (1 = active)`,
          `# TYPE ${prefix}_target_info gauge`,
        );
        for (const bot of botsWithTarget) {
          lines.push(
            `${prefix}_target_info${formatLabels({ ...botLabels(bot), target: bot.target ?? "" })} 1`,
          );
        }
      }

      lines.push(
        `# HELP ${prefix}_state_info Current bot state indicator (1 = active)`,
        `# TYPE ${prefix}_state_info gauge`,
      );
      for (const bot of snap.bots) {
        lines.push(`${prefix}_state_info${formatLabels({ ...botLabels(bot), state: bot.state })} 1`);
      }
    }

    return `${lines.join("\n")}\n`;
  }

  reset(): void {
    this.bots.clear();
    this.stateEnteredAt.clear();
    this.latencyBuffers.clear();
    this.extraMetrics.clear();
    this.onlineOverrides.clear();
    this.events.clear();
  }

  private transitionState(bot: BotMetrics, nextState: BotState, timestamp: number): void {
    if (bot.state === nextState) {
      return;
    }
    const enteredAt = this.stateEnteredAt.get(bot.botId) ?? bot.updatedAt;
    const elapsed = Math.max(0, timestamp - enteredAt);
    if (bot.state === "follow") {
      bot.followTimeMs += elapsed;
    } else if (bot.state === "engage") {
      bot.engageTimeMs += elapsed;
    }
    bot.state = nextState;
    this.onlineOverrides.delete(bot.botId);
    this.stateEnteredAt.set(bot.botId, timestamp);
  }

  private buildBotView(bot: BotMetrics, timestamp: number): BotMetrics {
    const enteredAt = this.stateEnteredAt.get(bot.botId) ?? bot.updatedAt;
    const elapsed = Math.max(0, timestamp - enteredAt);
    const followTimeMs = bot.followTimeMs + (bot.state === "follow" ? elapsed : 0);
    const engageTimeMs = bot.engageTimeMs + (bot.state === "engage" ? elapsed : 0);
    const extra = this.extraMetrics.get(bot.botId);
    const online = this.onlineOverrides.get(bot.botId) ?? !OFFLINE_STATES.has(bot.state);

    return {
      ...bot,
      id: bot.botId,
      online,
      ...(bot.squadId !== null ? { squad: bot.squadId } : {}),
      ...(bot.latencyMs !== null ? { ping: bot.latencyMs } : {}),
      ...(bot.position !== undefined ? { position: { ...bot.position } } : {}),
      followTimeMs,
      engageTimeMs,
      metrics: {
        ...(extra ?? {}),
        hits: bot.hits,
        combo: bot.combo,
        maxCombo: bot.maxCombo,
        deaths: bot.deaths,
        reconnects: bot.reconnects,
        followTimeMs,
        engageTimeMs,
        latencyMs: bot.latencyMs,
      },
    };
  }

  private emitApiEvent(event: ApiTelemetryEvent): void {
    for (const listener of this.apiListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from telemetry updates.
      }
    }
  }

  private ensureBot(botId: string): BotMetrics {
    const existing = this.bots.get(botId);
    if (existing) {
      return existing;
    }
    this.registerBot(botId);
    const created = this.bots.get(botId);
    if (!created) {
      throw new Error(`Failed to register bot ${botId}`);
    }
    return created;
  }

  private getOrCreateLatencyBuffer(botId: string): RingBuffer<number> {
    let buf = this.latencyBuffers.get(botId);
    if (!buf) {
      buf = new RingBuffer<number>(this.latencyBufferSize);
      this.latencyBuffers.set(botId, buf);
    }
    return buf;
  }

  private pushEvent(event: TelemetryEvent): void {
    this.events.push(event);
  }
}

export function createTelemetryCollector(
  options?: TelemetryCollectorOptions,
): TelemetryCollector {
  return new TelemetryCollector(options);
}
