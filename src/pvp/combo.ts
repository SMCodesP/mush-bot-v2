/**
 * Deterministic 1.8.9 melee combo engine.
 *
 * Per-tick, side-effect free decision layer: it consumes positions/physics and
 * emits the controls to apply, instead of touching `bot` directly. The caller
 * feeds one `tick()` per physics tick and applies the returned actions:
 *
 *   const a = combo.tick({ self, target });
 *   if (a.attack) bot.attack(targetEntity);
 *   bot.setControlState("sprint", a.sprint);
 *   bot.setControlState("jump", a.jump);
 *   bot.setControlState("forward", a.forward);
 *   bot.setControlState("back", a.backward);
 *   bot.setControlState("left", a.strafe === "left");
 *   bot.setControlState("right", a.strafe === "right");
 *   if (a.aim) bot.look(a.aim.yaw, a.aim.pitch, true);
 *
 * Mechanics modelled (Minecraft 1.8.9):
 * - Attack cadence: the target has ~10 ticks (0.5 s) of hurt immunity after a
 *   hit, so the engine never attacks more than once per `attackIntervalTicks`
 *   (default 10). Attacking early would be wasted.
 * - W-tap: release sprint on the hit tick, re-press on the next tick. This
 *   resets the sprint flag so the following hit is a sprint hit (extra
 *   knockback) instead of a plain hit.
 * - S-tap: same sprint reset, but taps back instead of forward (useful to keep
 *   spacing while still resetting sprint).
 * - Jump crit: jump ahead of the hit and attack while falling (`!onGround &&
 *   velocity.y < 0`, not in water/on a ladder), for 1.5x damage. Sprint stays
 *   off during the whole jump window so the hit qualifies. Crits are planned
 *   `critJumpLeadTicks` before the cooldown ends.
 * - Strafe: alternate left/right every `strafeSwitchTicks` while in reach, so
 *   the bot keeps circling instead of walking straight into the target.
 * - Pressure: 0..1 score of recent attack cadence, used by higher layers to
 *   decide whether to keep pushing or reset.
 *
 * Angle conventions follow Mineflayer: forward XZ is (-sin(yaw), -cos(yaw)),
 * yaw = 0 faces -Z, pitch is positive looking up. `computeAim` matches
 * `bot.lookAt` so callers can reuse it for the rotation packet.
 */

/** Axis-aligned position/vector accepted by the engine. */
export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface AimAngles {
  readonly yaw: number;
  readonly pitch: number;
}

export type ComboPhase = "idle" | "approach" | "engage" | "crit-window";

export type StrafeDirection = "none" | "left" | "right";

export type TapKind = "none" | "wtap" | "stap";

/** Fixed style (`crit`/`tap`) or `auto` (tap normally, crit every Nth hit). */
export type HitStyle = "auto" | "crit" | "tap";

export type StrafeMode = "off" | "alternate";

export interface ComboSelf {
  readonly position: Vec3Like;
  /** Blocks/tick, used to detect the falling phase of a jump. */
  readonly velocity?: Vec3Like;
  readonly onGround: boolean;
  readonly inWater?: boolean;
  readonly onLadder?: boolean;
  /** Eye height override (default from config, 1.62 for a 1.8.9 player). */
  readonly eyeHeight?: number;
}

export interface ComboTarget {
  readonly position: Vec3Like;
  readonly health?: number;
  /** False means the target is behind a wall: keep chasing, do not attack. */
  readonly hasLineOfSight?: boolean;
}

export interface ComboInput {
  /** Absolute tick number. Defaults to `previous + 1`. */
  readonly tick?: number;
  readonly self: ComboSelf;
  readonly target: ComboTarget | null;
}

export interface ComboConfig {
  /** Ticks between attacks; 10 matches the 1.8.9 hurt-immunity window. */
  readonly attackIntervalTicks: number;
  /** Horizontal (XZ) reach in blocks. */
  readonly reach: number;
  /** Horizontal distance the bot tries to keep while engaging. */
  readonly preferredDistance: number;
  readonly hitStyle: HitStyle;
  /** In `auto`, every Nth attack is a jump crit (default 3). */
  readonly critEveryNthAttack: number;
  /** Start the crit jump this many ticks before the attack cooldown ends. */
  readonly critJumpLeadTicks: number;
  /** Max ticks to wait for the falling window before attacking without crit. */
  readonly critMaxWaitTicks: number;
  /** Minimum ticks between jumps (roughly one 1.8.9 jump arc). */
  readonly jumpCooldownTicks: number;
  readonly tapMode: "wtap" | "stap";
  readonly strafeMode: StrafeMode;
  readonly strafeSwitchTicks: number;
  /** Per-tick pressure multiplier; 0.97 decays ~half in 23 ticks. */
  readonly pressureDecay: number;
  /** Pressure added by a landed attack. */
  readonly pressureHitGain: number;
  /** Maximum stored per-tick history records. */
  readonly maxHistory: number;
  /** Vertical offset from the target feet used as look point. */
  readonly aimHeight: number;
  /** Eye height used to compute aim (1.8.9 player: 1.62). */
  readonly selfEyeHeight: number;
}

export interface ComboState {
  readonly tick: number;
  readonly phase: ComboPhase;
  readonly attackCooldown: number;
  readonly jumpCooldown: number;
  readonly ticksSinceJump: number | null;
  readonly pendingCrit: boolean;
  readonly critWaitTicks: number;
  readonly strafe: StrafeDirection;
  readonly strafeTicks: number;
  readonly sprint: boolean;
  readonly pressure: number;
  readonly attacks: number;
  readonly combo: number;
  readonly lastAttackTick: number | null;
  /** Horizontal distance to the target at the end of the tick. */
  readonly distance: number | null;
}

export interface ComboActions {
  readonly tick: number;
  readonly phase: ComboPhase;
  readonly attack: boolean;
  readonly crit: boolean;
  /** Desired sprint control state (false on the hit tick of a tap/crit). */
  readonly sprint: boolean;
  readonly jump: boolean;
  readonly forward: boolean;
  readonly backward: boolean;
  readonly strafe: StrafeDirection;
  /** Point to look at (target chest), or null when there is no target. */
  readonly lookAt: Vec3Like | null;
  /** Mineflayer yaw/pitch toward `lookAt`, or null when there is no target. */
  readonly aim: AimAngles | null;
  readonly tap: TapKind;
  /** Horizontal distance to the target, null when there is no target. */
  readonly distance: number | null;
}

/** One per-tick snapshot kept by the engine for post-fight analysis. */
export interface ComboTickRecord {
  readonly tick: number;
  readonly phase: ComboPhase;
  readonly distance: number | null;
  readonly attack: boolean;
  readonly crit: boolean;
  readonly sprint: boolean;
  readonly jump: boolean;
  readonly forward: boolean;
  readonly backward: boolean;
  readonly strafe: StrafeDirection;
  readonly tap: TapKind;
  readonly pressure: number;
  readonly combo: number;
  readonly attackCooldown: number;
}

export const DEFAULT_COMBO_CONFIG: ComboConfig = {
  attackIntervalTicks: 10,
  reach: 3.0,
  preferredDistance: 2.6,
  hitStyle: "auto",
  critEveryNthAttack: 3,
  critJumpLeadTicks: 6,
  critMaxWaitTicks: 8,
  jumpCooldownTicks: 12,
  tapMode: "wtap",
  strafeMode: "alternate",
  strafeSwitchTicks: 12,
  pressureDecay: 0.97,
  pressureHitGain: 0.3,
  maxHistory: 200,
  aimHeight: 1.0,
  selfEyeHeight: 1.62,
};

/** Attacking a target more than this many blocks above/below is rejected. */
export const MAX_ATTACK_VERTICAL_DELTA = 2.5;

/** Keeps tick counters finite under absurd absolute-tick jumps. */
const MAX_TICK_COUNT = Number.MAX_SAFE_INTEGER;

/** Horizontal XZ distance between two positions. Non-finite input yields Infinity. */
export function horizontalDistance(a: Vec3Like, b: Vec3Like): number {
  const distance = Math.hypot(a.x - b.x, a.z - b.z);
  return Number.isFinite(distance) ? distance : Number.POSITIVE_INFINITY;
}

/**
 * Aim from an eye position to a point, matching `bot.lookAt` semantics.
 * Non-finite angles fall back to 0 so a bad packet cannot poison the rotation.
 * Horizontal distance of zero yields yaw 0, which is an acceptable degenerate
 * result for a target standing exactly on the eye column.
 */
export function computeAim(eye: Vec3Like, point: Vec3Like): AimAngles {
  const dx = point.x - eye.x;
  const dy = point.y - eye.y;
  const dz = point.z - eye.z;
  const yaw = Math.atan2(-dx, -dz);
  const pitch = Math.atan2(dy, Math.hypot(dx, dz));
  return {
    yaw: Number.isFinite(yaw) ? yaw : 0,
    pitch: Number.isFinite(pitch) ? pitch : 0,
  };
}

interface MutableState {
  tick: number;
  phase: ComboPhase;
  attackCooldown: number;
  jumpCooldown: number;
  ticksSinceJump: number | null;
  pendingCrit: boolean;
  critWaitTicks: number;
  strafe: StrafeDirection;
  strafeTicks: number;
  sprint: boolean;
  pressure: number;
  attacks: number;
  combo: number;
  lastAttackTick: number | null;
  distance: number | null;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp01(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

function positiveInt(value: number, fallback: number): number {
  return Math.max(1, Math.floor(finiteOr(value, fallback)));
}

function nonNegativeInt(value: number, fallback: number): number {
  return Math.max(0, Math.floor(finiteOr(value, fallback)));
}

function isFiniteVec3(value: Vec3Like | null | undefined): value is Vec3Like {
  return (
    value != null &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  );
}

function resolveConfig(input: Partial<ComboConfig>): ComboConfig {
  const cfg = { ...DEFAULT_COMBO_CONFIG, ...input };
  const defaults = DEFAULT_COMBO_CONFIG;
  return {
    ...cfg,
    attackIntervalTicks: positiveInt(
      cfg.attackIntervalTicks,
      defaults.attackIntervalTicks,
    ),
    reach: Math.max(0.1, finiteOr(cfg.reach, defaults.reach)),
    preferredDistance: Math.max(
      0,
      finiteOr(cfg.preferredDistance, defaults.preferredDistance),
    ),
    critEveryNthAttack: positiveInt(
      cfg.critEveryNthAttack,
      defaults.critEveryNthAttack,
    ),
    critJumpLeadTicks: nonNegativeInt(
      cfg.critJumpLeadTicks,
      defaults.critJumpLeadTicks,
    ),
    critMaxWaitTicks: nonNegativeInt(
      cfg.critMaxWaitTicks,
      defaults.critMaxWaitTicks,
    ),
    jumpCooldownTicks: nonNegativeInt(
      cfg.jumpCooldownTicks,
      defaults.jumpCooldownTicks,
    ),
    strafeSwitchTicks: positiveInt(
      cfg.strafeSwitchTicks,
      defaults.strafeSwitchTicks,
    ),
    pressureDecay: clamp01(cfg.pressureDecay, defaults.pressureDecay),
    pressureHitGain: Math.max(
      0,
      finiteOr(cfg.pressureHitGain, defaults.pressureHitGain),
    ),
    maxHistory: positiveInt(cfg.maxHistory, defaults.maxHistory),
    aimHeight: finiteOr(cfg.aimHeight, defaults.aimHeight),
    selfEyeHeight: finiteOr(cfg.selfEyeHeight, defaults.selfEyeHeight),
  };
}

function createState(): MutableState {
  return {
    tick: -1,
    phase: "idle",
    attackCooldown: 0,
    jumpCooldown: 0,
    ticksSinceJump: null,
    pendingCrit: false,
    critWaitTicks: 0,
    strafe: "none",
    strafeTicks: 0,
    sprint: false,
    pressure: 0,
    attacks: 0,
    combo: 0,
    lastAttackTick: null,
    distance: null,
  };
}

/**
 * Stateful combo engine. One instance per bot; feed one `tick()` per physics
 * tick. Timers advance by the delta between absolute ticks, so a lagging caller
 * that skips ticks recovers the elapsed time instead of staying behind. The
 * engine is deterministic (no RNG), so recorded inputs can be replayed in tests
 * or in a simulator.
 */
export class ComboEngine {
  private readonly cfg: ComboConfig;
  private state: MutableState = createState();
  private history: ComboTickRecord[] = [];

  constructor(config: Partial<ComboConfig> = {}) {
    this.cfg = resolveConfig(config);
  }

  getConfig(): Readonly<ComboConfig> {
    return this.cfg;
  }

  /** Copy of the current state, safe to store or serialize. */
  getState(): ComboState {
    return { ...this.state };
  }

  /** Copy of the per-tick history, oldest first (bounded by `maxHistory`). */
  getHistory(): readonly ComboTickRecord[] {
    return this.history.slice();
  }

  reset(): void {
    this.state = createState();
    this.history = [];
  }

  tick(input: ComboInput): ComboActions {
    const cfg = this.cfg;
    const previousTick = this.state.tick;
    const requestedTick = input.tick;
    const rawTick =
      requestedTick !== undefined && Number.isFinite(requestedTick)
        ? Math.floor(requestedTick)
        : previousTick + 1;
    // Ticks are absolute and monotonic: a stale/backward tick means no time
    // elapsed, not a new tick.
    const tick = rawTick > previousTick ? rawTick : previousTick;
    const elapsedTicks = previousTick < 0 ? 1 : tick - previousTick;
    this.state.tick = tick;

    if (elapsedTicks > 0) {
      this.state.attackCooldown = Math.max(
        0,
        this.state.attackCooldown - elapsedTicks,
      );
      this.state.jumpCooldown = Math.max(0, this.state.jumpCooldown - elapsedTicks);
      if (this.state.ticksSinceJump !== null) {
        this.state.ticksSinceJump = Math.min(
          MAX_TICK_COUNT,
          this.state.ticksSinceJump + elapsedTicks,
        );
      }
    }

    const self = input.self;
    const target = input.target;
    const selfPositionValid = isFiniteVec3(self.position);
    const targetPositionValid = isFiniteVec3(target?.position);
    const targetHealthOk =
      target != null &&
      (target.health === undefined ||
        (Number.isFinite(target.health) && target.health > 0));
    const targetAlive =
      target != null && selfPositionValid && targetPositionValid && targetHealthOk;

    let distanceToTarget: number | null = null;
    if (targetAlive && target != null) {
      const candidateDistance = horizontalDistance(self.position, target.position);
      if (Number.isFinite(candidateDistance)) {
        distanceToTarget = candidateDistance;
      }
    }
    const targetInPlay = targetAlive && distanceToTarget !== null;

    let phase: ComboPhase = "idle";
    let attack = false;
    let crit = false;
    let sprint = false;
    let jump = false;
    let forward = false;
    let backward = false;
    let strafe: StrafeDirection = "none";
    let tap: TapKind = "none";
    let lookAt: Vec3Like | null = null;
    let aim: AimAngles | null = null;
    let distance: number | null = null;

    if (targetInPlay && target != null && distanceToTarget !== null) {
      const eyeHeight =
        self.eyeHeight !== undefined && Number.isFinite(self.eyeHeight)
          ? self.eyeHeight
          : cfg.selfEyeHeight;
      const eye: Vec3Like = {
        x: self.position.x,
        y: self.position.y + eyeHeight,
        z: self.position.z,
      };
      lookAt = {
        x: target.position.x,
        y: target.position.y + cfg.aimHeight,
        z: target.position.z,
      };
      aim = computeAim(eye, lookAt);
      distance = distanceToTarget;

      const verticalDelta = Math.abs(target.position.y - self.position.y);
      const inReach = distance <= cfg.reach && verticalDelta <= MAX_ATTACK_VERTICAL_DELTA;
      const hasLos = target.hasLineOfSight !== false;
      const velocityY =
        self.velocity !== undefined && Number.isFinite(self.velocity.y)
          ? self.velocity.y
          : 0;
      const canCrit = !self.inWater && !self.onLadder;
      const falling = !self.onGround && velocityY < 0 && canCrit;
      const critWanted = this.wantsCrit(this.state.attacks + 1);

      phase = inReach ? "engage" : "approach";
      sprint = true;
      forward = inReach ? distance > cfg.preferredDistance : true;
      strafe = this.updateStrafe(inReach, elapsedTicks);

      if (this.state.pendingCrit) {
        const escaped = distance > cfg.reach + 1;
        const landed = self.onGround && (this.state.ticksSinceJump ?? 0) >= 2;
        if (escaped || landed) {
          this.state.pendingCrit = false;
          this.state.critWaitTicks = 0;
        }
      }

      if (this.state.pendingCrit && this.state.attackCooldown === 0) {
        if (falling && inReach && hasLos) {
          attack = true;
          crit = true;
        } else {
          this.state.critWaitTicks = Math.min(
            MAX_TICK_COUNT,
            this.state.critWaitTicks + Math.max(0, elapsedTicks),
          );
          if (this.state.critWaitTicks > cfg.critMaxWaitTicks) {
            // Falling window missed (lag, water, block): give up the crit and
            // take the normal hit instead of losing DPS.
            this.state.pendingCrit = false;
            this.state.critWaitTicks = 0;
            if (inReach && hasLos) {
              attack = true;
              crit = critWanted && falling;
            }
          }
        }
      } else if (!this.state.pendingCrit && this.state.attackCooldown === 0) {
        if (inReach && hasLos) {
          const canPlanCrit =
            critWanted &&
            canCrit &&
            self.onGround &&
            this.state.jumpCooldown === 0 &&
            distance <= cfg.reach + 0.5;
          if (canPlanCrit) {
            jump = this.startJump();
          } else {
            attack = true;
            crit = critWanted && falling;
          }
        }
      } else if (!this.state.pendingCrit && inReach && hasLos) {
        const shouldPrepCrit =
          critWanted &&
          canCrit &&
          self.onGround &&
          this.state.jumpCooldown === 0 &&
          this.state.attackCooldown > 0 &&
          this.state.attackCooldown <= cfg.critJumpLeadTicks &&
          distance <= cfg.reach + 0.5;
        if (shouldPrepCrit) {
          jump = this.startJump();
        }
      }
    }

    // A crit requires the sprint flag to be off at the hit. Keep it off for the
    // whole jump/fall window so the hit cannot accidentally count as a sprint
    // hit (which trades the 1.5x damage for knockback).
    if (this.state.pendingCrit) sprint = false;

    if (attack) {
      phase = crit ? "crit-window" : "engage";
      tap = crit ? "none" : cfg.tapMode;

      const previousAttackTick = this.state.lastAttackTick;
      this.state.combo =
        previousAttackTick !== null &&
        tick - previousAttackTick <= cfg.attackIntervalTicks + 4
          ? this.state.combo + 1
          : 1;

      this.state.attackCooldown = cfg.attackIntervalTicks;
      this.state.attacks++;
      this.state.lastAttackTick = tick;
      this.state.pendingCrit = false;
      this.state.critWaitTicks = 0;

      // A crit needs the sprint flag off; a tap releases sprint for one tick
      // and the next tick re-enables it, resetting sprint for the next hit.
      if (crit || tap !== "none") sprint = false;
      if (tap === "wtap") forward = true;
      if (tap === "stap") backward = true;
    }

    if (!targetInPlay) {
      this.state.pendingCrit = false;
      this.state.critWaitTicks = 0;
    }

    if (
      this.state.lastAttackTick !== null &&
      tick - this.state.lastAttackTick > cfg.attackIntervalTicks + 4
    ) {
      this.state.combo = 0;
    }

    this.state.phase = phase;
    this.state.sprint = sprint;
    this.state.distance = distance;
    this.state.pressure = clamp01(
      this.state.pressure * Math.pow(cfg.pressureDecay, elapsedTicks) +
        (attack ? cfg.pressureHitGain : 0),
    );

    const actions: ComboActions = {
      tick,
      phase,
      attack,
      crit,
      sprint,
      jump,
      forward,
      backward,
      strafe,
      lookAt,
      aim,
      tap,
      distance,
    };

    this.history.push({
      tick,
      phase,
      distance,
      attack,
      crit,
      sprint,
      jump,
      forward,
      backward,
      strafe,
      tap,
      pressure: this.state.pressure,
      combo: this.state.combo,
      attackCooldown: this.state.attackCooldown,
    });
    if (this.history.length > cfg.maxHistory) {
      this.history.splice(0, this.history.length - cfg.maxHistory);
    }

    return actions;
  }

  /** Whether the Nth attack (1-based) should be attempted as a jump crit. */
  private wantsCrit(attackIndex: number): boolean {
    if (this.cfg.hitStyle === "crit") return true;
    if (this.cfg.hitStyle === "tap") return false;
    return attackIndex % this.cfg.critEveryNthAttack === 0;
  }

  private startJump(): boolean {
    this.state.jumpCooldown = this.cfg.jumpCooldownTicks;
    this.state.ticksSinceJump = 0;
    this.state.pendingCrit = true;
    this.state.critWaitTicks = 0;
    return true;
  }

  private updateStrafe(engaged: boolean, elapsedTicks: number): StrafeDirection {
    if (!engaged || this.cfg.strafeMode === "off") {
      this.state.strafe = "none";
      this.state.strafeTicks = 0;
      return "none";
    }

    // `strafeTicks` accumulates strafing ticks since engagement; the direction
    // is derived from the phase so a tick jump of any size lands correctly.
    this.state.strafeTicks = Math.min(
      MAX_TICK_COUNT,
      this.state.strafeTicks + Math.max(0, elapsedTicks),
    );
    const phase = Math.floor(
      Math.max(0, this.state.strafeTicks - 1) / this.cfg.strafeSwitchTicks,
    );
    this.state.strafe = phase % 2 === 0 ? "left" : "right";
    return this.state.strafe;
  }
}
