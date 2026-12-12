/**
 * Adaptador entre o `PerceptionSnapshot` unificado de `perception.ts` e o
 * snapshot normalizado consumido por `evaluateAssist`/`AssistController`.
 *
 * Responsabilidades:
 * - validar `timestamp` e `health` (snapshot malformado lança `RangeError`);
 * - validar entidades (username, `entityId` e distância) e descartar as inválidas;
 * - validar LOS convertendo `hasLineOfSight` estritamente para boolean;
 * - validar party/self/leader, garantindo que nunca apareçam como alvo;
 * - traduzir `entityId` -> username para que `attackerId` case com os alvos;
 * - derivar dano no líder (`damagedAllies`) e dano no bot (`lastDamage`/`attackers`).
 */

import type {
  AttackerInfo,
  DamagedAlly,
  PerceptionSnapshot,
} from "./perception";
import type {
  AssistPerceptionSnapshot,
  HurtEvent,
  PerceivedPlayer,
} from "./assist";

export interface AssistAdaptOptions {
  /** Identidade do bot quando não deve vir do snapshot (default: `self.username`). */
  selfId?: string | null;
  /** Identidade do líder quando ele não está visível no snapshot. */
  leaderId?: string | null;
  /** Party explícita quando o snapshot não lista todos os membros. */
  partyIds?: readonly string[];
  /**
   * Se `true` (default), bot com `health <= 0` devolve snapshot vazio: morto
   * não engaja nem assiste.
   */
  requireAlive?: boolean;
}

type AttackerIndex = ReadonlyMap<number, AttackerInfo>;

function toId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function indexAttackers(attackers: readonly AttackerInfo[]): AttackerIndex {
  const byEntityId = new Map<number, AttackerInfo>();
  for (const attacker of attackers) {
    if (Number.isFinite(attacker.entityId)) {
      byEntityId.set(attacker.entityId, attacker);
    }
  }
  return byEntityId;
}

function resolveAttackerId(
  attackerEntityId: number | null,
  attackerUsername: string | null,
  nearbyUsernames: ReadonlyMap<number, string>,
  attackers: AttackerIndex,
): string | null {
  if (attackerEntityId !== null && Number.isFinite(attackerEntityId)) {
    const nearby = nearbyUsernames.get(attackerEntityId);
    if (nearby) return nearby;
    const known = toId(attackers.get(attackerEntityId)?.username);
    if (known) return known;
  }
  return toId(attackerUsername);
}

function latestLeaderDamage(
  damagedAllies: readonly DamagedAlly[],
  leaderId: string | null,
): DamagedAlly | null {
  let latest: DamagedAlly | null = null;
  for (const ally of damagedAllies) {
    if (!ally.isLeader && (leaderId === null || ally.allyUsername !== leaderId)) {
      continue;
    }
    if (!Number.isFinite(ally.lastHitAt) || ally.lastHitAt < 0) continue;
    if (!latest || ally.lastHitAt > latest.lastHitAt) {
      latest = ally;
    }
  }
  return latest;
}

/**
 * Converte o snapshot unificado de percepção para o contrato do assist.
 *
 * Jogadores sem username/entityId/distância válidos são descartados.
 * Duplicatas com o mesmo username mantêm a entidade mais próxima.
 */
export function adaptPerceptionForAssist(
  snapshot: PerceptionSnapshot,
  options: AssistAdaptOptions = {},
): AssistPerceptionSnapshot {
  if (!Number.isFinite(snapshot.timestamp) || snapshot.timestamp < 0) {
    throw new RangeError("PerceptionSnapshot.timestamp inválido");
  }
  if (!Number.isFinite(snapshot.health) || snapshot.health < 0) {
    throw new RangeError("PerceptionSnapshot.health inválido");
  }

  const now = snapshot.timestamp;
  const damagedAllies = snapshot.damagedAllies ?? [];
  const selfId =
    options.selfId !== undefined
      ? toId(options.selfId)
      : toId(snapshot.self?.username);
  const leaderId =
    options.leaderId !== undefined
      ? toId(options.leaderId)
      : toId(snapshot.leader?.username);

  const partyIds = new Set<string>();
  const memberIds =
    options.partyIds !== undefined
      ? options.partyIds
      : snapshot.party.map((member) => member.username);
  for (const memberId of memberIds) {
    const id = toId(memberId);
    if (id) partyIds.add(id);
  }

  const excluded = new Set(partyIds);
  if (selfId) excluded.add(selfId);
  if (leaderId) excluded.add(leaderId);

  if ((options.requireAlive ?? true) && snapshot.health <= 0) {
    return {
      now,
      selfId,
      leaderId,
      partyIds: [...partyIds],
      health: snapshot.health,
      players: [],
      selfHurt: null,
      leaderHurt: null,
    };
  }

  const attackers = indexAttackers(snapshot.attackers);
  const nearbyUsernames = new Map<number, string>();
  const players: PerceivedPlayer[] = [];
  const indexByUsername = new Map<string, number>();
  const leaderPosition = snapshot.leader?.position;

  for (const candidate of snapshot.nearbyPlayers) {
    const playerId = toId(candidate.username);
    if (!playerId) continue;
    if (!Number.isFinite(candidate.entityId)) continue;
    if (!Number.isFinite(candidate.distance) || candidate.distance < 0) continue;
    if (excluded.has(playerId) || candidate.isLeader || candidate.isParty) continue;

    const attacker = attackers.get(candidate.entityId);
    const rawLeaderDistance =
      leaderPosition !== undefined &&
      Number.isFinite(leaderPosition.x) &&
      Number.isFinite(leaderPosition.y) &&
      Number.isFinite(leaderPosition.z)
        ? candidate.position.distanceTo(leaderPosition)
        : undefined;
    const distanceToLeader =
      rawLeaderDistance !== undefined && Number.isFinite(rawLeaderDistance)
        ? rawLeaderDistance
        : undefined;

    const entry: PerceivedPlayer = {
      id: playerId,
      username: playerId,
      distance: candidate.distance,
      hasLos: candidate.hasLineOfSight === true,
      lookingAtSelf: candidate.lookingAtMe === true,
      ...(distanceToLeader !== undefined ? { distanceToLeader } : {}),
      ...(attacker && attacker.totalDamage > 0
        ? { damageToSelf: attacker.totalDamage }
        : {}),
      ...(attacker ? { lastAttackedSelfAt: attacker.lastHitAt } : {}),
    };

    nearbyUsernames.set(candidate.entityId, playerId);

    const existingIndex = indexByUsername.get(playerId);
    if (existingIndex === undefined) {
      indexByUsername.set(playerId, players.length);
      players.push(entry);
      continue;
    }

    const existing = players[existingIndex]!;
    if (entry.distance < existing.distance) {
      players[existingIndex] = entry;
    }
  }

  const leaderDamage = latestLeaderDamage(damagedAllies, leaderId);
  const leaderHurt: HurtEvent | null = leaderDamage
    ? {
        timestamp: leaderDamage.lastHitAt,
        attackerId: resolveAttackerId(
          leaderDamage.attackerEntityId,
          leaderDamage.attackerUsername,
          nearbyUsernames,
          attackers,
        ),
      }
    : null;

  const damage = snapshot.lastDamage;
  const selfHurt: HurtEvent | null =
    damage &&
    Number.isFinite(damage.timestamp) &&
    damage.timestamp >= 0 &&
    Number.isFinite(damage.amount) &&
    damage.amount >= 0
      ? {
          timestamp: damage.timestamp,
          attackerId: resolveAttackerId(
            damage.attackerEntityId,
            damage.attackerUsername,
            nearbyUsernames,
            attackers,
          ),
          amount: damage.amount,
        }
      : null;

  // Cada entrada de dano no líder vira `lastAttackedLeaderAt` no agressor visível.
  for (const ally of damagedAllies) {
    if (!ally.isLeader && (leaderId === null || ally.allyUsername !== leaderId)) {
      continue;
    }
    if (!Number.isFinite(ally.lastHitAt) || ally.lastHitAt < 0) continue;
    const attackerId = resolveAttackerId(
      ally.attackerEntityId,
      ally.attackerUsername,
      nearbyUsernames,
      attackers,
    );
    if (!attackerId) continue;
    const playerIndex = indexByUsername.get(attackerId);
    if (playerIndex === undefined) continue;
    const player = players[playerIndex];
    if (player && (player.lastAttackedLeaderAt ?? -Infinity) < ally.lastHitAt) {
      player.lastAttackedLeaderAt = ally.lastHitAt;
    }
  }

  return {
    now,
    selfId,
    leaderId,
    partyIds: [...partyIds],
    health: snapshot.health,
    players,
    selfHurt,
    leaderHurt,
  };
}
