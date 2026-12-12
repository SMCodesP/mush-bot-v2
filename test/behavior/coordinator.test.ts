import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import {
  coordinate,
  SquadCoordinator,
} from "../../src/behavior/coordinator.ts";
import type {
  AttackerInfo,
  NearbyPlayer,
  PartyMemberPerception,
  PerceptionSnapshot,
} from "../../src/behavior/perception.ts";
import {
  createSquadState,
  reduceSquad,
  type SquadState,
} from "../../src/behavior/squad.ts";

function makePlayer(
  username: string,
  x: number,
  z: number,
  opts: Partial<NearbyPlayer> = {},
): NearbyPlayer {
  return {
    username,
    entityId: opts.entityId ?? 100,
    position: new Vec3(x, 64, z),
    velocity: new Vec3(0, 0, 0),
    speed: 0,
    yaw: opts.yaw ?? 0,
    pitch: 0,
    distance: opts.distance ?? Math.hypot(x, z),
    horizontalDistance: opts.horizontalDistance ?? Math.hypot(x, z),
    hasLineOfSight: opts.hasLineOfSight ?? true,
    lookingAtMe: opts.lookingAtMe ?? false,
    isLeader: opts.isLeader ?? false,
    isParty: opts.isParty ?? false,
    isHostile: opts.isHostile ?? (!opts.isParty && !opts.isLeader),
    heldItem: null,
    ...opts,
  };
}

function makeSnapshot(opts: {
  timestamp?: number;
  selfName?: string;
  selfPos?: [number, number];
  health?: number;
  leader?: NearbyPlayer | null;
  party?: PartyMemberPerception[];
  nearbyPlayers?: NearbyPlayer[];
  attackers?: AttackerInfo[];
}): PerceptionSnapshot {
  const selfName = opts.selfName ?? "bot-1";
  const [sx, sz] = opts.selfPos ?? [0, 0];
  return {
    timestamp: opts.timestamp ?? 1000,
    self: {
      username: selfName,
      entityId: 1,
      position: new Vec3(sx, 64, sz),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
    },
    health: opts.health ?? 20,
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
    leader: opts.leader ?? null,
    party: opts.party ?? [],
    damagedAllies: [],
    nearbyPlayers: opts.nearbyPlayers ?? [],
    lastDamage: null,
    attackers: opts.attackers ?? [],
  };
}

function partyEntry(
  username: string,
  x: number,
  z: number,
  isLeader = false,
): PartyMemberPerception {
  return {
    username,
    online: true,
    inRange: true,
    player: makePlayer(username, x, z, {
      isParty: true,
      isLeader,
      isHostile: false,
    }),
  };
}

describe("coordinate (pure)", () => {
  test("é puro (não muta state) e seleciona alvo primário hostil ignorando membros da squad", () => {
    const initial = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3"],
    });
    const frozenSnapshotBefore = JSON.stringify(initial);

    const snapshot = makeSnapshot({
      selfName: "bot-1",
      selfPos: [0, 3],
      party: [partyEntry("bot-2", -3, 0), partyEntry("bot-3", 3, 0)],
      nearbyPlayers: [
        makePlayer("bot-2", -3, 0, { isParty: true, isHostile: false }),
        makePlayer("enemy-far", 15, 0, { distance: 15, isHostile: true }),
        makePlayer("enemy-near", 0, -5, { distance: 5, isHostile: true, lookingAtMe: true }),
      ],
    });

    const result = coordinate(snapshot, initial);

    expect(JSON.stringify(initial)).toBe(frozenSnapshotBefore);
    expect(result.desiredTarget?.id).toBe("enemy-near");
    expect(result.desiredTarget?.position).toEqual({ x: 0, y: 64, z: -5 });
    expect(result.focusMemberIds).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(result.reserveMemberIds).toEqual([]);
    expect(result.slotFor("bot-1")).not.toBeNull();
    expect(result.slotFor("bot-2")).not.toBeNull();
    expect(result.slotFor("bot-3")).not.toBeNull();
    expect(result.events.some((e) => e.type === "target_set")).toBe(true);
  });

  test("limita foco a no máximo 3 atacantes por alvo e mantém reserva sem slot", () => {
    const state = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5"],
    });

    const snapshot = makeSnapshot({
      selfName: "bot-1",
      selfPos: [0, 2],
      party: [
        partyEntry("bot-2", -2, 0),
        partyEntry("bot-3", 2, 0),
        partyEntry("bot-4", 10, 10),
        partyEntry("bot-5", 12, 12),
      ],
      nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 2 })],
    });

    const result = coordinate(snapshot, state);

    expect(result.desiredTarget?.id).toBe("enemy-1");
    expect(result.focusMemberIds).toHaveLength(3);
    expect(result.focusMemberIds).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(result.reserveMemberIds).toEqual(["bot-4", "bot-5"]);
    expect(result.assignments).toHaveLength(3);
    expect(result.slotFor("bot-1")).not.toBeNull();
    expect(result.slotFor("bot-2")).not.toBeNull();
    expect(result.slotFor("bot-3")).not.toBeNull();
    expect(result.slotFor("bot-4")).toBeNull();
    expect(result.slotFor("bot-5")).toBeNull();
  });

  test("mantém slots consistentes entre ticks com stickyBonus", () => {
    let state: SquadState = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3"],
    });

    // Tick 1: bots já posicionados perto de cada lado do alvo em (0, 0)
    const tick1 = coordinate(
      makeSnapshot({
        timestamp: 1000,
        selfName: "bot-1",
        selfPos: [0, -3],
        party: [partyEntry("bot-2", -2.6, 1.5), partyEntry("bot-3", 2.6, 1.5)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { yaw: 0, distance: 3 })],
      }),
      state,
    );
    state = tick1.state;

    const slot1A = tick1.slotFor("bot-1")?.slot.index;
    const slot2A = tick1.slotFor("bot-2")?.slot.index;
    const slot3A = tick1.slotFor("bot-3")?.slot.index;
    expect(new Set([slot1A, slot2A, slot3A]).size).toBe(3);

    // Tick 2: pequena perturbação nas posições — slots devem permanecer os mesmos
    const tick2 = coordinate(
      makeSnapshot({
        timestamp: 1050,
        selfName: "bot-1",
        selfPos: [0.15, -2.9],
        party: [partyEntry("bot-2", -2.4, 1.6), partyEntry("bot-3", 2.5, 1.4)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { yaw: 0, distance: 3 })],
      }),
      state,
    );

    expect(tick2.slotFor("bot-1")?.slot.index).toBe(slot1A);
    expect(tick2.slotFor("bot-2")?.slot.index).toBe(slot2A);
    expect(tick2.slotFor("bot-3")?.slot.index).toBe(slot3A);
  });

  test("regroup limpa alvo e slots, expõe rallyPosition e permite retomar combate", () => {
    let state = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3"],
    });

    const engage = coordinate(
      makeSnapshot({
        timestamp: 1000,
        selfName: "bot-1",
        selfPos: [0, 3],
        party: [partyEntry("bot-2", -3, 0), partyEntry("bot-3", 3, 0)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
    );
    state = engage.state;
    expect(engage.desiredTarget?.id).toBe("enemy-1");

    // Regroup por dispersão máxima
    const regroupRes = coordinate(
      makeSnapshot({
        timestamp: 2000,
        selfName: "bot-1",
        selfPos: [0, 3],
        party: [partyEntry("bot-2", -3, 0), partyEntry("bot-3", 30, 0)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
      { regroupMaxSpread: 15 },
    );
    state = regroupRes.state;

    expect(state.regroup).not.toBeNull();
    expect(regroupRes.desiredTarget).toBeNull();
    expect(regroupRes.assignments).toEqual([]);
    expect(regroupRes.slotFor("bot-1")).toBeNull();
    expect(regroupRes.rallyPosition).toEqual({ x: 0, y: 64, z: 3 });

    // Permanece em regroup no tick seguinte sem `regroup: false`
    const stillRegrouping = coordinate(
      makeSnapshot({
        timestamp: 2500,
        selfName: "bot-1",
        selfPos: [0, 3],
        party: [partyEntry("bot-2", -2, 2), partyEntry("bot-3", 2, 2)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
    );
    expect(stillRegrouping.desiredTarget).toBeNull();

    // Sai do regroup explicitamente
    const resumed = coordinate(
      makeSnapshot({
        timestamp: 3000,
        selfName: "bot-1",
        selfPos: [0, 3],
        party: [partyEntry("bot-2", -2, 2), partyEntry("bot-3", 2, 2)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      stillRegrouping.state,
      { regroup: false },
    );
    expect(resumed.state.regroup).toBeNull();
    expect(resumed.desiredTarget?.id).toBe("enemy-1");
    expect(resumed.assignments).toHaveLength(3);
  });

  test("morte e reposição: membro da reserva assume o foco e slot vago", () => {
    let state = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3", "bot-4"],
    });

    const tick1 = coordinate(
      makeSnapshot({
        timestamp: 1000,
        selfName: "bot-1",
        selfPos: [0, -3],
        party: [
          partyEntry("bot-2", -2.6, 1.5),
          partyEntry("bot-3", 2.6, 1.5),
          partyEntry("bot-4", 8, 8),
        ],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
    );
    state = tick1.state;
    expect(tick1.focusMemberIds).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(tick1.slotFor("bot-4")).toBeNull();

    const slot1Before = tick1.slotFor("bot-1")?.slot.index;
    const slot3Before = tick1.slotFor("bot-3")?.slot.index;

    // bot-2 morre -> bot-4 entra para repor o foco de 3 atacantes
    const tick2 = coordinate(
      makeSnapshot({
        timestamp: 1100,
        selfName: "bot-1",
        selfPos: [0, -3],
        party: [
          partyEntry("bot-3", 2.6, 1.5),
          partyEntry("bot-4", -2.0, 2.0),
        ],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
      { deadMemberIds: ["bot-2"] },
    );

    expect(tick2.state.members["bot-2"]?.alive).toBe(false);
    expect(tick2.focusMemberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
    expect(tick2.slotFor("bot-2")).toBeNull();
    expect(tick2.slotFor("bot-4")).not.toBeNull();
    expect(tick2.slotFor("bot-1")?.slot.index).toBe(slot1Before);
    expect(tick2.slotFor("bot-3")?.slot.index).toBe(slot3Before);
  });

  test("fallback quando o líder cai promove o próximo vivo e limpa tudo se todos morrerem", () => {
    let state = createSquadState({
      id: "alpha",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3"],
    });

    const tick1 = coordinate(
      makeSnapshot({
        timestamp: 1000,
        selfName: "bot-1",
        selfPos: [0, 3],
        health: 20,
        party: [partyEntry("bot-2", -3, 0), partyEntry("bot-3", 3, 0)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
    );
    state = tick1.state;

    // Líder bot-1 morre (health <= 0)
    const tick2 = coordinate(
      makeSnapshot({
        timestamp: 1200,
        selfName: "bot-1",
        selfPos: [0, 3],
        health: 0,
        party: [partyEntry("bot-2", -3, 0), partyEntry("bot-3", 3, 0)],
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      state,
    );

    expect(tick2.leaderChanged).toBe(true);
    expect(tick2.leaderId).toBe("bot-2");
    expect(tick2.state.leaderId).toBe("bot-2");
    expect(tick2.desiredTarget?.id).toBe("enemy-1");
    expect(tick2.slotFor("bot-1")).toBeNull();
    expect(tick2.slotFor("bot-2")).not.toBeNull();
    expect(tick2.slotFor("bot-3")).not.toBeNull();

    // Todos os restantes morrem -> sem líder e sem alvo/slots
    const tick3 = coordinate(
      makeSnapshot({
        timestamp: 1400,
        selfName: "bot-2",
        selfPos: [-3, 0],
        health: 0,
        nearbyPlayers: [makePlayer("enemy-1", 0, 0, { distance: 3 })],
      }),
      tick2.state,
      { deadMemberIds: ["bot-3"] },
    );

    expect(tick3.leaderId).toBeNull();
    expect(tick3.desiredTarget).toBeNull();
    expect(tick3.assignments).toEqual([]);
    expect(tick3.slotFor("bot-2")).toBeNull();
  });
});

describe("SquadCoordinator", () => {
  test("expõe desiredTarget, slotFor(botId) e applyTarget sobre SquadState", () => {
    const coordinator = new SquadCoordinator({
      id: "bravo",
      leaderId: "bot-1",
      memberIds: ["bot-1", "bot-2", "bot-3", "bot-4"],
    });

    expect(coordinator.desiredTarget).toBeNull();
    expect(coordinator.slotFor("bot-1")).toBeNull();

    // applyTarget antes mesmo do primeiro snapshot define desiredTarget e respeita cap de 3
    const applied = coordinator.applyTarget("enemy-boss", {
      position: { x: 10, y: 64, z: 10 },
      threat: 50,
      by: "bot-1",
      at: 500,
    });
    expect(applied?.id).toBe("enemy-boss");
    expect(coordinator.desiredTarget?.id).toBe("enemy-boss");
    expect(coordinator.focusMemberIds).toHaveLength(3);

    // update calcula os slots via assignSurroundSlots
    const res = coordinator.update(
      makeSnapshot({
        timestamp: 1000,
        selfName: "bot-1",
        selfPos: [10, 13],
        party: [
          partyEntry("bot-2", 7, 10),
          partyEntry("bot-3", 13, 10),
          partyEntry("bot-4", 20, 20),
        ],
        nearbyPlayers: [makePlayer("enemy-boss", 10, 10, { distance: 3 })],
      }),
    );

    expect(res.desiredTarget?.id).toBe("enemy-boss");
    expect(coordinator.slotFor("bot-1")?.slot).toBeDefined();
    expect(coordinator.slotFor("bot-2")?.slot).toBeDefined();
    expect(coordinator.slotFor("bot-3")?.slot).toBeDefined();
    expect(coordinator.slotFor("bot-4")).toBeNull();

    // applyTarget(null) limpa alvo e slots
    expect(coordinator.applyTarget(null, { at: 1500 })).toBeNull();
    expect(coordinator.desiredTarget).toBeNull();
    expect(coordinator.slotFor("bot-1")).toBeNull();

    // applyEvent externo (ex: member_died do líder) promove fallback
    coordinator.applyEvent({ type: "member_died", memberId: "bot-1", at: 1600 });
    expect(coordinator.leaderId).toBe("bot-2");

    // reduceSquad continua compatível com o estado exportado
    const next = reduceSquad(coordinator.state, {
      type: "regroup",
      reason: "reset",
      at: 1700,
    });
    expect(next.regroup?.reason).toBe("reset");
  });
});
