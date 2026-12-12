import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import {
  candidateFromPerception,
  candidatesFromPerception,
  classifyTarget,
  computeRawThreat,
  DEFAULT_TARGET_SELECTOR_CONFIG,
  isEligibleTarget,
  rankTargets,
  scoreTarget,
  TargetSelector,
  type TargetCandidate,
} from "../../src/pvp/target.ts";
import { makeSnapshot, player } from "./fixtures.ts";

function candidate(
  id: string,
  distance: number,
  overrides: Partial<TargetCandidate> = {},
): TargetCandidate {
  return {
    id,
    distance,
    health: 20,
    maxHealth: 20,
    heldItem: "diamond_sword",
    isHostile: true,
    ...overrides,
  };
}

describe("pvp/target eligibility", () => {
  test("rejects parties, leaders, dead and out-of-range candidates", () => {
    expect(isEligibleTarget(candidate("enemy", 3))).toBe(true);
    expect(isEligibleTarget(candidate("party", 3, { isParty: true }))).toBe(false);
    expect(isEligibleTarget(candidate("leader", 3, { isLeader: true }))).toBe(false);
    expect(isEligibleTarget(candidate("dead", 3, { health: 0 }))).toBe(false);
    expect(isEligibleTarget(candidate("gone", 3, { alive: false }))).toBe(false);
    expect(isEligibleTarget(candidate("friendly", 3, { isHostile: false }))).toBe(false);
    expect(isEligibleTarget(candidate("far", 30))).toBe(false);
    expect(
      isEligibleTarget(candidate("protected", 3, { targetable: false })),
    ).toBe(false);
  });

  test("classifies 1.8.9 held items", () => {
    expect(classifyTarget("bow")).toBe("archer");
    expect(classifyTarget("diamond_sword")).toBe("melee");
    expect(classifyTarget("iron_axe")).toBe("melee");
    expect(classifyTarget("potion")).toBe("healer");
    expect(classifyTarget("golden_apple")).toBe("healer");
    expect(classifyTarget("blaze_rod")).toBe("mage");
    expect(classifyTarget(null)).toBe("unknown");
  });
});

describe("pvp/target scoring", () => {
  test("prefers low-health targets when every other axis is equal", () => {
    const healthy = scoreTarget(candidate("healthy", 3));
    const hurt = scoreTarget(candidate("hurt", 3, { health: 4 }));
    expect(hurt.score).toBeGreaterThan(healthy.score);
  });

  test("prefers recent attackers over a closer passive player", () => {
    const passive = scoreTarget(candidate("passive", 4));
    const attacker = scoreTarget(
      candidate("attacker", 8, {
        threat: {
          damageToSelf: 6,
          lastAttackedSelfAt: 900,
          isRecentAttacker: true,
          hasLineOfSight: true,
        },
      }),
      DEFAULT_TARGET_SELECTOR_CONFIG,
      1000,
    );
    expect(attacker.score).toBeGreaterThan(passive.score);
    expect(attacker.threatScore).toBeGreaterThan(0);
  });

  test("prefers isolated targets over ones with peelers nearby", () => {
    const alone = scoreTarget(candidate("alone", 3, { isolation: 0 }));
    const guarded = scoreTarget(candidate("guarded", 3, { isolation: 3 }));
    expect(alone.score).toBeGreaterThan(guarded.score);
  });

  test("prioritizes healers and archers over melee", () => {
    const melee = scoreTarget(candidate("melee", 3, { heldItem: "diamond_sword" }));
    const archer = scoreTarget(candidate("archer", 3, { heldItem: "bow" }));
    const healer = scoreTarget(candidate("healer", 3, { heldItem: "potion" }));
    expect(archer.score).toBeGreaterThan(melee.score);
    expect(healer.score).toBeGreaterThan(archer.score);
  });

  test("penalizes over-focusing one target", () => {
    const free = scoreTarget(candidate("free", 3, { focus: 1 }));
    const crowded = scoreTarget(candidate("crowded", 3, { focus: 5 }));
    expect(free.score).toBeGreaterThan(crowded.score);
    expect(crowded.breakdown.focusPenalty).toBeGreaterThan(0);
  });

  test("rankTargets filters invalid targets and breaks ties by distance", () => {
    const ranked = rankTargets(
      [
        candidate("party", 2, { isParty: true }),
        candidate("near", 3),
        candidate("far", 8),
      ],
      DEFAULT_TARGET_SELECTOR_CONFIG,
      1000,
    );
    expect(ranked.map((entry) => entry.candidate.id)).toEqual(["near", "far"]);
  });

  test("computeRawThreat decays with the memory window", () => {
    const threat = { lastAttackedSelfAt: 1000, explicit: 10 };
    const fresh = computeRawThreat(threat, 1200);
    const stale = computeRawThreat(threat, 9000);
    expect(fresh).toBeGreaterThan(stale);
    expect(stale).toBe(10);
  });
});

describe("pvp/target TargetSelector hysteresis", () => {
  test("holds the current target while scores are close", () => {
    const selector = new TargetSelector();
    const first = selector.select(
      [
        candidate("a", 3, { threat: { explicit: 10 } }),
        candidate("b", 4, { threat: { explicit: 5 } }),
      ],
      { now: 1000 },
    );
    expect(first.target?.id).toBe("a");

    const second = selector.select(
      [
        candidate("a", 3, { threat: { explicit: 10 } }),
        candidate("b", 4, { threat: { explicit: 25 } }),
      ],
      { now: 3000 },
    );
    expect(second.target?.id).toBe("a");
    expect(second.reason).toBe("target_held_hysteresis");
  });

  test("switches once the new target is clearly better after min hold", () => {
    const selector = new TargetSelector();
    selector.select(
      [
        candidate("a", 3, { threat: { explicit: 10 } }),
        candidate("b", 4),
      ],
      { now: 1000 },
    );

    const duringHold = selector.select(
      [
        candidate("a", 11, { threat: { explicit: 10 } }),
        candidate("b", 4, { threat: { explicit: 100 } }),
      ],
      { now: 1200 },
    );
    expect(duringHold.target?.id).toBe("a");
    expect(duringHold.reason).toBe("target_held_min_duration");

    const afterHold = selector.select(
      [
        candidate("a", 11, { threat: { explicit: 10 } }),
        candidate("b", 4, { threat: { explicit: 100 } }),
      ],
      { now: 3000 },
    );
    expect(afterHold.target?.id).toBe("b");
    expect(afterHold.reason).toBe("target_switched");
  });

  test("replaces a target that disappeared or died", () => {
    const selector = new TargetSelector();
    selector.select([candidate("a", 3), candidate("b", 5)], { now: 1000 });

    const replaced = selector.select([candidate("b", 5)], { now: 1100 });
    expect(replaced.target?.id).toBe("b");
    expect(replaced.reason).toBe("target_replaced");
  });

  test("returns no target when nothing is eligible and clears state", () => {
    const selector = new TargetSelector();
    selector.select([candidate("a", 3)], { now: 1000 });
    const empty = selector.select([candidate("a", 30)], { now: 2000 });
    expect(empty.target).toBeNull();
    expect(empty.reason).toBe("no_eligible_target");
    expect(selector.getCurrentTargetId()).toBeNull();
  });
});

describe("pvp/target perception adapter", () => {
  test("maps threat, isolation, focus and health from a snapshot", () => {
    const attacker = player({
      username: "attacker",
      entityId: 2,
      position: new Vec3(0, 64, 3),
    });
    const peeler = player({
      username: "peeler",
      entityId: 3,
      position: new Vec3(0, 64, 5),
    });
    const peeler2 = player({
      username: "peeler2",
      entityId: 4,
      position: new Vec3(0.5, 64, 3.5),
    });
    const ally = player({
      username: "ally",
      entityId: 5,
      isParty: true,
      isHostile: false,
      position: new Vec3(0.5, 64, 2.5),
    });

    const snap = makeSnapshot(1000, [attacker, peeler, peeler2, ally], {
      attackers: [
        {
          username: "attacker",
          entityId: 2,
          lastHitAt: 900,
          hitCount: 2,
          totalDamage: 6,
          inferred: false,
          distance: 3,
        },
      ],
      lastDamage: {
        timestamp: 900,
        amount: 6,
        source: "both",
        attackerUsername: "attacker",
        attackerEntityId: 2,
        inferred: false,
      },
      party: [
        { username: "ally", online: true, inRange: true, player: ally },
      ],
    });

    const mapped = candidateFromPerception(attacker, snap, {
      targetHealth: (p) => (p.entityId === 2 ? 12 : undefined),
    });

    expect(mapped.id).toBe("2");
    expect(mapped.health).toBe(12);
    expect(mapped.isolation).toBe(2);
    expect(mapped.focus).toBe(2);
    expect(mapped.threat?.isRecentAttacker).toBe(true);
    expect(mapped.threat?.damageToSelf).toBe(6);
    expect(scoreTarget(mapped, DEFAULT_TARGET_SELECTOR_CONFIG, snap.timestamp).score).toBeGreaterThan(0);
  });

  test("selects the perceived attacker and never the party member", () => {
    const attacker = player({
      username: "attacker",
      entityId: 2,
      position: new Vec3(0, 64, 3),
      lookingAtMe: true,
    });
    const ally = player({
      username: "ally",
      entityId: 5,
      isParty: true,
      isHostile: false,
      position: new Vec3(0.5, 64, 2),
    });
    const snap = makeSnapshot(1000, [attacker, ally], {
      party: [{ username: "ally", online: true, inRange: true, player: ally }],
      attackers: [
        {
          username: "attacker",
          entityId: 2,
          lastHitAt: 950,
          hitCount: 1,
          totalDamage: 4,
          inferred: false,
          distance: 3,
        },
      ],
    });

    const candidates = candidatesFromPerception(snap);
    const selection = new TargetSelector().select(candidates, { now: snap.timestamp });
    expect(selection.target?.id).toBe("2");
    expect(selection.ranked.some((entry) => entry.candidate.id === "5")).toBe(false);
  });
});

describe("pvp/target focus limit", () => {
  test("does not penalize focus up to maxFocusPerTarget (3)", () => {
    const two = scoreTarget(candidate("two", 3, { focus: 2 }));
    const three = scoreTarget(candidate("three", 3, { focus: 3 }));
    const four = scoreTarget(candidate("four", 3, { focus: 4 }));

    expect(two.breakdown.focusPenalty).toBe(0);
    expect(three.breakdown.focusPenalty).toBe(0);
    expect(four.breakdown.focusPenalty).toBeCloseTo(
      DEFAULT_TARGET_SELECTOR_CONFIG.focusPenalty,
      6,
    );
    expect(three.score).toBeGreaterThan(four.score);
  });

  test("honors a custom maxFocusPerTarget", () => {
    const config = {
      ...DEFAULT_TARGET_SELECTOR_CONFIG,
      maxFocusPerTarget: 2,
      focusPenalty: 2,
    };
    expect(
      scoreTarget(candidate("at-limit", 3, { focus: 2 }), config).breakdown
        .focusPenalty,
    ).toBe(0);
    expect(
      scoreTarget(candidate("over-limit", 3, { focus: 3 }), config).breakdown
        .focusPenalty,
    ).toBe(2);
  });

  test("ties focus on the target to the fourth attacker in a squad selection", () => {
    const selector = new TargetSelector();
    const crowded = candidate("crowded", 3, { focus: 4 });
    const free = candidate("free", 5, { focus: 1 });
    const selection = selector.select([crowded, free], { now: 1000 });
    expect(selection.target?.id).toBe("free");
  });

  test("caps focus penalty so 50-bot squads do not saturate scores to 0", () => {
    const highThreat = candidate("threat", 4, {
      focus: 50,
      threat: { explicit: 100, isRecentAttacker: true },
    });
    const passive = candidate("passive", 2, { focus: 50 });

    const ranked = rankTargets(
      [passive, highThreat],
      DEFAULT_TARGET_SELECTOR_CONFIG,
      1000,
    );
    expect(ranked[0]?.candidate.id).toBe("threat");
    expect(ranked[0]?.score).toBeGreaterThan(0);
  });

  test("excludes human leader from candidateFromPerception focus count", () => {
    const enemy = player({
      username: "enemy",
      entityId: 2,
      position: new Vec3(0, 64, 3),
    });
    const leader = player({
      username: "leader",
      entityId: 99,
      isParty: true,
      isLeader: true,
      isHostile: false,
      position: new Vec3(0, 64, 2.5),
    });
    const snap = makeSnapshot(1000, [enemy, leader], {
      leader,
      party: [{ username: "leader", online: true, inRange: true, player: leader }],
    });

    const mapped = candidateFromPerception(enemy, snap);
    // Only self (distance 3 <= 5) counts toward focus, not the human leader.
    expect(mapped.focus).toBe(1);
  });
});

describe("pvp/target numeric hardening", () => {
  test("rejects non-finite distances and falls back for invalid maxDistance", () => {
    expect(isEligibleTarget(candidate("nan", Number.NaN))).toBe(false);
    expect(isEligibleTarget(candidate("inf", Number.POSITIVE_INFINITY))).toBe(false);
    expect(isEligibleTarget(candidate("neg-inf", Number.NEGATIVE_INFINITY))).toBe(false);

    expect(
      isEligibleTarget(candidate("near", 3), { maxDistance: Number.NaN }),
    ).toBe(true);
    expect(
      isEligibleTarget(candidate("far", 30), { maxDistance: Number.NaN }),
    ).toBe(false);
  });

  test("scoreTarget stays finite with NaN/Infinity candidate fields", () => {
    const bad = candidate("bad", 3, {
      health: Number.NaN,
      maxHealth: Number.POSITIVE_INFINITY,
      isolation: Number.NaN,
      focus: Number.POSITIVE_INFINITY,
      threat: {
        explicit: Number.NaN,
        damageToSelf: Number.NaN,
        damageToLeader: Number.POSITIVE_INFINITY,
      },
    });

    const scored = scoreTarget(bad, DEFAULT_TARGET_SELECTOR_CONFIG, Number.NaN);
    expect(Number.isFinite(scored.score)).toBe(true);
    expect(scored.score).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(scored.threatScore)).toBe(true);
    expect(Number.isFinite(scored.breakdown.total)).toBe(true);
    expect(Number.isFinite(scored.breakdown.focusPenalty)).toBe(true);
  });

  test("scoreTarget survives a fully poisoned config", () => {
    const config = {
      ...DEFAULT_TARGET_SELECTOR_CONFIG,
      maxDistance: Number.NaN,
      maxThreat: Number.NaN,
      switchMargin: Number.NaN,
      switchDelta: Number.NaN,
      minHoldMs: Number.NaN,
      maxFocusPerTarget: Number.NaN,
      focusPenalty: Number.NaN,
      maxFocusPenalty: Number.POSITIVE_INFINITY,
      isolationRadius: Number.NaN,
      weights: {
        distance: Number.NaN,
        threat: Number.POSITIVE_INFINITY,
        health: Number.NaN,
        isolation: Number.NEGATIVE_INFINITY,
        class: Number.NaN,
      },
      classPriority: {
        healer: Number.NaN,
        archer: Number.NaN,
        mage: Number.NaN,
        melee: Number.NaN,
        unknown: Number.NaN,
      },
    };

    const scored = scoreTarget(candidate("poisoned", 3), config);
    expect(Number.isFinite(scored.score)).toBe(true);
    expect(scored.score).toBeGreaterThanOrEqual(0);
  });

  test("selector sanitizes a poisoned config and handles a NaN clock", () => {
    const selector = new TargetSelector({
      maxDistance: Number.NaN,
      minHoldMs: Number.NaN,
      switchMargin: Number.NaN,
      switchDelta: Number.NaN,
      maxThreat: Number.NaN,
      maxFocusPerTarget: Number.NaN,
      focusPenalty: Number.NaN,
      isolationRadius: Number.NaN,
    });

    const selection = selector.select([candidate("a", 3)], {
      now: Number.NaN,
    });
    expect(selection.target?.id).toBe("a");
    expect(Number.isFinite(selection.score)).toBe(true);
  });

  test("perception adapter keeps threat finite when attacker data is NaN", () => {
    const enemy = player({
      username: "enemy",
      entityId: 2,
      position: new Vec3(0, 64, 3),
    });
    const snap = makeSnapshot(Number.NaN, [enemy], {
      attackers: [
        {
          username: "enemy",
          entityId: 2,
          lastHitAt: Number.NaN,
          hitCount: 1,
          totalDamage: Number.NaN,
          inferred: false,
          distance: 3,
        },
      ],
    });

    const mapped = candidateFromPerception(enemy, snap, {
      now: Number.NaN,
      targetHealth: () => Number.NaN,
    });
    const scored = scoreTarget(mapped, DEFAULT_TARGET_SELECTOR_CONFIG, Number.NaN);

    expect(Number.isFinite(scored.score)).toBe(true);
    expect(Number.isFinite(scored.threatScore)).toBe(true);
    expect(Number.isFinite(mapped.isolation ?? 0)).toBe(true);
    expect(Number.isFinite(mapped.focus ?? 0)).toBe(true);
  });
});
