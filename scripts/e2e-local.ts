/**
 * E2E local: sobe um Paper 1.8.9 em Docker/Podman, espera ficar pronto,
 * executa `scripts/loadtest.ts`, coleta CPU/RAM/TPS e derruba o servidor.
 *
 * Uso:
 *   bun scripts/e2e-local.ts
 *   BOTS_PER_JOB=25 DURATION_SECONDS=60 bun scripts/e2e-local.ts
 */

import { spawn } from "node:child_process";

const COMPOSE_FILE = "test/e2e/local-server/docker-compose.yml";
const CONTAINER_NAME = "mush-bot-e2e-mc";

export interface ResourceSample {
	timestamp: number;
	cpuPercent: number | null;
	memUsedMiB: number | null;
	memLimitMiB: number | null;
	tps1m: number | null;
}

export interface E2EResult {
	bots: number;
	durationSeconds: number;
	online: number;
	peakOnline: number;
	minRequiredOnline: number;
	passed: boolean;
	loadtestSummary: Record<string, unknown>;
	resources: {
		samples: number;
		cpuAvgPercent: number | null;
		cpuMaxPercent: number | null;
		memMaxMiB: number | null;
		tpsAvg: number | null;
		tpsMin: number | null;
	};
}

function runCmd(
	cmd: string,
	args: string[],
	opts: { env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			env: opts.env ? { ...process.env, ...opts.env } : process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});

		const timer = opts.timeoutMs
			? setTimeout(() => {
					child.kill("SIGTERM");
					reject(new Error(`Timeout (${opts.timeoutMs}ms): ${cmd} ${args.join(" ")}`));
				}, opts.timeoutMs)
			: undefined;

		child.on("error", (err) => {
			if (timer) clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

function parseSizeToMiB(raw: string): number | null {
	const match = raw.trim().match(/^([\d.]+)\s*([KMGT]i?B|B)$/i);
	if (!match) return null;
	const value = Number.parseFloat(match[1] ?? "");
	const unit = (match[2] ?? "").toLowerCase();
	if (!Number.isFinite(value)) return null;
	if (unit === "b") return value / (1024 * 1024);
	if (unit === "kb" || unit === "kib") return value / 1024;
	if (unit === "mb" || unit === "mib") return value;
	if (unit === "gb" || unit === "gib") return value * 1024;
	if (unit === "tb" || unit === "tib") return value * 1024 * 1024;
	return null;
}

export function parseDockerStatsLine(line: string): {
	cpuPercent: number | null;
	memUsedMiB: number | null;
	memLimitMiB: number | null;
} {
	const [cpuRaw = "", memRaw = ""] = line.trim().split("|");
	const cpuNum = Number.parseFloat(cpuRaw.replace("%", "").trim());
	const cpuPercent = Number.isFinite(cpuNum) ? cpuNum : null;

	const [usedRaw = "", limitRaw = ""] = memRaw.split("/").map((s) => s.trim());
	return {
		cpuPercent,
		memUsedMiB: parseSizeToMiB(usedRaw),
		memLimitMiB: parseSizeToMiB(limitRaw),
	};
}

export function parseTpsOutput(output: string): number | null {
	// Paper/Spigot `/tps` output: "TPS from last 1m, 5m, 15m: *20.0, 20.0, 20.0" (com possíveis códigos §)
	const clean = output.replace(/\u00a7[0-9a-fk-or]/gi, "");
	const match = clean.match(/:\s*\*?([\d.]+)/);
	if (!match) return null;
	const val = Number.parseFloat(match[1] ?? "");
	return Number.isFinite(val) ? val : null;
}

async function sampleContainer(): Promise<ResourceSample> {
	const statsRes = await runCmd("docker", [
		"stats",
		"--no-stream",
		"--format",
		"{{.CPUPerc}}|{{.MemUsage}}",
		CONTAINER_NAME,
	]).catch(() => ({ code: 1, stdout: "", stderr: "" }));

	const stats =
		statsRes.code === 0 && statsRes.stdout.trim()
			? parseDockerStatsLine(statsRes.stdout.trim().split("\n")[0] ?? "")
			: { cpuPercent: null, memUsedMiB: null, memLimitMiB: null };

	const tpsRes = await runCmd(
		"docker",
		["exec", CONTAINER_NAME, "rcon-cli", "tps"],
		{ timeoutMs: 5000 },
	).catch(() => ({ code: 1, stdout: "", stderr: "" }));

	const tps1m = tpsRes.code === 0 ? parseTpsOutput(tpsRes.stdout) : null;

	return {
		timestamp: Date.now(),
		cpuPercent: stats.cpuPercent,
		memUsedMiB: stats.memUsedMiB,
		memLimitMiB: stats.memLimitMiB,
		tps1m,
	};
}

async function waitForServerReady(timeoutMs = 180_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const running = await runCmd("docker", [
			"inspect",
			"-f",
			"{{.State.Running}}",
			CONTAINER_NAME,
		]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
		const logs = await runCmd("docker", ["logs", "--tail", "80", CONTAINER_NAME]).catch(() => ({
			code: 1,
			stdout: "",
			stderr: "",
		}));
		const combined = `${logs.stdout}\n${logs.stderr}`;
		if (running.code === 0 && running.stdout.trim() === "false") {
			throw new Error(`Container ${CONTAINER_NAME} encerrou antes de ficar pronto:\n${combined}`);
		}
		if (/Done \([^)]+\)! For help, type "help"/i.test(combined)) {
			// Confirma mc-health antes de liberar os bots
			const health = await runCmd("docker", ["exec", CONTAINER_NAME, "mc-health"], {
				timeoutMs: 5000,
			}).catch(() => ({ code: 1, stdout: "", stderr: "" }));
			if (health.code === 0) return;
		}
		await new Promise((r) => setTimeout(r, 2000));
	}
	throw new Error(`Servidor Minecraft não ficou pronto em ${timeoutMs}ms`);
}

async function configureConnectionThrottle(): Promise<void> {
	// Paper/Spigot vem com connection-throttle: 4000ms por padrão; em localhost
	// com warmup de 250ms, vários bots no mesmo IP seriam bloqueados.
	const check = await runCmd("docker", [
		"exec",
		CONTAINER_NAME,
		"sh",
		"-c",
		"if [ -f /data/bukkit.yml ] && grep -q 'connection-throttle: 4000' /data/bukkit.yml; then sed -i 's/connection-throttle: 4000/connection-throttle: -1/' /data/bukkit.yml && echo PATCHED; fi",
	]);
	if (check.stdout.includes("PATCHED")) {
		console.error("[e2e-local] bukkit.yml ajustado (connection-throttle: -1); reiniciando...");
		await runCmd("docker", ["restart", CONTAINER_NAME], { timeoutMs: 30_000 });
		await waitForServerReady(180_000);
	}
}

async function main(): Promise<void> {
	const bots = Number.parseInt(process.env["BOTS_PER_JOB"] ?? "10", 10);
	const durationSeconds = Number.parseInt(process.env["DURATION_SECONDS"] ?? "60", 10);
	const minRequiredOnline = Number.parseInt(
		process.env["MIN_ONLINE"] ?? String(Math.ceil(bots * 0.8)),
		10,
	);

	console.error(
		`[e2e-local] subindo Paper 1.8.9 (${COMPOSE_FILE}) para ${bots} bots / ${durationSeconds}s...`,
	);

	const up = await runCmd(
		"docker",
		["compose", "-f", COMPOSE_FILE, "up", "-d"],
		{ timeoutMs: 180_000 },
	);
	if (up.code !== 0) {
		throw new Error(`Falha ao subir compose:\n${up.stdout}\n${up.stderr}`);
	}

	const samples: ResourceSample[] = [];
	let sampling = true;

	try {
		await waitForServerReady(180_000);
		await configureConnectionThrottle();
		console.error("[e2e-local] servidor pronto; iniciando loadtest...");

		const samplerLoop = (async () => {
			while (sampling) {
				samples.push(await sampleContainer());
				await new Promise((r) => setTimeout(r, 5000));
			}
		})();

		const loadRes = await runCmd("bun", ["scripts/loadtest.ts"], {
			env: {
				MC_HOST: "127.0.0.1",
				MC_PORT: "25565",
				MC_VERSION: "1.8.9",
				MC_MODE: "",
				BOTS_PER_JOB: String(bots),
				DURATION_SECONDS: String(durationSeconds),
				WARMUP_MS: process.env["WARMUP_MS"] ?? "250",
				MAX_RECONNECTS: process.env["MAX_RECONNECTS"] ?? "2",
				LOADTEST_PREFIX: "e2e",
			},
			timeoutMs: (durationSeconds + 60) * 1000,
		});

		sampling = false;
		await samplerLoop;

		if (loadRes.stderr.trim()) {
			console.error(loadRes.stderr.trim());
		}
		if (loadRes.code !== 0) {
			throw new Error(`scripts/loadtest.ts falhou (code=${loadRes.code}): ${loadRes.stdout}`);
		}

		const summary = JSON.parse(loadRes.stdout) as {
			online: number;
			peakOnline: number;
			[key: string]: unknown;
		};

		const cpuValues = samples.map((s) => s.cpuPercent).filter((v): v is number => v !== null);
		const memValues = samples.map((s) => s.memUsedMiB).filter((v): v is number => v !== null);
		const tpsValues = samples.map((s) => s.tps1m).filter((v): v is number => v !== null);

		const onlineEffective = Math.max(summary.online, summary.peakOnline);
		const passed = summary.online >= minRequiredOnline;

		const result: E2EResult = {
			bots,
			durationSeconds,
			online: summary.online,
			peakOnline: summary.peakOnline,
			minRequiredOnline,
			passed,
			loadtestSummary: summary,
			resources: {
				samples: samples.length,
				cpuAvgPercent:
					cpuValues.length > 0
						? Number((cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length).toFixed(2))
						: null,
				cpuMaxPercent: cpuValues.length > 0 ? Math.max(...cpuValues) : null,
				memMaxMiB: memValues.length > 0 ? Number(Math.max(...memValues).toFixed(1)) : null,
				tpsAvg:
					tpsValues.length > 0
						? Number((tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length).toFixed(2))
						: null,
				tpsMin: tpsValues.length > 0 ? Math.min(...tpsValues) : null,
			},
		};

		console.log(JSON.stringify(result, null, 2));

		if (!passed) {
			throw new Error(
				`Validação falhou: online=${summary.online} (peak=${onlineEffective}) < mínimo ${minRequiredOnline}`,
			);
		}
	} finally {
		sampling = false;
		console.error("[e2e-local] derrubando servidor local...");
		await runCmd("docker", ["compose", "-f", COMPOSE_FILE, "down", "-v"], {
			timeoutMs: 60_000,
		}).catch((err) => console.error("[e2e-local] erro no down:", err));
	}
}

if (import.meta.main) {
	main().catch((err) => {
		console.error("[e2e-local] ERRO:", err);
		process.exit(1);
	});
}
