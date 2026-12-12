import { Vec3 } from "vec3";
import type {
  NearbyPlayer,
  PerceptionSnapshot,
} from "../../src/behavior/perception.ts";

export function player(
  overrides: Partial<NearbyPlayer> & { username: string; entityId: number },
): NearbyPlayer {
  return {
    position: new Vec3(0, 64, 3),
    velocity: new Vec3(0, 0, 0),
    speed: 0,
    yaw: 0,
    pitch: 0,
    distance: 3,
    horizontalDistance: 3,
    hasLineOfSight: true,
    lookingAtMe: false,
    isLeader: false,
    isParty: false,
    isHostile: true,
    heldItem: "diamond_sword",
    ...overrides,
  };
}

/** Hostile player placed in the world; distance is measured from the snapshot origin. */
export function enemyPlayer(
  entityId: number,
  username: string,
  position: Vec3,
  overrides: Partial<NearbyPlayer> = {},
): NearbyPlayer {
  const distance = position.distanceTo(new Vec3(0, 64, 0));
  return player({
    entityId,
    username,
    position,
    distance,
    horizontalDistance: distance,
    ...overrides,
  });
}

export function makeSnapshot(
  now: number,
  players: NearbyPlayer[],
  overrides: Partial<PerceptionSnapshot> = {},
): PerceptionSnapshot {
  return {
    timestamp: now,
    self: {
      username: "bot1",
      entityId: 1,
      position: new Vec3(0, 64, 0),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
    },
    health: 20,
    food: 20,
    inventory: {
      totalItems: 0,
      usedSlots: 0,
      soups: 0,
      hotbarSoups: 0,
      bowls: 0,
      redMushrooms: 0,
      brownMushrooms: 0,
      hasWeapon: true,
      heldItem: "diamond_sword",
      counts: {},
    },
    leader: null,
    party: [],
    nearbyPlayers: players,
    lastDamage: null,
    attackers: [],
    damagedAllies: [],
    ...overrides,
  };
}
