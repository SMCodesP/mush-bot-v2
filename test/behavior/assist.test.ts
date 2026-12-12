import { describe, expect, test } from "bun:test";
import {
  AssistController,
  computeThreatScore,
  evaluateAssist,
  type PerceptionSnapshot,
} from "../../src/behavior/assist";

function makeSnapshot(overrides: Partial<PerceptionSnapshot> = {}): PerceptionSnapshot {
  return {
    now: 10_000,
    selfId: "bot-1",
    leaderId: "leader-1",
    partyIds: ["ally-1", "ally-2"],
    health: 20,
    players: [],
    selfHurt: null,
    leaderHurt: null,
    ...overrides,
  };
}

describe("src/behavior/assist", () => {
  test("returns IDLE when there is no recent threat", () => {
    const controller = new AssistController();
    const decision = controller.update(
      makeSnapshot({
        players: [
          { id: "enemy-1", distance: 6, hasLos: true },
        ],
      }),
    );

    expect(decision.state).toBe("IDLE");
    expect(decision.targetId).toBeNull();
    expect(decision.reason).toBe("no_recent_threat");
  });

  test("recent damage from nearby player with LOS triggers ENGAGE for N seconds", () => {
    const controller = new AssistController({ engageDurationMs: 4000 });

    // t = 10_000: bot takes damage
    const d1 = controller.update(
      makeSnapshot({
        now: 10_000,
        players: [{ id: "enemy-1", distance: 4, hasLos: true, lookingAtSelf: true }],
        selfHurt: { timestamp: 10_000, attackerId: "enemy-1", amount: 2 },
      }),
    );
    expect(d1.state).toBe("ENGAGE");
    expect(d1.targetId).toBe("enemy-1");

    // t = 13_500: still within 4000ms window even without new selfHurt event
    const d2 = controller.update(
      makeSnapshot({
        now: 13_500,
        players: [{ id: "enemy-1", distance: 5, hasLos: true }],
      }),
    );
    expect(d2.state).toBe("ENGAGE");
    expect(d2.targetId).toBe("enemy-1");

    // t = 14_001: N seconds elapsed -> back to IDLE
    const d3 = controller.update(
      makeSnapshot({
        now: 14_001,
        players: [{ id: "enemy-1", distance: 5, hasLos: true }],
      }),
    );
    expect(d3.state).toBe("IDLE");
    expect(d3.targetId).toBeNull();
  });

  test("does not start ENGAGE if nearby player lacks LOS or is out of range", () => {
    const controller = new AssistController({ maxEngageDistance: 10 });

    const noLos = controller.update(
      makeSnapshot({
        now: 10_000,
        players: [{ id: "enemy-wall", distance: 4, hasLos: false }],
        selfHurt: { timestamp: 10_000, attackerId: null, amount: 2 },
      }),
    );
    expect(noLos.state).toBe("IDLE");
    expect(noLos.targetId).toBeNull();

    const tooFar = controller.update(
      makeSnapshot({
        now: 10_500,
        players: [{ id: "enemy-far", distance: 15, hasLos: true }],
        selfHurt: { timestamp: 10_500, attackerId: null, amount: 2 },
      }),
    );
    expect(tooFar.state).toBe("IDLE");
    expect(tooFar.targetId).toBeNull();
  });

  test("leader attacked triggers ASSIST on the aggressor", () => {
    const controller = new AssistController({ assistDurationMs: 5000 });

    const d1 = controller.update(
      makeSnapshot({
        now: 20_000,
        players: [
          { id: "bystander", distance: 6, hasLos: true },
          { id: "aggressor", distance: 14, hasLos: true, lookingAtLeader: true },
        ],
        leaderHurt: { timestamp: 20_000, attackerId: "aggressor", amount: 3 },
      }),
    );
    expect(d1.state).toBe("ASSIST");
    expect(d1.targetId).toBe("aggressor");

    // Inferred aggressor when attackerId is null
    const controller2 = new AssistController({ assistDurationMs: 5000 });
    const d2 = controller2.update(
      makeSnapshot({
        now: 20_000,
        players: [
          { id: "bystander", distance: 8, hasLos: true },
          {
            id: "aggressor-inferred",
            distance: 10,
            hasLos: true,
            lookingAtLeader: true,
            damageToLeader: 4,
            lastAttackedLeaderAt: 20_000,
          },
        ],
        leaderHurt: { timestamp: 20_000, attackerId: null, amount: 4 },
      }),
    );
    expect(d2.state).toBe("ASSIST");
    expect(d2.targetId).toBe("aggressor-inferred");
  });

  test("prioritizes higher-threat player among multiple candidates", () => {
    const snapshot = makeSnapshot({
      now: 30_000,
      players: [
        { id: "low-threat", distance: 4, hasLos: true, threatScore: 5 },
        {
          id: "high-threat",
          distance: 7,
          hasLos: true,
          lookingAtSelf: true,
          damageToSelf: 6,
          lastAttackedSelfAt: 29_800,
          threatScore: 30,
        },
      ],
      selfHurt: { timestamp: 29_900, attackerId: null, amount: 3 },
    });

    const highScore = computeThreatScore(snapshot.players[1]!, snapshot);
    const lowScore = computeThreatScore(snapshot.players[0]!, snapshot);
    expect(highScore).toBeGreaterThan(lowScore);

    const { decision } = evaluateAssist(snapshot);
    expect(decision.state).toBe("ENGAGE");
    expect(decision.targetId).toBe("high-threat");
  });

  test("ignores party members, leader, and self even when they are closest or listed as attacker", () => {
    const controller = new AssistController();

    // Party member hits bot -> ignored, picks actual hostile enemy
    const d1 = controller.update(
      makeSnapshot({
        now: 40_000,
        players: [
          { id: "ally-1", distance: 1.5, hasLos: true, lookingAtSelf: true, damageToSelf: 10 },
          { id: "leader-1", distance: 2.0, hasLos: true, lookingAtSelf: true },
          { id: "bot-1", distance: 0, hasLos: true },
          { id: "enemy-real", distance: 6, hasLos: true },
        ],
        selfHurt: { timestamp: 40_000, attackerId: null, amount: 1 },
      }),
    );
    expect(d1.state).toBe("ENGAGE");
    expect(d1.targetId).toBe("enemy-real");

    // Explicit friendly fire from party member only -> no ENGAGE
    const controller2 = new AssistController();
    const d2 = controller2.update(
      makeSnapshot({
        now: 40_000,
        players: [{ id: "ally-2", distance: 2, hasLos: true }],
        selfHurt: { timestamp: 40_000, attackerId: "ally-2", amount: 2 },
      }),
    );
    expect(d2.state).toBe("IDLE");
    expect(d2.targetId).toBeNull();
  });

  test("hysteresis prevents rapid target switching on small threat differences or within hold window", () => {
    const controller = new AssistController({
      engageDurationMs: 5000,
      minTargetHoldMs: 1500,
      switchThreatRatio: 0.25,
      switchThreatDelta: 10,
    });

    // Lock onto enemy-A at t = 50_000
    const d1 = controller.update(
      makeSnapshot({
        now: 50_000,
        players: [
          { id: "enemy-A", distance: 4, hasLos: true, threatScore: 50 },
          { id: "enemy-B", distance: 5, hasLos: true, threatScore: 45 },
        ],
        selfHurt: { timestamp: 50_000, attackerId: "enemy-A", amount: 2 },
      }),
    );
    expect(d1.targetId).toBe("enemy-A");

    // At t = 50_500 (within minTargetHoldMs=1500), enemy-B surges massively -> still holds enemy-A
    const d2 = controller.update(
      makeSnapshot({
        now: 50_500,
        players: [
          { id: "enemy-A", distance: 4, hasLos: true, threatScore: 50 },
          { id: "enemy-B", distance: 3, hasLos: true, threatScore: 200 },
        ],
      }),
    );
    expect(d2.targetId).toBe("enemy-A");
    expect(d2.reason).toBe("engage_retaliation_hysteresis_hold");

    // At t = 52_000 (after hold window), enemy-B has only slightly higher score -> still holds enemy-A
    const d3 = controller.update(
      makeSnapshot({
        now: 52_000,
        players: [
          { id: "enemy-A", distance: 4, hasLos: true, threatScore: 50 },
          { id: "enemy-B", distance: 4, hasLos: true, threatScore: 55 },
        ],
      }),
    );
    expect(d3.targetId).toBe("enemy-A");
    expect(d3.reason).toBe("engage_retaliation_hysteresis_hold");

    // At t = 52_500 (after hold window), enemy-B clearly exceeds threshold -> switches to enemy-B
    const d4 = controller.update(
      makeSnapshot({
        now: 52_500,
        players: [
          { id: "enemy-A", distance: 4, hasLos: true, threatScore: 50 },
          { id: "enemy-B", distance: 3, hasLos: true, threatScore: 150, damageToSelf: 4 },
        ],
      }),
    );
    expect(d4.targetId).toBe("enemy-B");
    expect(d4.reason).toBe("engage_retaliation_target_switched");
  });

  test("switches immediately if locked target disappears or moves beyond drop distance", () => {
    const controller = new AssistController({
      maxEngageDistance: 10,
      dropDistanceMultiplier: 1.5, // drop at > 15
      minTargetHoldMs: 5000,
    });

    const d1 = controller.update(
      makeSnapshot({
        now: 60_000,
        players: [
          { id: "enemy-A", distance: 5, hasLos: true },
          { id: "enemy-B", distance: 6, hasLos: true },
        ],
        selfHurt: { timestamp: 60_000, attackerId: "enemy-A", amount: 2 },
      }),
    );
    expect(d1.targetId).toBe("enemy-A");

    // Even within minTargetHoldMs, if enemy-A is gone, switch to enemy-B
    const d2 = controller.update(
      makeSnapshot({
        now: 60_300,
        players: [{ id: "enemy-B", distance: 6, hasLos: true }],
      }),
    );
    expect(d2.state).toBe("ENGAGE");
    expect(d2.targetId).toBe("enemy-B");
  });

  test("ENGAGE takes priority over ASSIST and falls back to ASSIST when ENGAGE expires", () => {
    const controller = new AssistController({
      engageDurationMs: 2000,
      assistDurationMs: 5000,
    });

    // t = 70_000: both self and leader are attacked
    const d1 = controller.update(
      makeSnapshot({
        now: 70_000,
        players: [
          { id: "self-attacker", distance: 4, hasLos: true },
          { id: "leader-attacker", distance: 12, hasLos: true },
        ],
        selfHurt: { timestamp: 70_000, attackerId: "self-attacker", amount: 2 },
        leaderHurt: { timestamp: 70_000, attackerId: "leader-attacker", amount: 3 },
      }),
    );
    expect(d1.state).toBe("ENGAGE");
    expect(d1.targetId).toBe("self-attacker");

    // t = 72_500: ENGAGE expired (2.5s > 2s), ASSIST still active (2.5s <= 5s)
    // self-attacker is gone, leader-attacker is still around
    const d2 = controller.update(
      makeSnapshot({
        now: 72_500,
        players: [{ id: "leader-attacker", distance: 12, hasLos: true }],
      }),
    );
    expect(d2.state).toBe("ASSIST");
    expect(d2.targetId).toBe("leader-attacker");
  });

  test("returns IDLE and clears active lock when self is dead or below minSelfHealth", () => {
    const controller = new AssistController({ minSelfHealth: 4 });

    // Start ENGAGE at full health
    const d1 = controller.update(
      makeSnapshot({
        now: 80_000,
        health: 20,
        players: [{ id: "enemy-1", distance: 4, hasLos: true }],
        selfHurt: { timestamp: 80_000, attackerId: "enemy-1", amount: 2 },
      }),
    );
    expect(d1.state).toBe("ENGAGE");

    // Bot drops below minSelfHealth -> IDLE
    const d2 = controller.update(
      makeSnapshot({
        now: 80_500,
        health: 3,
        players: [{ id: "enemy-1", distance: 4, hasLos: true }],
      }),
    );
    expect(d2.state).toBe("IDLE");
    expect(d2.targetId).toBeNull();
    expect(d2.reason).toBe("self_low_health");

    // Bot dies (health <= 0 or isDead: true) -> IDLE with self_dead
    const d3 = controller.update(
      makeSnapshot({
        now: 81_000,
        health: 0,
        players: [{ id: "enemy-1", distance: 4, hasLos: true }],
        selfHurt: { timestamp: 81_000, attackerId: "enemy-1", amount: 5 },
      }),
    );
    expect(d3.state).toBe("IDLE");
    expect(d3.targetId).toBeNull();
    expect(d3.reason).toBe("self_dead");

    const d4 = controller.update(
      makeSnapshot({
        now: 81_500,
        health: 20,
        isAlive: false,
        players: [{ id: "enemy-1", distance: 4, hasLos: true }],
        selfHurt: { timestamp: 81_500, attackerId: "enemy-1", amount: 2 },
      }),
    );
    expect(d4.state).toBe("IDLE");
    expect(d4.reason).toBe("self_dead");
  });

  test("ignores dead, despawned, or invalid targets and drops locked target on death/despawn", () => {
    const controller = new AssistController({ minTargetHoldMs: 5000 });

    const d1 = controller.update(
      makeSnapshot({
        now: 90_000,
        players: [
          { id: "dead-health", distance: 2, hasLos: true, health: 0 },
          { id: "dead-flag", distance: 2, hasLos: true, isDead: true },
          { id: "despawned-flag", distance: 2, hasLos: true, despawned: true },
          { id: "invalid-flag", distance: 2, hasLos: true, isValid: false },
          { id: "enemy-alive", distance: 5, hasLos: true, health: 18 },
          { id: "enemy-backup", distance: 6, hasLos: true, health: 20 },
        ],
        selfHurt: { timestamp: 90_000, attackerId: null, amount: 2 },
      }),
    );
    expect(d1.state).toBe("ENGAGE");
    expect(d1.targetId).toBe("enemy-alive");

    // Locked target dies (health: 0) -> immediately switches to enemy-backup despite hold window
    const d2 = controller.update(
      makeSnapshot({
        now: 90_200,
        players: [
          { id: "enemy-alive", distance: 5, hasLos: true, health: 0 },
          { id: "enemy-backup", distance: 6, hasLos: true, health: 20 },
        ],
      }),
    );
    expect(d2.state).toBe("ENGAGE");
    expect(d2.targetId).toBe("enemy-backup");

    // Backup target despawns -> IDLE (no valid hostile target)
    const d3 = controller.update(
      makeSnapshot({
        now: 90_400,
        players: [{ id: "enemy-backup", distance: 6, hasLos: true, isValid: false }],
      }),
    );
    expect(d3.state).toBe("IDLE");
    expect(d3.targetId).toBeNull();
    expect(d3.reason).toBe("no_valid_hostile_target");
  });

  test("requires LOS to initiate ASSIST and drops locked target after losGraceMs", () => {
    const controller = new AssistController({
      assistDurationMs: 5000,
      losGraceMs: 800,
    });

    // Aggressor has no LOS -> ASSIST does not lock onto it
    const d1 = controller.update(
      makeSnapshot({
        now: 100_000,
        players: [{ id: "aggressor", distance: 10, hasLos: false, lookingAtLeader: true }],
        leaderHurt: { timestamp: 100_000, attackerId: "aggressor", amount: 3 },
      }),
    );
    expect(d1.state).toBe("IDLE");
    expect(d1.targetId).toBeNull();

    // Aggressor gains LOS -> ASSIST locks onto it
    const d2 = controller.update(
      makeSnapshot({
        now: 100_500,
        players: [{ id: "aggressor", distance: 10, hasLos: true, lookingAtLeader: true }],
      }),
    );
    expect(d2.state).toBe("ASSIST");
    expect(d2.targetId).toBe("aggressor");

    // Brief LOS flicker (500ms <= 800ms grace) -> still holds ASSIST
    const d3 = controller.update(
      makeSnapshot({
        now: 101_000,
        players: [{ id: "aggressor", distance: 10, hasLos: false }],
      }),
    );
    expect(d3.state).toBe("ASSIST");
    expect(d3.targetId).toBe("aggressor");

    // LOS lost beyond losGraceMs (101_500 - 100_500 = 1000ms > 800ms) -> drops target
    const d4 = controller.update(
      makeSnapshot({
        now: 101_500,
        players: [{ id: "aggressor", distance: 10, hasLos: false }],
      }),
    );
    expect(d4.state).toBe("IDLE");
    expect(d4.targetId).toBeNull();
  });

  test("sanitizes NaN/negative threat inputs without breaking ranking", () => {
    const snapshot = makeSnapshot({
      now: 110_000,
      players: [
        { id: "nan-enemy", distance: 6, hasLos: true, threatScore: Number.NaN, damageToSelf: -5 },
        { id: "real-enemy", distance: 4, hasLos: true, threatScore: 20 },
      ],
      selfHurt: { timestamp: 110_000, attackerId: null, amount: 2 },
    });

    const { decision } = evaluateAssist(snapshot);
    expect(decision.state).toBe("ENGAGE");
    expect(decision.targetId).toBe("real-enemy");
  });
});
