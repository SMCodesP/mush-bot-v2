import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import mineflayer, { type Bot } from "mineflayer";
import { SocksClient } from "socks";
import { loadConfig, type AppConfig } from "../../src/core/config.ts";
import { StickyProxyAssigner, type ProxyEndpoint } from "../../src/core/proxy-file.ts";

class FakeGoalFollow {
	readonly entity: unknown;
	readonly range: number;
	constructor(entity: unknown, range: number) {
		this.entity = entity;
		this.range = range;
	}
}

class FakeGoalNear {
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly range: number;
	constructor(x: number, y: number, z: number, range: number) {
		this.x = x;
		this.y = y;
		this.z = z;
		this.range = range;
	}
}

class FakeMovements {
	allowFreeMotion = false;
	allowParkour = false;
	allowSprinting = false;
	readonly bot: unknown;
	constructor(bot: unknown) {
		this.bot = bot;
	}
}

mock.module("mineflayer-pathfinder", () => ({
	pathfinder: () => {},
	Movements: FakeMovements,
	goals: {
		GoalFollow: FakeGoalFollow,
		GoalNear: FakeGoalNear,
	},
}));

mock.module("@nxg-org/mineflayer-custom-pvp", () => ({
	default: () => {},
}));

const { BotRunner } = await import("../../src/worker/runner.ts");

interface FakeBotInstance extends EventEmitter {
	loadPlugin: ReturnType<typeof mock>;
	quit: ReturnType<typeof mock>;
	setQuickBarSlot: ReturnType<typeof mock>;
	clearControlStates: ReturnType<typeof mock>;
	chat: ReturnType<typeof mock>;
	supportFeature: ReturnType<typeof mock>;
	activateItem: ReturnType<typeof mock>;
	tossStack: ReturnType<typeof mock>;
	moveSlotItem: ReturnType<typeof mock>;
	pathfinder: {
		setGoal: ReturnType<typeof mock>;
		setMovements: ReturnType<typeof mock>;
	};
	swordpvp: {
		attack: ReturnType<typeof mock>;
		stop: ReturnType<typeof mock>;
		options: {
			cps: number;
			tapConfig: { enabled: boolean; mode: string; delay: number };
			strafeConfig: { enabled: boolean; mode: { mode: string } };
			rotateConfig: { smooth: boolean; mode: string };
			followConfig: { mode: string; distance: number; predictTicks: number };
			onHitConfig: { enabled: boolean; mode: string };
			shieldConfig: { enabled: boolean };
			shieldDisableConfig: { enabled: boolean };
			critConfig: { reaction: { enabled: boolean } };
		};
	};
	players: Record<string, { entity?: { position: { x: number; y: number; z: number } } }>;
	physics: { yawSpeed: number };
	inventory: { slots: Array<null | { slot: number; name: string; type: number; count: number }>; hotbarStart: number };
	health: number;
}

function createFakeBot(): FakeBotInstance {
	const emitter = new EventEmitter() as FakeBotInstance;
	emitter.loadPlugin = mock(() => {});
	emitter.quit = mock(() => {});
	emitter.setQuickBarSlot = mock(() => {});
	emitter.clearControlStates = mock(() => {});
	emitter.chat = mock(() => {});
	emitter.supportFeature = mock((feature: string) => feature === "doesntHaveOffHandSlot");
	emitter.activateItem = mock(() => {});
	emitter.tossStack = mock(async () => {});
	emitter.moveSlotItem = mock(async () => {});
	emitter.pathfinder = {
		setGoal: mock(() => {}),
		setMovements: mock(() => {}),
	};
	emitter.swordpvp = {
		attack: mock(async () => {}),
		stop: mock(() => {}),
		options: {
			cps: 10,
			tapConfig: { enabled: false, mode: "wtap", delay: 0 },
			strafeConfig: { enabled: false, mode: { mode: "intelligent" } },
			rotateConfig: { smooth: false, mode: "legit" },
			followConfig: { mode: "standard", distance: 3, predictTicks: 4 },
			onHitConfig: { enabled: false, mode: "backoff" },
			shieldConfig: { enabled: true },
			shieldDisableConfig: { enabled: true },
			critConfig: { reaction: { enabled: true } },
		},
	};
	emitter.players = {};
	emitter.physics = { yawSpeed: 1 };
	emitter.inventory = { slots: [], hotbarStart: 36 };
	emitter.health = 20;
	return emitter;
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
	return {
		...loadConfig(),
		mongoUri: "",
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
		requireProxy: false,
		proxyBadCooldownMs: 5000,
		proxyTimeoutMs: 250,
		keepAliveTimeoutMs: 1000,
		pvpCps: 16,
		yawSpeed: 50,
		accountPassword: "",
		autoLogin: false,
		leaderNames: [],
		controlToken: "",
		controlPort: 0,
		...overrides,
	};
}

function makeProxy(host = "10.0.0.1", port = 1080): ProxyEndpoint {
	return { raw: `${host}:${port}`, host, port, username: "secret-user", password: "secret-pass" };
}

type BotEvent = {
	type: string;
	nick: string;
	event: string;
	[key: string]: unknown;
};

describe("BotRunner", () => {
	let bots: FakeBotInstance[] = [];
	let createBotOptions: Array<Record<string, unknown>> = [];
	let createBotSpy: ReturnType<typeof spyOn> | undefined;
	let socksSpy: ReturnType<typeof spyOn> | undefined;
	const runnersToStop: Array<InstanceType<typeof BotRunner>> = [];

	beforeEach(() => {
		bots = [];
		createBotOptions = [];
		createBotSpy = spyOn(mineflayer, "createBot").mockImplementation(((opts: unknown) => {
			createBotOptions.push(opts as Record<string, unknown>);
			const bot = createFakeBot();
			bots.push(bot);
			return bot as unknown as Bot;
		}) as unknown as typeof mineflayer.createBot);
	});

	afterEach(() => {
		while (runnersToStop.length > 0) {
			runnersToStop.pop()?.stop("test_cleanup");
		}
		createBotSpy?.mockRestore();
		socksSpy?.mockRestore();
		createBotSpy = undefined;
		socksSpy = undefined;
	});

	test("backoff e reconexão: respeita maxReconnects, reseta attempts no spawn e emite gave_up", async () => {
		const events: BotEvent[] = [];
		const runner = new BotRunner("BotAlpha", {
			config: makeConfig({ maxReconnects: 2, reconnectBaseMs: 10, reconnectMaxMs: 20 }),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runner);

		runner.start();
		expect(bots).toHaveLength(1);
		expect(runner.snapshot().phase).toBe("connecting");

		// 1ª queda -> agenda reconexão (attempt 1)
		bots[0]!.emit("end");
		expect(runner.snapshot().phase).toBe("backoff");
		expect(runner.snapshot().attempts).toBe(1);

		await Bun.sleep(40);
		expect(bots).toHaveLength(2);

		// Spawn reseta attempts para 0 e coloca phase em online
		bots[1]!.emit("spawn");
		expect(runner.snapshot().phase).toBe("online");
		expect(runner.snapshot().attempts).toBe(0);

		// Derruba 3 vezes seguidas: 1 e 2 reconectam, 3ª excede maxReconnects=2 -> gave_up
		bots[1]!.emit("end");
		await Bun.sleep(40);
		expect(bots).toHaveLength(3);

		bots[2]!.emit("end");
		await Bun.sleep(40);
		expect(bots).toHaveLength(4);

		bots[3]!.emit("end");
		expect(runner.snapshot().phase).toBe("gave_up");
		const gaveUp = events.find((e) => e.event === "gave_up");
		expect(gaveUp).toBeDefined();
		expect(gaveUp?.["reason"]).toBe("end");
		expect(gaveUp?.["attempts"]).toBe(3);

		// Não agenda mais conexões após gave_up
		await Bun.sleep(40);
		expect(bots).toHaveLength(4);
	});

	test("timeout SOCKS: marca proxy ruim, emite proxy_error/proxy_bad e encerra client", () => {
		const events: BotEvent[] = [];
		const proxy = makeProxy("10.1.1.1", 1080);
		const assigner = new StickyProxyAssigner();

		socksSpy = spyOn(SocksClient, "createConnection").mockImplementation(((
			opts: { timeout?: number },
			cb: (err: Error | null, info?: { socket: unknown }) => void,
		) => {
			expect(opts.timeout).toBe(321);
			cb(new Error("Socks5 proxy connection timed out"));
			return undefined as never;
		}) as unknown as typeof SocksClient.createConnection);

		const runner = new BotRunner("BotSocks", {
			config: makeConfig({ requireProxy: true, proxyTimeoutMs: 321, proxyBadCooldownMs: 5000 }),
			proxies: [proxy],
			assigner,
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runner);

		runner.start();
		expect(createBotOptions).toHaveLength(1);
		const connectFn = createBotOptions[0]!["connect"] as ((client: unknown) => void) | undefined;
		expect(typeof connectFn).toBe("function");

		const client = Object.assign(new EventEmitter(), {
			end: mock(() => {}),
			setSocket: mock(() => {}),
		});
		connectFn!(client);

		expect(assigner.isCoolingDown(proxy.raw)).toBe(true);
		expect(client.end).toHaveBeenCalledWith("Error: Socks5 proxy connection timed out");
		expect(events.some((e) => e.event === "proxy_error")).toBe(true);
		const proxyBad = events.find((e) => e.event === "proxy_bad");
		expect(proxyBad?.["proxy"]).toBe("10.1.1.1:1080");
		expect(JSON.stringify(events)).not.toContain("secret-user");
		expect(JSON.stringify(events)).not.toContain("secret-pass");
	});

	test("SOCKS connect com sucesso: injeta socket no client e emite connect", () => {
		const proxy = makeProxy("10.1.1.2", 1080);
		const fakeSocket = { fake: true };

		socksSpy = spyOn(SocksClient, "createConnection").mockImplementation(((
			_opts: unknown,
			cb: (err: Error | null, info?: { socket: unknown }) => void,
		) => {
			cb(null, { socket: fakeSocket });
			return undefined as never;
		}) as unknown as typeof SocksClient.createConnection);

		const runner = new BotRunner("BotSocksOk", {
			config: makeConfig({ requireProxy: true }),
			proxies: [proxy],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const connectFn = createBotOptions[0]!["connect"] as (client: unknown) => void;
		const client = Object.assign(new EventEmitter(), {
			end: mock(() => {}),
			setSocket: mock(() => {}),
		});
		let connected = false;
		client.on("connect", () => {
			connected = true;
		});

		connectFn(client);
		expect(client.setSocket).toHaveBeenCalledWith(fakeSocket);
		expect(connected).toBe(true);
	});

	test("teardown em kick e error: chama bot.quit, ignora eventos zumbis, trata proxy_blocked, already_online e ban", () => {
		const events: BotEvent[] = [];
		const proxy = makeProxy("10.2.2.2", 1080);
		const assigner = new StickyProxyAssigner();

		const runner = new BotRunner("BotKick", {
			config: makeConfig({ requireProxy: true, maxReconnects: 5, reconnectBaseMs: 500 }),
			proxies: [proxy],
			assigner,
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runner);

		runner.start();
		const firstBot = bots[0]!;

		// Kick por proxy bloqueado -> marca proxy ruim, chama quit("kicked") e agenda reconnect
		firstBot.emit("kicked", "Tente remover proxy");
		expect(firstBot.quit).toHaveBeenCalledWith("kicked");
		expect(assigner.isCoolingDown(proxy.raw)).toBe(true);
		expect(runner.snapshot().proxy).toBeNull();
		expect(events.some((e) => e.event === "proxy_bad")).toBe(true);
		expect(events.find((e) => e.event === "reconnect_scheduled")?.["reason"]).toBe("proxy_blocked");

		// Evento atrasado do bot antigo (generation antiga) deve ser ignorado
		firstBot.emit("error", new Error("late socket error"));
		expect(events.some((e) => e.event === "error")).toBe(false);

		// Testa error no bot ativo -> detachBot("error") + agenda reconnect
		const runnerErr = new BotRunner("BotErr", {
			config: makeConfig({ maxReconnects: 5, reconnectBaseMs: 500 }),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runnerErr);
		runnerErr.start();
		const errBot = bots[1]!;
		errBot.emit("error", new Error("ECONNRESET"));
		expect(errBot.quit).toHaveBeenCalledWith("error");
		expect(events.some((e) => e.event === "error")).toBe(true);
		expect(events.some((e) => e.event === "reconnect_scheduled" && e.nick === "BotErr")).toBe(true);

		// Testa already_online -> delay fixo de 30_000ms
		const runnerOnline = new BotRunner("BotAlready", {
			config: makeConfig({ maxReconnects: 5, reconnectBaseMs: 10 }),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runnerOnline);
		runnerOnline.start();
		bots[2]!.emit("kicked", "Você já está conectado!");
		const alreadySched = events.find(
			(e) => e.event === "reconnect_scheduled" && e.nick === "BotAlready",
		);
		expect(alreadySched?.["reason"]).toBe("already_online");
		expect(alreadySched?.["delayMs"]).toBe(30_000);

		// Testa banida permanente -> stop("banned") e libera assigner
		const banProxy = makeProxy("10.3.3.3", 1080);
		const banAssigner = new StickyProxyAssigner();
		const runnerBan = new BotRunner("BotBan", {
			config: makeConfig({ requireProxy: true }),
			proxies: [banProxy],
			assigner: banAssigner,
			send: (msg) => events.push(msg as BotEvent),
		});
		runnersToStop.push(runnerBan);
		runnerBan.start();
		const banBot = bots[3]!;
		banBot.emit("kicked", "Sua conta foi banida permanentemente");
		expect(runnerBan.snapshot().phase).toBe("stopped");
		expect(banBot.quit).toHaveBeenCalledWith("banned");
		expect(banAssigner.assignmentOf("BotBan")).toBeUndefined();
		expect(events.some((e) => e.event === "banned" && e.nick === "BotBan")).toBe(true);
		expect(events.some((e) => e.event === "stopped" && e.nick === "BotBan")).toBe(true);
	});

	test("táticas ativas delegam FOLLOW/ATTACK e teardown limpa listeners no end", () => {
		const runner = new BotRunner("BotTactics", {
			config: makeConfig({
				autoFollow: true,
				autoPvp: true,
				followLeader: "Leader1",
				leaderNames: ["Leader1"],
			}),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const bot = bots[0]!;
		bot.emit("spawn");

		expect(runner.snapshot().phase).toBe("online");
		expect(bot.listenerCount("physicsTick")).toBe(1);
		expect(bot.listenerCount("entityHurt")).toBeGreaterThan(0);

		// Com TacticsController ativo, os comandos vão para o controller e não
		// disputam pathfinder/swordpvp com o tick tático.
		expect(runner.handleCommand({ type: "FOLLOW", payload: { leaderId: "Leader1" } })).toEqual({
			ok: true,
		});
		expect(runner.handleCommand({ type: "ATTACK", payload: { targetId: "Enemy1" } })).toEqual({
			ok: true,
		});
		expect(bot.pathfinder.setGoal).not.toHaveBeenCalled();
		expect(bot.swordpvp.attack).not.toHaveBeenCalled();

		// O evento end precisa derrubar follow/listeners antes de reconectar.
		bot.emit("end");
		expect(bot.listenerCount("physicsTick")).toBe(0);
		expect(bot.listenerCount("entityHurt")).toBe(0);
	});

	test("STOP com táticas ativas derruba o controller antes de limpar o bot", () => {
		const runner = new BotRunner("BotTacticsStop", {
			config: makeConfig({
				autoFollow: true,
				autoPvp: true,
				followLeader: "Leader1",
				leaderNames: ["Leader1"],
			}),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const bot = bots[0]!;
		bot.emit("spawn");
		expect(bot.listenerCount("physicsTick")).toBe(1);

		expect(runner.handleCommand({ type: "STOP" })).toEqual({ ok: true });
		expect(bot.listenerCount("physicsTick")).toBe(0);
		expect(bot.swordpvp.stop).toHaveBeenCalled();
		expect(bot.pathfinder.setGoal).toHaveBeenCalledWith(null);
	});

	test("comandos HEAL/SET_LEADER/SET_SQUAD_TARGET/REGROUP com posição respondem ack", () => {
		const runner = new BotRunner("BotTacticsCmd", {
			config: makeConfig({
				autoFollow: true,
				autoPvp: true,
				followLeader: "Leader1",
				leaderNames: ["Leader1"],
			}),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const bot = bots[0]!;
		(bot as unknown as { entity: { position: { x: number; y: number; z: number } } }).entity = {
			position: { x: 0, y: 64, z: 0 },
		};
		bot.emit("spawn");

		expect(runner.handleCommand({ type: "SET_LEADER", payload: { leaderId: "Leader2" } })).toEqual({
			ok: true,
		});
		expect(
			runner.handleCommand({
				type: "SET_SQUAD_TARGET",
				payload: { squadId: "squad-1", targetId: "Enemy1" },
			}),
		).toEqual({ ok: true });
		expect(
			runner.handleCommand({
				type: "SET_SQUAD_TARGET",
				payload: { squadId: "squad-1", targetId: null },
			}),
		).toEqual({ ok: true });

		expect(
			runner.handleCommand({
				type: "REGROUP",
				payload: { position: { x: 20, y: 64, z: 20 }, radius: 2 },
			}),
		).toEqual({ ok: true });
		const goal = bot.pathfinder.setGoal.mock.calls.at(-1)?.[0] as
			| { x: number; z: number; range: number }
			| undefined;
		expect(goal?.x).toBe(20);
		expect(goal?.z).toBe(20);
		expect(goal?.range).toBe(2);

		bot.health = 10;
		bot.inventory.slots = [{ slot: 36, name: "mushroom_stew", count: 1, type: 282 }];
		expect(
			runner.handleCommand({ type: "HEAL", payload: { minHealth: 20 } }),
		).toEqual({ ok: true });
		expect(bot.setQuickBarSlot).toHaveBeenCalledWith(0);
		expect(bot.activateItem).toHaveBeenCalled();

		// Payloads inválidos e comandos sem táticas ativas devolvem erro.
		expect(runner.handleCommand({ type: "HEAL", payload: { minHealth: 25 } })).toEqual({
			ok: false,
			error: "invalid_minHealth",
		});
		expect(
			runner.handleCommand({
				type: "SET_SQUAD_TARGET",
				payload: { squadId: "squad-1" },
			}),
		).toEqual({ ok: false, error: "missing_targetId" });
		expect(
			runner.handleCommand({
				type: "REGROUP",
				payload: { position: { x: Number.NaN, y: 64, z: 0 } },
			}),
		).toEqual({ ok: false, error: "invalid_position" });
	});

	test("SET_LEADER/SET_SQUAD_TARGET sem táticas devolvem tactics_inactive", () => {
		const runner = new BotRunner("BotNoTacticsCmd", {
			config: makeConfig(),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const bot = bots[0]!;
		bot.emit("spawn");

		expect(runner.handleCommand({ type: "SET_LEADER", payload: { leaderId: "L" } })).toEqual({
			ok: false,
			error: "tactics_inactive",
		});
		expect(
			runner.handleCommand({
				type: "SET_SQUAD_TARGET",
				payload: { squadId: "s", targetId: "E" },
			}),
		).toEqual({ ok: false, error: "tactics_inactive" });
	});

	test("handleCommand executa FOLLOW, ATTACK, STOP e REGROUP e ignora quando parado", () => {
		const runner = new BotRunner("BotCmd", {
			config: makeConfig(),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		// Sem bot ativo -> no-op
		runner.handleCommand({ type: "STOP" });

		runner.start();
		const bot = bots[0]!;
		const leaderEntity = { position: { x: 10, y: 64, z: -20 } };
		const targetEntity = { position: { x: 15, y: 64, z: -18 } };
		bot.players["Leader1"] = { entity: leaderEntity };
		bot.players["Enemy1"] = { entity: targetEntity };

		// FOLLOW
		runner.handleCommand({ type: "follow", payload: { leaderId: "Leader1" } });
		expect(bot.pathfinder.setGoal).toHaveBeenCalledTimes(1);
		const followGoal = bot.pathfinder.setGoal.mock.calls[0]![0] as FakeGoalFollow;
		expect(followGoal).toBeInstanceOf(FakeGoalFollow);
		expect(followGoal.entity).toBe(leaderEntity);
		expect(followGoal.range).toBe(3);
		expect(bot.pathfinder.setGoal.mock.calls[0]![1]).toBe(true);

		// ATTACK / ATACAR
		runner.handleCommand({ type: "ATTACK", payload: { targetId: "Enemy1" } });
		expect(bot.setQuickBarSlot).toHaveBeenCalledWith(0);
		expect(bot.swordpvp.attack).toHaveBeenCalledWith(targetEntity);

		runner.handleCommand({ type: "ATACAR", payload: { targetId: "Enemy1" } });
		expect(bot.swordpvp.attack).toHaveBeenCalledTimes(2);

		// REGROUP
		runner.handleCommand({ type: "REGROUP", payload: { leaderId: "Leader1" } });
		expect(bot.pathfinder.setGoal).toHaveBeenCalledTimes(2);
		const nearGoal = bot.pathfinder.setGoal.mock.calls[1]![0] as FakeGoalNear;
		expect(nearGoal).toBeInstanceOf(FakeGoalNear);
		expect(nearGoal.x).toBe(10);
		expect(nearGoal.y).toBe(64);
		expect(nearGoal.z).toBe(-20);
		expect(nearGoal.range).toBe(2);

		// STOP
		runner.handleCommand({ type: "STOP" });
		expect(bot.swordpvp.stop).toHaveBeenCalledTimes(1);
		expect(bot.pathfinder.setGoal).toHaveBeenLastCalledWith(null);
		expect(bot.clearControlStates).toHaveBeenCalledTimes(1);

		// Após stop, comandos são ignorados
		runner.stop("done");
		runner.handleCommand({ type: "ATTACK", payload: { targetId: "Enemy1" } });
		expect(bot.swordpvp.attack).toHaveBeenCalledTimes(2);
	});

	test("ignora evento message com position 'chat' e processa 'system'", async () => {
		const runner = new BotRunner("BotChatPos", {
			config: makeConfig({ autoLogin: true, accountPassword: "pw", accountPasswordSuffix: "#" }),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		runner.start();
		const bot = bots[0]!;
		const loginMsg = { toString: () => "Use /login <senha> para entrar" };

		// Mensagem de chat de jogador não deve disparar /login
		bot.emit("message", loginMsg, "chat");
		await Bun.sleep(5);
		expect(bot.chat).not.toHaveBeenCalled();

		// Mensagem de sistema deve disparar /login
		bot.emit("message", loginMsg, "system");
		await Bun.sleep(5);
		expect(bot.chat).toHaveBeenCalledWith("/login pw");
	});

	test("handleCommand retorna { ok, error } para comandos válidos, inválidos e bot desconectado/parado", () => {
		const runner = new BotRunner("BotAck", {
			config: makeConfig(),
			proxies: [],
			assigner: new StickyProxyAssigner(),
			send: () => {},
		});
		runnersToStop.push(runner);

		// Antes de conectar
		expect(runner.handleCommand({ type: "STOP" })).toEqual({
			ok: false,
			error: "bot_not_connected",
		});

		runner.start();
		const bot = bots[0]!;
		bot.players["Leader1"] = { entity: { position: { x: 1, y: 64, z: 2 } } };
		bot.players["Enemy1"] = { entity: { position: { x: 4, y: 64, z: 5 } } };

		expect(runner.handleCommand({ type: "FOLLOW", payload: { leaderId: "Leader1" } })).toEqual({
			ok: true,
		});
		expect(runner.handleCommand({ type: "ATTACK", payload: { targetId: "Enemy1" } })).toEqual({
			ok: true,
		});
		expect(runner.handleCommand({ type: "REGROUP", payload: { leaderId: "Leader1" } })).toEqual({
			ok: true,
		});
		expect(runner.handleCommand({ type: "STOP" })).toEqual({ ok: true });

		expect(runner.handleCommand({ type: "FOLLOW", payload: {} })).toEqual({
			ok: false,
			error: "missing_leaderId",
		});
		expect(runner.handleCommand({ type: "FOLLOW", payload: { leaderId: "Missing" } })).toEqual({
			ok: false,
			error: "leader_not_found:Missing",
		});
		expect(runner.handleCommand({ type: "ATTACK", payload: { targetId: "Ghost" } })).toEqual({
			ok: false,
			error: "target_not_found:Ghost",
		});
		expect(runner.handleCommand({ type: "FLY" })).toEqual({
			ok: false,
			error: "unsupported_command:FLY",
		});

		runner.stop("done");
		expect(runner.handleCommand({ type: "STOP" })).toEqual({
			ok: false,
			error: "bot_stopped",
		});
	});
});
