import { describe, expect, test } from "bun:test";
import {
  ComboEngine,
  DEFAULT_COMBO_CONFIG,
  computeAim,
  horizontalDistance,
  type ComboActions,
  type ComboTarget,
} from "../../src/pvp/combo.ts";

interface BodySim {
  y: number;
  vy: number;
  onGround: boolean;
}

function makeBody(): BodySim {
  return { y: 0, vy: 0, onGround: true };
}

function makeTarget(z = 2.5, overrides: Partial<ComboTarget> = {}): ComboTarget {
  return {
    position: { x: 0, y: 0, z },
    health: 20,
    ...overrides,
  };
}

function selfInput(body: BodySim) {
  return {
    position: { x: 0, y: body.y, z: 0 },
    velocity: { x: 0, y: body.vy, z: 0 },
    onGround: body.onGround,
  };
}

/** Applies the engine's jump action, then integrates the 1.8.9 jump arc. */
function stepPhysics(body: BodySim, actions: ComboActions): void {
  if (actions.jump && body.onGround) {
    body.vy = 0.42;
    body.onGround = false;
  }
  if (!body.onGround) {
    body.y += body.vy;
    body.vy = (body.vy - 0.08) * 0.98;
    if (body.y <= 0) {
      body.y = 0;
      body.vy = 0;
      body.onGround = true;
    }
  }
}

function attackTicks(engine: ComboEngine, ticks: number): ComboActions[] {
  const body = makeBody();
  const attacks: ComboActions[] = [];
  for (let i = 0; i < ticks; i++) {
    const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
    if (actions.attack) attacks.push(actions);
    stepPhysics(body, actions);
  }
  return attacks;
}

describe("pvp/combo", () => {
  test("defaults target the 1.8.9 hit window (~10 ticks)", () => {
    expect(DEFAULT_COMBO_CONFIG.attackIntervalTicks).toBe(10);
    expect(DEFAULT_COMBO_CONFIG.reach).toBe(3.0);
    expect(DEFAULT_COMBO_CONFIG.tapMode).toBe("wtap");
    expect(DEFAULT_COMBO_CONFIG.strafeMode).toBe("alternate");
  });

  test("idle without a target: no controls, no aim", () => {
    const engine = new ComboEngine();
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: null,
    });

    expect(actions.phase).toBe("idle");
    expect(actions.attack).toBe(false);
    expect(actions.jump).toBe(false);
    expect(actions.sprint).toBe(false);
    expect(actions.forward).toBe(false);
    expect(actions.backward).toBe(false);
    expect(actions.strafe).toBe("none");
    expect(actions.lookAt).toBeNull();
    expect(actions.aim).toBeNull();
    expect(actions.distance).toBeNull();
    expect(actions.tick).toBe(0);
  });

  test("dead target is ignored", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: makeTarget(2.5, { health: 0 }),
    });

    expect(actions.phase).toBe("idle");
    expect(actions.attack).toBe(false);
  });

  test("chases a target out of reach without attacking", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: makeTarget(6),
    });

    expect(actions.phase).toBe("approach");
    expect(actions.attack).toBe(false);
    expect(actions.forward).toBe(true);
    expect(actions.sprint).toBe(true);
    expect(actions.distance).toBeCloseTo(6, 6);
  });

  test("attacks exactly every 10 ticks in reach (W-tap cadence)", () => {
    const engine = new ComboEngine({ hitStyle: "tap", tapMode: "wtap" });
    const attacks = attackTicks(engine, 31);

    expect(attacks.map((a) => a.tick)).toEqual([0, 10, 20, 30]);
    for (let i = 1; i < attacks.length; i++) {
      expect(attacks[i]!.tick - attacks[i - 1]!.tick).toBeGreaterThanOrEqual(10);
    }
  });

  test("W-tap releases sprint on the hit tick and re-presses next tick", () => {
    const engine = new ComboEngine({ hitStyle: "tap", tapMode: "wtap" });
    const body = makeBody();

    const hit = engine.tick({ self: selfInput(body), target: makeTarget() });
    expect(hit.attack).toBe(true);
    expect(hit.tap).toBe("wtap");
    expect(hit.sprint).toBe(false);
    expect(hit.forward).toBe(true);

    const next = engine.tick({ self: selfInput(body), target: makeTarget() });
    expect(next.attack).toBe(false);
    expect(next.tap).toBe("none");
    expect(next.sprint).toBe(true);
  });

  test("S-tap resets sprint with a backward tap", () => {
    const engine = new ComboEngine({ hitStyle: "tap", tapMode: "stap" });
    const body = makeBody();

    const hit = engine.tick({ self: selfInput(body), target: makeTarget() });
    expect(hit.attack).toBe(true);
    expect(hit.tap).toBe("stap");
    expect(hit.backward).toBe(true);
    expect(hit.sprint).toBe(false);

    const next = engine.tick({ self: selfInput(body), target: makeTarget() });
    expect(next.backward).toBe(false);
    expect(next.sprint).toBe(true);
  });

  test("jump crit: jumps first, then attacks while falling", () => {
    const engine = new ComboEngine({ hitStyle: "crit" });
    const body = makeBody();
    const attacks: { tick: number; actions: ComboActions; vy: number; onGround: boolean }[] = [];
    const jumps: { tick: number; actions: ComboActions }[] = [];

    for (let tick = 0; tick < 60; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
      if (actions.jump) jumps.push({ tick, actions });
      if (actions.attack) {
        attacks.push({ tick, actions, vy: body.vy, onGround: body.onGround });
      }
      stepPhysics(body, actions);
    }

    expect(attacks.length).toBeGreaterThanOrEqual(4);
    expect(jumps.length).toBeGreaterThanOrEqual(4);
    expect(jumps[0]!.tick).toBe(0);

    for (const attack of attacks) {
      expect(attack.onGround).toBe(false);
      expect(attack.vy).toBeLessThan(0);
      expect(attack.actions.crit).toBe(true);
      expect(attack.actions.tap).toBe("none");
      expect(attack.actions.sprint).toBe(false);
      expect(attack.actions.phase).toBe("crit-window");
    }

    // Sprint stays off during the whole jump so the hit can crit.
    for (const jump of jumps) {
      expect(jump.actions.sprint).toBe(false);
    }

    for (let i = 1; i < attacks.length; i++) {
      expect(attacks[i]!.tick - attacks[i - 1]!.tick).toBeGreaterThanOrEqual(10);
    }
    for (let i = 1; i < jumps.length; i++) {
      expect(jumps[i]!.tick - jumps[i - 1]!.tick).toBeGreaterThanOrEqual(12);
    }
  });

  test("auto style mixes taps with a crit every third attack", () => {
    const engine = new ComboEngine({ hitStyle: "auto", critEveryNthAttack: 3 });
    const body = makeBody();
    const attacks: { tick: number; crit: boolean }[] = [];

    for (let tick = 0; tick < 55; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
      if (actions.attack) attacks.push({ tick, crit: actions.crit });
      stepPhysics(body, actions);
    }

    expect(attacks.length).toBeGreaterThanOrEqual(6);
    expect(attacks[0]!.crit).toBe(false);
    expect(attacks[1]!.crit).toBe(false);
    expect(attacks[2]!.crit).toBe(true);
    expect(attacks[3]!.crit).toBe(false);
    expect(attacks[4]!.crit).toBe(false);
    expect(attacks[5]!.crit).toBe(true);
  });

  test("strafe alternates sides every switch interval", () => {
    const engine = new ComboEngine({ hitStyle: "tap", strafeSwitchTicks: 12 });
    const body = makeBody();
    const dirs: string[] = [];

    for (let tick = 0; tick < 24; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
      dirs.push(actions.strafe);
      stepPhysics(body, actions);
    }

    expect(dirs.slice(0, 12)).toEqual(Array(12).fill("left"));
    expect(dirs.slice(12, 24)).toEqual(Array(12).fill("right"));
    expect(dirs).not.toContain("none");
  });

  test("strafe can be disabled per profile", () => {
    const engine = new ComboEngine({ hitStyle: "tap", strafeMode: "off" });
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: makeTarget(),
    });

    expect(actions.strafe).toBe("none");
  });

  test("keeps pressure and combo while hitting, decays when disengaged", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const body = makeBody();

    for (let tick = 0; tick < 31; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
      stepPhysics(body, actions);
    }

    const engaged = engine.getState();
    expect(engaged.attacks).toBe(4);
    expect(engaged.combo).toBe(4);
    expect(engaged.pressure).toBeGreaterThan(0.5);

    for (let tick = 31; tick < 51; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: null });
      expect(actions.attack).toBe(false);
    }

    const idle = engine.getState();
    expect(idle.combo).toBe(0);
    expect(idle.pressure).toBeLessThan(engaged.pressure);
  });

  test("history keeps one record per tick and respects maxHistory", () => {
    const engine = new ComboEngine({ hitStyle: "tap", maxHistory: 5 });
    const body = makeBody();

    for (let tick = 0; tick < 12; tick++) {
      const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
      stepPhysics(body, actions);
    }

    const history = engine.getHistory();
    expect(history.length).toBe(5);
    expect(history.map((record) => record.tick)).toEqual([7, 8, 9, 10, 11]);
    expect(history[0]!.phase).toBe("engage");
    expect(history[0]!.distance).toBeCloseTo(2.5, 6);
    expect(history[0]!.attackCooldown).toBeGreaterThanOrEqual(0);
    expect(engine.getState().tick).toBe(11);
    expect(engine.getState().attacks).toBe(2);
  });

  test("aims at the target with Mineflayer angles", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: makeTarget(0, { position: { x: 2, y: 0, z: 0 } }),
    });

    expect(actions.lookAt).toEqual({ x: 2, y: 1, z: 0 });
    expect(actions.aim).not.toBeNull();
    expect(actions.aim!.yaw).toBeCloseTo(-Math.PI / 2, 6);
    // Eye at 1.62, aim point at 1.0: looking slightly down.
    expect(actions.aim!.pitch).toBeCloseTo(Math.atan2(-0.62, 2), 6);
  });

  test("computeAim matches bot.lookAt conventions", () => {
    const north = computeAim(
      { x: 0, y: 1.62, z: 0 },
      { x: 0, y: 1.62, z: -2 },
    );
    expect(north.yaw).toBeCloseTo(0, 6);
    expect(north.pitch).toBeCloseTo(0, 6);

    const east = computeAim({ x: 0, y: 1.62, z: 0 }, { x: 2, y: 1.62, z: 0 });
    expect(east.yaw).toBeCloseTo(-Math.PI / 2, 6);
  });

  test("does not attack through walls but keeps the target", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const body = makeBody();

    const blocked = engine.tick({
      self: selfInput(body),
      target: makeTarget(2.5, { hasLineOfSight: false }),
    });
    expect(blocked.attack).toBe(false);
    expect(blocked.phase).toBe("engage");
    expect(blocked.aim).not.toBeNull();

    const clear = engine.tick({ self: selfInput(body), target: makeTarget() });
    expect(clear.attack).toBe(true);
  });

  test("rejects targets far above or below (no vertical reach abuse)", () => {
    const engine = new ComboEngine({ hitStyle: "tap" });
    const actions = engine.tick({
      self: { position: { x: 0, y: 0, z: 0 }, onGround: true },
      target: makeTarget(2.5, { position: { x: 0, y: 4, z: 2.5 } }),
    });

    expect(actions.attack).toBe(false);
    expect(actions.phase).toBe("approach");
  });

  test("horizontalDistance is XZ-only", () => {
    expect(
      horizontalDistance({ x: 0, y: 0, z: 0 }, { x: 3, y: 10, z: 4 }),
    ).toBeCloseTo(5, 6);
  });

  describe("edge cases", () => {
    test("no sword: engine is weapon-agnostic, caller must gate the attack", () => {
      // ComboSelf carries no weapon/slot information. Weapon checks stay in the
      // integration layer (bot.swordpvp.checkForWeapon/equipWeapon), so the
      // engine emits the same actions with or without a declared sword.
      const armed = new ComboEngine({ hitStyle: "tap" });
      const unarmed = new ComboEngine({ hitStyle: "tap" });
      const body = makeBody();
      const noSwordSelf = { ...selfInput(body), hasSword: false };

      const withSword = armed.tick({ self: selfInput(body), target: makeTarget() });
      const withoutSword = unarmed.tick({ self: noSwordSelf, target: makeTarget() });

      expect(withoutSword).toEqual(withSword);
      expect(withoutSword.attack).toBe(true);
    });

    test("low self health: combo is health-agnostic (heal/retreat is external)", () => {
      // No health field in ComboSelf and no heal/retreat phase: the engine keeps
      // the same cadence at 1 HP. Recovery stays in events/health.ts + brain.
      const healthy = new ComboEngine({ hitStyle: "tap" });
      const wounded = new ComboEngine({ hitStyle: "tap" });
      const healthyBody = makeBody();
      const woundedBody = makeBody();
      const attackTicksWounded: number[] = [];

      for (let tick = 0; tick < 25; tick++) {
        const atFull = healthy.tick({
          self: selfInput(healthyBody),
          target: makeTarget(),
        });
        // Extra fields are intentionally ignored: the engine has no health input.
        const oneHpSelf = { ...selfInput(woundedBody), health: 1 };
        const atOneHp = wounded.tick({
          self: oneHpSelf,
          target: makeTarget(),
        });

        expect(atOneHp).toEqual(atFull);
        if (atOneHp.attack) attackTicksWounded.push(atOneHp.tick);
        stepPhysics(healthyBody, atFull);
        stepPhysics(woundedBody, atOneHp);
      }

      expect(attackTicksWounded).toEqual([0, 10, 20]);
      expect(wounded.getState().phase).toBe("engage");
    });

    test("low target health still gets the normal 10-tick finisher", () => {
      const engine = new ComboEngine({ hitStyle: "tap" });
      const body = makeBody();
      const attacks: number[] = [];

      for (let tick = 0; tick < 21; tick++) {
        const actions = engine.tick({
          self: selfInput(body),
          target: makeTarget(2.5, { health: 1 }),
        });
        if (actions.attack) attacks.push(actions.tick);
        stepPhysics(body, actions);
      }

      expect(attacks).toEqual([0, 10, 20]);

      const dead = engine.tick({
        self: selfInput(body),
        target: makeTarget(2.5, { health: 0 }),
      });
      expect(dead.phase).toBe("idle");
      expect(dead.attack).toBe(false);
      expect(engine.getState().attacks).toBe(3);
    });

    test("target killed mid-crit clears the pending crit and goes idle", () => {
      const engine = new ComboEngine({ hitStyle: "crit" });
      const body = makeBody();

      const jump = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(jump.jump).toBe(true);
      expect(engine.getState().pendingCrit).toBe(true);
      stepPhysics(body, jump);

      const killed = engine.tick({
        self: selfInput(body),
        target: makeTarget(2.5, { health: 0 }),
      });
      expect(killed.phase).toBe("idle");
      expect(killed.attack).toBe(false);
      expect(killed.jump).toBe(false);
      expect(killed.aim).toBeNull();
      expect(engine.getState().pendingCrit).toBe(false);
      stepPhysics(body, killed);

      const despawned = engine.tick({ self: selfInput(body), target: null });
      expect(despawned.phase).toBe("idle");
      expect(despawned.sprint).toBe(false);
      expect(engine.getState().pendingCrit).toBe(false);
      expect(engine.getHistory().map((record) => record.phase)).toEqual([
        "engage",
        "idle",
        "idle",
      ]);
    });

    test("despawn/respawn does not reset the attack cooldown (no burst hit)", () => {
      const engine = new ComboEngine({ hitStyle: "tap" });
      const body = makeBody();
      const attacks: number[] = [];

      const first = engine.tick({ self: selfInput(body), target: makeTarget() });
      if (first.attack) attacks.push(first.tick);
      stepPhysics(body, first);
      expect(engine.getState().attackCooldown).toBe(10);

      for (let tick = 1; tick <= 2; tick++) {
        const gone = engine.tick({ self: selfInput(body), target: null });
        expect(gone.attack).toBe(false);
        stepPhysics(body, gone);
      }

      const back = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(back.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(7);
      stepPhysics(body, back);

      for (let tick = 4; tick <= 9; tick++) {
        const waiting = engine.tick({ self: selfInput(body), target: makeTarget() });
        expect(waiting.attack).toBe(false);
        stepPhysics(body, waiting);
      }

      const resumed = engine.tick({ self: selfInput(body), target: makeTarget() });
      if (resumed.attack) attacks.push(resumed.tick);

      expect(attacks).toEqual([0, 10]);
    });

    test("non-finite config values fall back to finite defaults", () => {
      const engine = new ComboEngine({
        hitStyle: "tap",
        attackIntervalTicks: Number.NaN,
        reach: Number.POSITIVE_INFINITY,
        preferredDistance: Number.NEGATIVE_INFINITY,
        critEveryNthAttack: Number.NaN,
        critJumpLeadTicks: Number.NaN,
        critMaxWaitTicks: Number.POSITIVE_INFINITY,
        jumpCooldownTicks: Number.NaN,
        strafeSwitchTicks: Number.NaN,
        pressureDecay: Number.NaN,
        pressureHitGain: Number.POSITIVE_INFINITY,
        maxHistory: Number.NaN,
        aimHeight: Number.NaN,
        selfEyeHeight: Number.POSITIVE_INFINITY,
      });
      const cfg = engine.getConfig();

      expect(cfg.attackIntervalTicks).toBe(DEFAULT_COMBO_CONFIG.attackIntervalTicks);
      expect(cfg.reach).toBe(DEFAULT_COMBO_CONFIG.reach);
      expect(cfg.preferredDistance).toBe(DEFAULT_COMBO_CONFIG.preferredDistance);
      expect(cfg.critEveryNthAttack).toBe(DEFAULT_COMBO_CONFIG.critEveryNthAttack);
      expect(cfg.critJumpLeadTicks).toBe(DEFAULT_COMBO_CONFIG.critJumpLeadTicks);
      expect(cfg.critMaxWaitTicks).toBe(DEFAULT_COMBO_CONFIG.critMaxWaitTicks);
      expect(cfg.jumpCooldownTicks).toBe(DEFAULT_COMBO_CONFIG.jumpCooldownTicks);
      expect(cfg.strafeSwitchTicks).toBe(DEFAULT_COMBO_CONFIG.strafeSwitchTicks);
      expect(cfg.pressureDecay).toBe(DEFAULT_COMBO_CONFIG.pressureDecay);
      expect(cfg.pressureHitGain).toBe(DEFAULT_COMBO_CONFIG.pressureHitGain);
      expect(cfg.maxHistory).toBe(DEFAULT_COMBO_CONFIG.maxHistory);
      expect(cfg.aimHeight).toBe(DEFAULT_COMBO_CONFIG.aimHeight);
      expect(cfg.selfEyeHeight).toBe(DEFAULT_COMBO_CONFIG.selfEyeHeight);

      const body = makeBody();
      for (let tick = 0; tick < 21; tick++) {
        const actions = engine.tick({ self: selfInput(body), target: makeTarget() });
        stepPhysics(body, actions);
      }

      const state = engine.getState();
      expect(state.attacks).toBe(3);
      expect(Number.isFinite(state.pressure)).toBe(true);
      expect(state.pressure).toBeGreaterThanOrEqual(0);
      expect(state.pressure).toBeLessThanOrEqual(1);
      expect(Number.isFinite(state.attackCooldown)).toBe(true);
      expect(Number.isFinite(state.jumpCooldown)).toBe(true);
      expect(engine.getHistory().length).toBeLessThanOrEqual(
        DEFAULT_COMBO_CONFIG.maxHistory,
      );
    });

    test("non-finite inputs produce neutral actions and finite state", () => {
      const engine = new ComboEngine({ hitStyle: "tap" });

      // NaN tick falls back to previous + 1 instead of poisoning history.
      const nanTick = engine.tick({
        tick: Number.NaN,
        self: selfInput(makeBody()),
        target: makeTarget(),
      });
      expect(nanTick.tick).toBe(0);
      expect(nanTick.attack).toBe(true);
      expect(Number.isFinite(nanTick.distance!)).toBe(true);

      const badSelf = engine.tick({
        self: { position: { x: Number.NaN, y: 0, z: 0 }, onGround: true },
        target: makeTarget(),
      });
      expect(badSelf.phase).toBe("idle");
      expect(badSelf.attack).toBe(false);
      expect(badSelf.aim).toBeNull();
      expect(badSelf.distance).toBeNull();

      const badTarget = engine.tick({
        self: selfInput(makeBody()),
        target: makeTarget(0, {
          position: { x: 0, y: 0, z: Number.POSITIVE_INFINITY },
        }),
      });
      expect(badTarget.phase).toBe("idle");
      expect(badTarget.attack).toBe(false);
      expect(badTarget.aim).toBeNull();

      const nanHealth = engine.tick({
        self: selfInput(makeBody()),
        target: makeTarget(2.5, { health: Number.NaN }),
      });
      expect(nanHealth.phase).toBe("idle");
      expect(nanHealth.attack).toBe(false);

      const state = engine.getState();
      expect(Number.isFinite(state.tick)).toBe(true);
      expect(Number.isFinite(state.pressure)).toBe(true);
      expect(Number.isFinite(state.attackCooldown)).toBe(true);
      expect(state.distance).toBeNull();

      const nanVelocity = new ComboEngine({ hitStyle: "tap" }).tick({
        self: {
          ...selfInput(makeBody()),
          velocity: { x: 0, y: Number.NaN, z: 0 },
        },
        target: makeTarget(),
      });
      expect(nanVelocity.attack).toBe(true);
      expect(nanVelocity.aim).not.toBeNull();
      expect(Number.isFinite(nanVelocity.aim!.yaw)).toBe(true);
      expect(Number.isFinite(nanVelocity.aim!.pitch)).toBe(true);

      const nanEye = new ComboEngine({ hitStyle: "tap" }).tick({
        self: { ...selfInput(makeBody()), eyeHeight: Number.NaN },
        target: makeTarget(),
      });
      expect(nanEye.aim!.pitch).toBeCloseTo(
        Math.atan2(1.0 - DEFAULT_COMBO_CONFIG.selfEyeHeight, 2.5),
        6,
      );

      for (const aim of [
        computeAim({ x: Number.NaN, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }),
        computeAim(
          { x: Number.POSITIVE_INFINITY, y: 0, z: 0 },
          { x: 1, y: 1, z: 1 },
        ),
      ]) {
        expect(Number.isFinite(aim.yaw)).toBe(true);
        expect(Number.isFinite(aim.pitch)).toBe(true);
      }
      expect(
        horizontalDistance(
          { x: Number.NaN, y: 0, z: 0 },
          { x: 0, y: 0, z: 0 },
        ),
      ).toBe(Number.POSITIVE_INFINITY);
    });

    test("attack timer advances by absolute tick delta, not call count", () => {
      const engine = new ComboEngine({ hitStyle: "tap" });
      const body = makeBody();
      const attacks: number[] = [];
      const step = (tick: number) => {
        const actions = engine.tick({
          tick,
          self: selfInput(body),
          target: makeTarget(),
        });
        stepPhysics(body, actions);
        return actions;
      };

      const at0 = step(0);
      if (at0.attack) attacks.push(at0.tick);
      expect(engine.getState().attackCooldown).toBe(10);

      const at5 = step(5);
      expect(at5.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(5);

      const at9 = step(9);
      expect(at9.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(1);

      const at10 = step(10);
      expect(at10.attack).toBe(true);
      expect(engine.getState().attackCooldown).toBe(10);
      if (at10.attack) attacks.push(at10.tick);

      // Same absolute tick twice: no time elapsed, no extra hit.
      const repeated = step(10);
      expect(repeated.tick).toBe(10);
      expect(repeated.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(10);

      // Backward tick is stale: treated as no elapsed time.
      const backward = step(7);
      expect(backward.tick).toBe(10);
      expect(backward.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(10);

      const at20 = step(20);
      expect(at20.attack).toBe(true);
      if (at20.attack) attacks.push(at20.tick);

      expect(attacks).toEqual([0, 10, 20]);
      expect(engine.getState().combo).toBe(3);
    });

    test("jump/crit timers advance by absolute tick delta", () => {
      const engine = new ComboEngine({ hitStyle: "crit" });
      const body = makeBody();

      const at0 = engine.tick({
        tick: 0,
        self: selfInput(body),
        target: makeTarget(),
      });
      expect(at0.jump).toBe(true);
      expect(engine.getState().jumpCooldown).toBe(12);

      // Landed 10 ticks later: pending crit cancels, jump is still on cooldown
      // (12 - 10 = 2), so the engine takes a normal hit instead.
      const landed = selfInput(makeBody());
      const at10 = engine.tick({
        tick: 10,
        self: landed,
        target: makeTarget(),
      });
      expect(at10.attack).toBe(true);
      expect(at10.crit).toBe(false);
      expect(at10.jump).toBe(false);
      expect(engine.getState().jumpCooldown).toBe(2);

      // Jump cooldown expired, but attack cooldown is 8 (> lead 6).
      const at12 = engine.tick({
        tick: 12,
        self: landed,
        target: makeTarget(),
      });
      expect(at12.jump).toBe(false);

      // Attack cooldown is 6, so the next crit jump is planned.
      const at14 = engine.tick({
        tick: 14,
        self: landed,
        target: makeTarget(),
      });
      expect(at14.jump).toBe(true);
      expect(engine.getState().jumpCooldown).toBe(12);
    });

    test("lag/lost ticks: timers catch up by delta, no burst, combo resets", () => {
      const engine = new ComboEngine({ hitStyle: "tap" });
      const body = makeBody();
      const attacks: number[] = [];

      const first = engine.tick({
        tick: 0,
        self: selfInput(body),
        target: makeTarget(),
      });
      if (first.attack) attacks.push(first.tick);
      stepPhysics(body, first);

      // Simulates frames lost: the next call jumps 50 absolute ticks ahead.
      const afterLag = engine.tick({
        tick: 50,
        self: selfInput(body),
        target: makeTarget(),
      });
      expect(afterLag.attack).toBe(true);
      expect(engine.getState().attackCooldown).toBe(10);
      expect(engine.getState().combo).toBe(1);
      if (afterLag.attack) attacks.push(afterLag.tick);
      stepPhysics(body, afterLag);

      // No burst: the same tick cannot hit again, and the next call waits.
      const repeated = engine.tick({
        tick: 50,
        self: selfInput(body),
        target: makeTarget(),
      });
      expect(repeated.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(10);
      stepPhysics(body, repeated);

      const next = engine.tick({
        tick: 51,
        self: selfInput(body),
        target: makeTarget(),
      });
      expect(next.attack).toBe(false);
      expect(engine.getState().attackCooldown).toBe(9);
      stepPhysics(body, next);

      const resumed = engine.tick({
        tick: 60,
        self: selfInput(body),
        target: makeTarget(),
      });
      expect(resumed.attack).toBe(true);
      if (resumed.attack) attacks.push(resumed.tick);
      stepPhysics(body, resumed);

      expect(attacks).toEqual([0, 50, 60]);
      expect(engine.getState().combo).toBe(2);
      expect(engine.getHistory().map((record) => record.tick)).toEqual([
        0, 50, 50, 51, 60,
      ]);
    });

    test("crit failing in water/ladder falls back to an immediate tap", () => {
      for (const blockedSelf of [
        { ...selfInput(makeBody()), inWater: true },
        { ...selfInput(makeBody()), onLadder: true },
      ]) {
        const engine = new ComboEngine({ hitStyle: "crit" });
        const actions = engine.tick({ self: blockedSelf, target: makeTarget() });

        expect(actions.jump).toBe(false);
        expect(actions.attack).toBe(true);
        expect(actions.crit).toBe(false);
        expect(actions.tap).toBe("wtap");
        expect(engine.getState().pendingCrit).toBe(false);
      }
    });

    test("crit failing when the fall window never arrives falls back after maxWait", () => {
      const engine = new ComboEngine({ hitStyle: "crit", critMaxWaitTicks: 8 });
      const body = makeBody();

      const jump = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(jump.jump).toBe(true);
      expect(engine.getState().pendingCrit).toBe(true);

      // Rising forever (e.g. server keeps sending upward velocity): never falling.
      const rising = { y: 2, vy: 0.1, onGround: false };
      let fallback: ComboActions | null = null;
      let fallbackCall = -1;
      for (let call = 1; call <= 10; call++) {
        const actions = engine.tick({ self: selfInput(rising), target: makeTarget() });
        if (actions.attack) {
          fallback = actions;
          fallbackCall = call;
          break;
        }
      }

      expect(fallbackCall).toBe(9);
      expect(fallback).not.toBeNull();
      expect(fallback!.crit).toBe(false);
      expect(fallback!.tap).toBe("wtap");
      expect(engine.getState().pendingCrit).toBe(false);
      expect(engine.getState().attacks).toBe(1);
    });

    test("crit failing when the jump action is ignored cancels after landing", () => {
      const engine = new ComboEngine({ hitStyle: "crit" });
      const body = makeBody();

      const jump = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(jump.jump).toBe(true);

      // Caller ignored the jump: the body is still onGround next ticks.
      const stillGround = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(stillGround.attack).toBe(false);
      expect(stillGround.jump).toBe(false);
      expect(engine.getState().pendingCrit).toBe(true);

      const cancelled = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(cancelled.attack).toBe(true);
      expect(cancelled.crit).toBe(false);
      expect(cancelled.jump).toBe(false);
      expect(cancelled.tap).toBe("wtap");
      expect(engine.getState().pendingCrit).toBe(false);
    });

    test("crit pending when the target escapes cancels without a stale jump", () => {
      const engine = new ComboEngine({ hitStyle: "crit" });
      const body = makeBody();

      const jump = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(jump.jump).toBe(true);
      stepPhysics(body, jump);

      const escaped = engine.tick({ self: selfInput(body), target: makeTarget(4.5) });
      expect(escaped.attack).toBe(false);
      expect(escaped.jump).toBe(false);
      expect(escaped.phase).toBe("approach");
      expect(engine.getState().pendingCrit).toBe(false);
      stepPhysics(body, escaped);

      const returned = engine.tick({ self: selfInput(body), target: makeTarget() });
      expect(returned.jump).toBe(false);
      expect(returned.phase).toBe("engage");
      // Still rising from the first jump: the engine takes a normal hit instead
      // of waiting for the falling window (crit planned on-ground only).
      expect(returned.attack).toBe(true);
      expect(returned.crit).toBe(false);
      expect(engine.getState().pendingCrit).toBe(false);
    });
  });
});
