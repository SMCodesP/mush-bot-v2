/**
 * Runner efêmero de load test para servidor Minecraft próprio (sem MongoDB, sem proxies).
 *
 * Uso:
 *   MC_HOST=127.0.0.1 MC_PORT=25565 BOTS_PER_JOB=10 DURATION_MS=60000 bun scripts/loadtest.ts
 */

import { loadConfig, type AppConfig } from "../src/core/config";
import { StickyProxyAssigner } from "../src/core/proxy-file";
import { BotRunner, type RunnerPhase, type RunnerSnapshot } from "../src/worker/runner";

export interface LoadtestOptions {
	host: string;
	port: number;
	version: string;
	mode: string;
	accountPassword: string;
	botsPerJob: number;
	durationMs: number;
	warmupMs: number;
	maxReconnects: number;
	prefix: string;
	runId: string;
	jobIndex: number;
}

export interface LoadtestSummary {
	host: string;
	port: number;
	version: string;
	runId: string;
	jobIndex: number;
	bots: number;
	durationMs: number;
	elapsedMs: number;
	online: number;
	peakOnline: number;
	phases: Record<RunnerPhase, number>;
	attempts: {
		total: number;
		min: number;
		max: number;
	};
}

const MAX_MC_NICK_LENGTH = 16;

const MUSH_HOST = /(^|\.)(mush\.com\.br|mushmc\.com\.br)$/i;
const PRIVATE_HOST =
	/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

/**
 * Guard de alvo: o load test é para servidor próprio/local. Mush e qualquer
 * host público sem opt-in explícito são recusados.
 */
function assertAuthorizedTarget(
	host: string,
	env: Record<string, string | undefined>,
): void {
	if (MUSH_HOST.test(host) || host === "131.196.198.49") {
		throw new Error(
			"Alvo Mush bloqueado: use um servidor próprio/local. Este teste não é para terceiros.",
		);
	}
	if (!PRIVATE_HOST.test(host) && env["ALLOW_PUBLIC_TARGET"] !== "true") {
		throw new Error(
			`Host público "${host}" exige ALLOW_PUBLIC_TARGET=true (somente servidor próprio).`,
		);
	}
}

function readEnv(env: Record<string, string | undefined>, name: string): string | undefined {
	return env[name]?.trim();
}

function parseIntBounded(
	raw: string | undefined,
	fallback: number,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
	return parsed;
}

function sanitizeNickPart(value: string): string {
	return value.replace(/[^A-Za-z0-9_]/g, "");
}

/**
 * Gera `count` nicks únicos (<= 16 chars, `[A-Za-z0-9_]`) combinando
 * `prefix`, `runId`, opcionalmente `jobIndex` (> 0) e o índice do bot.
 */
export function generateNicks(params: {
	count: number;
	prefix: string;
	runId: string;
	jobIndex?: number;
}): string[] {
	const count = Math.max(0, Math.floor(params.count));
	if (count === 0) return [];

	const rawPrefix = sanitizeNickPart(params.prefix) || "lt";
	const rawRun = sanitizeNickPart(params.runId) || "0";
	const jobPart =
		params.jobIndex !== undefined && params.jobIndex > 0 ? String(params.jobIndex) : "";

	const indexWidth = Math.max(2, String(count - 1).length);
	const nicks: string[] = [];

	for (let i = 0; i < count; i++) {
		const idxStr = String(i).padStart(indexWidth, "0");
		const suffix = `${jobPart}_${idxStr}`;
		const remaining = MAX_MC_NICK_LENGTH - suffix.length;

		// Garante espaço para pelo menos 1 char de prefixo e parte do runId quando couber.
		const runBudget = Math.min(rawRun.length, Math.max(0, remaining - Math.min(rawPrefix.length, 4)));
		const runPart = runBudget > 0 ? rawRun.slice(-runBudget) : "";
		const prefixBudget = Math.max(1, remaining - runPart.length);
		const prefixPart = rawPrefix.slice(0, prefixBudget);

		const nick = `${prefixPart}${runPart}${suffix}`.slice(0, MAX_MC_NICK_LENGTH);
		nicks.push(nick);
	}

	return nicks;
}

/**
 * Faz o parse das variáveis de ambiente do load test com defaults seguros
 * (nunca aponta para o servidor de produção se `MC_HOST` não for informado).
 */
export function parseLoadtestOptions(
	env: Record<string, string | undefined> = process.env,
): LoadtestOptions {
	const host = readEnv(env, "MC_HOST") || "127.0.0.1";
	assertAuthorizedTarget(host, env);
	const port = parseIntBounded(readEnv(env, "MC_PORT"), 25565, 1, 65535);
	const version = readEnv(env, "MC_VERSION") || "1.8.9";
	const mode = readEnv(env, "MC_MODE") ?? "";
	const accountPassword = readEnv(env, "MC_ACCOUNT_PASSWORD") ?? "";
	const botsPerJob = parseIntBounded(
		readEnv(env, "BOTS_PER_JOB") ?? readEnv(env, "BOT_LIMIT"),
		10,
		1,
		500,
	);

	const durationSec = readEnv(env, "DURATION_SECONDS");
	const durationMs = readEnv(env, "DURATION_MS")
		? parseIntBounded(readEnv(env, "DURATION_MS"), 300_000, 100)
		: durationSec
			? parseIntBounded(durationSec, 300, 1) * 1000
			: 300_000;

	const warmupMs = parseIntBounded(readEnv(env, "WARMUP_MS"), 250, 0, 60_000);
	const maxReconnects = parseIntBounded(readEnv(env, "MAX_RECONNECTS"), 2, 0, 50);
	const prefix = readEnv(env, "LOADTEST_PREFIX") ?? readEnv(env, "NICK_PREFIX") ?? "lt";
	const runId =
		readEnv(env, "LOADTEST_RUN_ID") ??
		readEnv(env, "GITHUB_RUN_ID") ??
		String(Date.now()).slice(-6);
	const jobIndex = parseIntBounded(
		readEnv(env, "LOADTEST_JOB_INDEX") ?? readEnv(env, "JOB_INDEX"),
		0,
		0,
	);

	return {
		host,
		port,
		version,
		mode,
		accountPassword,
		botsPerJob,
		durationMs,
		warmupMs,
		maxReconnects,
		prefix,
		runId,
		jobIndex,
	};
}

export function buildRunnerConfig(opts: LoadtestOptions, base: AppConfig = loadConfig()): AppConfig {
	return {
		...base,
		mongoUri: "",
		host: opts.host,
		port: opts.port,
		version: opts.version,
		mode: opts.mode,
		requireProxy: false,
		accountPassword: opts.accountPassword,
		autoLogin: opts.accountPassword.length > 0,
		warmupMs: opts.warmupMs,
		maxReconnects: opts.maxReconnects,
	};
}

export function summarizeSnapshots(
	snapshots: readonly RunnerSnapshot[],
	meta: {
		opts: LoadtestOptions;
		elapsedMs: number;
		peakOnline: number;
	},
): LoadtestSummary {
	const phases: Record<RunnerPhase, number> = {
		idle: 0,
		connecting: 0,
		online: 0,
		backoff: 0,
		stopped: 0,
		gave_up: 0,
	};

	let totalAttempts = 0;
	let minAttempts = snapshots.length > 0 ? Number.POSITIVE_INFINITY : 0;
	let maxAttempts = 0;

	for (const snap of snapshots) {
		phases[snap.phase] = (phases[snap.phase] ?? 0) + 1;
		totalAttempts += snap.attempts;
		if (snap.attempts < minAttempts) minAttempts = snap.attempts;
		if (snap.attempts > maxAttempts) maxAttempts = snap.attempts;
	}

	return {
		host: meta.opts.host,
		port: meta.opts.port,
		version: meta.opts.version,
		runId: meta.opts.runId,
		jobIndex: meta.opts.jobIndex,
		bots: snapshots.length,
		durationMs: meta.opts.durationMs,
		elapsedMs: meta.elapsedMs,
		online: phases.online,
		peakOnline: Math.max(meta.peakOnline, phases.online),
		phases,
		attempts: {
			total: totalAttempts,
			min: minAttempts,
			max: maxAttempts,
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const opts = parseLoadtestOptions(process.env);
	const config = buildRunnerConfig(opts);
	const nicks = generateNicks({
		count: opts.botsPerJob,
		prefix: opts.prefix,
		runId: opts.runId,
		jobIndex: opts.jobIndex,
	});

	const assigner = new StickyProxyAssigner();
	const runners = nicks.map(
		(nick) =>
			new BotRunner(nick, {
				config,
				proxies: [],
				assigner,
				send: () => {},
			}),
	);

	let aborting = false;
	const onSignal = () => {
		aborting = true;
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	console.error(
		`[loadtest] iniciando ${runners.length} bots em ${opts.host}:${opts.port} ` +
			`(version=${opts.version}, mode="${opts.mode}", durationMs=${opts.durationMs}, ` +
			`warmupMs=${opts.warmupMs}, maxReconnects=${opts.maxReconnects})`,
	);

	const startedAt = Date.now();
	let peakOnline = 0;

	const pollTimer = setInterval(() => {
		let onlineNow = 0;
		for (const r of runners) {
			if (r.snapshot().phase === "online") onlineNow++;
		}
		if (onlineNow > peakOnline) peakOnline = onlineNow;
	}, 1000);

	for (let i = 0; i < runners.length; i++) {
		if (aborting) break;
		runners[i]?.start();
		if (opts.warmupMs > 0 && i < runners.length - 1) {
			await sleep(opts.warmupMs);
		}
	}

	const deadline = startedAt + opts.durationMs;
	while (!aborting && Date.now() < deadline) {
		await sleep(Math.min(1000, Math.max(50, deadline - Date.now())));
	}

	clearInterval(pollTimer);
	const elapsedMs = Date.now() - startedAt;

	// Captura snapshots antes do stop() para preservar as fases reais (online/connecting/backoff/gave_up).
	const snapshots = runners.map((r) => r.snapshot());
	for (const runner of runners) {
		runner.stop("loadtest_complete");
	}

	process.off("SIGINT", onSignal);
	process.off("SIGTERM", onSignal);

	const summary = summarizeSnapshots(snapshots, {
		opts,
		elapsedMs,
		peakOnline,
	});
	console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
	main().catch((err) => {
		console.error("[loadtest] erro fatal:", err);
		process.exit(1);
	});
}
