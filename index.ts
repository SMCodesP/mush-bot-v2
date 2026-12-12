/**
 * Hive/supervisor: lê o estoque de contas no Mongo, divide em workers e
 * supervisiona os processos com warm-up, backoff e shutdown gracioso.
 *
 * Uso:
 *   bun index.ts            # sobe a frota
 *   bun index.ts --dry-run  # só mostra o plano (sem conectar)
 *
 * Toda a configuração vem de `.env` (veja `.env.example`).
 */

import chunk from "lodash/chunk";
import { MongoClient } from "mongodb";
import type { BotSnapshot } from "./src/control/api";
import { createHive } from "./src/control/hive";
import { backoffDelay, sleep } from "./src/core/backoff";
import { loadConfig } from "./src/core/config";
import { loadProxies } from "./src/core/proxy-file";

interface AccountDoc {
	nick: string;
	online?: boolean;
	party?: boolean;
	banned?: boolean;
	claimedAt?: Date;
	lastSeenAt?: Date;
}

interface WorkerState {
	id: number;
	nicks: string[];
	attempts: number;
	proc: Bun.Subprocess | undefined;
	stopped: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function log(message: string): void {
	console.log(`[hive ${new Date().toISOString()}] ${message}`);
}

function warn(message: string): void {
	console.warn(`[hive ${new Date().toISOString()}] ${message}`);
}

const config = loadConfig();

if (!config.mongoUri) {
	console.error("MONGO_URI não configurada. Copie .env.example para .env e preencha.");
	process.exit(1);
}

const client = new MongoClient(config.mongoUri);
await client.connect();
const collection = client.db(config.mongoDb).collection<AccountDoc>(config.mongoCollection);

// Capacidade real do plano: não reivindique mais contas do que os workers
// conseguem colocar no ar (senão sobram claims online:true órfãos).
const capacity = Math.max(1, config.workers) * Math.max(1, config.botsPerWorker);
const claimLimit = Math.max(1, Math.min(config.limit, capacity));

const findAvailable = (limit: number = claimLimit) =>
	collection
		.find(
			{ online: { $ne: true }, banned: { $ne: true } },
			{ limit },
		)
		.toArray();

if (Bun.argv.includes("--dry-run")) {
	const preview = (await findAvailable())
		.map((account) => account.nick)
		.filter((nick): nick is string => typeof nick === "string" && nick.length > 0);
	const previewGroups = chunk(preview, config.botsPerWorker).slice(0, config.workers);
	log(
		`[dry-run] ${preview.length} contas, ${previewGroups.length} workers, até ${config.botsPerWorker} bots/worker`,
	);
	previewGroups.forEach((group, index) => {
		log(`[dry-run] worker ${index + 1}: ${group.join(", ")}`);
	});
	await client.close();
	process.exit(0);
}

// Libera claims nunca confirmados e contas online sem heartbeat.
const claimStaleBefore = new Date(Date.now() - 15 * 60_000);
const heartbeatStaleBefore = new Date(Date.now() - 5 * 60_000);
await collection
	.updateMany(
		{
			$or: [
				{ online: { $ne: true }, claimedAt: { $lt: claimStaleBefore } },
				{ online: true, lastSeenAt: { $lt: heartbeatStaleBefore } },
				{
					online: true,
					lastSeenAt: { $exists: false },
					claimedAt: { $lt: claimStaleBefore },
				},
			],
		},
		{ $set: { online: false }, $unset: { claimedAt: "" } },
	)
	.catch((error) => warn(`reaper de claims: ${String(error)}`));

const accounts = await findAvailable();

// Claim atômico: evita dois supervisores/workers logando a mesma conta.
const nicks: string[] = [];
for (const account of accounts) {
	const nick = account.nick;
	if (typeof nick !== "string" || nick.length === 0) continue;
	const claim = await collection.updateOne(
		{ nick, online: { $ne: true }, banned: { $ne: true } },
		{ $set: { online: true, claimedAt: new Date() } },
	);
	if (claim.modifiedCount === 1) nicks.push(nick);
}

if (nicks.length === 0) {
	warn("nenhuma conta disponível (online=false, banned!=true).");
	await client.close();
	process.exit(1);
}

const groups = chunk(nicks, config.botsPerWorker).slice(0, config.workers);
const workers: WorkerState[] = groups.map((group, index) => ({
	id: index + 1,
	nicks: group,
	attempts: 0,
	proc: undefined,
	stopped: false,
}));

const loadedProxies = await loadProxies(config.proxyFile).catch(() => []);
if (loadedProxies.length < nicks.length) {
	warn(
		`proxies (${loadedProxies.length}) < bots (${nicks.length}): alguns bots podem ficar sem IP único.`,
	);
}

log(
	`plano: ${nicks.length} contas, ${workers.length} workers, até ${config.botsPerWorker} bots/worker, warmup ${config.warmupMs}ms`,
);
for (const worker of workers) {
	log(`worker ${worker.id}: ${worker.nicks.join(", ")}`);
}

// ---------------------------------------------------------------------------
// Control plane: HTTP/WS + barramento. Sem token, a API fica fail-closed.
// ---------------------------------------------------------------------------
let hive: ReturnType<typeof createHive> | undefined;
try {
	hive = createHive({
		server: {
			port: config.controlPort,
			hostname: process.env["CONTROL_HOST"] ?? "127.0.0.1",
			authToken: config.controlToken || undefined,
		},
		onLaunchBot: ({ index, botId, mode }) => {
			if (shuttingDown) return;
			const targetNick = workerByNick.has(botId) ? botId : nicks[index];
			const worker =
				(targetNick ? workerByNick.get(targetNick) : undefined) ?? workers[index];
			if (!worker || worker.proc) return;
			worker.stopped = false;
			worker.attempts = 0;
			log(`fleet ${mode}: iniciando worker ${worker.id} (${worker.nicks.join(", ")})`);
			spawnWorker(worker);
		},
		onStopAll: async ({ reason }) => {
			log(`fleet stop-all: parando ${workers.length} workers (${reason ?? "sem motivo"})`);
			await stopAllWorkers(reason ?? "fleet_stop_all");
		},
	});
	log(`control plane em ${hive.url} (ws ${hive.wsUrl})`);
} catch (error) {
	warn(`control plane não subiu: ${String(error)}`);
}

interface PendingAck {
	commandId: string;
	correlationId: string;
	botId: string;
	workerId: number;
	timer: ReturnType<typeof setTimeout>;
	resolve: () => void;
	reject: (error: Error) => void;
}

const COMMAND_ACK_TIMEOUT_MS = 10_000;
const pendingAcks = new Map<string, PendingAck>();

function ackKey(commandId: string, botId: string): string {
	return `${commandId}:${botId}`;
}

function settlePendingAck(
	commandId: string,
	botId: string,
	ok: boolean,
	error?: string,
): void {
	const key = ackKey(commandId, botId);
	const entry = pendingAcks.get(key);
	if (!entry) return;
	clearTimeout(entry.timer);
	pendingAcks.delete(key);

	hive?.bus.ack(
		commandId,
		botId,
		ok ? { ok: true } : { ok: false, error: error ?? "command_failed" },
	);

	if (ok) {
		entry.resolve();
	} else {
		entry.reject(new Error(error ?? "command_failed"));
	}
}

const workerByNick = new Map<string, WorkerState>();
if (hive) {
	for (const worker of workers) {
		for (const nick of worker.nicks) {
			workerByNick.set(nick, worker);
			hive.registerBot(nick, (command) => {
				const target = workerByNick.get(command.botId);
				if (!target || !target.proc) {
					const errMsg = !target
						? `worker_not_found:${command.botId}`
						: `worker_not_running:${command.botId}`;
					hive?.bus.ack(command.id, command.botId, { ok: false, error: errMsg });
					return Promise.reject(new Error(errMsg));
				}

				return new Promise<void>((resolve, reject) => {
					const key = ackKey(command.id, command.botId);
					const timer = setTimeout(() => {
						settlePendingAck(
							command.id,
							command.botId,
							false,
							`ack_timeout:${COMMAND_ACK_TIMEOUT_MS}ms`,
						);
					}, COMMAND_ACK_TIMEOUT_MS);
					timer.unref?.();

					pendingAcks.set(key, {
						commandId: command.id,
						correlationId: command.correlationId,
						botId: command.botId,
						workerId: target.id,
						timer,
						resolve,
						reject,
					});

					try {
						target.proc!.send({
							type: "command",
							commandId: command.id,
							correlationId: command.correlationId,
							nick: command.botId,
							command: { type: command.type, payload: command.payload },
						});
					} catch (error) {
						const errMsg = error instanceof Error ? error.message : String(error);
						warn(`comando ${command.botId}: ${errMsg}`);
						settlePendingAck(command.id, command.botId, false, errMsg);
					}
				});
			});
		}
	}
}

function upsertTelemetry(
	nick: string,
	phase: string,
	extra: Partial<BotSnapshot> = {},
): void {
	hive?.telemetry.upsertBot({
		id: nick,
		nick,
		state: phase,
		online: phase === "online",
		updatedAt: Date.now(),
		...extra,
	});
}

let shuttingDown = false;

async function markOnline(nick: string, online: boolean): Promise<void> {
	try {
		if (online) {
			await collection.updateOne(
				{ nick },
				{
					$set: { online: true, lastSeenAt: new Date() },
					$unset: { claimedAt: "" },
				},
			);
			return;
		}
		await collection.updateOne(
			{ nick },
			{
				$set: { online: false, party: false },
				$unset: { claimedAt: "" },
			},
		);
	} catch (error) {
		warn(`mongo update ${nick}: ${String(error)}`);
	}
}

async function markBanned(nick: string): Promise<void> {
	try {
		await collection.updateOne(
			{ nick },
			{
				$set: { banned: true, online: false, party: false, bannedAt: new Date() },
				$unset: { claimedAt: "" },
			},
		);
	} catch (error) {
		warn(`mongo ban ${nick}: ${String(error)}`);
	}
}

function onWorkerMessage(state: WorkerState, message: unknown): void {
	if (!isRecord(message)) return;
	const type = message["type"];

	if (type === "worker_started") {
		const count = Array.isArray(message["nicks"]) ? message["nicks"].length : 0;
		log(`worker ${state.id} iniciou (${count} bots, pid ${String(message["pid"] ?? "?")})`);
		return;
	}

	if (type === "worker_stopping") {
		log(`worker ${state.id} encerrando: ${String(message["reason"] ?? "")}`);
		return;
	}

	if (type === "command_ack") {
		const commandId = String(message["commandId"] ?? "");
		const botId = String(message["nick"] ?? "");
		const ok = message["ok"] === true;
		const error = typeof message["error"] === "string" ? message["error"] : undefined;
		if (commandId && botId) {
			settlePendingAck(commandId, botId, ok, error);
		}
		return;
	}

	if (type === "worker_snapshot") {
		if (hive) {
			const ingested = hive.ingestWorkerSnapshot(message);
			if (!ingested.ok) {
				warn(`worker ${state.id} snapshot inválido: ${ingested.error ?? "desconhecido"}`);
				return;
			}
			if (ingested.onlineNicks.length > 0) {
				void collection
					.updateMany({ nick: { $in: ingested.onlineNicks } }, { $set: { lastSeenAt: new Date() } })
					.catch((error) => warn(`heartbeat: ${String(error)}`));
			}
			log(`worker ${state.id}: ${ingested.online}/${ingested.upserted} online`);
			return;
		}

		const bots = Array.isArray(message["bots"]) ? message["bots"] : [];
		let online = 0;
		const onlineNicks: string[] = [];
		for (const bot of bots) {
			if (!isRecord(bot)) continue;
			const nick = String(bot["nick"] ?? "");
			const phase = String(bot["phase"] ?? "unknown");
			if (!nick) continue;
			if (phase === "online") {
				online += 1;
				onlineNicks.push(nick);
			}
		}
		// Heartbeat: conta online viva renova lastSeenAt; o reaper não a solta.
		if (onlineNicks.length > 0) {
			void collection
				.updateMany({ nick: { $in: onlineNicks } }, { $set: { lastSeenAt: new Date() } })
				.catch((error) => warn(`heartbeat: ${String(error)}`));
		}
		log(`worker ${state.id}: ${online}/${bots.length} online`);
		return;
	}

	if (type !== "bot_event") return;

	const nick = String(message["nick"] ?? "");
	const event = String(message["event"] ?? "");
	if (!nick) return;

	if (event === "spawned") {
		state.attempts = 0;
		void markOnline(nick, true);
		upsertTelemetry(nick, "online", {
			proxy: typeof message["proxy"] === "string" ? message["proxy"] : undefined,
			metrics: { attempts: 0 },
		});
		log(`${nick} entrou (proxy ${String(message["proxy"] ?? "direto")})`);
		return;
	}

	if (event === "stopped") {
		void markOnline(nick, false);
		upsertTelemetry(nick, "stopped");
		return;
	}

	if (event === "banned") {
		warn(`${nick} BANIDO: ${String(message["reason"] ?? "")}`);
		void markBanned(nick);
		upsertTelemetry(nick, "banned");
		return;
	}

	if (event === "gave_up") {
		warn(`${nick} desistiu após ${String(message["attempts"] ?? "?")} tentativas: ${String(message["reason"] ?? "")}`);
		void markOnline(nick, false);
		upsertTelemetry(nick, "gave_up", {
			metrics: { attempts: Number(message["attempts"] ?? 0), reason: String(message["reason"] ?? "") },
		});
		return;
	}

	if (event === "connecting" || event === "backoff") {
		upsertTelemetry(nick, event);
		return;
	}

	if (event === "proxy_bad") {
		warn(`${nick} proxy bloqueado: ${String(message["proxy"] ?? "")}`);
		return;
	}

	if (event === "reconnect_scheduled") {
		upsertTelemetry(nick, "backoff", {
			metrics: {
				reason: String(message["reason"] ?? ""),
				delayMs: Number(message["delayMs"] ?? 0),
			},
		});
		log(
			`${nick} reconecta em ${String(message["delayMs"] ?? "?")}ms (${String(message["reason"] ?? "")})`,
		);
		return;
	}

	if (event === "error" || event === "create_error" || event === "proxy_error") {
		warn(`${nick} ${event}: ${String(message["error"] ?? "")}`);
		return;
	}
}

function spawnWorker(state: WorkerState): void {
	if (shuttingDown || state.stopped) return;

	const proc = Bun.spawn(["bun", "bot-create.ts", ...state.nicks], {
		cwd: process.cwd(),
		env: {
			...process.env,
			PROXY_SHARD_INDEX: String(state.id - 1),
			PROXY_SHARD_COUNT: String(workers.length),
		},
		stdout: "inherit",
		stderr: "inherit",
		ipc(message) {
			onWorkerMessage(state, message);
		},
	});
	state.proc = proc;

	void proc.exited.then((code) => {
		if (state.proc === proc) state.proc = undefined;
		for (const entry of [...pendingAcks.values()]) {
			if (entry.workerId === state.id) {
				settlePendingAck(entry.commandId, entry.botId, false, `worker_exited:${code}`);
			}
		}
		if (shuttingDown || state.stopped) return;

		state.attempts++;
		if (state.attempts > config.maxRestarts) {
			warn(`worker ${state.id} desistiu após ${state.attempts - 1} restarts (exit ${code}).`);
			return;
		}

		const delay = backoffDelay(state.attempts - 1, config.reconnectBaseMs, config.reconnectMaxMs);
		warn(`worker ${state.id} saiu (exit ${code}); respawn em ${delay}ms`);
		setTimeout(() => spawnWorker(state), delay);
	});
}

async function stopAllWorkers(reason = "shutdown"): Promise<void> {
	for (const worker of workers) {
		worker.stopped = true;
		for (const entry of [...pendingAcks.values()]) {
			if (entry.workerId === worker.id) {
				settlePendingAck(entry.commandId, entry.botId, false, reason);
			}
		}
		try {
			worker.proc?.send({ type: "shutdown", reason });
		} catch {
			// processo já morreu
		}
	}

	await Promise.race([
		Promise.all(workers.map((worker) => worker.proc?.exited ?? Promise.resolve(0))),
		sleep(12_000),
	]);

	for (const worker of workers) {
		try {
			worker.proc?.kill();
		} catch {
			// ignorado
		}
	}
}

async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	log(`${signal}: parando ${workers.length} workers`);

	await stopAllWorkers(signal);

	hive?.stop(true);
	await client.close().catch(() => undefined);
	log("encerrado.");
	process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

for (const worker of workers) {
	spawnWorker(worker);
	// Warm-up entre workers: não derruba a frota no mesmo segundo.
	await sleep(config.warmupMs);
}

log("frota no ar. Ctrl+C para parar.");
