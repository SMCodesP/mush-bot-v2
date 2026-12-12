import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import type { PerceptionPlayer } from "../../src/behavior/perception.ts";
import { loadConfig, type AppConfig } from "../../src/core/config.ts";
import type { BrainEntity } from "../../src/pvp/brain.ts";
import { TacticsController, type TacticsBot } from "../../src/worker/tactics.ts";

class FakePathfinder {
	readonly goals: Array<object | null> = [];
	movements = { allowSprinting: false };

	setGoal(goal: object | null, _dynamic?: boolean): void {
		this.goals.push(goal);
	}

	isMoving(): boolean {
		return false;
	}

	get last(): object | null | undefined {
		return this.goals[this.goals.length - 1];
	}
}

class FakeSwordPvp {
	readonly attacks: unknown[] = [];
	stops = 0;

	attack(target: unknown): void {
		this.attacks.push(target);
	}

	stop(): void {
		this.stops += 1;
	}
}

class FakeBot extends EventEmitter {
	readonly username: string;
	health = 20;
	food = 20;
	entity = {
		id: 1,
		position: new Vec3(0, 64, 0),
		velocity: new Vec3(0, 0, 0),
		yaw: 0,
		pitch: 0,
		height: 1.8,
		width: 0.6,
		onGround: true,
	};
	readonly players: Record<string, PerceptionPlayer | undefined> = {};
	readonly entities: Record<string, BrainEntity | undefined> = {};
	readonly inventory = { slots: [] };
	readonly heldItem = { name: "diamond_sword" };
	readonly world = { raycast: () => null };
	readonly pathfinder = new FakePathfinder();
	readonly swordpvp = new FakeSwordPvp();
	readonly looks: Vec3[] = [];
	readonly controls: Array<{ control: string; state: boolean }> = [];

	constructor(username = "bot1", withSwordPvp = true) {
		super();
		this.username = username;
		this.players[this.username] = {
			username: this.username,
			entity: this.entity,
			ping: 40,
		};
		if (!withSwordPvp) {
			delete (this as unknown as { swordpvp?: FakeSwordPvp }).swordpvp;
		}
	}

	lookAt(point: Vec3, _force?: boolean): Promise<void> {
		this.looks.push(point);
		return Promise.resolve();
	}

	setControlState(control: string, state: boolean): void {
		this.controls.push({ control, state });
	}

	addPlayer(
		username: string,
		position: Vec3,
		id: number,
		overrides: Partial<BrainEntity> = {},
	): BrainEntity {
		const entity: BrainEntity = {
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
			...overrides,
		};
		this.players[username] = { username, entity, ping: 35 };
		this.entities[String(id)] = entity;
		return entity;
	}

	asTacticsBot(): TacticsBot {
		return this as unknown as TacticsBot;
	}
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
		limit: 1,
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
		autoFollow: false,
		autoPvp: false,
		autoPvpMode: "retaliate",
		followLeader: "",
		pvpRange: 12,
		squadNames: [],
		accountPassword: "",
		accountPasswordSuffix: "#",
		autoLogin: false,
		leaderNames: [],
		controlToken: "",
		controlPort: 0,
		...overrides,
	};
}

const fakeTimers = {
	setInterval: (): number => 0,
	clearInterval: (): void => {},
};

interface Harness {
	bot: FakeBot;
	controller: TacticsController;
	clock: { now: number };
}

function harness(
	config: Partial<AppConfig> = {},
	behavior: { fallback?: boolean } = {},
): Harness {
	const bot = new FakeBot("bot1", !behavior.fallback);
	const clock = { now: 1000 };
	const controller = new TacticsController(bot.asTacticsBot(), makeConfig(config), {
		now: () => clock.now,
		timers: fakeTimers,
	});
	controller.start();
	return { bot, controller, clock };
}

function entityHurt(bot: FakeBot, attacker: BrainEntity): void {
	bot.emit("entityHurt", bot.entity, attacker);
}

describe("TacticsController", () => {
	test("segue o líder e mantém a squad como aliada", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			autoPvp: true,
			leaderNames: ["lider"],
			squadNames: ["aliado"],
		});
		const leader = bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		bot.addPlayer("aliado", new Vec3(2, 64, 5), 11);
		// Um "aliado" hostil não pode virar alvo do cérebro.
		const squadEntity = bot.players["aliado"]?.entity as BrainEntity;

		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.leader).toBe("lider");
		expect(snapshot.party).toEqual(["aliado", "lider"]);
		// Sem ameaça, o modo retaliate não chama o cérebro.
		expect(snapshot.brainState).toBeNull();
		expect(snapshot.follow?.running).toBe(true);
		expect(snapshot.follow?.target).not.toBeNull();

		const target = snapshot.follow?.target;
		expect(target).not.toBeNull();
		const leaderPoint = new Vec3(leader.position.x, leader.position.y, leader.position.z);
		expect(new Vec3(target!.x, target!.y, target!.z).distanceTo(leaderPoint)).toBeLessThan(8);
		expect(bot.pathfinder.last).toBeDefined();
		// Partiu da posição do bot, não de um golpe no aliado.
		expect(squadEntity.id).not.toBe(bot.entity.id);
	});

	test("deriva slot/count da squad e o líder não segue a si mesmo", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			leaderNames: ["lider"],
			squadNames: ["lider", "zebra", "bot1", "alfa"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		controller.tick();

		// Seguidores = squad menos o líder; ordenados: alfa(0), bot1(1), zebra(2).
		expect(controller.snapshot().follow?.count).toBe(3);
		expect(controller.snapshot().follow?.slot).toBe(1);

		const leaderBot = new FakeBot("lider");
		const leaderController = new TacticsController(leaderBot.asTacticsBot(), makeConfig({
			autoFollow: true,
			followLeader: "lider",
			leaderNames: ["lider"],
			squadNames: ["lider", "bot1"],
		}), { now: () => 1000, timers: fakeTimers });
		leaderController.start();
		leaderController.tick();

		expect(leaderController.snapshot().leader).toBe("lider");
		expect(leaderController.snapshot().follow).toBeNull();
	});

	test("retaliate ignora inimigo próximo sem ameaça e ataca após dano", () => {
		const { bot, controller } = harness({ autoPvp: true, autoPvpMode: "retaliate" });
		const enemy = bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);
		expect(controller.snapshot().brainState).toBeNull();

		entityHurt(bot, enemy);
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.brainState).toBe("ENGAGE");
		expect(snapshot.targetId).toBe(String(enemy.id));
		expect(bot.swordpvp.attacks).toHaveLength(1);
	});

	test("LeaderTracker força o alvo atacado pelo líder", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "retaliate",
			leaderNames: ["lider"],
		});
		const leader = bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		const enemy = bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);

		// O líder acerta o inimigo: o focusTarget do LeaderTracker vira alvo forçado.
		bot.emit("entityHurt", enemy, leader);
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.focusTarget).toBe("enemy");
		expect(snapshot.brainState).toBe("ENGAGE");
		expect(snapshot.assistState).toBe("IDLE");
		expect(bot.swordpvp.attacks).toHaveLength(1);
	});

	test("dano no líder dispara ASSIST via adaptPerceptionForAssist", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "retaliate",
			leaderNames: ["lider"],
		});
		const leader = bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		const enemy = bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.tick();
		expect(controller.snapshot().follow?.running).toBe(true);

		// O líder apanha do inimigo: AssistController entra em ASSIST e o
		// cérebro é acionado com o agressor como alvo forçado.
		bot.emit("entityHurt", leader, enemy);
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.leaderUnderAttack).toBe(true);
		expect(snapshot.assistState).toBe("ASSIST");
		expect(snapshot.assistTargetId).toBe("enemy");
		expect(snapshot.tacticalState).toBe("ASSIST");
		expect(snapshot.targetId).toBe(String(enemy.id));
		expect(bot.swordpvp.attacks).toHaveLength(1);
	});

	test("SquadCoordinator publica alvo e slot de cerco no modo aggressive", () => {
		const { bot, controller } = harness({
			autoPvp: true,
			autoPvpMode: "aggressive",
		});
		bot.addPlayer("enemy", new Vec3(0, 64, 6), 20);

		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.squadTargetId).toBe("enemy");
		expect(snapshot.assignedSlot).not.toBeNull();
		expect(snapshot.targetId).toBe("20");
		expect(snapshot.brainState).toBe("APPROACH");
	});

	test("setLeader encontra o líder sem diferenciar maiúsculas", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			followLeader: "Lider",
			leaderNames: ["Lider"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		controller.setLeader("lider");

		controller.tick();

		expect(controller.snapshot().leader).toBe("lider");
		expect(controller.snapshot().follow?.running).toBe(true);
	});

	test("setSquadTarget persiste e é limpo por SET_SQUAD_TARGET(null)", () => {
		const { bot, controller } = harness({ autoPvp: true, autoPvpMode: "retaliate" });
		bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);

		controller.setSquadTarget("enemy");
		controller.tick();
		expect(controller.snapshot().focusTarget).toBe("enemy");
		expect(controller.snapshot().brainState).toBe("ENGAGE");
		expect(bot.swordpvp.attacks).toHaveLength(1);

		controller.setSquadTarget(null);
		controller.tick();
		expect(controller.snapshot().focusTarget).toBeNull();
		expect(controller.snapshot().brainState).toBeNull();
	});

	test("regroup(posição) segura o follow e mira GoalNear", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			leaderNames: ["lider"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		controller.tick();
		expect(controller.snapshot().follow?.running).toBe(true);

		controller.regroup({ position: { x: 20, y: 64, z: 20 }, radius: 2 });

		const goal = bot.pathfinder.last as
			| { x?: number; y?: number; z?: number; range?: number; rangeSq?: number }
			| null;
		expect(goal?.x).toBe(20);
		expect(goal?.y).toBe(64);
		expect(goal?.z).toBe(20);
		const radius =
			goal?.rangeSq !== undefined ? Math.sqrt(goal.rangeSq) : goal?.range;
		expect(radius).toBe(2);
		expect(controller.snapshot().follow).toBeNull();

		// Chegou perto: solta o hold e retoma o follow.
		bot.entity.position = new Vec3(20, 64, 20);
		controller.tick();
		expect(controller.snapshot().follow?.running).toBe(true);
	});

	test("retaliate aceita focusTarget como ameaça e solta ao limpar", () => {
		const { bot, controller } = harness({ autoPvp: true, autoPvpMode: "retaliate" });
		bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);

		controller.setFocusTarget("enemy");
		controller.tick();
		expect(controller.snapshot().brainState).toBe("ENGAGE");
		expect(controller.snapshot().focusTarget).toBe("enemy");
		expect(bot.swordpvp.attacks).toHaveLength(1);

		controller.setFocusTarget(null);
		controller.tick();
		expect(controller.snapshot().brainState).toBeNull();
		expect(controller.snapshot().focusTarget).toBeNull();
		expect(bot.swordpvp.stops).toBeGreaterThan(0);
	});

	test("focusTarget vence o TargetSelector quando é elegível", () => {
		const { bot, controller } = harness({ autoPvp: true, autoPvpMode: "retaliate" });
		const alpha = bot.addPlayer("alpha", new Vec3(0, 64, 1.5), 20);
		const bravo = bot.addPlayer("bravo", new Vec3(2, 64, 0), 21);

		// O seletor normal prefere o mais próximo; o foco força o outro.
		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);

		controller.setFocusTarget("bravo");
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.brainState).toBe("ENGAGE");
		expect(snapshot.targetId).toBe(String(bravo.id));
		expect(snapshot.targetId).not.toBe(String(alpha.id));
		expect(bot.swordpvp.attacks).toHaveLength(1);
	});

	test("focusTarget aceita entity id e expira no TTL padrão de 3s", () => {
		const { bot, controller, clock } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "retaliate",
			leaderNames: ["lider"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		const enemy = bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		controller.setFocusTarget(String(enemy.id));
		controller.tick();
		expect(controller.snapshot().brainState).toBe("ENGAGE");
		expect(controller.snapshot().targetId).toBe(String(enemy.id));
		expect(bot.swordpvp.attacks).toHaveLength(1);

		clock.now += 3_001;
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.focusTarget).toBeNull();
		expect(snapshot.brainState).toBeNull();
		expect(snapshot.follow?.running).toBe(true);
		expect(bot.swordpvp.attacks).toHaveLength(1);
	});

	test("focusTarget com TTL explícito e alvo inelegível cai no follow", () => {
		const { bot, controller, clock } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "retaliate",
			leaderNames: ["lider"],
			squadNames: ["aliado"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		bot.addPlayer("aliado", new Vec3(0, 64, 2), 11);

		// Aliado nunca pode ser forçado como alvo.
		controller.setFocusTarget("aliado", 400);
		controller.tick();
		expect(bot.swordpvp.attacks).toHaveLength(0);
		expect(controller.snapshot().brainState).toBe("IDLE");
		expect(controller.snapshot().follow?.running).toBe(true);

		expect(controller.snapshot().focusTarget).toBe("aliado");
		clock.now += 401;
		controller.tick();
		expect(controller.snapshot().focusTarget).toBeNull();
	});

	test("aggressive procura alvo e suspende o follow no combate", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "aggressive",
			leaderNames: ["lider"],
			pvpRange: 12,
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);

		controller.tick();
		expect(controller.snapshot().follow?.running).toBe(true);

		bot.addPlayer("enemy", new Vec3(0, 64, 7), 20);
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.brainState).toBe("APPROACH");
		expect(snapshot.follow?.running).toBe(false);
		expect(bot.swordpvp.attacks).toHaveLength(0);
		expect(bot.pathfinder.last).toBeDefined();
	});

	test("aggressive respeita PVP_RANGE e volta a seguir", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			autoPvp: true,
			autoPvpMode: "aggressive",
			leaderNames: ["lider"],
			pvpRange: 5,
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		const enemy = bot.addPlayer("enemy", new Vec3(0, 64, 9), 20);

		controller.tick();
		expect(controller.snapshot().brainState).toBe("IDLE");
		expect(controller.snapshot().follow?.running).toBe(true);

		enemy.position = new Vec3(0, 64, 3);
		controller.tick();
		expect(controller.snapshot().brainState).toBe("ENGAGE");
		expect(controller.snapshot().follow?.running).toBe(false);
		expect(bot.swordpvp.attacks.length).toBeGreaterThan(0);
	});

	test("roda um tick tático a cada 2 physicsTick (ComboEngine por tick)", () => {
		const { bot, controller } = harness({
			autoPvp: true,
			autoPvpMode: "aggressive",
		});
		bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		const emit = (count: number): void => {
			for (let index = 0; index < count; index += 1) bot.emit("physicsTick");
		};

		// p1–p2: primeiro tick tático; o engine ainda não viu o alvo.
		emit(2);
		expect(bot.swordpvp.attacks).toHaveLength(0);

		// p3: engine ataca; p4 (tick tático) consome o hit latcheado.
		emit(1);
		expect(bot.swordpvp.attacks).toHaveLength(0);
		emit(1);
		expect(bot.swordpvp.attacks).toHaveLength(1);
		expect(controller.snapshot().combo?.attacks).toBeGreaterThanOrEqual(1);

		// Janela de i-frames de 10 ticks: nada novo até o próximo hit.
		emit(9);
		expect(bot.swordpvp.attacks).toHaveLength(1);

		emit(1);
		expect(bot.swordpvp.attacks).toHaveLength(2);
		expect(controller.snapshot().brainState).toBe("ENGAGE");
	});

	test("fallback aplica sprint do ComboEngine na aproximação (attackMode none)", () => {
		const { bot, controller } = harness(
			{ autoPvp: true, autoPvpMode: "aggressive" },
			{ fallback: true },
		);
		bot.addPlayer("enemy", new Vec3(0, 64, 6), 20);

		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.brainState).toBe("APPROACH");
		expect(bot.controls.some((entry) => entry.control === "sprint" && entry.state)).toBe(true);
	});

	test("fallback aplica jump do ComboEngine no prep de crit", () => {
		const { bot, controller } = harness(
			{ autoPvp: true, autoPvpMode: "aggressive" },
			{ fallback: true },
		);
		bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);

		for (let index = 0; index < 60; index += 1) bot.emit("physicsTick");

		expect(bot.controls.some((entry) => entry.control === "jump" && entry.state)).toBe(true);
		expect(controller.snapshot().combo?.attacks ?? 0).toBeGreaterThanOrEqual(1);
	});

	test("adaptPerceptionForAssist inválido não derruba o physicsTick", () => {
		const { bot, controller } = harness({
			autoPvp: true,
			autoPvpMode: "aggressive",
		});
		bot.addPlayer("enemy", new Vec3(0, 64, 2), 20);
		// NaN faz o adaptador lançar RangeError; o controller deve seguir vivo.
		bot.health = Number.NaN;

		expect(() => {
			for (let index = 0; index < 4; index += 1) bot.emit("physicsTick");
		}).not.toThrow();

		const snapshot = controller.snapshot();
		expect(snapshot.running).toBe(true);
		expect(snapshot.assistState).toBeNull();
		expect(snapshot.brainState).not.toBeNull();
	});

	test("setLeader troca o alvo do follow em execução", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			leaderNames: ["liderA", "liderB"],
		});
		const leaderA = bot.addPlayer("liderA", new Vec3(0, 64, 5), 10);
		const leaderB = bot.addPlayer("liderB", new Vec3(12, 64, 0), 11);

		controller.tick();
		expect(controller.snapshot().leader).toBe("liderA");

		controller.setLeader("liderB");
		controller.tick();

		const snapshot = controller.snapshot();
		expect(snapshot.leader).toBe("liderB");
		const target = snapshot.follow?.target;
		expect(target).not.toBeNull();
		const point = new Vec3(target!.x, target!.y, target!.z);
		const pointB = new Vec3(leaderB.position.x, leaderB.position.y, leaderB.position.z);
		const pointA = new Vec3(leaderA.position.x, leaderA.position.y, leaderA.position.z);
		expect(point.distanceTo(pointB)).toBeLessThan(point.distanceTo(pointA));
	});

	test("stop remove listeners e para o follow", () => {
		const { bot, controller } = harness({
			autoFollow: true,
			leaderNames: ["lider"],
		});
		bot.addPlayer("lider", new Vec3(0, 64, 5), 10);
		controller.tick();
		expect(controller.snapshot().follow?.running).toBe(true);
		expect(bot.listenerCount("physicsTick")).toBe(1);

		controller.stop();

		const snapshot = controller.snapshot();
		expect(snapshot.running).toBe(false);
		expect(snapshot.follow).toBeNull();
		expect(bot.listenerCount("physicsTick")).toBe(0);
		expect(bot.listenerCount("entityHurt")).toBe(0);
	});
});

describe("config de tática", () => {
	const keys = [
		"AUTO_FOLLOW",
		"AUTO_PVP",
		"AUTO_PVP_MODE",
		"FOLLOW_LEADER",
		"PVP_RANGE",
		"SQUAD_NAMES",
	] as const;
	const original: Record<string, string | undefined> = {};

	afterEach(() => {
		for (const key of keys) {
			if (original[key] === undefined) delete process.env[key];
			else process.env[key] = original[key];
		}
	});

	test("desligada por padrão", () => {
		for (const key of keys) {
			original[key] = process.env[key];
			delete process.env[key];
		}

		const config = loadConfig();
		expect(config.autoFollow).toBe(false);
		expect(config.autoPvp).toBe(false);
		expect(config.autoPvpMode).toBe("retaliate");
		expect(config.followLeader).toBe("");
		expect(config.pvpRange).toBe(12);
		expect(config.squadNames).toEqual([]);
	});

	test("lê flags e listas do ambiente", () => {
		for (const key of keys) original[key] = process.env[key];
		process.env["AUTO_FOLLOW"] = "true";
		process.env["AUTO_PVP"] = "yes";
		process.env["AUTO_PVP_MODE"] = "aggressive";
		process.env["FOLLOW_LEADER"] = "lider";
		process.env["PVP_RANGE"] = "8";
		process.env["SQUAD_NAMES"] = "a, b ,,";

		const config = loadConfig();
		expect(config.autoFollow).toBe(true);
		expect(config.autoPvp).toBe(true);
		expect(config.autoPvpMode).toBe("aggressive");
		expect(config.followLeader).toBe("lider");
		expect(config.pvpRange).toBe(8);
		expect(config.squadNames).toEqual(["a", "b"]);
	});
});
