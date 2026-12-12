import { describe, expect, test } from "bun:test";
import {
  MAX_FOCUS_PER_TARGET,
  activeMemberIds,
  aliveMemberIds,
  applySquadEvents,
  createSquadState,
  reduceSquad,
  type SquadEvent,
  type SquadState,
} from "../../src/behavior/squad.ts";

const CONFIG = {
  id: "alpha",
  leaderId: "bot-1",
  memberIds: ["bot-1", "bot-2", "bot-3", "bot-4"],
} as const;

const FIVE_MEMBERS = {
  id: "five",
  leaderId: "bot-1",
  memberIds: ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5"],
} as const;

const TARGET_EVENT: SquadEvent = {
  type: "target_set",
  targetId: "enemy-1",
  position: { x: 10, y: 64, z: -5 },
  threat: 4,
  by: "bot-1",
  at: 100,
};

function create(): SquadState {
  return createSquadState(CONFIG);
}

function withTarget(): SquadState {
  return reduceSquad(create(), TARGET_EVENT);
}

describe("createSquadState", () => {
  test("cria estado inicial sem alvo, com slots vazios", () => {
    const state = create();

    expect(state.id).toBe("alpha");
    expect(state.leaderId).toBe("bot-1");
    expect(state.memberOrder).toEqual([...CONFIG.memberIds]);
    expect(aliveMemberIds(state)).toEqual([...CONFIG.memberIds]);
    expect(state.target).toBeNull();
    expect(state.focus).toEqual({ targetId: null, memberIds: [] });
    expect(state.regroup).toBeNull();
    expect(state.revision).toBe(0);
    expect(state.siege.radius).toBe(3);
    expect(state.siege.center).toBeNull();
    expect(state.siege.slots).toHaveLength(4);
    expect(state.siege.slots.map((slot) => slot.index)).toEqual([0, 1, 2, 3]);
    expect(state.siege.slots.every((slot) => slot.memberId === null)).toBe(
      true,
    );
  });

  test("respeita raio e quantidade de slots configurados", () => {
    const state = createSquadState({
      ...CONFIG,
      siegeRadius: 2.5,
      slotCount: 2,
    });

    expect(state.siege.radius).toBe(2.5);
    expect(state.siege.slots).toHaveLength(2);
  });

  test("aceita id especial sem poluir o protótipo", () => {
    const state = createSquadState({
      id: "special",
      leaderId: "__proto__",
      memberIds: ["__proto__", "bot-2"],
    });

    expect(Object.hasOwn(state.members, "__proto__")).toBe(true);
    expect(state.members["__proto__"]?.id).toBe("__proto__");

    const damaged = reduceSquad(state, {
      type: "member_damaged",
      memberId: "__proto__",
      amount: 1,
      at: 1,
    });
    expect(damaged.members["__proto__"]?.damageTaken).toBe(1);
  });

  test("rejeita configuração inválida", () => {
    expect(() =>
      createSquadState({ ...CONFIG, memberIds: [] }),
    ).toThrow();
    expect(() =>
      createSquadState({
        ...CONFIG,
        memberIds: ["bot-1", "bot-1"],
      }),
    ).toThrow();
    expect(() =>
      createSquadState({ ...CONFIG, leaderId: "ghost" }),
    ).toThrow();
    expect(() =>
      createSquadState({ ...CONFIG, slotCount: 0 }),
    ).toThrow();
    expect(() =>
      createSquadState({ ...CONFIG, siegeRadius: 0 }),
    ).toThrow();
  });
});

describe("target_set", () => {
  test("define alvo primário, foco de fogo e slots na ordem dos vivos", () => {
    const initial = create();
    const state = reduceSquad(initial, TARGET_EVENT);

    expect(state.target).toEqual({
      id: "enemy-1",
      position: { x: 10, y: 64, z: -5 },
      threat: 4,
      selectedBy: "bot-1",
      selectedAt: 100,
    });
    expect(state.focus).toEqual({
      targetId: "enemy-1",
      memberIds: ["bot-1", "bot-2", "bot-3"],
    });
    expect(state.focus.memberIds).toHaveLength(MAX_FOCUS_PER_TARGET);
    expect(state.siege.center).toEqual({ x: 10, y: 64, z: -5 });
    expect(state.siege.slots.map((slot) => slot.memberId)).toEqual([
      ...CONFIG.memberIds,
    ]);
    expect(state.revision).toBe(1);

    // Puro: entrada intacta.
    expect(initial.target).toBeNull();
    expect(initial.revision).toBe(0);
  });

  test("mesmo alvo atualiza posição/ameaça sem resetar foco e slots", () => {
    const first = withTarget();
    const second = reduceSquad(first, {
      type: "target_set",
      targetId: "enemy-1",
      position: { x: 12, y: 64, z: -2 },
      at: 200,
    });

    expect(second.target?.position).toEqual({ x: 12, y: 64, z: -2 });
    expect(second.target?.threat).toBe(4);
    expect(second.target?.selectedAt).toBe(100);
    expect(second.target?.selectedBy).toBe("bot-1");
    expect(second.focus).toEqual(first.focus);
    // Sem slot vago, atualizar posição não reatribui (evita dança de slots).
    expect(second.siege.slots).toBe(first.siege.slots);
    expect(second.siege.center).toEqual({ x: 12, y: 64, z: -2 });
    expect(second.revision).toBe(2);
  });

  test("alvo nulo limpa alvo, foco e assentos", () => {
    const cleared = reduceSquad(withTarget(), {
      type: "target_set",
      targetId: null,
      at: 300,
    });

    expect(cleared.target).toBeNull();
    expect(cleared.focus).toEqual({ targetId: null, memberIds: [] });
    expect(cleared.siege.center).toBeNull();
    expect(cleared.siege.slots.every((slot) => slot.memberId === null)).toBe(
      true,
    );
  });

  test("alvo nulo em estado já limpo é no-op", () => {
    const initial = create();
    const next = reduceSquad(initial, {
      type: "target_set",
      targetId: null,
      at: 1,
    });

    expect(next).toBe(initial);
  });

  test("ignora target_set de quem não é o líder", () => {
    const base = withTarget();

    expect(
      reduceSquad(base, {
        type: "target_set",
        targetId: "enemy-2",
        by: "bot-2",
        at: 200,
      }),
    ).toBe(base);
    expect(
      reduceSquad(base, {
        type: "target_set",
        targetId: null,
        by: "bot-2",
        at: 300,
      }),
    ).toBe(base);
  });

  test("sucessor assume a autoridade de target_set após morte do líder", () => {
    const afterDeath = reduceSquad(create(), {
      type: "member_died",
      memberId: "bot-1",
      at: 1,
    });

    expect(
      reduceSquad(afterDeath, {
        type: "target_set",
        targetId: "enemy-2",
        by: "bot-1",
        at: 2,
      }),
    ).toBe(afterDeath);

    const accepted = reduceSquad(afterDeath, {
      type: "target_set",
      targetId: "enemy-2",
      by: "bot-2",
      at: 3,
    });
    expect(accepted.target?.id).toBe("enemy-2");
    expect(accepted.target?.selectedBy).toBe("bot-2");
  });

  test("foco limita a 3 membros por alvo, mas todos os ativos ganham slot", () => {
    const state = reduceSquad(createSquadState(FIVE_MEMBERS), TARGET_EVENT);

    expect(state.focus.memberIds).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(state.focus.memberIds).toHaveLength(MAX_FOCUS_PER_TARGET);
    expect(state.siege.slots.map((slot) => slot.memberId)).toEqual([
      ...FIVE_MEMBERS.memberIds,
    ]);
  });

  test("rejeita posição/ameaça inválidas", () => {
    expect(() =>
      reduceSquad(create(), {
        type: "target_set",
        targetId: "enemy-1",
        position: { x: Number.NaN, y: 0, z: 0 },
        at: 1,
      }),
    ).toThrow();
    expect(() =>
      reduceSquad(create(), {
        type: "target_set",
        targetId: "enemy-1",
        threat: -1,
        at: 1,
      }),
    ).toThrow();
  });

  test("rejeita evento desconhecido vindo do bus", () => {
    expect(() =>
      reduceSquad(create(), {
        type: "target_removed",
        at: 1,
      } as unknown as SquadEvent),
    ).toThrow();
  });
});

describe("member_damaged", () => {
  test("atualiza vida, dano acumulado e último atacante", () => {
    const state = reduceSquad(withTarget(), {
      type: "member_damaged",
      memberId: "bot-2",
      amount: 3,
      health: 17,
      attackerId: "enemy-1",
      at: 400,
    });

    expect(state.members["bot-2"]).toMatchObject({
      id: "bot-2",
      alive: true,
      health: 17,
      damageTaken: 3,
      lastAttackerId: "enemy-1",
      lastDamagedAt: 400,
    });
    // Dano vindo do alvo primário aumenta a ameaça dele.
    expect(state.target?.threat).toBe(7);
    expect(state.revision).toBe(2);
  });

  test("desconta amount quando health não é informado", () => {
    let state = reduceSquad(create(), {
      type: "member_damaged",
      memberId: "bot-1",
      amount: 2,
      health: 20,
      at: 1,
    });
    state = reduceSquad(state, {
      type: "member_damaged",
      memberId: "bot-1",
      amount: 3,
      at: 2,
    });

    expect(state.members["bot-1"]?.health).toBe(17);
    expect(state.members["bot-1"]?.damageTaken).toBe(5);
    expect(state.members["bot-1"]?.lastAttackerId).toBeNull();
  });

  test("ignora membro desconhecido ou morto", () => {
    const base = withTarget();
    expect(
      reduceSquad(base, {
        type: "member_damaged",
        memberId: "ghost",
        amount: 1,
        at: 1,
      }),
    ).toBe(base);

    const dead = reduceSquad(base, {
      type: "member_died",
      memberId: "bot-2",
      at: 2,
    });
    expect(
      reduceSquad(dead, {
        type: "member_damaged",
        memberId: "bot-2",
        amount: 1,
        at: 3,
      }),
    ).toBe(dead);
  });

  test("rejeita amount/health inválidos", () => {
    expect(() =>
      reduceSquad(create(), {
        type: "member_damaged",
        memberId: "bot-1",
        amount: -1,
        at: 1,
      }),
    ).toThrow();
    expect(() =>
      reduceSquad(create(), {
        type: "member_damaged",
        memberId: "bot-1",
        amount: 1,
        health: Number.POSITIVE_INFINITY,
        at: 1,
      }),
    ).toThrow();
  });
});

describe("member_died", () => {
  test("marca morto, libera slot e remove do foco", () => {
    const state = reduceSquad(withTarget(), {
      type: "member_died",
      memberId: "bot-2",
      at: 500,
    });

    expect(state.members["bot-2"]).toMatchObject({
      alive: false,
      health: 0,
    });
    expect(state.focus.memberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
    expect(state.siege.slots.find((slot) => slot.index === 1)?.memberId).toBe(
      null,
    );
    expect(state.leaderId).toBe("bot-1");
    expect(state.revision).toBe(2);
  });

  test("morte do líder promove o próximo vivo na ordem, com wrap", () => {
    const afterFirst = reduceSquad(create(), {
      type: "member_died",
      memberId: "bot-1",
      at: 1,
    });
    expect(afterFirst.leaderId).toBe("bot-2");

    const afterLast = reduceSquad(
      createSquadState({ ...CONFIG, leaderId: "bot-4" }),
      { type: "member_died", memberId: "bot-4", at: 2 },
    );
    expect(afterLast.leaderId).toBe("bot-1");
  });

  test("último membro morto deixa líder nulo e foco vazio", () => {
    let state = withTarget();
    let at = 1;
    for (const memberId of CONFIG.memberIds) {
      state = reduceSquad(state, {
        type: "member_died",
        memberId,
        at: at++,
      });
    }

    expect(aliveMemberIds(state)).toEqual([]);
    expect(state.leaderId).toBeNull();
    expect(state.focus.memberIds).toEqual([]);
    expect(state.siege.slots.every((slot) => slot.memberId === null)).toBe(
      true,
    );
  });

  test("é idempotente para membro já morto/desconhecido", () => {
    const dead = reduceSquad(create(), {
      type: "member_died",
      memberId: "bot-2",
      at: 1,
    });

    expect(
      reduceSquad(dead, { type: "member_died", memberId: "bot-2", at: 2 }),
    ).toBe(dead);
    expect(
      reduceSquad(dead, { type: "member_died", memberId: "ghost", at: 2 }),
    ).toBe(dead);
  });
});

describe("reposição de slot (DEC-26)", () => {
  test("morte libera o slot; target_set reemitido reassenta os ativos", () => {
    let state = reduceSquad(createSquadState(FIVE_MEMBERS), TARGET_EVENT);
    state = reduceSquad(state, {
      type: "member_died",
      memberId: "bot-2",
      at: 2,
    });

    expect(state.focus.memberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
    expect(state.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      null,
      "bot-3",
      "bot-4",
      "bot-5",
    ]);

    const reassigned = reduceSquad(state, {
      type: "target_set",
      targetId: "enemy-1",
      by: "bot-1",
      at: 3,
    });

    expect(reassigned.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      "bot-3",
      "bot-4",
      "bot-5",
      null,
    ]);
    expect(reassigned.focus.memberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
  });

  test("HEAL retira do foco/slot e retorno volta no próximo target_set", () => {
    let state = reduceSquad(createSquadState(FIVE_MEMBERS), TARGET_EVENT);
    state = reduceSquad(state, {
      type: "member_heal",
      memberId: "bot-2",
      at: 2,
    });

    expect(state.members["bot-2"]?.healing).toBe(true);
    expect(activeMemberIds(state)).toEqual([
      "bot-1",
      "bot-3",
      "bot-4",
      "bot-5",
    ]);
    expect(state.focus.memberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
    expect(state.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      null,
      "bot-3",
      "bot-4",
      "bot-5",
    ]);

    const whileHealing = reduceSquad(state, {
      type: "target_set",
      targetId: "enemy-1",
      by: "bot-1",
      at: 3,
    });
    expect(whileHealing.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      "bot-3",
      "bot-4",
      "bot-5",
      null,
    ]);

    const recovered = reduceSquad(whileHealing, {
      type: "member_heal",
      memberId: "bot-2",
      healing: false,
      at: 4,
    });
    expect(recovered.members["bot-2"]?.healing).toBe(false);
    // O slot só volta quando o PvP reemite target_set.
    expect(recovered.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      "bot-3",
      "bot-4",
      "bot-5",
      null,
    ]);

    const final = reduceSquad(recovered, {
      type: "target_set",
      targetId: "enemy-1",
      by: "bot-1",
      at: 5,
    });
    expect(final.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      "bot-2",
      "bot-3",
      "bot-4",
      "bot-5",
    ]);
  });

  test("member_heal é idempotente e ignora morto/desconhecido", () => {
    const healing = reduceSquad(create(), {
      type: "member_heal",
      memberId: "bot-2",
      at: 1,
    });

    expect(
      reduceSquad(healing, {
        type: "member_heal",
        memberId: "bot-2",
        at: 2,
      }),
    ).toBe(healing);

    const dead = reduceSquad(create(), {
      type: "member_died",
      memberId: "bot-2",
      at: 1,
    });
    expect(
      reduceSquad(dead, {
        type: "member_heal",
        memberId: "bot-2",
        at: 2,
      }),
    ).toBe(dead);
    expect(
      reduceSquad(dead, {
        type: "member_heal",
        memberId: "ghost",
        at: 2,
      }),
    ).toBe(dead);
  });

  test("membro em HEAL não entra no foco nem no slot de um alvo novo", () => {
    const healing = reduceSquad(create(), {
      type: "member_heal",
      memberId: "bot-2",
      at: 1,
    });
    const targeted = reduceSquad(healing, TARGET_EVENT);

    expect(targeted.focus.memberIds).toEqual(["bot-1", "bot-3", "bot-4"]);
    expect(targeted.siege.slots.map((slot) => slot.memberId)).toEqual([
      "bot-1",
      "bot-3",
      "bot-4",
      null,
    ]);
  });
});

describe("regroup", () => {
  test("limpa combate e registra ponto de reunião", () => {
    const regrouped = reduceSquad(withTarget(), {
      type: "regroup",
      reason: "vida baixa",
      position: { x: 0, y: 64, z: 0 },
      by: "bot-1",
      at: 600,
    });

    expect(regrouped.regroup).toEqual({
      reason: "vida baixa",
      since: 600,
      rallyPosition: { x: 0, y: 64, z: 0 },
      by: "bot-1",
    });
    expect(regrouped.target).toBeNull();
    expect(regrouped.focus).toEqual({ targetId: null, memberIds: [] });
    expect(regrouped.siege.center).toBeNull();
    expect(regrouped.siege.slots.every((slot) => slot.memberId === null)).toBe(
      true,
    );
  });

  test("novo alvo encerra o regroup", () => {
    const regrouped = reduceSquad(withTarget(), {
      type: "regroup",
      at: 600,
    });
    const reengaged = reduceSquad(regrouped, {
      type: "target_set",
      targetId: "enemy-2",
      at: 700,
    });

    expect(reengaged.regroup).toBeNull();
    expect(reengaged.target?.id).toBe("enemy-2");
    expect(reengaged.focus.targetId).toBe("enemy-2");
  });
});

describe("applySquadEvents", () => {
  test("aplica lote na ordem e mantém determinismo", () => {
    const events: readonly SquadEvent[] = [
      TARGET_EVENT,
      {
        type: "member_damaged",
        memberId: "bot-2",
        amount: 5,
        attackerId: "enemy-1",
        at: 101,
      },
      { type: "regroup", reason: "reset", at: 102 },
    ];

    const state = applySquadEvents(create(), events);

    expect(state.regroup?.reason).toBe("reset");
    expect(state.target).toBeNull();
    expect(state.members["bot-2"]?.damageTaken).toBe(5);
    expect(state.revision).toBe(3);
  });
});
