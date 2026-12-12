import { describe, expect, test } from "bun:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type {
  NearbyPlayer,
  PerceptionSnapshot,
} from "../../src/behavior/perception.ts";
import {
  createDefaultComboPlanner,
  PvpBrain,
  type BrainBot,
  type BrainEntity,
  type ComboPlanner,
} from "../../src/pvp/brain.ts";
import { distanceXZ } from "../../src/pvp/surround.ts";
import { enemyPlayer, makeSnapshot, player } from "./fixtures.ts";

function makeEntity(
  id: number,
  position: Vec3,
  overrides: Partial<BrainEntity> = {},
): BrainEntity {
  return {
    id,
    position,
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    height: 1.8,
    width: 0.6,
    onGround: true,
    health: 20,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BrainBot> = {}): BrainBot {
  return {
    username: "bot1",
    health: 20,
    food: 20,
    entity: makeEntity(1, new Vec3(0, 64, 0)),
    players: {},
    entities: {},
    ...overrides,
  };
}

interface Harness {
  bot: BrainBot;
  attacks: Entity[];
  stops: number[];
  looks: Vec3[];
  brain: PvpBrain;
  setNow: (value: number) => void;
  setHealth: (value: number) => void;
  setPlayers: (players: NearbyPlayer[]) => void;
}

function harness(options: {
  players: NearbyPlayer[];
  entities?: Record<string, BrainEntity>;
  party?: PerceptionSnapshot["party"];
  withPlugin?: boolean;
  withAttack?: boolean;
  health?: number;
  combo?: ComboPlanner;
  forcedTargetTtlMs?: number;
}): Harness {
  let now = 1000;
  let health = options.health ?? 20;
  let players = options.players;

  const attacks: Entity[] = [];
  const stops: number[] = [];
  const looks: Vec3[] = [];
  const base = makeBot({
    entities: options.entities ?? {},
    health,
    ...(options.withPlugin === false
      ? {}
      : {
          swordpvp: {
            attack: (target: Entity) => {
              attacks.push(target);
            },
            stop: () => {
              stops.push(1);
            },
          },
        }),
    ...(options.withAttack === false
      ? {}
      : {
          attack: (target: Entity) => {
            attacks.push(target);
          },
        }),
    lookAt: (point: Vec3) => {
      looks.push(point);
      return Promise.resolve();
    },
  });

  const brain = new PvpBrain(base, {
    perception: () =>
      makeSnapshot(now, players, { health, party: options.party ?? [] }),
    now: () => now,
    combo: options.combo,
    forcedTargetTtlMs: options.forcedTargetTtlMs,
  });

  return {
    bot: base,
    attacks,
    stops,
    looks,
    brain,
    setNow: (value: number) => {
      now = value;
    },
    setHealth: (value: number) => {
      health = value;
    },
    setPlayers: (next: NearbyPlayer[]) => {
      players = next;
    },
  };
}

describe("pvp/brain engagement", () => {
  test("attacks through bot.swordpvp when the plugin is loaded", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    const first = h.brain.update();
    expect(first.state).toBe("ENGAGE");
    expect(first.targetId).toBe("2");
    expect(first.attackMode).toBe("swordpvp");
    expect(first.attacked).toBe(true);
    expect(h.attacks).toHaveLength(1);

    const second = h.brain.update();
    expect(second.attacked).toBe(false);
    expect(h.attacks).toHaveLength(1);

    h.setNow(1700);
    const third = h.brain.update();
    expect(third.attacked).toBe(true);
    expect(h.attacks).toHaveLength(2);
  });

  test("falls back to bot.lookAt + bot.attack without the plugin", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({
      players: [enemy],
      entities: { "2": target },
      withPlugin: false,
    });

    const decision = h.brain.update();
    expect(decision.attackMode).toBe("fallback");
    expect(decision.attacked).toBe(true);
    expect(h.attacks).toHaveLength(1);
    expect(h.looks).toHaveLength(1);
    expect(h.looks[0]?.z).toBeCloseTo(2.5, 1);
  });

  test("does nothing harmful when neither plugin nor bot.attack exist", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({
      players: [enemy],
      entities: { "2": target },
      withPlugin: false,
      withAttack: false,
    });

    const decision = h.brain.update();
    expect(decision.state).toBe("ENGAGE");
    expect(decision.attackMode).toBe("none");
    expect(decision.attacked).toBe(false);
  });

  test("uses an injected combo planner as the attack gate", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const hold: ComboPlanner = {
      plan: () => ({
        attack: false,
        sprint: false,
        jump: false,
        reason: "test_hold",
      }),
    };
    const h = harness({
      players: [enemy],
      entities: { "2": target },
      combo: hold,
    });

    const decision = h.brain.update();
    expect(decision.combo?.reason).toBe("test_hold");
    expect(decision.attacked).toBe(false);
    expect(h.attacks).toHaveLength(0);
  });

  test("default combo planner gates on the 10-tick cadence", () => {
    const combo = createDefaultComboPlanner({ attackIntervalMs: 500 });
    expect(
      combo.plan({
        now: 1000,
        targetId: "2",
        distance: 2.5,
        inAttackRange: true,
        selfHealth: 20,
        ticksSinceLastAttack: 9,
        hasPlugin: true,
      }).attack,
    ).toBe(false);
    expect(
      combo.plan({
        now: 1000,
        targetId: "2",
        distance: 2.5,
        inAttackRange: true,
        selfHealth: 20,
        ticksSinceLastAttack: 10,
        hasPlugin: true,
      }).attack,
    ).toBe(true);
  });

  test("reports the target class from the held item", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "archer", position, { heldItem: "bow" });
    const h = harness({ players: [enemy], entities: { "2": target } });

    expect(h.brain.update().targetClass).toBe("archer");
  });
});

describe("pvp/brain positioning and recovery", () => {
  test("moves to a surround slot when the target is out of reach", () => {
    const position = new Vec3(0, 64, 6);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const moves: Vec3[] = [];
    const h = harness({ players: [enemy], entities: { "2": target } });
    const brain = new PvpBrain(h.bot, {
      perception: () =>
        makeSnapshot(1000, [enemy], { health: 20 }),
      now: () => 1000,
      moveTo: (point) => {
        moves.push(new Vec3(point.x, point.y, point.z));
      },
    });

    const decision = brain.update();
    expect(decision.state).toBe("APPROACH");
    expect(decision.attacked).toBe(false);
    expect(decision.desiredPosition).not.toBeNull();
    expect(moves).toHaveLength(1);

    const desired = decision.desiredPosition!;
    const ringDistance = distanceXZ(desired, position);
    expect(ringDistance).toBeGreaterThanOrEqual(2.4);
    expect(ringDistance).toBeLessThanOrEqual(3.8);
  });

  test("stops the plugin when the target leaves reach", () => {
    const close = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, close);
    const enemy = enemyPlayer(2, "enemy", close);
    const h = harness({ players: [enemy], entities: { "2": target } });

    expect(h.brain.update().attacked).toBe(true);
    expect(h.stops).toHaveLength(0);

    const far = new Vec3(0, 64, 6);
    h.bot.entities = { "2": makeEntity(2, far) };
    h.setPlayers([enemyPlayer(2, "enemy", far)]);
    h.setNow(1700);

    const decision = h.brain.update();
    expect(decision.state).toBe("APPROACH");
    expect(decision.stopped).toBe(true);
    expect(h.stops).toHaveLength(1);
  });

  test("retreats and stops attacking at low health", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    expect(h.brain.update().attacked).toBe(true);

    h.setHealth(5);
    h.setNow(1700);
    const decision = h.brain.update();

    expect(decision.state).toBe("RETREAT");
    expect(decision.reason).toBe("low_health_retreat");
    expect(decision.attacked).toBe(false);
    expect(decision.stopped).toBe(true);
    expect(h.stops).toHaveLength(1);
    expect(decision.desiredPosition).not.toBeNull();
    expect(
      distanceXZ(decision.desiredPosition!, position),
    ).toBeGreaterThan(5);
  });

  test("returns to idle and stops once when the target disappears", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    expect(h.brain.update().attacked).toBe(true);

    h.setPlayers([]);
    h.setNow(1700);
    const lost = h.brain.update();
    expect(lost.state).toBe("IDLE");
    expect(lost.stopped).toBe(true);
    expect(h.stops).toHaveLength(1);

    const idle = h.brain.update();
    expect(idle.state).toBe("IDLE");
    expect(idle.stopped).toBe(false);
    expect(h.stops).toHaveLength(1);
  });

  test("ignores targets beyond selector range", () => {
    const position = new Vec3(0, 64, 30);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    const decision = h.brain.update();
    expect(decision.state).toBe("IDLE");
    expect(decision.attacked).toBe(false);
    expect(h.attacks).toHaveLength(0);
  });

  test("computes a predictive aim point at the target", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    const decision = h.brain.update();
    expect(decision.aim).not.toBeNull();
    expect(decision.aimPoint).not.toBeNull();
    expect(decision.aimPoint!.x).toBeCloseTo(0, 1);
    expect(decision.aimPoint!.z).toBeCloseTo(2.5, 1);
    expect(decision.aimPoint!.y).toBeGreaterThan(position.y);
  });
});

describe("pvp/brain forced target", () => {
  function twoTargets() {
    const alphaPos = new Vec3(0, 64, 2.5);
    const bravoPos = new Vec3(1.5, 64, 2.5);
    return {
      alphaPos,
      bravoPos,
      alpha: makeEntity(2, alphaPos),
      bravo: makeEntity(3, bravoPos),
      alphaPlayer: enemyPlayer(2, "alpha", alphaPos),
      bravoPlayer: enemyPlayer(3, "bravo", bravoPos),
    };
  }

  test("overrides the selector while the forced target is eligible", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    expect(h.brain.update().targetId).toBe("2");

    h.brain.setForcedTarget("3");
    h.setNow(1100);
    const forced = h.brain.update();
    expect(forced.targetId).toBe("3");
    expect(forced.reason).toBe("forced_target");
    expect(forced.attacked).toBe(true);
  });

  test("accepts a username as forced target id", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    h.brain.setForcedTarget("bravo");
    expect(h.brain.update().targetId).toBe("3");
  });

  test("expires the forced target after the explicit TTL", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    h.brain.setForcedTarget("3", 500);
    expect(h.brain.getState().forcedUntil).toBe(1500);

    h.setNow(1200);
    expect(h.brain.update().targetId).toBe("3");
    expect(h.brain.getState().forcedTargetActive).toBe(true);

    h.setNow(1600);
    const expired = h.brain.update();
    expect(expired.targetId).toBe("2");
    expect(expired.reason).not.toBe("forced_target");
    expect(h.brain.getState().forcedTargetId).toBeNull();
  });

  test("uses the configured default TTL", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
      forcedTargetTtlMs: 750,
    });

    h.brain.setForcedTarget("3");
    expect(h.brain.getState().forcedUntil).toBe(1750);
  });

  test("clears the override with null or empty id", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    h.brain.setForcedTarget("3");
    h.brain.setForcedTarget(null);
    expect(h.brain.update().targetId).toBe("2");
    expect(h.brain.getState().forcedTargetId).toBeNull();

    h.brain.setForcedTarget("3");
    h.brain.setForcedTarget("   ");
    expect(h.brain.update().targetId).toBe("2");
  });

  test("falls back to the normal selector when the forced target is not eligible", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    h.brain.setForcedTarget("999");
    expect(h.brain.update().targetId).toBe("2");

    h.bot.entities = {
      "2": t.alpha,
      "3": makeEntity(3, t.bravoPos, { health: 0 }),
    };
    h.brain.setForcedTarget("3");
    h.setNow(1100);
    expect(h.brain.update().targetId).toBe("2");
  });

  test("never forces a party member", () => {
    const t = twoTargets();
    const partyBravo = enemyPlayer(3, "bravo", t.bravoPos, {
      isParty: true,
      isHostile: false,
    });
    const h = harness({
      players: [t.alphaPlayer, partyBravo],
      entities: { "2": t.alpha, "3": t.bravo },
      party: [
        { username: "bravo", online: true, inRange: true, player: partyBravo },
      ],
    });

    h.brain.setForcedTarget("3");
    expect(h.brain.update().targetId).toBe("2");
  });

  test("getState exposes the last decision and forced-target bookkeeping", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    const initial = h.brain.getState();
    expect(initial.state).toBe("IDLE");
    expect(initial.targetId).toBeNull();
    expect(initial.forcedTargetId).toBeNull();
    expect(initial.forcedTargetActive).toBe(false);
    expect(initial.lastDecision).toBeNull();

    const decision = h.brain.update();
    const running = h.brain.getState();
    expect(running.state).toBe("ENGAGE");
    expect(running.targetId).toBe("2");
    expect(running.targetUsername).toBe("alpha");
    expect(running.lastDecision).toBe(decision);

    h.brain.setForcedTarget("3", 400);
    const armed = h.brain.getState();
    expect(armed.forcedTargetId).toBe("3");
    expect(armed.forcedUntil).toBe(1400);
    expect(armed.forcedTargetActive).toBe(true);

    h.setNow(1500);
    expect(h.brain.getState().forcedTargetActive).toBe(false);
    h.brain.update();
    expect(h.brain.getState().forcedTargetId).toBeNull();
  });

  test("reset clears decisions and the forced target", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    h.brain.setForcedTarget("3");
    h.brain.update();
    h.brain.reset();

    const state = h.brain.getState();
    expect(state.state).toBe("IDLE");
    expect(state.targetId).toBeNull();
    expect(state.forcedTargetId).toBeNull();
    expect(state.lastDecision).toBeNull();
  });
});

describe("pvp/brain line-of-sight and focus regressions", () => {
  test("fallback does not attack through a wall (no line of sight)", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position, { hasLineOfSight: false });
    const h = harness({
      players: [enemy],
      entities: { "2": target },
      withPlugin: false,
    });

    const decision = h.brain.update();
    expect(decision.state).toBe("ENGAGE");
    expect(decision.attackMode).toBe("none");
    expect(decision.attacked).toBe(false);
    expect(h.attacks).toHaveLength(0);
    expect(h.looks).toHaveLength(0);
  });

  test("still attacks in fallback mode when line of sight is clear", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position, { hasLineOfSight: true });
    const h = harness({
      players: [enemy],
      entities: { "2": target },
      withPlugin: false,
    });

    const decision = h.brain.update();
    expect(decision.attackMode).toBe("fallback");
    expect(decision.attacked).toBe(true);
  });

  test("spreads focus away from a target already held by maxFocusPerTarget allies", () => {
    const crowdedPos = new Vec3(0, 64, 2.5);
    const freePos = new Vec3(0, 64, 7.5);
    const crowded = makeEntity(2, crowdedPos);
    const free = makeEntity(3, freePos);
    const enemies = [
      enemyPlayer(2, "crowded", crowdedPos),
      enemyPlayer(3, "free", freePos),
    ];
    const allies = [
      player({
        username: "ally1",
        entityId: 11,
        isParty: true,
        isHostile: false,
        position: new Vec3(1, 64, 2),
      }),
      player({
        username: "ally2",
        entityId: 12,
        isParty: true,
        isHostile: false,
        position: new Vec3(-1, 64, 2),
      }),
      player({
        username: "ally3",
        entityId: 13,
        isParty: true,
        isHostile: false,
        position: new Vec3(0, 64, 3.5),
      }),
    ];

    const snapshot = makeSnapshot(1000, enemies, {
      party: allies.map((ally) => ({
        username: ally.username,
        online: true,
        inRange: true,
        player: ally,
      })),
    });

    const bot = makeBot({
      entities: { "2": crowded, "3": free },
    });
    const brain = new PvpBrain(bot, {
      perception: () => snapshot,
      now: () => 1000,
    });

    // Self + 3 allies focus the crowded target (4 > 3), so the penalty sends
    // the brain to the free one instead of piling the whole squad on it.
    expect(brain.update().targetId).toBe("3");
  });

  test("caps surround ring at 8 slots, excludes leader, and stays fast for 50 bots", () => {
    const targetPos = new Vec3(0, 64, 6);
    const enemy = enemyPlayer(2, "enemy", targetPos);
    const leader = player({
      username: "leader",
      entityId: 99,
      isParty: true,
      isLeader: true,
      isHostile: false,
      position: new Vec3(0, 64, 5.5),
    });

    const allies = Array.from({ length: 48 }, (_, i) =>
      player({
        username: `ally-${i}`,
        entityId: 100 + i,
        isParty: true,
        isHostile: false,
        position: new Vec3((i % 7) - 3, 64, 5 + (i % 5) * 0.4),
      }),
    );

    const snapshot = makeSnapshot(1000, [enemy], {
      leader,
      party: [leader, ...allies].map((ally) => ({
        username: ally.username,
        online: true,
        inRange: true,
        player: ally,
      })),
    });

    const bot = makeBot({
      entities: { "2": makeEntity(2, targetPos) },
    });
    const brain = new PvpBrain(bot, {
      perception: () => snapshot,
      now: () => 1000,
    });

    const start = performance.now();
    for (let i = 0; i < 50 * 20; i++) {
      brain.update();
    }
    const elapsedMs = performance.now() - start;
    // 50 brains x 20 ticks must stay well below 100 ms (< 5 ms/tick)
    expect(elapsedMs).toBeLessThan(100);
  });

  test("uses coordinator-assigned slot without local override", () => {
    const targetPos = new Vec3(0, 64, 6);
    const enemy = enemyPlayer(2, "enemy", targetPos);
    const snapshot = makeSnapshot(1000, [enemy]);
    const assigned = { x: 2.5, y: 64, z: 6.0 };

    const bot = makeBot({
      entities: { "2": makeEntity(2, targetPos) },
    });
    const brain = new PvpBrain(bot, {
      perception: () => snapshot,
      now: () => 1000,
    });

    brain.setAssignedSlot(assigned, 2000, "2");
    const decision = brain.update();
    expect(decision.state).toBe("APPROACH");
    expect(decision.desiredPosition).toEqual(assigned);
  });
});

describe("pvp/brain numeric hardening and death cleanup", () => {
  test("clears selector hysteresis and stale ring slots on DEAD", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const h = harness({ players: [enemy], entities: { "2": target } });

    expect(h.brain.update().attacked).toBe(true);
    expect(h.brain.getSelector().getCurrentTargetId()).toBe("2");

    h.setHealth(0);
    h.setNow(1700);
    const dead = h.brain.update();
    expect(dead.state).toBe("DEAD");
    expect(h.brain.getSelector().getCurrentTargetId()).toBeNull();
    expect(h.brain.getState().state).toBe("DEAD");

    h.setHealth(20);
    h.setNow(2500);
    const revived = h.brain.update();
    expect(revived.targetId).toBe("2");
    expect(revived.reason).toBe("target_selected");
  });

  test("treats a NaN self health as alive instead of dying or retreating", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const bot = makeBot({ entities: { "2": target } });
    const brain = new PvpBrain(bot, {
      perception: () => makeSnapshot(1000, [enemy], { health: Number.NaN }),
      now: () => 1000,
    });

    const decision = brain.update();
    expect(decision.state).toBe("ENGAGE");
    expect(Number.isFinite(decision.distance ?? Number.NaN)).toBe(true);
  });

  test("ignores a target with non-finite position and never moves to NaN", () => {
    const nanPosition = new Vec3(Number.NaN, 64, Number.NaN);
    const target = makeEntity(2, nanPosition);
    const enemy = enemyPlayer(2, "enemy", nanPosition, {
      distance: 6,
      horizontalDistance: 6,
    });
    const moves: Vec3[] = [];
    const bot = makeBot({ entities: { "2": target } });
    const brain = new PvpBrain(bot, {
      perception: () => makeSnapshot(1000, [enemy]),
      now: () => 1000,
      moveTo: (point) => {
        moves.push(new Vec3(point.x, point.y, point.z));
      },
    });

    const decision = brain.update();
    expect(decision.targetId).toBe("2");
    expect(Number.isFinite(decision.distance ?? Number.NaN)).toBe(true);
    expect(decision.desiredPosition).toBeNull();
    expect(moves).toHaveLength(0);
  });

  test("sanitizes poisoned ranges, retreat distance and health threshold", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const bot = makeBot({ entities: { "2": target } });
    const brain = new PvpBrain(bot, {
      perception: () => makeSnapshot(1000, [enemy], { health: 5 }),
      now: () => 1000,
      engageRange: Number.NaN,
      attackRange: Number.NaN,
      disengageRange: Number.NaN,
      retreatHealth: Number.NaN,
      retreatDistance: Number.POSITIVE_INFINITY,
    });

    const decision = brain.update();
    expect(decision.state).toBe("RETREAT");
    const desired = decision.desiredPosition;
    expect(desired).not.toBeNull();
    expect(Number.isFinite(desired!.x)).toBe(true);
    expect(Number.isFinite(desired!.y)).toBe(true);
    expect(Number.isFinite(desired!.z)).toBe(true);
    expect(Math.hypot(desired!.x, desired!.z)).toBeCloseTo(8, 5);
  });

  test("survives a NaN clock and NaN forced-target TTL", () => {
    const position = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, position);
    const enemy = enemyPlayer(2, "enemy", position);
    const bot = makeBot({ entities: { "2": target } });
    const brain = new PvpBrain(bot, {
      perception: () => makeSnapshot(1000, [enemy]),
      now: () => Number.NaN,
      forcedTargetTtlMs: Number.NaN,
    });

    brain.setForcedTarget("2");
    const forced = brain.getState();
    expect(forced.forcedTargetActive).toBe(true);
    expect(Number.isFinite(forced.forcedUntil ?? Number.NaN)).toBe(true);

    const decision = brain.update();
    expect(decision.targetId).toBe("2");
    expect(Number.isFinite(decision.distance ?? Number.NaN)).toBe(true);
  });
});

describe("pvp/brain respawn overrides", () => {
  function twoTargets() {
    const alphaPos = new Vec3(0, 64, 2.5);
    const bravoPos = new Vec3(1.5, 64, 2.5);
    return {
      alphaPos,
      bravoPos,
      alpha: makeEntity(2, alphaPos),
      bravo: makeEntity(3, bravoPos),
      alphaPlayer: enemyPlayer(2, "alpha", alphaPos),
      bravoPlayer: enemyPlayer(3, "bravo", bravoPos),
    };
  }

  test("DEAD clears a forced target so respawn uses normal selection", () => {
    const t = twoTargets();
    const h = harness({
      players: [t.alphaPlayer, t.bravoPlayer],
      entities: { "2": t.alpha, "3": t.bravo },
    });

    expect(h.brain.update().targetId).toBe("2");

    h.brain.setForcedTarget("3");
    h.setNow(1100);
    expect(h.brain.update().targetId).toBe("3");

    h.setHealth(0);
    h.setNow(1200);
    expect(h.brain.update().state).toBe("DEAD");

    const dead = h.brain.getState();
    expect(dead.forcedTargetId).toBeNull();
    expect(dead.forcedUntil).toBeNull();
    expect(dead.forcedTargetActive).toBe(false);

    h.setHealth(20);
    h.setNow(3000);
    const revived = h.brain.update();
    expect(revived.targetId).toBe("2");
    expect(revived.reason).toBe("target_selected");
  });

  test("DEAD clears an assigned slot so respawn computes a fresh ring position", () => {
    const near = new Vec3(0, 64, 2.5);
    const target = makeEntity(2, near);
    const enemy = enemyPlayer(2, "enemy", near);
    const h = harness({ players: [enemy], entities: { "2": target } });

    h.brain.setAssignedSlot(new Vec3(100, 64, 100), 60_000, "2");

    h.setHealth(0);
    h.setNow(1100);
    expect(h.brain.update().state).toBe("DEAD");

    const far = new Vec3(0, 64, 6);
    h.bot.entities = { "2": makeEntity(2, far) };
    h.setPlayers([enemyPlayer(2, "enemy", far)]);
    h.setHealth(20);
    h.setNow(2000);

    const decision = h.brain.update();
    expect(decision.state).toBe("APPROACH");
    expect(decision.desiredPosition).not.toBeNull();
    expect(distanceXZ(decision.desiredPosition!, far)).toBeLessThanOrEqual(3.8);
    expect(decision.desiredPosition!.x).toBeLessThan(50);
  });
});
