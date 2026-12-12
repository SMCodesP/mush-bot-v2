/**
 * Runner de UM bot: conexão SOCKS5 sticky, login, anti-bot, sopa e reconexão
 * com backoff. O supervisor (`index.ts`) sobe vários runners em processos
 * separados; dentro do worker cada bot tem seu próprio ciclo de vida.
 */

import customPVP from "@nxg-org/mineflayer-custom-pvp";
import type { Client } from "minecraft-protocol";
import mineflayer, { type Bot } from "mineflayer";
import { goals, Movements, pathfinder } from "mineflayer-pathfinder";
import type { ChatMessage } from "prismarine-chat";
import { SocksClient } from "socks";
import byPassAntiBot from "../../events/bypass-antibot";
import dropBowl from "../../utils/dropBowl";
import refil from "../../utils/refil";
import { backoffDelay } from "../core/backoff";
import type { AppConfig } from "../core/config";
import type { ProxyEndpoint, StickyProxyAssigner } from "../core/proxy-file";
import { TacticsController, type TacticsBot } from "./tactics";

// Checagem compile-time: se `Bot` deixar de ser compatível com `TacticsBot`,
// este alias vira `never` e a atribuição abaixo quebra o build (sem cast).
type _BotIsTacticsBot = Bot extends TacticsBot ? true : never;
const _assertBotIsTacticsBot: _BotIsTacticsBot = true;
void _assertBotIsTacticsBot;

export interface RunnerDeps {
	config: AppConfig;
	proxies: readonly ProxyEndpoint[];
	assigner: StickyProxyAssigner;
	send: (message: unknown) => void;
}

export interface BotCommand {
	type: string;
	payload?: Record<string, unknown>;
}

export interface CommandAckResult {
	ok: boolean;
	error?: string;
}

export type RunnerPhase =
	| "idle"
	| "connecting"
	| "online"
	| "backoff"
	| "stopped"
	| "gave_up";

export interface RunnerSnapshot {
	nick: string;
	phase: RunnerPhase;
	attempts: number;
	proxy: string | null;
}

/** Identifica o proxy sem vazar usuário/senha em logs/IPC. */
function proxyLabel(proxy: ProxyEndpoint | undefined): string | null {
	return proxy ? `${proxy.host}:${proxy.port}` : null;
}

export class BotRunner {
	readonly nick: string;

	private readonly deps: RunnerDeps;
	private bot: Bot | undefined;
	private proxy: ProxyEndpoint | undefined;
	private phase: RunnerPhase = "idle";
	private attempts = 0;
	private generation = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private refilling = false;
	private stopped = false;
	private tactics: TacticsController | undefined;

	constructor(nick: string, deps: RunnerDeps) {
		this.nick = nick;
		this.deps = deps;
	}

	start(): void {
		if (this.stopped) return;
		this.phase = "connecting";
		this.connect();
	}

	stop(reason = "shutdown"): void {
		if (this.stopped) return;
		this.stopped = true;
		this.phase = "stopped";
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		this.detachBot(reason);
		this.deps.assigner.release(this.nick);
		this.emit("stopped", { reason });
	}

	/** Derruba o socket atual sem reagendar (stop/kick/erro). */
	private detachBot(reason: string): void {
		this.teardownTactics();
		const bot = this.bot;
		this.bot = undefined;
		this.generation++;
		if (!bot) return;
		try {
			bot.quit(reason);
		} catch {
			// o socket já pode estar morto
		}
	}

	private teardownTactics(): void {
		const tactics = this.tactics;
		this.tactics = undefined;
		if (!tactics) return;
		try {
			tactics.stop();
		} catch {
			// sockets/plugins já podem estar mortos durante o teardown
		}
	}

	snapshot(): RunnerSnapshot {
		return {
			nick: this.nick,
			phase: this.phase,
			attempts: this.attempts,
			proxy: proxyLabel(this.proxy),
		};
	}

	/**
	 * Executa uma ordem vinda do control plane (via supervisor/IPC).
	 * Substitui os comandos por substring de chat do código antigo.
	 */
	handleCommand(command: BotCommand): CommandAckResult {
		const bot = this.bot;
		if (!bot || this.stopped) {
			return {
				ok: false,
				error: this.stopped ? "bot_stopped" : "bot_not_connected",
			};
		}
		const payload = command.payload ?? {};

		try {
			switch (command.type.toUpperCase()) {
				case "FOLLOW": {
					const leaderId = String(payload["leaderId"] ?? "");
					if (!leaderId) return { ok: false, error: "missing_leaderId" };
					if (this.tactics) {
						this.tactics.setLeader(leaderId);
						// AUTO_FOLLOW desligado: o comando manual ainda precisa
						// mover o bot uma vez (o tick tático não disputa no IDLE).
						if (!this.deps.config.autoFollow) {
							const entity = bot.players[leaderId]?.entity;
							if (entity) bot.pathfinder.setGoal(new goals.GoalFollow(entity, 3), true);
						}
						return { ok: true };
					}
					const entity = bot.players[leaderId]?.entity;
					if (!entity) return { ok: false, error: `leader_not_found:${leaderId}` };
					bot.pathfinder.setGoal(new goals.GoalFollow(entity, 3), true);
					return { ok: true };
				}
				case "ATTACK":
				case "ATACAR": {
					const targetId = String(payload["targetId"] ?? "");
					if (!targetId) return { ok: false, error: "missing_targetId" };
					if (this.tactics && this.deps.config.autoPvp) {
						this.tactics.setFocusTarget(targetId, 15_000);
						return { ok: true };
					}
					const entity = bot.players[targetId]?.entity;
					if (!entity) return { ok: false, error: `target_not_found:${targetId}` };
					bot.setQuickBarSlot(0);
					void bot.swordpvp.attack(entity);
					return { ok: true };
				}
				case "STOP": {
					// Com táticas ativas o stop derruba o controller inteiro; os
					// goals do pathfinder passam a não ser mais reescritos por ele.
					this.teardownTactics();
					bot.swordpvp.stop();
					bot.pathfinder.setGoal(null);
					bot.clearControlStates();
					return { ok: true };
				}
				case "REGROUP": {
					const rawPosition = payload["position"];
					let position: { x: number; y: number; z: number } | undefined;
					if (rawPosition !== undefined && rawPosition !== null) {
						if (
							typeof rawPosition !== "object" ||
							!Number.isFinite((rawPosition as { x?: unknown }).x) ||
							!Number.isFinite((rawPosition as { y?: unknown }).y) ||
							!Number.isFinite((rawPosition as { z?: unknown }).z)
						) {
							return { ok: false, error: "invalid_position" };
						}
						const point = rawPosition as { x: number; y: number; z: number };
						position = { x: point.x, y: point.y, z: point.z };
					}

					const rawLeader = payload["leaderId"] ?? payload["leader"];
					let leaderId: string | undefined;
					if (rawLeader !== undefined && rawLeader !== null) {
						if (typeof rawLeader !== "string" || rawLeader.trim().length === 0) {
							return { ok: false, error: "invalid_leaderId" };
						}
						leaderId = rawLeader.trim();
					}

					const rawRadius = payload["radius"];
					let radius: number | undefined;
					if (rawRadius !== undefined) {
						if (typeof rawRadius !== "number" || !Number.isFinite(rawRadius) || rawRadius <= 0) {
							return { ok: false, error: "invalid_radius" };
						}
						radius = rawRadius;
					}

					if (this.tactics) {
						this.tactics.regroup({ position, leaderId, radius });
						if (!this.deps.config.autoFollow && !position && leaderId) {
							const entity = bot.players[leaderId]?.entity;
							if (entity) {
								bot.pathfinder.setGoal(
									new goals.GoalNear(
										entity.position.x,
										entity.position.y,
										entity.position.z,
										radius ?? 2,
									),
									true,
								);
							}
						}
						return { ok: true };
					}

					if (!position && !leaderId) {
						return { ok: false, error: "missing_position_or_leaderId" };
					}
					if (position) {
						bot.pathfinder.setGoal(
							new goals.GoalNear(position.x, position.y, position.z, radius ?? 2),
							true,
						);
						return { ok: true };
					}
					const entity = bot.players[leaderId!]?.entity;
					if (!entity) return { ok: false, error: `leader_not_found:${leaderId}` };
					bot.pathfinder.setGoal(
						new goals.GoalNear(
							entity.position.x,
							entity.position.y,
							entity.position.z,
							radius ?? 2,
						),
						true,
					);
					return { ok: true };
				}
				case "HEAL": {
					const rawMin = payload["minHealth"];
					if (rawMin !== undefined) {
						if (
							typeof rawMin !== "number" ||
							!Number.isFinite(rawMin) ||
							rawMin <= 0 ||
							rawMin > 20
						) {
							return { ok: false, error: "invalid_minHealth" };
						}
					}
					const rawRefill = payload["refill"];
					if (rawRefill !== undefined && typeof rawRefill !== "boolean") {
						return { ok: false, error: "invalid_refill" };
					}
					if (!Number.isFinite(bot.health)) {
						return { ok: false, error: "bot_health_unavailable" };
					}

					if (rawRefill === true) {
						this.startRefill(bot);
						return { ok: true };
					}

					const threshold = rawMin ?? 20;
					if (bot.health >= threshold) return { ok: true };
					if (this.consumeSoup(bot)) return { ok: true };
					if (rawRefill === false) return { ok: false, error: "no_soup" };
					this.startRefill(bot);
					return { ok: true };
				}
				case "SET_LEADER": {
					const rawLeader = payload["leaderId"] ?? payload["leader"];
					if (typeof rawLeader !== "string" || rawLeader.trim().length === 0) {
						return { ok: false, error: "invalid_leaderId" };
					}
					if (!this.tactics) return { ok: false, error: "tactics_inactive" };
					this.tactics.setLeader(rawLeader.trim());
					return { ok: true };
				}
				case "SET_SQUAD_TARGET": {
					const rawSquad = payload["squadId"] ?? payload["squad"];
					if (typeof rawSquad !== "string" || rawSquad.trim().length === 0) {
						return { ok: false, error: "invalid_squadId" };
					}
					if (!Object.hasOwn(payload, "targetId")) {
						return { ok: false, error: "missing_targetId" };
					}
					const rawTarget = payload["targetId"];
					if (
						rawTarget !== null &&
						(typeof rawTarget !== "string" || rawTarget.trim().length === 0)
					) {
						return { ok: false, error: "invalid_targetId" };
					}
					if (!this.tactics) return { ok: false, error: "tactics_inactive" };
					this.tactics.setSquadTarget(
						typeof rawTarget === "string" ? rawTarget.trim() : null,
					);
					return { ok: true };
				}
				default:
					return { ok: false, error: `unsupported_command:${command.type}` };
			}
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private connect(): void {
		if (this.stopped) return;
		const cfg = this.deps.config;
		const proxy = this.deps.assigner.assign(this.nick, this.deps.proxies);

		if (!proxy && cfg.requireProxy) {
			this.scheduleReconnect(
				this.deps.proxies.length === 0 ? "no_proxies_configured" : "no_free_proxy",
				15_000,
			);
			return;
		}

		this.proxy = proxy ?? undefined;
		const label = proxyLabel(this.proxy);
		const generation = ++this.generation;
		const alive = () => generation === this.generation && !this.stopped;

		let bot: Bot;
		try {
			bot = mineflayer.createBot({
				username: this.nick,
				auth: cfg.auth,
				version: cfg.version,
				host: cfg.host,
				port: cfg.port,
				brand: cfg.brand,
				checkTimeoutInterval: cfg.keepAliveTimeoutMs,
				hideErrors: true,
				...(proxy ? { connect: (client: Client) => this.tunnel(client, proxy) } : {}),
			});
		} catch (error) {
			this.emit("create_error", { error: String(error) });
			this.scheduleReconnect("create_error");
			return;
		}

		this.bot = bot;
		this.emit("connecting", { proxy: label });

		bot.loadPlugin(customPVP);
		bot.loadPlugin(pathfinder);

		bot.once("spawn", () => {
			if (!alive()) return;
			this.attempts = 0;
			this.phase = "online";
			this.configureSpawn(bot);
			this.emit("spawned", { proxy: label });
		});

		const loginCommand = this.deps.config.accountPassword
			? `/login ${this.deps.config.accountPassword}`
			: undefined;
		bot.on("windowOpen", (window) => {
			if (alive()) void byPassAntiBot(window, bot, loginCommand);
		});

		bot.on("kicked", (reason) => {
			if (alive()) this.onKicked(reason);
		});

		bot.on("end", () => {
			if (!alive()) return;
			this.teardownTactics();
			this.bot = undefined;
			this.scheduleReconnect("end");
		});

		bot.on("error", (error) => {
			if (!alive()) return;
			this.emit("error", { error: String(error) });
			this.detachBot("error");
			this.scheduleReconnect("error");
		});

		bot.on("health", () => {
			if (alive()) this.onHealth(bot);
		});

		bot.on("message", (jsonMsg, position) => {
			// Chat de jogador não pode disparar /login, /register ou party.
			if (alive() && position !== "chat") void this.onMessage(bot, jsonMsg);
		});
	}

	private tunnel(client: Client, proxy: ProxyEndpoint): void {
		const cfg = this.deps.config;
		SocksClient.createConnection(
			{
				proxy: {
					host: proxy.host,
					port: proxy.port,
					type: 5,
					userId: proxy.username,
					password: proxy.password,
				},
				command: "connect",
				destination: { host: cfg.host, port: cfg.port },
				timeout: cfg.proxyTimeoutMs,
			},
			(error, info) => {
				if (error || !info) {
					this.deps.assigner.markBad(proxy, cfg.proxyBadCooldownMs);
					this.emit("proxy_error", {
						proxy: proxyLabel(proxy),
						error: String(error ?? "socks sem socket"),
					});
					this.emit("proxy_bad", { proxy: proxyLabel(proxy) });
					client.end(error ? String(error) : "socks sem socket");
					return;
				}
				client.setSocket(info.socket);
				client.emit("connect");
			},
		);
	}

	private scheduleReconnect(reason: string, fixedDelayMs?: number): void {
		if (this.stopped || this.reconnectTimer) return;
		const cfg = this.deps.config;
		this.attempts++;

		if (this.attempts > cfg.maxReconnects) {
			this.phase = "gave_up";
			this.emit("gave_up", { reason, attempts: this.attempts });
			return;
		}

		const delay =
			fixedDelayMs ??
			backoffDelay(this.attempts - 1, cfg.reconnectBaseMs, cfg.reconnectMaxMs);

		this.phase = "backoff";
		this.emit("reconnect_scheduled", {
			reason,
			delayMs: delay,
			attempt: this.attempts,
		});

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.stopped) return;
			this.phase = "connecting";
			this.connect();
		}, delay);
	}

	private onKicked(reason: string): void {
		const text = String(reason ?? "");
		const lower = text.toLowerCase();
		this.emit("kicked", { reason: text });

		if (lower.includes("banida permanent")) {
			this.emit("banned", { reason: text });
			this.stop("banned");
			return;
		}

		const proxyBlocked =
			lower.includes("tente remover proxy") ||
			lower.includes("ip está restrito") ||
			lower.includes("ip esta restrito");

		if (proxyBlocked && this.proxy) {
			this.deps.assigner.markBad(this.proxy, this.deps.config.proxyBadCooldownMs);
			this.emit("proxy_bad", { proxy: proxyLabel(this.proxy) });
			this.proxy = undefined;
		}

		// Derruba o socket antigo antes de reagendar (evita FD/socket zumbi).
		this.detachBot("kicked");

		if (proxyBlocked) {
			this.scheduleReconnect("proxy_blocked");
			return;
		}

		if (lower.includes("já está conectado") || lower.includes("ja esta conectado")) {
			this.scheduleReconnect("already_online", 30_000);
			return;
		}

		this.scheduleReconnect("kicked");
	}

	private configureSpawn(bot: Bot): void {
		const cfg = this.deps.config;
		const moves = new Movements(bot);
		moves.allowFreeMotion = true;
		moves.allowParkour = true;
		moves.allowSprinting = true;
		bot.pathfinder.setMovements(moves);
		bot.physics.yawSpeed = cfg.yawSpeed;
		this.configurePvp(bot);
		this.configureTactics(bot);

		if (cfg.mode) {
			setTimeout(() => {
				if (this.bot === bot && !this.stopped) bot.chat(`/play ${cfg.mode}`);
			}, 1500);
		}
	}

	/** Tática automática é opt-in: sem `AUTO_FOLLOW`/`AUTO_PVP` nada é criado. */
	private configureTactics(bot: Bot): void {
		const cfg = this.deps.config;
		this.teardownTactics();
		if (!cfg.autoFollow && !cfg.autoPvp) return;

		const tactics = new TacticsController(bot, cfg);
		this.tactics = tactics;
		tactics.start();
	}

	private configurePvp(bot: Bot): void {
		const pvp = bot.swordpvp;
		if (!pvp) return;
		const cfg = this.deps.config;
		const options = pvp.options;

		options.cps = cfg.pvpCps;
		options.tapConfig.enabled = true;
		options.tapConfig.mode = "wtap";
		options.tapConfig.delay = 0;
		options.strafeConfig.enabled = true;
		options.strafeConfig.mode.mode = "intelligent";
		options.rotateConfig.smooth = true;
		options.rotateConfig.mode = "legit";
		options.followConfig = { mode: "standard", distance: 3, predictTicks: 4 };
		options.onHitConfig.enabled = true;
		options.onHitConfig.mode = "backoff";

		if (bot.supportFeature("doesntHaveOffHandSlot")) {
			options.shieldConfig.enabled = false;
			options.shieldDisableConfig.enabled = false;
			options.critConfig.reaction.enabled = false;
		}
	}

	private onHealth(bot: Bot): void {
		const health = bot.health;
		if (!Number.isFinite(health) || health >= 16.5 || this.refilling) return;

		if (this.consumeSoup(bot)) return;
		this.startRefill(bot);
	}

	/** Come uma sopa da hotbar (slot >= 36) e limpa a tigela. */
	private consumeSoup(bot: Bot): boolean {
		const slot = bot.inventory.slots.find(
			(item) => item !== null && item.slot >= 36 && item.name === "mushroom_stew",
		);
		if (!slot) return false;

		try {
			bot.swordpvp?.stop();
		} catch {
			// plugin pode não estar carregado
		}

		bot.setQuickBarSlot(slot.slot - 36);
		bot.activateItem();
		setTimeout(() => {
			if (this.bot !== bot || this.stopped) return;
			void dropBowl(bot).finally(() => {
				setTimeout(() => {
					if (this.bot === bot && !this.stopped) bot.setQuickBarSlot(0);
				}, 200);
			});
		}, 400);
		return true;
	}

	private startRefill(bot: Bot): void {
		if (this.refilling) return;
		this.refilling = true;
		void refil(bot).finally(() => {
			this.refilling = false;
		});
	}

	private async onMessage(bot: Bot, jsonMsg: ChatMessage): Promise<void> {
		const cfg = this.deps.config;
		const message = jsonMsg.toString();

		if (cfg.autoLogin && cfg.accountPassword) {
			if (message.includes("/register") || message.includes("/registrar")) {
				const password = `${cfg.accountPassword}${cfg.accountPasswordSuffix}`;
				bot.chat(`/register ${password} ${password}`);
			}
			if (
				message.includes("/login") ||
				message.includes("/logar") ||
				message.includes("precisa se autenticar")
			) {
				bot.chat(`/login ${cfg.accountPassword}`);
				bot.chat(`/login ${cfg.accountPassword}${cfg.accountPasswordSuffix}`);
			}
		}

		if (message.includes("convidou você para uma party")) {
			const user = jsonMsg.extra?.[2]?.toString().trim();
			if (user) bot.chat(`/party aceitar ${user}`);
		}

		if (message.includes("Enviando ao lobby...") && cfg.mode) {
			setTimeout(() => {
				if (this.bot === bot && !this.stopped) bot.chat(`/play ${cfg.mode}`);
			}, 2000);
		}
	}

	private emit(event: string, data: Record<string, unknown> = {}): void {
		try {
			this.deps.send({
				type: "bot_event",
				nick: this.nick,
				event,
				at: Date.now(),
				...data,
			});
		} catch {
			// IPC fechado: o supervisor já está encerrando.
		}
	}
}
