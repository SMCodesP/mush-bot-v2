/**
 * Rastreamento de líder para os workers do mush-bot.
 *
 * Responsabilidades:
 * - Resolver o líder a partir de `FOLLOW_LEADER` ou, na ausência deste, do
 *   primeiro nome visível em `LEADER_NAMES`.
 * - Aplicar histerese para evitar troca imediata de líder quando há oscilação
 *   de render ou entrada de outro líder na lista.
 * - Fazer retry periódico quando o líder configurado/selecionado não está no
 *   render (`bot.players`).
 * - Detectar `leaderUnderAttack` e `focusTarget` (quando o líder ataca outra
 *   entidade via `entityHurt` com `source = leader`), ambos com TTL.
 */

export interface LeaderEntity {
	id: number;
	username?: string;
	type?: string;
	position?: { x: number; y: number; z: number };
	health?: number;
	isValid?: boolean;
}

export interface LeaderPlayer {
	username: string;
	entity?: LeaderEntity | null;
}

export type EntityHurtHandler = (entity: LeaderEntity, source?: LeaderEntity) => void;

export interface LeaderBot {
	username: string;
	entity?: LeaderEntity | null;
	players: Record<string, LeaderPlayer | undefined>;
	entities?: Record<string, LeaderEntity | undefined>;
	on?: (event: "entityHurt", listener: EntityHurtHandler) => unknown;
	removeListener?: (event: "entityHurt", listener: EntityHurtHandler) => unknown;
	off?: (event: "entityHurt", listener: EntityHurtHandler) => unknown;
}

export type LeaderSource = "explicit" | "follow_leader" | "leader_names";

export interface LeaderInfo {
	username: string;
	entity: LeaderEntity | null;
	inRender: boolean;
	source: LeaderSource;
	underAttack: boolean;
	selectedAt: number;
	lastSeenAt: number | null;
	retryCount: number;
	lastRetryAt: number | null;
	nextRetryAt: number | null;
}

export interface FocusTarget {
	entityId: number;
	username: string | null;
	entity: LeaderEntity;
	setAt: number;
	expiresAt: number;
}

export interface LeaderSnapshot {
	leader: LeaderInfo | null;
	leaderUnderAttack: boolean;
	focusTarget: FocusTarget | null;
}

export interface LeaderTrackerOptions {
	/** Nome fixo do líder (sobrescreve `LEADER_NAMES`; fallback: `process.env.FOLLOW_LEADER`). */
	followLeader?: string;
	/** Lista ordenada de líderes possíveis (fallback: `process.env.LEADER_NAMES`). */
	leaderNames?: readonly string[];
	/** Tempo mínimo (ms) fora do render antes de trocar para outro líder. Default: 5000. */
	hysteresisMs?: number;
	/** Intervalo (ms) entre tentativas de localizar o líder fora do render. Default: 1000. */
	retryIntervalMs?: number;
	/** Duração (ms) do estado `leaderUnderAttack` após dano no líder. Default: 5000. */
	underAttackTtlMs?: number;
	/** Duração (ms) do `focusTarget` após o líder atacar alguém. Default: 8000. */
	focusTtlMs?: number;
	/** Relógio injetável para testes determinísticos. Default: `Date.now`. */
	now?: () => number;
	/** Conecta automaticamente o listener `entityHurt` no construtor. Default: true. */
	autoAttach?: boolean;
}

const DEFAULT_HYSTERESIS_MS = 5000;
const DEFAULT_RETRY_INTERVAL_MS = 1000;
const DEFAULT_UNDER_ATTACK_TTL_MS = 5000;
const DEFAULT_FOCUS_TTL_MS = 8000;

function normalizeName(name: string | null | undefined): string | null {
	if (typeof name !== "string") return null;
	const trimmed = name.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function parseLeaderNamesEnv(): string[] {
	const raw = process.env["LEADER_NAMES"] ?? "";
	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function nonNegativeMs(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return fallback;
	}
	return value;
}

function isEntityAlive(entity: LeaderEntity | null | undefined): entity is LeaderEntity {
	if (!entity) return false;
	if (entity.isValid === false) return false;
	if (typeof entity.health === "number" && entity.health <= 0) return false;
	return true;
}

function findPlayerEntity(bot: LeaderBot, username: string): LeaderEntity | null {
	const direct = bot.players[username]?.entity;
	if (isEntityAlive(direct)) return direct;

	const targetLower = username.toLowerCase();
	for (const player of Object.values(bot.players)) {
		if (!player) continue;
		if (player.username.toLowerCase() === targetLower && isEntityAlive(player.entity)) {
			return player.entity;
		}
	}

	if (bot.entities) {
		for (const entity of Object.values(bot.entities)) {
			if (!entity?.username) continue;
			if (entity.username.toLowerCase() === targetLower && isEntityAlive(entity)) {
				return entity;
			}
		}
	}

	return null;
}

export class LeaderTracker {
	private readonly bot: LeaderBot;
	private readonly followLeader: string | null;
	private readonly leaderNames: string[];
	private readonly hysteresisMs: number;
	private readonly retryIntervalMs: number;
	private readonly underAttackTtlMs: number;
	private readonly focusTtlMs: number;
	private readonly now: () => number;

	private explicitLeader: string | null = null;
	private activeUsername: string | null = null;
	private activeSource: LeaderSource | null = null;
	private activeEntity: LeaderEntity | null = null;
	private selectedAt = 0;
	private lastSeenAt: number | null = null;

	private retryCount = 0;
	private lastRetryAt: number | null = null;
	private nextRetryAt: number | null = null;

	private underAttackUntil: number | null = null;
	private focusTarget: FocusTarget | null = null;

	private attached = false;
	private readonly onEntityHurt: EntityHurtHandler;

	constructor(bot: LeaderBot, options: LeaderTrackerOptions = {}) {
		this.bot = bot;
		this.followLeader =
			options.followLeader !== undefined
				? normalizeName(options.followLeader)
				: normalizeName(process.env["FOLLOW_LEADER"]);
		this.leaderNames =
			options.leaderNames !== undefined
				? options.leaderNames.map((n) => n.trim()).filter((n) => n.length > 0)
				: parseLeaderNamesEnv();
		this.hysteresisMs = nonNegativeMs(options.hysteresisMs, DEFAULT_HYSTERESIS_MS);
		this.retryIntervalMs = nonNegativeMs(options.retryIntervalMs, DEFAULT_RETRY_INTERVAL_MS);
		this.underAttackTtlMs = nonNegativeMs(options.underAttackTtlMs, DEFAULT_UNDER_ATTACK_TTL_MS);
		this.focusTtlMs = nonNegativeMs(options.focusTtlMs, DEFAULT_FOCUS_TTL_MS);
		this.now = options.now ?? Date.now;

		this.onEntityHurt = (entity, source) => {
			this.handleEntityHurt(entity, source);
		};

		if (options.autoAttach ?? true) {
			this.attach();
		}
	}

	attach(): void {
		if (this.attached) return;
		this.bot.on?.("entityHurt", this.onEntityHurt);
		this.attached = true;
	}

	detach(): void {
		if (!this.attached) return;
		if (this.bot.removeListener) {
			this.bot.removeListener("entityHurt", this.onEntityHurt);
		} else {
			this.bot.off?.("entityHurt", this.onEntityHurt);
		}
		this.attached = false;
	}

	/**
	 * Define explicitamente o nome do líder (ou `null`/`""` para voltar à
	 * resolução automática via `FOLLOW_LEADER` / `LEADER_NAMES`).
	 */
	setLeader(name: string | null | undefined): void {
		const normalized = normalizeName(name);
		this.explicitLeader = normalized;

		const now = this.now();
		if (normalized === null) {
			if (this.activeSource === "explicit") {
				this.clearActiveLeader();
			}
			this.update(now);
			return;
		}

		if (
			this.activeUsername?.toLowerCase() === normalized.toLowerCase() &&
			this.activeSource === "explicit"
		) {
			return;
		}

		this.activateLeader(normalized, "explicit", now);
	}

	update(now = this.now()): LeaderSnapshot {
		this.expireCombats(now);

		// 1. Líder explícito ou FOLLOW_LEADER têm prioridade fixa.
		const pinned = this.resolvePinnedTarget();
		if (pinned) {
			if (
				this.activeUsername?.toLowerCase() !== pinned.username.toLowerCase() ||
				this.activeSource !== pinned.source
			) {
				this.activateLeader(pinned.username, pinned.source, now);
			} else {
				this.refreshActiveEntity(now);
			}
			return this.snapshot(now);
		}

		// 2. Resolução dinâmica por LEADER_NAMES (com histerese e retry).
		if (this.activeUsername !== null) {
			const visible = this.refreshActiveEntity(now);
			if (visible) {
				// Líder atual ainda está no render: histerese impede troca prematura.
				return this.snapshot(now);
			}

			// Líder saiu do render: aguarda hysteresisMs antes de trocar.
			const missingSince = this.lastSeenAt ?? this.selectedAt;
			if (now - missingSince < this.hysteresisMs) {
				return this.snapshot(now);
			}

			// Passou a janela de histerese: confere uma última vez se o líder atual voltou ao render.
			const recovered = findPlayerEntity(this.bot, this.activeUsername);
			if (recovered) {
				this.activeEntity = recovered;
				this.lastSeenAt = now;
				this.retryCount = 0;
				this.lastRetryAt = null;
				this.nextRetryAt = null;
				return this.snapshot(now);
			}

			// Tenta trocar para outro líder visível.
			const candidate = this.findFirstVisibleLeader();
			if (candidate) {
				this.activateLeader(candidate.username, "leader_names", now, candidate.entity);
			} else {
				this.clearActiveLeader();
			}
			return this.snapshot(now);
		}

		// Nenhum líder ativo ainda: escolhe o primeiro LEADER_NAMES visível.
		const candidate = this.findFirstVisibleLeader();
		if (candidate) {
			this.activateLeader(candidate.username, "leader_names", now, candidate.entity);
		}

		return this.snapshot(now);
	}

	getLeader(now = this.now()): LeaderInfo | null {
		if (!this.activeUsername || !this.activeSource) return null;
		this.expireCombats(now);

		return {
			username: this.activeUsername,
			entity: this.activeEntity,
			inRender: this.activeEntity !== null,
			source: this.activeSource,
			underAttack: this.isLeaderUnderAttack(now),
			selectedAt: this.selectedAt,
			lastSeenAt: this.lastSeenAt,
			retryCount: this.retryCount,
			lastRetryAt: this.lastRetryAt,
			nextRetryAt: this.nextRetryAt,
		};
	}

	isLeaderUnderAttack(now = this.now()): boolean {
		if (!this.activeUsername || this.underAttackUntil === null) return false;
		if (now >= this.underAttackUntil) {
			this.underAttackUntil = null;
			return false;
		}
		return true;
	}

	getFocusTarget(now = this.now()): FocusTarget | null {
		if (!this.focusTarget) return null;
		if (now >= this.focusTarget.expiresAt || !isEntityAlive(this.focusTarget.entity)) {
			this.focusTarget = null;
			return null;
		}
		return this.focusTarget;
	}

	clearFocusTarget(): void {
		this.focusTarget = null;
	}

	private snapshot(now: number): LeaderSnapshot {
		return {
			leader: this.getLeader(now),
			leaderUnderAttack: this.isLeaderUnderAttack(now),
			focusTarget: this.getFocusTarget(now),
		};
	}

	private resolvePinnedTarget(): { username: string; source: LeaderSource } | null {
		if (this.explicitLeader) {
			return { username: this.explicitLeader, source: "explicit" };
		}
		if (this.followLeader) {
			return { username: this.followLeader, source: "follow_leader" };
		}
		return null;
	}

	private findFirstVisibleLeader(): { username: string; entity: LeaderEntity } | null {
		const selfLower = this.bot.username.toLowerCase();
		for (const name of this.leaderNames) {
			if (name.toLowerCase() === selfLower) continue;
			const entity = findPlayerEntity(this.bot, name);
			if (entity) {
				return { username: entity.username ?? name, entity };
			}
		}
		return null;
	}

	private activateLeader(
		username: string,
		source: LeaderSource,
		now: number,
		preResolvedEntity?: LeaderEntity,
	): void {
		const entity = preResolvedEntity ?? findPlayerEntity(this.bot, username);
		this.activeUsername = entity?.username ?? username;
		this.activeSource = source;
		this.activeEntity = entity;
		this.selectedAt = now;
		this.underAttackUntil = null;
		this.focusTarget = null;

		if (entity) {
			this.lastSeenAt = now;
			this.retryCount = 0;
			this.lastRetryAt = null;
			this.nextRetryAt = null;
		} else {
			this.lastSeenAt = null;
			this.retryCount = 0;
			this.lastRetryAt = now;
			this.nextRetryAt = now + this.retryIntervalMs;
		}
	}

	private clearActiveLeader(): void {
		this.activeUsername = null;
		this.activeSource = null;
		this.activeEntity = null;
		this.selectedAt = 0;
		this.lastSeenAt = null;
		this.retryCount = 0;
		this.lastRetryAt = null;
		this.nextRetryAt = null;
		this.underAttackUntil = null;
		this.focusTarget = null;
	}

	private refreshActiveEntity(now: number): boolean {
		if (!this.activeUsername) return false;

		if (this.activeEntity !== null) {
			const entity = findPlayerEntity(this.bot, this.activeUsername);
			if (entity) {
				this.activeEntity = entity;
				this.lastSeenAt = now;
				this.retryCount = 0;
				this.lastRetryAt = null;
				this.nextRetryAt = null;
				return true;
			}
			// Acabou de sair do render: agenda o próximo retry.
			this.activeEntity = null;
			this.lastRetryAt = now;
			this.nextRetryAt = now + this.retryIntervalMs;
			return false;
		}

		// Fora do render: respeita o intervalo de retry.
		if (this.nextRetryAt !== null && now < this.nextRetryAt) {
			return false;
		}

		this.retryCount += 1;
		this.lastRetryAt = now;
		const entity = findPlayerEntity(this.bot, this.activeUsername);
		if (entity) {
			this.activeEntity = entity;
			this.lastSeenAt = now;
			this.retryCount = 0;
			this.lastRetryAt = null;
			this.nextRetryAt = null;
			return true;
		}

		this.nextRetryAt = now + this.retryIntervalMs;
		return false;
	}

	private expireCombats(now: number): void {
		if (this.underAttackUntil !== null && now >= this.underAttackUntil) {
			this.underAttackUntil = null;
		}
		if (
			this.focusTarget &&
			(now >= this.focusTarget.expiresAt || !isEntityAlive(this.focusTarget.entity))
		) {
			this.focusTarget = null;
		}
	}

	private isLeaderEntity(entity: LeaderEntity | undefined): boolean {
		if (!entity || !this.activeUsername) return false;
		if (this.activeEntity && entity.id === this.activeEntity.id) return true;
		if (entity.username && entity.username.toLowerCase() === this.activeUsername.toLowerCase()) {
			return true;
		}
		return false;
	}

	private isSelfEntity(entity: LeaderEntity | undefined): boolean {
		if (!entity) return false;
		if (this.bot.entity && entity.id === this.bot.entity.id) return true;
		if (entity.username && entity.username.toLowerCase() === this.bot.username.toLowerCase()) {
			return true;
		}
		return false;
	}

	private handleEntityHurt(entity: LeaderEntity, source?: LeaderEntity): void {
		if (!this.activeUsername) return;
		const now = this.now();

		// Caso 1: líder sofreu dano (exceto autodano).
		if (this.isLeaderEntity(entity) && !this.isLeaderEntity(source)) {
			this.underAttackUntil = now + this.underAttackTtlMs;
			return;
		}

		// Caso 2: líder atacou outra entidade (source = leader).
		if (
			source &&
			this.isLeaderEntity(source) &&
			!this.isLeaderEntity(entity) &&
			!this.isSelfEntity(entity) &&
			isEntityAlive(entity)
		) {
			this.focusTarget = {
				entityId: entity.id,
				username: entity.username ?? null,
				entity,
				setAt: now,
				expiresAt: now + this.focusTtlMs,
			};
		}
	}
}
