/**
 * Pure tactical surround / ring positioning for 1.8.9 PvP squads.
 *
 * Conventions:
 * - Coordinates use Minecraft's world space (X east/west, Y up/down, Z south/north).
 * - Yaw follows Mineflayer's convention: forward XZ = (-sin(yaw), -cos(yaw)),
 *   so yaw = 0 faces -Z (North), yaw = PI/2 faces -X (West), yaw = PI faces +Z (South).
 * - All functions are pure and side-effect free.
 */

export const MIN_SURROUND_RADIUS = 2.5;
export const MAX_SURROUND_RADIUS = 3.5;
export const DEFAULT_SURROUND_RADIUS = 3.0;

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type SlotRole = "front" | "flank" | "backstab";

export type ApproachPhase = "orbit" | "enter" | "hold";

export type EscapeReason =
  | "none"
  | "fleeing_centroid"
  | "ring_breached"
  | "sprint_away";

export interface SurroundTarget {
  readonly id?: string;
  readonly position: Vec3Like;
  readonly yaw: number;
  readonly velocity?: Vec3Like;
}

export interface SurroundBot {
  readonly id: string;
  readonly position: Vec3Like;
  readonly velocity?: Vec3Like;
}

export interface SurroundSlot {
  readonly index: number;
  readonly role: SlotRole;
  /** Angle relative to target facing yaw, in (-PI, PI]. 0 = front, +-PI = backstab. */
  readonly relativeAngle: number;
  /** World angle from target to slot in Mineflayer yaw convention, in (-PI, PI]. */
  readonly worldAngle: number;
  readonly radius: number;
  readonly position: Vec3Like;
}

export interface SurroundOptions {
  readonly radius?: number;
  readonly minRadius?: number;
  readonly maxRadius?: number;
  readonly roleRadii?: Partial<Record<SlotRole, number>>;
}

export interface ApproachOptions {
  readonly arrivalTolerance?: number;
  readonly orbitAngleThreshold?: number;
  readonly safeClearanceRadius?: number;
  readonly orbitStepAngle?: number;
}

export interface ApproachPoint {
  readonly position: Vec3Like;
  readonly isDirect: boolean;
  readonly distanceToSlot: number;
  readonly phase: ApproachPhase;
}

export interface AssignmentOptions extends SurroundOptions, ApproachOptions {
  readonly slotCount?: number;
  readonly distanceWeight?: number;
  readonly angleWeight?: number;
  readonly stickyBonus?: number;
  readonly previousSlots?: Readonly<Record<string, number>>;
}

export interface SlotAssignment {
  readonly botId: string;
  readonly slot: SurroundSlot;
  readonly distanceToSlot: number;
  readonly angularDiff: number;
  readonly cost: number;
  readonly approach: ApproachPoint;
}

export interface AssignmentResult {
  readonly slots: readonly SurroundSlot[];
  readonly assignments: readonly SlotAssignment[];
  readonly unassignedBotIds: readonly string[];
}

export interface EscapeOptions {
  readonly speedThreshold?: number;
  readonly minAwayDot?: number;
  readonly ringBreakMargin?: number;
  readonly maxRadius?: number;
}

export interface EscapeDetection {
  readonly isEscaping: boolean;
  readonly speedXZ: number;
  readonly escapeDirection: Vec3Like | null;
  readonly escapeYaw: number | null;
  readonly confidence: number;
  readonly reason: EscapeReason;
}

export interface ReassignOptions extends AssignmentOptions {
  readonly escape?: EscapeOptions;
  readonly interceptLeadTicks?: number;
}

export interface ReassignResult extends AssignmentResult {
  readonly escape: EscapeDetection;
  readonly reassigned: boolean;
  readonly changedBotIds: readonly string[];
}

/** Normalizes an angle in radians to (-PI, PI]. */
export function normalizeAngle(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  let a = angle % (2 * Math.PI);
  if (a <= -Math.PI) a += 2 * Math.PI;
  if (a > Math.PI) a -= 2 * Math.PI;
  return a === -0 ? 0 : a;
}

/** Returns the shortest unsigned angular distance between two angles in [0, PI]. */
export function angularDifference(a: number, b: number): number {
  return Math.abs(normalizeAngle(a - b));
}

/** Converts Mineflayer yaw to a unit XZ direction vector. */
export function yawToUnitXZ(yaw: number): { readonly x: number; readonly z: number } {
  return {
    x: -Math.sin(yaw),
    z: -Math.cos(yaw),
  };
}

/** Converts an XZ direction vector to Mineflayer yaw in (-PI, PI]. */
export function vectorXZToYaw(dx: number, dz: number): number {
  return normalizeAngle(Math.atan2(-dx, -dz));
}

/** Euclidean distance on the XZ plane. */
export function distanceXZ(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function floatOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

/** True when a position has three finite coordinates. */
function isFinitePosition(position: Vec3Like | undefined | null): position is Vec3Like {
  return (
    !!position &&
    Number.isFinite(position.x) &&
    Number.isFinite(position.y) &&
    Number.isFinite(position.z)
  );
}

/** Clamps a radius to [minRadius, maxRadius]. */
export function clampRadius(
  radius: number,
  minRadius = MIN_SURROUND_RADIUS,
  maxRadius = MAX_SURROUND_RADIUS,
): number {
  const boundA = finiteOr(minRadius, MIN_SURROUND_RADIUS);
  const boundB = finiteOr(maxRadius, MAX_SURROUND_RADIUS);
  const lo = Math.min(boundA, boundB);
  const hi = Math.max(boundA, boundB);
  const value = finiteOr(radius, lo);
  return Math.min(hi, Math.max(lo, value));
}

/** Classifies a slot's tactical role from its angle relative to the target's facing direction. */
export function classifySlotRole(relativeAngle: number): SlotRole {
  const abs = Math.abs(normalizeAngle(relativeAngle));
  if (abs <= Math.PI / 4 + 1e-9) return "front";
  if (abs >= (3 * Math.PI) / 4 - 1e-9) return "backstab";
  return "flank";
}

/**
 * Generates evenly spaced surround slots in a ring (default radius 2.5-3.5) around the target.
 * Slot 0 is placed directly in front of the target's facing yaw to cut off escape.
 */
export function createSurroundSlots(
  target: SurroundTarget,
  slotCount: number,
  options: SurroundOptions = {},
): SurroundSlot[] {
  if (slotCount <= 0) return [];

  const targetYaw = finiteOr(target.yaw, 0);
  const minRadius = options.minRadius ?? MIN_SURROUND_RADIUS;
  const maxRadius = options.maxRadius ?? MAX_SURROUND_RADIUS;
  const baseRadius = clampRadius(
    options.radius ?? DEFAULT_SURROUND_RADIUS,
    minRadius,
    maxRadius,
  );

  const slots: SurroundSlot[] = [];
  for (let i = 0; i < slotCount; i++) {
    const relativeAngle = normalizeAngle((2 * Math.PI * i) / slotCount);
    const worldAngle = normalizeAngle(targetYaw + relativeAngle);
    const role = classifySlotRole(relativeAngle);
    const slotRadius = clampRadius(
      options.roleRadii?.[role] ?? baseRadius,
      minRadius,
      maxRadius,
    );
    const dir = yawToUnitXZ(worldAngle);

    slots.push({
      index: i,
      role,
      relativeAngle,
      worldAngle,
      radius: slotRadius,
      position: {
        x: target.position.x + dir.x * slotRadius,
        y: target.position.y,
        z: target.position.z + dir.z * slotRadius,
      },
    });
  }

  return slots;
}

function pointToSegmentDistanceXZ(p: Vec3Like, a: Vec3Like, b: Vec3Like): number {
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-12) return distanceXZ(p, a);

  const apx = p.x - a.x;
  const apz = p.z - a.z;
  const t = Math.min(1, Math.max(0, (apx * abx + apz * abz) / abLenSq));
  const closestX = a.x + abx * t;
  const closestZ = a.z + abz * t;
  return Math.hypot(p.x - closestX, p.z - closestZ);
}

/**
 * Computes an intermediate approach waypoint for a bot moving to its assigned slot.
 * If the direct path passes too close to the target from the opposite side, generates
 * an orbital waypoint around the ring so the bot does not walk through the target.
 */
export function computeApproachPoint(
  botPosition: Vec3Like,
  targetPosition: Vec3Like,
  slot: SurroundSlot,
  options: ApproachOptions = {},
): ApproachPoint {
  const arrivalTolerance = options.arrivalTolerance ?? 0.5;
  const orbitAngleThreshold = options.orbitAngleThreshold ?? Math.PI / 2;
  const safeClearanceRadius = options.safeClearanceRadius ?? 1.8;
  const orbitStepAngle = options.orbitStepAngle ?? Math.PI / 3;

  const distToSlot = distanceXZ(botPosition, slot.position);
  if (distToSlot <= arrivalTolerance) {
    return {
      position: slot.position,
      isDirect: true,
      distanceToSlot: distToSlot,
      phase: "hold",
    };
  }

  const botAngle = vectorXZToYaw(
    botPosition.x - targetPosition.x,
    botPosition.z - targetPosition.z,
  );
  const deltaAngle = normalizeAngle(slot.worldAngle - botAngle);
  const segDist = pointToSegmentDistanceXZ(targetPosition, botPosition, slot.position);

  if (Math.abs(deltaAngle) > orbitAngleThreshold && segDist < safeClearanceRadius) {
    const direction = deltaAngle >= 0 ? 1 : -1;
    const step = direction * Math.min(Math.abs(deltaAngle), orbitStepAngle);
    const nextAngle = normalizeAngle(botAngle + step);
    const distToTarget = distanceXZ(botPosition, targetPosition);
    const orbitRadius = clampRadius(
      Math.max(slot.radius, distToTarget),
      slot.radius,
      slot.radius + 0.75,
    );
    const dir = yawToUnitXZ(nextAngle);

    return {
      position: {
        x: targetPosition.x + dir.x * orbitRadius,
        y: targetPosition.y,
        z: targetPosition.z + dir.z * orbitRadius,
      },
      isDirect: false,
      distanceToSlot: distToSlot,
      phase: "orbit",
    };
  }

  return {
    position: slot.position,
    isDirect: true,
    distanceToSlot: distToSlot,
    phase: "enter",
  };
}

/**
 * Solves minimum-cost 1-to-1 assignment using the Hungarian algorithm.
 * Returns an array `assignedCol[row]` for each row.
 */
function solveMinCostAssignment(costMatrix: readonly (readonly number[])[]): number[] {
  const rows = costMatrix.length;
  if (rows === 0) return [];
  const cols = costMatrix[0]?.length ?? 0;
  if (cols === 0) return new Array<number>(rows).fill(-1);

  const dim = Math.max(rows, cols);
  const dummyCost = 1e9;

  // 1-indexed arrays for classic O(N^3) Hungarian algorithm
  const u = new Float64Array(dim + 1);
  const v = new Float64Array(dim + 1);
  const p = new Int32Array(dim + 1);
  const way = new Int32Array(dim + 1);

  for (let i = 1; i <= dim; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(dim + 1).fill(Infinity);
    const used = new Uint8Array(dim + 1);

    let steps = 0;
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;

      for (let j = 1; j <= dim; j++) {
        if (used[j]) continue;
        const rawCost =
          i0 <= rows && j <= cols
            ? (costMatrix[i0 - 1]![j - 1] ?? dummyCost)
            : dummyCost;
        // A NaN/Infinity cost would poison the potentials and stall the loop.
        const cellCost = Number.isFinite(rawCost) ? rawCost : dummyCost;
        const cur = cellCost - u[i0]! - v[j]!;
        if (!Number.isFinite(cur)) continue;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }

      // Defensive: without a finite delta the potentials would become NaN.
      if (!Number.isFinite(delta)) delta = dummyCost;

      for (let j = 0; j <= dim; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }

      j0 = j1;
      steps += 1;
    } while (p[j0] !== 0 && steps <= dim + 1);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const result = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= cols; j++) {
    const row = p[j]!;
    if (row >= 1 && row <= rows) {
      result[row - 1] = j - 1;
    }
  }
  return result;
}

/**
 * Assigns bots to surround slots minimizing combined distance and angular cost,
 * with optional hysteresis (`stickyBonus`) to prevent slot oscillation.
 */
export function assignSurroundSlots(
  target: SurroundTarget,
  bots: readonly SurroundBot[],
  options: AssignmentOptions = {},
): AssignmentResult {
  const slotCount = options.slotCount ?? bots.length;
  const allBotIds = bots.map((bot) => bot.id);

  // A non-finite target position would generate NaN slots and poison the
  // assignment; fail closed instead of freezing the caller.
  if (!isFinitePosition(target.position)) {
    return { slots: [], assignments: [], unassignedBotIds: allBotIds };
  }

  const slots = createSurroundSlots(target, slotCount, options);

  // Bots without a finite position cannot be placed; keep them unassigned so
  // NaN never reaches the cost matrix.
  const validBots: SurroundBot[] = [];
  const unassignedBotIds: string[] = [];
  for (const bot of bots) {
    if (isFinitePosition(bot.position)) validBots.push(bot);
    else unassignedBotIds.push(bot.id);
  }

  if (validBots.length === 0 || slots.length === 0) {
    return {
      slots,
      assignments: [],
      unassignedBotIds: allBotIds,
    };
  }

  const distanceWeight = floatOption(options.distanceWeight, 1.0);
  const angleWeight = floatOption(options.angleWeight, 1.5);
  const stickyBonus = floatOption(options.stickyBonus, 0.4);
  const previousSlots = options.previousSlots;

  const costMatrix: number[][] = [];
  const botAngles: number[] = [];

  for (const bot of validBots) {
    const botAngle = vectorXZToYaw(
      bot.position.x - target.position.x,
      bot.position.z - target.position.z,
    );
    botAngles.push(botAngle);
    const prevSlotIdx = previousSlots?.[bot.id];
    const rowCosts: number[] = [];

    for (const slot of slots) {
      const dist = distanceXZ(bot.position, slot.position);
      const angDiff = angularDifference(botAngle, slot.worldAngle);
      const bonus = prevSlotIdx === slot.index ? stickyBonus : 0;
      rowCosts.push(
        Math.max(0, distanceWeight * dist + angleWeight * angDiff - bonus),
      );
    }

    costMatrix.push(rowCosts);
  }

  const matchedSlotIndices = solveMinCostAssignment(costMatrix);
  const assignments: SlotAssignment[] = [];

  for (let i = 0; i < validBots.length; i++) {
    const bot = validBots[i]!;
    const slotIdx = matchedSlotIndices[i] ?? -1;
    if (slotIdx < 0 || slotIdx >= slots.length) {
      unassignedBotIds.push(bot.id);
      continue;
    }

    const slot = slots[slotIdx]!;
    assignments.push({
      botId: bot.id,
      slot,
      distanceToSlot: distanceXZ(bot.position, slot.position),
      angularDiff: angularDifference(botAngles[i]!, slot.worldAngle),
      cost: costMatrix[i]![slotIdx]!,
      approach: computeApproachPoint(bot.position, target.position, slot, options),
    });
  }

  return {
    slots,
    assignments,
    unassignedBotIds,
  };
}

/**
 * Detects whether the target is fleeing from the surrounding squad based on
 * horizontal velocity away from the squad centroid and ring breach distance.
 */
export function detectEscape(
  target: SurroundTarget,
  bots: readonly SurroundBot[],
  options: EscapeOptions = {},
): EscapeDetection {
  const speedThreshold = Math.max(1e-6, floatOption(options.speedThreshold, 0.15));
  const minAwayDot = floatOption(options.minAwayDot, 0.45);
  const ringBreakMargin = floatOption(options.ringBreakMargin, 1.0);
  const maxRadius = floatOption(options.maxRadius, MAX_SURROUND_RADIUS);

  const vx = finiteOr(target.velocity?.x ?? 0, 0);
  const vz = finiteOr(target.velocity?.z ?? 0, 0);
  const speedXZ = Math.hypot(vx, vz);

  if (
    bots.length === 0 ||
    speedXZ < 1e-6 ||
    !isFinitePosition(target.position)
  ) {
    return {
      isEscaping: false,
      speedXZ,
      escapeDirection: null,
      escapeYaw: null,
      confidence: 0,
      reason: "none",
    };
  }

  let sumX = 0;
  let sumZ = 0;
  let minBotDist = Infinity;
  let validBots = 0;

  for (const bot of bots) {
    if (!isFinitePosition(bot.position)) continue;
    validBots += 1;
    sumX += bot.position.x;
    sumZ += bot.position.z;
    const d = distanceXZ(bot.position, target.position);
    if (d < minBotDist) minBotDist = d;
  }

  if (validBots === 0) {
    return {
      isEscaping: false,
      speedXZ,
      escapeDirection: null,
      escapeYaw: null,
      confidence: 0,
      reason: "none",
    };
  }

  const cx = sumX / validBots;
  const cz = sumZ / validBots;
  const awayX = target.position.x - cx;
  const awayZ = target.position.z - cz;
  const awayLen = Math.hypot(awayX, awayZ);

  const ux = vx / speedXZ;
  const uz = vz / speedXZ;
  const escapeYaw = vectorXZToYaw(ux, uz);
  const escapeDirection: Vec3Like = { x: ux, y: 0, z: uz };

  const awayDot =
    awayLen > 1e-6 ? ux * (awayX / awayLen) + uz * (awayZ / awayLen) : 0;

  const ringBreached =
    minBotDist > maxRadius + ringBreakMargin &&
    speedXZ >= speedThreshold * 0.7 &&
    awayDot > 0.2;
  const sprintAway = speedXZ >= speedThreshold * 1.4 && awayDot > 0.25;
  const fleeingCentroid = speedXZ >= speedThreshold && awayDot >= minAwayDot;

  let reason: EscapeReason = "none";
  if (ringBreached) reason = "ring_breached";
  else if (sprintAway) reason = "sprint_away";
  else if (fleeingCentroid) reason = "fleeing_centroid";

  const isEscaping = reason !== "none";
  const speedFactor = Math.min(1, speedXZ / (speedThreshold * 1.5));
  const dirFactor = Math.max(0, Math.min(1, (awayDot + 1) / 2));
  const confidence = isEscaping
    ? Math.min(1, Math.max(0, 0.5 * speedFactor + 0.5 * dirFactor))
    : 0;

  return {
    isEscaping,
    speedXZ,
    escapeDirection,
    escapeYaw,
    confidence,
    reason,
  };
}

/**
 * Updates surround slot assignments and triggers tactical reorientation/reassignment
 * when the target is detected fleeing, placing the front slot ahead of the escape vector.
 */
export function reassignSurround(
  target: SurroundTarget,
  bots: readonly SurroundBot[],
  options: ReassignOptions = {},
): ReassignResult {
  const escape = detectEscape(target, bots, options.escape);
  const leadTicks = floatOption(options.interceptLeadTicks, 4);

  let effectiveTarget = target;
  let assignOptions: AssignmentOptions = options;

  if (escape.isEscaping && escape.escapeYaw !== null) {
    const vx = target.velocity?.x ?? 0;
    const vz = target.velocity?.z ?? 0;
    effectiveTarget = {
      ...target,
      yaw: escape.escapeYaw,
      position: {
        x: target.position.x + vx * leadTicks,
        y: target.position.y,
        z: target.position.z + vz * leadTicks,
      },
    };
    assignOptions = {
      ...options,
      stickyBonus: 0,
    };
  }

  const result = assignSurroundSlots(effectiveTarget, bots, assignOptions);
  const previousSlots = options.previousSlots;
  const changedBotIds: string[] = [];

  for (const assignment of result.assignments) {
    const prev = previousSlots?.[assignment.botId];
    if (prev !== undefined && prev !== assignment.slot.index) {
      changedBotIds.push(assignment.botId);
    }
  }

  return {
    ...result,
    escape,
    reassigned: changedBotIds.length > 0 || escape.isEscaping,
    changedBotIds,
  };
}
