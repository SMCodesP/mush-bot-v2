import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  attachPerceptionListeners,
  buildPerception,
  createPerceptionContext,
  recordEntityHurt,
  type PerceptionBot,
  type PerceptionEntity,
  type PerceptionItem,
  type PerceptionPlayer,
} from "../../src/behavior/perception";

type _BotAssignableToPerceptionBot = Bot extends PerceptionBot ? true : never;
const _assertBotCompatible: _BotAssignableToPerceptionBot = true;
void _assertBotCompatible;

class FakeBot extends EventEmitter implements PerceptionBot {
  username: string;
  health: number;
  food: number;
  entity: PerceptionEntity;
  players: Record<string, PerceptionPlayer | undefined>;
  heldItem: { name: string } | null;
  inventory: { slots: Array<PerceptionItem | null | undefined> };
  world?: { raycast?: (from: Vec3, direction: Vec3, range: number) => unknown | null };
  blockAt?: (point: Vec3) => { name?: string; boundingBox?: string } | null;

  constructor(overrides: Partial<PerceptionBot> = {}) {
    super();
    this.username = overrides.username ?? "Bot01";
    this.health = overrides.health ?? 20;
    this.food = overrides.food ?? 20;
    this.entity = overrides.entity ?? {
      id: 1,
      username: this.username,
      position: new Vec3(0, 64, 0),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      onGround: true,
    };
    this.players = overrides.players ?? {};
    this.heldItem = overrides.heldItem ?? null;
    this.inventory = {
      slots: overrides.inventory?.slots ? [...overrides.inventory.slots] : [],
    };
    this.world = overrides.world;
    this.blockAt = overrides.blockAt;
  }
}

function makePlayer(
  id: number,
  username: string,
  pos: [number, number, number],
  opts: Partial<PerceptionEntity> = {},
): PerceptionPlayer {
  return {
    username,
    entity: {
      id,
      username,
      position: new Vec3(pos[0], pos[1], pos[2]),
      velocity: opts.velocity ?? new Vec3(0, 0, 0),
      yaw: opts.yaw ?? 0,
      pitch: opts.pitch ?? 0,
      height: opts.height ?? 1.8,
      width: opts.width ?? 0.6,
      heldItem: opts.heldItem ?? null,
    },
  };
}

describe("perception", () => {
  it("builds self, health, food and summarized inventory", () => {
    const bot = new FakeBot({
      health: 18.5,
      food: 16,
      heldItem: { name: "diamond_sword" },
      inventory: {
        slots: [
          { name: "diamond_sword", count: 1, slot: 36 },
          { name: "mushroom_stew", count: 1, slot: 37 },
          { name: "mushroom_stew", count: 1, slot: 38 },
          { name: "mushroom_stew", count: 1, slot: 10 },
          { name: "bowl", count: 12, slot: 11 },
          { name: "red_mushroom", count: 16, slot: 12 },
          { name: "brown_mushroom", count: 16, slot: 13 },
          null,
        ],
      },
    });

    let now = 1000;
    const ctx = createPerceptionContext({ leaderUsername: "Leader", now: () => now });
    const snap = buildPerception(bot, ctx);

    expect(snap.timestamp).toBe(1000);
    expect(snap.self.username).toBe("Bot01");
    expect(snap.self.entityId).toBe(1);
    expect(snap.self.position.x).toBe(0);
    expect(snap.health).toBe(18.5);
    expect(snap.food).toBe(16);

    expect(snap.inventory.soups).toBe(3);
    expect(snap.inventory.hotbarSoups).toBe(2);
    expect(snap.inventory.bowls).toBe(12);
    expect(snap.inventory.redMushrooms).toBe(16);
    expect(snap.inventory.brownMushrooms).toBe(16);
    expect(snap.inventory.hasWeapon).toBe(true);
    expect(snap.inventory.heldItem).toBe("diamond_sword");
    expect(snap.inventory.usedSlots).toBe(7);
    expect(snap.inventory.totalItems).toBe(48);
    expect(snap.inventory.counts["mushroom_stew"]).toBe(3);
  });

  it("tracks leader, party and nearby players sorted by distance with speed", () => {
    const bot = new FakeBot({
      players: {
        Bot01: makePlayer(1, "Bot01", [0, 64, 0]),
        Leader: makePlayer(2, "Leader", [3, 64, 4], {
          velocity: new Vec3(0.3, 0, 0.4),
          heldItem: { name: "iron_sword" },
        }),
        AllyFar: makePlayer(3, "AllyFar", [10, 64, 0]),
        AllyOffline: { username: "AllyOffline", entity: null },
        EnemyNear: makePlayer(4, "EnemyNear", [2, 64, 0]),
        EnemyTooFar: makePlayer(5, "EnemyTooFar", [100, 64, 0]),
      },
    });

    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      partyUsernames: ["AllyFar", "AllyOffline", "MissingMate"],
      maxPlayerDistance: 50,
    });

    const snap = buildPerception(bot, ctx);

    expect(snap.nearbyPlayers.map((p) => p.username)).toEqual([
      "EnemyNear",
      "Leader",
      "AllyFar",
    ]);

    expect(snap.leader?.username).toBe("Leader");
    expect(snap.leader?.distance).toBeCloseTo(5, 5);
    expect(snap.leader?.speed).toBeCloseTo(0.5, 5);
    expect(snap.leader?.isLeader).toBe(true);
    expect(snap.leader?.isParty).toBe(true);
    expect(snap.leader?.isHostile).toBe(false);
    expect(snap.leader?.heldItem).toBe("iron_sword");

    const enemy = snap.nearbyPlayers[0];
    expect(enemy?.isHostile).toBe(true);
    expect(enemy?.distance).toBeCloseTo(2, 5);

    expect(snap.party).toHaveLength(3);
    expect(snap.party[0]?.inRange).toBe(true);
    expect(snap.party[1]?.online).toBe(true);
    expect(snap.party[1]?.inRange).toBe(false);
    expect(snap.party[2]?.online).toBe(false);
  });

  it("evaluates line of sight via world.raycast and blockAt fallback", () => {
    const botWithRaycast = new FakeBot({
      players: {
        ClearPlayer: makePlayer(2, "ClearPlayer", [5, 64, 0]),
        BlockedPlayer: makePlayer(3, "BlockedPlayer", [-5, 64, 0]),
      },
      world: {
        raycast: (_from, dir) => {
          return dir.x < 0 ? { position: new Vec3(-2, 65, 0) } : null;
        },
      },
    });

    const snap1 = buildPerception(botWithRaycast, createPerceptionContext());
    const clear1 = snap1.nearbyPlayers.find((p) => p.username === "ClearPlayer");
    const blocked1 = snap1.nearbyPlayers.find((p) => p.username === "BlockedPlayer");
    expect(clear1?.hasLineOfSight).toBe(true);
    expect(blocked1?.hasLineOfSight).toBe(false);

    const botWithBlockAt = new FakeBot({
      players: {
        BehindWall: makePlayer(4, "BehindWall", [6, 64, 0]),
      },
      blockAt: (point) => {
        if (Math.round(point.x) === 3) {
          return { name: "stone", boundingBox: "block" };
        }
        return { name: "air", boundingBox: "empty" };
      },
    });

    const snap2 = buildPerception(botWithBlockAt, createPerceptionContext());
    expect(snap2.nearbyPlayers[0]?.hasLineOfSight).toBe(false);
  });

  it("detects damage from health delta and infers closest attacker with LOS", () => {
    const bot = new FakeBot({
      health: 20,
      players: {
        Leader: makePlayer(2, "Leader", [1, 64, 0]),
        Enemy: makePlayer(3, "Enemy", [3, 64, 0]),
      },
    });

    let now = 1_000;
    const ctx = createPerceptionContext({ leaderUsername: "Leader", now: () => now });

    const initial = buildPerception(bot, ctx);
    expect(initial.lastDamage).toBeNull();
    expect(initial.attackers).toHaveLength(0);

    now = 1_500;
    bot.health = 15;
    const damaged = buildPerception(bot, ctx);

    expect(damaged.lastDamage).not.toBeNull();
    expect(damaged.lastDamage?.amount).toBe(5);
    expect(damaged.lastDamage?.source).toBe("health_delta");
    expect(damaged.lastDamage?.attackerUsername).toBe("Enemy");
    expect(damaged.lastDamage?.attackerEntityId).toBe(3);
    expect(damaged.lastDamage?.inferred).toBe(true);

    expect(damaged.attackers).toHaveLength(1);
    expect(damaged.attackers[0]?.username).toBe("Enemy");
    expect(damaged.attackers[0]?.hitCount).toBe(1);
    expect(damaged.attackers[0]?.totalDamage).toBe(5);
  });

  it("combines entityHurt event with health delta and ignores unrelated hurts or healing", () => {
    const enemy = makePlayer(9, "Aggressor", [2.5, 64, 0]);
    const bot = new FakeBot({
      health: 20,
      players: {
        Aggressor: enemy,
      },
    });

    let now = 10_000;
    const ctx = createPerceptionContext({
      now: () => now,
      attackerMemoryMs: 5_000,
    });
    const detach = attachPerceptionListeners(bot, ctx);

    buildPerception(bot, ctx);

    // Unrelated entity hurt should be ignored
    now = 10_100;
    bot.emit("entityHurt", enemy.entity!, bot.entity);
    const afterUnrelated = buildPerception(bot, ctx);
    expect(afterUnrelated.lastDamage).toBeNull();

    // Direct hit on bot + health delta
    now = 10_200;
    bot.emit("entityHurt", bot.entity, enemy.entity!);
    bot.health = 14;
    const afterHit = buildPerception(bot, ctx);

    expect(afterHit.lastDamage?.source).toBe("both");
    expect(afterHit.lastDamage?.amount).toBe(6);
    expect(afterHit.lastDamage?.attackerUsername).toBe("Aggressor");
    expect(afterHit.lastDamage?.inferred).toBe(false);
    expect(afterHit.attackers[0]?.totalDamage).toBe(6);

    // Healing should not create a new damage event
    now = 10_500;
    bot.health = 20;
    const afterHeal = buildPerception(bot, ctx);
    expect(afterHeal.lastDamage?.timestamp).toBe(10_200);

    // Expired attacker memory should clear attackers
    now = 20_000;
    const afterExpire = buildPerception(bot, ctx);
    expect(afterExpire.attackers).toHaveLength(0);

    detach();
  });

  it("tracks damagedAllies for leader and party members with TTL and coherent flags", () => {
    const leader = makePlayer(2, "Leader", [4, 64, 0]);
    const ally = makePlayer(3, "Wingman", [6, 64, 0]);
    const enemy = makePlayer(4, "Raider", [5, 64, 0]);
    const bystander = makePlayer(5, "Stranger", [20, 64, 0]);

    const bot = new FakeBot({
      players: {
        Leader: leader,
        Wingman: ally,
        Raider: enemy,
        Stranger: bystander,
      },
    });

    let now = 5_000;
    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      partyUsernames: ["Wingman"],
      allyDamageMemoryMs: 3_000,
      now: () => now,
    });
    const detach = attachPerceptionListeners(bot, ctx);

    // Non-ally hurt should not be recorded in damagedAllies
    bot.emit("entityHurt", bystander.entity!, enemy.entity!);
    expect(buildPerception(bot, ctx).damagedAllies).toHaveLength(0);

    // Leader hurt with explicit source
    now = 5_200;
    bot.emit("entityHurt", leader.entity!, enemy.entity!);

    // Party member hurt without source -> infers closest hostile near ally
    now = 5_500;
    recordEntityHurt(ctx, bot, ally.entity!, null);

    // Second hit on leader makes leader the most recently damaged ally
    now = 5_800;
    bot.emit("entityHurt", leader.entity!, enemy.entity!);

    const snap = buildPerception(bot, ctx);
    expect(snap.lastDamage).toBeNull();
    expect(snap.damagedAllies).toHaveLength(2);

    const first = snap.damagedAllies[0];
    expect(first?.allyUsername).toBe("Leader");
    expect(first?.allyEntityId).toBe(2);
    expect(first?.isLeader).toBe(true);
    expect(first?.isParty).toBe(true);
    expect(first?.attackerUsername).toBe("Raider");
    expect(first?.attackerEntityId).toBe(4);
    expect(first?.inferred).toBe(false);
    expect(first?.hitCount).toBe(2);

    const second = snap.damagedAllies[1];
    expect(second?.allyUsername).toBe("Wingman");
    expect(second?.isLeader).toBe(false);
    expect(second?.isParty).toBe(true);
    expect(second?.attackerUsername).toBe("Raider");
    expect(second?.inferred).toBe(true);
    expect(second?.hitCount).toBe(1);

    // Flags stay coherent if leader changes dynamically
    ctx.leaderUsername = "Wingman";
    ctx.partyUsernames = ["Leader", "Wingman"];
    const swapped = buildPerception(bot, ctx);
    expect(swapped.damagedAllies[0]?.isLeader).toBe(false);
    expect(swapped.damagedAllies[0]?.isParty).toBe(true);
    expect(swapped.damagedAllies[1]?.isLeader).toBe(true);
    expect(swapped.damagedAllies[1]?.isParty).toBe(true);

    // TTL expiration: Wingman (5_500) expires at 8_600 (> 3000ms), Leader (5_800) still alive
    now = 8_600;
    const partialExpire = buildPerception(bot, ctx);
    expect(partialExpire.damagedAllies.map((d) => d.allyUsername)).toEqual(["Leader"]);

    // All expire at 9_000
    now = 9_000;
    expect(buildPerception(bot, ctx).damagedAllies).toHaveLength(0);

    detach();
  });

  it("filters friendly fire from leader and party members", () => {
    const leader = makePlayer(2, "Leader", [2, 64, 0]);
    const ally = makePlayer(3, "Wingman", [3, 64, 0]);
    const enemy = makePlayer(4, "Enemy", [4, 64, 0]);

    const bot = new FakeBot({
      health: 20,
      players: {
        Leader: leader,
        Wingman: ally,
        Enemy: enemy,
      },
    });

    let now = 20_000;
    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      partyUsernames: ["Wingman"],
      now: () => now,
    });
    const detach = attachPerceptionListeners(bot, ctx);

    // Friendly fire from leader and party member onto self
    bot.emit("entityHurt", bot.entity, leader.entity!);
    bot.emit("entityHurt", bot.entity, ally.entity!);
    // Friendly fire between party members
    bot.emit("entityHurt", leader.entity!, ally.entity!);

    const snap1 = buildPerception(bot, ctx);
    expect(snap1.lastDamage).toBeNull();
    expect(snap1.attackers).toHaveLength(0);
    expect(snap1.damagedAllies).toHaveLength(0);
    expect(snap1.nearbyPlayers.find((p) => p.username === "Leader")?.isHostile).toBe(false);
    expect(snap1.nearbyPlayers.find((p) => p.username === "Wingman")?.isHostile).toBe(false);

    // Former attacker joining party is purged from attackers and marked non-hostile
    now = 20_100;
    bot.emit("entityHurt", bot.entity, enemy.entity!);
    expect(buildPerception(bot, ctx).attackers).toHaveLength(1);

    ctx.partyUsernames = ["Wingman", "Enemy"];
    const snap2 = buildPerception(bot, ctx);
    expect(snap2.attackers).toHaveLength(0);
    expect(snap2.nearbyPlayers.find((p) => p.username === "Enemy")?.isHostile).toBe(false);

    detach();
  });

  it("clears attackers on bot death, health <= 0, entityDead and entityGone", () => {
    const enemy1 = makePlayer(10, "Enemy1", [3, 64, 0]);
    const enemy2 = makePlayer(11, "Enemy2", [4, 64, 0]);
    const leader = makePlayer(12, "Leader", [2, 64, 0]);

    const bot = new FakeBot({
      health: 20,
      players: {
        Enemy1: enemy1,
        Enemy2: enemy2,
        Leader: leader,
      },
    });

    let now = 30_000;
    const ctx = createPerceptionContext({
      leaderUsername: "Leader",
      now: () => now,
    });
    const detach = attachPerceptionListeners(bot, ctx);

    bot.emit("entityHurt", bot.entity, enemy1.entity!);
    bot.emit("entityHurt", bot.entity, enemy2.entity!);
    bot.emit("entityHurt", leader.entity!, enemy1.entity!);
    expect(buildPerception(bot, ctx).attackers).toHaveLength(2);
    expect(buildPerception(bot, ctx).damagedAllies).toHaveLength(1);

    // entityDead removes only the dead attacker
    bot.emit("entityDead", enemy1.entity!);
    const afterEnemy1Dead = buildPerception(bot, ctx);
    expect(afterEnemy1Dead.attackers.map((a) => a.username)).toEqual(["Enemy2"]);

    // entityGone removes despawned attacker
    bot.emit("entityGone", enemy2.entity!);
    expect(buildPerception(bot, ctx).attackers).toHaveLength(0);

    // Re-add threat, then bot emits "death" -> clears attackers, damagedAllies and lastDamage
    now = 30_200;
    bot.emit("entityHurt", bot.entity, enemy1.entity!);
    bot.health = 16;
    expect(buildPerception(bot, ctx).attackers).toHaveLength(1);
    expect(buildPerception(bot, ctx).lastDamage).not.toBeNull();

    bot.emit("death");
    const afterDeathEvent = buildPerception(bot, ctx);
    expect(afterDeathEvent.attackers).toHaveLength(0);
    expect(afterDeathEvent.damagedAllies).toHaveLength(0);
    expect(afterDeathEvent.lastDamage).toBeNull();

    // health <= 0 without "death" event also clears attackers, and respawn does not trigger damage
    now = 30_400;
    bot.emit("entityHurt", bot.entity, enemy2.entity!);
    expect(buildPerception(bot, ctx).attackers).toHaveLength(1);

    bot.health = 0;
    const atZeroHealth = buildPerception(bot, ctx);
    expect(atZeroHealth.attackers).toHaveLength(0);
    expect(atZeroHealth.lastDamage).toBeNull();

    bot.health = 20;
    const afterRespawn = buildPerception(bot, ctx);
    expect(afterRespawn.attackers).toHaveLength(0);
    expect(afterRespawn.lastDamage).toBeNull();

    detach();
  });
});
