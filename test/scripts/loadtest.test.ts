import { describe, expect, test } from "bun:test";
import {
	buildRunnerConfig,
	generateNicks,
	parseLoadtestOptions,
	summarizeSnapshots,
} from "../../scripts/loadtest";

describe("loadtest generateNicks", () => {
	test("gera N nicks únicos <= 16 chars e válidos para Minecraft", () => {
		const nicks = generateNicks({
			count: 25,
			prefix: "lt",
			runId: "987654321",
			jobIndex: 3,
		});

		expect(nicks).toHaveLength(25);
		expect(new Set(nicks).size).toBe(25);
		for (const nick of nicks) {
			expect(nick.length).toBeLessThanOrEqual(16);
			expect(nick).toMatch(/^[A-Za-z0-9_]+$/);
		}
	});

	test("sanitiza prefixo/runId com caracteres inválidos e evita colisão entre jobs", () => {
		const job1 = generateNicks({ count: 10, prefix: "load-test!", runId: "run#42", jobIndex: 1 });
		const job2 = generateNicks({ count: 10, prefix: "load-test!", runId: "run#42", jobIndex: 2 });

		const combined = [...job1, ...job2];
		expect(new Set(combined).size).toBe(20);
		for (const nick of combined) {
			expect(nick.length).toBeLessThanOrEqual(16);
			expect(nick).toMatch(/^[A-Za-z0-9_]+$/);
		}
	});

	test("retorna vazio para count <= 0", () => {
		expect(generateNicks({ count: 0, prefix: "lt", runId: "1" })).toEqual([]);
		expect(generateNicks({ count: -3, prefix: "lt", runId: "1" })).toEqual([]);
	});
});

describe("loadtest parseLoadtestOptions & buildRunnerConfig", () => {
	test("usa defaults seguros quando env está vazio (sem apontar para Mush)", () => {
		const opts = parseLoadtestOptions({});

		expect(opts.host).toBe("127.0.0.1");
		expect(opts.port).toBe(25565);
		expect(opts.version).toBe("1.8.9");
		expect(opts.mode).toBe("");
		expect(opts.accountPassword).toBe("");
		expect(opts.botsPerJob).toBe(10);
		expect(opts.durationMs).toBe(300_000);
		expect(opts.warmupMs).toBe(250);
		expect(opts.maxReconnects).toBe(2);
		expect(opts.prefix).toBe("lt");
	});

	test("bloqueia Mush e host público sem opt-in explícito", () => {
		expect(() => parseLoadtestOptions({ MC_HOST: "br.mush.com.br" })).toThrow(/Mush/);
		expect(() => parseLoadtestOptions({ MC_HOST: "mush.com.br" })).toThrow(/Mush/);
		expect(() => parseLoadtestOptions({ MC_HOST: "mushmc.com.br" })).toThrow(/Mush/);
		expect(() => parseLoadtestOptions({ MC_HOST: "br.mushmc.com.br" })).toThrow(/Mush/);
		expect(() => parseLoadtestOptions({ MC_HOST: "131.196.198.49" })).toThrow(/Mush/);
		expect(() => parseLoadtestOptions({ MC_HOST: "203.0.113.10" })).toThrow(
			/ALLOW_PUBLIC_TARGET/,
		);
		expect(
			parseLoadtestOptions({ MC_HOST: "203.0.113.10", ALLOW_PUBLIC_TARGET: "true" }).host,
		).toBe("203.0.113.10");
		expect(parseLoadtestOptions({ MC_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
		expect(parseLoadtestOptions({ MC_HOST: "10.0.0.5" }).host).toBe("10.0.0.5");
	});

	test("faz parse de overrides e habilita autoLogin apenas quando há senha", () => {
		const noPass = parseLoadtestOptions({
			MC_HOST: "10.0.0.5",
			MC_PORT: "25570",
			MC_VERSION: "1.20.4",
			BOTS_PER_JOB: "15",
			DURATION_SECONDS: "120",
			LOADTEST_PREFIX: "stage",
			LOADTEST_RUN_ID: "555",
			LOADTEST_JOB_INDEX: "4",
		});

		expect(noPass.host).toBe("10.0.0.5");
		expect(noPass.port).toBe(25570);
		expect(noPass.version).toBe("1.20.4");
		expect(noPass.botsPerJob).toBe(15);
		expect(noPass.durationMs).toBe(120_000);
		expect(noPass.prefix).toBe("stage");
		expect(noPass.runId).toBe("555");
		expect(noPass.jobIndex).toBe(4);

		const cfgNoPass = buildRunnerConfig(noPass);
		expect(cfgNoPass.requireProxy).toBe(false);
		expect(cfgNoPass.autoLogin).toBe(false);
		expect(cfgNoPass.mode).toBe("");
		expect(cfgNoPass.warmupMs).toBe(250);
		expect(cfgNoPass.maxReconnects).toBe(2);
		expect(cfgNoPass.mongoUri).toBe("");

		const withPass = parseLoadtestOptions({
			MC_HOST: "10.0.0.5",
			MC_ACCOUNT_PASSWORD: "secret",
		});
		const cfgWithPass = buildRunnerConfig(withPass);
		expect(cfgWithPass.autoLogin).toBe(true);
		expect(cfgWithPass.accountPassword).toBe("secret");
	});

	test("summarizeSnapshots agrega online, fases e tentativas", () => {
		const opts = parseLoadtestOptions({ MC_HOST: "10.0.0.5", LOADTEST_RUN_ID: "99" });
		const summary = summarizeSnapshots(
			[
				{ nick: "lt99_00", phase: "online", attempts: 1, proxy: null },
				{ nick: "lt99_01", phase: "online", attempts: 2, proxy: null },
				{ nick: "lt99_02", phase: "gave_up", attempts: 3, proxy: null },
			],
			{ opts, elapsedMs: 1005, peakOnline: 2 },
		);

		expect(summary.bots).toBe(3);
		expect(summary.online).toBe(2);
		expect(summary.peakOnline).toBe(2);
		expect(summary.phases.online).toBe(2);
		expect(summary.phases.gave_up).toBe(1);
		expect(summary.attempts).toEqual({ total: 6, min: 1, max: 3 });
	});
});
