import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import {
  adaptPerceptionForAssist,
  type AssistAdaptOptions,
} from "../../src/behavior/assist-adapter";
import { evaluateAssist } from "../../src/behavior/assist";
import type {
  DamageEvent,
  InventorySummary,
  NearbyPlayer,
  PartyMemberPerception,
  PerceptionSnapshot,
  SelfPerception,
} from "../../src/behavior/perception";

const EMPTY_INVENTORY: InventorySummary = {
  totalItems: 0,
  usedSlots: 0,
  soups: 0,
  hotbarSoups: 0,
  bowls: 0,
  redMushrooms: 0,
  brownMushrooms: 0,
  hasWeapon: false,
  heldItem: null,
  counts: {},
};

function makeSelf(overrides: Partial<SelfPerception> = {}): SelfPerception {
  return {
    username: "Bot01",
    entityId: 1,
    position: new Vec3(0, 64, 0),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    ...overrides,
  };
}

function makeNearby(
  overrides: Partial<NearbyPlayer> & { username: string },
): NearbyPlayer {
  return {
    entityId: 10,
    position: new Vec3(0, 64, 0),
    velocity: new Vec3(0, 0, 0),
    speed: 0,
    yaw: 0,
    pitch: 0,
    distance: 5,
    horizontalDistance: 5,
    hasLineOfSight: true,
    lookingAtMe: false,
    isLeader: false,
    isParty: false,
    isHostile: true,
    heldItem: null,
    ...overrides,
  };
}

function makeParty(
  username: string,
  overrides: Partial<PartyMemberPerception> = {},
): PartyMemberPerception {
  return { username, online: true, inRange: false, player: null, ...overrides };
}

function makePerception(
  overrides: Partial<PerceptionSnapshot> = {},
): PerceptionSnapshot {
  return {
    timestamp: 10_000,
    self: makeSelf(),
    health: 20,
    food: 20,
    inventory: EMPTY_INVENTORY,
    leader: null,
    party: [],
    nearbyPlayers: [],
    lastDamage: null,
    attackers: [],
    damagedAllies: [],
    ...overrides,
  };
}

function adapt(
  snapshot: PerceptionSnapshot,
  options: AssistAdaptOptions = {},
) {
  return adaptPerceptionForAssist(snapshot, options);
}

describe("assist-adapter", () => {
  test("maps identity, health, LOS and distance to leader from the unified snapshot", () => {
    const leader = makeNearby({
      username: "Leader",
      entityId: 2,
      position: new Vec3(3, 64, 4),
      distance: 5,
      isLeader: true,
      isParty: true,
      isHostile: false,
    });
    const nearby = makeNearby({
      username: "EnemyNear",
      entityId: 10,
      position: new Vec3(2, 64, 0),
      distance: 2,
      hasLineOfSight: true,
      lookingAtMe: true,
    });
    const noLos = makeNearby({
      username: "EnemyNoLos",
      entityId: 11,
      distance: 8,
      hasLineOfSight: false,
    });

    const result = adapt(
      makePerception({
        timestamp: 1_000,
        health: 17.5,
        leader,
        party: [makeParty("Ally")],
        nearbyPlayers: [
          makeNearby({ username: "Bot01", entityId: 1, distance: 0, isHostile: false }),
          leader,
          makeNearby({ username: "Ally", entityId: 3, distance: 3, isParty: true }),
          noLos,
          nearby,
        ],
      }),
    );

    expect(result.now).toBe(1_000);
    expect(result.selfId).toBe("Bot01");
    expect(result.leaderId).toBe("Leader");
    expect(result.partyIds).toEqual(["Ally"]);
    expect(result.health).toBe(17.5);

    expect(result.players.map((p) => p.id)).toEqual(["EnemyNoLos", "EnemyNear"]);
    const adaptedNear = result.players.find((p) => p.id === "EnemyNear")!;
    expect(adaptedNear.hasLos).toBe(true);
    expect(adaptedNear.lookingAtSelf).toBe(true);
    expect(adaptedNear.distanceToLeader).toBeCloseTo(Math.sqrt(17), 5);
    expect(result.players.find((p) => p.id === "EnemyNoLos")?.hasLos).toBe(false);
  });

  test("enriches players from attacker memory and resolves selfHurt by entity id", () => {
    const lastDamage: DamageEvent = {
      timestamp: 9_900,
      amount: 3,
      source: "both",
      attackerUsername: "Aggressor",
      attackerEntityId: 42,
      inferred: false,
    };

    const result = adapt(
      makePerception({
        lastDamage,
        attackers: [
          {
            username: "Aggressor",
            entityId: 42,
            lastHitAt: 9_900,
            hitCount: 2,
            totalDamage: 5,
            inferred: false,
            distance: 4,
          },
        ],
        nearbyPlayers: [
          makeNearby({ username: "Aggressor", entityId: 42, distance: 4 }),
        ],
      }),
    );

    expect(result.selfHurt).toEqual({
      timestamp: 9_900,
      attackerId: "Aggressor",
      amount: 3,
    });
    expect(result.players[0]?.damageToSelf).toBe(5);
    expect(result.players[0]?.lastAttackedSelfAt).toBe(9_900);
  });

  test("resolves an attacker that is only known from the attacker list", () => {
    const result = adapt(
      makePerception({
        lastDamage: {
          timestamp: 9_900,
          amount: 2,
          source: "health_delta",
          attackerUsername: null,
          attackerEntityId: 99,
          inferred: true,
        },
        attackers: [
          {
            username: "FarEnemy",
            entityId: 99,
            lastHitAt: 9_900,
            hitCount: 1,
            totalDamage: 2,
            inferred: true,
            distance: null,
          },
        ],
      }),
    );

    expect(result.selfHurt?.attackerId).toBe("FarEnemy");
  });

  test("validates health and timestamp, and keeps a dead bot from targeting", () => {
    expect(() => adapt(makePerception({ health: Number.NaN }))).toThrow(RangeError);
    expect(() => adapt(makePerception({ health: -1 }))).toThrow(RangeError);
    expect(() => adapt(makePerception({ timestamp: Number.NaN }))).toThrow(RangeError);

    const dead = adapt(
      makePerception({
        health: 0,
        lastDamage: {
          timestamp: 9_900,
          amount: 4,
          source: "both",
          attackerUsername: "Aggressor",
          attackerEntityId: 42,
          inferred: false,
        },
        nearbyPlayers: [makeNearby({ username: "Aggressor", entityId: 42 })],
      }),
    );
    expect(dead.players).toEqual([]);
    expect(dead.selfHurt).toBeNull();
    expect(dead.leaderHurt).toBeNull();

    const deadWithOverride = adapt(
      makePerception({
        health: 0,
        nearbyPlayers: [makeNearby({ username: "Aggressor", entityId: 42 })],
      }),
      { requireAlive: false },
    );
    expect(deadWithOverride.players.map((p) => p.id)).toEqual(["Aggressor"]);
  });

  test("drops malformed entities, deduplicates usernames and coerces LOS strictly", () => {
    const result = adapt(
      makePerception({
        nearbyPlayers: [
          makeNearby({ username: "", entityId: 10 }),
          makeNearby({ username: "NoEntity", entityId: Number.NaN }),
          makeNearby({ username: "NoDistance", entityId: 12, distance: Number.NaN }),
          makeNearby({ username: "NegativeDistance", entityId: 13, distance: -1 }),
          makeNearby({
            username: "Duplicate",
            entityId: 14,
            distance: 9,
          }),
          makeNearby({
            username: "Duplicate",
            entityId: 15,
            distance: 3,
            hasLineOfSight: "yes" as unknown as boolean,
          }),
        ],
      }),
    );

    expect(result.players).toHaveLength(1);
    expect(result.players[0]?.id).toBe("Duplicate");
    expect(result.players[0]?.distance).toBe(3);
    expect(result.players[0]?.hasLos).toBe(false);
  });

  test("never targets self, leader or party, including identity overrides", () => {
    const result = adapt(
      makePerception({
        nearbyPlayers: [
          makeNearby({ username: "Bot01", entityId: 1, distance: 1 }),
          makeNearby({ username: "OfflineLeader", entityId: 2, distance: 2 }),
          makeNearby({ username: "EnemyNear", entityId: 3, distance: 3 }),
          makeNearby({ username: "EnemyFar", entityId: 4, distance: 4 }),
        ],
      }),
      { partyIds: ["EnemyNear"], leaderId: "OfflineLeader" },
    );

    expect(result.leaderId).toBe("OfflineLeader");
    expect(result.partyIds).toEqual(["EnemyNear"]);
    expect(result.players.map((p) => p.id)).toEqual(["EnemyFar"]);
  });

  test("drives ENGAGE from unified lastDamage and lets it expire", () => {
    const snapshot = makePerception({
      timestamp: 10_000,
      lastDamage: {
        timestamp: 10_000,
        amount: 2,
        source: "both",
        attackerUsername: "Aggressor",
        attackerEntityId: 42,
        inferred: false,
      },
      nearbyPlayers: [
        makeNearby({ username: "Aggressor", entityId: 42, distance: 4 }),
      ],
    });

    const first = evaluateAssist(
      adapt(snapshot, { leaderId: null }),
      undefined,
      { engageDurationMs: 4_000 },
    );
    expect(first.decision.state).toBe("ENGAGE");
    expect(first.decision.targetId).toBe("Aggressor");

    const later = evaluateAssist(
      adapt(makePerception({ timestamp: 14_001 }), { leaderId: null }),
      first.nextState,
      { engageDurationMs: 4_000 },
    );
    expect(later.decision.state).toBe("IDLE");
  });

  test("drives ASSIST from leader damage recorded in damagedAllies", () => {
    const leader = makeNearby({
      username: "Leader",
      entityId: 2,
      distance: 6,
      isLeader: true,
      isParty: true,
    });
    const aggressor = makeNearby({
      username: "Aggressor",
      entityId: 42,
      distance: 14,
      lookingAtMe: false,
    });

    const adapted = adapt(
      makePerception({
        timestamp: 20_000,
        leader,
        nearbyPlayers: [leader, aggressor],
        damagedAllies: [
          {
            allyUsername: "Leader",
            allyEntityId: 2,
            isLeader: true,
            isParty: true,
            attackerUsername: "Aggressor",
            attackerEntityId: 42,
            inferred: false,
            lastHitAt: 20_000,
            hitCount: 1,
          },
        ],
      }),
    );

    expect(adapted.leaderHurt).toEqual({
      timestamp: 20_000,
      attackerId: "Aggressor",
    });
    expect(adapted.players[0]?.lastAttackedLeaderAt).toBe(20_000);

    const result = evaluateAssist(adapted);
    expect(result.decision.state).toBe("ASSIST");
    expect(result.decision.targetId).toBe("Aggressor");
  });

  test("ignores stale leader damage from non-leader allies and malformed entries", () => {
    const adapted = adapt(
      makePerception({
        leader: makeNearby({
          username: "Leader",
          entityId: 2,
          isLeader: true,
          isParty: true,
        }),
        damagedAllies: [
          {
            allyUsername: "Ally",
            allyEntityId: 3,
            isLeader: false,
            isParty: true,
            attackerUsername: "Aggressor",
            attackerEntityId: 42,
            inferred: false,
            lastHitAt: 20_000,
            hitCount: 1,
          },
          {
            allyUsername: "Leader",
            allyEntityId: 2,
            isLeader: true,
            isParty: true,
            attackerUsername: null,
            attackerEntityId: null,
            inferred: true,
            lastHitAt: Number.NaN,
            hitCount: 1,
          },
        ],
      }),
    );

    expect(adapted.leaderHurt).toBeNull();
  });
});
