/**
 * E2E harness: HTTP control plane (Hive real, porta efêmera) → ControlBus →
 * handler registrado → `BotRunner.handleCommand` → bot mineflayer fake.
 *
 * Nenhum servidor Mush é tocado: o bot é um EventEmitter que só registra as
 * chamadas (`pathfinder.setGoal`, `swordpvp.attack/stop`, ...). O objetivo é
 * provar o caminho FOLLOW/ATTACK/STOP/REGROUP ponta a ponta, incluindo o ack
 * HTTP (`result.acceptedBy`) e a conclusão no barramento (`command:completed`).
 *
 * Rode direto com `bun test test/e2e/harness.ts` (o runner padrão do `bun test`
 * só casa `*.test.ts`, por isso existe `harness.test.ts`).
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test } from "bun:test";
import { goals } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { ControlBus } from "../../src/control/bus.ts";
import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import type { TelemetryEvent } from "../../src/control/types.ts";
import type { AppConfig } from "../../src/core/config.ts";
import { StickyProxyAssigner } from "../../src/core/proxy-file.ts";
import { BotRunner } from "../../src/worker/runner.ts";

// ---------------------------------------------------------------------------
// Bot mineflayer fake
// ---------------------------------------------------------------------------

export interface FakeEntity {
  id: number;
  name: string;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  height: number;
}

export interface FakePlayer {
  username: string;
  entity: FakeEntity;
}

export interface FakeItem {
  slot: number;
  name: string;
  count: number;
}

export interface GoalCall {
  goal: unknown;
  dynamic: boolean | undefined;
}

export function makeEntity(
  id: number,
  name: string,
  position = new Vec3(0, 64, 0),
): FakeEntity {
  return {
    id,
    name,
    position,
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    height: 1.8,
  };
}

/**
 * Só o subconjunto de `mineflayer.Bot` que o runner usa, com gravação das
 * ações. `EventEmitter` mantém a forma esperada por plugins/listeners.
 */
export class FakeMineflayerBot extends EventEmitter {
  readonly entity: FakeEntity;
  readonly entities: Record<string, FakeEntity>;
  readonly players: Record<string, FakePlayer>;
  readonly inventory: { slots: Array<FakeItem | null>; items: () => FakeItem[] };
  readonly swordpvp: {
    options: Record<string, unknown>;
    attack: (entity: FakeEntity) => Promise<void>;
    stop: () => void;
  };
  readonly pathfinder: {
    setGoal: (goal: unknown, dynamic?: boolean) => void;
    setMovements: (movements: unknown) => void;
    isMoving: () => boolean;
  };

  health = 20;
  food = 20;

  readonly goalCalls: GoalCall[] = [];
  readonly attackCalls: FakeEntity[] = [];
  readonly slotCalls: number[] = [];
  stopCalls = 0;
  clearControlStatesCalls = 0;
  readonly chatCalls: string[] = [];

  constructor(
    readonly username: string,
    leader: FakeEntity,
    enemy: FakeEntity,
  ) {
    super();
    this.entity = makeEntity(1, username);
    this.entities = {
      [String(leader.id)]: leader,
      [String(enemy.id)]: enemy,
    };
    this.players = {
      [leader.name]: { username: leader.name, entity: leader },
      [enemy.name]: { username: enemy.name, entity: enemy },
    };
    this.inventory = {
      slots: [
        { slot: 36, name: "diamond_sword", count: 1 },
        { slot: 37, name: "mushroom_stew", count: 1 },
      ],
      items: () => this.inventory.slots.filter((item): item is FakeItem => item !== null),
    };
    this.swordpvp = {
      options: {},
      attack: async (entity) => {
        this.attackCalls.push(entity);
      },
      stop: () => {
        this.stopCalls += 1;
      },
    };
    this.pathfinder = {
      setGoal: (goal, dynamic) => {
        this.goalCalls.push({ goal, dynamic });
      },
      setMovements: () => {},
      isMoving: () => false,
    };
  }

  setQuickBarSlot(slot: number): void {
    this.slotCalls.push(slot);
  }

  clearControlStates(): void {
    this.clearControlStatesCalls += 1;
  }

  chat(message: string): void {
    this.chatCalls.push(message);
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface CommandAckBody {
  ok: boolean;
  command?: {
    commandId: string;
    type: string;
    botId?: string;
    payload?: Record<string, unknown>;
    issuedAt: number;
  };
  result?: {
    ok: boolean;
    commandId: string;
    acceptedBy?: string[];
    message?: string;
    error?: string;
  };
  error?: string;
  details?: string[];
}

export type CompletedCommandEvent = Extract<
  TelemetryEvent,
  { type: "command:completed" }
>;

export interface CommandResponse {
  status: number;
  body: CommandAckBody;
}

export interface E2EHarness {
  readonly hive: HiveHandle;
  readonly bus: ControlBus;
  readonly runner: BotRunner;
  readonly bot: FakeMineflayerBot;
  readonly botId: string;
  readonly leader: FakeEntity;
  readonly enemy: FakeEntity;
  readonly authToken: string;
  /** POST /commands com o token do harness. */
  post(body: Record<string, unknown>): Promise<CommandResponse>;
  /** Espera a conclusão (ou falha/expiracao) do comando no barramento. */
  waitForCompletion(commandId: string, timeoutMs?: number): Promise<CompletedCommandEvent>;
  stop(): void;
}

const AUTH_TOKEN = "e2e-harness-token";

/** AppConfig mínimo: `handleCommand` não lê a config, só injetamos um valor válido. */
function runnerConfig(): AppConfig {
  return {
    host: "127.0.0.1",
    port: 25565,
    version: "1.8.9",
    auth: "offline",
    brand: "vanilla",
    mode: "",
    requireProxy: false,
  } as unknown as AppConfig;
}

function waitForCompletion(
  bus: ControlBus,
  commandId: string,
  timeoutMs: number,
): Promise<CompletedCommandEvent> {
  return new Promise<CompletedCommandEvent>((resolve, reject) => {
    let unsubscribe: () => void = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for command "${commandId}" to complete`,
        ),
      );
    }, timeoutMs);

    const settle = (): void => {
      clearTimeout(timer);
      unsubscribe();
    };

    unsubscribe = bus.onTelemetry((event) => {
      if (!("commandId" in event) || event.commandId !== commandId) return;

      if (event.type === "command:completed") {
        settle();
        resolve(event);
        return;
      }
      if (event.type === "command:failed") {
        settle();
        reject(new Error(`Command "${commandId}" failed: ${event.error}`));
        return;
      }
      if (event.type === "command:expired") {
        settle();
        reject(new Error(`Command "${commandId}" expired after ${event.ageMs}ms`));
      }
    });
  });
}

/**
 * Sobe um Hive real em porta efêmera, injeta um bot fake no `BotRunner` (o
 * mesmo código que roda no worker) e registra o nick no barramento.
 */
export function createE2EHarness(options: { botId?: string } = {}): E2EHarness {
  const botId = options.botId ?? "e2e-bot-1";
  const leader = makeEntity(2, "Leader", new Vec3(10, 64, 10));
  const enemy = makeEntity(3, "Enemy", new Vec3(-4, 64, 6));
  const bot = new FakeMineflayerBot(botId, leader, enemy);

  const hive = createHive({
    server: {
      port: 0,
      hostname: "127.0.0.1",
      authToken: AUTH_TOKEN,
    },
  });

  hive.telemetry.upsertBot({
    id: botId,
    nick: botId,
    state: "idle",
    online: true,
    health: bot.health,
    food: bot.food,
    updatedAt: Date.now(),
  });

  const runner = new BotRunner(botId, {
    config: runnerConfig(),
    proxies: [],
    assigner: new StickyProxyAssigner(),
    send: () => {},
  });
  // O runner só expõe o bot via `connect()`; no teste injetamos o fake
  // diretamente para exercitar o mesmo `handleCommand` do worker.
  (runner as unknown as { bot: FakeMineflayerBot | undefined }).bot = bot;

  const unregister = hive.registerBot(botId, (command) => {
    runner.handleCommand({
      type: command.type,
      payload: command.payload as Record<string, unknown>,
    });
  });

  return {
    hive,
    bus: hive.bus,
    runner,
    bot,
    botId,
    leader,
    enemy,
    authToken: AUTH_TOKEN,
    async post(body) {
      const res = await fetch(`${hive.url}/commands`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AUTH_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as CommandAckBody };
    },
    waitForCompletion(commandId, timeoutMs = 2000) {
      return waitForCompletion(hive.bus, commandId, timeoutMs);
    },
    stop() {
      unregister();
      hive.stop(true);
    },
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const active: E2EHarness[] = [];

function harness(): E2EHarness {
  const h = createE2EHarness();
  active.push(h);
  return h;
}

afterEach(() => {
  while (active.length > 0) {
    active.pop()?.stop();
  }
});

describe("E2E: Hive HTTP → worker command → bot mineflayer fake", () => {
  test("registra o bot no barramento e na telemetria do Hive", async () => {
    const h = harness();

    const res = await fetch(`${h.hive.url}/bots`, {
      headers: { Authorization: `Bearer ${h.authToken}` },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      bots: Array<{ id: string; online: boolean }>;
      count: number;
    };
    expect(body.count).toBe(1);
    expect(body.bots[0]?.id).toBe(h.botId);
    expect(body.bots[0]?.online).toBe(true);

    const health = (await (await fetch(`${h.hive.url}/health`)).json()) as {
      botsTotal: number;
      botsOnline: number;
    };
    expect(health.botsTotal).toBe(1);
    expect(health.botsOnline).toBe(1);
  });

  test("FOLLOW via HTTP chama GoalFollow no líder e responde ack completo", async () => {
    const h = harness();
    const commandId = "e2e-follow-1";
    const completion = h.waitForCompletion(commandId);

    const res = await h.post({
      commandId,
      type: "follow",
      botId: h.botId,
      payload: { leaderId: h.leader.name, distance: 4 },
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.command?.commandId).toBe(commandId);
    expect(res.body.command?.type).toBe("follow");
    expect(res.body.result?.ok).toBe(true);
    expect(res.body.result?.commandId).toBe(commandId);
    expect(res.body.result?.acceptedBy).toEqual([h.botId]);

    const done = await completion;
    expect(done.botId).toBe(h.botId);
    expect(done.commandType).toBe("FOLLOW");

    const call = h.bot.goalCalls.at(-1);
    expect(call).toBeDefined();
    expect(call?.dynamic).toBe(true);
    expect(call?.goal).toBeInstanceOf(goals.GoalFollow);
    const goal = call?.goal as InstanceType<typeof goals.GoalFollow>;
    expect(goal.entity as unknown as FakeEntity).toBe(h.leader);
    expect(goal.rangeSq).toBe(9);
  });

  test("ATTACK via HTTP seleciona o slot e chama swordpvp.attack no alvo", async () => {
    const h = harness();
    const commandId = "e2e-attack-1";
    const completion = h.waitForCompletion(commandId);

    const res = await h.post({
      commandId,
      type: "attack",
      botId: h.botId,
      payload: { targetId: h.enemy.name, mode: "focus" },
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.result?.acceptedBy).toEqual([h.botId]);

    const done = await completion;
    expect(done.commandType).toBe("ATTACK");

    expect(h.bot.slotCalls).toEqual([0]);
    expect(h.bot.attackCalls).toHaveLength(1);
    expect(h.bot.attackCalls[0]).toBe(h.enemy);
  });

  test("STOP via HTTP para o PvP, limpa o goal e os controles", async () => {
    const h = harness();
    const commandId = "e2e-stop-1";
    const completion = h.waitForCompletion(commandId);

    const res = await h.post({
      commandId,
      type: "stop",
      botId: h.botId,
      payload: { reason: "e2e halt" },
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.result?.acceptedBy).toEqual([h.botId]);

    const done = await completion;
    expect(done.commandType).toBe("STOP");

    expect(h.bot.stopCalls).toBe(1);
    expect(h.bot.clearControlStatesCalls).toBe(1);
    const call = h.bot.goalCalls.at(-1);
    expect(call).toBeDefined();
    expect(call?.goal).toBeNull();
  });

  test("REGROUP via HTTP mira GoalNear na posição do líder", async () => {
    const h = harness();
    const commandId = "e2e-regroup-1";
    const completion = h.waitForCompletion(commandId);

    const res = await h.post({
      commandId,
      type: "regroup",
      botId: h.botId,
      payload: { leaderId: h.leader.name },
    });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.result?.acceptedBy).toEqual([h.botId]);

    const done = await completion;
    expect(done.commandType).toBe("REGROUP");

    const call = h.bot.goalCalls.at(-1);
    expect(call).toBeDefined();
    expect(call?.dynamic).toBe(true);
    expect(call?.goal).toBeInstanceOf(goals.GoalNear);
    const goal = call?.goal as InstanceType<typeof goals.GoalNear>;
    expect(goal.x).toBe(h.leader.position.x);
    expect(goal.y).toBe(h.leader.position.y);
    expect(goal.z).toBe(h.leader.position.z);
    expect(goal.rangeSq).toBe(4);
  });

  test("comando inválido volta 422 sem executar ação no bot", async () => {
    const h = harness();

    const res = await h.post({
      commandId: "e2e-follow-invalid",
      type: "follow",
      botId: h.botId,
      payload: {},
    });

    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.result?.ok).toBe(false);
    expect(res.body.result?.error).toContain("leaderId");
    expect(h.bot.goalCalls).toHaveLength(0);
  });
});
