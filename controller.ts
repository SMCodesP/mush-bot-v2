/**
 * Controller "líder": um único bot que aceita comandos de chat de líderes
 * autorizados (`LEADER_NAMES`) e convida a party a partir do estoque no Mongo.
 *
 * O control plane novo (`src/control/`) substitui isto para a frota; este
 * arquivo continua útil para o operador entrar no servidor e comandar o grupo.
 */

import mineflayer, { type Bot } from "mineflayer";
import { MongoClient } from "mongodb";
import type { ChatMessage } from "prismarine-chat";
import byPassAntiBot from "./events/bypass-antibot";
import { backoffDelay } from "./src/core/backoff";
import { loadConfig } from "./src/core/config";
import { getMode } from "./utils/get-mode";

interface AccountDoc {
	nick: string;
	online?: boolean;
	party?: boolean;
}

const config = loadConfig();

const nick = process.env["CONTROLLER_NICK"]?.trim() || "8J4Oyyp";
const host = process.env["CONTROLLER_HOST"]?.trim() || "br.mush.com.br";
const port = Number.parseInt(process.env["CONTROLLER_PORT"] ?? "25565", 10);
const version = process.env["CONTROLLER_VERSION"]?.trim() || "1.21.4";
const mode = process.env["CONTROLLER_MODE"]?.trim() || getMode();

const leaders = new Set(config.leaderNames);
const mongo = config.mongoUri ? new MongoClient(config.mongoUri) : null;
let mongoReady: Promise<void> | null = null;

let bot: Bot | undefined;
let stopped = false;
let attempts = 0;
let generation = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function log(message: string): void {
	console.log(`[controller ${new Date().toISOString()}] ${message}`);
}

async function ensureMongo(): Promise<void> {
	if (!mongo) return;
	mongoReady ??= mongo.connect().then(() => undefined);
	await mongoReady;
}

function scheduleReconnect(reason: string): void {
	if (stopped || reconnectTimer) return;
	attempts++;
	if (attempts > config.maxReconnects) {
		log(`desistindo após ${attempts - 1} tentativas (${reason})`);
		return;
	}
	const delay = backoffDelay(attempts - 1, config.reconnectBaseMs, config.reconnectMaxMs);
	log(`reconecta em ${delay}ms (${reason}, tentativa ${attempts})`);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = undefined;
		connect();
	}, delay);
}

async function inviteParty(current: Bot): Promise<void> {
	if (!mongo) {
		log("MONGO_URI ausente: não dá para convidar a party.");
		return;
	}
	await ensureMongo();
	const collection = mongo.db(config.mongoDb).collection<AccountDoc>("created");
	const accounts = await collection
		.find({ online: true, party: { $ne: true } }, { limit: 10 })
		.toArray();
	const nicks = accounts.map((account) => account.nick).filter(Boolean);
	if (nicks.length === 0) {
		log("nenhuma conta online disponível para a party.");
		return;
	}
	current.chat(`/party ${nicks.join(" ")}`);
	await collection.updateMany({ nick: { $in: nicks } }, { $set: { party: true } });
	log(`party convidada: ${nicks.join(", ")}`);
}

async function onLeaderCommand(current: Bot, message: string): Promise<void> {
	const command = message.trim();

	if (command.startsWith("fala ")) {
		current.chat(command.slice("fala ".length).trim());
		return;
	}
	if (command === "convida eles") {
		await inviteParty(current);
		return;
	}
	if (command === "skin") {
		current.chat("/skin");
		return;
	}
	if (command === "lobby") {
		current.chat("/lobby");
		return;
	}
	if (command === "sp" || command === "spawn") {
		current.chat("/spawn");
		return;
	}
	if (command === "stop" || command === "sair") {
		log("stop solicitado pelo líder.");
		shutdown("leader");
	}
}

function onServerMessage(
	current: Bot,
	jsonMsg: ChatMessage,
	position = "system",
): void {
	// Chat de jogador não pode disparar login/registro/party.
	if (position === "chat") return;
	const message = jsonMsg.toString();

	if (message.includes("Utilize /mudarsenha")) {
		current.chat(`/mudarsenha ${config.accountPassword} ${config.accountPassword}${config.accountPasswordSuffix}`);
	}
	if (message.includes("/register") || message.includes("/registrar")) {
		const password = `${config.accountPassword}${config.accountPasswordSuffix}`;
		current.chat(`/register ${password} ${password}`);
	}
	if (
		message.includes("/login") ||
		message.includes("/logar") ||
		message.includes("precisa se autenticar")
	) {
		current.chat(`/login ${config.accountPassword}`);
		current.chat(`/login ${config.accountPassword}${config.accountPasswordSuffix}`);
	}
	if (message.includes("convidou você para uma party")) {
		const user = jsonMsg.extra?.[2]?.toString().trim();
		if (user) current.chat(`/party aceitar ${user}`);
	}
	if (message.includes("Enviando ao lobby...")) {
		setTimeout(() => {
			if (bot === current && !stopped) current.chat(`/play ${mode}`);
		}, 2000);
	}
}

function connect(): void {
	if (stopped) return;

	const currentGeneration = ++generation;
	const current = mineflayer.createBot({
		username: nick,
		auth: config.auth,
		version,
		host,
		port,
		brand: config.brand,
		checkTimeoutInterval: config.keepAliveTimeoutMs,
		hideErrors: true,
	});
	bot = current;
	log(`conectando ${nick} em ${host}:${port} (${version})`);

	current.once("spawn", () => {
		if (currentGeneration !== generation) return;
		attempts = 0;
		log(`online como ${current.username}`);
	});

	current.on("windowOpen", (window) => {
		if (currentGeneration !== generation) return;
		const loginCommand = config.accountPassword
			? `/login ${config.accountPassword}`
			: undefined;
		void byPassAntiBot(window, current, loginCommand);
	});

	current.on("kicked", (reason) => {
		if (currentGeneration !== generation) return;
		log(`kick: ${String(reason)}`);
		generation++;
		bot = undefined;
		try {
			current.quit("kicked");
		} catch {
			// socket já morto
		}
		scheduleReconnect("kicked");
	});

	current.on("end", () => {
		if (currentGeneration !== generation) return;
		bot = undefined;
		scheduleReconnect("end");
	});

	current.on("error", (error) => {
		if (currentGeneration !== generation) return;
		log(`erro: ${String(error)}`);
		generation++;
		bot = undefined;
		try {
			current.quit("error");
		} catch {
			// socket já morto
		}
		scheduleReconnect("error");
	});

	current.on("message", (jsonMsg, position) => {
		if (currentGeneration === generation) onServerMessage(current, jsonMsg, position);
	});

	current.on("chat", (username, message) => {
		if (currentGeneration !== generation) return;
		if (!leaders.has(username)) {
			log(`comando ignorado de ${username}: ${message}`);
			return;
		}
		void onLeaderCommand(current, message);
	});
}

function shutdown(reason: string): void {
	if (stopped) return;
	stopped = true;
	log(`encerrando (${reason})`);
	if (reconnectTimer) clearTimeout(reconnectTimer);
	generation++;
	bot?.quit(reason);
	bot = undefined;
	void mongo?.close().catch(() => undefined);
	setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (leaders.size === 0) {
	log("LEADER_NAMES vazio: nenhum comando de chat será aceito.");
}

connect();
