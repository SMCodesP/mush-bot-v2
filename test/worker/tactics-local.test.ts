/**
 * Wave 3 — cenário local de 10 bots por 60 s simulados.
 *
 * O compose/Paper local (`test/e2e/local-server`) ainda não existe neste repo,
 * então a validação roda no harness determinístico de `test/worker`: 10 bots
 * fake com players/entities/inventory/swordpvp/pathfinder, timers manuais e
 * física simplificada (anda até o último goal do pathfinder).
 *
 * Cobre o contrato de aceite: formação (9 seguidores em slots próprios), party
 * nunca atacada, e forcedTarget do líder vencendo o seletor.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import type { FollowTimers } from "../../src/behavior/follow.ts";
import type { PerceptionPlayer } from "../../src/behavior/perception.ts";
import type { AppConfig } from "../../src/core/config.ts";
import type { BrainEntity } from "../../src/pvp/brain.ts";
import {
	TacticsController,
	type TacticsBot,
	type TacticsSnapshot,
} from "../../src/worker/tactics.ts";

const STEP_MS = 100;
const DURATION_MS = 60_000;
const MOVE_SPEED = 5; // blocos/s

class ManualTimers implements FollowTimers {
	private nextId = 1;
	private readonly jobs = new Map<number, { handler: () => void; ms: number; acc: number }>();

	setInterval(handler: () => void, ms: number): number {
		const id = this.nextId++;
		this.jobs.set(id, { handler, ms: Math.max(1, ms), acc: 0 });
		return id;
	}

	clearInterval(handle: unknown): void {
		this.jobs.delete(handle as number);
	}

	advance(deltaMs: number): void {
		for (const [id, job] of [...this.jobs]) {
			if (!this.jobs.has(id)) continue;
			job.acc += deltaMs;
			while (job.acc >= job.ms && this.jobs.has(id)) {
				job.acc -= job.ms;
				job.handler();
			}
		}
	}
}

class FakePathfinder {
	last: object | null = null;
	movements = { allowSprinting: false };

	setGoal(goal: object | null): void {
		this.last = goal;
	}

	isMoving(): boolean {
		return this.last !== null;
	}
}

class FakeSwordPvp {
	readonly attacks: Array<{ target: BrainEntity; at: number }> = [];
	stops = 0;

	constructor(private readonly clock: { now: number }) {}

	attack(target: unknown): void {
		this.attacks.push({ target: target as BrainEntity, at: this.clock.now });
	}

	stop(): void {
		this.stops += 1;
	}
}

class SimBot extends EventEmitter {
	health = 20;
	food = 20;
	entity: BrainEntity;
	readonly players: Record<string, PerceptionPlayer | undefined> = {};
	readonly entities: Record<string, BrainEntity | undefined> = {};
	readonly inventory = { slots: [] };
	readonly heldItem = { name: "diamond_sword" };
	readonly world = { raycast: () => null };
	readonly pathfinder = new FakePathfinder();
	readonly swordpvp: FakeSwordPvp;

	constructor(
		readonly username: string,
		id: number,
		position: Vec3,
		clock: { now: number },
	) {
		super();
		this.swordpvp = new FakeSwordPvp(clock);
		this.entity = {
			id,
			username,
			position,
			velocity: new Vec3(0, 0, 0),
			yaw: 0,
			pitch: 0,
			height: 1.8,
			width: 0.6,
			onGround: true,
			health: 20,
			isValid: true,
		};
		this.players[username] = { username, entity: this.entity, ping: 30 };
	}

	lookAt(_point: Vec3): Promise<void> {
		return Promise.resolve();
	}

	setControlState(): void {}

	asTacticsBot(): TacticsBot {
		return this as unknown as TacticsBot;
	}
}

interface SimEnemy extends BrainEntity {
	username: string;
}

interface SimWorld {
	clock: { now: number };
	leader: SimBot;
	bots: SimBot[];
	controllers: TacticsController[];
	timers: ManualTimers[];
	enemies: Record<"alpha" | "bravo", SimEnemy>;
}

function makeConfig(names: readonly string[], overrides: Partial<AppConfig> = {}): AppConfig {
	return {
		mongoUri: "",
		mongoDb: "accounts",
		mongoCollection: "created",
		host: "127.0.0.1",
		port: 25565,
		version: "1.8.9",
		auth: "offline",
		brand: "vanilla",
		mode: "",
		workers: 1,
		botsPerWorker: 1,
		limit: 10,
		warmupMs: 0,
		maxRestarts: 2,
		maxReconnects: 3,
		reconnectBaseMs: 10,
		reconnectMaxMs: 40,
		proxyFile: "proxies.txt",
		requireProxy: false,
		proxyBadCooldownMs: 5000,
		proxyTimeoutMs: 250,
		keepAliveTimeoutMs: 1000,
		pvpCps: 16,
		yawSpeed: 50,
		autoFollow: true,
		autoPvp: true,
		autoPvpMode: "retaliate",
		followLeader: names[0] ?? "",
		pvpRange: 12,
		squadNames: [...names],
		accountPassword: "",
		accountPasswordSuffix: "#",
		autoLogin: false,
		leaderNames: names.length > 0 ? [names[0]!] : [],
		controlToken: "",
		controlPort: 0,
		...overrides,
	};
}

function makeEnemy(id: number, username: string, position: Vec3): SimEnemy {
	return {
		id,
		username,
		position,
		velocity: new Vec3(0, 0, 0),
		yaw: 0,
		pitch: 0,
		height: 1.8,
		width: 0.6,
		onGround: true,
		health: 20,
		isValid: true,
	};
}

function createWorld(): SimWorld {
	const clock = { now: 1_000 };
	const names = Array.from({ length: 10 }, (_, index) => `bot${String(index + 1).padStart(2, "0")}`);

	const bots = names.map((username, index) => {
		// Espalha os bots ao redor do líder para a formação convergir.
		const angle = (Math.PI * 2 * index) / names.length;
		const radius = 2 + (index % 3);
		const position = new Vec3(
			Math.cos(angle) * radius,
			64,
			Math.sin(angle) * radius,
		);
		return new SimBot(username, index + 1, position, clock);
	});
	const leader = bots[0]!;

	const enemies = {
		alpha: makeEnemy(100, "enemyAlpha", new Vec3(3, 64, 1)),
		bravo: makeEnemy(101, "enemyBravo", new Vec3(0, 64, 8)),
	};

	// Cada bot enxerga todos os bots; inimigos só entram no render na fase de combate.
	for (const bot of bots) {
		for (const other of bots) {
			bot.players[other.username] = {
				username: other.username,
				entity: other.entity,
				ping: 30,
			};
			bot.entities[String(other.entity.id)] = other.entity;
		}
		bot.players[bot.username] = { username: bot.username, entity: bot.entity, ping: 30 };
	}

	const timers: ManualTimers[] = [];
	const controllers = bots.map((bot) => {
		const timer = new ManualTimers();
		timers.push(timer);
		const controller = new TacticsController(
			bot.asTacticsBot(),
			makeConfig(names),
			{ now: () => clock.now, timers: timer },
		);
		controller.start();
		return controller;
	});

	return { clock, leader, bots, controllers, timers, enemies };
}

function goalPoint(goal: unknown): { x: number; z: number } | null {
	if (!goal || typeof goal !== "object") return null;
	const record = goal as Record<string, unknown>;
	if (typeof record["x"] === "number" && typeof record["z"] === "number") {
		return { x: record["x"], z: record["z"] };
	}
	const entity = record["entity"] as { position?: { x: number; z: number } } | undefined;
	if (entity?.position) {
		return { x: entity.position.x, z: entity.position.z };
	}
	return null;
}

function stepWorld(world: SimWorld): void {
	world.clock.now += STEP_MS;
	for (let index = 0; index < world.bots.length; index += 1) {
		const bot = world.bots[index]!;
		const controller = world.controllers[index]!;
		world.timers[index]!.advance(STEP_MS);
		controller.tick();

		const point = goalPoint(bot.pathfinder.last);
		if (!point) continue;
		const position = bot.entity.position;
		const deltaX = point.x - position.x;
		const deltaZ = point.z - position.z;
		const distance = Math.hypot(deltaX, deltaZ);
		const step = MOVE_SPEED * (STEP_MS / 1000);
		if (distance <= step) {
			bot.entity.position = new Vec3(point.x, position.y, point.z);
		} else {
			bot.entity.position = new Vec3(
				position.x + (deltaX / distance) * step,
				position.y,
				position.z + (deltaZ / distance) * step,
			);
		}
	}
}

function snapshotFor(world: SimWorld, index: number): TacticsSnapshot {
	return world.controllers[index]!.snapshot();
}

function followers(world: SimWorld): SimBot[] {
	return world.bots.filter((bot) => bot.username !== world.leader.username);
}

function assertFormation(world: SimWorld, label: string): void {
	const leaderPosition = world.leader.entity.position;
	const targets: Vec3[] = [];
	const positions: Vec3[] = [];

	for (const bot of followers(world)) {
		const index = world.bots.indexOf(bot);
		const snapshot = snapshotFor(world, index);
		expect(snapshot.follow?.running, `${label}: follow ativo em ${bot.username}`).toBe(true);
		const target = snapshot.follow?.target;
		expect(target, `${label}: alvo de formação de ${bot.username}`).not.toBeNull();
		const point = new Vec3(target!.x, target!.y, target!.z);
		targets.push(point);
		const position = new Vec3(
			bot.entity.position.x,
			bot.entity.position.y,
			bot.entity.position.z,
		);
		positions.push(position);

		const distance = Math.hypot(point.x - leaderPosition.x, point.z - leaderPosition.z);
		expect(distance, `${label}: ${bot.username} longe demais`).toBeGreaterThan(2);
		expect(distance, `${label}: ${bot.username} perto demais`).toBeLessThan(7);
		expect(
			Math.hypot(
				position.x - leaderPosition.x,
				position.z - leaderPosition.z,
			),
			`${label}: ${bot.username} fora do raio final`,
		).toBeLessThan(8);
	}

	expect(targets.length).toBe(9);

	// Slots e posições não podem colidir entre os seguidores.
	for (let a = 0; a < targets.length; a += 1) {
		for (let b = a + 1; b < targets.length; b += 1) {
			expect(
				targets[a]!.distanceTo(targets[b]!),
				`${label}: slots ${a}/${b} colididos`,
			).toBeGreaterThan(0.5);
			expect(
				positions[a]!.distanceTo(positions[b]!),
				`${label}: bots ${a}/${b} colididos`,
			).toBeGreaterThan(0.3);
		}
	}
}

function partyHurt(world: SimWorld): void {
	for (let index = 0; index < world.bots.length; index += 1) {
		const bot = world.bots[index]!;
		const attacker = world.bots[(index + 1) % world.bots.length]!;
		bot.emit("entityHurt", bot.entity, attacker.entity);
	}
}

function addEnemies(world: SimWorld): void {
	for (const bot of world.bots) {
		for (const enemy of Object.values(world.enemies)) {
			bot.players[enemy.username] = { username: enemy.username, entity: enemy, ping: 30 };
			bot.entities[String(enemy.id)] = enemy;
		}
	}
}

function removeEnemies(world: SimWorld): void {
	for (const bot of world.bots) {
		for (const enemy of Object.values(world.enemies)) {
			delete bot.players[enemy.username];
			delete bot.entities[String(enemy.id)];
		}
	}
}

describe("cenário tático local (10 bots, 60 s)", () => {
	test(
		"formação, party protegida e forcedTarget do líder",
		() => {
			const world = createWorld();
			const leaderController = world.controllers[0]!;

			// Fase 1 (0–15 s): só follow. Aos 5 s a party "ataca" o próprio bot;
			// nenhum aliado pode virar alvo por isso.
			for (let elapsed = 0; elapsed < 15_000; elapsed += STEP_MS) {
				if (elapsed === 5_000) partyHurt(world);
				stepWorld(world);
			}

			expect(leaderController.snapshot().follow).toBeNull();
			assertFormation(world, "follow");

			const attacksBeforeFocus = world.bots.reduce(
				(total, bot) => total + bot.swordpvp.attacks.length,
				0,
			);
			expect(attacksBeforeFocus).toBe(0);

			// Fase 2 (15–40 s): o líder publica enemyBravo como foco (o
			// LeaderTracker reemite o TTL a cada segundo). enemyAlpha, mais
			// perto, não pode roubar o alvo.
			addEnemies(world);
			for (let elapsed = 15_000; elapsed < 40_000; elapsed += STEP_MS) {
				if (elapsed % 1_000 === 0) {
					leaderController.setFocusTarget("enemyBravo");
					for (const controller of world.controllers) {
						controller.setFocusTarget("enemyBravo");
					}
				}
				stepWorld(world);
			}

			const combatAttacks = world.bots.flatMap((bot) => bot.swordpvp.attacks);
			expect(combatAttacks.length).toBeGreaterThan(0);

			// Todos os 10 bots miram o alvo forçado (mesmo os que o cerco mantém
			// em 3,2–3,6 e ainda não entram no alcance de 3,0).
			for (let index = 0; index < world.bots.length; index += 1) {
				expect(snapshotFor(world, index).targetId).toBe(String(world.enemies.bravo.id));
			}

			const attackingBots = world.bots.filter((bot) => bot.swordpvp.attacks.length > 0);
			expect(attackingBots.length).toBeGreaterThanOrEqual(7);
			for (const attack of combatAttacks) {
				expect(attack.target.id).toBe(world.enemies.bravo.id);
				expect(attack.target.id).not.toBe(world.enemies.alpha.id);
			}

			// Fase 3 (40–60 s): foco limpo e inimigos fora do render; os bots
			// precisam voltar ao follow e reocupar a formação.
			for (const controller of world.controllers) controller.setFocusTarget(null);
			removeEnemies(world);
			const attacksAtPhase3 = world.bots.reduce(
				(total, bot) => total + bot.swordpvp.attacks.length,
				0,
			);

			for (let elapsed = 40_000 + STEP_MS; elapsed <= DURATION_MS; elapsed += STEP_MS) {
				stepWorld(world);
			}

			assertFormation(world, "reformação");
			const attacksAtEnd = world.bots.reduce(
				(total, bot) => total + bot.swordpvp.attacks.length,
				0,
			);
			expect(attacksAtEnd).toBe(attacksAtPhase3);
		},
		60_000,
	);
});
