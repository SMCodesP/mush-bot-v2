import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import {
  applyAimNoise,
  clampAngles,
  clampPitch,
  computeLeadTicks,
  estimateKnockback,
  MAX_PITCH,
  MIN_PITCH,
  normalizeYaw,
  predictAim,
  predictPosition,
  shortestAngleDiff,
} from "../../src/pvp/predict";

describe("pvp/predict", () => {
  describe("predictPosition", () => {
    test("returns non-mutating clone when leadTicks is 0", () => {
      const pos = new Vec3(10, 64, -5);
      const vel = new Vec3(0.3, 0.1, -0.2);

      const predicted = predictPosition({
        position: pos,
        velocity: vel,
        pingMs: 0,
        reactionMs: 0,
      });

      expect(predicted.x).toBe(10);
      expect(predicted.y).toBe(64);
      expect(predicted.z).toBe(-5);
      expect(predicted).not.toBe(pos);
      expect(pos.x).toBe(10);
    });

    test("predicts linear position from velocity and ping", () => {
      const pos = new Vec3(0, 64, 0);
      const vel = new Vec3(0.2, 0, -0.1);

      // 150ms = 3 ticks -> (0.6, 0, -0.3)
      const predicted = predictPosition({
        position: pos,
        velocity: vel,
        pingMs: 150,
        physics: { usePhysics: false },
      });

      expect(predicted.x).toBeCloseTo(0.6, 6);
      expect(predicted.y).toBeCloseTo(64, 6);
      expect(predicted.z).toBeCloseTo(-0.3, 6);
    });

    test("applies Minecraft air drag and gravity when usePhysics is true", () => {
      const pos = new Vec3(0, 70, 0);
      const vel = new Vec3(0.5, 0, 0);

      // 100ms = 2 ticks:
      // tick 1: pos.x = 0.5, pos.y = 70, vel.y = (0 - 0.08) * 0.98 = -0.0784, vel.x = 0.5 * 0.91 = 0.455
      // tick 2: pos.x = 0.955, pos.y = 69.9216
      const predicted = predictPosition({
        position: pos,
        velocity: vel,
        pingMs: 100,
        physics: { usePhysics: true, onGround: false },
      });

      expect(predicted.x).toBeCloseTo(0.955, 6);
      expect(predicted.y).toBeCloseTo(69.9216, 6);
      expect(predicted.z).toBeCloseTo(0, 6);
    });

    test("caps lead ticks at maxLeadTicks on lag spikes", () => {
      const predicted = predictPosition({
        position: new Vec3(0, 64, 0),
        velocity: new Vec3(1, 0, 0),
        pingMs: 5000,
        maxLeadTicks: 5,
        physics: { usePhysics: false },
      });

      expect(predicted.x).toBeCloseTo(5, 6);
    });
  });

  describe("knockback compensation", () => {
    test("estimateKnockback computes normalized XZ direction with sprint multiplier", () => {
      const attacker = new Vec3(0, 64, 0);
      const target = new Vec3(3, 64, 4); // 3-4-5 triangle -> dir (0.6, 0, 0.8)

      const kb = estimateKnockback(attacker, target, {
        horizontalImpulse: 0.4,
        verticalImpulse: 0.36,
        sprintMultiplier: 1.5,
      });

      expect(kb.x).toBeCloseTo(0.6 * 0.4 * 1.5, 6);
      expect(kb.y).toBeCloseTo(0.36, 6);
      expect(kb.z).toBeCloseTo(0.8 * 0.4 * 1.5, 6);
    });

    test("predictAim compensates both target and self knockback", () => {
      const origin = new Vec3(0, 65.62, 0);
      const target = new Vec3(0, 64, -3);

      const withoutKb = predictAim({
        origin,
        targetPosition: target,
        targetVelocity: new Vec3(0, 0, 0),
        pingMs: 100,
        targetAimOffsetY: 1.62,
      });

      const withTargetKb = predictAim({
        origin,
        targetPosition: target,
        targetVelocity: new Vec3(0, 0, 0),
        targetKnockback: new Vec3(0.4, 0.36, -0.4),
        pingMs: 100,
        targetAimOffsetY: 1.62,
      });

      // Target knocked up and to +X -> predicted target Y > withoutKb, pitch > withoutKb
      expect(withTargetKb.predictedTarget.y).toBeGreaterThan(
        withoutKb.predictedTarget.y
      );
      expect(withTargetKb.predictedTarget.x).toBeGreaterThan(0);
      expect(withTargetKb.pitch).toBeGreaterThan(withoutKb.pitch);

      // Self knocked backward (+Z) and upward -> predictedOrigin shifts
      const withSelfKb = predictAim({
        origin,
        selfKnockback: new Vec3(0, 0.4, 0.5),
        targetPosition: target,
        targetVelocity: new Vec3(0, 0, 0),
        pingMs: 100,
        targetAimOffsetY: 1.62,
      });

      expect(withSelfKb.predictedOrigin.y).toBeGreaterThan(origin.y);
      expect(withSelfKb.predictedOrigin.z).toBeGreaterThan(origin.z);
      expect(withSelfKb.distance).toBeGreaterThan(withoutKb.distance);
    });
  });

  describe("aim lead and human noise", () => {
    test("leads moving target ahead of its current position", () => {
      const origin = new Vec3(0, 65.62, 0);
      const targetPos = new Vec3(0, 64, -4);

      const staticAim = predictAim({
        origin,
        targetPosition: targetPos,
        targetVelocity: new Vec3(0, 0, 0),
        pingMs: 150,
        targetAimOffsetY: 1.62,
      });

      const movingAim = predictAim({
        origin,
        targetPosition: targetPos,
        targetVelocity: new Vec3(0.25, 0, 0),
        pingMs: 150,
        targetAimOffsetY: 1.62,
      });

      expect(movingAim.predictedTarget.x).toBeGreaterThan(0);
      expect(movingAim.rawYaw).not.toBeCloseTo(staticAim.rawYaw, 3);
    });

    test("reactionMs increases leadTicks deterministically", () => {
      expect(computeLeadTicks(100, 150)).toBeCloseTo(5, 6);

      const result = predictAim({
        origin: new Vec3(0, 65.62, 0),
        targetPosition: new Vec3(0, 64, -4),
        targetVelocity: new Vec3(0.2, 0, 0),
        pingMs: 100,
        humanNoise: {
          reactionMs: 150,
          aimError: 0,
        },
        physics: { usePhysics: false },
      });

      expect(result.leadTicks).toBeCloseTo(5, 6);
      expect(result.predictedTarget.x).toBeCloseTo(1.0, 6);
    });

    test("aimError applies bounded angular noise via injectable rng", () => {
      const base = { yaw: 0.5, pitch: 0.1 };

      // rng = 1 -> +1 * aimError
      const maxPos = applyAimNoise(base, {
        aimError: 0.1,
        aimErrorPitch: 0.05,
        rng: () => 1,
      });
      expect(maxPos.yaw).toBeCloseTo(0.6, 6);
      expect(maxPos.pitch).toBeCloseTo(0.15, 6);

      // rng = 0 -> -1 * aimError
      const maxNeg = applyAimNoise(base, {
        aimError: 0.1,
        aimErrorPitch: 0.05,
        rng: () => 0,
      });
      expect(maxNeg.yaw).toBeCloseTo(0.4, 6);
      expect(maxNeg.pitch).toBeCloseTo(0.05, 6);

      // rng = 0.5 -> 0 noise
      const center = applyAimNoise(base, {
        aimError: 0.1,
        aimErrorPitch: 0.05,
        rng: () => 0.5,
      });
      expect(center.yaw).toBeCloseTo(0.5, 6);
      expect(center.pitch).toBeCloseTo(0.1, 6);
    });
  });

  describe("yaw and pitch clamping", () => {
    test("normalizeYaw wraps into [-PI, PI] and shortestAngleDiff crosses seam", () => {
      expect(normalizeYaw(Math.PI + 0.2)).toBeCloseTo(-Math.PI + 0.2, 6);
      expect(normalizeYaw(-Math.PI - 0.3)).toBeCloseTo(Math.PI - 0.3, 6);
      expect(shortestAngleDiff(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(
        0.2,
        6
      );
    });

    test("clampPitch enforces [-PI/2, PI/2]", () => {
      expect(clampPitch(2.5)).toBe(MAX_PITCH);
      expect(clampPitch(-2.5)).toBe(MIN_PITCH);
      expect(clampPitch(0.4)).toBe(0.4);
    });

    test("clampAngles limits yaw and pitch delta per step across PI seam", () => {
      const clamped = clampAngles(
        { yaw: -Math.PI + 0.1, pitch: 1.8 },
        { maxYawDelta: 0.15, maxPitchDelta: 0.2 },
        { yaw: Math.PI - 0.1, pitch: 0.5 }
      );

      // Shortest diff from (PI - 0.1) to (-PI + 0.1) is +0.2, clamped to +0.15 -> -PI + 0.05
      expect(clamped.yaw).toBeCloseTo(-Math.PI + 0.05, 6);
      expect(clamped.pitch).toBeCloseTo(0.7, 6);
    });

    test("predictAim clamps pitch even with large aimError", () => {
      const res = predictAim({
        origin: new Vec3(0, 64, 0),
        targetPosition: new Vec3(0, 80, -0.01),
        targetVelocity: new Vec3(0, 0, 0),
        humanNoise: { aimError: 0.5, rng: () => 1 },
      });

      expect(res.pitch).toBeLessThanOrEqual(MAX_PITCH);
      expect(res.pitch).toBeGreaterThanOrEqual(MIN_PITCH);
    });
  });
});

describe("pvp/predict regression: non-finite and degenerate inputs", () => {
  test("computeLeadTicks tolerates NaN and Infinity", () => {
    expect(computeLeadTicks(Number.NaN, Number.NaN)).toBe(0);
    expect(computeLeadTicks(Number.POSITIVE_INFINITY, 0)).toBe(0);
    expect(computeLeadTicks(150, 0, Number.NaN)).toBeCloseTo(3, 6);
  });

  test("predictPosition treats a NaN lead time as zero instead of returning NaN", () => {
    const predicted = predictPosition({
      position: new Vec3(1, 64, 2),
      velocity: new Vec3(0.3, 0, -0.2),
      leadTicks: Number.NaN,
    });

    expect(predicted.x).toBe(1);
    expect(predicted.y).toBe(64);
    expect(predicted.z).toBe(2);
  });

  test("predictPosition ignores non-finite physics options", () => {
    const predicted = predictPosition({
      position: new Vec3(0, 70, 0),
      velocity: new Vec3(0.5, 0, 0),
      pingMs: 100,
      physics: {
        usePhysics: true,
        onGround: false,
        gravity: Number.NaN,
        horizontalDrag: Number.NaN,
        verticalDrag: Number.NaN,
      },
    });

    expect(Number.isFinite(predicted.x)).toBe(true);
    expect(Number.isFinite(predicted.y)).toBe(true);
    expect(predicted.x).toBeCloseTo(0.955, 6);
    expect(predicted.y).toBeCloseTo(69.9216, 6);
  });

  test("normalizeYaw and clampPitch never return NaN", () => {
    expect(normalizeYaw(Number.NaN)).toBe(0);
    expect(clampPitch(Number.NaN)).toBe(0);
    expect(clampPitch(Number.POSITIVE_INFINITY)).toBe(MAX_PITCH);
    expect(clampPitch(Number.NEGATIVE_INFINITY)).toBe(MIN_PITCH);
  });

  test("predictAim keeps current angles for coincident points (zero distance)", () => {
    const origin = new Vec3(0, 65.62, 0);
    const result = predictAim({
      origin,
      targetPosition: new Vec3(0, 64, 0),
      targetVelocity: new Vec3(0, 0, 0),
      targetAimOffsetY: 1.62,
      currentAngles: { yaw: 0.75, pitch: -0.1 },
    });

    expect(result.distance).toBe(0);
    expect(result.yaw).toBeCloseTo(0.75, 6);
    expect(result.pitch).toBeCloseTo(-0.1, 6);
    expect(Number.isFinite(result.rawYaw)).toBe(true);
    expect(Number.isFinite(result.rawPitch)).toBe(true);
  });

  test("predictAim stays finite with NaN target state", () => {
    const result = predictAim({
      origin: new Vec3(0, 65.62, 0),
      targetPosition: new Vec3(Number.NaN, 64, 0),
      targetVelocity: new Vec3(Number.NaN, 0, Number.NaN),
      pingMs: 100,
      targetAimOffsetY: 1.62,
    });

    expect(Number.isFinite(result.yaw)).toBe(true);
    expect(Number.isFinite(result.pitch)).toBe(true);
    expect(Number.isFinite(result.distance)).toBe(true);
  });

  test("estimateKnockback falls back to a vertical impulse on NaN direction", () => {
    const kb = estimateKnockback(
      new Vec3(Number.NaN, 64, 0),
      new Vec3(0, 64, 0),
    );

    expect(kb.x).toBe(0);
    expect(kb.z).toBe(0);
    expect(kb.y).toBeCloseTo(0.36, 6);
  });
});
