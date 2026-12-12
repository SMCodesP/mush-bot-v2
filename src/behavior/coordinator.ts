/**
 * Coordenador puro de squad sobre `SquadState` + `assignSurroundSlots`.
 *
 * Responsabilidades:
 * - Seleção e rastreamento de alvo primário a partir de `PerceptionSnapshot`.
 * - Limite de foco de no máximo 3 atacantes por alvo (configurável).
 * - Atribuição de slots de cerco consistentes entre ticks via `previousSlots` + `stickyBonus`.
 * - Modo `regroup` (manual ou por dispersão), limpando alvo e slots.
 * - Detecção de morte, reposição automática da reserva e fallback de liderança.
 */

import {
  assignSurroundSlots,
  type AssignmentOptions,
  type SlotAssignment,
  type SurroundBot,
  type SurroundTarget,
} from "../pvp/surround.ts";
import type {
  AttackerInfo,
  NearbyPlayer,
  PerceptionSnapshot,
} from "./perception.ts";
import {
  aliveMemberIds,
  createSquadState,
  reduceSquad,
  type MemberId,
  type PrimaryTargetState,
  type SiegeSlotState,
  type SquadConfig,
  type SquadEvent,
  type SquadState,
  type TargetId,
  type Vec3,
} from "./squad.ts";

export const DEFAULT_MAX_ATTACKERS_PER_TARGET = 3;
export const DEFAULT_STICKY_BONUS = 0.5;

export interface CoordinateOptions {
  /** Máximo de atacantes focando o mesmo alvo primário (padrão: 3). */
  readonly maxAttackersPerTarget?: number;
  /** Bônus de histerese para manter o mesmo slot entre ticks (padrão: 0.5). */
  readonly stickyBonus?: number;
  /** Opções repassadas a `assignSurroundSlots`. */
  readonly surround?: AssignmentOptions;
  /**
   * Alvo preferido explicitamente:
   * - `string`: força troca/seleção desse alvo;
   * - `null`: limpa o alvo atual;
   * - `undefined`: seleção automática/manutenção do alvo atual.
   */
  readonly preferredTargetId?: TargetId | null;
  /** Se true, limpa o alvo atual caso ele não apareça em `snapshot.nearbyPlayers`. */
  readonly dropTargetIfMissing?: boolean;
  /** Posições conhecidas por membro (complementam/sobrescrevem `snapshot`). */
  readonly memberPositions?: Readonly<Record<MemberId, Vec3>>;
  /** Membros reportados como mortos neste tick. */
  readonly deadMemberIds?: readonly MemberId[];
  /**
   * Controle explícito de regroup:
   * - `true`: entra em modo regroup;
   * - `false`: sai do modo regroup;
   * - `undefined`: mantém estado atual (ou aciona por `regroupMaxSpread`).
   */
  readonly regroup?: boolean;
  readonly regroupReason?: string;
  readonly regroupPosition?: Vec3 | null;
  readonly regroupBy?: MemberId;
  /** Se definido, aciona regroup quando algum membro vivo excede esta distância do líder. */
  readonly regroupMaxSpread?: number;
}

export interface ApplyTargetOptions {
  readonly position?: Vec3 | null;
  readonly threat?: number;
  readonly by?: MemberId;
  readonly at?: number;
  readonly memberPositions?: Readonly<Record<MemberId, Vec3>>;
}

export interface CoordinateResult {
  readonly state: SquadState;
  readonly events: readonly SquadEvent[];
  readonly desiredTarget: PrimaryTargetState | null;
  readonly leaderId: MemberId | null;
  readonly leaderChanged: boolean;
  readonly focusMemberIds: readonly MemberId[];
  readonly reserveMemberIds: readonly MemberId[];
  readonly assignments: readonly SlotAssignment[];
  readonly unassignedBotIds: readonly MemberId[];
  readonly rallyPosition: Vec3 | null;
  slotFor(botId: MemberId): SlotAssignment | null;
}

interface BotKinematics {
  readonly position: Vec3;
  readonly velocity?: Vec3;
}

function toPlainVec3(v: { readonly x: number; readonly y: number; readonly z: number }): Vec3 {
  return { x: v.x, y: v.y, z: v.z };
}

function distanceXZ(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return Math.hypot(dx, dz);
}

function sameVec3(a: Vec3 | null, b: Vec3 | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function collectBotKinematics(
  snapshot: PerceptionSnapshot,
  memberPositions?: Readonly<Record<MemberId, Vec3>>,
): Map<MemberId, BotKinematics> {
  const map = new Map<MemberId, BotKinematics>();

  map.set(snapshot.self.username, {
    position: toPlainVec3(snapshot.self.position),
    velocity: toPlainVec3(snapshot.self.velocity),
  });

  if (snapshot.leader) {
    map.set(snapshot.leader.username, {
      position: toPlainVec3(snapshot.leader.position),
      velocity: toPlainVec3(snapshot.leader.velocity),
    });
  }

  for (const member of snapshot.party) {
    if (member.player) {
      map.set(member.username, {
        position: toPlainVec3(member.player.position),
        velocity: toPlainVec3(member.player.velocity),
      });
    }
  }

  for (const player of snapshot.nearbyPlayers) {
    if ((player.isParty || player.isLeader) && !map.has(player.username)) {
      map.set(player.username, {
        position: toPlainVec3(player.position),
        velocity: toPlainVec3(player.velocity),
      });
    }
  }

  if (memberPositions) {
    for (const [id, pos] of Object.entries(memberPositions)) {
      const existing = map.get(id);
      map.set(id, {
        position: toPlainVec3(pos),
        velocity: existing?.velocity,
      });
    }
  }

  return map;
}

function nextAliveLeader(state: SquadState): MemberId | null {
  for (const memberId of state.memberOrder) {
    if (state.members[memberId]?.alive === true) {
      return memberId;
    }
  }
  return null;
}

function isSquadMember(state: SquadState, username: string): boolean {
  return Object.hasOwn(state.members, username);
}

function scoreHostileCandidate(
  candidate: NearbyPlayer,
  snapshot: PerceptionSnapshot,
  state: SquadState,
  attackersByName: ReadonlyMap<string, AttackerInfo>,
): number {
  let score = 100 / (1 + Math.max(0, candidate.distance));
  if (candidate.hasLineOfSight) score += 15;
  if (candidate.lookingAtMe) score += 10;

  const attacker = attackersByName.get(candidate.username);
  if (attacker) {
    score += attacker.totalDamage * 5 + attacker.hitCount * 4;
  }

  const leaderAttackerId =
    state.leaderId !== null ? state.members[state.leaderId]?.lastAttackerId : null;
  if (leaderAttackerId === candidate.username) {
    score += 30;
  }

  if (snapshot.lastDamage?.attackerUsername === candidate.username) {
    score += 25;
  }

  return score;
}

function selectPrimaryCandidate(
  snapshot: PerceptionSnapshot,
  state: SquadState,
): { readonly player: NearbyPlayer; readonly score: number } | null {
  const attackersByName = new Map<string, AttackerInfo>();
  for (const attacker of snapshot.attackers) {
    if (attacker.username) {
      attackersByName.set(attacker.username, attacker);
    }
  }

  let best: { readonly player: NearbyPlayer; readonly score: number } | null = null;

  for (const player of snapshot.nearbyPlayers) {
    if (
      !player.isHostile ||
      player.isParty ||
      player.isLeader ||
      player.username === snapshot.self.username ||
      isSquadMember(state, player.username)
    ) {
      continue;
    }

    const score = scoreHostileCandidate(player, snapshot, state, attackersByName);
    if (
      best === null ||
      score > best.score ||
      (score === best.score && player.username.localeCompare(best.player.username) < 0)
    ) {
      best = { player, score };
    }
  }

  return best;
}

function selectFocusMembers(
  alive: readonly MemberId[],
  state: SquadState,
  maxAttackers: number,
  targetPos: Vec3 | null,
  kinematics: ReadonlyMap<MemberId, BotKinematics>,
): readonly MemberId[] {
  const aliveSet = new Set(alive);
  const slotByMember = new Map<MemberId, number>();
  for (const slot of state.siege.slots) {
    if (slot.memberId !== null) {
      slotByMember.set(slot.memberId, slot.index);
    }
  }

  const orderIndex = new Map<MemberId, number>();
  state.memberOrder.forEach((id, idx) => orderIndex.set(id, idx));

  // Mantém membros já em foco que continuam vivos para evitar troca de alvos/slots.
  const preserved = state.focus.memberIds.filter((id) => aliveSet.has(id));
  if (preserved.length >= maxAttackers) {
    return [...preserved]
      .sort((a, b) => {
        const aHasSlot = slotByMember.has(a) ? 0 : 1;
        const bHasSlot = slotByMember.has(b) ? 0 : 1;
        if (aHasSlot !== bHasSlot) return aHasSlot - bHasSlot;
        return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
      })
      .slice(0, maxAttackers);
  }

  const chosen = [...preserved];
  const chosenSet = new Set(chosen);
  const remaining = alive.filter((id) => !chosenSet.has(id));

  remaining.sort((a, b) => {
    if (targetPos !== null) {
      const posA = kinematics.get(a)?.position;
      const posB = kinematics.get(b)?.position;
      if (posA && posB) {
        const distDiff = distanceXZ(posA, targetPos) - distanceXZ(posB, targetPos);
        if (Math.abs(distDiff) > 1e-6) return distDiff;
      } else if (posA || posB) {
        return posA ? -1 : 1;
      }
    }
    return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
  });

  for (const candidate of remaining) {
    if (chosen.length >= maxAttackers) break;
    chosen.push(candidate);
  }

  return chosen;
}

function buildCoordinateResult(
  state: SquadState,
  events: readonly SquadEvent[],
  leaderChanged: boolean,
  focusMemberIds: readonly MemberId[],
  reserveMemberIds: readonly MemberId[],
  assignments: readonly SlotAssignment[],
  unassignedBotIds: readonly MemberId[],
  rallyPosition: Vec3 | null,
): CoordinateResult {
  const assignmentByBot = new Map<MemberId, SlotAssignment>();
  for (const assignment of assignments) {
    assignmentByBot.set(assignment.botId, assignment);
  }

  return {
    state,
    events,
    desiredTarget: state.target,
    leaderId: state.leaderId,
    leaderChanged,
    focusMemberIds,
    reserveMemberIds,
    assignments,
    unassignedBotIds,
    rallyPosition,
    slotFor(botId: MemberId): SlotAssignment | null {
      return assignmentByBot.get(botId) ?? null;
    },
  };
}

/**
 * Função pura de coordenação tática de squad por tick.
 *
 * Não muta `state` nem `snapshot`. Emite eventos de `SquadState` e calcula
 * atribuições de cerco consistentes para até `maxAttackersPerTarget` atacantes.
 */
export function coordinate(
  snapshot: PerceptionSnapshot,
  state: SquadState,
  options: CoordinateOptions = {},
): CoordinateResult {
  const now = snapshot.timestamp;
  const maxAttackers = Math.max(
    1,
    Math.floor(options.maxAttackersPerTarget ?? DEFAULT_MAX_ATTACKERS_PER_TARGET),
  );
  const stickyBonus =
    options.stickyBonus ?? options.surround?.stickyBonus ?? DEFAULT_STICKY_BONUS;

  const events: SquadEvent[] = [];
  let nextState = state;

  const pushAndApply = (event: SquadEvent): void => {
    const updated = reduceSquad(nextState, event);
    if (updated !== nextState) {
      events.push(event);
      nextState = updated;
    }
  };

  // 1. Mortes detectadas no snapshot ou informadas via options.
  const deadIds = new Set<MemberId>(options.deadMemberIds ?? []);
  if (snapshot.health <= 0) {
    deadIds.add(snapshot.self.username);
  }
  for (const deadId of deadIds) {
    if (nextState.members[deadId]?.alive === true) {
      pushAndApply({ type: "member_died", memberId: deadId, at: now });
    }
  }

  // Fallback de liderança caso o líder atual esteja morto ou nulo.
  if (
    nextState.leaderId === null ||
    nextState.members[nextState.leaderId]?.alive !== true
  ) {
    const fallbackLeader = nextAliveLeader(nextState);
    if (fallbackLeader !== nextState.leaderId) {
      nextState = { ...nextState, leaderId: fallbackLeader };
    }
  }
  const leaderChanged = nextState.leaderId !== state.leaderId;

  const alive = aliveMemberIds(nextState);
  if (alive.length === 0) {
    if (nextState.target !== null) {
      pushAndApply({ type: "target_set", targetId: null, at: now });
    }
    return buildCoordinateResult(
      nextState,
      events,
      leaderChanged,
      [],
      [],
      [],
      [],
      null,
    );
  }

  const kinematics = collectBotKinematics(snapshot, options.memberPositions);
  const leaderPos =
    nextState.leaderId !== null
      ? (kinematics.get(nextState.leaderId)?.position ?? null)
      : null;

  // 2. Regroup explícito ou por dispersão máxima.
  if (options.regroup === true) {
    if (nextState.regroup === null) {
      pushAndApply({
        type: "regroup",
        at: now,
        reason: options.regroupReason ?? "manual",
        position: options.regroupPosition ?? leaderPos ?? toPlainVec3(snapshot.self.position),
        by: options.regroupBy ?? nextState.leaderId ?? undefined,
      });
    }
  } else if (options.regroup === false && nextState.regroup !== null) {
    nextState = { ...nextState, regroup: null };
  } else if (
    options.regroupMaxSpread !== undefined &&
    nextState.regroup === null &&
    leaderPos !== null
  ) {
    let maxSpread = 0;
    for (const memberId of alive) {
      const pos = kinematics.get(memberId)?.position;
      if (pos) {
        maxSpread = Math.max(maxSpread, distanceXZ(pos, leaderPos));
      }
    }
    if (maxSpread > options.regroupMaxSpread) {
      pushAndApply({
        type: "regroup",
        at: now,
        reason: options.regroupReason ?? "spread",
        position: options.regroupPosition ?? leaderPos,
        by: options.regroupBy ?? nextState.leaderId ?? undefined,
      });
    }
  }

  if (nextState.regroup !== null) {
    const rallyPosition =
      options.regroupPosition ??
      nextState.regroup.rallyPosition ??
      leaderPos ??
      toPlainVec3(snapshot.self.position);
    return buildCoordinateResult(
      nextState,
      events,
      leaderChanged,
      [],
      alive,
      [],
      [],
      rallyPosition,
    );
  }

  // 3. Seleção e atualização do alvo primário.
  const nearbyByName = new Map<string, NearbyPlayer>();
  for (const player of snapshot.nearbyPlayers) {
    nearbyByName.set(player.username, player);
  }

  if (options.preferredTargetId === null) {
    if (nextState.target !== null) {
      pushAndApply({ type: "target_set", targetId: null, at: now });
    }
  } else if (options.preferredTargetId !== undefined) {
    const targetPlayer = nearbyByName.get(options.preferredTargetId);
    const nextPos = targetPlayer ? toPlainVec3(targetPlayer.position) : null;
    const needsUpdate =
      nextState.target?.id !== options.preferredTargetId ||
      (nextPos !== null && !sameVec3(nextState.target.position, nextPos));
    if (needsUpdate) {
      pushAndApply({
        type: "target_set",
        targetId: options.preferredTargetId,
        position: nextPos ?? nextState.target?.position ?? null,
        by: nextState.leaderId ?? snapshot.self.username,
        at: now,
      });
    }
  } else if (nextState.target !== null) {
    const tracked = nearbyByName.get(nextState.target.id);
    if (tracked) {
      const trackedPos = toPlainVec3(tracked.position);
      if (!sameVec3(nextState.target.position, trackedPos)) {
        pushAndApply({
          type: "target_set",
          targetId: nextState.target.id,
          position: trackedPos,
          at: now,
        });
      }
    } else if (options.dropTargetIfMissing) {
      pushAndApply({ type: "target_set", targetId: null, at: now });
    }
  }

  if (nextState.target === null && options.preferredTargetId === undefined) {
    const selected = selectPrimaryCandidate(snapshot, nextState);
    if (selected !== null) {
      pushAndApply({
        type: "target_set",
        targetId: selected.player.username,
        position: toPlainVec3(selected.player.position),
        threat: selected.score,
        by: nextState.leaderId ?? snapshot.self.username,
        at: now,
      });
    }
  }

  const activeTarget = nextState.target;
  if (activeTarget === null) {
    return buildCoordinateResult(
      nextState,
      events,
      leaderChanged,
      [],
      alive,
      [],
      [],
      null,
    );
  }

  // 4. Foco limitado a `maxAttackers` e seleção dos atacantes (com reposição).
  const focusMemberIds = selectFocusMembers(
    alive,
    nextState,
    maxAttackers,
    activeTarget.position,
    kinematics,
  );
  const focusSet = new Set(focusMemberIds);
  const reserveMemberIds = alive.filter((id) => !focusSet.has(id));

  if (!sameStringArray(nextState.focus.memberIds, focusMemberIds)) {
    nextState = {
      ...nextState,
      focus: {
        targetId: activeTarget.id,
        memberIds: focusMemberIds,
      },
    };
  }

  // 5. Atribuição de slots de cerco consistentes via `assignSurroundSlots`.
  if (activeTarget.position === null) {
    return buildCoordinateResult(
      nextState,
      events,
      leaderChanged,
      focusMemberIds,
      reserveMemberIds,
      [],
      focusMemberIds,
      null,
    );
  }

  const focusedBots: SurroundBot[] = [];
  const missingPositionBots: MemberId[] = [];
  for (const memberId of focusMemberIds) {
    const botKin = kinematics.get(memberId);
    if (botKin) {
      focusedBots.push({
        id: memberId,
        position: botKin.position,
        velocity: botKin.velocity,
      });
    } else {
      missingPositionBots.push(memberId);
    }
  }

  if (focusedBots.length === 0) {
    return buildCoordinateResult(
      nextState,
      events,
      leaderChanged,
      focusMemberIds,
      reserveMemberIds,
      [],
      focusMemberIds,
      null,
    );
  }

  const trackedTarget = nearbyByName.get(activeTarget.id);
  const surroundTarget: SurroundTarget = {
    id: activeTarget.id,
    position: activeTarget.position,
    yaw: trackedTarget?.yaw ?? 0,
    velocity: trackedTarget ? toPlainVec3(trackedTarget.velocity) : undefined,
  };

  const previousSlots: Record<string, number> = {};
  for (const slot of nextState.siege.slots) {
    if (slot.memberId !== null && focusSet.has(slot.memberId)) {
      previousSlots[slot.memberId] = slot.index;
    }
  }

  const surroundResult = assignSurroundSlots(surroundTarget, focusedBots, {
    ...options.surround,
    radius: options.surround?.radius ?? nextState.siege.radius,
    slotCount: options.surround?.slotCount ?? focusedBots.length,
    stickyBonus,
    previousSlots,
  });

  const memberBySlotIndex = new Map<number, MemberId>();
  for (const assignment of surroundResult.assignments) {
    memberBySlotIndex.set(assignment.slot.index, assignment.botId);
  }

  const updatedSlots: SiegeSlotState[] = surroundResult.slots.map((slot) => ({
    index: slot.index,
    angle: slot.relativeAngle,
    memberId: memberBySlotIndex.get(slot.index) ?? null,
  }));

  nextState = {
    ...nextState,
    siege: {
      ...nextState.siege,
      center: activeTarget.position,
      slots: updatedSlots,
    },
  };

  return buildCoordinateResult(
    nextState,
    events,
    leaderChanged,
    focusMemberIds,
    reserveMemberIds,
    surroundResult.assignments,
    [...surroundResult.unassignedBotIds, ...missingPositionBots],
    null,
  );
}

/**
 * Wrapper stateful sobre `SquadState` + `coordinate` + `assignSurroundSlots`.
 * Expõe `desiredTarget`, `slotFor(botId)` e `applyTarget(...)`.
 */
export class SquadCoordinator {
  private _state: SquadState;
  private readonly defaultOptions: CoordinateOptions;
  private _lastResult: CoordinateResult | null = null;
  private _lastSnapshot: PerceptionSnapshot | null = null;

  constructor(
    initial: SquadState | SquadConfig,
    defaultOptions: CoordinateOptions = {},
  ) {
    this._state = "members" in initial ? initial : createSquadState(initial);
    this.defaultOptions = defaultOptions;
  }

  get state(): SquadState {
    return this._state;
  }

  get leaderId(): MemberId | null {
    return this._state.leaderId;
  }

  get desiredTarget(): PrimaryTargetState | null {
    return this._state.target;
  }

  get isRegrouping(): boolean {
    return this._state.regroup !== null;
  }

  get focusMemberIds(): readonly MemberId[] {
    return this._state.focus.memberIds;
  }

  get assignments(): readonly SlotAssignment[] {
    return this._lastResult?.assignments ?? [];
  }

  slotFor(botId: MemberId): SlotAssignment | null {
    return this._lastResult?.slotFor(botId) ?? null;
  }

  update(
    snapshot: PerceptionSnapshot,
    options: CoordinateOptions = {},
  ): CoordinateResult {
    const merged: CoordinateOptions = {
      ...this.defaultOptions,
      ...options,
      surround:
        this.defaultOptions.surround || options.surround
          ? { ...this.defaultOptions.surround, ...options.surround }
          : undefined,
    };
    const result = coordinate(snapshot, this._state, merged);
    this._state = result.state;
    this._lastResult = result;
    this._lastSnapshot = snapshot;
    return result;
  }

  applyTarget(
    targetId: TargetId | null,
    options: ApplyTargetOptions = {},
  ): PrimaryTargetState | null {
    const at = options.at ?? this._lastSnapshot?.timestamp ?? 0;
    const maxAttackers = Math.max(
      1,
      Math.floor(
        this.defaultOptions.maxAttackersPerTarget ?? DEFAULT_MAX_ATTACKERS_PER_TARGET,
      ),
    );

    const updated = reduceSquad(this._state, {
      type: "target_set",
      targetId,
      position: options.position,
      threat: options.threat,
      by: options.by,
      at,
    });

    if (targetId === null || updated.target === null) {
      this._state = updated;
      this._lastResult = null;
      return null;
    }

    const cappedFocus = updated.focus.memberIds.slice(0, maxAttackers);
    this._state =
      cappedFocus.length === updated.focus.memberIds.length
        ? updated
        : {
            ...updated,
            focus: { targetId, memberIds: cappedFocus },
            siege: {
              ...updated.siege,
              slots: updated.siege.slots.map((slot) => ({
                ...slot,
                memberId:
                  slot.memberId !== null && cappedFocus.includes(slot.memberId)
                    ? slot.memberId
                    : null,
              })),
            },
          };

    if (this._lastSnapshot !== null) {
      const result = coordinate(this._lastSnapshot, this._state, {
        ...this.defaultOptions,
        preferredTargetId: targetId,
        memberPositions: options.memberPositions ?? this.defaultOptions.memberPositions,
      });
      this._state = result.state;
      this._lastResult = result;
    } else {
      this._lastResult = null;
    }

    return this._state.target;
  }

  applyEvent(event: SquadEvent): SquadState {
    this._state = reduceSquad(this._state, event);
    if (this._state.target === null) {
      this._lastResult = null;
    }
    return this._state;
  }

  regroup(options: {
    readonly reason?: string;
    readonly position?: Vec3 | null;
    readonly by?: MemberId;
    readonly at?: number;
  } = {}): SquadState {
    const at = options.at ?? this._lastSnapshot?.timestamp ?? 0;
    this._state = reduceSquad(this._state, {
      type: "regroup",
      reason: options.reason,
      position: options.position,
      by: options.by,
      at,
    });
    this._lastResult = null;
    return this._state;
  }
}
