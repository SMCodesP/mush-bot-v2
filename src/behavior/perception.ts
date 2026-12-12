import { lookingAt } from "@nxg-org/mineflayer-custom-pvp/lib/calc/mathUtils";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";

const DEFAULT_MAX_PLAYER_DISTANCE = 64;
const DEFAULT_ATTACKER_MEMORY_MS = 10_000;
const DEFAULT_HURT_MERGE_WINDOW_MS = 500;
const DEFAULT_INFERRED_ATTACKER_MAX_DISTANCE = 8;
const DEFAULT_LOS_CACHE_TTL_MS = 50;
const LOS_QUANTIZE_FACTOR = 4;
const PLAYER_EYE_HEIGHT = 1.62;
const HOTBAR_START_SLOT = 36;
const HOTBAR_END_SLOT = 44;

export interface Vec3Input {
  x: number;
  y: number;
  z: number;
}

export interface PerceptionItem {
  name: string;
  count: number;
  slot: number;
}

export interface PerceptionEntity {
  id: number;
  username?: string;
  type?: string;
  position: Vec3Input;
  velocity?: Vec3Input;
  yaw?: number;
  pitch?: number;
  height?: number;
  width?: number;
  onGround?: boolean;
  heldItem?: { name: string } | null;
  equipment?: ReadonlyArray<{ name: string } | null | undefined>;
}

export interface PerceptionPlayer {
  username: string;
  uuid?: string;
  ping?: number;
  entity?: PerceptionEntity | null;
}

export interface PerceptionBlock {
  name?: string;
  boundingBox?: string;
}

export interface PerceptionBotEventListener {
  (event: "entityHurt", listener: (entity: PerceptionEntity, source?: PerceptionEntity) => void): unknown;
  (event: "death", listener: () => void): unknown;
  (event: "entityDead", listener: (entity: PerceptionEntity) => void): unknown;
  (event: "entityGone", listener: (entity: PerceptionEntity) => void): unknown;
}

export interface PerceptionBot {
  username: string;
  health: number;
  food: number;
  entity: PerceptionEntity;
  players: Record<string, PerceptionPlayer | undefined>;
  entities?: Record<string, PerceptionEntity | undefined>;
  heldItem?: { name: string } | null;
  inventory?: {
    slots: ReadonlyArray<PerceptionItem | null | undefined>;
  };
  world?: {
    raycast?: (from: Vec3, direction: Vec3, range: number) => unknown | null;
  };
  blockAt?: (point: Vec3) => PerceptionBlock | null;
  on?: PerceptionBotEventListener;
  removeListener?: PerceptionBotEventListener;
  off?: PerceptionBotEventListener;
}

export interface SelfPerception {
  username: string;
  entityId: number;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  onGround: boolean;
}

export interface InventorySummary {
  totalItems: number;
  usedSlots: number;
  soups: number;
  hotbarSoups: number;
  bowls: number;
  redMushrooms: number;
  brownMushrooms: number;
  hasWeapon: boolean;
  heldItem: string | null;
  counts: Record<string, number>;
}

export interface NearbyPlayer {
  username: string;
  entityId: number;
  position: Vec3;
  velocity: Vec3;
  speed: number;
  yaw: number;
  pitch: number;
  distance: number;
  horizontalDistance: number;
  hasLineOfSight: boolean;
  lookingAtMe: boolean;
  isLeader: boolean;
  isParty: boolean;
  isHostile: boolean;
  heldItem: string | null;
}

export interface PartyMemberPerception {
  username: string;
  online: boolean;
  inRange: boolean;
  player: NearbyPlayer | null;
}

export type DamageSource = "health_delta" | "entity_hurt" | "both";

export interface DamageEvent {
  timestamp: number;
  amount: number;
  source: DamageSource;
  attackerUsername: string | null;
  attackerEntityId: number | null;
  inferred: boolean;
}

export interface AttackerInfo {
  username: string | null;
  entityId: number;
  lastHitAt: number;
  hitCount: number;
  totalDamage: number;
  inferred: boolean;
  distance: number | null;
}

export interface DamagedAlly {
  allyUsername: string;
  allyEntityId: number;
  isLeader: boolean;
  isParty: boolean;
  attackerUsername: string | null;
  attackerEntityId: number | null;
  inferred: boolean;
  lastHitAt: number;
  hitCount: number;
}

export interface PendingHurtEvent {
  timestamp: number;
  attackerUsername: string | null;
  attackerEntityId: number | null;
}

export interface LosCacheEntry {
  timestamp: number;
  selfX: number;
  selfY: number;
  selfZ: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  hasLineOfSight: boolean;
}

export interface PerceptionState {
  previousHealth: number | null;
  lastDamage: DamageEvent | null;
  pendingHurt: PendingHurtEvent | null;
  attackers: Map<number, AttackerInfo>;
  damagedAllies: Map<number, DamagedAlly>;
  losCache: Map<number, LosCacheEntry>;
}

export interface PerceptionContext {
  leaderUsername?: string;
  partyUsernames?: readonly string[];
  maxPlayerDistance?: number;
  maxLosDistance?: number;
  losCacheTtlMs?: number;
  attackerMemoryMs?: number;
  allyDamageMemoryMs?: number;
  hurtMergeWindowMs?: number;
  inferredAttackerMaxDistance?: number;
  now?: () => number;
  hasLineOfSight?: (bot: PerceptionBot, target: PerceptionEntity) => boolean;
  state?: PerceptionState;
}

export interface PerceptionSnapshot {
  timestamp: number;
  self: SelfPerception;
  health: number;
  food: number;
  inventory: InventorySummary;
  leader: NearbyPlayer | null;
  party: PartyMemberPerception[];
  nearbyPlayers: NearbyPlayer[];
  lastDamage: DamageEvent | null;
  attackers: AttackerInfo[];
  damagedAllies: DamagedAlly[];
}

function toVec3(v: Vec3Input | undefined): Vec3 {
  if (!v) return new Vec3(0, 0, 0);
  return v instanceof Vec3 ? v.clone() : new Vec3(v.x, v.y, v.z);
}

function createEmptyState(initialHealth: number | null = null): PerceptionState {
  return {
    previousHealth: initialHealth,
    lastDamage: null,
    pendingHurt: null,
    attackers: new Map<number, AttackerInfo>(),
    damagedAllies: new Map<number, DamagedAlly>(),
    losCache: new Map<number, LosCacheEntry>(),
  };
}

function ensureState(ctx: PerceptionContext, currentHealth: number | null): PerceptionState {
  if (!ctx.state) {
    ctx.state = createEmptyState(currentHealth);
  }
  return ctx.state;
}

function getEyeHeight(entity: PerceptionEntity): number {
  if (typeof entity.height === "number" && entity.height > 0) {
    return entity.height * 0.9;
  }
  return PLAYER_EYE_HEIGHT;
}

function defaultHasLineOfSight(
  bot: PerceptionBot,
  target: PerceptionEntity,
  precomputedBotEye?: Vec3,
): boolean {
  const botEye =
    precomputedBotEye ?? toVec3(bot.entity.position).offset(0, getEyeHeight(bot.entity), 0);
  const targetEyeY = target.position.y + getEyeHeight(target);
  const dx = target.position.x - botEye.x;
  const dy = targetEyeY - botEye.y;
  const dz = target.position.z - botEye.z;
  const distance = Math.hypot(dx, dy, dz);

  if (distance <= 1e-6) return true;

  const invDist = 1 / distance;
  const dir = new Vec3(dx * invDist, dy * invDist, dz * invDist);

  if (typeof bot.world?.raycast === "function") {
    return bot.world.raycast(botEye, dir, distance) === null;
  }

  if (typeof bot.blockAt === "function") {
    const step = 0.5;
    for (let d = step; d < distance; d += step) {
      const point = botEye.plus(dir.scaled(d));
      const block = bot.blockAt(point);
      if (block && block.boundingBox !== "empty" && block.name !== "air") {
        return false;
      }
    }
    return true;
  }

  return true;
}

function toEntityAdapter(entity: PerceptionEntity, precomputedPos?: Vec3): Entity {
  return {
    position: precomputedPos ?? toVec3(entity.position),
    height: entity.height ?? 1.8,
    width: entity.width ?? 0.6,
    yaw: entity.yaw ?? 0,
    pitch: entity.pitch ?? 0,
  } as unknown as Entity;
}

function isEntityLookingAt(
  origin: PerceptionEntity,
  target: PerceptionEntity,
  maxDistance: number,
  originPos?: Vec3,
  precomputedTargetAdapter?: Entity,
): boolean {
  try {
    const originAdapter = toEntityAdapter(origin, originPos);
    const targetAdapter = precomputedTargetAdapter ?? toEntityAdapter(target);
    return lookingAt(originAdapter, targetAdapter, maxDistance);
  } catch {
    return false;
  }
}

function resolveHeldItemName(entity: PerceptionEntity): string | null {
  if (entity.heldItem?.name) return entity.heldItem.name;
  const mainHand = entity.equipment?.[0];
  return mainHand?.name ?? null;
}

function isWeaponName(name: string): boolean {
  return name.endsWith("_sword") || name.endsWith("_axe");
}

function summarizeInventory(bot: PerceptionBot): InventorySummary {
  const slots = bot.inventory?.slots ?? [];
  const counts: Record<string, number> = {};
  let totalItems = 0;
  let usedSlots = 0;
  let hotbarSoups = 0;

  for (let i = 0; i < slots.length; i++) {
    const item = slots[i];
    if (!item || !item.name || item.count <= 0) continue;

    usedSlots += 1;
    totalItems += item.count;
    counts[item.name] = (counts[item.name] ?? 0) + item.count;

    const slotIndex = typeof item.slot === "number" ? item.slot : i;
    if (
      item.name === "mushroom_stew" &&
      slotIndex >= HOTBAR_START_SLOT &&
      slotIndex <= HOTBAR_END_SLOT
    ) {
      hotbarSoups += item.count;
    }
  }

  const heldItem = bot.heldItem?.name ?? resolveHeldItemName(bot.entity);

  return {
    totalItems,
    usedSlots,
    soups: counts["mushroom_stew"] ?? 0,
    hotbarSoups,
    bowls: counts["bowl"] ?? 0,
    redMushrooms: counts["red_mushroom"] ?? 0,
    brownMushrooms: counts["brown_mushroom"] ?? 0,
    hasWeapon:
      Object.keys(counts).some(isWeaponName) ||
      (heldItem !== null && isWeaponName(heldItem)),
    heldItem,
    counts,
  };
}

function recordAttacker(
  state: PerceptionState,
  entityId: number,
  username: string | null,
  timestamp: number,
  damage: number,
  inferred: boolean,
  distance: number | null,
): void {
  const existing = state.attackers.get(entityId);
  if (existing) {
    existing.lastHitAt = timestamp;
    existing.hitCount += 1;
    existing.totalDamage += damage;
    existing.inferred = existing.inferred && inferred;
    if (username && !existing.username) existing.username = username;
    if (distance !== null) existing.distance = distance;
    return;
  }

  state.attackers.set(entityId, {
    username,
    entityId,
    lastHitAt: timestamp,
    hitCount: 1,
    totalDamage: damage,
    inferred,
    distance,
  });
}

function inferAttacker(
  nearbyPlayers: readonly NearbyPlayer[],
  maxDistance: number,
): NearbyPlayer | null {
  const candidates = nearbyPlayers.filter(
    (p) => !p.isLeader && !p.isParty && p.distance <= maxDistance,
  );
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.hasLineOfSight !== b.hasLineOfSight) return a.hasLineOfSight ? -1 : 1;
    if (a.lookingAtMe !== b.lookingAtMe) return a.lookingAtMe ? -1 : 1;
    return a.distance - b.distance;
  });

  return candidates[0] ?? null;
}

function pruneExpiredAttackers(state: PerceptionState, now: number, memoryMs: number): void {
  for (const [id, info] of state.attackers.entries()) {
    if (now - info.lastHitAt > memoryMs) {
      state.attackers.delete(id);
    }
  }
}

function pruneExpiredDamagedAllies(state: PerceptionState, now: number, memoryMs: number): void {
  for (const [id, info] of state.damagedAllies.entries()) {
    if (now - info.lastHitAt > memoryMs) {
      state.damagedAllies.delete(id);
    }
  }
}

function findUsernameByEntityId(bot: PerceptionBot, entityId: number): string | null {
  for (const key of Object.keys(bot.players)) {
    const player = bot.players[key];
    if (player?.entity?.id === entityId) {
      return player.username;
    }
  }
  return null;
}

function resolveAllyIdentity(
  ctx: PerceptionContext,
  bot: PerceptionBot,
  entity: PerceptionEntity,
): { username: string; isLeader: boolean; isParty: boolean } | null {
  const username = entity.username ?? findUsernameByEntityId(bot, entity.id);
  if (!username || username === bot.username) return null;

  const isLeader = ctx.leaderUsername !== undefined && username === ctx.leaderUsername;
  const isParty = isLeader || (ctx.partyUsernames?.includes(username) ?? false);
  if (!isLeader && !isParty) return null;

  return { username, isLeader, isParty };
}

function inferAllyAttacker(
  bot: PerceptionBot,
  allyEntity: PerceptionEntity,
  ctx: PerceptionContext,
): { entityId: number; username: string; distance: number } | null {
  const maxDist = ctx.inferredAttackerMaxDistance ?? DEFAULT_INFERRED_ATTACKER_MAX_DISTANCE;
  const allyPos = toVec3(allyEntity.position);
  const partySet = new Set(ctx.partyUsernames ?? []);
  const candidates: Array<{
    entityId: number;
    username: string;
    distance: number;
    looking: boolean;
  }> = [];

  for (const key of Object.keys(bot.players)) {
    const player = bot.players[key];
    if (!player?.entity) continue;
    if (player.username === bot.username) continue;
    if (player.username === ctx.leaderUsername || partySet.has(player.username)) continue;

    const dist = allyPos.distanceTo(toVec3(player.entity.position));
    if (dist > maxDist) continue;

    candidates.push({
      entityId: player.entity.id,
      username: player.username,
      distance: dist,
      looking: isEntityLookingAt(player.entity, allyEntity, maxDist),
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.looking !== b.looking) return a.looking ? -1 : 1;
    return a.distance - b.distance;
  });

  const best = candidates[0];
  return best ? { entityId: best.entityId, username: best.username, distance: best.distance } : null;
}

function isFriendlyEntity(
  ctx: PerceptionContext,
  bot: PerceptionBot,
  entity: PerceptionEntity,
): boolean {
  if (entity.id === bot.entity.id) return true;
  const username = entity.username ?? findUsernameByEntityId(bot, entity.id);
  if (!username) return false;
  if (username === bot.username) return true;
  if (ctx.leaderUsername !== undefined && username === ctx.leaderUsername) return true;
  return ctx.partyUsernames?.includes(username) ?? false;
}

function recordAllyHurt(
  ctx: PerceptionContext,
  bot: PerceptionBot,
  entity: PerceptionEntity,
  source: PerceptionEntity | null | undefined,
): void {
  const ally = resolveAllyIdentity(ctx, bot, entity);
  if (!ally) return;

  if (source && isFriendlyEntity(ctx, bot, source)) {
    return;
  }

  const now = ctx.now?.() ?? Date.now();
  const state = ensureState(ctx, bot.health);

  let attackerEntityId = source ? source.id : null;
  let attackerUsername = source?.username ?? null;
  let inferred = false;

  if (attackerEntityId === null) {
    const guessed = inferAllyAttacker(bot, entity, ctx);
    if (guessed) {
      attackerEntityId = guessed.entityId;
      attackerUsername = guessed.username;
      inferred = true;
    }
  }

  const existing = state.damagedAllies.get(entity.id);
  if (existing) {
    existing.allyUsername = ally.username;
    existing.isLeader = ally.isLeader;
    existing.isParty = ally.isParty;
    existing.lastHitAt = now;
    existing.hitCount += 1;
    if (attackerEntityId !== null) {
      existing.attackerEntityId = attackerEntityId;
      existing.attackerUsername = attackerUsername;
      existing.inferred = inferred;
    }
    return;
  }

  state.damagedAllies.set(entity.id, {
    allyUsername: ally.username,
    allyEntityId: entity.id,
    isLeader: ally.isLeader,
    isParty: ally.isParty,
    attackerUsername,
    attackerEntityId,
    inferred,
    lastHitAt: now,
    hitCount: 1,
  });
}

/**
 * Cria um contexto mutável de percepção com estado de dano e atacantes inicializado.
 */
export function createPerceptionContext(
  options: Omit<PerceptionContext, "state"> = {},
): PerceptionContext {
  return {
    ...options,
    state: createEmptyState(null),
  };
}

/**
 * Registra um evento `entityHurt` do Mineflayer no contexto de percepção.
 * Registra dano no próprio bot ou em aliados (líder/party), ignorando outras entidades.
 */
export function recordEntityHurt(
  ctx: PerceptionContext,
  bot: PerceptionBot,
  entity: PerceptionEntity,
  source?: PerceptionEntity | null,
): void {
  if (entity.id !== bot.entity.id) {
    recordAllyHurt(ctx, bot, entity, source);
    return;
  }

  if (source && isFriendlyEntity(ctx, bot, source)) {
    return;
  }

  const now = ctx.now?.() ?? Date.now();
  const state = ensureState(ctx, bot.health);
  const mergeWindowMs = ctx.hurtMergeWindowMs ?? DEFAULT_HURT_MERGE_WINDOW_MS;

  const attackerEntityId = source ? source.id : null;
  const attackerUsername = source?.username ?? null;

  if (
    state.lastDamage &&
    state.lastDamage.source === "health_delta" &&
    now - state.lastDamage.timestamp <= mergeWindowMs
  ) {
    state.lastDamage = {
      ...state.lastDamage,
      source: "both",
      attackerEntityId: attackerEntityId ?? state.lastDamage.attackerEntityId,
      attackerUsername: attackerUsername ?? state.lastDamage.attackerUsername,
      inferred: attackerEntityId === null ? state.lastDamage.inferred : false,
    };

    if (attackerEntityId !== null) {
      const dist = toVec3(bot.entity.position).distanceTo(toVec3(source?.position));
      recordAttacker(
        state,
        attackerEntityId,
        attackerUsername,
        now,
        state.lastDamage.amount,
        false,
        dist,
      );
    }
    return;
  }

  state.pendingHurt = {
    timestamp: now,
    attackerUsername,
    attackerEntityId,
  };

  state.lastDamage = {
    timestamp: now,
    amount: 0,
    source: "entity_hurt",
    attackerUsername,
    attackerEntityId,
    inferred: false,
  };

  if (attackerEntityId !== null && source) {
    const dist = toVec3(bot.entity.position).distanceTo(toVec3(source.position));
    recordAttacker(state, attackerEntityId, attackerUsername, now, 0, false, dist);
  }
}

/**
 * Limpa atacantes, dano recente e aliados feridos quando o bot morre.
 */
export function clearPerceptionThreatState(ctx: PerceptionContext): void {
  if (!ctx.state) return;
  ctx.state.attackers.clear();
  ctx.state.damagedAllies.clear();
  ctx.state.lastDamage = null;
  ctx.state.pendingHurt = null;
}

/**
 * Remove uma entidade morta ou despawned dos registros de ameaça e cache de LOS.
 */
export function removePerceptionEntity(
  ctx: PerceptionContext,
  entity: Pick<PerceptionEntity, "id">,
): void {
  if (!ctx.state) return;
  ctx.state.attackers.delete(entity.id);
  ctx.state.damagedAllies.delete(entity.id);
  ctx.state.losCache.delete(entity.id);
  if (ctx.state.pendingHurt?.attackerEntityId === entity.id) {
    ctx.state.pendingHurt = null;
  }
}

/**
 * Conecta listeners de `entityHurt`, `death`, `entityDead` e `entityGone` no bot
 * e retorna função de limpeza.
 */
export function attachPerceptionListeners(
  bot: PerceptionBot,
  ctx: PerceptionContext,
): () => void {
  const onEntityHurt = (entity: PerceptionEntity, source?: PerceptionEntity): void => {
    recordEntityHurt(ctx, bot, entity, source ?? null);
  };
  const onDeath = (): void => {
    clearPerceptionThreatState(ctx);
  };
  const onEntityGone = (entity: PerceptionEntity): void => {
    removePerceptionEntity(ctx, entity);
  };

  bot.on?.("entityHurt", onEntityHurt);
  bot.on?.("death", onDeath);
  bot.on?.("entityDead", onEntityGone);
  bot.on?.("entityGone", onEntityGone);

  return () => {
    const remove =
      typeof bot.removeListener === "function"
        ? bot.removeListener.bind(bot)
        : typeof bot.off === "function"
          ? bot.off.bind(bot)
          : null;

    if (!remove) return;
    remove("entityHurt", onEntityHurt);
    remove("death", onDeath);
    remove("entityDead", onEntityGone);
    remove("entityGone", onEntityGone);
  };
}

/**
 * Constrói um `PerceptionSnapshot` tipado a partir do estado atual do bot e do contexto.
 */
export function buildPerception(
  bot: PerceptionBot,
  ctx: PerceptionContext = {},
): PerceptionSnapshot {
  const now = ctx.now?.() ?? Date.now();
  const maxPlayerDistance = ctx.maxPlayerDistance ?? DEFAULT_MAX_PLAYER_DISTANCE;
  const maxPlayerDistanceSq = maxPlayerDistance * maxPlayerDistance;
  const maxLosDistance = ctx.maxLosDistance ?? maxPlayerDistance;
  const losCacheTtlMs = ctx.losCacheTtlMs ?? DEFAULT_LOS_CACHE_TTL_MS;
  const attackerMemoryMs = ctx.attackerMemoryMs ?? DEFAULT_ATTACKER_MEMORY_MS;
  const allyDamageMemoryMs = ctx.allyDamageMemoryMs ?? attackerMemoryMs;
  const hurtMergeWindowMs = ctx.hurtMergeWindowMs ?? DEFAULT_HURT_MERGE_WINDOW_MS;
  const inferredMaxDist =
    ctx.inferredAttackerMaxDistance ?? DEFAULT_INFERRED_ATTACKER_MAX_DISTANCE;
  const customLosCheck = ctx.hasLineOfSight;

  const state = ensureState(ctx, bot.health);
  if (bot.health <= 0) {
    clearPerceptionThreatState(ctx);
  }
  pruneExpiredAttackers(state, now, attackerMemoryMs);
  pruneExpiredDamagedAllies(state, now, allyDamageMemoryMs);
  if (losCacheTtlMs > 0 && state.losCache.size > 0) {
    for (const [id, entry] of state.losCache.entries()) {
      if (now - entry.timestamp >= losCacheTtlMs) {
        state.losCache.delete(id);
      }
    }
  }

  const selfPos = toVec3(bot.entity.position);
  const selfVel = toVec3(bot.entity.velocity);
  const self: SelfPerception = {
    username: bot.username,
    entityId: bot.entity.id,
    position: selfPos,
    velocity: selfVel,
    yaw: bot.entity.yaw ?? 0,
    pitch: bot.entity.pitch ?? 0,
    onGround: bot.entity.onGround ?? true,
  };

  const botEye = new Vec3(selfPos.x, selfPos.y + getEyeHeight(bot.entity), selfPos.z);
  const selfAdapter = toEntityAdapter(bot.entity, selfPos);
  const qSelfX = Math.round(selfPos.x * LOS_QUANTIZE_FACTOR);
  const qSelfY = Math.round(selfPos.y * LOS_QUANTIZE_FACTOR);
  const qSelfZ = Math.round(selfPos.z * LOS_QUANTIZE_FACTOR);

  const partySet = new Set(ctx.partyUsernames ?? []);
  const nearbyPlayers: NearbyPlayer[] = [];
  const playerMap = new Map<string, NearbyPlayer>();
  const playerById = new Map<number, NearbyPlayer>();

  for (const key in bot.players) {
    const player = bot.players[key];
    if (!player || player.username === bot.username) continue;

    const entity = player.entity;
    if (!entity) continue;

    const dx = entity.position.x - selfPos.x;
    const dy = entity.position.y - selfPos.y;
    const dz = entity.position.z - selfPos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > maxPlayerDistanceSq) continue;

    const distance = Math.sqrt(distSq);
    const horizontalDistance = Math.hypot(dx, dz);
    const pos = toVec3(entity.position);
    const vel = toVec3(entity.velocity);
    const speed = vel.norm();
    const isLeader = ctx.leaderUsername !== undefined && player.username === ctx.leaderUsername;
    const isParty = isLeader || partySet.has(player.username);

    let hasLineOfSight = false;
    if (distance <= maxLosDistance) {
      if (losCacheTtlMs > 0) {
        const qTargetX = Math.round(pos.x * LOS_QUANTIZE_FACTOR);
        const qTargetY = Math.round(pos.y * LOS_QUANTIZE_FACTOR);
        const qTargetZ = Math.round(pos.z * LOS_QUANTIZE_FACTOR);
        const cached = state.losCache.get(entity.id);

        if (
          cached &&
          now - cached.timestamp < losCacheTtlMs &&
          cached.selfX === qSelfX &&
          cached.selfY === qSelfY &&
          cached.selfZ === qSelfZ &&
          cached.targetX === qTargetX &&
          cached.targetY === qTargetY &&
          cached.targetZ === qTargetZ
        ) {
          hasLineOfSight = cached.hasLineOfSight;
        } else {
          hasLineOfSight = customLosCheck
            ? customLosCheck(bot, entity)
            : defaultHasLineOfSight(bot, entity, botEye);
          state.losCache.set(entity.id, {
            timestamp: now,
            selfX: qSelfX,
            selfY: qSelfY,
            selfZ: qSelfZ,
            targetX: qTargetX,
            targetY: qTargetY,
            targetZ: qTargetZ,
            hasLineOfSight,
          });
        }
      } else {
        hasLineOfSight = customLosCheck
          ? customLosCheck(bot, entity)
          : defaultHasLineOfSight(bot, entity, botEye);
      }
    }

    const lookingAtMe = isEntityLookingAt(entity, bot.entity, maxPlayerDistance, pos, selfAdapter);

    const entry: NearbyPlayer = {
      username: player.username,
      entityId: entity.id,
      position: pos,
      velocity: vel,
      speed,
      yaw: entity.yaw ?? 0,
      pitch: entity.pitch ?? 0,
      distance,
      horizontalDistance,
      hasLineOfSight,
      lookingAtMe,
      isLeader,
      isParty,
      isHostile: !isParty,
      heldItem: resolveHeldItemName(entity),
    };

    nearbyPlayers.push(entry);
    playerMap.set(player.username, entry);
    playerById.set(entity.id, entry);
  }

  nearbyPlayers.sort((a, b) => a.distance - b.distance);

  if (bot.health > 0 && state.previousHealth !== null && bot.health < state.previousHealth) {
    const delta = Number((state.previousHealth - bot.health).toFixed(4));
    const pending =
      state.pendingHurt && now - state.pendingHurt.timestamp <= hurtMergeWindowMs
        ? state.pendingHurt
        : null;

    if (pending) {
      state.pendingHurt = null;
      let attackerId = pending.attackerEntityId;
      let attackerName = pending.attackerUsername;
      let inferred = false;
      let attackerDist: number | null = null;

      if (attackerId === null) {
        const guessed = inferAttacker(nearbyPlayers, inferredMaxDist);
        if (guessed) {
          attackerId = guessed.entityId;
          attackerName = guessed.username;
          attackerDist = guessed.distance;
          inferred = true;
        }
      } else {
        const known = nearbyPlayers.find((p) => p.entityId === attackerId);
        attackerDist = known?.distance ?? null;
      }

      state.lastDamage = {
        timestamp: now,
        amount: delta,
        source: "both",
        attackerUsername: attackerName,
        attackerEntityId: attackerId,
        inferred,
      };

      if (attackerId !== null) {
        const existing = state.attackers.get(attackerId);
        if (existing && !inferred) {
          existing.totalDamage += delta;
          existing.lastHitAt = now;
        } else {
          recordAttacker(state, attackerId, attackerName, now, delta, inferred, attackerDist);
        }
      }
    } else {
      const guessed = inferAttacker(nearbyPlayers, inferredMaxDist);
      const attackerId = guessed?.entityId ?? null;
      const attackerName = guessed?.username ?? null;
      const inferred = guessed !== null;

      state.lastDamage = {
        timestamp: now,
        amount: delta,
        source: "health_delta",
        attackerUsername: attackerName,
        attackerEntityId: attackerId,
        inferred,
      };

      if (guessed) {
        recordAttacker(
          state,
          guessed.entityId,
          guessed.username,
          now,
          delta,
          true,
          guessed.distance,
        );
      }
    }
  }

  state.previousHealth = bot.health;

  for (const [id, attacker] of state.attackers.entries()) {
    const visible = playerById.get(id);
    if (visible) {
      attacker.distance = visible.distance;
      if (!attacker.username) attacker.username = visible.username;
    }
    const name = attacker.username;
    if (
      name &&
      (name === bot.username ||
        (ctx.leaderUsername !== undefined && name === ctx.leaderUsername) ||
        partySet.has(name))
    ) {
      state.attackers.delete(id);
    }
  }

  const leader = ctx.leaderUsername ? (playerMap.get(ctx.leaderUsername) ?? null) : null;

  const party: PartyMemberPerception[] = (ctx.partyUsernames ?? []).map((username) => {
    const visible = playerMap.get(username) ?? null;
    const online = Boolean(bot.players[username]);
    return {
      username,
      online,
      inRange: visible !== null,
      player: visible,
    };
  });

  const attackers = Array.from(state.attackers.values())
    .map((a) => ({ ...a }))
    .sort((a, b) => b.lastHitAt - a.lastHitAt);

  const damagedAllies: DamagedAlly[] = Array.from(state.damagedAllies.values())
    .map((entry) => {
      const isLeader = ctx.leaderUsername !== undefined && entry.allyUsername === ctx.leaderUsername;
      const isParty = isLeader || partySet.has(entry.allyUsername);
      return {
        ...entry,
        isLeader,
        isParty,
      };
    })
    .filter((entry) => entry.isLeader || entry.isParty)
    .sort((a, b) => b.lastHitAt - a.lastHitAt);

  return {
    timestamp: now,
    self,
    health: bot.health,
    food: bot.food,
    inventory: summarizeInventory(bot),
    leader,
    party,
    nearbyPlayers,
    lastDamage: state.lastDamage ? { ...state.lastDamage } : null,
    attackers,
    damagedAllies,
  };
}
