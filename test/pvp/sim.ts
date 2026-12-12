import { Vec3 } from "vec3";
import { predictPosition } from "../../src/pvp/predict";
import { assignSurroundSlots, distanceXZ, normalizeAngle } from "../../src/pvp/surround";

export type TeamId = "alpha" | "beta";
export type ScenarioKind = "1v1" | "2v2" | "5v5";

export interface SimEntity {
	id: string;
	team: TeamId;
	position: Vec3;
	velocity: Vec3;
	yaw: number;
	health: number;
	maxHealth: number;
	onGround: boolean;
	sprinting: boolean;
	hurtResistantTime: number;
	attackCooldown: number;
	healPauseTicks: number;
	stewsRemaining: number;
	alive: boolean;
	firstHitTick: number | null;
	deathTick: number | null;
	lastAttackerId: string | null;
	lastHurtTick: number;
	currentCombo: number;
	comboStreaks: number[];
	swings: number;
	hitsLanded: number;
	damageDealt: number;
	damageTaken: number;
	kills: number;
}

export interface CombatAction {
	targetId: string | null;
	desiredPos: Vec3 | null;
	sprint: boolean;
	jump: boolean;
	attemptAttack: boolean;
	useStew: boolean;
	wtap: boolean;
}

export interface CombatProfile {
	name: string;
	cps: number;
	reach: number;
	aimAccuracy: number;
	useTargetSelector: boolean;
	useSurround: boolean;
	useWtap: boolean;
	useStrafe: boolean;
	useCritHop: boolean;
	useStewHeal: boolean;
	maxFocusPerTarget: number;
}

export interface CombatController {
	readonly profile: CombatProfile;
	decide(
		self: SimEntity,
		allies: readonly SimEntity[],
		enemies: readonly SimEntity[],
		tick: number,
		rng: () => number,
	): CombatAction;
}

export interface TeamMetrics {
	team: TeamId;
	wins: number;
	losses: number;
	draws: number;
	winRate: number;
	hitRate: number;
	avgCombo: number;
	maxCombo: number;
	totalDamageDealt: number;
	totalDamageTaken: number;
	avgTtkTicks: number;
	avgTtkSeconds: number;
	totalDeaths: number;
	totalKills: number;
}

export interface ScenarioReport {
	scenario: ScenarioKind;
	runs: number;
	alphaLabel: string;
	betaLabel: string;
	alpha: TeamMetrics;
	beta: TeamMetrics;
	avgDurationTicks: number;
}

export const VANILLA_BASELINE_PROFILE: CombatProfile = {
	name: "vanilla-raw-swordpvp",
	cps: 15,
	reach: 3.0,
	aimAccuracy: 0.78,
	useTargetSelector: false,
	useSurround: false,
	useWtap: true,
	useStrafe: false,
	useCritHop: false,
	useStewHeal: false,
	maxFocusPerTarget: 99,
};

export const TACTICAL_PVP_PROFILE: CombatProfile = {
	name: "tactical-pvp-ai",
	cps: 18,
	reach: 3.0,
	aimAccuracy: 0.9,
	useTargetSelector: true,
	useSurround: true,
	useWtap: true,
	useStrafe: true,
	useCritHop: true,
	useStewHeal: true,
	maxFocusPerTarget: 3,
};

const GRAVITY = 0.08;
const JUMP_VELOCITY = 0.42;
const WALK_SPEED = 0.215;
const SPRINT_SPEED = 0.28;
const BASE_SWORD_DAMAGE = 7.0; // Diamond sword in 1.8.9
const STEW_HEAL_AMOUNT = 7.0;
const HEAL_THRESHOLD = 16.5;
const MAX_TICKS = 2400; // 120s at 20 TPS

function createRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (1664525 * state + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

function angleTo(from: Vec3, to: Vec3): number {
	return Math.atan2(to.z - from.z, to.x - from.x);
}

function scoreTarget(
	self: SimEntity,
	enemy: SimEntity,
	allies: readonly SimEntity[],
	enemies: readonly SimEntity[],
	tick: number,
	maxFocusPerTarget: number,
): number {
	const dist = self.position.distanceTo(enemy.position);
	const lowHpBonus = (1 - enemy.health / enemy.maxHealth) * 6.0;
	const recentThreatBonus =
		self.lastAttackerId === enemy.id && tick - self.lastHurtTick <= 40 ? 3.5 : 0;

	// Isolation bonus: fewer nearby enemies around this target
	let nearbyEnemies = 0;
	for (const other of enemies) {
		if (other.id !== enemy.id && other.alive) {
			if (other.position.distanceTo(enemy.position) <= 4.5) {
				nearbyEnemies++;
			}
		}
	}
	const isolationBonus = Math.max(0, 2 - nearbyEnemies) * 1.2;

	// Focus-fire balance: avoid piling more than maxFocusPerTarget bots on healthy targets
	let alliesCloserOrSame = 0;
	for (const ally of allies) {
		if (ally.id !== self.id && ally.alive) {
			if (ally.position.distanceTo(enemy.position) < dist) {
				alliesCloserOrSame++;
			}
		}
	}
	const overcrowdPenalty =
		enemy.health > 7.0 && alliesCloserOrSame >= maxFocusPerTarget ? 4.5 : 0;

	return lowHpBonus + recentThreatBonus + isolationBonus - dist * 0.7 - overcrowdPenalty;
}

export class SimCombatController implements CombatController {
	readonly profile: CombatProfile;

	constructor(profile: CombatProfile) {
		this.profile = profile;
	}

	decide(
		self: SimEntity,
		allies: readonly SimEntity[],
		enemies: readonly SimEntity[],
		tick: number,
		rng: () => number,
	): CombatAction {
		const livingEnemies = enemies.filter((e) => e.alive);
		if (livingEnemies.length === 0) {
			return {
				targetId: null,
				desiredPos: null,
				sprint: false,
				jump: false,
				attemptAttack: false,
				useStew: false,
				wtap: false,
			};
		}

		// Healing priority (matches events/health.ts threshold 16.5)
		if (
			this.profile.useStewHeal &&
			self.health < HEAL_THRESHOLD &&
			self.stewsRemaining > 0 &&
			self.healPauseTicks === 0
		) {
			return {
				targetId: null,
				desiredPos: null,
				sprint: false,
				jump: false,
				attemptAttack: false,
				useStew: true,
				wtap: false,
			};
		}

		// Target selection
		let target = livingEnemies[0]!;
		if (this.profile.useTargetSelector) {
			let bestScore = -Infinity;
			for (const enemy of livingEnemies) {
				const s = scoreTarget(
					self,
					enemy,
					allies,
					livingEnemies,
					tick,
					this.profile.maxFocusPerTarget,
				);
				if (s > bestScore) {
					bestScore = s;
					target = enemy;
				}
			}
		} else {
			let bestDist = Infinity;
			for (const enemy of livingEnemies) {
				const d = self.position.distanceTo(enemy.position);
				if (d < bestDist) {
					bestDist = d;
					target = enemy;
				}
			}
		}

		// Predict target position using src/pvp/predict.ts
		const predicted = predictPosition({
			position: target.position,
			velocity: target.velocity,
			leadTicks: 2,
			physics: { onGround: target.onGround },
		});
		const dist = self.position.distanceTo(target.position);

		let desiredPos = predicted;
		if (this.profile.useSurround) {
			const engagingAllies = allies.filter(
				(a) =>
					a.alive &&
					(a.id === self.id || a.position.distanceTo(target.position) <= 5.0),
			);
			const targetRadius = dist > 3.2 ? 2.5 : 2.2;
			const result = assignSurroundSlots(
				{
					id: target.id,
					position: predicted,
					yaw: target.yaw,
					velocity: target.velocity,
				},
				engagingAllies.map((a) => ({
					id: a.id,
					position: a.position,
					velocity: a.velocity,
				})),
				{
					radius: targetRadius,
					minRadius: 2.2,
					maxRadius: 3.0,
					orbitAngleThreshold: (2 * Math.PI) / 3,
					safeClearanceRadius: 1.2,
					arrivalTolerance: 0.45,
					stickyBonus: 0.5,
				},
			);
			const myAssignment = result.assignments.find((a) => a.botId === self.id);
			if (myAssignment) {
				const phase = myAssignment.approach.phase;
				const ap = myAssignment.approach.position;
				if (phase === "orbit" && dist <= this.profile.reach) {
					desiredPos = predicted;
				} else if (phase === "hold" && dist > 1.9) {
					desiredPos = predicted;
				} else {
					desiredPos = new Vec3(ap.x, ap.y, ap.z);
				}
			}
		} else if (this.profile.useStrafe && dist <= 3.5) {
			const strafeSign = Math.sin(tick * 0.2) >= 0 ? 1 : -1;
			const perpAngle = angleTo(self.position, predicted) + (Math.PI / 2) * strafeSign;
			desiredPos = new Vec3(
				predicted.x + Math.cos(perpAngle) * 2.2,
				predicted.y,
				predicted.z + Math.sin(perpAngle) * 2.2,
			);
		}

		const shouldCritJump =
			this.profile.useCritHop &&
			self.onGround &&
			dist <= 2.35 &&
			(self.health >= HEAL_THRESHOLD || self.stewsRemaining === 0) &&
			target.hurtResistantTime >= 5 &&
			target.hurtResistantTime <= 7 &&
			rng() < 0.6;

		const attemptAttack =
			dist <= this.profile.reach &&
			self.healPauseTicks === 0 &&
			(!this.profile.useTargetSelector || target.hurtResistantTime === 0);

		const sprint = this.profile.useSurround
			? !shouldCritJump && dist > 1.2
			: dist > 2.2;

		return {
			targetId: target.id,
			desiredPos,
			sprint,
			jump: shouldCritJump,
			attemptAttack,
			useStew: false,
			wtap: this.profile.useWtap,
		};
	}
}

function spawnTeam(
	team: TeamId,
	count: number,
	xCenter: number,
	stews: number,
): SimEntity[] {
	const entities: SimEntity[] = [];
	for (let i = 0; i < count; i++) {
		const zOffset = (i - (count - 1) / 2) * 2.2;
		entities.push({
			id: `${team}-${i + 1}`,
			team,
			position: new Vec3(xCenter, 0, zOffset),
			velocity: new Vec3(0, 0, 0),
			yaw: team === "alpha" ? 0 : Math.PI,
			health: 20,
			maxHealth: 20,
			onGround: true,
			sprinting: false,
			hurtResistantTime: 0,
			attackCooldown: 0,
			healPauseTicks: 0,
			stewsRemaining: stews,
			alive: true,
			firstHitTick: null,
			deathTick: null,
			lastAttackerId: null,
			lastHurtTick: -999,
			currentCombo: 0,
			comboStreaks: [],
			swings: 0,
			hitsLanded: 0,
			damageDealt: 0,
			damageTaken: 0,
			kills: 0,
		});
	}
	return entities;
}

function stepPhysics(entity: SimEntity, action: CombatAction): void {
	if (!entity.alive) return;

	if (entity.hurtResistantTime > 0) entity.hurtResistantTime--;
	if (entity.attackCooldown > 0) entity.attackCooldown--;
	if (entity.healPauseTicks > 0) entity.healPauseTicks--;

	if (action.useStew && entity.stewsRemaining > 0) {
		entity.stewsRemaining--;
		entity.health = Math.min(entity.maxHealth, entity.health + STEW_HEAL_AMOUNT);
		entity.healPauseTicks = 4;
	}

	if (action.desiredPos) {
		const dx = action.desiredPos.x - entity.position.x;
		const dz = action.desiredPos.z - entity.position.z;
		const hDist = Math.hypot(dx, dz);
		// Mineflayer yaw convention: forward XZ = (-sin(yaw), -cos(yaw)).
		entity.yaw = normalizeAngle(Math.atan2(-dx, -dz));

		if (hDist > 0.25) {
			const speed = action.sprint ? SPRINT_SPEED : WALK_SPEED;
			entity.sprinting = action.sprint;
			entity.velocity.x = entity.velocity.x * 0.45 + (dx / hDist) * speed * 0.55;
			entity.velocity.z = entity.velocity.z * 0.45 + (dz / hDist) * speed * 0.55;
		} else {
			entity.sprinting = false;
			entity.velocity.x *= 0.5;
			entity.velocity.z *= 0.5;
		}
	} else {
		entity.sprinting = false;
		entity.velocity.x *= 0.6;
		entity.velocity.z *= 0.6;
	}

	if (action.jump && entity.onGround) {
		entity.velocity.y = JUMP_VELOCITY;
		entity.onGround = false;
	}

	// Integrate position & apply gravity/drag
	entity.position = entity.position.plus(entity.velocity);
	if (entity.position.y <= 0) {
		entity.position.y = 0;
		entity.velocity.y = 0;
		entity.onGround = true;
	} else {
		entity.velocity.y -= GRAVITY;
		entity.onGround = false;
	}

	// Arena bounds (-24..24)
	entity.position.x = Math.max(-24, Math.min(24, entity.position.x));
	entity.position.z = Math.max(-24, Math.min(24, entity.position.z));
}

function resolveAttack(
	attacker: SimEntity,
	target: SimEntity,
	controller: CombatController,
	action: CombatAction,
	tick: number,
	rng: () => number,
): void {
	if (!attacker.alive || !target.alive) return;
	if (!action.attemptAttack || attacker.attackCooldown > 0) return;

	const ticksPerSwing = Math.max(1, Math.round(20 / controller.profile.cps));
	attacker.attackCooldown = ticksPerSwing;
	attacker.swings++;

	const dist = distanceXZ(attacker.position, target.position);
	const dy = Math.abs(attacker.position.y - target.position.y);
	if (dist > controller.profile.reach || dy > 2.2) return;
	if (rng() > controller.profile.aimAccuracy) return;
	if (target.hurtResistantTime > 0) return;

	// Crit in 1.8.9: falling & not on ground
	const isCrit = !attacker.onGround && attacker.velocity.y < 0;
	const dmg = isCrit ? BASE_SWORD_DAMAGE * 1.5 : BASE_SWORD_DAMAGE;

	if (target.firstHitTick === null) {
		target.firstHitTick = tick;
	}

	target.health = Math.max(0, target.health - dmg);
	target.hurtResistantTime = 10;
	target.lastAttackerId = attacker.id;
	target.lastHurtTick = tick;
	target.damageTaken += dmg;

	// Knockback
	const kbAngle = angleTo(attacker.position, target.position);
	const kbHorizontal = action.wtap && attacker.sprinting ? 0.56 : 0.4;
	target.velocity.x += Math.cos(kbAngle) * kbHorizontal;
	target.velocity.z += Math.sin(kbAngle) * kbHorizontal;
	if (target.onGround) {
		target.velocity.y = 0.36;
		target.onGround = false;
	}

	// W-tap resets attacker sprint briefly to keep next hit high-KB
	if (action.wtap) {
		attacker.sprinting = false;
	}

	attacker.hitsLanded++;
	attacker.damageDealt += dmg;
	attacker.currentCombo++;

	if (target.currentCombo > 0) {
		target.comboStreaks.push(target.currentCombo);
		target.currentCombo = 0;
	}

	if (target.health <= 0) {
		target.alive = false;
		target.deathTick = tick;
		attacker.kills++;
		if (attacker.currentCombo > 0) {
			attacker.comboStreaks.push(attacker.currentCombo);
			attacker.currentCombo = 0;
		}
	}
}

export interface DuelResult {
	winner: TeamId | "draw";
	durationTicks: number;
	entities: SimEntity[];
}

export function runDuel(
	scenario: ScenarioKind,
	alphaController: CombatController,
	betaController: CombatController,
	seed: number,
): DuelResult {
	const rng = createRng(seed);
	const count = scenario === "1v1" ? 1 : scenario === "2v2" ? 2 : 5;
	const stews = scenario === "1v1" ? 6 : 8;

	const alphaTeam = spawnTeam("alpha", count, -6, stews);
	const betaTeam = spawnTeam("beta", count, 6, stews);
	const all = [...alphaTeam, ...betaTeam];
	const byId = new Map<string, SimEntity>(all.map((e) => [e.id, e]));

	let durationTicks = MAX_TICKS;
	for (let tick = 1; tick <= MAX_TICKS; tick++) {
		const alphaAlive = alphaTeam.some((e) => e.alive);
		const betaAlive = betaTeam.some((e) => e.alive);
		if (!alphaAlive || !betaAlive) {
			durationTicks = tick - 1;
			break;
		}

		// Alternate turn order each tick to avoid first-mover bias
		const ordered = tick % 2 === 0 ? all : [...all].reverse();
		const actions = new Map<string, CombatAction>();

		for (const entity of ordered) {
			if (!entity.alive) continue;
			const isAlpha = entity.team === "alpha";
			const controller = isAlpha ? alphaController : betaController;
			const allies = isAlpha ? alphaTeam : betaTeam;
			const enemies = isAlpha ? betaTeam : alphaTeam;
			actions.set(entity.id, controller.decide(entity, allies, enemies, tick, rng));
		}

		for (const entity of ordered) {
			const action = actions.get(entity.id);
			if (!action) continue;
			stepPhysics(entity, action);
		}

		for (const entity of ordered) {
			const action = actions.get(entity.id);
			if (!action || !action.targetId) continue;
			const target = byId.get(action.targetId);
			if (!target) continue;
			const controller = entity.team === "alpha" ? alphaController : betaController;
			resolveAttack(entity, target, controller, action, tick, rng);
		}
	}

	// Flush remaining open combo streaks
	for (const entity of all) {
		if (entity.currentCombo > 0) {
			entity.comboStreaks.push(entity.currentCombo);
			entity.currentCombo = 0;
		}
	}

	const alphaAlive = alphaTeam.some((e) => e.alive);
	const betaAlive = betaTeam.some((e) => e.alive);
	const winner: TeamId | "draw" =
		alphaAlive && !betaAlive ? "alpha" : betaAlive && !alphaAlive ? "beta" : "draw";

	return { winner, durationTicks, entities: all };
}

function aggregateTeamMetrics(
	team: TeamId,
	results: readonly DuelResult[],
): TeamMetrics {
	let wins = 0;
	let losses = 0;
	let draws = 0;
	let swings = 0;
	let hitsLanded = 0;
	let totalDamageDealt = 0;
	let totalDamageTaken = 0;
	let totalDeaths = 0;
	let totalKills = 0;
	const combos: number[] = [];
	const ttks: number[] = [];

	for (const r of results) {
		if (r.winner === team) wins++;
		else if (r.winner === "draw") draws++;
		else losses++;

		for (const e of r.entities) {
			if (e.team === team) {
				swings += e.swings;
				hitsLanded += e.hitsLanded;
				totalDamageDealt += e.damageDealt;
				totalDamageTaken += e.damageTaken;
				totalKills += e.kills;
				if (!e.alive) totalDeaths++;
				combos.push(...e.comboStreaks);
			} else if (!e.alive && e.firstHitTick !== null && e.deathTick !== null) {
				ttks.push(e.deathTick - e.firstHitTick);
			}
		}
	}

	const avgCombo =
		combos.length > 0 ? combos.reduce((a, b) => a + b, 0) / combos.length : 0;
	const maxCombo = combos.length > 0 ? Math.max(...combos) : 0;
	const avgTtkTicks =
		ttks.length > 0 ? ttks.reduce((a, b) => a + b, 0) / ttks.length : 0;

	return {
		team,
		wins,
		losses,
		draws,
		winRate: results.length > 0 ? wins / results.length : 0,
		hitRate: swings > 0 ? hitsLanded / swings : 0,
		avgCombo,
		maxCombo,
		totalDamageDealt,
		totalDamageTaken,
		avgTtkTicks,
		avgTtkSeconds: avgTtkTicks / 20,
		totalDeaths,
		totalKills,
	};
}

export function runScenarioSuite(
	scenario: ScenarioKind,
	alphaController: CombatController,
	betaController: CombatController,
	runs = 20,
	baseSeed = 1000,
): ScenarioReport {
	const results: DuelResult[] = [];
	for (let i = 0; i < runs; i++) {
		results.push(runDuel(scenario, alphaController, betaController, baseSeed + i));
	}

	const avgDurationTicks =
		results.reduce((acc, r) => acc + r.durationTicks, 0) / results.length;

	return {
		scenario,
		runs,
		alphaLabel: alphaController.profile.name,
		betaLabel: betaController.profile.name,
		alpha: aggregateTeamMetrics("alpha", results),
		beta: aggregateTeamMetrics("beta", results),
		avgDurationTicks,
	};
}

function formatPct(v: number): string {
	return `${(v * 100).toFixed(1)}%`;
}

function printReport(title: string, reports: readonly ScenarioReport[]): void {
	console.log(`\n=== ${title} ===`);
	for (const r of reports) {
		console.log(
			`\n[${r.scenario}] (${r.runs} runs, avg duration ${(r.avgDurationTicks / 20).toFixed(1)}s)`,
		);
		for (const side of [
			{ label: r.alphaLabel, m: r.alpha },
			{ label: r.betaLabel, m: r.beta },
		]) {
			console.log(
				`  ${side.m.team.toUpperCase()} (${side.label}): win=${formatPct(side.m.winRate)} ` +
					`hitRate=${formatPct(side.m.hitRate)} avgCombo=${side.m.avgCombo.toFixed(2)} ` +
					`maxCombo=${side.m.maxCombo} dmgDealt=${side.m.totalDamageDealt.toFixed(0)} ` +
					`dmgTaken=${side.m.totalDamageTaken.toFixed(0)} TTK=${side.m.avgTtkSeconds.toFixed(2)}s ` +
					`deaths=${side.m.totalDeaths} kills=${side.m.totalKills}`,
			);
		}
	}
}

function assertInvariants(reports: readonly ScenarioReport[]): void {
	for (const r of reports) {
		if (r.alpha.wins + r.alpha.losses + r.alpha.draws !== r.runs) {
			throw new Error(`Invalid win/loss/draw sum in ${r.scenario}`);
		}
		if (r.alpha.hitRate < 0 || r.alpha.hitRate > 1) {
			throw new Error(`Invalid hitRate in ${r.scenario}: ${r.alpha.hitRate}`);
		}
		if (r.alpha.totalDeaths !== r.beta.totalKills) {
			throw new Error(`Deaths/kills mismatch in ${r.scenario}`);
		}
	}
}

if (import.meta.main) {
	const scenarios: ScenarioKind[] = ["1v1", "2v2", "5v5"];
	const vanilla = new SimCombatController(VANILLA_BASELINE_PROFILE);
	const vanillaWithStew = new SimCombatController({
		...VANILLA_BASELINE_PROFILE,
		name: "vanilla-with-stew",
		useStewHeal: true,
	});
	const tactical = new SimCombatController(TACTICAL_PVP_PROFILE);

	const mirrorReports = scenarios.map((s) =>
		runScenarioSuite(s, vanilla, vanilla, 20, 1000),
	);
	const vsRawReports = scenarios.map((s) =>
		runScenarioSuite(s, tactical, vanilla, 20, 2000),
	);
	const vsStewReports = scenarios.map((s) =>
		runScenarioSuite(s, tactical, vanillaWithStew, 20, 3000),
	);

	assertInvariants(mirrorReports);
	assertInvariants(vsRawReports);
	assertInvariants(vsStewReports);

	printReport("Baseline Mirror (vanilla vs vanilla)", mirrorReports);
	printReport("Tactical AI vs Vanilla Raw (no stew)", vsRawReports);
	printReport("Tactical AI vs Vanilla + Stew (isolates PvP AI)", vsStewReports);
}
