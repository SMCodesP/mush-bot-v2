/**
 * Tactical PvP brain for 1.8.9.
 *
 * Per tick it:
 *  1. reads a `PerceptionSnapshot` (or builds one with `buildPerception`);
 *  2. selects a target with `TargetSelector` (distance/threat/health/isolation/class);
 *  3. computes a surround slot with `src/pvp/surround.ts`;
 *  4. computes a lead aim with `src/pvp/predict.ts`;
 *  5. runs a combo plan and drives `bot.swordpvp.attack/stop`, falling back to
 *     `bot.lookAt` + `bot.attack` when the plugin is not loaded.
 *
 * The brain does not move the bot by itself: it returns `desiredPosition` and,
 * optionally, calls an injected `moveTo` (pathfinder/controller owns movement,
 * so it cannot fight the PvP plugin over control states).
 *
 * Combo is pluggable (`ComboPlanner`). `src/pvp/combo.ts` was not present when
 * this module was written; an implementation can be injected through
 * `PvpBrainOptions.combo`. The default planner only gates hit cadence and
 * leaves W-tap/strafe/crit to the plugin.
 */

import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import {
  buildPerception,
  type NearbyPlayer,
  type PerceptionBot,
  type PerceptionContext,
  type PerceptionEntity,
  type PerceptionSnapshot,
} from "../behavior/perception.ts";
import {
  predictAim,
  type HumanNoiseConfig,
  type YawPitch,
} from "./predict.ts";
import {
  assignSurroundSlots,
  type SurroundBot,
  type SurroundTarget,
  type Vec3Like,
} from "./surround.ts";
import {
  candidatesFromPerception,
  classifyTarget,
  TargetSelector,
  type ScoredTarget,
  type TargetCandidate,
  type TargetSelectorConfig,
} from "./target.ts";

export type BrainState =
  | "IDLE"
  | "APPROACH"
  | "SURROUND"
  | "ENGAGE"
  | "RETREAT"
  | "DEAD";

export type AttackMode = "swordpvp" | "fallback" | "none";

export interface SwordPvpCompat {
  attack(target: Entity): Promise<unknown> | unknown;
  stop(): void;
}

export interface BrainEntity extends PerceptionEntity {
  health?: number;
  isValid?: boolean;
}

/**
 * Structural view of the bot used by the brain. A real mineflayer `Bot` with
 * the custom-pvp plugin satisfies it; tests pass lightweight fakes.
 */
export interface BrainBot extends PerceptionBot {
  entities?: Record<string, BrainEntity | undefined>;
  swordpvp?: SwordPvpCompat | null;
  lookAt?(point: Vec3, force?: boolean): Promise<void>;
  attack?(entity: Entity): void;
  setControlState?(control: string, state: boolean): void;
  clearControlStates?(): void;
}

export interface ComboContext {
  readonly now: number;
  readonly targetId: string;
  readonly distance: number;
  readonly inAttackRange: boolean;
  readonly selfHealth: number;
  readonly targetHealth?: number;
  readonly ticksSinceLastAttack: number;
  readonly hasPlugin: boolean;
}

export interface ComboDecision {
  readonly attack: boolean;
  readonly sprint: boolean;
  readonly jump: boolean;
  readonly reason: string;
}

export interface ComboPlanner {
  plan(context: ComboContext): ComboDecision;
}

export interface DefaultComboPlannerOptions {
  /** Time between hits in milliseconds (10 ticks = 500 ms in 1.8.9). */
  readonly attackIntervalMs?: number;
  /** Sprint above this distance (default 2.2). */
  readonly sprintDistance?: number;
}

/**
 * Minimal default combo: hit at ~10-tick cadence in range, ask for sprint while
 * closing the gap. W-tap, strafe, crit-hop and rotation stay with SwordPvp.
 */
export function createDefaultComboPlanner(
  options: DefaultComboPlannerOptions = {},
): ComboPlanner {
  const intervalTicks = Math.max(1, Math.round((options.attackIntervalMs ?? 500) / 50));
  const sprintDistance = options.sprintDistance ?? 2.2;

  return {
    plan(context: ComboContext): ComboDecision {
      const ready = context.ticksSinceLastAttack >= intervalTicks;
      return {
        attack: context.inAttackRange && ready,
        sprint: context.distance > sprintDistance,
        jump: false,
        reason: context.inAttackRange
          ? ready
            ? "hit_ready"
            : "hit_cooldown"
          : "out_of_range",
      };
    },
  };
}

export interface PvpBrainOptions {
  /** Custom snapshot source; defaults to `buildPerception(bot, perceptionContext)`. */
  readonly perception?: () => PerceptionSnapshot;
  readonly perceptionContext?: PerceptionContext;
  readonly selector?: TargetSelector;
  readonly selectorConfig?: Partial<TargetSelectorConfig>;
  readonly combo?: ComboPlanner;
  /** Default TTL for `setForcedTarget` in milliseconds (default 3000). */
  readonly forcedTargetTtlMs?: number;
  /** Distance at which the bot stops positioning and engages (default 3.2). */
  readonly engageRange?: number;
  /** Weapon reach used for the attack gate (default 3.0). */
  readonly attackRange?: number;
  /** Target is dropped beyond this distance (default: selector maxDistance). */
  readonly disengageRange?: number;
  /** Health at/below which the bot retreats and stops attacking (default 8). */
  readonly retreatHealth?: number;
  /** How far to back off while retreating (default 8 blocks). */
  readonly retreatDistance?: number;
  /** Default combo hit interval when no `combo` is injected (default 500 ms). */
  readonly attackIntervalMs?: number;
  readonly pingMs?: number;
  readonly reactionMs?: number;
  readonly aimNoise?: HumanNoiseConfig;
  readonly maxLeadTicks?: number;
  readonly maxYawDelta?: number;
  readonly maxPitchDelta?: number;
  /** Vertical offset from target feet for aim (default 1.4). */
  readonly targetAimOffsetY?: number;
  readonly now?: () => number;
  /** Optional coordinator-assigned surround slot position (skips local Hungarian). */
  readonly assignedSlot?: () => Vec3Like | null;
  /** Optional movement hook (pathfinder/controller); receives surroundings. */
  readonly moveTo?: (position: Vec3Like) => void;
}

export interface BrainDecision {
  readonly state: BrainState;
  readonly reason: string;
  readonly targetId: string | null;
  readonly targetUsername: string | null;
  readonly targetClass: string | null;
  readonly distance: number | null;
  readonly desiredPosition: Vec3Like | null;
  readonly aim: YawPitch | null;
  readonly aimPoint: Vec3Like | null;
  readonly attackMode: AttackMode;
  readonly attacked: boolean;
  readonly stopped: boolean;
  readonly combo: ComboDecision | null;
}

/** Public runtime view for the control plane/dashboard. */
export interface PvpBrainState {
  readonly state: BrainState;
  readonly targetId: string | null;
  readonly targetUsername: string | null;
  /** Raw forced target id, even after it expires (cleared on the next update). */
  readonly forcedTargetId: string | null;
  readonly forcedUntil: number | null;
  readonly forcedTargetActive: boolean;
  readonly lastDecision: BrainDecision | null;
}

export const DEFAULT_FORCED_TARGET_TTL_MS = 3000;

interface ResolvedOptions {
  readonly perception?: () => PerceptionSnapshot;
  readonly perceptionContext?: PerceptionContext;
  readonly combo: ComboPlanner;
  readonly forcedTargetTtlMs: number;
  readonly engageRange: number;
  readonly attackRange: number;
  readonly disengageRange: number;
  readonly retreatHealth: number;
  readonly retreatDistance: number;
  readonly pingMs: number;
  readonly reactionMs: number;
  readonly aimNoise: HumanNoiseConfig;
  readonly maxLeadTicks: number;
  readonly maxYawDelta: number;
  readonly maxPitchDelta: number;
  readonly targetAimOffsetY: number;
  readonly now: () => number;
  readonly assignedSlot?: () => Vec3Like | null;
  readonly moveTo?: (position: Vec3Like) => void;
}

const PLAYER_EYE_HEIGHT = 1.62;
const MAX_SURROUND_SLOTS = 8;
const SURROUND_ALLY_RANGE = 6.0;

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Returns `value` when it is a finite number, otherwise `fallback`. */
function finiteOr(value: number | null | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) ? value : fallback;
}

/** Non-negative finite value with a fallback for NaN/Infinity/negatives. */
function nonNegativeFinite(value: number | null | undefined, fallback = 0): number {
  return Math.max(0, finiteOr(value, fallback));
}

/** Strictly positive finite value with a fallback. */
function positiveFinite(value: number | null | undefined, fallback: number): number {
  const parsed = finiteOr(value, fallback);
  return parsed > 0 ? parsed : fallback;
}

function isFinitePoint(point: Vec3Like): boolean {
  return (
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    Number.isFinite(point.z)
  );
}

function distance3D(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export class PvpBrain {
  readonly bot: BrainBot;
  private readonly selector: TargetSelector;
  private readonly options: ResolvedOptions;
  private previousSlots: Record<string, number> = {};
  private lastAttackAt = Number.NEGATIVE_INFINITY;
  private lastAttackTargetId: string | null = null;
  private forcedTargetId: string | null = null;
  private forcedUntil = 0;
  private assignedSlotPosition: Vec3Like | null = null;
  private assignedSlotTargetId: string | null = null;
  private assignedSlotUntil = 0;
  private lastDecision: BrainDecision | null = null;

  constructor(bot: BrainBot, options: PvpBrainOptions = {}) {
    this.bot = bot;
    this.selector = options.selector ?? new TargetSelector(options.selectorConfig);

    const selectorMaxDistance = this.selector.getConfig().maxDistance;

    this.options = {
      perception: options.perception,
      perceptionContext: options.perceptionContext,
      combo:
        options.combo ??
        createDefaultComboPlanner({ attackIntervalMs: options.attackIntervalMs }),
      forcedTargetTtlMs: positiveFinite(
        options.forcedTargetTtlMs,
        DEFAULT_FORCED_TARGET_TTL_MS,
      ),
      engageRange: positiveFinite(options.engageRange, 3.2),
      attackRange: positiveFinite(options.attackRange, 3.0),
      disengageRange: positiveFinite(options.disengageRange, selectorMaxDistance),
      retreatHealth: nonNegativeFinite(options.retreatHealth, 8),
      retreatDistance: positiveFinite(options.retreatDistance, 8),
      pingMs: nonNegativeFinite(options.pingMs, 0),
      reactionMs: nonNegativeFinite(options.reactionMs, 0),
      aimNoise: options.aimNoise ?? {},
      maxLeadTicks: nonNegativeFinite(options.maxLeadTicks, 20),
      maxYawDelta: nonNegativeFinite(options.maxYawDelta, 0.6),
      maxPitchDelta: nonNegativeFinite(options.maxPitchDelta, 0.35),
      targetAimOffsetY: finiteOr(options.targetAimOffsetY, 1.4),
      now: options.now ?? Date.now,
      assignedSlot: options.assignedSlot,
      moveTo: options.moveTo,
    };
  }

  /** Finite timestamp; a broken clock hook must not poison decisions. */
  private now(): number {
    return finiteOr(this.options.now(), Date.now());
  }

  getSelector(): TargetSelector {
    return this.selector;
  }

  /**
   * Forces the next ticks to prefer `targetId` (entity id or username) while
   * it remains eligible. `null`/empty clears the override.
   *
   * @param ttlMs override lifetime; defaults to `forcedTargetTtlMs` (3000 ms).
   */
  setForcedTarget(targetId: string | null, ttlMs?: number): void {
    const id = targetId?.trim() ?? "";
    if (id.length === 0) {
      this.forcedTargetId = null;
      this.forcedUntil = 0;
      return;
    }

    const ttl =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
        ? ttlMs
        : this.options.forcedTargetTtlMs;
    this.forcedTargetId = id;
    this.forcedUntil = this.now() + ttl;
  }

  /**
   * Overrides local surround slot calculation with a coordinator-assigned slot
   * position (single source of truth). `null` clears the override.
   */
  setAssignedSlot(
    position: Vec3Like | null,
    ttlMs?: number,
    targetId?: string | null,
  ): void {
    if (
      !position ||
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z)
    ) {
      this.assignedSlotPosition = null;
      this.assignedSlotTargetId = null;
      this.assignedSlotUntil = 0;
      return;
    }

    const ttl =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
        ? ttlMs
        : this.options.forcedTargetTtlMs;
    this.assignedSlotPosition = { x: position.x, y: position.y, z: position.z };
    const trimmedTarget = targetId?.trim() ?? "";
    this.assignedSlotTargetId = trimmedTarget.length > 0 ? trimmedTarget : null;
    this.assignedSlotUntil = this.now() + ttl;
  }

  /** Last decision plus forced-target bookkeeping for dashboards. */
  getState(): PvpBrainState {
    const now = this.now();
    return {
      state: this.lastDecision?.state ?? "IDLE",
      targetId: this.lastDecision?.targetId ?? null,
      targetUsername: this.lastDecision?.targetUsername ?? null,
      forcedTargetId: this.forcedTargetId,
      forcedUntil: this.forcedTargetId === null ? null : this.forcedUntil,
      forcedTargetActive:
        this.forcedTargetId !== null && now < this.forcedUntil,
      lastDecision: this.lastDecision,
    };
  }

  reset(): void {
    this.selector.reset();
    this.previousSlots = {};
    this.lastAttackAt = Number.NEGATIVE_INFINITY;
    this.lastAttackTargetId = null;
    this.forcedTargetId = null;
    this.forcedUntil = 0;
    this.assignedSlotPosition = null;
    this.assignedSlotTargetId = null;
    this.assignedSlotUntil = 0;
    this.lastDecision = null;
  }

  /** Runs one decision tick. Side effects: attack/stop calls and `moveTo`. */
  update(): BrainDecision {
    const now = this.now();
    const snapshot = this.readSnapshot();
    const health = finiteOr(snapshot.health, 20);

    if (health <= 0) {
      const stopped = this.stopEngagement();
      // A dead tick must not keep hysteresis or stale overrides for respawn.
      this.selector.reset();
      this.previousSlots = {};
      this.forcedTargetId = null;
      this.forcedUntil = 0;
      this.assignedSlotPosition = null;
      this.assignedSlotTargetId = null;
      this.assignedSlotUntil = 0;
      return this.finish(this.emptyDecision("DEAD", "dead", stopped));
    }

    const candidates = candidatesFromPerception(snapshot, {
      now,
      targetHealth: (player) => this.healthOf(player),
    });
    this.expireForcedTarget(now);
    const selection = this.selector.select(candidates, { now });
    const forced = this.forcedCandidate(selection.ranked);
    const target = forced ?? selection.target;
    const selectionReason = forced ? "forced_target" : selection.reason;

    if (!target) {
      const stopped = this.stopEngagement();
      return this.finish(this.emptyDecision("IDLE", selectionReason, stopped));
    }

    const targetPosition = target.position;
    const selfPosition = snapshot.self.position;
    const measuredDistance =
      targetPosition && isFinitePoint(selfPosition) && isFinitePoint(targetPosition)
        ? distance3D(selfPosition, targetPosition)
        : Number.NaN;
    const distance = Number.isFinite(measuredDistance)
      ? Math.max(0, measuredDistance)
      : Number.isFinite(target.distance)
        ? Math.max(0, target.distance)
        : Number.POSITIVE_INFINITY;
    const entity = this.entityOf(target);

    if (distance > this.options.disengageRange) {
      const stopped = this.stopEngagement();
      return this.finish(
        this.targetDecision("IDLE", "target_out_of_range", target, distance, {
          stopped,
        }),
      );
    }

    if (health <= this.options.retreatHealth) {
      const stopped = this.stopEngagement();
      const retreat = this.retreatPoint(selfPosition, targetPosition);
      if (retreat) {
        this.move(retreat);
      }
      return this.finish(
        this.targetDecision("RETREAT", "low_health_retreat", target, distance, {
          desiredPosition: retreat,
          stopped,
        }),
      );
    }

    const inAttackRange = distance <= this.options.attackRange;
    const inEngageRange = distance <= this.options.engageRange;

    let state: BrainState;
    let desiredPosition: Vec3Like | null = null;

    if (!inEngageRange) {
      state = "APPROACH";
      desiredPosition = this.surroundPosition(target, snapshot);
    } else if (!inAttackRange) {
      state = "SURROUND";
      desiredPosition = this.surroundPosition(target, snapshot);
    } else {
      state = "ENGAGE";
    }

    // Leaving reach: stop the plugin so it does not chase on its own while the
    // brain repositions to a surround slot.
    let stopped = false;
    if (!inAttackRange && this.lastAttackTargetId !== null) {
      stopped = this.stopEngagement();
    }

    if (desiredPosition) {
      this.move(desiredPosition);
    }

    const aimResult = targetPosition
      ? this.computeAim(target, snapshot)
      : null;
    const aim = aimResult ? { yaw: aimResult.yaw, pitch: aimResult.pitch } : null;
    const aimPoint = aimResult
      ? {
          x: aimResult.predictedTarget.x,
          y: aimResult.predictedTarget.y,
          z: aimResult.predictedTarget.z,
        }
      : null;

    const targetChanged = this.lastAttackTargetId !== target.id;
    if (targetChanged) {
      this.lastAttackAt = Number.NEGATIVE_INFINITY;
    }

    const ticksSinceLastAttack = Math.max(
      0,
      (now - this.lastAttackAt) / 50,
    );
    const combo = this.options.combo.plan({
      now,
      targetId: target.id,
      distance,
      inAttackRange,
      selfHealth: health,
      targetHealth:
        target.health !== undefined && Number.isFinite(target.health)
          ? target.health
          : undefined,
      ticksSinceLastAttack,
      hasPlugin: this.plugin() !== null,
    });

    // Never swing through walls: the fallback path has no server-side veto, so
    // honor the perception LOS flag (undefined means "unknown", keep attacking).
    const hasLineOfSight = target.threat?.hasLineOfSight !== false;
    let attacked = false;
    let attackMode: AttackMode = "none";

    if (inAttackRange && combo.attack && entity && hasLineOfSight) {
      const plugin = this.plugin();
      if (plugin) {
        attackMode = "swordpvp";
        attacked = this.attackWithPlugin(plugin, entity);
      } else if (this.bot.attack) {
        attackMode = "fallback";
        this.lookAt(aimPoint);
        attacked = this.attackFallback(entity);
      } else {
        attackMode = "none";
      }

      if (attacked) {
        this.lastAttackAt = now;
        this.lastAttackTargetId = target.id;
      }
    }

    return this.finish(
      this.targetDecision(state, selectionReason, target, distance, {
        desiredPosition,
        aim,
        aimPoint,
        attackMode,
        attacked,
        stopped,
        combo,
      }),
    );
  }

  private expireForcedTarget(now: number): void {
    if (this.forcedTargetId !== null && now >= this.forcedUntil) {
      this.forcedTargetId = null;
      this.forcedUntil = 0;
    }
  }

  private forcedCandidate(
    ranked: readonly ScoredTarget[],
  ): TargetCandidate | null {
    if (this.forcedTargetId === null) return null;
    const match = ranked.find(
      (entry) =>
        entry.candidate.id === this.forcedTargetId ||
        entry.candidate.username === this.forcedTargetId,
    );
    if (!match) return null;
    if (match.candidate.distance > this.options.disengageRange) return null;
    return match.candidate;
  }

  private finish(decision: BrainDecision): BrainDecision {
    this.lastDecision = decision;
    return decision;
  }

  private readSnapshot(): PerceptionSnapshot {
    if (this.options.perception) {
      return this.options.perception();
    }
    return buildPerception(this.bot, this.options.perceptionContext);
  }

  private entityById(entityId: number | undefined): BrainEntity | undefined {
    return entityId === undefined
      ? undefined
      : this.bot.entities?.[String(entityId)];
  }

  private healthOf(player: NearbyPlayer): number | undefined {
    const health = this.entityById(player.entityId)?.health;
    return typeof health === "number" ? health : undefined;
  }

  private entityOf(target: TargetCandidate): BrainEntity | undefined {
    const entity = this.entityById(target.entityId);
    return entity?.isValid === false ? undefined : entity;
  }

  private plugin(): SwordPvpCompat | null {
    const plugin = this.bot.swordpvp;
    if (
      plugin &&
      typeof plugin.attack === "function" &&
      typeof plugin.stop === "function"
    ) {
      return plugin;
    }
    return null;
  }

  private attackWithPlugin(plugin: SwordPvpCompat, entity: BrainEntity): boolean {
    try {
      const result = plugin.attack(entity as unknown as Entity);
      const promise = result as Promise<unknown> | undefined;
      void promise?.catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }

  private attackFallback(entity: BrainEntity): boolean {
    if (!this.bot.attack) return false;
    try {
      this.bot.attack(entity as unknown as Entity);
      return true;
    } catch {
      return false;
    }
  }

  private lookAt(point: Vec3Like | null): void {
    if (!point || !this.bot.lookAt) return;
    try {
      const result = this.bot.lookAt(
        new Vec3(point.x, point.y, point.z),
        true,
      );
      void result?.catch(() => undefined);
    } catch {
      // Aim is best-effort in fallback mode.
    }
  }

  private stopEngagement(): boolean {
    const wasEngaged = this.lastAttackTargetId !== null;
    this.lastAttackTargetId = null;
    this.lastAttackAt = Number.NEGATIVE_INFINITY;

    const plugin = this.plugin();
    if (!plugin || !wasEngaged) return false;

    try {
      plugin.stop();
      return true;
    } catch {
      return false;
    }
  }

  private move(position: Vec3Like | null): void {
    if (!position || !isFinitePoint(position) || !this.options.moveTo) return;
    try {
      this.options.moveTo(position);
    } catch {
      // Movement is owned by the caller; a throwing hook must not break combat.
    }
  }

  private retreatPoint(
    self: Vec3Like,
    target: Vec3Like | undefined,
  ): Vec3Like | null {
    if (!isFinitePoint(self)) return null;

    let dx = 0;
    let dz = -1;
    if (target && isFinitePoint(target)) {
      dx = self.x - target.x;
      dz = self.z - target.z;
      const length = Math.hypot(dx, dz);
      if (length > 1e-6) {
        dx /= length;
        dz /= length;
      } else {
        dx = 0;
        dz = -1;
      }
    }

    const point: Vec3Like = {
      x: self.x + dx * this.options.retreatDistance,
      y: self.y,
      z: self.z + dz * this.options.retreatDistance,
    };
    return isFinitePoint(point) ? point : null;
  }

  private surroundPosition(
    target: TargetCandidate,
    snapshot: PerceptionSnapshot,
  ): Vec3Like | null {
    if (
      !target.position ||
      !isFinitePoint(target.position) ||
      !isFinitePoint(snapshot.self.position)
    ) {
      return null;
    }

    // Single source of truth: if coordinator pushed an assigned slot, use it
    // directly instead of running a competing local Hungarian assignment.
    const hookSlot = this.options.assignedSlot?.() ?? null;
    if (hookSlot && isFinitePoint(hookSlot)) {
      return hookSlot;
    }

    const now = this.now();
    if (
      this.assignedSlotPosition &&
      isFinitePoint(this.assignedSlotPosition) &&
      now < this.assignedSlotUntil
    ) {
      const targetMatches =
        this.assignedSlotTargetId === null ||
        this.assignedSlotTargetId === target.id ||
        this.assignedSlotTargetId === target.username;
      if (targetMatches) {
        return this.assignedSlotPosition;
      }
    }

    const selfKey = snapshot.self.username;
    const leaderUsername = snapshot.leader?.username;
    const nearbyAllies: { bot: SurroundBot; dist: number }[] = [];

    for (const member of snapshot.party) {
      const ally = member.player;
      if (!ally) continue;
      if (ally.username === selfKey) continue;
      if (leaderUsername && ally.username === leaderUsername) continue;
      if (!isFinitePoint(ally.position)) continue;

      const distToTarget = distance3D(ally.position, target.position);
      if (!Number.isFinite(distToTarget) || distToTarget > SURROUND_ALLY_RANGE) {
        continue;
      }

      nearbyAllies.push({
        dist: distToTarget,
        bot: {
          id: ally.username,
          position: ally.position,
          velocity: ally.velocity,
        },
      });
    }

    nearbyAllies.sort((a, b) => a.dist - b.dist);
    const bots: SurroundBot[] = [
      {
        id: selfKey,
        position: snapshot.self.position,
        velocity: snapshot.self.velocity,
      },
      ...nearbyAllies.slice(0, MAX_SURROUND_SLOTS - 1).map((entry) => entry.bot),
    ];

    const surroundTarget: SurroundTarget = {
      id: target.id,
      position: target.position,
      yaw: finiteOr(target.yaw, 0),
      velocity:
        target.velocity && isFinitePoint(target.velocity)
          ? target.velocity
          : undefined,
    };

    const result = assignSurroundSlots(surroundTarget, bots, {
      slotCount: Math.min(bots.length, MAX_SURROUND_SLOTS),
      previousSlots: this.previousSlots,
    });

    for (const assignment of result.assignments) {
      this.previousSlots[assignment.botId] = assignment.slot.index;
      if (assignment.botId === selfKey) {
        return isFinitePoint(assignment.approach.position)
          ? assignment.approach.position
          : null;
      }
    }

    return null;
  }

  private computeAim(
    target: TargetCandidate,
    snapshot: PerceptionSnapshot,
  ): ReturnType<typeof predictAim> | null {
    if (
      !target.position ||
      !isFinitePoint(target.position) ||
      !isFinitePoint(snapshot.self.position)
    ) {
      return null;
    }

    const targetEntity = this.entityById(target.entityId);

    const origin = new Vec3(
      snapshot.self.position.x,
      snapshot.self.position.y + PLAYER_EYE_HEIGHT,
      snapshot.self.position.z,
    );

    const result = predictAim({
      origin,
      selfVelocity: new Vec3(
        finiteOr(snapshot.self.velocity.x, 0),
        finiteOr(snapshot.self.velocity.y, 0),
        finiteOr(snapshot.self.velocity.z, 0),
      ),
      targetPosition: new Vec3(
        target.position.x,
        target.position.y,
        target.position.z,
      ),
      targetVelocity: new Vec3(
        finiteOr(target.velocity?.x, 0),
        finiteOr(target.velocity?.y, 0),
        finiteOr(target.velocity?.z, 0),
      ),
      targetOnGround: targetEntity?.onGround ?? true,
      targetAimOffsetY: this.options.targetAimOffsetY,
      pingMs: this.options.pingMs,
      maxLeadTicks: this.options.maxLeadTicks,
      humanNoise: {
        ...this.options.aimNoise,
        reactionMs:
          finiteOr(this.options.aimNoise.reactionMs, this.options.reactionMs),
      },
      currentAngles: {
        yaw: finiteOr(snapshot.self.yaw, 0),
        pitch: finiteOr(snapshot.self.pitch, 0),
      },
      clampLimits: {
        maxYawDelta: clampNumber(this.options.maxYawDelta, 0, Math.PI),
        maxPitchDelta: clampNumber(this.options.maxPitchDelta, 0, Math.PI / 2),
      },
    });

    if (
      !Number.isFinite(result.yaw) ||
      !Number.isFinite(result.pitch) ||
      !isFinitePoint(result.predictedTarget)
    ) {
      return null;
    }

    return result;
  }

  private emptyDecision(
    state: BrainState,
    reason: string,
    stopped: boolean,
  ): BrainDecision {
    return {
      state,
      reason,
      targetId: null,
      targetUsername: null,
      targetClass: null,
      distance: null,
      desiredPosition: null,
      aim: null,
      aimPoint: null,
      attackMode: "none",
      attacked: false,
      stopped,
      combo: null,
    };
  }

  private targetDecision(
    state: BrainState,
    reason: string,
    target: TargetCandidate,
    distance: number,
    overrides: Partial<Omit<BrainDecision, "state" | "reason" | "targetId" | "targetUsername" | "targetClass" | "distance">> = {},
  ): BrainDecision {
    return {
      state,
      reason,
      targetId: target.id,
      targetUsername: target.username ?? null,
      targetClass: classifyTarget(target.heldItem),
      distance,
      desiredPosition: overrides.desiredPosition ?? null,
      aim: overrides.aim ?? null,
      aimPoint: overrides.aimPoint ?? null,
      attackMode: overrides.attackMode ?? "none",
      attacked: overrides.attacked ?? false,
      stopped: overrides.stopped ?? false,
      combo: overrides.combo ?? null,
    };
  }
}

/** Convenience factory. */
export function createPvpBrain(
  bot: BrainBot,
  options: PvpBrainOptions = {},
): PvpBrain {
  return new PvpBrain(bot, options);
}

/** Compile-time proof that a real mineflayer bot can be passed to the brain. */
export type MineflayerBotIsBrainBot = Bot extends BrainBot ? true : never;
