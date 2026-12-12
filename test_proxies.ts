/**
 * Teste de proxies SOCKS5 contra um servidor de TESTE.
 *
 * Segurança:
 * - bloqueia o Mush por padrão (use ALLOW_MUSH=true só se você for o operador);
 * - não sobrescreve proxies.txt: proxies reprovadas vão para proxies.dead.txt;
 * - timeout por proxy para não travar o script.
 *
 * Uso:
 *   MC_HOST=127.0.0.1 MC_PORT=25565 bun test_proxies.ts
 *   PROXY_FILE=proxies.txt PROXY_DEAD_FILE=proxies.dead.txt bun test_proxies.ts
 */

import fs from "node:fs";
import mineflayer from "mineflayer";
import { SocksClient } from "socks";

const TARGET_HOST = (process.env["MC_HOST"] ?? "127.0.0.1").trim();
const TARGET_PORT = Number.parseInt(process.env["MC_PORT"] ?? "25565", 10);
const PROXY_FILE = process.env["PROXY_FILE"] ?? "proxies.txt";
const DEAD_FILE = process.env["PROXY_DEAD_FILE"] ?? "proxies.dead.txt";
const TIMEOUT_MS = Number.parseInt(process.env["PROXY_TEST_TIMEOUT_MS"] ?? "15000", 10);
const ALLOW_MUSH = process.env["ALLOW_MUSH"] === "true";

const isMush =
	/(^|\.)(mush\.com\.br|mushmc\.com\.br)$/i.test(TARGET_HOST) ||
	TARGET_HOST === "131.196.198.49";
if (isMush && !ALLOW_MUSH) {
	console.error(
		`[bloqueado] ${TARGET_HOST} é o Mush. Use um servidor de teste (MC_HOST=127.0.0.1) ` +
			`ou ALLOW_MUSH=true apenas se você for o operador.`,
	);
	process.exit(1);
}

if (!fs.existsSync(PROXY_FILE)) {
	console.error(`[erro] ${PROXY_FILE} não existe.`);
	process.exit(1);
}

const data = fs.readFileSync(PROXY_FILE, "utf-8");
let proxies = data
	.split(/\r?\n/)
	.map((line) => line.trim())
	.filter(Boolean);

const dead: string[] = [];

/** `host:port` do proxy, sem `user:pass` (seguro para log/stdout). */
function proxyLabel(proxyStr: string): string {
	const withoutScheme = proxyStr.replace(/^socks5?:\/\//i, "");
	const at = withoutScheme.lastIndexOf("@");
	const hostPort = at >= 0 ? withoutScheme.slice(at + 1) : withoutScheme;
	const [host = "", port = ""] = hostPort.split(":");
	return port ? `${host}:${port}` : host;
}

function removeProxy(proxyStr: string): void {
	proxies = proxies.filter((proxy) => proxy !== proxyStr);
	dead.push(proxyStr);
	fs.writeFileSync(DEAD_FILE, dead.join("\n"), "utf-8");
	console.log("[REMOVIDA]", proxyLabel(proxyStr));
}

function testProxy(proxyStr: string): Promise<void> {
	return new Promise((resolve) => {
		const proxy = proxyStr.split(":");
		if (proxy.length < 2) {
			console.log("[INVÁLIDA]", proxyLabel(proxyStr));
			resolve();
			return;
		}

		let finished = false;
		const finish = (): void => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			try {
				bot.quit();
			} catch {
				// socket já morto
			}
			resolve();
		};

		const bot = mineflayer.createBot({
			username: "ProxyTest",
			auth: "offline",
			version: process.env["MC_VERSION"] ?? "1.8.9",
			host: TARGET_HOST,
			port: TARGET_PORT,
			checkTimeoutInterval: 60_000,
			connect: (client) => {
				SocksClient.createConnection(
					{
						proxy: {
							host: proxy[0] ?? "",
							port: Number(proxy[1]),
							userId: proxy[2],
							password: proxy[3],
							type: 5,
						},
						command: "connect",
						destination: { host: TARGET_HOST, port: TARGET_PORT },
						timeout: TIMEOUT_MS,
					},
					(error, info) => {
						if (error || !info) {
							console.log("[ERRO CONNECT]", proxyLabel(proxyStr), String(error ?? "sem socket"));
							removeProxy(proxyStr);
							finish();
							return;
						}
						client.setSocket(info.socket);
						client.emit("connect");
					},
				);
			},
		});

		const timer = setTimeout(() => {
			console.log("[TIMEOUT]", proxyLabel(proxyStr));
			removeProxy(proxyStr);
			finish();
		}, TIMEOUT_MS);

		bot.on("kicked", (reason) => {
			const text = typeof reason === "string" ? reason : String(reason);
			console.log("[KICKED]", text.slice(0, 120));
			if (
				text.includes("Tente remover Proxy ou VPN") ||
				text.includes("IP está restrito de entrar")
			) {
				removeProxy(proxyStr);
			}
			finish();
		});

		bot.on("error", (error) => {
			console.log("[ERRO BOT]", proxyLabel(proxyStr), String(error).slice(0, 120));
			removeProxy(proxyStr);
			finish();
		});

		bot.on("spawn", () => {
			console.log("[SPAWN] ok:", proxyLabel(proxyStr));
			finish();
		});

		bot.on("message", (_jsonMsg, position) => {
			if (position === "chat") return;
			console.log("[MESSAGE] ok:", proxyLabel(proxyStr));
			finish();
		});
	});
}

async function run(): Promise<void> {
	for (const proxy of proxies) {
		await testProxy(proxy);
	}

	console.log("\n✔ Teste finalizado!");
	console.log("Proxies restantes:", proxies.length);
	console.log("Proxies reprovadas:", dead.length, `(salvas em ${DEAD_FILE})`);
}

void run();
