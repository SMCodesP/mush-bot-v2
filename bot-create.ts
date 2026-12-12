/**
 * Worker: recebe uma lista de nicks do supervisor e roda um BotRunner por nick.
 *
 * Uso: bun bot-create.ts nick1 nick2 ...
 * O supervisor fala com este processo por IPC (`process.send`).
 */

import { sleep } from "./src/core/backoff";
import { loadConfig } from "./src/core/config";
import { loadProxies, shardProxies, StickyProxyAssigner } from "./src/core/proxy-file";
import { BotRunner } from "./src/worker/runner";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

const config = loadConfig();
const rawShardIndex = Number.parseInt(process.env["PROXY_SHARD_INDEX"] ?? "0", 10);
const rawShardCount = Number.parseInt(process.env["PROXY_SHARD_COUNT"] ?? "1", 10);
const shardIndex = Number.isFinite(rawShardIndex) ? rawShardIndex : 0;
const shardCount = Number.isFinite(rawShardCount) && rawShardCount > 0 ? rawShardCount : 1;
const allProxies = await loadProxies(config.proxyFile);
const proxies = shardProxies(allProxies, shardIndex, shardCount);
const assigner = new StickyProxyAssigner();
const nicks = Bun.argv.slice(2).filter((nick) => nick.trim().length > 0);

const send = (message: unknown): void => {
	try {
		process.send?.(message);
	} catch {
		// IPC indisponível (execução direta): segue sem supervisor.
	}
};

send({
	type: "worker_started",
	nicks,
	proxies: proxies.length,
	totalProxies: allProxies.length,
	shardIndex,
	shardCount,
	pid: process.pid,
});

const runners = nicks.map((nick) => new BotRunner(nick, { config, proxies, assigner, send }));

let shuttingDown = false;

function shutdown(reason: string): void {
	if (shuttingDown) return;
	shuttingDown = true;
	send({ type: "worker_stopping", reason, nicks });
	for (const runner of runners) runner.stop(reason);
	setTimeout(() => process.exit(0), 1500);
}

process.on("message", (message: unknown) => {
	if (!isRecord(message)) return;

	if (message["type"] === "shutdown") {
		shutdown("shutdown");
		return;
	}

	if (message["type"] === "command") {
		const nick = String(message["nick"] ?? "");
		const commandId =
			typeof message["commandId"] === "string" ? message["commandId"] : undefined;
		const correlationId =
			typeof message["correlationId"] === "string" ? message["correlationId"] : undefined;
		const rawCommand = message["command"];
		if (!isRecord(rawCommand)) {
			if (commandId) {
				send({
					type: "command_ack",
					commandId,
					correlationId,
					nick,
					ok: false,
					error: "invalid_command_payload",
				});
			}
			return;
		}
		const runner = runners.find((candidate) => candidate.nick === nick);
		const outcome = runner
			? runner.handleCommand({
					type: String(rawCommand["type"] ?? ""),
					payload: isRecord(rawCommand["payload"]) ? rawCommand["payload"] : undefined,
				})
			: { ok: false, error: `runner_not_found:${nick}` };

		if (commandId) {
			send({
				type: "command_ack",
				commandId,
				correlationId,
				nick,
				ok: outcome.ok,
				...(outcome.error ? { error: outcome.error } : {}),
			});
		}
	}
});

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("disconnect", () => shutdown("supervisor_disconnected"));

for (const runner of runners) {
	if (shuttingDown) break;
	runner.start();
	// Aquecimento: não conecta todos no mesmo segundo.
	await sleep(config.warmupMs);
}

const snapshotTimer = setInterval(() => {
	if (shuttingDown) return;
	send({
		type: "worker_snapshot",
		pid: process.pid,
		bots: runners.map((runner) => runner.snapshot()),
	});
}, 15_000);
snapshotTimer.unref?.();
