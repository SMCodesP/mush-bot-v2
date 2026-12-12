/**
 * Natural follower behavior for squads on 1.8.9.
 *
 * The bot keeps a rear ring/column slot around the leader, rotated by the
 * leader's yaw. Squads of 5-10 automatically use two staggered depth layers so
 * adjacent slots do not crowd. It navigates with `mineflayer-pathfinder`
 * (`GoalNear` for the slot, `GoalFollow` only to recover when far behind),
 * looks at the leader and syncs sprinting with hysteresis. When the leader
 * stops, the bot finishes entering its slot and then releases the controls;
 * when the leader resumes, the bot re-enters after a short delay without
 * jittering or jumping in place.
 *
 * Yaw convention follows Mineflayer's look vector: forward XZ =
 * (-sin(yaw), -cos(yaw)); yaw 0 faces -Z.
 */

import { goals } from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { distanceXZ, normalizeAngle, vectorXZToYaw, yawToUnitXZ } from "../pvp/surround.ts";

export type PathfinderGoal = goals.Goal;

export type FollowFormation = "ring" | "column" | "auto";
export type FollowMovement = "idle" | "near" | "follow";

export interface FollowPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Minimal leader/teammate shape. A full Mineflayer `Entity` satisfies it. */
export interface FollowEntity {
  readonly position: Vec3;
  readonly yaw?: number;
  readonly velocity?: Vec3;
  readonly height?: number;
  readonly username?: string;
}

export interface FollowGoalFactory<G = PathfinderGoal> {
  near(x: number, y: number, z: number, range: number): G;
  follow(leader: FollowEntity, range: number): G;
}

export interface FollowPathfinder<G = PathfinderGoal> {
  setGoal(goal: G | null, dynamic?: boolean): void;
  isMoving?(): boolean;
  /** Optional pathfinder movements object; toggling sprinting is how we sync gait. */
  readonly movements?: { allowSprinting?: boolean };
}

export interface FollowBot<G = PathfinderGoal> {
  readonly entity: { readonly position: Vec3 } | null;
  readonly pathfinder: FollowPathfinder<G>;
  lookAt(point: Vec3, force?: boolean): Promise<void> | void;
  setControlState?(control: "sprint" | "jump", state: boolean): void;
}

export interface FollowOptions {
  /** `auto` picks column for 1-2 bots and ring for 3+. Default: ring. */
  readonly formation?: FollowFormation;
  /** Nearest formation radius in blocks. Default: 3. */
  readonly minDistance?: number;
  /** Farthest formation radius in blocks. Default: 5. */
  readonly maxDistance?: number;
  /** Rear arc covered by ring slots, in degrees. Default: 180. */
  readonly arcDegrees?: number;
  /** Repulsion radius between teammates, in blocks. Default: 1.5. */
  readonly separationDistance?: number;
  /** Hard minimum slot-to-teammate distance after repulsion. Default: 0.9. */
  readonly hardSeparationDistance?: number;
  /** Weight of the teammate repulsion. Default: 1. */
  readonly separationStrength?: number;
  /** How far ahead teammate velocity is projected for separation, in ms. Default: 250. */
  readonly teammateLookaheadMs?: number;
  /** Behavior refresh interval, clamped to 250-500 ms. Default: 375. */
  readonly updateIntervalMs?: number;
  /** Time the leader must be still before the bot halts, in ms. Default: 500. */
  readonly stopDelayMs?: number;
  /** Delay after the leader resumes before the bot starts moving again, in ms. Default: 150. */
  readonly resumeDelayMs?: number;
  /** Time after resuming before sprinting again, in ms. Default: 300. */
  readonly resumeSprintGraceMs?: number;
  /** Leader speed (blocks/s) above which it counts as moving. Default: 0.4. */
  readonly leaderMovingSpeed?: number;
  /** Leader speed (blocks/s) above which the bot sprints. Default: 5. */
  readonly sprintSpeedThreshold?: number;
  /** Speed drop below the sprint threshold needed to stop sprinting. Default: 0.6. */
  readonly sprintHysteresis?: number;
  /** Distance to the leader that switches navigation to GoalFollow. Default: 14. */
  readonly catchUpDistance?: number;
  /** GoalNear acceptance radius. Default: 1. */
  readonly goalRange?: number;
  /** Slot movement that triggers a repath. Default: 1.2 blocks. */
  readonly repathDistance?: number;
  /** Minimum time between stalled repaths, in ms. Default: 250. */
  readonly repathCooldownMs?: number;
  /** Look-at refresh interval, in ms. Default: 700. */
  readonly lookAtIntervalMs?: number;
  /** Maximum distance to look at the leader. Default: 20. */
  readonly lookAtRange?: number;
  /** Look at the leader while following. Default: true. */
  readonly lookAt?: boolean;
  /** Match the leader's sprinting by toggling pathfinder sprinting. Default: true. */
  readonly sprintSync?: boolean;
}

export interface FollowConfig {
  readonly formation: FollowFormation;
  readonly minDistance: number;
  readonly maxDistance: number;
  readonly arcDegrees: number;
  readonly separationDistance: number;
  readonly hardSeparationDistance: number;
  readonly separationStrength: number;
  readonly teammateLookaheadMs: number;
  readonly updateIntervalMs: number;
  readonly stopDelayMs: number;
  readonly resumeDelayMs: number;
  readonly resumeSprintGraceMs: number;
  readonly leaderMovingSpeed: number;
  readonly sprintSpeedThreshold: number;
  readonly sprintHysteresis: number;
  readonly catchUpDistance: number;
  readonly goalRange: number;
  readonly repathDistance: number;
  readonly repathCooldownMs: number;
  readonly lookAtIntervalMs: number;
  readonly lookAtRange: number;
  readonly lookAt: boolean;
  readonly sprintSync: boolean;
}

export const DEFAULT_FOLLOW_CONFIG: FollowConfig = {
  formation: "ring",
  minDistance: 3,
  maxDistance: 5,
  arcDegrees: 180,
  separationDistance: 1.5,
  hardSeparationDistance: 0.9,
  separationStrength: 1,
  teammateLookaheadMs: 250,
  updateIntervalMs: 375,
  stopDelayMs: 500,
  resumeDelayMs: 150,
  resumeSprintGraceMs: 300,
  leaderMovingSpeed: 0.4,
  sprintSpeedThreshold: 5,
  sprintHysteresis: 0.6,
  catchUpDistance: 14,
  goalRange: 1,
  repathDistance: 1.2,
  repathCooldownMs: 250,
  lookAtIntervalMs: 700,
  lookAtRange: 20,
  lookAt: true,
  sprintSync: true,
};

export interface FollowSlot {
  readonly index: number;
  readonly total: number;
  readonly formation: "ring" | "column";
  /** Ring depth layer (0 = inner) or column row. */
  readonly layer: number;
  /** Number of depth layers/rows used by this formation. */
  readonly layerCount: number;
  /** Angle relative to the leader facing direction; PI is directly behind. */
  readonly relativeAngle: number;
  /** World yaw used to derive the offset. */
  readonly worldYaw: number;
  readonly distance: number;
  readonly position: FollowPoint;
}

export interface FollowState {
  readonly running: boolean;
  readonly leaderMoving: boolean;
  readonly leaderStillMs: number;
  readonly sprinting: boolean;
  readonly movement: FollowMovement;
  readonly target: FollowPoint | null;
  /** Current squad size used for slot generation (can change at runtime). */
  readonly count: number;
  /** Current slot index after wrapping into [0, count). */
  readonly slot: number;
}

export interface FollowBehavior {
  /** Starts the periodic 250-500 ms update loop. Safe to call twice. */
  start(): void;
  /** Stops the loop, clears the pathfinder goal and releases movement controls. */
  stop(): void;
  /** Runs a single update immediately (also used internally by the loop). */
  update(): void;
  isActive(): boolean;
  getTarget(): FollowPoint | null;
  getState(): FollowState;
}

export interface FollowTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** A fixed squad value or a function re-read every tick (dynamic squad sizes). */
export type FollowNumberSource = number | (() => number);

export interface FollowContext<G = PathfinderGoal> {
  readonly bot: FollowBot<G>;
  readonly leader: FollowEntity;
  /** Slot index, or a function for dynamic squad slot assignment. */
  readonly slot?: FollowNumberSource;
  /** Squad size, or a function for dynamic squad sizes. */
  readonly count?: FollowNumberSource;
  /** Party bots to keep distance from. Do not include this bot or the leader. */
  readonly teammates?: readonly FollowEntity[] | (() => readonly FollowEntity[]);
  readonly options?: FollowOptions;
  readonly goals?: FollowGoalFactory<G>;
  readonly timers?: FollowTimers;
  readonly now?: () => number;
}

const defaultTimers: FollowTimers = {
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

function finite(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function clamp(
  value: number | undefined,
  fallback: number,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
): number {
  return Math.min(max, Math.max(min, finite(value, fallback)));
}

export function resolveFollowOptions(options: FollowOptions = {}): FollowConfig {
  const defaults = DEFAULT_FOLLOW_CONFIG;
  let minDistance = finite(options.minDistance, defaults.minDistance);
  let maxDistance = finite(options.maxDistance, defaults.maxDistance);
  if (minDistance > maxDistance) {
    [minDistance, maxDistance] = [maxDistance, minDistance];
  }
  if (minDistance < 0) {
    minDistance = 0;
    maxDistance = Math.max(0, maxDistance);
  }

  const formation =
    options.formation === "column" || options.formation === "auto" ? options.formation : "ring";

  return {
    formation,
    minDistance,
    maxDistance,
    arcDegrees: clamp(options.arcDegrees, defaults.arcDegrees, 0, 360),
    separationDistance: clamp(options.separationDistance, defaults.separationDistance, 0),
    hardSeparationDistance: clamp(
      options.hardSeparationDistance,
      defaults.hardSeparationDistance,
      0,
    ),
    separationStrength: clamp(options.separationStrength, defaults.separationStrength, 0),
    teammateLookaheadMs: clamp(options.teammateLookaheadMs, defaults.teammateLookaheadMs, 0),
    updateIntervalMs: clamp(options.updateIntervalMs, defaults.updateIntervalMs, 250, 500),
    stopDelayMs: clamp(options.stopDelayMs, defaults.stopDelayMs, 0),
    resumeDelayMs: clamp(options.resumeDelayMs, defaults.resumeDelayMs, 0),
    resumeSprintGraceMs: clamp(options.resumeSprintGraceMs, defaults.resumeSprintGraceMs, 0),
    leaderMovingSpeed: clamp(options.leaderMovingSpeed, defaults.leaderMovingSpeed, 0),
    sprintSpeedThreshold: clamp(
      options.sprintSpeedThreshold,
      defaults.sprintSpeedThreshold,
      0,
    ),
    sprintHysteresis: clamp(options.sprintHysteresis, defaults.sprintHysteresis, 0),
    catchUpDistance: clamp(options.catchUpDistance, defaults.catchUpDistance, 0),
    goalRange: clamp(options.goalRange, defaults.goalRange, 0.1),
    repathDistance: clamp(options.repathDistance, defaults.repathDistance, 0.1),
    repathCooldownMs: clamp(options.repathCooldownMs, defaults.repathCooldownMs, 0),
    lookAtIntervalMs: clamp(options.lookAtIntervalMs, defaults.lookAtIntervalMs, 0),
    lookAtRange: clamp(options.lookAtRange, defaults.lookAtRange, 0),
    lookAt: options.lookAt ?? defaults.lookAt,
    sprintSync: options.sprintSync ?? defaults.sprintSync,
  };
}

function leaderYaw(leader: FollowEntity): number {
  if (typeof leader.yaw === "number" && Number.isFinite(leader.yaw)) {
    return leader.yaw;
  }
  const velocity = leader.velocity;
  if (velocity && Math.hypot(velocity.x, velocity.z) > 1e-4) {
    return vectorXZToYaw(velocity.x, velocity.z);
  }
  return 0;
}

function buildFollowSlot(
  leader: FollowEntity,
  slot: number,
  count: number,
  config: FollowConfig,
): FollowSlot {
  const total = Math.max(1, Math.trunc(finite(count, 1)));
  const rawSlot = finite(slot, 0);
  const index = ((Math.trunc(rawSlot) % total) + total) % total;
  const formation =
    config.formation === "auto" ? (total <= 2 ? "column" : "ring") : config.formation;

  let relativeAngle: number;
  let distance: number;
  let layer = 0;
  let layerCount = 1;

  if (formation === "column") {
    if (total === 1) {
      relativeAngle = Math.PI;
      distance = (config.minDistance + config.maxDistance) / 2;
    } else {
      // Two narrow files behind the leader; rows spread over the 3-5 m depth.
      const rows = Math.ceil(total / 2);
      const row = Math.floor(index / 2);
      const side = index % 2 === 0 ? -1 : 1;
      const rowRatio = rows <= 1 ? 0.5 : row / (rows - 1);
      distance = config.minDistance + (config.maxDistance - config.minDistance) * rowRatio;
      const lateralAngle = Math.atan2(0.8, Math.max(distance, 0.8));
      relativeAngle = Math.PI + side * lateralAngle;
      layer = row;
      layerCount = rows;
    }
  } else {
    // Slots fill a rear arc centered on "behind the leader". Groups larger
    // than five use two staggered depth layers so 5-10 bots keep spacing.
    const arc = (config.arcDegrees * Math.PI) / 180;
    const beta = total === 1 ? 0 : -arc / 2 + arc * ((index + 0.5) / total);
    relativeAngle = Math.PI + beta;

    layerCount = total <= 5 ? 1 : 2;
    layer = layerCount === 1 ? 0 : index % layerCount;
    if (layerCount === 1) {
      distance = (config.minDistance + config.maxDistance) / 2;
    } else {
      const span = config.maxDistance - config.minDistance;
      distance = config.minDistance + span * (layer === 0 ? 0.1 : 0.9);
    }
  }

  const worldYaw = normalizeAngle(leaderYaw(leader) + relativeAngle);
  const direction = yawToUnitXZ(worldYaw);

  return {
    index,
    total,
    formation,
    layer,
    layerCount,
    relativeAngle: normalizeAngle(relativeAngle),
    worldYaw,
    distance,
    position: {
      x: leader.position.x + direction.x * distance,
      y: leader.position.y,
      z: leader.position.z + direction.z * distance,
    },
  };
}

/** Computes the rear ring/column slot for this bot without touching the bot. */
export function computeFollowSlot(
  leader: FollowEntity,
  slot = 0,
  count = 1,
  options: FollowOptions = {},
): FollowSlot {
  return buildFollowSlot(leader, slot, count, resolveFollowOptions(options));
}

/** Generates every slot of the formation for a given squad size. */
export function computeFollowSlots(
  leader: FollowEntity,
  count: number,
  options: FollowOptions = {},
): FollowSlot[] {
  const config = resolveFollowOptions(options);
  const total = Math.max(1, Math.trunc(finite(count, 1)));
  const slots: FollowSlot[] = [];
  for (let index = 0; index < total; index++) {
    slots.push(buildFollowSlot(leader, index, total, config));
  }
  return slots;
}

interface XZPoint {
  readonly x: number;
  readonly z: number;
}

function predictedPosition(entity: FollowEntity, lookaheadMs: number): XZPoint {
  const ticks = Math.max(0, lookaheadMs) / 50;
  const velocity = entity.velocity;
  return {
    x: entity.position.x + (velocity?.x ?? 0) * ticks,
    z: entity.position.z + (velocity?.z ?? 0) * ticks,
  };
}

function applySeparation(
  target: FollowPoint,
  botPosition: Vec3,
  leaderPosition: Vec3,
  teammates: readonly FollowEntity[],
  config: FollowConfig,
): FollowPoint {
  if (teammates.length === 0 || config.separationDistance <= 0) {
    return target;
  }

  const predicted = teammates.map((teammate) =>
    predictedPosition(teammate, config.teammateLookaheadMs),
  );
  const separation = config.separationDistance;
  // Keep a slightly tighter bubble around the bot itself to avoid walking through allies.
  const bodyRadius = Math.max(0.6, separation * 0.8);

  let pushX = 0;
  let pushZ = 0;

  for (const mate of predicted) {
    // Repel the slot from a teammate already sitting on it.
    const dx = target.x - mate.x;
    const dz = target.z - mate.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 1e-6 && dist < separation) {
      const weight = (1 - dist / separation) * config.separationStrength;
      pushX += (dx / dist) * weight;
      pushZ += (dz / dist) * weight;
    }

    // If a teammate is close to the bot, steer the target away from that body.
    const bodyX = botPosition.x - mate.x;
    const bodyZ = botPosition.z - mate.z;
    const bodyDist = Math.hypot(bodyX, bodyZ);
    if (bodyDist > 1e-6 && bodyDist < bodyRadius) {
      const weight = (1 - bodyDist / bodyRadius) * config.separationStrength * 0.8;
      pushX += (bodyX / bodyDist) * weight;
      pushZ += (bodyZ / bodyDist) * weight;
    }
  }

  let x = target.x + pushX;
  let z = target.z + pushZ;

  // Hard floor: never leave two targets inside the anti-collision bubble.
  if (config.hardSeparationDistance > 0) {
    for (const mate of predicted) {
      const dx = x - mate.x;
      const dz = z - mate.z;
      const dist = Math.hypot(dx, dz);
      if (dist >= config.hardSeparationDistance) {
        continue;
      }
      if (dist > 1e-6) {
        x = mate.x + (dx / dist) * config.hardSeparationDistance;
        z = mate.z + (dz / dist) * config.hardSeparationDistance;
      } else {
        const awayX = target.x - leaderPosition.x;
        const awayZ = target.z - leaderPosition.z;
        const awayDist = Math.hypot(awayX, awayZ);
        if (awayDist > 1e-6) {
          x = mate.x + (awayX / awayDist) * config.hardSeparationDistance;
          z = mate.z + (awayZ / awayDist) * config.hardSeparationDistance;
        }
      }
    }
  }

  // Keep the adjusted slot inside the configured leader distance band.
  const dx = x - leaderPosition.x;
  const dz = z - leaderPosition.z;
  const dist = Math.hypot(dx, dz);
  if (dist > 1e-6) {
    const clamped = Math.min(config.maxDistance, Math.max(config.minDistance, dist));
    x = leaderPosition.x + (dx / dist) * clamped;
    z = leaderPosition.z + (dz / dist) * clamped;
  }

  return { x, y: target.y, z };
}

function defaultGoalFactory(): FollowGoalFactory<PathfinderGoal> {
  return {
    near: (x, y, z, range) => new goals.GoalNear(x, y, z, range),
    // GoalFollow only reads entity.position; the structural follower shape is enough.
    follow: (leader, range) => new goals.GoalFollow(leader as Entity, range),
  };
}

/**
 * Creates a stateful follow behavior. The caller owns the lifecycle:
 * call `start()` to run the 250-500 ms loop and `stop()` on state changes.
 */
export function createFollowBehavior<G = PathfinderGoal>(ctx: FollowContext<G>): FollowBehavior {
  const config = resolveFollowOptions(ctx.options);
  const goalFactory: FollowGoalFactory<G> =
    ctx.goals ?? (defaultGoalFactory() as unknown as FollowGoalFactory<G>);
  const timers = ctx.timers ?? defaultTimers;
  const nowFn = ctx.now ?? Date.now;

  function resolveSource(source: FollowNumberSource | undefined, fallback: number): number {
    return finite(typeof source === "function" ? source() : source, fallback);
  }

  function resolveCount(): number {
    return Math.max(1, Math.trunc(resolveSource(ctx.count, 1)));
  }

  function resolveSlot(count: number): number {
    const raw = Math.trunc(resolveSource(ctx.slot, 0));
    return ((raw % count) + count) % count;
  }

  const initialAllowSprinting = ctx.bot.pathfinder.movements?.allowSprinting;

  let running = false;
  let timer: unknown = null;
  let lastLeaderPosition: { x: number; z: number } | null = null;
  let lastSampleAt: number | null = null;
  let lastLeaderMoveAt = 0;
  let lastTarget: FollowPoint | null = null;
  let movement: FollowMovement = "idle";
  let sprinting = false;
  let sprintLatched = false;
  let lastGoalKind: FollowMovement = "idle";
  let lastGoalTarget: FollowPoint | null = null;
  let lastGoalAt = Number.NEGATIVE_INFINITY;
  let lastLookAt = Number.NEGATIVE_INFINITY;
  let leaderMoving = false;
  let leaderStillMs = 0;
  let leaderMovingSince: number | null = null;
  let haltedAt: number | null = null;
  let resumeSprintUntil: number | null = null;
  let currentCount = resolveCount();
  let currentSlot = resolveSlot(currentCount);

  function resolveTeammates(): readonly FollowEntity[] {
    const source = ctx.teammates;
    if (!source) {
      return [];
    }
    return typeof source === "function" ? source() : source;
  }

  function applySprint(shouldSprint: boolean): void {
    if (!config.sprintSync || sprinting === shouldSprint) {
      return;
    }
    sprinting = shouldSprint;

    const movements = ctx.bot.pathfinder.movements;
    if (movements) {
      movements.allowSprinting = shouldSprint;
    }
    ctx.bot.setControlState?.("sprint", shouldSprint);
  }

  function haltMovement(force = false, at = nowFn()): void {
    if (!force && movement === "idle") {
      return;
    }

    ctx.bot.pathfinder.setGoal(null);
    ctx.bot.setControlState?.("sprint", false);
    ctx.bot.setControlState?.("jump", false);

    const movements = ctx.bot.pathfinder.movements;
    if (movements) {
      movements.allowSprinting = false;
    }

    sprinting = false;
    sprintLatched = false;
    resumeSprintUntil = null;
    movement = "idle";
    lastGoalKind = "idle";
    lastGoalTarget = null;
    haltedAt = at;
  }

  function setFollowGoal(goal: G, kind: FollowMovement, target: FollowPoint, now: number): void {
    ctx.bot.pathfinder.setGoal(goal, kind === "follow");
    movement = kind;
    lastGoalKind = kind;
    lastGoalTarget = target;
    lastGoalAt = now;

    // Ease back in after a halt: walk first, sprint only after the grace period.
    if (haltedAt !== null) {
      resumeSprintUntil = now + config.resumeSprintGraceMs;
      haltedAt = null;
    }
  }

  function updateLook(now: number, distanceToLeader: number): void {
    if (!config.lookAt || distanceToLeader > config.lookAtRange) {
      return;
    }
    if (now - lastLookAt < config.lookAtIntervalMs) {
      return;
    }

    lastLookAt = now;
    const eyeHeight = (ctx.leader.height ?? 1.8) * 0.85;
    const point = ctx.leader.position.offset(0, eyeHeight, 0);

    try {
      void Promise.resolve(ctx.bot.lookAt(point, false)).catch(() => undefined);
    } catch {
      // Look failures must not break navigation.
    }
  }

  function update(): void {
    const now = nowFn();
    const botEntity = ctx.bot.entity;
    if (!botEntity) {
      lastTarget = null;
      haltMovement();
      leaderMoving = false;
      leaderStillMs = 0;
      return;
    }

    const botPosition = botEntity.position;
    const leaderPosition = ctx.leader.position;

    // Sample the leader on the XZ plane. Velocity is blocks/tick; convert to blocks/s.
    const dt = lastSampleAt === null ? 0 : now - lastSampleAt;
    const movedX = lastLeaderPosition ? leaderPosition.x - lastLeaderPosition.x : 0;
    const movedZ = lastLeaderPosition ? leaderPosition.z - lastLeaderPosition.z : 0;
    const sampleSpeed = dt > 0 ? Math.hypot(movedX, movedZ) / (dt / 1000) : 0;
    const velocitySpeed = ctx.leader.velocity
      ? Math.hypot(ctx.leader.velocity.x, ctx.leader.velocity.z) * 20
      : 0;
    const leaderSpeed = Math.max(sampleSpeed, velocitySpeed);

    const wasLeaderMoving = leaderMoving;
    leaderMoving = leaderSpeed >= config.leaderMovingSpeed;
    if (!wasLeaderMoving && leaderMoving) {
      leaderMovingSince = now;
    }
    if (!leaderMoving) {
      leaderMovingSince = null;
    }
    if (lastSampleAt === null || leaderMoving) {
      lastLeaderMoveAt = now;
    }

    // Sprint latch with hysteresis prevents gait flicker while the leader walks.
    const sprintExit = Math.max(
      config.leaderMovingSpeed,
      config.sprintSpeedThreshold - config.sprintHysteresis,
    );
    if (!sprintLatched && leaderSpeed >= config.sprintSpeedThreshold) {
      sprintLatched = true;
    } else if (sprintLatched && leaderSpeed <= sprintExit) {
      sprintLatched = false;
    }

    lastLeaderPosition = { x: leaderPosition.x, z: leaderPosition.z };
    lastSampleAt = now;
    leaderStillMs = Math.max(0, now - lastLeaderMoveAt);

    // Re-read count/slot every tick so the squad can grow or shrink at runtime.
    const countNow = resolveCount();
    const slotNow = resolveSlot(countNow);
    currentCount = countNow;
    currentSlot = slotNow;

    const formationSlot = buildFollowSlot(ctx.leader, slotNow, countNow, config);
    const target = applySeparation(
      formationSlot.position,
      botPosition,
      leaderPosition,
      resolveTeammates(),
      config,
    );
    lastTarget = target;

    const distanceToLeader = distanceXZ(botPosition, leaderPosition);
    const distanceToTarget = distanceXZ(botPosition, target);
    const atTarget = distanceToTarget <= config.goalRange + 0.35;

    if (leaderStillMs >= config.stopDelayMs && atTarget) {
      haltMovement(false, now);
      updateLook(now, distanceToLeader);
      return;
    }

    // Smooth resume: after a halt, let the leader commit to moving before
    // issuing a new path. The bot then walks first and sprints after a grace period.
    if (
      haltedAt !== null &&
      leaderMoving &&
      leaderMovingSince !== null &&
      now - leaderMovingSince < config.resumeDelayMs
    ) {
      updateLook(now, distanceToLeader);
      return;
    }

    const needsCatchUp = distanceToLeader > config.catchUpDistance;
    const isMoving = ctx.bot.pathfinder.isMoving ? ctx.bot.pathfinder.isMoving() : false;
    const cooldownElapsed = now - lastGoalAt >= config.repathCooldownMs;

    if (needsCatchUp) {
      // GoalFollow tracks the entity dynamically; only rebuild when switching
      // modes or when the path has stalled.
      if (lastGoalKind !== "follow" || (!isMoving && cooldownElapsed)) {
        setFollowGoal(goalFactory.follow(ctx.leader, config.minDistance), "follow", target, now);
      }
    } else {
      const targetMoved = lastGoalTarget
        ? distanceXZ(lastGoalTarget, target)
        : Number.POSITIVE_INFINITY;
      if (
        lastGoalKind !== "near" ||
        targetMoved >= config.repathDistance ||
        (!isMoving && !atTarget && cooldownElapsed)
      ) {
        setFollowGoal(
          goalFactory.near(target.x, target.y, target.z, config.goalRange),
          "near",
          target,
          now,
        );
      }
    }

    const catchingUp = distanceToLeader > config.maxDistance + 1;
    const resumeGraceActive = resumeSprintUntil !== null && now < resumeSprintUntil;
    const shouldSprint =
      config.sprintSync &&
      leaderMoving &&
      (catchingUp || (sprintLatched && !resumeGraceActive));
    applySprint(shouldSprint);

    updateLook(now, distanceToLeader);
  }

  function start(): void {
    if (running) {
      return;
    }

    running = true;
    lastLeaderPosition = null;
    lastSampleAt = null;
    lastLeaderMoveAt = nowFn();
    lastTarget = null;
    lastGoalKind = "idle";
    lastGoalTarget = null;
    leaderMoving = false;
    leaderStillMs = 0;
    leaderMovingSince = null;
    haltedAt = null;
    resumeSprintUntil = null;
    sprintLatched = false;

    update();
    timer = timers.setInterval(() => update(), config.updateIntervalMs);
  }

  function stop(): void {
    running = false;
    if (timer !== null) {
      timers.clearInterval(timer);
      timer = null;
    }

    haltMovement(true);

    const movements = ctx.bot.pathfinder.movements;
    if (movements && initialAllowSprinting !== undefined) {
      movements.allowSprinting = initialAllowSprinting;
    }
  }

  return {
    start,
    stop,
    update,
    isActive: () => running,
    getTarget: () => lastTarget,
    getState: () => ({
      running,
      leaderMoving,
      leaderStillMs,
      sprinting,
      movement,
      target: lastTarget,
      count: currentCount,
      slot: currentSlot,
    }),
  };
}
