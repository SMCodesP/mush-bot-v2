import { pointToYawAndPitch, euclideanMod } from "@nxg-org/mineflayer-custom-pvp/lib/calc/mathUtils";
import { Vec3 } from "vec3";

export const TICK_MS = 50;
export const DEFAULT_MAX_LEAD_TICKS = 20;
export const MIN_PITCH = -Math.PI / 2;
export const MAX_PITCH = Math.PI / 2;

export const MC_GRAVITY_PER_TICK = 0.08;
export const MC_VERTICAL_DRAG = 0.98;
export const MC_AIR_DRAG = 0.91;
export const MC_GROUND_DRAG = 0.546;

export interface YawPitch {
  yaw: number;
  pitch: number;
}

export interface PhysicsOptions {
  /** Apply Minecraft gravity and air/ground drag per tick (default: true). */
  usePhysics?: boolean;
  /** Whether the entity is currently on the ground (default: false). */
  onGround?: boolean;
  /** Gravity acceleration in blocks/tick^2 (default: 0.08). */
  gravity?: number;
  /** Horizontal drag multiplier per tick (default: 0.91 in air, 0.546 on ground). */
  horizontalDrag?: number;
  /** Vertical drag multiplier per tick when airborne (default: 0.98). */
  verticalDrag?: number;
}

export interface HumanNoiseConfig {
  /** Human reaction delay in milliseconds added to lead time (default: 0). */
  reactionMs?: number;
  /** Optional random jitter around reactionMs in milliseconds (+/- reactionJitterMs, default: 0). */
  reactionJitterMs?: number;
  /** Angular aim error amplitude in radians applied to yaw and pitch (default: 0). */
  aimError?: number;
  /** Optional separate pitch error amplitude in radians (defaults to aimError * 0.6 if aimError > 0). */
  aimErrorPitch?: number;
  /** Optional PRNG returning [0, 1) for deterministic testing (default: Math.random). */
  rng?: () => number;
}

export interface AngleClampLimits {
  minPitch?: number;
  maxPitch?: number;
  minYaw?: number;
  maxYaw?: number;
  /** Maximum yaw change from currentYaw in radians (requires currentYaw). */
  maxYawDelta?: number;
  /** Maximum pitch change from currentPitch in radians (requires currentPitch). */
  maxPitchDelta?: number;
}

export interface KnockbackOptions {
  /** Horizontal knockback base impulse in blocks/tick (default: 0.4). */
  horizontalImpulse?: number;
  /** Vertical knockback base impulse in blocks/tick (default: 0.36). */
  verticalImpulse?: number;
  /** Extra horizontal multiplier when attacker is sprinting or has Knockback enchant (default: 1.0). */
  sprintMultiplier?: number;
}

export interface PredictPositionInput {
  position: Vec3;
  velocity: Vec3;
  /** Round-trip ping in milliseconds (effective compensation = pingMs / 2 + pingMs / 2 = pingMs). */
  pingMs?: number;
  /** Additional reaction delay in milliseconds (default: 0). */
  reactionMs?: number;
  /** Explicit lead time in ticks; overrides pingMs/reactionMs when provided. */
  leadTicks?: number;
  /** Maximum allowed lead ticks to prevent lag-spike overshoot (default: 20). */
  maxLeadTicks?: number;
  /** Knockback velocity impulse to add before integrating (blocks/tick). */
  knockback?: Vec3;
  physics?: PhysicsOptions;
}

export interface PredictAimInput {
  /** Attacker eye position. */
  origin: Vec3;
  /** Attacker velocity in blocks/tick (used to lead our own movement/knockback). */
  selfVelocity?: Vec3;
  /** Knockback impulse currently affecting the attacker. */
  selfKnockback?: Vec3;
  /** Target position (e.g. feet or center). */
  targetPosition: Vec3;
  /** Target velocity in blocks/tick. */
  targetVelocity: Vec3;
  /** Knockback impulse currently affecting the target. */
  targetKnockback?: Vec3;
  /** Vertical offset added to targetPosition (e.g. eye/chest height, default: 0). */
  targetAimOffsetY?: number;
  /** Target on-ground flag for physics integration (default: false). */
  targetOnGround?: boolean;
  /** Round-trip ping in milliseconds (default: 0). */
  pingMs?: number;
  /** Maximum allowed lead ticks (default: 20). */
  maxLeadTicks?: number;
  /** Physics integration options for target prediction. */
  physics?: PhysicsOptions;
  /** Configurable human noise (reactionMs, aimError). */
  humanNoise?: HumanNoiseConfig;
  /** Current look angles for delta-step clamping. */
  currentAngles?: YawPitch;
  /** Yaw/pitch clamp limits. */
  clampLimits?: AngleClampLimits;
}

export interface PredictAimResult {
  yaw: number;
  pitch: number;
  rawYaw: number;
  rawPitch: number;
  predictedOrigin: Vec3;
  predictedTarget: Vec3;
  leadTicks: number;
  distance: number;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  const lo = Number.isFinite(min) ? min : Number.NEGATIVE_INFINITY;
  const hi = Number.isFinite(max) ? max : Number.POSITIVE_INFINITY;
  if (lo > hi) {
    return (lo + hi) / 2;
  }
  // NaN has no meaningful order; fall back to the value closest to zero.
  if (Number.isNaN(value)) {
    if (lo > 0) return lo;
    if (hi < 0) return hi;
    return 0;
  }
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Wraps an angle in radians to the signed interval [-PI, PI].
 */
export function normalizeYaw(yaw: number): number {
  if (!Number.isFinite(yaw)) return 0;
  const wrapped = euclideanMod(yaw + Math.PI, Math.PI * 2) - Math.PI;
  // Keep -PI and PI consistent when floating point lands at -PI
  return wrapped <= -Math.PI ? Math.PI : wrapped;
}

/**
 * Shortest signed angular difference (target - current) in [-PI, PI].
 */
export function shortestAngleDiff(current: number, target: number): number {
  return normalizeYaw(target - current);
}

/**
 * Clamps pitch to [minPitch, maxPitch] (default [-PI/2, PI/2]).
 */
export function clampPitch(
  pitch: number,
  minPitch = MIN_PITCH,
  maxPitch = MAX_PITCH
): number {
  return clampNumber(pitch, minPitch, maxPitch);
}

/**
 * Normalizes yaw and clamps pitch/yaw against optional bounds.
 * If currentAngles and maxYawDelta/maxPitchDelta are provided, also limits per-step rotation.
 */
export function clampAngles(
  target: YawPitch,
  limits: AngleClampLimits = {},
  currentAngles?: YawPitch
): YawPitch {
  const minPitch = limits.minPitch ?? MIN_PITCH;
  const maxPitch = limits.maxPitch ?? MAX_PITCH;

  let yaw = normalizeYaw(target.yaw);
  let pitch = clampPitch(target.pitch, minPitch, maxPitch);

  if (currentAngles) {
    const curYaw = normalizeYaw(currentAngles.yaw);
    const curPitch = clampPitch(currentAngles.pitch, minPitch, maxPitch);

    if (limits.maxYawDelta !== undefined && limits.maxYawDelta >= 0) {
      const diffYaw = shortestAngleDiff(curYaw, yaw);
      yaw = normalizeYaw(
        curYaw + clampNumber(diffYaw, -limits.maxYawDelta, limits.maxYawDelta)
      );
    }

    if (limits.maxPitchDelta !== undefined && limits.maxPitchDelta >= 0) {
      const diffPitch = pitch - curPitch;
      pitch = clampPitch(
        curPitch + clampNumber(diffPitch, -limits.maxPitchDelta, limits.maxPitchDelta),
        minPitch,
        maxPitch
      );
    }
  }

  if (limits.minYaw !== undefined || limits.maxYaw !== undefined) {
    const minYaw = limits.minYaw ?? -Math.PI;
    const maxYaw = limits.maxYaw ?? Math.PI;
    yaw = clampNumber(yaw, minYaw, maxYaw);
  }

  return { yaw, pitch };
}

/**
 * Computes effective lead ticks from pingMs and reactionMs, capped by maxLeadTicks.
 */
export function computeLeadTicks(
  pingMs = 0,
  reactionMs = 0,
  maxLeadTicks = DEFAULT_MAX_LEAD_TICKS
): number {
  const ping = Math.max(0, finiteOr(pingMs, 0));
  const reaction = Math.max(0, finiteOr(reactionMs, 0));
  const cap = Math.max(0, finiteOr(maxLeadTicks, DEFAULT_MAX_LEAD_TICKS));
  const ticks = (ping + reaction) / TICK_MS;
  return Math.min(cap, ticks);
}

/**
 * Estimates a 1.8.9 knockback velocity vector (blocks/tick) applied to target when hit by attacker.
 */
export function estimateKnockback(
  attackerPos: Vec3,
  targetPos: Vec3,
  options: KnockbackOptions = {}
): Vec3 {
  const horizontalImpulse = options.horizontalImpulse ?? 0.4;
  const verticalImpulse = options.verticalImpulse ?? 0.36;
  const sprintMultiplier = options.sprintMultiplier ?? 1.0;

  const dx = targetPos.x - attackerPos.x;
  const dz = targetPos.z - attackerPos.z;
  const hMag = Math.hypot(dx, dz);

  if (!Number.isFinite(hMag) || hMag < 1e-6) {
    return new Vec3(0, verticalImpulse, 0);
  }

  const scale = (horizontalImpulse * sprintMultiplier) / hMag;
  return new Vec3(dx * scale, verticalImpulse, dz * scale);
}

/**
 * Predicts future position of an entity given velocity, ping, reaction delay, and optional knockback.
 * Does not mutate any input Vec3.
 */
export function predictPosition(input: PredictPositionInput): Vec3 {
  const pos = new Vec3(
    finiteOr(input.position.x, 0),
    finiteOr(input.position.y, 0),
    finiteOr(input.position.z, 0)
  );
  const vel = new Vec3(
    finiteOr(input.velocity.x, 0),
    finiteOr(input.velocity.y, 0),
    finiteOr(input.velocity.z, 0)
  );

  if (input.knockback) {
    vel.add(
      new Vec3(
        finiteOr(input.knockback.x, 0),
        finiteOr(input.knockback.y, 0),
        finiteOr(input.knockback.z, 0)
      )
    );
  }

  const maxLeadTicks = Math.max(
    0,
    finiteOr(input.maxLeadTicks ?? DEFAULT_MAX_LEAD_TICKS, DEFAULT_MAX_LEAD_TICKS)
  );
  const leadTicks =
    input.leadTicks !== undefined
      ? clampNumber(input.leadTicks, 0, maxLeadTicks)
      : computeLeadTicks(input.pingMs ?? 0, input.reactionMs ?? 0, maxLeadTicks);

  if (leadTicks <= 0) {
    return pos;
  }

  const physics = input.physics ?? {};
  const usePhysics = physics.usePhysics ?? true;

  if (!usePhysics) {
    return pos.plus(vel.scaled(leadTicks));
  }

  const onGround = physics.onGround ?? false;
  const gravity = finiteOr(physics.gravity ?? MC_GRAVITY_PER_TICK, MC_GRAVITY_PER_TICK);
  const hDrag = finiteOr(
    physics.horizontalDrag ?? (onGround ? MC_GROUND_DRAG : MC_AIR_DRAG),
    onGround ? MC_GROUND_DRAG : MC_AIR_DRAG
  );
  const vDrag = finiteOr(physics.verticalDrag ?? MC_VERTICAL_DRAG, MC_VERTICAL_DRAG);

  let remaining = leadTicks;
  while (remaining > 1e-9) {
    const dt = Math.min(1, remaining);
    pos.x += vel.x * dt;
    pos.y += vel.y * dt;
    pos.z += vel.z * dt;

    if (!onGround) {
      vel.y = (vel.y - gravity * dt) * Math.pow(vDrag, dt);
    } else if (vel.y < 0) {
      vel.y = 0;
    }

    const hFactor = Math.pow(hDrag, dt);
    vel.x *= hFactor;
    vel.z *= hFactor;

    remaining -= dt;
  }

  return pos;
}

/**
 * Applies configurable human aim error to yaw and pitch using an injectable PRNG.
 */
export function applyAimNoise(
  angles: YawPitch,
  noise: HumanNoiseConfig = {}
): YawPitch {
  const aimError = Math.max(0, finiteOr(noise.aimError ?? 0, 0));
  const aimErrorPitch = Math.max(
    0,
    finiteOr(noise.aimErrorPitch ?? aimError * 0.6, 0)
  );

  if (aimError === 0 && aimErrorPitch === 0) {
    return { yaw: angles.yaw, pitch: angles.pitch };
  }

  const rng = noise.rng ?? Math.random;
  // Centered uniform noise in [-1, 1]; a broken rng must not inject NaN.
  const yawSample = clampNumber(finiteOr(rng(), 0.5), 0, 1);
  const pitchSample = clampNumber(finiteOr(rng(), 0.5), 0, 1);
  const yawOffset = (yawSample * 2 - 1) * aimError;
  const pitchOffset = (pitchSample * 2 - 1) * aimErrorPitch;

  return {
    yaw: angles.yaw + yawOffset,
    pitch: angles.pitch + pitchOffset,
  };
}

/**
 * Computes aim lead (yaw, pitch) from attacker to target, accounting for:
 * - target velocity + ping + human reactionMs
 * - target and attacker knockback compensation
 * - configurable human aim noise
 * - yaw/pitch normalization and clamping
 */
export function predictAim(input: PredictAimInput): PredictAimResult {
  const noise = input.humanNoise ?? {};
  const rng = noise.rng ?? Math.random;

  const baseReactionMs = Math.max(0, finiteOr(noise.reactionMs ?? 0, 0));
  const jitterMs = Math.max(0, finiteOr(noise.reactionJitterMs ?? 0, 0));
  const effectiveReactionMs =
    jitterMs > 0
      ? Math.max(
          0,
          baseReactionMs +
            (clampNumber(finiteOr(rng(), 0.5), 0, 1) * 2 - 1) * jitterMs
        )
      : baseReactionMs;

  const leadTicks = computeLeadTicks(
    input.pingMs ?? 0,
    effectiveReactionMs,
    input.maxLeadTicks ?? DEFAULT_MAX_LEAD_TICKS
  );

  const predictedOrigin =
    input.selfVelocity || input.selfKnockback
      ? predictPosition({
          position: input.origin,
          velocity: input.selfVelocity ?? new Vec3(0, 0, 0),
          knockback: input.selfKnockback,
          leadTicks,
          maxLeadTicks: input.maxLeadTicks,
          physics: input.physics,
        })
      : new Vec3(
          finiteOr(input.origin.x, 0),
          finiteOr(input.origin.y, 0),
          finiteOr(input.origin.z, 0)
        );

  const targetBase = new Vec3(
    finiteOr(input.targetPosition.x, 0),
    finiteOr(input.targetPosition.y, 0) +
      finiteOr(input.targetAimOffsetY ?? 0, 0),
    finiteOr(input.targetPosition.z, 0)
  );

  const predictedTarget = predictPosition({
    position: targetBase,
    velocity: input.targetVelocity,
    knockback: input.targetKnockback,
    leadTicks,
    maxLeadTicks: input.maxLeadTicks,
    physics: {
      ...input.physics,
      onGround: input.physics?.onGround ?? input.targetOnGround ?? false,
    },
  });

  const distance = predictedOrigin.distanceTo(predictedTarget);
  // Coincident points have no direction; keep the current look instead of an
  // arbitrary PI yaw (and never emit NaN).
  const raw =
    Number.isFinite(distance) && distance > 1e-6
      ? pointToYawAndPitch(predictedOrigin, predictedTarget)
      : {
          yaw: finiteOr(input.currentAngles?.yaw ?? 0, 0),
          pitch: finiteOr(input.currentAngles?.pitch ?? 0, 0),
        };
  const noisy = applyAimNoise(raw, { ...noise, rng });
  const clamped = clampAngles(noisy, input.clampLimits, input.currentAngles);

  return {
    yaw: clamped.yaw,
    pitch: clamped.pitch,
    rawYaw: normalizeYaw(raw.yaw),
    rawPitch: clampPitch(raw.pitch),
    predictedOrigin,
    predictedTarget,
    leadTicks,
    distance: Number.isFinite(distance) ? distance : 0,
  };
}
