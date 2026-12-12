import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { normalizeAngle } from "../../src/pvp/surround";
import {
  runDuel,
  SimCombatController,
  TACTICAL_PVP_PROFILE,
  VANILLA_BASELINE_PROFILE,
  type CombatAction,
  type CombatController,
  type SimEntity,
} from "./sim";

const STATIONARY_PROFILE = {
  ...VANILLA_BASELINE_PROFILE,
  name: "stationary-probe",
  useWtap: false,
};

/** Controller that only walks toward a fixed XZ direction and never attacks. */
function moveController(dirX: number, dirZ: number): CombatController {
  const base = new SimCombatController(STATIONARY_PROFILE);
  return {
    profile: base.profile,
    decide(self: SimEntity): CombatAction {
      return {
        targetId: null,
        desiredPos: new Vec3(
          self.position.x + dirX,
          self.position.y,
          self.position.z + dirZ,
        ),
        sprint: false,
        jump: false,
        attemptAttack: false,
        useStew: false,
        wtap: false,
      };
    },
  };
}

/** Mineflayer yaw for a world XZ direction: forward = (-sin(yaw), -cos(yaw)). */
function yawForDirection(x: number, z: number): number {
  return normalizeAngle(Math.atan2(-x, -z));
}

describe("pvp/sim yaw convention", () => {
  const cases: { dirX: number; dirZ: number }[] = [
    { dirX: 0, dirZ: -1 }, // North
    { dirX: 0, dirZ: 1 }, // South
    { dirX: 1, dirZ: 0 }, // East
    { dirX: -1, dirZ: 0 }, // West
  ];

  for (const { dirX, dirZ } of cases) {
    test(`walking (${dirX}, ${dirZ}) sets Mineflayer yaw`, () => {
      const controller = moveController(dirX, dirZ);
      const result = runDuel("1v1", controller, controller, 4242);
      const expected = yawForDirection(dirX, dirZ);

      for (const entity of result.entities) {
        expect(entity.alive).toBe(true);
        expect(entity.yaw).toBeCloseTo(expected, 6);
        // Yaw must describe actual travel: forward = (-sin(yaw), -cos(yaw)).
        const forwardX = -Math.sin(entity.yaw);
        const forwardZ = -Math.cos(entity.yaw);
        expect(forwardX).toBeCloseTo(dirX, 6);
        expect(forwardZ).toBeCloseTo(dirZ, 6);
      }
    });
  }
});

describe("pvp/sim determinism", () => {
  test("runDuel is reproducible for a fixed seed", () => {
    const run = () =>
      runDuel(
        "5v5",
        new SimCombatController(TACTICAL_PVP_PROFILE),
        new SimCombatController(VANILLA_BASELINE_PROFILE),
        987654,
      );

    const first = run();
    const second = run();

    expect(second.winner).toBe(first.winner);
    expect(second.durationTicks).toBe(first.durationTicks);
    expect(
      second.entities.map((entity) => ({
        id: entity.id,
        health: entity.health,
        x: entity.position.x,
        y: entity.position.y,
        z: entity.position.z,
        yaw: entity.yaw,
        swings: entity.swings,
        hits: entity.hitsLanded,
      })),
    ).toEqual(
      first.entities.map((entity) => ({
        id: entity.id,
        health: entity.health,
        x: entity.position.x,
        y: entity.position.y,
        z: entity.position.z,
        yaw: entity.yaw,
        swings: entity.swings,
        hits: entity.hitsLanded,
      })),
    );
  });
});
