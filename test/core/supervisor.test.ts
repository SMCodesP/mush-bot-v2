import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

interface AccountDoc {
	nick: string;
	online?: boolean;
	party?: boolean;
	banned?: boolean;
	claimedAt?: Date;
	lastSeenAt?: Date;
	bannedAt?: Date;
}

interface UpdateCall {
	filter: Record<string, unknown>;
	update: Record<string, unknown>;
}

interface FindCall {
	filter: Record<string, unknown>;
	options: { limit?: number };
}

class ExitSignal extends Error {
	readonly code: number;
	constructor(code: number) {
		super(`EXIT:${code}`);
		this.code = code;
	}
}

async function waitUntil(
	predicate: () => boolean,
	timeoutMs = 2000,
	intervalMs = 5,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
		}
		await Bun.sleep(intervalMs);
	}
}

function matchesCondition(doc: Record<string, unknown>, key: string, cond: unknown): boolean {
	const val = doc[key];
	if (typeof cond === "object" && cond !== null && !Array.isArray(cond) && !(cond instanceof Date)) {
		const ops = cond as Record<string, unknown>;
		if ("$ne" in ops && val === ops["$ne"]) return false;
		if ("$in" in ops && Array.isArray(ops["$in"]) && !ops["$in"].includes(val)) return false;
		if ("$lt" in ops) {
			if (!(val instanceof Date) || !(ops["$lt"] instanceof Date)) return false;
			if (!(val.getTime() < ops["$lt"].getTime())) return false;
		}
		if ("$exists" in ops) {
			const exists = val !== undefined;
			if (exists !== ops["$exists"]) return false;
		}
		return true;
	}
	return val === cond;
}

function matchesFilter(doc: AccountDoc, filter: Record<string, unknown>): boolean {
	const rec = doc as unknown as Record<string, unknown>;
	for (const [key, cond] of Object.entries(filter)) {
		if (key === "$or" && Array.isArray(cond)) {
			if (!cond.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
			continue;
		}
		if (!matchesCondition(rec, key, cond)) return false;
	}
	return true;
}

function applyUpdate(doc: AccountDoc, update: Record<string, unknown>): void {
	const rec = doc as unknown as Record<string, unknown>;
	const set = update["$set"] as Record<string, unknown> | undefined;
	if (set) {
		for (const [k, v] of Object.entries(set)) rec[k] = v;
	}
	const unset = update["$unset"] as Record<string, unknown> | undefined;
	if (unset) {
		for (const k of Object.keys(unset)) delete rec[k];
	}
}

interface FakeMongoState {
	accounts: AccountDoc[];
	findCalls: FindCall[];
	updateManyCalls: UpdateCall[];
	updateOneCalls: UpdateCall[];
	beforeClaim?: (nick: string) => void;
	closed: boolean;
}

let mongoState: FakeMongoState = {
	accounts: [],
	findCalls: [],
	updateManyCalls: [],
	updateOneCalls: [],
	closed: false,
};

mock.module("mongodb", () => ({
	MongoClient: class FakeMongoClient {
		async connect(): Promise<this> {
			return this;
		}
		async close(): Promise<void> {
			mongoState.closed = true;
		}
		db(): { collection: () => unknown } {
			return {
				collection: () => ({
					find(filter: Record<string, unknown>, options: { limit?: number } = {}) {
						mongoState.findCalls.push({ filter, options });
						const matched = mongoState.accounts.filter((d) => matchesFilter(d, filter));
						const limited =
							typeof options.limit === "number" ? matched.slice(0, options.limit) : matched;
						return {
							toArray: async () => limited.map((d) => ({ ...d })),
						};
					},
					async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
						mongoState.updateManyCalls.push({ filter, update });
						let modifiedCount = 0;
						for (const doc of mongoState.accounts) {
							if (matchesFilter(doc, filter)) {
								applyUpdate(doc, update);
								modifiedCount++;
							}
						}
						return { modifiedCount };
					},
					async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
						mongoState.updateOneCalls.push({ filter, update });
						const nick = filter["nick"];
						if (typeof nick === "string" && mongoState.beforeClaim) {
							mongoState.beforeClaim(nick);
						}
						for (const doc of mongoState.accounts) {
							if (matchesFilter(doc, filter)) {
								applyUpdate(doc, update);
								return { modifiedCount: 1 };
							}
						}
						return { modifiedCount: 0 };
					},
				}),
			};
		}
	},
}));

interface SpawnedWorkerFake {
	cmd: string[];
	env?: Record<string, string | undefined>;
	ipc: (message: unknown) => void;
	send: ReturnType<typeof mock>;
	kill: ReturnType<typeof mock>;
	resolveExit: (code: number) => void;
}

let caseCounter = 0;
const savedEnv: Record<string, string | undefined> = {};
const envKeys = [
	"MONGO_URI",
	"WORKERS",
	"BOTS_PER_WORKER",
	"BOT_LIMIT",
	"WARMUP_MS",
	"CONTROL_PORT",
	"CONTROL_TOKEN",
	"RECONNECT_BASE_MS",
	"RECONNECT_MAX_MS",
	"MAX_RESTARTS",
];

describe("index.ts supervisor", () => {
	let spawnSpy: ReturnType<typeof spyOn> | undefined;
	let exitSpy: ReturnType<typeof spyOn> | undefined;
	let spawnedWorkers: SpawnedWorkerFake[] = [];
	let throwOnExit = false;

	beforeEach(() => {
		for (const key of envKeys) {
			savedEnv[key] = process.env[key];
		}
		process.env["MONGO_URI"] = "mongodb://fake.local:27017";
		process.env["WORKERS"] = "2";
		process.env["BOTS_PER_WORKER"] = "2";
		process.env["BOT_LIMIT"] = "10";
		process.env["WARMUP_MS"] = "0";
		process.env["CONTROL_PORT"] = String(31000 + (process.pid % 5000) + caseCounter);
		process.env["CONTROL_TOKEN"] = "test-token";
		process.env["RECONNECT_BASE_MS"] = "100";
		process.env["RECONNECT_MAX_MS"] = "1000";
		process.env["MAX_RESTARTS"] = "1";

		mongoState = {
			accounts: [],
			findCalls: [],
			updateManyCalls: [],
			updateOneCalls: [],
			closed: false,
		};
		spawnedWorkers = [];
		throwOnExit = false;

		spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
			cmd: string[],
			opts: { ipc?: (msg: unknown) => void; env?: Record<string, string | undefined> },
		) => {
			let resolveExit!: (code: number) => void;
			let exitedResolved = false;
			const resolveOnce = (code: number): void => {
				if (exitedResolved) return;
				exitedResolved = true;
				resolveExit(code);
			};
			const exited = new Promise<number>((resolve) => {
				resolveExit = resolve;
			});
			const send = mock((msg: unknown) => {
				if (
					typeof msg === "object" &&
					msg !== null &&
					(msg as Record<string, unknown>)["type"] === "shutdown"
				) {
					resolveOnce(0);
				}
			});
			const kill = mock(() => {
				resolveOnce(0);
			});
			spawnedWorkers.push({
				cmd,
				env: opts?.env,
				ipc: opts?.ipc ?? (() => {}),
				send,
				kill,
				resolveExit: resolveOnce,
			});
			return { exited, send, kill } as unknown as Bun.Subprocess;
		}) as unknown as typeof Bun.spawn);

		exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
			if (throwOnExit) throw new ExitSignal(code ?? 0);
			return undefined as never;
		}) as typeof process.exit);
	});

	afterEach(async () => {
		throwOnExit = false;
		if (process.listenerCount("SIGINT") > 0) {
			process.emit("SIGINT");
			await waitUntil(() => mongoState.closed, 2000).catch(() => {});
		}
		process.removeAllListeners("SIGINT");
		process.removeAllListeners("SIGTERM");

		spawnSpy?.mockRestore();
		exitSpy?.mockRestore();
		for (const key of envKeys) {
			const val = savedEnv[key];
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
	});

	test("reaper libera claims órfãos e contas online sem heartbeat, preservando contas vivas", async () => {
		const now = Date.now();
		mongoState.accounts = [
			// Claim antigo nunca confirmado (>15m) -> deve ser liberado
			{ nick: "StaleClaim", online: false, claimedAt: new Date(now - 20 * 60_000) },
			// Online sem heartbeat (>5m) -> deve ser liberado
			{ nick: "DeadHeartbeat", online: true, lastSeenAt: new Date(now - 10 * 60_000) },
			// Online sem lastSeenAt e claimedAt > 15m -> deve ser liberado
			{ nick: "NeverConfirmed", online: true, claimedAt: new Date(now - 20 * 60_000) },
			// Online vivo com heartbeat recente -> NÃO deve ser liberado pelo reaper
			{ nick: "AliveBot", online: true, lastSeenAt: new Date(now - 30_000) },
		];

		process.env["WORKERS"] = "2";
		process.env["BOTS_PER_WORKER"] = "2";
		process.env["BOT_LIMIT"] = "10";

		await import(`../../index.ts?case=${++caseCounter}`);

		// Reaper rodou updateMany antes de findAvailable
		expect(mongoState.updateManyCalls.length).toBeGreaterThanOrEqual(1);

		const alive = mongoState.accounts.find((a) => a.nick === "AliveBot")!;
		expect(alive.online).toBe(true);

		// Os 3 liberados foram re-reivindicados por este supervisor
		for (const nick of ["StaleClaim", "DeadHeartbeat", "NeverConfirmed"]) {
			const doc = mongoState.accounts.find((a) => a.nick === nick)!;
			expect(doc.online).toBe(true);
			expect(doc.claimedAt).toBeInstanceOf(Date);
		}
	});

	test("claim atômico e capacidade: respeita min(limit, workers*botsPerWorker) e ignora conta já reivindicada", async () => {
		mongoState.accounts = [
			{ nick: "Acc1" },
			{ nick: "Acc2" },
			{ nick: "Acc3" },
			{ nick: "Acc4" },
			{ nick: "Acc5" },
			{ nick: "AccBanned", banned: true },
		];

		// Simula corrida: outro supervisor reivindica Acc2 antes do updateOne atômico
		mongoState.beforeClaim = (nick) => {
			if (nick === "Acc2") {
				const doc = mongoState.accounts.find((a) => a.nick === "Acc2");
				if (doc) doc.online = true;
			}
		};

		// Capacidade = 2 * 2 = 4 < BOT_LIMIT=10 -> claimLimit deve ser 4
		process.env["WORKERS"] = "2";
		process.env["BOTS_PER_WORKER"] = "2";
		process.env["BOT_LIMIT"] = "10";

		await import(`../../index.ts?case=${++caseCounter}`);

		expect(mongoState.findCalls[0]?.options.limit).toBe(4);
		// Acc1, Acc3, Acc4 foram reivindicadas (Acc2 falhou no claim atômico)
		const spawnedNicks = spawnedWorkers.flatMap((w) => w.cmd.slice(2));
		expect(spawnedNicks).toEqual(["Acc1", "Acc3", "Acc4"]);
		expect(spawnedNicks).not.toContain("Acc2");
		expect(spawnedNicks).not.toContain("Acc5");
		expect(spawnedNicks).not.toContain("AccBanned");
		expect(spawnedWorkers).toHaveLength(2);
	});

	test("sai com código 1 quando nenhuma conta está disponível para claim", async () => {
		mongoState.accounts = [{ nick: "AlreadyOnline", online: true, lastSeenAt: new Date() }];
		throwOnExit = true;

		await expect(import(`../../index.ts?case=${++caseCounter}`)).rejects.toThrow("EXIT:1");
		expect(mongoState.closed).toBe(true);
		expect(spawnedWorkers).toHaveLength(0);
	});

	test("heartbeat via worker_snapshot e eventos spawned/stopped/banned + respawn backoff", async () => {
		mongoState.accounts = [{ nick: "BotA" }, { nick: "BotB" }];
		process.env["WORKERS"] = "1";
		process.env["BOTS_PER_WORKER"] = "2";

		await import(`../../index.ts?case=${++caseCounter}`);
		expect(spawnedWorkers).toHaveLength(1);
		const worker = spawnedWorkers[0]!;

		// worker_snapshot renova lastSeenAt apenas dos bots online
		const beforeSnapshotCalls = mongoState.updateManyCalls.length;
		worker.ipc({
			type: "worker_snapshot",
			bots: [
				{ nick: "BotA", phase: "online", attempts: 0, proxy: "1.2.3.4:1080" },
				{ nick: "BotB", phase: "backoff", attempts: 1, proxy: null },
			],
		});
		await waitUntil(() => mongoState.updateManyCalls.length >= beforeSnapshotCalls + 1);
		expect(mongoState.updateManyCalls.length).toBe(beforeSnapshotCalls + 1);
		const hbCall = mongoState.updateManyCalls[mongoState.updateManyCalls.length - 1]!;
		expect(hbCall.filter).toEqual({ nick: { $in: ["BotA"] } });
		expect(mongoState.accounts.find((a) => a.nick === "BotA")?.lastSeenAt).toBeInstanceOf(Date);

		// bot_event: spawned -> online:true, lastSeenAt definido, claimedAt removido
		worker.ipc({ type: "bot_event", nick: "BotB", event: "spawned", proxy: "1.2.3.5:1080" });
		const botB = mongoState.accounts.find((a) => a.nick === "BotB")!;
		await waitUntil(() => botB.lastSeenAt instanceof Date && botB.claimedAt === undefined);
		expect(botB.online).toBe(true);
		expect(botB.lastSeenAt).toBeInstanceOf(Date);
		expect(botB.claimedAt).toBeUndefined();

		// bot_event: banned -> banned:true, online:false
		worker.ipc({ type: "bot_event", nick: "BotA", event: "banned", reason: "banida permanentemente" });
		const botA = mongoState.accounts.find((a) => a.nick === "BotA")!;
		await waitUntil(() => botA.banned === true);
		expect(botA.banned).toBe(true);
		expect(botA.online).toBe(false);

		// bot_event: stopped -> online:false
		worker.ipc({ type: "bot_event", nick: "BotB", event: "stopped", reason: "shutdown" });
		await waitUntil(() => botB.online === false);
		expect(botB.online).toBe(false);

		// Crash do worker -> respawn automático respeitando MAX_RESTARTS=1
		worker.resolveExit(1);
		await waitUntil(() => spawnedWorkers.length === 2);
		expect(spawnedWorkers).toHaveLength(2);

		// 2º crash excede MAX_RESTARTS=1 -> não respawna mais
		spawnedWorkers[1]!.resolveExit(1);
		await Bun.sleep(150);
		expect(spawnedWorkers).toHaveLength(2);
	});

	test("passa PROXY_SHARD_INDEX/COUNT por worker, avisa proxies < bots, e resolve/rejeita pendingAcks no command_ack e exit", async () => {
		mongoState.accounts = [
			{ nick: "ShardBot1" },
			{ nick: "ShardBot2" },
			{ nick: "ShardBot3" },
		];
		process.env["WORKERS"] = "2";
		process.env["BOTS_PER_WORKER"] = "2";
		process.env["PROXY_FILE"] = "/tmp/nonexistent-proxies-test.txt";
		const port = 36000 + (process.pid % 5000) + caseCounter;
		process.env["CONTROL_PORT"] = String(port);
		process.env["MAX_RESTARTS"] = "0";

		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await import(`../../index.ts?case=${++caseCounter}`);
			expect(spawnedWorkers).toHaveLength(2);

			// Shard env por worker
			expect(spawnedWorkers[0]!.env?.["PROXY_SHARD_INDEX"]).toBe("0");
			expect(spawnedWorkers[0]!.env?.["PROXY_SHARD_COUNT"]).toBe("2");
			expect(spawnedWorkers[1]!.env?.["PROXY_SHARD_INDEX"]).toBe("1");
			expect(spawnedWorkers[1]!.env?.["PROXY_SHARD_COUNT"]).toBe("2");

			// Aviso proxies < bots
			const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
			expect(warnCalls.some((msg) => msg.includes("proxies (0) < bots (3)"))).toBe(true);

			// Envia comando via API HTTP para ShardBot1 (worker 0) e ShardBot3 (worker 1)
			const res1 = await fetch(`http://127.0.0.1:${port}/commands`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer test-token",
				},
				body: JSON.stringify({
					type: "stop",
					botId: "ShardBot1",
					payload: { reason: "test_ack" },
				}),
			});
			expect(res1.status).toBe(200);
			await waitUntil(() => spawnedWorkers[0]!.send.mock.calls.length > 0);

			expect(spawnedWorkers[0]!.send).toHaveBeenCalled();
			const sent1 = spawnedWorkers[0]!.send.mock.calls[0]![0] as Record<string, unknown>;
			expect(sent1["type"]).toBe("command");
			expect(typeof sent1["commandId"]).toBe("string");
			expect(typeof sent1["correlationId"]).toBe("string");

			// Worker 0 responde command_ack ok:true
			spawnedWorkers[0]!.ipc({
				type: "command_ack",
				commandId: sent1["commandId"],
				correlationId: sent1["correlationId"],
				nick: "ShardBot1",
				ok: true,
			});

			// Envia comando para ShardBot3 (worker 1) e mata worker 1 antes do ack
			const res2 = await fetch(`http://127.0.0.1:${port}/commands`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer test-token",
				},
				body: JSON.stringify({
					type: "stop",
					botId: "ShardBot3",
					payload: {},
				}),
			});
			expect(res2.status).toBe(200);
			await waitUntil(() => spawnedWorkers[1]!.send.mock.calls.length > 0);

			const sent2 = spawnedWorkers[1]!.send.mock.calls[0]![0] as Record<string, unknown>;
			expect(sent2["type"]).toBe("command");

			// Exit do worker 1 rejeita pendingAck sem travar
			spawnedWorkers[1]!.resolveExit(1);
			await Bun.sleep(25);
		} finally {
			warnSpy.mockRestore();
			delete process.env["PROXY_FILE"];
		}
	});
});
