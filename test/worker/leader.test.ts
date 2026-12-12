import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import {
	type LeaderBot,
	type LeaderEntity,
	type LeaderPlayer,
	LeaderTracker,
} from "../../src/worker/leader";

type _BotAssignableToLeaderBot = Bot extends LeaderBot ? true : never;
const _assertBotCompatible: _BotAssignableToLeaderBot = true;
void _assertBotCompatible;

class FakeBot extends EventEmitter implements LeaderBot {
	username: string;
	entity: LeaderEntity | null;
	players: Record<string, LeaderPlayer | undefined>;
	entities: Record<string, LeaderEntity | undefined>;

	constructor(overrides: Partial<LeaderBot> = {}) {
		super();
		this.username = overrides.username ?? "Bot01";
		this.entity = overrides.entity ?? {
			id: 1,
			username: this.username,
			position: { x: 0, y: 64, z: 0 },
		};
		this.players = overrides.players ?? {};
		this.entities = overrides.entities ?? {};
	}
}

function makeEntity(id: number, username: string, overrides: Partial<LeaderEntity> = {}): LeaderEntity {
	return {
		id,
		username,
		position: overrides.position ?? { x: 10, y: 64, z: 10 },
		health: overrides.health,
		isValid: overrides.isValid,
	};
}

function addPlayer(bot: FakeBot, id: number, username: string, overrides: Partial<LeaderEntity> = {}): LeaderEntity {
	const entity = makeEntity(id, username, overrides);
	bot.players[username] = { username, entity };
	bot.entities[String(id)] = entity;
	return entity;
}

function removePlayerFromRender(bot: FakeBot, username: string): void {
	const existing = bot.players[username];
	if (existing?.entity) {
		delete bot.entities[String(existing.entity.id)];
	}
	bot.players[username] = { username, entity: null };
}

const originalFollowLeader = process.env["FOLLOW_LEADER"];
const originalLeaderNames = process.env["LEADER_NAMES"];

afterEach(() => {
	if (originalFollowLeader === undefined) {
		delete process.env["FOLLOW_LEADER"];
	} else {
		process.env["FOLLOW_LEADER"] = originalFollowLeader;
	}
	if (originalLeaderNames === undefined) {
		delete process.env["LEADER_NAMES"];
	} else {
		process.env["LEADER_NAMES"] = originalLeaderNames;
	}
});

describe("LeaderTracker", () => {
	describe("resolução de líder", () => {
		it("prioriza FOLLOW_LEADER sobre LEADER_NAMES mesmo fora do render", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Alice");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Boss",
				leaderNames: ["Alice", "Bob"],
				now: () => now,
			});

			const snap = tracker.update();
			expect(snap.leader).not.toBeNull();
			expect(snap.leader?.username).toBe("Boss");
			expect(snap.leader?.source).toBe("follow_leader");
			expect(snap.leader?.inRender).toBe(false);
			expect(snap.leader?.entity).toBeNull();
		});

		it("lê FOLLOW_LEADER e LEADER_NAMES do ambiente quando não passados nas opções", () => {
			process.env["FOLLOW_LEADER"] = "";
			process.env["LEADER_NAMES"] = "Bot01, Alice, Bob";

			const bot = new FakeBot({ username: "Bot01" });
			addPlayer(bot, 1, "Bot01");
			addPlayer(bot, 3, "Bob");

			const tracker = new LeaderTracker(bot, { now: () => 1000 });
			const snap = tracker.update();

			expect(snap.leader?.username).toBe("Bob");
			expect(snap.leader?.source).toBe("leader_names");
			expect(snap.leader?.inRender).toBe(true);
		});

		it("escolhe o primeiro LEADER_NAMES visível quando FOLLOW_LEADER não está definido", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Bob");
			addPlayer(bot, 3, "Charlie");

			const tracker = new LeaderTracker(bot, {
				leaderNames: ["Alice", "Bob", "Charlie"],
				now: () => 1000,
			});

			const snap = tracker.update();
			expect(snap.leader?.username).toBe("Bob");
			expect(snap.leader?.entity?.id).toBe(2);
			expect(snap.leader?.inRender).toBe(true);
		});

		it("retorna null quando nenhum líder está configurado ou visível", () => {
			const bot = new FakeBot();
			const tracker = new LeaderTracker(bot, {
				leaderNames: ["Alice", "Bob"],
				now: () => 1000,
			});

			const snap = tracker.update();
			expect(snap.leader).toBeNull();
			expect(tracker.getLeader()).toBeNull();
		});
	});

	describe("histerese", () => {
		it("não troca de líder enquanto o líder atual permanecer no render", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Bob");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				leaderNames: ["Alice", "Bob"],
				hysteresisMs: 5000,
				now: () => now,
			});

			expect(tracker.update().leader?.username).toBe("Bob");

			// Alice (prioridade maior) entra no render depois
			addPlayer(bot, 3, "Alice");
			now += 10_000;

			const snap = tracker.update();
			expect(snap.leader?.username).toBe("Bob");
			expect(snap.leader?.inRender).toBe(true);
		});

		it("mantém o líder atual durante a janela de histerese ao sair do render e recupera se voltar", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Bob");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				leaderNames: ["Alice", "Bob"],
				hysteresisMs: 5000,
				retryIntervalMs: 1000,
				now: () => now,
			});

			expect(tracker.update().leader?.username).toBe("Bob");
			addPlayer(bot, 3, "Alice");

			// Bob sai do render em t=2000
			now = 2000;
			removePlayerFromRender(bot, "Bob");
			let snap = tracker.update();
			expect(snap.leader?.username).toBe("Bob");
			expect(snap.leader?.inRender).toBe(false);

			// Ainda dentro da janela de histerese (lastSeenAt=1000, hysteresisMs=5000)
			now = 4000;
			snap = tracker.update();
			expect(snap.leader?.username).toBe("Bob");

			// Bob volta ao render antes de vencer a histerese (e no próximo ciclo de retry)
			addPlayer(bot, 2, "Bob");
			now = 5000;
			snap = tracker.update();
			expect(snap.leader?.username).toBe("Bob");
			expect(snap.leader?.inRender).toBe(true);
		});

		it("troca para outro líder visível após expirar a histerese", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Bob");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				leaderNames: ["Alice", "Bob"],
				hysteresisMs: 5000,
				retryIntervalMs: 1000,
				now: () => now,
			});

			expect(tracker.update().leader?.username).toBe("Bob");
			addPlayer(bot, 3, "Alice");

			removePlayerFromRender(bot, "Bob");
			now = 2000;
			expect(tracker.update().leader?.username).toBe("Bob");

			// lastSeenAt foi 1000 -> em 6000 completa 5000ms fora do render
			now = 6000;
			const snap = tracker.update();
			expect(snap.leader?.username).toBe("Alice");
			expect(snap.leader?.inRender).toBe(true);
		});
	});

	describe("retry quando líder não está no render", () => {
		it("respeita retryIntervalMs e localiza o líder quando entra no render", () => {
			const bot = new FakeBot();

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Boss",
				retryIntervalMs: 1000,
				now: () => now,
			});

			// Ativação inicial em t=1000 agenda próximo retry para t=2000
			let snap = tracker.update();
			expect(snap.leader?.username).toBe("Boss");
			expect(snap.leader?.inRender).toBe(false);
			expect(snap.leader?.retryCount).toBe(0);
			expect(snap.leader?.nextRetryAt).toBe(2000);

			// Antes do intervalo, não incrementa retryCount
			now = 1500;
			snap = tracker.update();
			expect(snap.leader?.retryCount).toBe(0);

			// Em t=2000, executa 1o retry (ainda fora do render)
			now = 2000;
			snap = tracker.update();
			expect(snap.leader?.retryCount).toBe(1);
			expect(snap.leader?.lastRetryAt).toBe(2000);
			expect(snap.leader?.nextRetryAt).toBe(3000);

			// Boss entra no render em t=2500, mas só é reavaliado no retry de t=3000
			addPlayer(bot, 9, "Boss");
			now = 2500;
			expect(tracker.update().leader?.inRender).toBe(false);

			now = 3000;
			snap = tracker.update();
			expect(snap.leader?.inRender).toBe(true);
			expect(snap.leader?.entity?.id).toBe(9);
			expect(snap.leader?.retryCount).toBe(0);
			expect(snap.leader?.nextRetryAt).toBeNull();
		});
	});

	describe("setLeader", () => {
		it("sobrescreve resolução automática e permite limpar com null", () => {
			const bot = new FakeBot();
			addPlayer(bot, 2, "Alice");
			addPlayer(bot, 3, "CustomBoss");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Alice",
				now: () => now,
			});

			expect(tracker.update().leader?.username).toBe("Alice");

			tracker.setLeader("CustomBoss");
			let leader = tracker.getLeader();
			expect(leader?.username).toBe("CustomBoss");
			expect(leader?.source).toBe("explicit");
			expect(leader?.inRender).toBe(true);

			tracker.setLeader(null);
			leader = tracker.getLeader();
			expect(leader?.username).toBe("Alice");
			expect(leader?.source).toBe("follow_leader");
		});
	});

	describe("leaderUnderAttack e focusTarget via entityHurt", () => {
		it("marca leaderUnderAttack quando o líder sofre dano e expira após TTL", () => {
			const bot = new FakeBot();
			const leaderEntity = addPlayer(bot, 2, "Alice");
			const attacker = addPlayer(bot, 5, "Enemy1");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Alice",
				underAttackTtlMs: 5000,
				now: () => now,
			});
			tracker.update();

			// Autodano não deve disparar
			bot.emit("entityHurt", leaderEntity, leaderEntity);
			expect(tracker.isLeaderUnderAttack()).toBe(false);

			// Ataque real no líder
			now = 2000;
			bot.emit("entityHurt", leaderEntity, attacker);
			expect(tracker.isLeaderUnderAttack()).toBe(true);
			expect(tracker.getLeader()?.underAttack).toBe(true);
			expect(tracker.update(2000).leaderUnderAttack).toBe(true);

			// Ainda ativo antes do TTL
			now = 6999;
			expect(tracker.isLeaderUnderAttack()).toBe(true);

			// Expirado no limite do TTL
			now = 7000;
			expect(tracker.isLeaderUnderAttack()).toBe(false);
			expect(tracker.getLeader()?.underAttack).toBe(false);
		});

		it("define focusTarget quando o líder ataca (source = leader) e expira após TTL ou morte", () => {
			const bot = new FakeBot();
			const leaderEntity = addPlayer(bot, 2, "Alice");
			const victim = addPlayer(bot, 7, "Enemy2", { health: 20 });

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Alice",
				focusTtlMs: 8000,
				now: () => now,
			});
			tracker.update();

			// Líder atacando o próprio bot não vira focusTarget
			bot.emit("entityHurt", bot.entity, leaderEntity);
			expect(tracker.getFocusTarget()).toBeNull();

			// Líder ataca Enemy2
			now = 2000;
			bot.emit("entityHurt", victim, leaderEntity);

			const focus = tracker.getFocusTarget();
			expect(focus).not.toBeNull();
			expect(focus?.entityId).toBe(7);
			expect(focus?.username).toBe("Enemy2");
			expect(focus?.setAt).toBe(2000);
			expect(focus?.expiresAt).toBe(10_000);

			// Ainda válido antes do TTL
			now = 9999;
			expect(tracker.getFocusTarget()?.entityId).toBe(7);

			// Expirado no TTL
			now = 10_000;
			expect(tracker.getFocusTarget()).toBeNull();

			// Novo ataque e morte do alvo limpam o focusTarget
			now = 11_000;
			bot.emit("entityHurt", victim, leaderEntity);
			expect(tracker.getFocusTarget()?.entityId).toBe(7);
			victim.health = 0;
			expect(tracker.getFocusTarget()).toBeNull();
		});

		it("limpa estado de combate ao trocar de líder e remove listener no detach()", () => {
			const bot = new FakeBot();
			const alice = addPlayer(bot, 2, "Alice");
			const bob = addPlayer(bot, 3, "Bob");
			const enemy = addPlayer(bot, 8, "Enemy3");

			let now = 1000;
			const tracker = new LeaderTracker(bot, {
				followLeader: "Alice",
				now: () => now,
			});
			tracker.update();

			bot.emit("entityHurt", alice, enemy);
			bot.emit("entityHurt", enemy, alice);
			expect(tracker.isLeaderUnderAttack()).toBe(true);
			expect(tracker.getFocusTarget()?.entityId).toBe(8);

			// Troca explícita limpa estado anterior
			tracker.setLeader("Bob");
			expect(tracker.isLeaderUnderAttack()).toBe(false);
			expect(tracker.getFocusTarget()).toBeNull();

			// Após detach(), eventos não afetam mais o tracker
			tracker.detach();
			bot.emit("entityHurt", bob, enemy);
			bot.emit("entityHurt", enemy, bob);
			expect(tracker.isLeaderUnderAttack()).toBe(false);
			expect(tracker.getFocusTarget()).toBeNull();
		});
	});
});
