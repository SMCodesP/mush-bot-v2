import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import mineflayer, { type Bot } from "mineflayer";
import { SocksClient } from "socks";

class ExitSignal extends Error {
	readonly code: number;
	constructor(code: number) {
		super(`EXIT:${code}`);
		this.code = code;
	}
}

let caseCounter = 0;
const envKeys = [
	"MC_HOST",
	"MC_PORT",
	"PROXY_FILE",
	"PROXY_DEAD_FILE",
	"PROXY_TEST_TIMEOUT_MS",
	"ALLOW_MUSH",
];
const savedEnv: Record<string, string | undefined> = {};

describe("test_proxies.ts", () => {
	let tmpDir = "";
	let createBotSpy: ReturnType<typeof spyOn> | undefined;
	let socksSpy: ReturnType<typeof spyOn> | undefined;
	let exitSpy: ReturnType<typeof spyOn> | undefined;

	beforeEach(() => {
		for (const key of envKeys) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mush-test-proxies-"));
		exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new ExitSignal(code ?? 0);
		}) as typeof process.exit);
	});

	afterEach(() => {
		createBotSpy?.mockRestore();
		socksSpy?.mockRestore();
		exitSpy?.mockRestore();
		createBotSpy = undefined;
		socksSpy = undefined;
		exitSpy = undefined;
		for (const key of envKeys) {
			const val = savedEnv[key];
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
			tmpDir = "";
		}
	});

	test("bloqueia Mush (domínio e IP) por padrão e sai com código 1 sem criar bots", async () => {
		createBotSpy = spyOn(mineflayer, "createBot");

		for (const host of ["mush.com.br", "play.mush.com.br", "131.196.198.49"]) {
			process.env["MC_HOST"] = host;
			await expect(import(`../../test_proxies.ts?case=${++caseCounter}`)).rejects.toThrow("EXIT:1");
		}

		expect(createBotSpy).not.toHaveBeenCalled();
	});

	test("não sobrescreve proxies.txt e grava proxies reprovadas em proxies.dead.txt", async () => {
		const proxyFile = path.join(tmpDir, "proxies.txt");
		const deadFile = path.join(tmpDir, "proxies.dead.txt");
		const originalContent = "10.0.0.1:1080:u1:p1\n10.0.0.2:1080:u2:p2\n";
		fs.writeFileSync(proxyFile, originalContent, "utf-8");

		process.env["MC_HOST"] = "127.0.0.1";
		process.env["MC_PORT"] = "25565";
		process.env["PROXY_FILE"] = proxyFile;
		process.env["PROXY_DEAD_FILE"] = deadFile;
		process.env["PROXY_TEST_TIMEOUT_MS"] = "500";

		socksSpy = spyOn(SocksClient, "createConnection").mockImplementation(((
			opts: { proxy: { host: string } },
			cb: (err: Error | null, info?: { socket: unknown }) => void,
		) => {
			if (opts.proxy.host === "10.0.0.1") {
				cb(new Error("connection refused"));
			} else {
				cb(null, { socket: { fake: true } });
			}
			return undefined as never;
		}) as unknown as typeof SocksClient.createConnection);

		createBotSpy = spyOn(mineflayer, "createBot").mockImplementation(((opts: {
			connect?: (client: unknown) => void;
		}) => {
			const bot = Object.assign(new EventEmitter(), {
				quit: mock(() => {}),
			});
			queueMicrotask(() => {
				const client = Object.assign(new EventEmitter(), {
					setSocket: mock(() => {}),
				});
				opts.connect?.(client);
				// Proxy 2 conecta no SOCKS, mas spawna com sucesso
				if (bot.listenerCount("spawn") > 0 && !deadFileContains(deadFile, "10.0.0.1")) {
					// noop
				}
				queueMicrotask(() => {
					bot.emit("spawn");
				});
			});
			return bot as unknown as Bot;
		}) as unknown as typeof mineflayer.createBot);

		await import(`../../test_proxies.ts?case=${++caseCounter}`);

		// proxies.txt original permanece intacto
		expect(fs.readFileSync(proxyFile, "utf-8")).toBe(originalContent);
		// Apenas o proxy reprovado foi gravado em proxies.dead.txt
		const deadContent = fs.readFileSync(deadFile, "utf-8");
		expect(deadContent).toContain("10.0.0.1:1080:u1:p1");
		expect(deadContent).not.toContain("10.0.0.2:1080:u2:p2");
	});
});

function deadFileContains(file: string, needle: string): boolean {
	return fs.existsSync(file) && fs.readFileSync(file, "utf-8").includes(needle);
}
