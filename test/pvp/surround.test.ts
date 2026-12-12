import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SURROUND_RADIUS,
  MAX_SURROUND_RADIUS,
  MIN_SURROUND_RADIUS,
  angularDifference,
  assignSurroundSlots,
  clampRadius,
  classifySlotRole,
  computeApproachPoint,
  createSurroundSlots,
  detectEscape,
  distanceXZ,
  normalizeAngle,
  reassignSurround,
  vectorXZToYaw,
  yawToUnitXZ,
  type SurroundBot,
  type SurroundTarget,
} from "../../src/pvp/surround.ts";

describe("pvp/surround geometry helpers", () => {
  test("normalizeAngle wraps into (-PI, PI]", () => {
    expect(normalizeAngle(0)).toBe(0);
    expect(normalizeAngle(Math.PI)).toBeCloseTo(Math.PI, 6);
    expect(normalizeAngle(-Math.PI)).toBeCloseTo(Math.PI, 6);
    expect(normalizeAngle(3 * Math.PI)).toBeCloseTo(Math.PI, 6);
    expect(normalizeAngle(-2.5 * Math.PI)).toBeCloseTo(-Math.PI / 2, 6);
  });

  test("angularDifference returns shortest unsigned arc", () => {
    expect(angularDifference(Math.PI * 0.9, -Math.PI * 0.9)).toBeCloseTo(
      Math.PI * 0.2,
      6,
    );
    expect(angularDifference(0, Math.PI)).toBeCloseTo(Math.PI, 6);
  });

  test("yawToUnitXZ and vectorXZToYaw are inverses in Mineflayer convention", () => {
    const north = yawToUnitXZ(0);
    expect(north.x).toBeCloseTo(0, 6);
    expect(north.z).toBeCloseTo(-1, 6);
    expect(vectorXZToYaw(north.x, north.z)).toBeCloseTo(0, 6);

    const west = yawToUnitXZ(Math.PI / 2);
    expect(west.x).toBeCloseTo(-1, 6);
    expect(west.z).toBeCloseTo(0, 6);
    expect(vectorXZToYaw(west.x, west.z)).toBeCloseTo(Math.PI / 2, 6);

    const south = yawToUnitXZ(Math.PI);
    expect(south.x).toBeCloseTo(0, 6);
    expect(south.z).toBeCloseTo(1, 6);
    expect(vectorXZToYaw(south.x, south.z)).toBeCloseTo(Math.PI, 6);
  });

  test("clampRadius keeps values inside [2.5, 3.5]", () => {
    expect(clampRadius(1.2)).toBe(MIN_SURROUND_RADIUS);
    expect(clampRadius(4.8)).toBe(MAX_SURROUND_RADIUS);
    expect(clampRadius(3.1)).toBe(3.1);
  });
});

describe("pvp/surround slot generation", () => {
  const originTarget: SurroundTarget = {
    id: "target-1",
    position: { x: 10, y: 64, z: 10 },
    yaw: 0, // facing North (-Z)
  };

  test("generates 4 tactical slots (front, flank, backstab, flank) at default radius 3.0", () => {
    const slots = createSurroundSlots(originTarget, 4);
    expect(slots).toHaveLength(4);

    expect(slots[0]?.role).toBe("front");
    expect(slots[0]?.position.x).toBeCloseTo(10, 6);
    expect(slots[0]?.position.z).toBeCloseTo(10 - DEFAULT_SURROUND_RADIUS, 6);

    expect(slots[1]?.role).toBe("flank");
    expect(slots[1]?.position.x).toBeCloseTo(10 - DEFAULT_SURROUND_RADIUS, 6);
    expect(slots[1]?.position.z).toBeCloseTo(10, 6);

    expect(slots[2]?.role).toBe("backstab");
    expect(slots[2]?.position.x).toBeCloseTo(10, 6);
    expect(slots[2]?.position.z).toBeCloseTo(10 + DEFAULT_SURROUND_RADIUS, 6);

    expect(slots[3]?.role).toBe("flank");
    expect(slots[3]?.position.x).toBeCloseTo(10 + DEFAULT_SURROUND_RADIUS, 6);
    expect(slots[3]?.position.z).toBeCloseTo(10, 6);

    for (const slot of slots) {
      expect(distanceXZ(slot.position, originTarget.position)).toBeCloseTo(
        DEFAULT_SURROUND_RADIUS,
        6,
      );
    }
  });

  test("clamps requested radius and roleRadii to [2.5, 3.5]", () => {
    const slots = createSurroundSlots(originTarget, 4, {
      radius: 1.0,
      roleRadii: { front: 2.0, flank: 3.2, backstab: 5.0 },
    });

    expect(slots[0]?.radius).toBe(MIN_SURROUND_RADIUS);
    expect(slots[1]?.radius).toBe(3.2);
    expect(slots[2]?.radius).toBe(MAX_SURROUND_RADIUS);
    expect(slots[3]?.radius).toBe(3.2);
  });

  test("rotates ring with target yaw", () => {
    const rotatedTarget: SurroundTarget = {
      position: { x: 0, y: 64, z: 0 },
      yaw: Math.PI / 2, // facing West (-X)
    };
    const slots = createSurroundSlots(rotatedTarget, 4);
    expect(slots[0]?.role).toBe("front");
    expect(slots[0]?.position.x).toBeCloseTo(-DEFAULT_SURROUND_RADIUS, 6);
    expect(slots[0]?.position.z).toBeCloseTo(0, 6);

    expect(slots[2]?.role).toBe("backstab");
    expect(slots[2]?.position.x).toBeCloseTo(DEFAULT_SURROUND_RADIUS, 6);
    expect(slots[2]?.position.z).toBeCloseTo(0, 6);
  });

  test("classifySlotRole handles boundary angles and empty slotCount returns []", () => {
    expect(classifySlotRole(0)).toBe("front");
    expect(classifySlotRole(Math.PI / 4)).toBe("front");
    expect(classifySlotRole(Math.PI / 2)).toBe("flank");
    expect(classifySlotRole((3 * Math.PI) / 4)).toBe("backstab");
    expect(classifySlotRole(-Math.PI)).toBe("backstab");
    expect(createSurroundSlots(originTarget, 0)).toEqual([]);
  });
});

describe("pvp/surround assignment and approach points", () => {
  const target: SurroundTarget = {
    position: { x: 0, y: 64, z: 0 },
    yaw: 0, // front = -Z, west flank = -X, backstab = +Z, east flank = +X
  };

  test("assigns bots to nearest angular/distance slots without crossing", () => {
    const bots: SurroundBot[] = [
      { id: "bot-back", position: { x: 0.2, y: 64, z: 4.5 } },
      { id: "bot-front", position: { x: -0.1, y: 64, z: -4.2 } },
      { id: "bot-east", position: { x: 4.0, y: 64, z: 0.3 } },
      { id: "bot-west", position: { x: -4.1, y: 64, z: -0.2 } },
    ];

    const result = assignSurroundSlots(target, bots);
    expect(result.unassignedBotIds).toEqual([]);
    expect(result.assignments).toHaveLength(4);

    const byId = new Map(result.assignments.map((a) => [a.botId, a]));
    expect(byId.get("bot-front")?.slot.role).toBe("front");
    expect(byId.get("bot-west")?.slot.index).toBe(1);
    expect(byId.get("bot-back")?.slot.role).toBe("backstab");
    expect(byId.get("bot-east")?.slot.index).toBe(3);
  });

  test("preserves previous slot with stickyBonus when costs are nearly tied", () => {
    const bots: SurroundBot[] = [
      { id: "b1", position: { x: -2.1, y: 64, z: -2.1 } },
      { id: "b2", position: { x: 2.1, y: 64, z: -2.1 } },
    ];
    // 2 slots: index 0 = front (-Z), index 1 = backstab (+Z).
    // Both bots are equidistant from front; stickyBonus keeps b2 on slot 0.
    const result = assignSurroundSlots(target, bots, {
      previousSlots: { b2: 0, b1: 1 },
      stickyBonus: 0.5,
    });
    const byId = new Map(result.assignments.map((a) => [a.botId, a]));
    expect(byId.get("b2")?.slot.index).toBe(0);
    expect(byId.get("b1")?.slot.index).toBe(1);
  });

  test("reports unassignedBotIds when bots exceed explicit slotCount", () => {
    const bots: SurroundBot[] = [
      { id: "near-1", position: { x: 0, y: 64, z: -3.2 } },
      { id: "near-2", position: { x: 0, y: 64, z: 3.2 } },
      { id: "far", position: { x: 20, y: 64, z: 20 } },
    ];

    const result = assignSurroundSlots(target, bots, { slotCount: 2 });
    expect(result.assignments).toHaveLength(2);
    expect(result.unassignedBotIds).toEqual(["far"]);
  });

  test("computeApproachPoint returns hold, enter, and orbit phases appropriately", () => {
    const [frontSlot] = createSurroundSlots(target, 4);
    expect(frontSlot).toBeDefined();

    // Already at slot -> hold
    const hold = computeApproachPoint(
      { x: 0.1, y: 64, z: -2.9 },
      target.position,
      frontSlot!,
    );
    expect(hold.phase).toBe("hold");
    expect(hold.isDirect).toBe(true);

    // Same side -> direct enter
    const enter = computeApproachPoint(
      { x: 1.0, y: 64, z: -6.0 },
      target.position,
      frontSlot!,
    );
    expect(enter.phase).toBe("enter");
    expect(enter.isDirect).toBe(true);

    // Opposite side behind target -> orbit around instead of walking through target
    const orbit = computeApproachPoint(
      { x: 0.05, y: 64, z: 3.5 },
      target.position,
      frontSlot!,
    );
    expect(orbit.phase).toBe("orbit");
    expect(orbit.isDirect).toBe(false);
    expect(distanceXZ(orbit.position, target.position)).toBeGreaterThanOrEqual(
      frontSlot!.radius - 1e-6,
    );
  });
});

describe("pvp/surround escape detection and reassignment", () => {
  const bots: SurroundBot[] = [
    { id: "b1", position: { x: 0, y: 64, z: -3 } },
    { id: "b2", position: { x: -3, y: 64, z: 0 } },
    { id: "b3", position: { x: 0, y: 64, z: 3 } },
  ];

  test("does not flag escape when target is stationary or moving toward squad", () => {
    const stationary: SurroundTarget = {
      position: { x: 0, y: 64, z: 0 },
      yaw: 0,
      velocity: { x: 0, y: 0, z: 0 },
    };
    expect(detectEscape(stationary, bots).isEscaping).toBe(false);

    const charging: SurroundTarget = {
      position: { x: 0, y: 64, z: 0 },
      yaw: Math.PI / 2,
      // Moving West (-X), toward bot b2 / centroid (-1, 0)
      velocity: { x: -0.25, y: 0, z: 0 },
    };
    expect(detectEscape(charging, bots).isEscaping).toBe(false);
  });

  test("detects escape when target sprints away from centroid or breaches ring", () => {
    const fleeing: SurroundTarget = {
      position: { x: 2, y: 64, z: 0 },
      yaw: -Math.PI / 2,
      // Moving East (+X), away from centroid (-1, 0)
      velocity: { x: 0.28, y: 0, z: 0 },
    };
    const detection = detectEscape(fleeing, bots);
    expect(detection.isEscaping).toBe(true);
    expect(detection.escapeYaw).toBeCloseTo(-Math.PI / 2, 6);
    expect(detection.confidence).toBeGreaterThan(0.5);

    const breached: SurroundTarget = {
      position: { x: 6, y: 64, z: 0 },
      yaw: -Math.PI / 2,
      velocity: { x: 0.14, y: 0, z: 0 },
    };
    const breachDetection = detectEscape(breached, bots);
    expect(breachDetection.isEscaping).toBe(true);
    expect(breachDetection.reason).toBe("ring_breached");
  });

  test("reassignSurround places front interceptor ahead of fleeing target", () => {
    const fleeingTarget: SurroundTarget = {
      position: { x: 2, y: 64, z: 0 },
      yaw: 0, // looking North, but actually fleeing East (+X)
      velocity: { x: 0.3, y: 0, z: 0 },
    };

    const result = reassignSurround(fleeingTarget, bots, {
      previousSlots: { b1: 0, b2: 1, b3: 2 },
      interceptLeadTicks: 4,
    });

    expect(result.escape.isEscaping).toBe(true);
    expect(result.reassigned).toBe(true);

    const frontSlot = result.slots.find((s) => s.role === "front");
    expect(frontSlot).toBeDefined();
    // Target is at x=2 moving +0.3/tick * 4 = 3.2, front slot is +3.0 further East -> ~6.2
    expect(frontSlot!.position.x).toBeGreaterThan(5.5);
  });
});

describe("pvp/surround regression: non-finite and degenerate inputs", () => {
  const finiteTarget: SurroundTarget = {
    position: { x: 0, y: 64, z: 0 },
    yaw: 0,
  };

  test("assignSurroundSlots fails closed on a NaN target position", () => {
    const bots: SurroundBot[] = [
      { id: "bot", position: { x: 0, y: 64, z: -3 } },
    ];

    const result = assignSurroundSlots(
      { position: { x: Number.NaN, y: 64, z: 0 }, yaw: 0 },
      bots,
    );

    expect(result.slots).toEqual([]);
    expect(result.assignments).toEqual([]);
    expect(result.unassignedBotIds).toEqual(["bot"]);
  });

  test("skips bots with NaN positions instead of poisoning the solver", () => {
    const bots: SurroundBot[] = [
      { id: "ok", position: { x: 0, y: 64, z: -3.2 } },
      { id: "bad", position: { x: Number.NaN, y: 64, z: 0 } },
    ];

    const result = assignSurroundSlots(finiteTarget, bots);

    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]?.botId).toBe("ok");
    expect(result.unassignedBotIds).toEqual(["bad"]);
    for (const assignment of result.assignments) {
      expect(Number.isFinite(assignment.cost)).toBe(true);
      expect(Number.isFinite(assignment.distanceToSlot)).toBe(true);
      expect(Number.isFinite(assignment.approach.position.x)).toBe(true);
      expect(Number.isFinite(assignment.approach.position.z)).toBe(true);
    }
  });

  test("detectEscape with speedThreshold <= 0 keeps confidence finite", () => {
    const target: SurroundTarget = {
      position: { x: 2, y: 64, z: 0 },
      yaw: -Math.PI / 2,
      velocity: { x: 0.28, y: 0, z: 0 },
    };
    const bots: SurroundBot[] = [
      { id: "b1", position: { x: 0, y: 64, z: -3 } },
    ];

    for (const speedThreshold of [0, -1]) {
      const detection = detectEscape(target, bots, { speedThreshold });
      expect(Number.isFinite(detection.confidence)).toBe(true);
      expect(detection.confidence).toBeGreaterThanOrEqual(0);
      expect(detection.confidence).toBeLessThanOrEqual(1);
      expect(detection.speedXZ).toBeCloseTo(0.28, 6);
      expect(detection.isEscaping).toBe(true);
    }
  });

  test("detectEscape with a NaN velocity reports no escape and no NaN", () => {
    const target: SurroundTarget = {
      position: { x: 0, y: 64, z: 0 },
      yaw: 0,
      velocity: { x: Number.NaN, y: 0, z: Number.NaN },
    };
    const bots: SurroundBot[] = [
      { id: "b1", position: { x: 0, y: 64, z: -3 } },
    ];

    const detection = detectEscape(target, bots);
    expect(detection.isEscaping).toBe(false);
    expect(detection.speedXZ).toBe(0);
    expect(Number.isFinite(detection.confidence)).toBe(true);
  });

  test("normalizeAngle and clampRadius tolerate NaN", () => {
    expect(normalizeAngle(Number.NaN)).toBe(0);
    expect(clampRadius(Number.NaN)).toBe(MIN_SURROUND_RADIUS);
  });

  test("a NaN target yaw falls back to zero instead of producing NaN slots", () => {
    const result = assignSurroundSlots(
      {
        position: { x: 0, y: 64, z: 0 },
        yaw: Number.NaN,
      },
      [{ id: "bot", position: { x: 0, y: 64, z: -3.2 } }],
    );

    expect(result.slots).toHaveLength(1);
    for (const slot of result.slots) {
      expect(Number.isFinite(slot.relativeAngle)).toBe(true);
      expect(Number.isFinite(slot.worldAngle)).toBe(true);
      expect(Number.isFinite(slot.position.x)).toBe(true);
      expect(Number.isFinite(slot.position.z)).toBe(true);
    }
    expect(result.assignments).toHaveLength(1);
    expect(Number.isFinite(result.assignments[0]!.cost)).toBe(true);
  });
});
