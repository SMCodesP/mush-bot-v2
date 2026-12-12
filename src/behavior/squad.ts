/**
 * Estado compartilhado de squad — estruturas puras + reducer de eventos.
 *
 * Não há I/O, relógio, `bot` global nem rede aqui. O Hive/worker pode
 * serializar `SquadState`, publicar `SquadEvent` no bus (IPC/WS/Redis) e
 * reconstruir o estado chamando `reduceSquad` na mesma ordem nos consumidores.
 *
 * Eventos cobertos: `target_set`, `member_damaged`, `member_died`,
 * `member_heal`, `regroup`.
 *
 * Regras táticas:
 * - foco de fogo tem no máximo `MAX_FOCUS_PER_TARGET` membros por alvo;
 * - `target_set` só é aceito do líder atual (ou sem `by`, para Hive/sistema);
 * - membro morto ou em HEAL não ocupa slot nem foco;
 * - um `target_set` repetido para o mesmo alvo reassenta slots vagos
 *   (o PvP reemite após morte/HEAL, conforme DEC-26).
 */

export type MemberId = string;
export type TargetId = string;

/** DEC-18: mais de 3 atacantes por alvo desperdiça hits (i-frames). */
export const MAX_FOCUS_PER_TARGET = 3;

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SquadMemberState {
  readonly id: MemberId;
  readonly alive: boolean;
  /** Em HEAL o membro sai do cerco/foco até voltar a ficar ativo. */
  readonly healing: boolean;
  readonly health: number | null;
  readonly damageTaken: number;
  readonly lastAttackerId: TargetId | null;
  readonly lastDamagedAt: number | null;
}

export interface PrimaryTargetState {
  readonly id: TargetId;
  readonly position: Vec3 | null;
  readonly threat: number;
  readonly selectedBy: MemberId | null;
  readonly selectedAt: number;
}

/** Membros atualmente com ordem de focar o alvo primário. */
export interface FocusFireState {
  readonly targetId: TargetId | null;
  readonly memberIds: readonly MemberId[];
}

/** Slot angular no anel de cerco. `angle` é local ao alvo (0 = frente). */
export interface SiegeSlotState {
  readonly index: number;
  readonly angle: number;
  readonly memberId: MemberId | null;
}

export interface SiegeState {
  readonly radius: number;
  readonly center: Vec3 | null;
  readonly slots: readonly SiegeSlotState[];
}

export interface RegroupState {
  readonly reason: string | null;
  readonly since: number;
  readonly rallyPosition: Vec3 | null;
  readonly by: MemberId | null;
}

export interface SquadState {
  readonly id: string;
  readonly leaderId: MemberId | null;
  readonly memberOrder: readonly MemberId[];
  readonly members: Readonly<Record<MemberId, SquadMemberState>>;
  readonly target: PrimaryTargetState | null;
  readonly focus: FocusFireState;
  readonly siege: SiegeState;
  readonly regroup: RegroupState | null;
  /** Incrementa uma vez por evento aplicado; eventos ignorados não mudam. */
  readonly revision: number;
}

export interface SquadConfig {
  readonly id: string;
  readonly leaderId: MemberId;
  readonly memberIds: readonly MemberId[];
  /** Raio do anel de cerco em blocos. Padrão: 3. */
  readonly siegeRadius?: number;
  /** Quantidade de slots do anel. Padrão: número de membros. */
  readonly slotCount?: number;
}

interface BaseEvent {
  /** Timestamp monotônico do emissor (ms ou tick), obrigatório para replay. */
  readonly at: number;
}

export interface TargetSetEvent extends BaseEvent {
  readonly type: "target_set";
  readonly targetId: TargetId | null;
  /**
   * Autor do evento. Quando presente, precisa ser o líder atual; eventos sem
   * `by` são aceitos como ordem do Hive/sistema (autoridade externa).
   */
  readonly by?: MemberId;
  readonly position?: Vec3 | null;
  readonly threat?: number;
}

export interface MemberDamagedEvent extends BaseEvent {
  readonly type: "member_damaged";
  readonly memberId: MemberId;
  readonly amount: number;
  /** Vida reportada pelo emissor; se ausente, desconta `amount` da vida atual. */
  readonly health?: number;
  readonly attackerId?: TargetId | null;
}

export interface MemberDiedEvent extends BaseEvent {
  readonly type: "member_died";
  readonly memberId: MemberId;
}

export interface MemberHealEvent extends BaseEvent {
  readonly type: "member_heal";
  readonly memberId: MemberId;
  /** `true` (padrão) entra em HEAL; `false` volta a ser elegível. */
  readonly healing?: boolean;
  readonly health?: number;
}

export interface RegroupEvent extends BaseEvent {
  readonly type: "regroup";
  readonly reason?: string;
  readonly position?: Vec3 | null;
  readonly by?: MemberId;
}

export type SquadEvent =
  | TargetSetEvent
  | MemberDamagedEvent
  | MemberDiedEvent
  | MemberHealEvent
  | RegroupEvent;

const DEFAULT_SIEGE_RADIUS = 3;
const TAU = Math.PI * 2;
const EMPTY_FOCUS: FocusFireState = { targetId: null, memberIds: [] };

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} deve ser uma string não vazia`);
  }
}

function assertTimestamp(at: number, label = "at"): void {
  if (!Number.isFinite(at) || at < 0) {
    throw new RangeError(`${label} deve ser um número finito e não negativo`);
  }
}

function assertVec3(position: Vec3, label: string): void {
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    throw new RangeError(`${label} deve ter x, y e z finitos`);
  }
}

function getMember(
  state: SquadState,
  memberId: MemberId,
): SquadMemberState | undefined {
  return Object.hasOwn(state.members, memberId)
    ? state.members[memberId]
    : undefined;
}

function isActive(member: SquadMemberState | undefined): boolean {
  return member !== undefined && member.alive && !member.healing;
}

function sameMemberIds(
  a: readonly MemberId[],
  b: readonly MemberId[],
): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function selectFocusMembers(
  activeIds: readonly MemberId[],
  previous: readonly MemberId[] = [],
): readonly MemberId[] {
  const activeSet = new Set(activeIds);
  const selected: MemberId[] = [];
  const seen = new Set<MemberId>();

  const add = (memberId: MemberId): void => {
    if (selected.length >= MAX_FOCUS_PER_TARGET) return;
    if (!activeSet.has(memberId) || seen.has(memberId)) return;
    selected.push(memberId);
    seen.add(memberId);
  };

  for (const memberId of previous) add(memberId);
  for (const memberId of activeIds) add(memberId);

  return selected;
}

function reconcileFocus(
  members: Readonly<Record<MemberId, SquadMemberState>>,
  memberOrder: readonly MemberId[],
  focus: FocusFireState,
): FocusFireState {
  if (focus.targetId === null) return focus;

  const active = memberOrder.filter((memberId) => isActive(members[memberId]));
  const memberIds = selectFocusMembers(active, focus.memberIds);

  return sameMemberIds(memberIds, focus.memberIds)
    ? focus
    : { ...focus, memberIds };
}

function createSlots(count: number): readonly SiegeSlotState[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    angle: (TAU * index) / count,
    memberId: null,
  }));
}

function assignSlots(
  slots: readonly SiegeSlotState[],
  memberIds: readonly MemberId[],
): readonly SiegeSlotState[] {
  return slots.map((slot, index) => ({
    ...slot,
    memberId: memberIds[index] ?? null,
  }));
}

/**
 * Reassenta quando há slot inválido (morto/HEAL/duplicado) ou assento vago em
 * uma squad com membros ativos. Assim o `target_set` reemitido após morte/HEAL
 * (DEC-26) compacta o anel, mas uma atualização só de posição não move os bots.
 */
function needsSlotReassignment(
  slots: readonly SiegeSlotState[],
  activeIds: readonly MemberId[],
): boolean {
  const activeSet = new Set(activeIds);
  const assigned = new Set<MemberId>();
  let seenEmptySlot = false;

  for (const slot of slots) {
    if (slot.memberId === null) {
      seenEmptySlot = true;
      continue;
    }
    if (!activeSet.has(slot.memberId) || assigned.has(slot.memberId)) {
      return true;
    }
    // Buraco no meio do anel (morte/HEAL) compacta no próximo target_set.
    if (seenEmptySlot) {
      return true;
    }
    assigned.add(slot.memberId);
  }

  return assigned.size < Math.min(activeIds.length, slots.length);
}

function nextLeader(
  members: Readonly<Record<MemberId, SquadMemberState>>,
  order: readonly MemberId[],
  deadLeaderId: MemberId,
): MemberId | null {
  const start = order.indexOf(deadLeaderId);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length];
    if (members[candidate]?.alive === true) {
      return candidate;
    }
  }
  return null;
}

export function createSquadState(config: SquadConfig): SquadState {
  assertNonEmpty(config.id, "id da squad");
  if (config.memberIds.length === 0) {
    throw new Error("squad precisa de pelo menos um membro");
  }

  const seen = new Set<MemberId>();
  const entries: Array<readonly [MemberId, SquadMemberState]> = [];
  for (const memberId of config.memberIds) {
    assertNonEmpty(memberId, "id de membro");
    if (seen.has(memberId)) {
      throw new Error(`membro duplicado: ${memberId}`);
    }
    seen.add(memberId);
    entries.push([
      memberId,
      {
        id: memberId,
        alive: true,
        healing: false,
        health: null,
        damageTaken: 0,
        lastAttackerId: null,
        lastDamagedAt: null,
      },
    ]);
  }

  assertNonEmpty(config.leaderId, "id do líder");
  if (!seen.has(config.leaderId)) {
    throw new Error(`líder ${config.leaderId} não pertence à squad`);
  }

  // `Object.fromEntries` cria propriedade própria mesmo para ids como "__proto__".
  const members = Object.fromEntries(entries) as Record<MemberId, SquadMemberState>;

  const slotCount = config.slotCount ?? config.memberIds.length;
  if (!Number.isInteger(slotCount) || slotCount < 1) {
    throw new RangeError("slotCount deve ser um inteiro >= 1");
  }

  const siegeRadius = config.siegeRadius ?? DEFAULT_SIEGE_RADIUS;
  if (!Number.isFinite(siegeRadius) || siegeRadius <= 0) {
    throw new RangeError("siegeRadius deve ser um número finito > 0");
  }

  return {
    id: config.id,
    leaderId: config.leaderId,
    memberOrder: [...config.memberIds],
    members,
    target: null,
    focus: EMPTY_FOCUS,
    siege: {
      radius: siegeRadius,
      center: null,
      slots: createSlots(slotCount),
    },
    regroup: null,
    revision: 0,
  };
}

/** Membros vivos na ordem estável da squad (inclui quem está em HEAL). */
export function aliveMemberIds(state: SquadState): readonly MemberId[] {
  return state.memberOrder.filter(
    (memberId) => state.members[memberId]?.alive === true,
  );
}

/** Membros elegíveis para foco/cerco: vivos e fora de HEAL. */
export function activeMemberIds(state: SquadState): readonly MemberId[] {
  return state.memberOrder.filter((memberId) =>
    isActive(state.members[memberId]),
  );
}

function applyTargetSet(
  state: SquadState,
  event: TargetSetEvent,
): SquadState {
  assertTimestamp(event.at);

  // Autoridade: com `by` presente, só o líder atual define limpa/troca alvo.
  // Sem `by`, o evento vale como ordem do Hive/sistema.
  if (event.by !== undefined && event.by !== state.leaderId) {
    return state;
  }

  if (event.targetId !== null) {
    assertNonEmpty(event.targetId, "targetId");
  }
  if (event.position != null) {
    assertVec3(event.position, "position");
  }
  if (
    event.threat !== undefined &&
    (!Number.isFinite(event.threat) || event.threat < 0)
  ) {
    throw new RangeError("threat deve ser um número finito >= 0");
  }

  const active = activeMemberIds(state);

  if (event.targetId === null) {
    const nothingToClear =
      state.target === null &&
      state.focus.targetId === null &&
      state.focus.memberIds.length === 0 &&
      state.siege.center === null &&
      state.siege.slots.every((slot) => slot.memberId === null);
    if (nothingToClear) {
      return state;
    }

    return {
      ...state,
      target: null,
      focus: EMPTY_FOCUS,
      siege: {
        ...state.siege,
        center: null,
        slots: assignSlots(state.siege.slots, []),
      },
      revision: state.revision + 1,
    };
  }

  const existing = state.target;
  const sameTarget = existing !== null && existing.id === event.targetId;

  const target: PrimaryTargetState = sameTarget
    ? {
        ...existing,
        position:
          event.position === undefined ? existing.position : event.position,
        threat: event.threat ?? existing.threat,
        selectedBy: event.by ?? existing.selectedBy,
      }
    : {
        id: event.targetId,
        position: event.position ?? null,
        threat: event.threat ?? 0,
        selectedBy: event.by ?? null,
        selectedAt: event.at,
      };

  const previousFocus =
    sameTarget && state.focus.targetId === event.targetId
      ? state.focus.memberIds
      : [];
  const focusMemberIds = selectFocusMembers(active, previousFocus);
  const slots = needsSlotReassignment(state.siege.slots, active)
    ? assignSlots(state.siege.slots, active)
    : state.siege.slots;

  return {
    ...state,
    target,
    focus: { targetId: event.targetId, memberIds: focusMemberIds },
    siege: {
      ...state.siege,
      center: target.position,
      slots,
    },
    regroup: null,
    revision: state.revision + 1,
  };
}

function applyMemberDamaged(
  state: SquadState,
  event: MemberDamagedEvent,
): SquadState {
  assertTimestamp(event.at);
  assertNonEmpty(event.memberId, "memberId");
  if (!Number.isFinite(event.amount) || event.amount < 0) {
    throw new RangeError("amount deve ser um número finito >= 0");
  }
  if (
    event.health !== undefined &&
    (!Number.isFinite(event.health) || event.health < 0)
  ) {
    throw new RangeError("health deve ser um número finito >= 0");
  }
  if (event.attackerId != null) {
    assertNonEmpty(event.attackerId, "attackerId");
  }

  const member = getMember(state, event.memberId);
  if (member === undefined || !member.alive) {
    return state;
  }

  const health =
    event.health !== undefined
      ? event.health
      : member.health === null
        ? null
        : Math.max(0, member.health - event.amount);

  const attackerId =
    event.attackerId === undefined
      ? member.lastAttackerId
      : event.attackerId;

  const target =
    event.attackerId !== undefined &&
    event.attackerId !== null &&
    state.target?.id === event.attackerId
      ? { ...state.target, threat: state.target.threat + event.amount }
      : state.target;

  return {
    ...state,
    members: {
      ...state.members,
      [event.memberId]: {
        ...member,
        health,
        damageTaken: member.damageTaken + event.amount,
        lastAttackerId: attackerId,
        lastDamagedAt: event.at,
      },
    },
    target,
    revision: state.revision + 1,
  };
}

function applyMemberDied(
  state: SquadState,
  event: MemberDiedEvent,
): SquadState {
  assertTimestamp(event.at);
  assertNonEmpty(event.memberId, "memberId");

  const member = getMember(state, event.memberId);
  if (member === undefined || !member.alive) {
    return state;
  }

  const members: Record<MemberId, SquadMemberState> = {
    ...state.members,
    [event.memberId]: {
      ...member,
      alive: false,
      healing: false,
      health: 0,
    },
  };

  // Mantém o foco em até 3 ativos, mas o slot só é reassentado quando o PvP
  // reemite `target_set` (DEC-26).
  const focus = reconcileFocus(members, state.memberOrder, state.focus);

  const leaderId =
    state.leaderId === event.memberId
      ? nextLeader(members, state.memberOrder, event.memberId)
      : state.leaderId;

  return {
    ...state,
    leaderId,
    members,
    focus,
    siege: {
      ...state.siege,
      slots: state.siege.slots.map((slot) =>
        slot.memberId === event.memberId
          ? { ...slot, memberId: null }
          : slot,
      ),
    },
    revision: state.revision + 1,
  };
}

function applyMemberHeal(
  state: SquadState,
  event: MemberHealEvent,
): SquadState {
  assertTimestamp(event.at);
  assertNonEmpty(event.memberId, "memberId");
  if (
    event.health !== undefined &&
    (!Number.isFinite(event.health) || event.health < 0)
  ) {
    throw new RangeError("health deve ser um número finito >= 0");
  }

  const member = getMember(state, event.memberId);
  if (member === undefined || !member.alive) {
    return state;
  }

  const healing = event.healing ?? true;
  const health =
    event.health === undefined ? member.health : event.health;
  if (member.healing === healing && member.health === health) {
    return state;
  }

  const members: Record<MemberId, SquadMemberState> = {
    ...state.members,
    [event.memberId]: { ...member, healing, health },
  };

  // Em HEAL o membro sai do foco e libera o assento; os reservas preenchem o
  // foco (até 3). O assento em si é refeito no próximo `target_set` (DEC-26).
  const focus = reconcileFocus(members, state.memberOrder, state.focus);
  const slots = healing
    ? state.siege.slots.map((slot) =>
        slot.memberId === event.memberId
          ? { ...slot, memberId: null }
          : slot,
      )
    : state.siege.slots;

  return {
    ...state,
    members,
    focus,
    siege:
      slots === state.siege.slots
        ? state.siege
        : { ...state.siege, slots },
    revision: state.revision + 1,
  };
}

function applyRegroup(state: SquadState, event: RegroupEvent): SquadState {
  assertTimestamp(event.at);
  if (event.position != null) {
    assertVec3(event.position, "position");
  }

  return {
    ...state,
    target: null,
    focus: EMPTY_FOCUS,
    siege: {
      ...state.siege,
      center: null,
      slots: assignSlots(state.siege.slots, []),
    },
    regroup: {
      reason: event.reason ?? null,
      since: event.at,
      rallyPosition: event.position ?? null,
      by: event.by ?? null,
    },
    revision: state.revision + 1,
  };
}

function assertNever(value: never): never {
  throw new Error(`evento de squad desconhecido: ${JSON.stringify(value)}`);
}

/** Reducer puro: devolve um novo `SquadState` e nunca muta a entrada. */
export function reduceSquad(state: SquadState, event: SquadEvent): SquadState {
  switch (event.type) {
    case "target_set":
      return applyTargetSet(state, event);
    case "member_damaged":
      return applyMemberDamaged(state, event);
    case "member_died":
      return applyMemberDied(state, event);
    case "member_heal":
      return applyMemberHeal(state, event);
    case "regroup":
      return applyRegroup(state, event);
    default:
      return assertNever(event);
  }
}

/** Aplica um lote de eventos na ordem recebida (útil para replay do bus). */
export function applySquadEvents(
  state: SquadState,
  events: readonly SquadEvent[],
): SquadState {
  return events.reduce(reduceSquad, state);
}
