export type AssistState = "IDLE" | "ASSIST" | "ENGAGE";

export interface HurtEvent {
  /** Timestamp in milliseconds when the damage occurred. */
  timestamp: number;
  /** Entity/player ID of the attacker if directly observed, otherwise null/undefined. */
  attackerId?: string | null;
  /** Damage amount if known. */
  amount?: number;
}

export interface PerceivedPlayer {
  /** Unique player/entity identifier. */
  id: string;
  /** Optional player username for diagnostics. */
  username?: string;
  /** Distance from the bot to this player in blocks. */
  distance: number;
  /** Whether the bot has line of sight to this player. */
  hasLos: boolean;
  /** Target's current health if known (<= 0 means dead). */
  health?: number;
  /** Explicit liveness flag from perception adapter (false means dead). */
  isAlive?: boolean;
  /** Explicit death flag from perception adapter (true means dead). */
  isDead?: boolean;
  /** Explicit validity flag from entity/perception adapter (false means despawned/invalid). */
  isValid?: boolean;
  /** Explicit despawn flag (true means despawned). */
  despawned?: boolean;
  /** Whether this player is currently looking at the bot. */
  lookingAtSelf?: boolean;
  /** Whether this player is currently looking at the leader. */
  lookingAtLeader?: boolean;
  /** Distance from this player to the leader, if known. */
  distanceToLeader?: number;
  /** Recent damage dealt to the bot by this player. */
  damageToSelf?: number;
  /** Recent damage dealt to the leader by this player. */
  damageToLeader?: number;
  /** Timestamp of the last observed attack on the bot by this player. */
  lastAttackedSelfAt?: number | null;
  /** Timestamp of the last observed attack on the leader by this player. */
  lastAttackedLeaderAt?: number | null;
  /** Optional external threat score from perception/PvP systems. */
  threatScore?: number;
}

export interface PerceptionSnapshot {
  /** Current timestamp in milliseconds. */
  now: number;
  /** Bot's own entity/player ID so it never targets itself. */
  selfId?: string | null;
  /** Current leader's entity/player ID, or null if no leader is assigned. */
  leaderId?: string | null;
  /** IDs of party/squad members that must never be targeted. */
  partyIds?: readonly string[] | ReadonlySet<string>;
  /** Bot's current health (0..20). */
  health?: number;
  /** Explicit liveness flag for the bot (false means dead). */
  isAlive?: boolean;
  /** Explicit death flag for the bot (true means dead). */
  isDead?: boolean;
  /** Nearby players observed in the current tick. */
  players: readonly PerceivedPlayer[];
  /** Most recent damage event suffered by the bot. */
  selfHurt?: HurtEvent | null;
  /** Most recent damage event suffered by the leader. */
  leaderHurt?: HurtEvent | null;
}

/**
 * Nome explícito do snapshot normalizado consumido por `evaluateAssist`.
 * O adaptador em `assist-adapter.ts` converte o `PerceptionSnapshot`
 * unificado de `perception.ts` para este formato interno.
 */
export type AssistPerceptionSnapshot = PerceptionSnapshot;

export interface AssistDecision {
  state: AssistState;
  targetId: string | null;
  reason: string;
}

export interface AssistConfig {
  /** Duration in ms to stay in ENGAGE after taking damage (default: 5000 ms). */
  engageDurationMs: number;
  /** Duration in ms to stay in ASSIST after leader is attacked (default: 5000 ms). */
  assistDurationMs: number;
  /** Maximum distance in blocks to initiate ENGAGE on a nearby player with LOS (default: 12). */
  maxEngageDistance: number;
  /** Maximum distance in blocks to initiate ASSIST on a leader's aggressor (default: 24). */
  maxAssistDistance: number;
  /** Multiplier applied to max distance before dropping an already locked target (default: 1.5). */
  dropDistanceMultiplier: number;
  /** Minimum time in ms to hold a target before switching to another (default: 1500 ms). */
  minTargetHoldMs: number;
  /** Relative threat increase required to switch targets (e.g. 0.25 = +25%). */
  switchThreatRatio: number;
  /** Minimum absolute threat delta required to switch targets (default: 10). */
  switchThreatDelta: number;
  /** Minimum self health required to ENGAGE/ASSIST (default: 0; health <= 0 is always dead). */
  minSelfHealth: number;
  /** Whether line of sight is required to initiate ASSIST on a target (default: true). */
  requireLosForAssist: boolean;
  /** Grace period in ms to keep an already-locked target during brief LOS loss (default: 1000 ms). */
  losGraceMs: number;
}

export const DEFAULT_ASSIST_CONFIG: AssistConfig = {
  engageDurationMs: 5000,
  assistDurationMs: 5000,
  maxEngageDistance: 12,
  maxAssistDistance: 24,
  dropDistanceMultiplier: 1.5,
  minTargetHoldMs: 1500,
  switchThreatRatio: 0.25,
  switchThreatDelta: 10,
  minSelfHealth: 0,
  requireLosForAssist: true,
  losGraceMs: 1000,
};

export interface AssistInternalState {
  state: AssistState;
  targetId: string | null;
  targetLockedAt: number;
  targetLastLosAt: number;
  engageUntil: number;
  assistUntil: number;
  lastSelfHurtAt: number;
  lastLeaderHurtAt: number;
}

export interface AssistEvaluation {
  decision: AssistDecision;
  nextState: AssistInternalState;
}

interface ScoredCandidate {
  player: PerceivedPlayer;
  score: number;
}

export function createInitialAssistState(): AssistInternalState {
  return {
    state: "IDLE",
    targetId: null,
    targetLockedAt: 0,
    targetLastLosAt: 0,
    engageUntil: 0,
    assistUntil: 0,
    lastSelfHurtAt: 0,
    lastLeaderHurtAt: 0,
  };
}

function toIgnoredSet(snapshot: PerceptionSnapshot): Set<string> {
  const ignored = new Set<string>();
  if (snapshot.partyIds) {
    for (const id of snapshot.partyIds) {
      ignored.add(id);
    }
  }
  if (snapshot.selfId) {
    ignored.add(snapshot.selfId);
  }
  if (snapshot.leaderId) {
    ignored.add(snapshot.leaderId);
  }
  return ignored;
}

function isRecent(timestamp: number | null | undefined, now: number, windowMs: number): boolean {
  if (timestamp == null || !Number.isFinite(timestamp) || !Number.isFinite(now)) {
    return false;
  }
  const age = now - timestamp;
  return age >= 0 && age <= windowMs;
}

function finiteNumber(value: number | undefined, fallback = 0): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function finiteNonNegative(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

function checkSelfCapable(
  snapshot: PerceptionSnapshot,
  config: AssistConfig,
): { ok: true } | { ok: false; reason: string } {
  if (!Number.isFinite(snapshot.now)) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  if (snapshot.isAlive === false || snapshot.isDead === true) {
    return { ok: false, reason: "self_dead" };
  }
  if (snapshot.health !== undefined) {
    if (!Number.isFinite(snapshot.health) || snapshot.health <= 0) {
      return { ok: false, reason: "self_dead" };
    }
    if (config.minSelfHealth > 0 && snapshot.health < config.minSelfHealth) {
      return { ok: false, reason: "self_low_health" };
    }
  }
  return { ok: true };
}

function isPlayerValidTarget(player: PerceivedPlayer): boolean {
  if (!player.id) {
    return false;
  }
  if (!Number.isFinite(player.distance) || player.distance < 0) {
    return false;
  }
  if (player.isValid === false || player.despawned === true) {
    return false;
  }
  if (player.isAlive === false || player.isDead === true) {
    return false;
  }
  if (player.health !== undefined) {
    if (!Number.isFinite(player.health) || player.health <= 0) {
      return false;
    }
  }
  return true;
}

function hasUsableLos(
  player: PerceivedPlayer,
  prevState: AssistInternalState,
  now: number,
  config: AssistConfig,
  activeState: AssistState,
): boolean {
  if (player.hasLos) {
    return true;
  }
  if (player.id === prevState.targetId && prevState.state === activeState) {
    const lastLosAt = prevState.targetLastLosAt > 0 ? prevState.targetLastLosAt : prevState.targetLockedAt;
    const lostFor = Math.max(0, now - lastLosAt);
    return lostFor <= config.losGraceMs;
  }
  return false;
}

/**
 * Computes a deterministic threat score for a non-party player.
 * Higher score means higher priority target.
 */
export function computeThreatScore(
  player: PerceivedPlayer,
  snapshot: PerceptionSnapshot,
  config: AssistConfig = DEFAULT_ASSIST_CONFIG,
): number {
  let score = finiteNumber(player.threatScore, 0);

  const damageToSelf = finiteNonNegative(player.damageToSelf);
  if (damageToSelf > 0) {
    score += damageToSelf * 15;
  }
  if (isRecent(player.lastAttackedSelfAt, snapshot.now, config.engageDurationMs)) {
    score += 45;
  }
  if (
    snapshot.selfHurt &&
    isRecent(snapshot.selfHurt.timestamp, snapshot.now, config.engageDurationMs) &&
    snapshot.selfHurt.attackerId === player.id
  ) {
    score += 55;
  }

  const damageToLeader = finiteNonNegative(player.damageToLeader);
  if (damageToLeader > 0) {
    score += damageToLeader * 12;
  }
  if (isRecent(player.lastAttackedLeaderAt, snapshot.now, config.assistDurationMs)) {
    score += 35;
  }
  if (
    snapshot.leaderHurt &&
    isRecent(snapshot.leaderHurt.timestamp, snapshot.now, config.assistDurationMs) &&
    snapshot.leaderHurt.attackerId === player.id
  ) {
    score += 45;
  }

  if (player.lookingAtSelf) {
    score += 12;
  }
  if (player.lookingAtLeader) {
    score += 10;
  }
  if (player.hasLos) {
    score += 8;
  }

  const distance = Number.isFinite(player.distance) && player.distance >= 0 ? player.distance : 0;
  const distanceBase = Math.max(config.maxAssistDistance, config.maxEngageDistance);
  const proximity = Math.max(0, distanceBase - distance);
  score += proximity * 1.2;

  return score;
}

function rankCandidates(
  players: readonly PerceivedPlayer[],
  ignored: ReadonlySet<string>,
  snapshot: PerceptionSnapshot,
  config: AssistConfig,
  predicate: (player: PerceivedPlayer) => boolean,
): ScoredCandidate[] {
  const scored: ScoredCandidate[] = [];
  for (const player of players) {
    if (!isPlayerValidTarget(player)) {
      continue;
    }
    if (ignored.has(player.id)) {
      continue;
    }
    if (!predicate(player)) {
      continue;
    }
    scored.push({
      player,
      score: computeThreatScore(player, snapshot, config),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.player.distance - b.player.distance;
  });

  return scored;
}

function applyTargetHysteresis(
  candidates: readonly ScoredCandidate[],
  prevState: AssistInternalState,
  now: number,
  config: AssistConfig,
): { target: ScoredCandidate | null; switched: boolean; keptByHysteresis: boolean } {
  if (candidates.length === 0) {
    return { target: null, switched: prevState.targetId !== null, keptByHysteresis: false };
  }

  const best = candidates[0]!;
  if (!prevState.targetId) {
    return { target: best, switched: false, keptByHysteresis: false };
  }

  if (best.player.id === prevState.targetId) {
    return { target: best, switched: false, keptByHysteresis: false };
  }

  const current = candidates.find((c) => c.player.id === prevState.targetId);
  if (!current) {
    return { target: best, switched: true, keptByHysteresis: false };
  }

  const holdElapsed = Math.max(0, now - prevState.targetLockedAt);
  if (holdElapsed < config.minTargetHoldMs) {
    return { target: current, switched: false, keptByHysteresis: true };
  }

  const requiredScore = Math.max(
    current.score * (1 + config.switchThreatRatio),
    current.score + config.switchThreatDelta,
  );
  if (best.score < requiredScore) {
    return { target: current, switched: false, keptByHysteresis: true };
  }

  return { target: best, switched: true, keptByHysteresis: false };
}

function resolveEngageTarget(
  snapshot: PerceptionSnapshot,
  ignored: ReadonlySet<string>,
  prevState: AssistInternalState,
  config: AssistConfig,
): { target: ScoredCandidate | null; switched: boolean; keptByHysteresis: boolean } {
  const maxDist = prevState.state === "ENGAGE"
    ? config.maxEngageDistance * config.dropDistanceMultiplier
    : config.maxEngageDistance;

  // Prefer explicit attacker if recent, nearby, non-party, and with LOS.
  const explicitId = snapshot.selfHurt?.attackerId;
  const candidates = rankCandidates(
    snapshot.players,
    ignored,
    snapshot,
    config,
    (p) => {
      if (p.distance > maxDist) {
        return false;
      }
      return hasUsableLos(p, prevState, snapshot.now, config, "ENGAGE");
    },
  );

  if (candidates.length === 0) {
    return { target: null, switched: prevState.targetId !== null, keptByHysteresis: false };
  }

  if (explicitId && !ignored.has(explicitId) && !prevState.targetId) {
    const explicitCandidate = candidates.find((c) => c.player.id === explicitId);
    if (explicitCandidate) {
      return { target: explicitCandidate, switched: false, keptByHysteresis: false };
    }
  }

  return applyTargetHysteresis(candidates, prevState, snapshot.now, config);
}

function resolveAssistTarget(
  snapshot: PerceptionSnapshot,
  ignored: ReadonlySet<string>,
  prevState: AssistInternalState,
  config: AssistConfig,
): { target: ScoredCandidate | null; switched: boolean; keptByHysteresis: boolean } {
  const maxDist = prevState.state === "ASSIST"
    ? config.maxAssistDistance * config.dropDistanceMultiplier
    : config.maxAssistDistance;

  const explicitId = snapshot.leaderHurt?.attackerId;
  const candidates = rankCandidates(
    snapshot.players,
    ignored,
    snapshot,
    config,
    (p) => {
      if (p.distance > maxDist) {
        return false;
      }
      if (!config.requireLosForAssist) {
        return true;
      }
      return hasUsableLos(p, prevState, snapshot.now, config, "ASSIST");
    },
  );

  if (candidates.length === 0) {
    return { target: null, switched: prevState.targetId !== null, keptByHysteresis: false };
  }

  if (explicitId && !ignored.has(explicitId) && !prevState.targetId) {
    const explicitCandidate = candidates.find((c) => c.player.id === explicitId);
    if (explicitCandidate) {
      return { target: explicitCandidate, switched: false, keptByHysteresis: false };
    }
  }

  return applyTargetHysteresis(candidates, prevState, snapshot.now, config);
}

/**
 * Pure evaluation of automatic retaliation (ENGAGE) and leader assistance (ASSIST).
 * Returns both the AssistDecision and the updated internal state for the next tick.
 */
export function evaluateAssist(
  snapshot: PerceptionSnapshot,
  prevState: AssistInternalState = createInitialAssistState(),
  configOverrides: Partial<AssistConfig> = {},
): AssistEvaluation {
  const config: AssistConfig = { ...DEFAULT_ASSIST_CONFIG, ...configOverrides };
  const selfCheck = checkSelfCapable(snapshot, config);
  if (!selfCheck.ok) {
    return {
      decision: {
        state: "IDLE",
        targetId: null,
        reason: selfCheck.reason,
      },
      nextState: {
        state: "IDLE",
        targetId: null,
        targetLockedAt: 0,
        targetLastLosAt: 0,
        engageUntil: 0,
        assistUntil: 0,
        lastSelfHurtAt: prevState.lastSelfHurtAt,
        lastLeaderHurtAt: prevState.lastLeaderHurtAt,
      },
    };
  }

  const now = snapshot.now;
  const ignored = toIgnoredSet(snapshot);

  let engageUntil = prevState.engageUntil;
  let assistUntil = prevState.assistUntil;
  let lastSelfHurtAt = prevState.lastSelfHurtAt;
  let lastLeaderHurtAt = prevState.lastLeaderHurtAt;

  // Check for new/recent self damage from a valid non-party source or unknown attacker.
  const selfHurt = snapshot.selfHurt;
  if (selfHurt && isRecent(selfHurt.timestamp, now, config.engageDurationMs)) {
    const explicitIsIgnored = selfHurt.attackerId ? ignored.has(selfHurt.attackerId) : false;
    if (!explicitIsIgnored && selfHurt.timestamp > lastSelfHurtAt) {
      lastSelfHurtAt = selfHurt.timestamp;
      engageUntil = Math.max(engageUntil, selfHurt.timestamp + config.engageDurationMs);
    }
  }

  // Also trigger/refresh ENGAGE if a nearby valid non-party player with LOS recently attacked us.
  for (const player of snapshot.players) {
    if (
      !isPlayerValidTarget(player) ||
      ignored.has(player.id) ||
      !player.hasLos ||
      player.distance > config.maxEngageDistance
    ) {
      continue;
    }
    if (
      isRecent(player.lastAttackedSelfAt, now, config.engageDurationMs) &&
      player.lastAttackedSelfAt! > lastSelfHurtAt
    ) {
      lastSelfHurtAt = player.lastAttackedSelfAt!;
      engageUntil = Math.max(engageUntil, player.lastAttackedSelfAt! + config.engageDurationMs);
    }
  }

  // Check for new/recent leader damage.
  const leaderHurt = snapshot.leaderHurt;
  if (
    snapshot.leaderId &&
    leaderHurt &&
    isRecent(leaderHurt.timestamp, now, config.assistDurationMs)
  ) {
    const explicitIsIgnored = leaderHurt.attackerId ? ignored.has(leaderHurt.attackerId) : false;
    if (!explicitIsIgnored && leaderHurt.timestamp > lastLeaderHurtAt) {
      lastLeaderHurtAt = leaderHurt.timestamp;
      assistUntil = Math.max(assistUntil, leaderHurt.timestamp + config.assistDurationMs);
    }
  }

  for (const player of snapshot.players) {
    if (
      !isPlayerValidTarget(player) ||
      ignored.has(player.id) ||
      player.distance > config.maxAssistDistance ||
      (config.requireLosForAssist && !player.hasLos)
    ) {
      continue;
    }
    if (
      snapshot.leaderId &&
      isRecent(player.lastAttackedLeaderAt, now, config.assistDurationMs) &&
      player.lastAttackedLeaderAt! > lastLeaderHurtAt
    ) {
      lastLeaderHurtAt = player.lastAttackedLeaderAt!;
      assistUntil = Math.max(assistUntil, player.lastAttackedLeaderAt! + config.assistDurationMs);
    }
  }

  // 1. Retaliation (ENGAGE) takes priority when active.
  if (now <= engageUntil) {
    const { target, switched, keptByHysteresis } = resolveEngageTarget(
      snapshot,
      ignored,
      prevState,
      config,
    );
    if (target) {
      const targetId = target.player.id;
      const targetLockedAt =
        prevState.targetId === targetId && prevState.targetLockedAt > 0
          ? prevState.targetLockedAt
          : now;
      const targetLastLosAt = target.player.hasLos
        ? now
        : prevState.targetId === targetId
          ? prevState.targetLastLosAt
          : 0;
      const reason = keptByHysteresis
        ? "engage_retaliation_hysteresis_hold"
        : switched
          ? "engage_retaliation_target_switched"
          : "engage_retaliation_recent_damage";

      return {
        decision: { state: "ENGAGE", targetId, reason },
        nextState: {
          state: "ENGAGE",
          targetId,
          targetLockedAt,
          targetLastLosAt,
          engageUntil,
          assistUntil,
          lastSelfHurtAt,
          lastLeaderHurtAt,
        },
      };
    }
  }

  // 2. Leader assistance (ASSIST) when leader was recently attacked.
  if (snapshot.leaderId && now <= assistUntil) {
    const { target, switched, keptByHysteresis } = resolveAssistTarget(
      snapshot,
      ignored,
      prevState,
      config,
    );
    if (target) {
      const targetId = target.player.id;
      const targetLockedAt =
        prevState.targetId === targetId && prevState.targetLockedAt > 0
          ? prevState.targetLockedAt
          : now;
      const targetLastLosAt = target.player.hasLos
        ? now
        : prevState.targetId === targetId
          ? prevState.targetLastLosAt
          : 0;
      const reason = keptByHysteresis
        ? "assist_leader_hysteresis_hold"
        : switched
          ? "assist_leader_target_switched"
          : "assist_leader_under_attack";

      return {
        decision: { state: "ASSIST", targetId, reason },
        nextState: {
          state: "ASSIST",
          targetId,
          targetLockedAt,
          targetLastLosAt,
          engageUntil,
          assistUntil,
          lastSelfHurtAt,
          lastLeaderHurtAt,
        },
      };
    }
  }

  // 3. No active threat or valid target -> IDLE.
  const idleReason =
    now <= engageUntil || (snapshot.leaderId && now <= assistUntil)
      ? "no_valid_hostile_target"
      : "no_recent_threat";

  return {
    decision: {
      state: "IDLE",
      targetId: null,
      reason: idleReason,
    },
    nextState: {
      state: "IDLE",
      targetId: null,
      targetLockedAt: 0,
      targetLastLosAt: 0,
      engageUntil: now <= engageUntil ? engageUntil : 0,
      assistUntil: now <= assistUntil ? assistUntil : 0,
      lastSelfHurtAt,
      lastLeaderHurtAt,
    },
  };
}

/**
 * Stateful controller wrapping evaluateAssist for tick-by-tick usage.
 */
export class AssistController {
  private state: AssistInternalState = createInitialAssistState();
  private readonly config: Partial<AssistConfig>;

  constructor(config: Partial<AssistConfig> = {}) {
    this.config = config;
  }

  update(snapshot: PerceptionSnapshot): AssistDecision {
    const result = evaluateAssist(snapshot, this.state, this.config);
    this.state = result.nextState;
    return result.decision;
  }

  getState(): Readonly<AssistInternalState> {
    return this.state;
  }

  reset(): void {
    this.state = createInitialAssistState();
  }
}
