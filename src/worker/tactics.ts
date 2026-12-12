/**
 * Integração tática de UM bot: percepção + líder + squad + assist + PvP + combo.
 *
 * O controller é opt-in (`AUTO_FOLLOW` / `AUTO_PVP`) e roda fora do caminho
 * crítico de conexão. A cada `tickEvery` physics ticks ele:
 *  1. atualiza líder/foco via `LeaderTracker` e percepção/dano via listeners;
 *  2. adapta o snapshot para o `AssistController` (`adaptPerceptionForAssist`)
 *     e usa `SquadCoordinator` para alvo/foco e slot de cerco;
 *  3. roda o `PvpBrain` (agressivo ou só com ameaça/foco) com um
 *     `ComboPlanner` alimentado pelo `ComboEngine` a cada physics tick;
 *  4. para o follow em combate/ASSIST e retoma no `IDLE`.
 *
 * O movimento em combate é delegado ao pathfinder (`moveTo`), mas o follow é
 * suspenso antes para os dois não disputarem `setControlState` (DEC-22).
 */

import { goals } from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";
import { adaptPerceptionForAssist } from "../behavior/assist-adapter.ts";
import {
	AssistController,
	type AssistDecision,
	type AssistState,
} from "../behavior/assist.ts";
import {
	SquadCoordinator,
	type CoordinateResult,
} from "../behavior/coordinator.ts";
import {
	createFollowBehavior,
	type FollowBehavior,
	type FollowEntity,
	type FollowOptions,
	type FollowState,
	type FollowTimers,
} from "../behavior/follow.ts";
import {
	attachPerceptionListeners,
	buildPerception,
	createPerceptionContext,
	type PerceptionContext,
	type PerceptionEntity,
	type PerceptionSnapshot,
} from "../behavior/perception.ts";
import type { AppConfig, AutoPvpMode } from "../core/config.ts";
import {
	createDefaultComboPlanner,
	createPvpBrain,
	DEFAULT_FORCED_TARGET_TTL_MS,
	type BrainBot,
	type BrainDecision,
	type BrainState,
	type ComboPlanner,
	type PvpBrain,
} from "../pvp/brain.ts";
import {
	ComboEngine,
	type ComboActions,
	type ComboPhase,
} from "../pvp/combo.ts";
import type { Vec3Like } from "../pvp/surround.ts";
import {
	LeaderTracker,
	type LeaderBot,
	type LeaderInfo,
	type LeaderSnapshot,
} from "./leader.ts";

/** `ASSIST` vem do AssistController; os demais estados vêm do PvpBrain. */
export type TacticalState = BrainState | "ASSIST";

export interface TacticsPathfinder {
	setGoal(goal: goals.Goal | null, dynamic?: boolean): void;
	isMoving?(): boolean;
	readonly movements?: { allowSprinting?: boolean };
}

/**
 * Visão estrutural do bot usada pelo controller. Um `Bot` real do mineflayer
 * com os plugins de pathfinder/custom-pvp satisfaz esta interface; os testes
 * passam um fake leve.
 */
export type TacticsBot = Omit<
	BrainBot,
	"on" | "removeListener" | "off"
> & {
	readonly entity: PerceptionEntity & { readonly position: Vec3 };
	readonly pathfinder: TacticsPathfinder;
	lookAt(point: Vec3, force?: boolean): Promise<void>;
};

export interface TacticsControllerOptions {
	/** Roda um tick tático a cada N physics ticks. Padrão: 2. */
	readonly tickEvery?: number;
	readonly now?: () => number;
	/** Timers injetáveis para o follow (testes usam um dublê). */
	readonly timers?: FollowTimers;
	readonly followOptions?: FollowOptions;
}

export interface TacticsComboSnapshot {
	readonly phase: ComboPhase;
	readonly attacks: number;
	readonly combo: number;
}

export interface TacticsSnapshot {
	readonly running: boolean;
	readonly mode: AutoPvpMode;
	readonly autoFollow: boolean;
	readonly autoPvp: boolean;
	readonly leader: string | null;
	readonly leaderUnderAttack: boolean;
	readonly brainState: BrainState | null;
	readonly tacticalState: TacticalState | null;
	readonly targetId: string | null;
	readonly focusTarget: string | null;
	readonly assistState: AssistState | null;
	readonly assistTargetId: string | null;
	readonly squadTargetId: string | null;
	readonly assignedSlot: Vec3Like | null;
	readonly combo: TacticsComboSnapshot | null;
	readonly follow: FollowState | null;
	readonly party: readonly string[];
}

interface PhysicsEmitter {
	on?(event: "physicsTick", listener: () => void): unknown;
	removeListener?(event: "physicsTick", listener: () => void): unknown;
}

interface FocusDirective {
	readonly id: string;
	readonly until: number;
	readonly source: "leader" | "assist" | "external" | "squad";
}

const DEFAULT_TICK_EVERY = 2;
const DEFAULT_PVP_RANGE = 12;

function uniqueNames(...groups: ReadonlyArray<readonly string[]>): string[] {
	const names = new Set<string>();
	for (const group of groups) {
		for (const name of group) {
			if (typeof name !== "string") continue;
			const trimmed = name.trim();
			if (trimmed) names.add(trimmed);
		}
	}
	return [...names];
}

function toPlain(point: { readonly x: number; readonly y: number; readonly z: number }): Vec3Like {
	return { x: point.x, y: point.y, z: point.z };
}

/**
 * Controla follow e PvP automáticos de um bot. `start()`/`stop()` são
 * idempotentes; `tick()` também é exposto para testes e replay determinístico.
 */
export class TacticsController {
	private readonly bot: TacticsBot;
	private readonly config: AppConfig;
	private readonly options: TacticsControllerOptions;
	private readonly now: () => number;
	private readonly brain: PvpBrain;
	private readonly leaderTracker: LeaderTracker;
	private readonly context: PerceptionContext;
	private readonly partyNames: readonly string[];
	private readonly tickEvery: number;

	private coordinator: SquadCoordinator;
	private readonly assistController: AssistController;
	private readonly comboEngine: ComboEngine;
	private readonly fallbackCombo: ComboPlanner;
	private readonly comboPlanner: ComboPlanner;

	private leader: string | null;
	private leaderInfo: LeaderInfo | null = null;
	private leaderEntityRef: FollowEntity | null = null;
	private externalFocus: { id: string; until: number } | null = null;
	private squadFocus: string | null = null;
	private regroupHold: { x: number; y: number; z: number; radius: number; until: number } | null =
		null;

	private running = false;
	private physicsTicks = 0;
	private brainEngaged = false;
	private decision: BrainDecision | null = null;
	private tacticalState: TacticalState | null = null;
	private assistDecision: AssistDecision | null = null;
	private squadTargetId: string | null = null;
	private assignedSlot: Vec3Like | null = null;
	private snapshotCache: PerceptionSnapshot | null = null;
	private lastSnapshot: PerceptionSnapshot | null = null;

	private comboActions: ComboActions | null = null;
	private comboActionTargetId: string | null = null;
	private comboPendingAttack: ComboActions | null = null;
	private comboPendingTargetId: string | null = null;
	private engineTicked = false;

	private follow: FollowBehavior | null = null;
	private followEntity: FollowEntity | null = null;
	private detachPerception: (() => void) | null = null;
	private detachPhysics: (() => void) | null = null;

	constructor(bot: TacticsBot, config: AppConfig, options: TacticsControllerOptions = {}) {
		this.bot = bot;
		this.config = config;
		this.options = options;
		this.now = options.now ?? Date.now;
		this.tickEvery = Math.max(1, Math.trunc(options.tickEvery ?? DEFAULT_TICK_EVERY));

		this.partyNames = uniqueNames(config.squadNames, config.leaderNames);
		this.leaderTracker = new LeaderTracker(bot as unknown as LeaderBot, {
			followLeader: config.followLeader,
			leaderNames: config.leaderNames,
			now: this.now,
			autoAttach: false,
		});

		const initial = this.leaderTracker.update(this.now());
		this.leaderInfo = initial.leader;
		this.leader = initial.leader?.entity?.username ?? initial.leader?.username ?? null;
		this.leaderEntityRef = initial.leader?.entity
			? (initial.leader.entity as unknown as FollowEntity)
			: null;

		this.context = createPerceptionContext({
			leaderUsername: this.leader ?? undefined,
			partyUsernames: this.partyNames,
			now: options.now,
		});

		this.coordinator = this.createCoordinator();
		this.assistController = new AssistController({
			maxEngageDistance: this.pvpRange(),
			maxAssistDistance: Math.max(24, this.pvpRange() * 2),
		});
		this.comboEngine = new ComboEngine({
			// Com plugin, W-tap/crit/strafe são do custom-pvp; sem plugin o
			// engine pilota crit/sprint/jump (attackMode fallback).
			hitStyle: this.bot.swordpvp ? "tap" : "auto",
		});
		this.fallbackCombo = createDefaultComboPlanner();
		this.comboPlanner = { plan: (context) => this.planCombo(context) };

		this.brain = createPvpBrain(bot, {
			perception: () => this.snapshotCache ?? buildPerception(this.bot, this.context),
			combo: this.comboPlanner,
			engageRange: 3.2,
			attackRange: 3.0,
			retreatHealth: 8,
			selectorConfig: { maxDistance: this.pvpRange() },
			pingMs: this.selfPing(),
			now: options.now,
			moveTo: (position) => this.moveTo(position),
		});
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.physicsTicks = 0;

		this.leaderTracker.attach();

		if (!this.detachPerception) {
			this.detachPerception = attachPerceptionListeners(this.bot, this.context);
		}

		if (!this.detachPhysics) {
			const emitter = this.bot as unknown as PhysicsEmitter;
			const listener = this.handlePhysicsTick;
			emitter.on?.("physicsTick", listener);
			this.detachPhysics = () => emitter.removeListener?.("physicsTick", listener);
		}
	}

	stop(): void {
		this.running = false;
		this.physicsTicks = 0;

		this.detachPhysics?.();
		this.detachPhysics = null;

		this.detachPerception?.();
		this.detachPerception = null;

		this.leaderTracker.detach();
		this.dropFollow();

		if (this.brainEngaged) this.stopPlugin();
		this.brain.reset();
		this.assistController.reset();
		this.comboEngine.reset();
		this.comboActions = null;
		this.comboActionTargetId = null;
		this.comboPendingAttack = null;
		this.comboPendingTargetId = null;
		this.engineTicked = false;

		this.brainEngaged = false;
		this.decision = null;
		this.tacticalState = null;
		this.assistDecision = null;
		this.squadTargetId = null;
		this.assignedSlot = null;
		this.snapshotCache = null;
		this.lastSnapshot = null;
		this.externalFocus = null;
		this.squadFocus = null;
		this.regroupHold = null;
	}

	/** Troca o líder em tempo de execução (o follow é recriado no próximo tick). */
	setLeader(username: string | null): void {
		this.regroupHold = null;
		this.leaderTracker.setLeader(username);
		this.syncLeader(this.leaderTracker.update(this.now()));
		this.dropFollow();
		if (this.running && !this.isEngaged()) this.resumeFollow();
	}

	/** Foco externo (comando/coordenador); no modo retaliate basta para engajar. */
	setFocusTarget(target: string | null, ttlMs?: number): void {
		const trimmed = target?.trim();
		if (!trimmed) {
			this.externalFocus = null;
			this.brain.setForcedTarget(null);
			return;
		}

		const ttl =
			ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
				? ttlMs
				: DEFAULT_FORCED_TARGET_TTL_MS;
		this.regroupHold = null;
		this.externalFocus = { id: trimmed, until: this.now() + ttl };
		this.brain.setForcedTarget(trimmed, ttl);
	}

	/**
	 * Alvo de squad vindo de `SET_SQUAD_TARGET`. Persiste até ser limpo
	 * (`null`), mas perde para foco do líder/assist/ATTACK externo.
	 */
	setSquadTarget(targetId: string | null): void {
		const trimmed = targetId?.trim();
		this.squadFocus = trimmed ? trimmed : null;
		if (!trimmed) {
			if (
				this.externalFocus === null &&
				this.leaderTracker.getFocusTarget(this.now()) === null &&
				this.assistDecision?.state !== "ASSIST"
			) {
				this.brain.setForcedTarget(null);
			}
			return;
		}
		this.regroupHold = null;
	}

	/**
	 * Regroup alinhado ao contrato do Hive: posição de rally explícita ou
	 * líder (com `radius` de aceitação). Cancela o combate e segura o follow
	 * enquanto o bot vai ao ponto.
	 */
	regroup(options: {
		position?: { x: number; y: number; z: number } | null;
		leaderId?: string | null;
		radius?: number;
	} = {}): void {
		const leaderId = options.leaderId?.trim();
		if (leaderId) this.setLeader(leaderId);

		this.disengage();

		let position = options.position ?? null;
		// Com AUTO_FOLLOW o follow dinâmico já leva ao líder; o hold só é
		// necessário para posição explícita ou quando o follow está desligado.
		if (!position && !this.config.autoFollow) {
			const entity = this.leaderEntity();
			if (entity) {
				const pos = entity.position;
				position = { x: pos.x, y: pos.y, z: pos.z };
			}
		}

		const radius =
			options.radius !== undefined && Number.isFinite(options.radius) && options.radius > 0
				? options.radius
				: 2;
		if (!position) {
			this.resumeFollow();
			return;
		}

		this.dropFollow();
		this.regroupHold = {
			x: position.x,
			y: position.y,
			z: position.z,
			radius,
			until: this.now() + 15_000,
		};
		this.applyRegroupHold();
	}

	/** Slot de cerco atribuído pelo coordenador. */
	setAssignedSlot(
		position: { x: number; y: number; z: number } | null,
		ttlMs?: number,
		targetId?: string | null,
	): void {
		this.brain.setAssignedSlot(position, ttlMs, targetId);
	}

	/** Sai do combate e volta ao follow (usado por REGROUP/STOP parcial). */
	disengage(): void {
		if (this.brainEngaged) this.stopPlugin();
		this.brain.reset();
		this.assistController.reset();
		this.brainEngaged = false;
		this.decision = null;
		this.tacticalState = null;
		this.assistDecision = null;
		this.externalFocus = null;
		this.squadFocus = null;
		this.comboPendingAttack = null;
		this.squadTargetId = null;
		this.assignedSlot = null;
		this.brain.setAssignedSlot(null);
		this.coordinator = this.createCoordinator();
		this.resumeFollow();
	}

	snapshot(): TacticsSnapshot {
		const combo = this.comboEngine.getState();
		return {
			running: this.running,
			mode: this.config.autoPvpMode,
			autoFollow: this.config.autoFollow,
			autoPvp: this.config.autoPvp,
			leader: this.leader,
			leaderUnderAttack: this.leaderInfo?.underAttack ?? false,
			brainState: this.decision?.state ?? null,
			tacticalState: this.tacticalState,
			targetId: this.decision?.targetId ?? null,
			focusTarget: this.activeFocusTarget(),
			assistState: this.assistDecision?.state ?? null,
			assistTargetId: this.assistDecision?.targetId ?? null,
			squadTargetId: this.squadTargetId,
			assignedSlot: this.assignedSlot,
			combo: { phase: combo.phase, attacks: combo.attacks, combo: combo.combo },
			follow: this.follow?.getState() ?? null,
			party: this.partyNames,
		};
	}

	/** Executa um tick tático imediatamente (usado em testes/replay). */
	tick(): TacticsSnapshot {
		if (this.running) this.runTick();
		return this.snapshot();
	}

	private readonly handlePhysicsTick = (): void => {
		if (!this.running) return;

		// ComboEngine roda a cada physics tick (50 ms); o cérebro a cada N.
		this.stepCombo();
		if (this.comboActionTargetId !== null) {
			this.applyFallbackComboControls(this.comboActions);
		}

		this.physicsTicks += 1;
		if (this.physicsTicks < this.tickEvery) return;

		this.physicsTicks = 0;
		this.runTick();
	};

	private runTick(): void {
		const now = this.now();
		this.syncLeader(this.leaderTracker.update(now));

		if (this.applyRegroupHold()) return;

		if (!this.config.autoPvp) {
			this.releaseCombat();
			this.resumeFollow();
			return;
		}

		const snapshot = buildPerception(this.bot, this.context);
		this.lastSnapshot = snapshot;
		this.snapshotCache = snapshot;

		try {
			try {
				const adapted = adaptPerceptionForAssist(snapshot, {
					leaderId: this.leader,
					partyIds: this.partyNames,
				});
				this.assistDecision = this.assistController.update(adapted);
			} catch {
				// Snapshot inválido (RangeError/NaN) não pode derrubar o
				// handler de physicsTick; o assist fica neutro neste tick.
				this.assistDecision = null;
			}

			let focus = this.resolveFocus(now);
			const engaging =
				this.config.autoPvpMode === "aggressive" ||
				snapshot.attackers.length > 0 ||
				focus !== null;

			const squadTarget = this.updateCoordinator(
				snapshot,
				focus?.id ?? null,
				engaging,
			);
			if (!focus && engaging && squadTarget) {
				focus = { id: squadTarget.id, until: now + 500, source: "squad" };
			}

			if (focus) {
				this.brain.setForcedTarget(focus.id, Math.max(1, focus.until - now));
			} else {
				this.brain.setForcedTarget(null);
			}

			const shouldRun =
				this.config.autoPvpMode === "aggressive" ||
				snapshot.attackers.length > 0 ||
				focus !== null;

			if (!shouldRun) {
				this.releaseCombat();
				this.resumeFollow();
				return;
			}

			const followWasActive = this.follow?.isActive() ?? false;
			const decision = this.brain.update();
			this.decision = decision;

			const assistCombat = this.assistDecision?.state === "ASSIST";
			this.brainEngaged =
				(decision.state !== "IDLE" && decision.state !== "DEAD") || assistCombat;
			this.tacticalState = assistCombat ? "ASSIST" : decision.state;

			// Sem plugin, o engine pilota sprint/jump em qualquer estado
			// (aproximação, cerco e prep de crit), não só no hit.
			if (!this.hasComboPlugin() && decision.combo) {
				this.applyFallbackComboControls(decision.combo);
			}

			if (decision.state === "IDLE" && !assistCombat) {
				this.resumeFollow();
				return;
			}

			if (followWasActive) {
				this.follow?.stop();
				if (decision.desiredPosition) this.moveTo(decision.desiredPosition);
			}
		} finally {
			this.snapshotCache = null;
		}
	}

	private releaseCombat(): void {
		if (this.brainEngaged) {
			this.stopPlugin();
			this.brain.reset();
			this.brainEngaged = false;
			this.decision = null;
			this.tacticalState = null;
		}
	}

	private applyRegroupHold(): boolean {
		const hold = this.regroupHold;
		if (!hold) return false;
		if (!this.bot.entity) {
			this.regroupHold = null;
			return false;
		}

		const position = this.bot.entity.position;
		const distance = Math.hypot(position.x - hold.x, position.z - hold.z);
		if (this.now() >= hold.until || distance <= hold.radius + 0.75) {
			this.regroupHold = null;
			return false;
		}

		try {
			this.bot.pathfinder.setGoal(
				new goals.GoalNear(hold.x, hold.y, hold.z, hold.radius),
				true,
			);
		} catch {
			// best-effort, como no combate
		}
		return true;
	}

	private resolveFocus(now: number): FocusDirective | null {
		const leaderFocus = this.leaderTracker.getFocusTarget(now);
		if (leaderFocus) {
			return {
				id: leaderFocus.username ?? String(leaderFocus.entityId),
				until: leaderFocus.expiresAt,
				source: "leader",
			};
		}

		const assist = this.assistDecision;
		if (assist && assist.state !== "IDLE" && assist.targetId) {
			return { id: assist.targetId, until: now + 1_000, source: "assist" };
		}

		if (this.externalFocus && now < this.externalFocus.until) {
			return { id: this.externalFocus.id, until: this.externalFocus.until, source: "external" };
		}

		if (this.squadFocus) {
			return { id: this.squadFocus, until: now + 1_000, source: "squad" };
		}

		return null;
	}

	private updateCoordinator(
		snapshot: PerceptionSnapshot,
		focusId: string | null,
		engaging: boolean,
	): { id: string } | null {
		if (!engaging) {
			this.squadTargetId = null;
			this.assignedSlot = null;
			this.brain.setAssignedSlot(null);
			return null;
		}

		const preferred =
			focusId === null ? undefined : this.usernameForId(focusId, snapshot);
		let result: CoordinateResult;
		try {
			result = this.coordinator.update(snapshot, {
				preferredTargetId: preferred,
				dropTargetIfMissing: true,
				memberPositions: this.memberPositions(snapshot),
			});
		} catch {
			return null;
		}

		const target = result.desiredTarget;
		this.squadTargetId = target?.id ?? null;

		const slot = result.slotFor(this.bot.username);
		this.assignedSlot = slot ? toPlain(slot.approach.position) : null;
		if (slot && target) {
			this.brain.setAssignedSlot(slot.approach.position, 500, target.id);
		} else {
			this.brain.setAssignedSlot(null);
		}

		return target ? { id: target.id } : null;
	}

	private usernameForId(id: string, snapshot: PerceptionSnapshot): string {
		const player = snapshot.nearbyPlayers.find(
			(entry) => String(entry.entityId) === id || entry.username === id,
		);
		return player?.username ?? id;
	}

	private memberPositions(snapshot: PerceptionSnapshot): Record<string, Vec3Like> {
		const positions: Record<string, Vec3Like> = {
			[snapshot.self.username]: toPlain(snapshot.self.position),
		};
		if (snapshot.leader) {
			positions[snapshot.leader.username] = toPlain(snapshot.leader.position);
		}
		for (const member of snapshot.party) {
			if (member.player) positions[member.username] = toPlain(member.player.position);
		}
		return positions;
	}

	private syncLeader(snapshot: LeaderSnapshot): void {
		const info = snapshot.leader;
		// Se o líder está no render, usa o username real da entity (respeita
		// maiúsculas/minúsculas do servidor); senão mantém o nome configurado.
		const name = info?.entity?.username ?? info?.username ?? null;
		this.leaderInfo = info;
		this.leaderEntityRef = info?.entity
			? (info.entity as unknown as FollowEntity)
			: null;

		if (name === this.leader) return;

		this.leader = name;
		this.context.leaderUsername = name ?? undefined;
		this.coordinator = this.createCoordinator();
		this.dropFollow();
	}

	private createCoordinator(): SquadCoordinator {
		const self =
			typeof this.bot.username === "string" && this.bot.username.trim().length > 0
				? this.bot.username
				: "self";
		const leaderNames = this.leader ? [this.leader] : [];
		const memberIds = uniqueNames(
			this.config.squadNames,
			this.config.leaderNames,
			leaderNames,
			[self],
		);
		const leaderId =
			this.leader && memberIds.includes(this.leader)
				? this.leader
				: (memberIds[0] ?? self);

		return new SquadCoordinator(
			{
				id: self,
				leaderId,
				memberIds,
				siegeRadius: 3,
			},
			{ maxAttackersPerTarget: 3 },
		);
	}

	private activeFocusTarget(): string | null {
		const forced = this.brain.getState();
		return forced.forcedTargetActive ? forced.forcedTargetId : null;
	}

	private isEngaged(): boolean {
		return this.brainEngaged || (this.decision !== null && this.decision.state !== "IDLE");
	}

	private pvpRange(): number {
		return Number.isFinite(this.config.pvpRange) && this.config.pvpRange > 0
			? this.config.pvpRange
			: DEFAULT_PVP_RANGE;
	}

	private selfPing(): number {
		const ping = this.bot.players[this.bot.username]?.ping;
		return typeof ping === "number" && Number.isFinite(ping) ? Math.max(0, ping) : 0;
	}

	private leaderEntity(): FollowEntity | null {
		if (this.leaderEntityRef) return this.leaderEntityRef;

		const username = this.leader;
		if (!username) return null;
		const direct = this.bot.players[username]?.entity;
		if (direct) return direct as unknown as FollowEntity;

		const lower = username.toLowerCase();
		for (const player of Object.values(this.bot.players)) {
			if (!player) continue;
			if (player.username.toLowerCase() === lower && player.entity) {
				return player.entity as unknown as FollowEntity;
			}
		}
		return null;
	}

	private teammates(): readonly FollowEntity[] {
		const leader = this.leader;
		const entities: FollowEntity[] = [];
		for (const username of this.partyNames) {
			if (username === this.bot.username || username === leader) continue;
			const entity = this.bot.players[username]?.entity;
			if (entity) entities.push(entity as unknown as FollowEntity);
		}
		return entities;
	}

	private ensureFollow(): void {
		if (!this.config.autoFollow) return;

		// O líder não segue a si mesmo; ele só coordena.
		if (!this.leader || this.leader === this.bot.username) {
			this.dropFollow();
			return;
		}

		const entity = this.leaderEntity();
		if (!entity) {
			this.dropFollow();
			return;
		}
		if (this.follow && this.followEntity === entity) return;

		const formation = this.formation();
		this.dropFollow();
		this.followEntity = entity;
		this.follow = createFollowBehavior({
			bot: this.bot,
			leader: entity,
			// Slot/count dinâmicos: cada bot ocupa um lugar próprio no anel.
			slot: () => formation.slot,
			count: () => formation.count,
			teammates: () => this.teammates(),
			options: this.options.followOptions,
			timers: this.options.timers,
			now: this.options.now,
		});
	}

	/**
	 * Slot determinístico a partir de `SQUAD_NAMES`: ordena os seguidores
	 * (squad menos o líder) e usa o índice do próprio username. Sem a lista,
	 * vira um único seguidor (comportamento antigo).
	 */
	private formation(): { slot: number; count: number } {
		const members = uniqueNames(this.config.squadNames).filter(
			(name) => name !== this.leader,
		);
		if (this.bot.username !== this.leader && !members.includes(this.bot.username)) {
			members.push(this.bot.username);
		}
		members.sort((a, b) => a.localeCompare(b));

		const count = Math.max(1, members.length);
		const index = members.indexOf(this.bot.username);
		return { slot: index >= 0 ? index : 0, count };
	}

	private resumeFollow(): void {
		if (!this.config.autoFollow) return;
		this.ensureFollow();
		this.follow?.start();
	}

	private dropFollow(): void {
		this.follow?.stop();
		this.follow = null;
		this.followEntity = null;
	}

	private moveTo(position: Vec3Like): void {
		try {
			this.bot.pathfinder.setGoal(
				new goals.GoalNear(position.x, position.y, position.z, 1),
				true,
			);
		} catch {
			// Movimento é best-effort; combate não pode quebrar por pathfinding.
		}
	}

	private hasComboPlugin(): boolean {
		const plugin = this.bot.swordpvp;
		return Boolean(
			plugin &&
				typeof plugin.attack === "function" &&
				typeof plugin.stop === "function",
		);
	}

	private applyFallbackComboControls(actions: {
		readonly sprint: boolean;
		readonly jump: boolean;
	} | null): void {
		if (this.hasComboPlugin() || !actions) return;
		this.bot.setControlState?.("sprint", actions.sprint);
		this.bot.setControlState?.("jump", actions.jump);
	}

	private stopPlugin(): void {
		try {
			this.bot.swordpvp?.stop();
		} catch {
			// plugin já pode estar desligado
		}
	}

	// -----------------------------------------------------------------------
	// ComboEngine → ComboPlanner
	// -----------------------------------------------------------------------

	private stepCombo(): void {
		const targetId = this.decision?.targetId ?? null;
		const snapshot = this.lastSnapshot;

		let target: { position: Vec3Like; health?: number; hasLineOfSight?: boolean } | null = null;
		if (targetId) {
			const player = snapshot?.nearbyPlayers.find(
				(entry) => String(entry.entityId) === targetId || entry.username === targetId,
			);
			const entity = this.bot.entities?.[targetId];
			const position = player?.position ?? entity?.position;
			if (position) {
				target = {
					position,
					health: entity?.health,
					hasLineOfSight: player?.hasLineOfSight,
				};
			}
		}

		const self = this.bot.entity as unknown as {
			position: Vec3;
			velocity?: Vec3Like;
			onGround?: boolean;
			inWater?: boolean;
			onLadder?: boolean;
		};

		let actions: ComboActions;
		try {
			actions = this.comboEngine.tick({
				self: {
					position: self.position,
					velocity: self.velocity ?? { x: 0, y: 0, z: 0 },
					onGround: self.onGround ?? true,
					inWater: self.inWater,
					onLadder: self.onLadder,
				},
				target,
			});
		} catch {
			return;
		}

		this.engineTicked = true;
		this.comboActions = actions;
		this.comboActionTargetId = target ? targetId : null;

		if (actions.attack && targetId) {
			this.comboPendingAttack = actions;
			this.comboPendingTargetId = targetId;
		} else if (this.comboPendingTargetId !== targetId) {
			this.comboPendingAttack = null;
			this.comboPendingTargetId = null;
		}
	}

	private planCombo(context: Parameters<ComboPlanner["plan"]>[0]): ReturnType<ComboPlanner["plan"]> {
		const fallback = this.fallbackCombo.plan(context);
		if (!this.engineTicked) return fallback;

		if (this.comboPendingTargetId === context.targetId && this.comboPendingAttack) {
			if (!context.inAttackRange) {
				return { attack: false, sprint: fallback.sprint, jump: false, reason: "combo_out_of_range" };
			}
			const pending = this.comboPendingAttack;
			this.comboPendingAttack = null;
			this.comboPendingTargetId = null;
			return {
				attack: true,
				sprint: pending.sprint,
				jump: pending.jump,
				reason: "combo_hit",
			};
		}

		const actions =
			this.comboActionTargetId === context.targetId ? this.comboActions : null;
		return {
			attack: false,
			sprint: actions?.sprint ?? fallback.sprint,
			jump: actions?.jump ?? false,
			reason: actions?.phase ?? "combo_wait",
		};
	}
}

/** Conveniência: cria e já inicia o controller. */
export function createTacticsController(
	bot: TacticsBot,
	config: AppConfig,
	options: TacticsControllerOptions = {},
): TacticsController {
	const controller = new TacticsController(bot, config, options);
	controller.start();
	return controller;
}
