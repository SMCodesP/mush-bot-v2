/**
 * Configuração central do mush-bot.
 *
 * Tudo vem de ambiente (Bun carrega `.env` automaticamente). Nenhum segredo
 * fica no código. Veja `.env.example`.
 */

export type AuthMode = "offline" | "microsoft";
export type AutoPvpMode = "retaliate" | "aggressive";

export interface AppConfig {
	/** Conexão com o Atlas/Mongo que guarda o estoque de contas. */
	mongoUri: string;
	mongoDb: string;
	mongoCollection: string;

	/** Servidor Mush. */
	host: string;
	port: number;
	version: string;
	auth: AuthMode;
	brand: string;
	mode: string;

	/** Frota. */
	workers: number;
	botsPerWorker: number;
	limit: number;
	warmupMs: number;
	maxRestarts: number;
	maxReconnects: number;
	reconnectBaseMs: number;
	reconnectMaxMs: number;

	/** Rede. */
	proxyFile: string;
	requireProxy: boolean;
	proxyBadCooldownMs: number;
	proxyTimeoutMs: number;
	keepAliveTimeoutMs: number;

	/** Combate/navegação. */
	pvpCps: number;
	yawSpeed: number;

	/** Tática automática (opt-in, desligada por padrão). */
	autoFollow: boolean;
	autoPvp: boolean;
	autoPvpMode: AutoPvpMode;
	followLeader: string;
	pvpRange: number;
	squadNames: string[];

	/** Login/registro do servidor (offline auth próprio do Mush). */
	accountPassword: string;
	accountPasswordSuffix: string;
	autoLogin: boolean;

	/** Quem pode mandar comandos no chat (legado). */
	leaderNames: string[];

	/** Control plane. */
	controlToken: string;
	controlPort: number;
}

function env(name: string): string | undefined {
	return process.env[name];
}

function text(name: string, fallback: string): string {
	const value = env(name)?.trim();
	return value && value.length > 0 ? value : fallback;
}

function integer(name: string, fallback: number, min = 0): number {
	const raw = env(name);
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < min) return fallback;
	return parsed;
}

function boolean(name: string, fallback: boolean): boolean {
	const raw = env(name)?.trim().toLowerCase();
	if (raw === undefined || raw === "") return fallback;
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function list(name: string): string[] {
	return text(name, "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

export function loadConfig(): AppConfig {
	const auth = text("MC_AUTH", "offline");
	if (auth !== "offline" && auth !== "microsoft") {
		throw new Error(`MC_AUTH inválido: ${auth} (use offline|microsoft)`);
	}

	const leaders = list("LEADER_NAMES");
	const autoPvpMode =
		text("AUTO_PVP_MODE", "retaliate").toLowerCase() === "aggressive"
			? "aggressive"
			: "retaliate";

	return {
		mongoUri: text("MONGO_URI", ""),
		mongoDb: text("MONGO_DB", "accounts"),
		mongoCollection: text("MONGO_COLLECTION", "created"),

		host: text("MC_HOST", "131.196.198.49"),
		port: integer("MC_PORT", 25568, 1),
		version: text("MC_VERSION", "1.8.9"),
		auth,
		brand: text("MC_BRAND", "vanilla"),
		mode: text("MC_MODE", "ctf"),

		workers: integer("WORKERS", 5, 1),
		botsPerWorker: integer("BOTS_PER_WORKER", 10, 1),
		limit: integer("BOT_LIMIT", 50, 1),
		warmupMs: integer("WARMUP_MS", 3000, 0),
		maxRestarts: integer("MAX_RESTARTS", 10, 0),
		maxReconnects: integer("MAX_RECONNECTS", 8, 0),
		reconnectBaseMs: integer("RECONNECT_BASE_MS", 2000, 100),
		reconnectMaxMs: integer("RECONNECT_MAX_MS", 60_000, 1000),

		proxyFile: text("PROXY_FILE", "proxies.txt"),
		requireProxy: boolean("REQUIRE_PROXY", true),
		proxyBadCooldownMs: integer("PROXY_BAD_COOLDOWN_MS", 30 * 60_000, 1000),
		proxyTimeoutMs: integer("PROXY_TIMEOUT_MS", 10_000, 1000),
		keepAliveTimeoutMs: integer("KEEP_ALIVE_TIMEOUT_MS", 60_000, 1000),

		pvpCps: integer("PVP_CPS", 16, 1),
		yawSpeed: integer("YAW_SPEED", 50, 1),

		autoFollow: boolean("AUTO_FOLLOW", false),
		autoPvp: boolean("AUTO_PVP", false),
		autoPvpMode,
		followLeader: text("FOLLOW_LEADER", ""),
		pvpRange: integer("PVP_RANGE", 12, 1),
		squadNames: list("SQUAD_NAMES"),

		accountPassword: text("MC_ACCOUNT_PASSWORD", ""),
		accountPasswordSuffix: text("MC_ACCOUNT_PASSWORD_SUFFIX", "#"),
		autoLogin: boolean("MC_AUTO_LOGIN", true),

		leaderNames: leaders,

		controlToken: text("CONTROL_TOKEN", ""),
		controlPort: integer("CONTROL_PORT", 8787, 1),
	};
}
