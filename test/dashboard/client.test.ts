/**
 * E2E do painel real (`apps/dashboard/app.js` + `index.html`) contra o Hive real
 * (`createHive`): welcome, bot_update, fleet_snapshot, bot_removed, botões
 * follow/attack/stop/regroup, command_ack/command_error e reconexão.
 *
 * O DOM é um harness mínimo (test/dashboard/dom-harness.ts); o WebSocket é o
 * nativo do Bun. Nenhum mock de protocolo: o servidor é o de src/control.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { BotSnapshot } from "../../src/control/api.ts";
import { createHive, type HiveHandle } from "../../src/control/hive.ts";
import type { DispatchedCommand } from "../../src/control/types.ts";
import { createDashboardHarness, type DashboardHarness } from "./dom-harness.ts";

const TOKEN = "painel-e2e-token";
const hives: HiveHandle[] = [];
const dashboards: DashboardHarness[] = [];

afterEach(() => {
  while (dashboards.length > 0) dashboards.pop()?.destroy();
  while (hives.length > 0) hives.pop()?.stop(true);
});

function startHive(port = 0, token = TOKEN): HiveHandle {
  const hive = createHive({
    server: { port, hostname: "127.0.0.1", authToken: token },
  });
  hives.push(hive);
  return hive;
}

function startDashboard(hive: HiveHandle, token = TOKEN): DashboardHarness {
  const dashboard = createDashboardHarness({
    host: `127.0.0.1:${hive.port}`,
    token,
  });
  dashboards.push(dashboard);
  return dashboard;
}

function bot(id: string, overrides: Partial<BotSnapshot> = {}): BotSnapshot {
  return {
    id,
    nick: id === "bot-a" ? "Aster" : "Boreal",
    state: "idle",
    online: true,
    health: 20,
    ping: 46,
    proxy: `10.0.0.${id === "bot-a" ? 5 : 6}:1080`,
    squad: "alpha",
    target: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function seed(hive: HiveHandle, bots: BotSnapshot[]): void {
  for (const snapshot of bots) hive.telemetry.upsertBot(snapshot);
}

/** Simula o worker: aplica o comando na telemetria do Hive. */
function applyCommand(hive: HiveHandle, command: DispatchedCommand): void {
  const current = hive.telemetry.getBot(command.botId) as BotSnapshot | undefined;
  const next: BotSnapshot = {
    id: command.botId,
    nick: current?.nick ?? command.botId,
    state: current?.state ?? "idle",
    online: true,
    health: 19,
    ping: 44,
    proxy: current?.proxy,
    squad: current?.squad,
    target: current?.target ?? null,
    updatedAt: Date.now(),
  };

  switch (command.type) {
    case "FOLLOW":
      next.state = "follow";
      next.target = (command.payload as { leaderId: string }).leaderId;
      break;
    case "ATTACK":
      next.state = "engage";
      next.target = (command.payload as { targetId: string }).targetId;
      break;
    case "STOP":
      next.state = "idle";
      next.target = null;
      break;
    case "REGROUP":
      next.state = "regroup";
      break;
    default:
      break;
  }

  hive.telemetry.upsertBot(next);
}

async function waitForOpen(dashboard: DashboardHarness): Promise<void> {
  await dashboard.waitFor(() => dashboard.connState() === "online", 6000, "conexão WS online");
}

describe("Painel real contra Hive real - telemetria", () => {
  test("welcome renderiza a frota e bot_update/fleet_snapshot/bot_removed atualizam os cards", async () => {
    const hive = startHive();
    seed(hive, [
      bot("bot-a", {
        state: "engage",
        health: 14.5,
        ping: 72,
        proxy: "10.0.0.5:1080:usuario:segredo",
        target: "Inimigo",
        squad: "alpha",
      }),
      bot("bot-b", { state: "offline", online: false, target: null }),
    ]);

    const dashboard = startDashboard(hive);
    await waitForOpen(dashboard);
    await dashboard.waitFor(() => dashboard.cards().length === 2, 5000, "2 cards do welcome");

    expect(dashboard.cards().map((card) => card.dataset["id"]).sort()).toEqual([
      "bot-a",
      "bot-b",
    ]);

    const actions = dashboard
      .card("bot-a")
      ?.querySelectorAll(".btn")
      .map((button) => button.dataset["action"]);
    expect(actions).toEqual(["follow", "stop", "regroup", "attack"]);

    expect(dashboard.ref("bot-a", "name")?.textContent).toBe("Aster");
    expect(dashboard.ref("bot-a", "state")?.textContent).toBe("Combate");
    expect(dashboard.ref("bot-a", "target")?.textContent).toBe("Inimigo");
    expect(dashboard.ref("bot-a", "proxy")?.textContent).toBe("10.0.0.5:1080");
    expect(dashboard.ref("bot-a", "health")?.textContent).toBe("14.5/20");
    expect(dashboard.ref("bot-a", "bar")?.getAttribute("aria-valuenow")).toBe("14.5");
    expect(dashboard.ref("bot-a", "fill")?.style["width"]).toBe("72.5%");
    expect(dashboard.ref("bot-a", "latency")?.textContent).toBe("72 ms");
    expect(dashboard.ref("bot-a", "proxy")?.textContent).not.toContain("segredo");

    expect(dashboard.byId("sum-online").textContent).toBe("1");
    expect(dashboard.byId("sum-offline").textContent).toBe("1");
    expect(dashboard.ref("bot-b", "state")?.textContent).toBe("Offline");
    expect(dashboard.card("bot-b")?.classList.contains("is-offline")).toBe(true);

    // bot_update incremental (upsertBot emite no tópico fleet)
    hive.telemetry.upsertBot(
      bot("bot-a", {
        state: "follow",
        health: 18,
        ping: 60,
        proxy: "10.0.0.5:1080",
        target: "Lider",
        updatedAt: Date.now(),
      }),
    );
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "state")?.textContent === "Follow",
      3000,
      "bot_update refletido no card",
    );
    expect(dashboard.ref("bot-a", "target")?.textContent).toBe("Lider");
    expect(dashboard.ref("bot-a", "health")?.textContent).toBe("18/20");

    // fleet_snapshot substitui a frota inteira (quem não veio é removido)
    hive.broadcastTelemetry({
      type: "fleet_snapshot",
      bots: [bot("bot-b", { state: "idle", online: true, target: null })],
      timestamp: Date.now(),
    });
    await dashboard.waitFor(
      () => dashboard.cards().length === 1 && !dashboard.card("bot-a"),
      3000,
      "fleet_snapshot substituiu a frota",
    );
    expect(dashboard.card("bot-b")).toBeDefined();

    // bot_removed remove o último card e mostra o estado vazio
    hive.telemetry.removeBot("bot-b");
    await dashboard.waitFor(() => dashboard.cards().length === 0, 3000, "bot_removed");
    expect(dashboard.byId("empty").hidden).toBe(false);
    expect(dashboard.byId("empty-title").textContent).toBe("Nenhum bot na frota");
  });
});

describe("Painel real contra Hive real - botões e ack", () => {
  test("follow/attack/stop/regroup entregam o comando certo e o card mostra acked/erro", async () => {
    const hive = startHive();
    seed(hive, [bot("bot-a"), bot("bot-b", { nick: "Boreal" })]);

    const received: DispatchedCommand[] = [];
    const unsubs = ["bot-a", "bot-b"].map((botId) =>
      hive.registerBot(botId, (command) => {
        received.push(command);
        applyCommand(hive, command);
      }),
    );

    const dashboard = startDashboard(hive);
    await waitForOpen(dashboard);
    await dashboard.waitFor(() => dashboard.cards().length === 2, 5000, "frota no painel");

    // Follow com líder no campo
    dashboard.setInput("target", "Lider");
    expect(dashboard.click("bot-a", "follow")).toBe(true);
    await dashboard.waitFor(
      () => received.some((c) => c.type === "FOLLOW" && c.botId === "bot-a"),
      3000,
      "Hive recebeu FOLLOW",
    );
    const follow = received.find((c) => c.type === "FOLLOW" && c.botId === "bot-a");
    expect(follow?.payload).toEqual({ leaderId: "Lider" });
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "state")?.textContent === "Follow",
      3000,
      "estado follow no card",
    );
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "ack")?.dataset["status"] === "acked",
      3000,
      "ack ok no card",
    );
    expect(dashboard.ref("bot-a", "ack")?.hidden).toBe(false);
    expect(dashboard.ref("bot-a", "ackText")?.textContent).toContain("Follow → Lider");
    expect(dashboard.ref("bot-a", "ackText")?.textContent).toContain("ok");

    // Attack com alvo no campo
    dashboard.setInput("target", "Inimigo");
    expect(dashboard.click("bot-a", "attack")).toBe(true);
    await dashboard.waitFor(
      () => received.some((c) => c.type === "ATTACK" && c.botId === "bot-a"),
      3000,
      "Hive recebeu ATTACK",
    );
    expect(
      received.find((c) => c.type === "ATTACK" && c.botId === "bot-a")?.payload,
    ).toEqual({ targetId: "Inimigo" });
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "state")?.textContent === "Combate",
      3000,
      "estado engage no card",
    );

    // Stop
    expect(dashboard.click("bot-a", "stop")).toBe(true);
    await dashboard.waitFor(
      () => received.some((c) => c.type === "STOP" && c.botId === "bot-a"),
      3000,
      "Hive recebeu STOP",
    );
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "state")?.textContent === "Idle",
      3000,
      "estado idle no card",
    );
    expect(dashboard.ref("bot-a", "target")?.textContent).toBe("—");

    // Regroup
    dashboard.setInput("target", "");
    expect(dashboard.click("bot-a", "regroup")).toBe(true);
    await dashboard.waitFor(
      () => received.some((c) => c.type === "REGROUP" && c.botId === "bot-a"),
      3000,
      "Hive recebeu REGROUP",
    );
    expect(
      received.find((c) => c.type === "REGROUP" && c.botId === "bot-a")?.payload,
    ).toEqual({});
    await dashboard.waitFor(
      () => dashboard.ref("bot-a", "state")?.textContent === "Regroup",
      3000,
      "estado regroup no card",
    );

    for (const unsubscribe of unsubs) unsubscribe();
  });

  test("attack sem alvo é bloqueado no painel; follow sem líder mostra o erro do Hive", async () => {
    const hive = startHive();
    seed(hive, [bot("bot-b", { nick: "Boreal", target: null })]);

    const received: DispatchedCommand[] = [];
    const unsubscribe = hive.registerBot("bot-b", (command) => {
      received.push(command);
      applyCommand(hive, command);
    });

    const dashboard = startDashboard(hive);
    await waitForOpen(dashboard);
    await dashboard.waitFor(() => dashboard.cards().length === 1, 5000, "card do bot-b");

    dashboard.setInput("target", "");
    expect(dashboard.click("bot-b", "attack")).toBe(true);
    await dashboard.waitFor(
      () => dashboard.toasts().some((text) => text.includes("Informe o alvo")),
      2000,
      "toast de attack sem alvo",
    );
    expect(dashboard.byId("target").classList.contains("flash")).toBe(true);
    expect(received.some((c) => c.type === "ATTACK")).toBe(false);

    // follow sem alvo e sem target atual: o Hive recusa (command_error) e o
    // card mostra a falha com o motivo, sem deixar o comando pendente.
    expect(dashboard.click("bot-b", "follow")).toBe(true);
    await dashboard.waitFor(
      () => dashboard.ref("bot-b", "ack")?.dataset["status"] === "failed",
      3000,
      "ack de falha no card",
    );
    expect(dashboard.ref("bot-b", "ackText")?.textContent).toContain("erro");
    expect(dashboard.ref("bot-b", "ackText")?.textContent).toContain("leaderId");
    expect(received.some((c) => c.type === "FOLLOW" && c.botId === "bot-b")).toBe(false);

    unsubscribe();
  });
});

describe("Painel real contra Hive real - reconexão", () => {
  test(
    "reconecta sozinho no mesmo host/porta e reconcilia a frota com o novo welcome",
    async () => {
      const hive = startHive();
      seed(hive, [bot("bot-a"), bot("bot-b")]);

      const dashboard = startDashboard(hive);
      await waitForOpen(dashboard);
      await dashboard.waitFor(() => dashboard.cards().length === 2, 5000, "frota inicial");

      const port = hive.port;
      hive.stop(true);
      hives.splice(hives.indexOf(hive), 1);

      await dashboard.waitFor(
        () => dashboard.connState() === "reconnecting",
        3000,
        "estado reconnecting após queda",
      );
      // os cards continuam na tela durante a queda (até o novo welcome reconciliar)
      expect(dashboard.cards().length).toBe(2);

      let revived: HiveHandle | null = null;
      for (let attempt = 0; attempt < 60 && !revived; attempt += 1) {
        try {
          revived = startHive(port);
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (!revived) throw new Error(`não consegui reabrir o Hive na porta ${port}`);
      seed(revived, [bot("bot-c", { nick: "Caju" })]);

      await waitForOpen(dashboard);
      await dashboard.waitFor(
        () => dashboard.cards().length === 1 && dashboard.card("bot-c") !== undefined,
        8000,
        "welcome novo reconciliou a frota",
      );
      expect(dashboard.card("bot-a")).toBeUndefined();
      expect(dashboard.connText()).toBe("Conectado");
      expect(dashboard.sockets.length).toBeGreaterThanOrEqual(2);
    },
    20000,
  );
});
