/**
 * Target selection for 1.8.9 PvP squads.
 *
 * Scores hostile players on five axes requested by the architecture doc:
 * distance, threat (damage/aggro), remaining health, isolation (how many
 * enemies can peel for the target) and class (healer/archer priority).
 *
 * `candidatesFromPerception` adapts a `PerceptionSnapshot`
 * (`src/behavior/perception.ts`) into candidates without changing that file.
 * All scoring helpers are pure; `TargetSelector` only holds hysteresis state.
 */

import type {
  AttackerInfo,
  NearbyPlayer,
  PerceptionSnapshot,
} from "../behavior/perception.ts";
import type { Vec3Like } from "./surround.ts";

export type TargetClass = "healer" | "archer" | "mage" | "melee" | "unknown";

export interface TargetThreat {
  /** Explicit threat score from an external system (0..maxThreat). */
  readonly explicit?: number;
  /** Damage this player dealt to the bot recently. */
  readonly damageToSelf?: number;
  /** Damage this player dealt to the leader recently. */
  readonly damageToLeader?: number;
  readonly lastAttackedSelfAt?: number | null;
  readonly lastAttackedLeaderAt?: number | null;
  readonly lookingAtSelf?: boolean;
  readonly lookingAtLeader?: boolean;
  /** True when perception already associated this player with a damage event. */
  readonly isRecentAttacker?: boolean;
  readonly hasLineOfSight?: boolean;
}

export interface TargetCandidate {
  /** Stable identifier, usually the entity id as a string. */
  readonly id: string;
  readonly username?: string;
  readonly entityId?: number;
  readonly position?: Vec3Like;
  readonly velocity?: Vec3Like;
  readonly yaw?: number;
  /** Whether the entity is still alive. Dead entities are ignored. */
  readonly alive?: boolean;
  /** Whether the candidate may be attacked at all (party/leader guards). */
  readonly targetable?: boolean;
  readonly isHostile?: boolean;
  readonly isParty?: boolean;
  readonly isLeader?: boolean;
  /** Distance from the bot in blocks. */
  readonly distance: number;
  readonly health?: number;
  readonly maxHealth?: number;
  /** Number of enemy players within `isolationRadius` of this candidate. */
  readonly isolation?: number;
  /** Number of allied bots already on this target (focus-fire accounting). */
  readonly focus?: number;
  readonly heldItem?: string | null;
  readonly threat?: TargetThreat;
}

export interface TargetWeights {
  readonly distance: number;
  readonly threat: number;
  readonly health: number;
  readonly isolation: number;
  readonly class: number;
}

export interface TargetScoreBreakdown {
  readonly distance: number;
  readonly threat: number;
  readonly health: number;
  readonly isolation: number;
  readonly class: number;
  readonly focusPenalty: number;
  readonly total: number;
}

export interface ScoredTarget {
  readonly candidate: TargetCandidate;
  readonly score: number;
  readonly threatScore: number;
  readonly breakdown: TargetScoreBreakdown;
}

export interface TargetSelectorConfig {
  /** Maximum distance at which a target is considered (default: 12). */
  readonly maxDistance: number;
  /** Score fraction the best target must beat before switching (default: 0.12). */
  readonly switchMargin: number;
  /** Absolute score delta required before switching (default: 1.0). */
  readonly switchDelta: number;
  /** Minimum time a target is held before it can be dropped (default: 1500 ms). */
  readonly minHoldMs: number;
  readonly weights: TargetWeights;
  readonly classPriority: Readonly<Record<TargetClass, number>>;
  /** Raw threat is normalized by this value (default: 100). */
  readonly maxThreat: number;
  /** How long an attack/damage event contributes to threat (default: 5000 ms). */
  readonly threatMemoryMs: number;
  /** Bots assigned to one target before the focus penalty kicks in (default: 3). */
  readonly maxFocusPerTarget: number;
  readonly focusPenalty: number;
  /** Maximum focus penalty applied regardless of squad size (default: max(focusPenalty * 2, 2.5)). */
  readonly maxFocusPenalty?: number;
  readonly isolationRadius: number;
}

export const DEFAULT_TARGET_WEIGHTS: TargetWeights = {
  distance: 1.0,
  threat: 1.4,
  health: 0.8,
  isolation: 0.7,
  class: 0.6,
};

export const DEFAULT_CLASS_PRIORITY: Readonly<Record<TargetClass, number>> = {
  healer: 1.0,
  archer: 0.85,
  mage: 0.75,
  melee: 0.55,
  unknown: 0.4,
};

export const DEFAULT_TARGET_SELECTOR_CONFIG: TargetSelectorConfig = {
  maxDistance: 12,
  switchMargin: 0.12,
  switchDelta: 1.0,
  minHoldMs: 1500,
  weights: DEFAULT_TARGET_WEIGHTS,
  classPriority: DEFAULT_CLASS_PRIORITY,
  maxThreat: 100,
  threatMemoryMs: 5000,
  maxFocusPerTarget: 3,
  focusPenalty: 1.2,
  isolationRadius: 4.5,
};

export interface TargetSelection {
  readonly target: TargetCandidate | null;
  readonly score: number;
  readonly reason: string;
  readonly ranked: readonly ScoredTarget[];
}

export interface SelectOptions {
  readonly now?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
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

function distance3D(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function isRecent(timestamp: number | null | undefined, now: number, windowMs: number): boolean {
  if (timestamp == null || !Number.isFinite(timestamp) || !Number.isFinite(now)) {
    return false;
  }
  const window = nonNegativeFinite(
    windowMs,
    DEFAULT_TARGET_SELECTOR_CONFIG.threatMemoryMs,
  );
  const age = now - timestamp;
  return age >= 0 && age <= window;
}

/** Classifies a target from the item it is holding (1.8.9 names). */
export function classifyTarget(heldItem: string | null | undefined): TargetClass {
  if (!heldItem) return "unknown";
  const name = heldItem.toLowerCase();
  if (name === "bow" || name.endsWith("_bow")) return "archer";
  if (
    name.includes("potion") ||
    name === "golden_apple" ||
    name === "splash_potion" ||
    name === "lingering_potion"
  ) {
    return "healer";
  }
  if (name.endsWith("_sword") || name.endsWith("_axe")) return "melee";
  if (name === "blaze_rod" || name === "stick" || name === "iron_hoe") return "mage";
  return "unknown";
}

/**
 * Converts a candidate's threat inputs into a raw score (before normalization).
 * Recent damage and explicit attacker association dominate; passive aiming
 * and line of sight are tie-breakers.
 */
export function computeRawThreat(
  threat: TargetThreat | undefined,
  now: number,
  config: Pick<TargetSelectorConfig, "threatMemoryMs"> = DEFAULT_TARGET_SELECTOR_CONFIG,
): number {
  if (!threat) return 0;

  let raw = nonNegativeFinite(threat.explicit);

  const damageToSelf = nonNegativeFinite(threat.damageToSelf);
  if (damageToSelf > 0) {
    raw += damageToSelf * 8;
  }
  const damageToLeader = nonNegativeFinite(threat.damageToLeader);
  if (damageToLeader > 0) {
    raw += damageToLeader * 6;
  }
  if (isRecent(threat.lastAttackedSelfAt, now, config.threatMemoryMs)) {
    raw += 40;
  }
  if (isRecent(threat.lastAttackedLeaderAt, now, config.threatMemoryMs)) {
    raw += 30;
  }
  if (threat.isRecentAttacker) {
    raw += 25;
  }
  if (threat.lookingAtSelf) {
    raw += 12;
  }
  if (threat.lookingAtLeader) {
    raw += 8;
  }
  if (threat.hasLineOfSight) {
    raw += 4;
  }

  return raw;
}

/** True when a candidate is a valid hostile target at this moment. */
export function isEligibleTarget(
  candidate: TargetCandidate,
  config: Pick<TargetSelectorConfig, "maxDistance"> = DEFAULT_TARGET_SELECTOR_CONFIG,
): boolean {
  if (candidate.targetable === false) return false;
  if (candidate.alive === false) return false;
  if (candidate.isParty === true || candidate.isLeader === true) return false;
  if (candidate.isHostile === false) return false;
  if (
    candidate.health !== undefined &&
    Number.isFinite(candidate.health) &&
    candidate.health <= 0
  ) {
    return false;
  }
  if (!Number.isFinite(candidate.distance)) return false;
  const maxDistance = positiveFinite(
    config.maxDistance,
    DEFAULT_TARGET_SELECTOR_CONFIG.maxDistance,
  );
  return candidate.distance <= maxDistance;
}

/** Scores one candidate on all five axes. Pure and deterministic. */
export function scoreTarget(
  candidate: TargetCandidate,
  config: TargetSelectorConfig = DEFAULT_TARGET_SELECTOR_CONFIG,
  now = 0,
): ScoredTarget {
  const safeNow = finiteOr(now, 0);
  const threatScore = computeRawThreat(candidate.threat, safeNow, config);
  const weights = config.weights ?? DEFAULT_TARGET_WEIGHTS;

  const maxDistance = positiveFinite(
    config.maxDistance,
    DEFAULT_TARGET_SELECTOR_CONFIG.maxDistance,
  );
  const distance = Number.isFinite(candidate.distance) ? candidate.distance : maxDistance;
  const distanceFactor = clamp01(1 - distance / maxDistance);

  const maxThreat = positiveFinite(
    config.maxThreat,
    DEFAULT_TARGET_SELECTOR_CONFIG.maxThreat,
  );
  const threatFactor = clamp01(threatScore / maxThreat);

  const rawMaxHealth = positiveFinite(candidate.maxHealth, 20);
  const healthFactor =
    candidate.health !== undefined && Number.isFinite(candidate.health)
      ? clamp01(1 - candidate.health / rawMaxHealth)
      : 0.5;

  const isolationFactor =
    candidate.isolation !== undefined && Number.isFinite(candidate.isolation)
      ? 1 / (1 + Math.max(0, candidate.isolation))
      : 0.5;

  const targetClass = classifyTarget(candidate.heldItem);
  const classFactor = nonNegativeFinite(
    config.classPriority?.[targetClass],
    DEFAULT_CLASS_PRIORITY[targetClass] ?? 0.4,
  );

  const rawFocusLimit = config.maxFocusPerTarget;
  const focusLimit = Math.max(
    0,
    Math.floor(
      finiteOr(rawFocusLimit, DEFAULT_TARGET_SELECTOR_CONFIG.maxFocusPerTarget),
    ),
  );
  const focus = nonNegativeFinite(candidate.focus);
  // Focus is only penalized once it exceeds the limit, capped so large squads
  // do not saturate all target scores to 0 and collapse ranking to distance.
  const focusExcess = Math.max(0, focus - focusLimit);
  const focusPenaltyWeight = nonNegativeFinite(
    config.focusPenalty,
    DEFAULT_TARGET_SELECTOR_CONFIG.focusPenalty,
  );
  const maxFocusPenalty = nonNegativeFinite(
    config.maxFocusPenalty,
    Math.max(focusPenaltyWeight * 2, 2.5),
  );
  const focusPenalty = Math.min(
    maxFocusPenalty,
    focusExcess * focusPenaltyWeight,
  );

  const breakdown: TargetScoreBreakdown = {
    distance: nonNegativeFinite(weights.distance, DEFAULT_TARGET_WEIGHTS.distance) * distanceFactor,
    threat: nonNegativeFinite(weights.threat, DEFAULT_TARGET_WEIGHTS.threat) * threatFactor,
    health: nonNegativeFinite(weights.health, DEFAULT_TARGET_WEIGHTS.health) * healthFactor,
    isolation: nonNegativeFinite(weights.isolation, DEFAULT_TARGET_WEIGHTS.isolation) * isolationFactor,
    class: nonNegativeFinite(weights.class, DEFAULT_TARGET_WEIGHTS.class) * classFactor,
    focusPenalty,
    total: 0,
  };

  const total = Math.max(
    0,
    breakdown.distance +
      breakdown.threat +
      breakdown.health +
      breakdown.isolation +
      breakdown.class -
      breakdown.focusPenalty,
  );
  const safeTotal = Number.isFinite(total) ? total : 0;

  return {
    candidate,
    score: safeTotal,
    threatScore: Number.isFinite(threatScore) ? threatScore : 0,
    breakdown: { ...breakdown, total: safeTotal },
  };
}

/** Ranks eligible candidates by score (desc), then distance (asc), then id. */
export function rankTargets(
  candidates: readonly TargetCandidate[],
  config: TargetSelectorConfig = DEFAULT_TARGET_SELECTOR_CONFIG,
  now = 0,
): ScoredTarget[] {
  const ranked: ScoredTarget[] = [];
  for (const candidate of candidates) {
    if (!isEligibleTarget(candidate, config)) continue;
    ranked.push(scoreTarget(candidate, config, now));
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.candidate.distance !== b.candidate.distance) {
      return a.candidate.distance - b.candidate.distance;
    }
    return a.candidate.id.localeCompare(b.candidate.id);
  });

  return ranked;
}

/**
 * Stateful selector with hysteresis: it keeps the current target while it stays
 * close in score, so bots do not oscillate between two similar enemies.
 */
export class TargetSelector {
  private readonly config: TargetSelectorConfig;
  private currentId: string | null = null;
  private lockedAt = 0;

  constructor(config: Partial<TargetSelectorConfig> = {}) {
    const merged: TargetSelectorConfig = {
      ...DEFAULT_TARGET_SELECTOR_CONFIG,
      ...config,
      weights: { ...DEFAULT_TARGET_WEIGHTS, ...config.weights },
      classPriority: {
        ...DEFAULT_CLASS_PRIORITY,
        ...config.classPriority,
      },
    };
    const weights = merged.weights;
    const classPriority = merged.classPriority;
    const maxFocusPenalty = merged.maxFocusPenalty;

    this.config = {
      ...merged,
      maxDistance: positiveFinite(
        merged.maxDistance,
        DEFAULT_TARGET_SELECTOR_CONFIG.maxDistance,
      ),
      switchMargin: clamp01(
        finiteOr(merged.switchMargin, DEFAULT_TARGET_SELECTOR_CONFIG.switchMargin),
      ),
      switchDelta: nonNegativeFinite(
        merged.switchDelta,
        DEFAULT_TARGET_SELECTOR_CONFIG.switchDelta,
      ),
      minHoldMs: nonNegativeFinite(
        merged.minHoldMs,
        DEFAULT_TARGET_SELECTOR_CONFIG.minHoldMs,
      ),
      maxThreat: positiveFinite(
        merged.maxThreat,
        DEFAULT_TARGET_SELECTOR_CONFIG.maxThreat,
      ),
      threatMemoryMs: nonNegativeFinite(
        merged.threatMemoryMs,
        DEFAULT_TARGET_SELECTOR_CONFIG.threatMemoryMs,
      ),
      maxFocusPerTarget: nonNegativeFinite(
        merged.maxFocusPerTarget,
        DEFAULT_TARGET_SELECTOR_CONFIG.maxFocusPerTarget,
      ),
      focusPenalty: nonNegativeFinite(
        merged.focusPenalty,
        DEFAULT_TARGET_SELECTOR_CONFIG.focusPenalty,
      ),
      maxFocusPenalty:
        maxFocusPenalty === undefined || !Number.isFinite(maxFocusPenalty)
          ? undefined
          : Math.max(0, maxFocusPenalty),
      isolationRadius: nonNegativeFinite(
        merged.isolationRadius,
        DEFAULT_TARGET_SELECTOR_CONFIG.isolationRadius,
      ),
      weights: {
        distance: nonNegativeFinite(weights.distance, DEFAULT_TARGET_WEIGHTS.distance),
        threat: nonNegativeFinite(weights.threat, DEFAULT_TARGET_WEIGHTS.threat),
        health: nonNegativeFinite(weights.health, DEFAULT_TARGET_WEIGHTS.health),
        isolation: nonNegativeFinite(weights.isolation, DEFAULT_TARGET_WEIGHTS.isolation),
        class: nonNegativeFinite(weights.class, DEFAULT_TARGET_WEIGHTS.class),
      },
      classPriority: {
        healer: nonNegativeFinite(
          classPriority.healer,
          DEFAULT_CLASS_PRIORITY.healer,
        ),
        archer: nonNegativeFinite(
          classPriority.archer,
          DEFAULT_CLASS_PRIORITY.archer,
        ),
        mage: nonNegativeFinite(classPriority.mage, DEFAULT_CLASS_PRIORITY.mage),
        melee: nonNegativeFinite(
          classPriority.melee,
          DEFAULT_CLASS_PRIORITY.melee,
        ),
        unknown: nonNegativeFinite(
          classPriority.unknown,
          DEFAULT_CLASS_PRIORITY.unknown,
        ),
      },
    };
  }

  getConfig(): Readonly<TargetSelectorConfig> {
    return this.config;
  }

  getCurrentTargetId(): string | null {
    return this.currentId;
  }

  reset(): void {
    this.currentId = null;
    this.lockedAt = 0;
  }

  select(
    candidates: readonly TargetCandidate[],
    options: SelectOptions = {},
  ): TargetSelection {
    const now = finiteOr(options.now, Date.now());
    const ranked = rankTargets(candidates, this.config, now);

    if (ranked.length === 0) {
      this.currentId = null;
      this.lockedAt = 0;
      return { target: null, score: 0, reason: "no_eligible_target", ranked };
    }

    const best = ranked[0]!;

    if (this.currentId === null) {
      this.currentId = best.candidate.id;
      this.lockedAt = now;
      return {
        target: best.candidate,
        score: best.score,
        reason: "target_selected",
        ranked,
      };
    }

    const current = ranked.find((entry) => entry.candidate.id === this.currentId);
    if (!current) {
      this.currentId = best.candidate.id;
      this.lockedAt = now;
      return {
        target: best.candidate,
        score: best.score,
        reason: "target_replaced",
        ranked,
      };
    }

    if (now - this.lockedAt < this.config.minHoldMs) {
      return {
        target: current.candidate,
        score: current.score,
        reason: "target_held_min_duration",
        ranked,
      };
    }

    const threshold = best.score * (1 - this.config.switchMargin) - this.config.switchDelta;
    if (current.score >= threshold) {
      return {
        target: current.candidate,
        score: current.score,
        reason: "target_held_hysteresis",
        ranked,
      };
    }

    this.currentId = best.candidate.id;
    this.lockedAt = now;
    return {
      target: best.candidate,
      score: best.score,
      reason: "target_switched",
      ranked,
    };
  }
}

export interface PerceptionTargetOptions {
  readonly now?: number;
  /** Optional live health lookup (PerceptionSnapshot has no per-player health). */
  readonly targetHealth?: (player: NearbyPlayer) => number | undefined;
  readonly targetMaxHealth?: (player: NearbyPlayer) => number | undefined;
  /** Radius used to count enemy peelers around a candidate (default 4.5). */
  readonly isolationRadius?: number;
  /** Radius used to count allied bots already on a target (default 5). */
  readonly focusRadius?: number;
  /** Maximum distance accepted from perception (default: 64 in perception). */
  readonly maxDistance?: number;
}

function attackerFor(
  snapshot: PerceptionSnapshot,
  entityId: number,
): AttackerInfo | undefined {
  return snapshot.attackers.find((attacker) => attacker.entityId === entityId);
}

function countNearby(
  players: readonly NearbyPlayer[],
  target: NearbyPlayer,
  radius: number,
  predicate?: (player: NearbyPlayer) => boolean,
): number {
  let count = 0;
  for (const player of players) {
    if (player.entityId === target.entityId) continue;
    if (predicate && !predicate(player)) continue;
    if (distance3D(player.position, target.position) <= radius) count += 1;
  }
  return count;
}

/** Converts one perceived player into a scored target candidate. */
export function candidateFromPerception(
  player: NearbyPlayer,
  snapshot: PerceptionSnapshot,
  options: PerceptionTargetOptions = {},
): TargetCandidate {
  const now = finiteOr(
    options.now,
    finiteOr(snapshot.timestamp, Date.now()),
  );
  const isolationRadius = nonNegativeFinite(
    options.isolationRadius,
    DEFAULT_TARGET_SELECTOR_CONFIG.isolationRadius,
  );
  const focusRadius = nonNegativeFinite(options.focusRadius, 5);
  const attacker = attackerFor(snapshot, player.entityId);

  const partyNearby: NearbyPlayer[] = [];
  for (const member of snapshot.party) {
    if (member.player) partyNearby.push(member.player);
  }

  const leaderEntityId = snapshot.leader?.entityId;
  let focus = distance3D(snapshot.self.position, player.position) <= focusRadius ? 1 : 0;
  focus += countNearby(
    partyNearby,
    player,
    focusRadius,
    (ally) =>
      ally.entityId !== snapshot.self.entityId &&
      ally.entityId !== leaderEntityId,
  );

  const hostilePlayers = snapshot.nearbyPlayers.filter(
    (other) => other.isHostile && !other.isParty,
  );
  const isolation = countNearby(hostilePlayers, player, isolationRadius);

  const lastDamageIsAttacker = snapshot.lastDamage?.attackerEntityId === player.entityId;
  const damageToSelf =
    attacker &&
    Number.isFinite(attacker.lastHitAt) &&
    now - attacker.lastHitAt <= DEFAULT_TARGET_SELECTOR_CONFIG.threatMemoryMs
      ? nonNegativeFinite(attacker.totalDamage)
      : lastDamageIsAttacker && snapshot.lastDamage
        ? nonNegativeFinite(snapshot.lastDamage.amount)
        : undefined;

  const threat: TargetThreat = {
    isRecentAttacker: attacker !== undefined || lastDamageIsAttacker,
    damageToSelf,
    lastAttackedSelfAt: attacker?.lastHitAt ?? null,
    lookingAtSelf: player.lookingAtMe,
    hasLineOfSight: player.hasLineOfSight,
  };

  const maxDistance = options.maxDistance;
  const targetable =
    maxDistance === undefined ||
    !Number.isFinite(maxDistance) ||
    player.distance <= maxDistance;

  return {
    id: String(player.entityId),
    username: player.username,
    entityId: player.entityId,
    position: player.position,
    velocity: player.velocity,
    yaw: player.yaw,
    distance: player.distance,
    health: options.targetHealth?.(player),
    maxHealth: options.targetMaxHealth?.(player),
    isolation,
    focus,
    heldItem: player.heldItem,
    isHostile: player.isHostile,
    isParty: player.isParty,
    isLeader: player.isLeader,
    targetable,
    threat,
  };
}

/**
 * Adapts a `PerceptionSnapshot` to target candidates. Party members and the
 * leader are kept in the list (flagged) so callers can inspect them, but
 * `isEligibleTarget` never picks them.
 */
export function candidatesFromPerception(
  snapshot: PerceptionSnapshot,
  options: PerceptionTargetOptions = {},
): TargetCandidate[] {
  return snapshot.nearbyPlayers.map((player) =>
    candidateFromPerception(player, snapshot, { now: snapshot.timestamp, ...options }),
  );
}
