import { describe, expect, test } from "bun:test";
import { Vec3 } from "vec3";
import { distanceXZ } from "../../src/pvp/surround.ts";
import {
  computeFollowSlot,
  computeFollowSlots,
  createFollowBehavior,
  resolveFollowOptions,
  type FollowBot,
  type FollowEntity,
  type FollowGoalFactory,
  type FollowPoint,
  type FollowTimers,
} from "../../src/behavior/follow.ts";

interface NearGoal {
  kind: "near";
  x: number;
  y: number;
  z: number;
  range: number;
}

interface FollowGoal {
  kind: "follow";
  leader: FollowEntity;
  range: number;
}

type FakeGoal = NearGoal | FollowGoal;

function makeGoals(recorded: FakeGoal[] = []): FollowGoalFactory<FakeGoal> {
  return {
    near: (x, y, z, range) => {
      const goal: NearGoal = { kind: "near", x, y, z, range };
      recorded.push(goal);
      return goal;
    },
    follow: (leader, range) => {
      const goal: FollowGoal = { kind: "follow", leader, range };
      recorded.push(goal);
      return goal;
    },
  };
}

interface FakeBot {
  bot: FollowBot<FakeGoal>;
  goals: Array<FakeGoal | null>;
  controls: Array<{ control: "sprint" | "jump"; state: boolean }>;
  looks: Vec3[];
  movements: { allowSprinting?: boolean };
}

function makeBot(position: Vec3, allowSprinting = false): FakeBot {
  const goals: Array<FakeGoal | null> = [];
  const controls: Array<{ control: "sprint" | "jump"; state: boolean }> = [];
  const looks: Vec3[] = [];
  const movements: { allowSprinting?: boolean } = { allowSprinting };
  let moving = false;

  const bot: FollowBot<FakeGoal> = {
    entity: { position },
    pathfinder: {
      setGoal(goal, _dynamic) {
        goals.push(goal);
        moving = goal !== null;
      },
      isMoving: () => moving,
      movements,
    },
    lookAt(point) {
      looks.push(point);
      return Promise.resolve();
    },
    setControlState(control, state) {
      controls.push({ control, state });
    },
  };

  return { bot, goals, controls, looks, movements };
}

type FakeLeader = FollowEntity & { position: Vec3; velocity: Vec3 };

function makeLeader(x = 0, z = 0, yaw = 0): FakeLeader {
  return {
    position: new Vec3(x, 64, z),
    velocity: new Vec3(0, 0, 0),
    yaw,
    height: 1.8,
  };
}

function makeTimers(): {
  timers: FollowTimers;
  tick: () => void;
  getDelay: () => number;
  isCleared: () => boolean;
} {
  let handler: (() => void) | null = null;
  let delay = 0;
  let cleared = false;

  const timers: FollowTimers = {
    setInterval(nextHandler, ms) {
      handler = nextHandler;
      delay = ms;
      cleared = false;
      return 1;
    },
    clearInterval() {
      cleared = true;
    },
  };

  return {
    timers,
    tick: () => handler?.(),
    getDelay: () => delay,
    isCleared: () => cleared,
  };
}

describe("src/behavior/follow formations", () => {
  test("ring slot sits behind the leader and rotates with yaw", () => {
    const leader = makeLeader(10, 10, 0);

    const behind = computeFollowSlot(leader, 1, 3);
    expect(behind.formation).toBe("ring");
    expect(behind.relativeAngle).toBeCloseTo(Math.PI, 6);
    expect(behind.position.x).toBeCloseTo(10, 6);
    expect(behind.position.z).toBeCloseTo(14, 6);
    expect(behind.distance).toBeGreaterThanOrEqual(3);
    expect(behind.distance).toBeLessThanOrEqual(5);

    const left = computeFollowSlot(leader, 0, 3);
    const right = computeFollowSlot(leader, 2, 3);
    expect(left.position.x).toBeCloseTo(10 - Math.sqrt(12), 6);
    expect(right.position.x).toBeCloseTo(10 + Math.sqrt(12), 6);
    expect(left.position.z).toBeCloseTo(12, 6);
    expect(right.position.z).toBeCloseTo(12, 6);

    const facingWest = makeLeader(0, 0, Math.PI / 2);
    const rotated = computeFollowSlot(facingWest, 1, 1);
    expect(rotated.position.x).toBeCloseTo(4, 6);
    expect(rotated.position.z).toBeCloseTo(0, 6);
  });

  test("every ring/column slot stays in the 3-5 block band", () => {
    const leader = makeLeader(0, 0, 0.7);

    for (const formation of ["ring", "column"] as const) {
      for (let slot = 0; slot < 10; slot++) {
        const result = computeFollowSlot(leader, slot, 10, { formation });
        expect(result.distance).toBeGreaterThanOrEqual(3);
        expect(result.distance).toBeLessThanOrEqual(5);
        expect(distanceXZ(result.position, leader.position)).toBeCloseTo(
          result.distance,
          6,
        );
      }
    }
  });

  test("5-10 bot rings keep pairwise spacing and use two layers above five", () => {
    const leader = makeLeader(0, 0, 0.4);

    for (let count = 5; count <= 10; count++) {
      const slots = computeFollowSlots(leader, count);
      expect(slots).toHaveLength(count);

      for (let a = 0; a < slots.length; a++) {
        for (let b = a + 1; b < slots.length; b++) {
          expect(distanceXZ(slots[a]!.position, slots[b]!.position)).toBeGreaterThanOrEqual(
            1.5,
          );
        }
      }
    }

    const five = computeFollowSlots(leader, 5);
    expect(five.every((slot) => slot.layerCount === 1)).toBe(true);
    expect(five[0]!.distance).toBeCloseTo(4, 6);

    const ten = computeFollowSlots(leader, 10);
    expect(new Set(ten.map((slot) => slot.layerCount))).toEqual(new Set([2]));
    expect(new Set(ten.map((slot) => slot.layer))).toEqual(new Set([0, 1]));
    expect(ten[0]!.distance).toBeCloseTo(3.2, 6);
    expect(ten[1]!.distance).toBeCloseTo(4.8, 6);
  });

  test("column uses two files and auto switches to ring for larger groups", () => {
    const leader = makeLeader(0, 0, 0);

    const first = computeFollowSlot(leader, 0, 4, { formation: "column" });
    const second = computeFollowSlot(leader, 1, 4, { formation: "column" });
    const third = computeFollowSlot(leader, 2, 4, { formation: "column" });

    expect(first.position.x).toBeLessThan(0);
    expect(second.position.x).toBeGreaterThan(0);
    expect(first.distance).toBeCloseTo(3, 6);
    expect(third.distance).toBeCloseTo(5, 6);

    expect(computeFollowSlot(leader, 0, 2, { formation: "auto" }).formation).toBe("column");
    expect(computeFollowSlot(leader, 0, 3, { formation: "auto" }).formation).toBe("ring");
  });

  test("update interval is clamped to 250-500 ms", () => {
    expect(resolveFollowOptions({ updateIntervalMs: 10 }).updateIntervalMs).toBe(250);
    expect(resolveFollowOptions({ updateIntervalMs: 9999 }).updateIntervalMs).toBe(500);
    expect(resolveFollowOptions({}).updateIntervalMs).toBe(375);
  });
});

describe("src/behavior/follow runtime", () => {
  test("start schedules the loop at a clamped interval and stop clears it", () => {
    const position = new Vec3(0, 64, 4);
    const fake = makeBot(position);
    const leader = makeLeader();
    const clock = makeTimers();
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(),
      timers: clock.timers,
      now: () => now,
      options: { updateIntervalMs: 100 },
    });

    behavior.start();
    expect(behavior.isActive()).toBe(true);
    expect(clock.getDelay()).toBe(250);
    expect(fake.goals.length).toBeGreaterThan(0);

    now += 250;
    clock.tick();
    expect(fake.goals.length).toBeGreaterThan(0);

    behavior.stop();
    expect(behavior.isActive()).toBe(false);
    expect(clock.isCleared()).toBe(true);
    expect(fake.goals.at(-1)).toBeNull();
  });

  test("moving leader yields GoalNear, sprint sync and no random jump", () => {
    const position = new Vec3(0, 64, 4);
    const fake = makeBot(position, false);
    const leader = makeLeader();
    leader.velocity.set(0, 0, 0.3); // 6 blocks/s -> sprinting
    const recorded: FakeGoal[] = [];
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(recorded),
      now: () => now,
      options: { stopDelayMs: 500 },
    });

    behavior.update();

    const firstGoal = recorded.at(-1);
    expect(firstGoal?.kind).toBe("near");
    if (firstGoal?.kind === "near") {
      expect(firstGoal.x).toBeCloseTo(0, 6);
      expect(firstGoal.z).toBeCloseTo(4, 6);
      expect(firstGoal.range).toBeCloseTo(1, 6);
    }
    expect(fake.movements.allowSprinting).toBe(true);
    expect(fake.controls).toContainEqual({ control: "sprint", state: true });
    expect(behavior.getState().leaderMoving).toBe(true);

    // Leader keeps walking; the bot should follow without jumping in place.
    for (let tick = 0; tick < 5; tick++) {
      leader.position.z += 1.5;
      now += 375;
      behavior.update();
    }
    expect(fake.controls.some((control) => control.control === "jump" && control.state)).toBe(
      false,
    );

    // Leader stops -> the bot has entered its slot, so it releases controls.
    position.set(0, 64, leader.position.z + 4);
    leader.velocity.set(0, 0, 0);
    now += 600;
    behavior.update();

    expect(fake.goals.at(-1)).toBeNull();
    expect(fake.controls).toContainEqual({ control: "sprint", state: false });
    expect(fake.controls).toContainEqual({ control: "jump", state: false });
    expect(behavior.getState().movement).toBe("idle");
    expect(behavior.getState().sprinting).toBe(false);
  });

  test("uses GoalFollow to catch up when far behind, then GoalNear for the slot", () => {
    const position = new Vec3(0, 64, 30);
    const fake = makeBot(position);
    const leader = makeLeader();
    const recorded: FakeGoal[] = [];
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(recorded),
      now: () => now,
    });

    behavior.update();
    const catchUpGoal = recorded.at(-1);
    expect(catchUpGoal?.kind).toBe("follow");
    if (catchUpGoal?.kind === "follow") {
      expect(catchUpGoal.leader).toBe(leader);
      expect(catchUpGoal.range).toBeCloseTo(3, 6);
    }
    expect(fake.bot.pathfinder.isMoving?.()).toBe(true);

    position.set(0, 64, 4);
    now += 375;
    behavior.update();
    expect(recorded.at(-1)?.kind).toBe("near");

    now += 200; // leader still, now past the 500 ms stop delay
    behavior.update();
    expect(fake.goals.at(-1)).toBeNull();
  });

  test("separation pushes the slot away from a crowded teammate, keeping 3-5 blocks", () => {
    const position = new Vec3(0, 64, 8);
    const fake = makeBot(position);
    const leader = makeLeader();
    const teammate: FollowEntity = {
      position: new Vec3(0.25, 64, 4),
      velocity: new Vec3(0, 0, 0),
    };

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 1,
      count: 3,
      teammates: [teammate],
      goals: makeGoals(),
      now: () => 1_000,
    });

    behavior.update();
    const target = behavior.getTarget();
    expect(target).not.toBeNull();
    if (target) {
      expect(target.x).toBeLessThan(0);
      const distance = distanceXZ(target, leader.position);
      expect(distance).toBeGreaterThanOrEqual(3);
      expect(distance).toBeLessThanOrEqual(5);
    }
  });

  test("dynamic count and slot re-reads regenerate formation targets", () => {
    const position = new Vec3(0, 64, 12);
    const fake = makeBot(position);
    const leader = makeLeader();
    let squadCount = 5;
    let slotIndex = 0;
    let now = 1_000;
    const recorded: FakeGoal[] = [];

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: () => slotIndex,
      count: () => squadCount,
      goals: makeGoals(recorded),
      now: () => now,
    });

    behavior.update();
    const firstTarget = behavior.getTarget();
    expect(behavior.getState().count).toBe(5);
    expect(behavior.getState().slot).toBe(0);

    squadCount = 10;
    slotIndex = 9;
    now += 375;
    behavior.update();
    const nextTarget = behavior.getTarget();

    expect(behavior.getState().count).toBe(10);
    expect(behavior.getState().slot).toBe(9);
    expect(firstTarget).not.toBeNull();
    expect(nextTarget).not.toBeNull();
    if (firstTarget && nextTarget) {
      expect(distanceXZ(firstTarget, nextTarget)).toBeGreaterThan(0.5);
    }

    const lastGoal = recorded.at(-1);
    expect(lastGoal?.kind).toBe("near");
    if (lastGoal?.kind === "near" && nextTarget) {
      expect(lastGoal.x).toBeCloseTo(nextTarget.x, 6);
      expect(lastGoal.z).toBeCloseTo(nextTarget.z, 6);
    }
  });

  test("sprint sync uses hysteresis around the sprint threshold", () => {
    const position = new Vec3(0, 64, 4);
    const fake = makeBot(position);
    const leader = makeLeader();
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(),
      now: () => now,
    });

    leader.velocity.set(0, 0, 5.1 / 20);
    behavior.update();
    expect(behavior.getState().sprinting).toBe(true);

    leader.velocity.set(0, 0, 4.6 / 20);
    now += 375;
    behavior.update();
    expect(behavior.getState().sprinting).toBe(true);

    leader.velocity.set(0, 0, 4.3 / 20);
    now += 375;
    behavior.update();
    expect(behavior.getState().sprinting).toBe(false);
  });

  test("halts when the leader stops and resumes smoothly after a delay", () => {
    const position = new Vec3(0, 64, 4);
    const fake = makeBot(position, false);
    const leader = makeLeader();
    leader.velocity.set(0, 0, 0.3);
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(),
      now: () => now,
    });

    behavior.update();
    expect(behavior.getState().sprinting).toBe(true);

    leader.velocity.set(0, 0, 0);
    now += 600;
    behavior.update();
    expect(fake.goals.at(-1)).toBeNull();
    expect(behavior.getState().movement).toBe("idle");

    // Leader resumes: the bot waits out the smooth-resume delay.
    leader.velocity.set(0, 0, 0.3);
    now += 375;
    behavior.update();
    expect(behavior.getState().movement).toBe("idle");
    expect(fake.goals.at(-1)).toBeNull();

    now += 100;
    behavior.update();
    expect(behavior.getState().movement).toBe("idle");
    expect(fake.goals.at(-1)).toBeNull();

    now += 100;
    behavior.update();
    expect(behavior.getState().movement).toBe("near");
    expect(behavior.getState().sprinting).toBe(false);

    // After the sprint grace period, sync returns.
    now += 350;
    behavior.update();
    expect(behavior.getState().sprinting).toBe(true);
  });

  test("separation predicts teammate motion and enforces a hard floor", () => {
    const leader = makeLeader();

    function targetFor(teammate: FollowEntity, separationStrength = 1): FollowPoint {
      const fake = makeBot(new Vec3(0, 64, 8));
      const behavior = createFollowBehavior<FakeGoal>({
        bot: fake.bot,
        leader,
        slot: 1,
        count: 3,
        teammates: [teammate],
        goals: makeGoals(),
        now: () => 1_000,
        options: { separationStrength },
      });
      behavior.update();
      const target = behavior.getTarget();
      expect(target).not.toBeNull();
      return target!;
    }

    const stationary = targetFor({
      position: new Vec3(0, 64, 2.2),
      velocity: new Vec3(0, 0, 0),
    });
    expect(stationary.z).toBeCloseTo(4, 6);

    const moving = targetFor({
      position: new Vec3(0, 64, 2.2),
      velocity: new Vec3(0, 0, 0.1),
    });
    expect(moving.z).toBeGreaterThan(4);
    expect(distanceXZ(moving, leader.position)).toBeLessThanOrEqual(5);

    const crowded = targetFor(
      {
        position: new Vec3(0.05, 64, 4),
        velocity: new Vec3(0, 0, 0),
      },
      0.2,
    );
    expect(distanceXZ(crowded, new Vec3(0.05, 64, 4))).toBeGreaterThanOrEqual(0.9 - 1e-6);
    expect(distanceXZ(crowded, leader.position)).toBeGreaterThanOrEqual(3);
    expect(distanceXZ(crowded, leader.position)).toBeLessThanOrEqual(5);
  });

  test("looks at the leader on an interval and keeps looking after halting", () => {
    const position = new Vec3(0, 64, 4);
    const fake = makeBot(position);
    const leader = makeLeader();
    let now = 1_000;

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(),
      now: () => now,
      options: { lookAtIntervalMs: 700, stopDelayMs: 500 },
    });

    behavior.update();
    expect(fake.looks).toHaveLength(1);
    const firstLook = fake.looks[0]!;
    expect(firstLook.x).toBeCloseTo(0, 6);
    expect(firstLook.y).toBeCloseTo(64 + 1.8 * 0.85, 6);
    expect(firstLook.z).toBeCloseTo(0, 6);

    now += 100;
    behavior.update();
    expect(fake.looks).toHaveLength(1);

    now += 700;
    behavior.update();
    expect(fake.looks).toHaveLength(2);
    expect(behavior.getState().movement).toBe("idle");
  });

  test("stop from a moving state releases the goal and restores sprint config", () => {
    const position = new Vec3(0, 64, 8);
    const fake = makeBot(position, false);
    const leader = makeLeader();
    leader.velocity.set(0, 0, 0.3);

    const behavior = createFollowBehavior<FakeGoal>({
      bot: fake.bot,
      leader,
      slot: 0,
      count: 1,
      goals: makeGoals(),
      now: () => 1_000,
    });

    behavior.update();
    expect(fake.bot.pathfinder.isMoving?.()).toBe(true);
    expect(fake.movements.allowSprinting).toBe(true);

    behavior.stop();
    expect(fake.goals.at(-1)).toBeNull();
    expect(fake.controls).toContainEqual({ control: "sprint", state: false });
    expect(fake.controls).toContainEqual({ control: "jump", state: false });
    // Initial config was false, so stopping restores it.
    expect(fake.movements.allowSprinting).toBe(false);
  });
});
