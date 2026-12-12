// Smoke focado em operações (OpsRamp), resumo da frota e ack por comando.
// Sobe o mock-server (que implementa /ops/*) e valida o que o dashboard consome.
// Uso: bun apps/dashboard/smoke-ops.ts   (DASH_PORT=8812 opcional)

const PORT = Number(Bun.env["DASH_PORT"] ?? 8812);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`falhou: ${message}`);
  console.log(`ok: ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Json = Record<string, unknown>;

async function postJson(path: string, body: unknown): Promise<{ status: number; data: Json }> {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  let data: Json = {};
  if (raw.trim() !== "") {
    try {
      data = JSON.parse(raw) as Json;
    } catch {
      data = { message: raw };
    }
  }
  return { status: response.status, data };
}

const mock = Bun.spawn(["bun", `${import.meta.dir}/mock-server.ts`], {
  env: { ...Bun.env, PORT: String(PORT) },
  stdout: "ignore",
  stderr: "inherit",
});

async function waitForMock(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      /* ainda subindo */
    }
    await sleep(100);
  }
  throw new Error("mock server não respondeu em 5s");
}

type AckProbe = { acked: boolean; updatedToStop: boolean };

function probeCommandAck(): Promise<AckProbe> {
  return new Promise((resolve, reject) => {
    const probe: AckProbe = { acked: false, updatedToStop: false };
    const socket = new WebSocket(WS_URL);
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("timeout aguardando ack/telemetria"));
    }, 6000);

    const finish = (): void => {
      clearTimeout(timeout);
      socket.close();
      resolve(probe);
    };

    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as Json;
      if (message["type"] === "welcome") {
        socket.send(
          JSON.stringify({
            type: "stop",
            botId: "bot-3",
            commandId: "ops-smoke-stop",
            requestId: "ops-smoke-stop",
            payload: {},
          }),
        );
        return;
      }
      if (message["type"] === "command_ack" && message["requestId"] === "ops-smoke-stop") {
        probe.acked = message["ok"] === true;
        return;
      }
      if (message["type"] === "bot_update") {
        const bot = message["bot"] as { id?: string; state?: string; target?: string | null } | undefined;
        if (bot?.id === "bot-3" && bot.state === "idle" && bot.target === null) {
          probe.updatedToStop = true;
          finish();
        }
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("erro de websocket"));
    };
  });
}

try {
  await waitForMock();

  const page = await fetch(`${BASE}/`);
  const html = await page.text();
  assert(page.status === 200, "index.html responde 200");
  assert(html.includes('id="ops-ramp"') && html.includes('id="ops-canary"'), "index tem Ramp e Canary");
  assert(html.includes('id="ops-stop-all"'), "index tem Stop all");
  assert(
    html.includes('id="sum-online"') && html.includes('id="sum-offline"') && html.includes('id="sum-errors"'),
    "index tem resumo online/offline/erros",
  );
  assert(html.includes('data-ref="ack"'), "card tem linha de estado de ack");

  const js = await fetch(`${BASE}/app.js`);
  const jsBody = await js.text();
  assert(jsBody.includes("OPS_ROUTES") && jsBody.includes("/ops/ramp"), "app.js usa os endpoints de ops");
  assert(jsBody.includes("ACK_TIMEOUT_MS"), "app.js controla timeout de ack");

  const ramp = await postJson("/ops/ramp", { count: 2 });
  assert(ramp.status === 200 && ramp.data["ok"] === true, "POST /ops/ramp aceita a rampa");
  assert(typeof ramp.data["accepted"] === "number", `ramp responde accepted (${ramp.data["accepted"]})`);
  assert(
    typeof ramp.data["operationId"] === "string" && String(ramp.data["operationId"]).length > 0,
    "ramp devolve operationId para correlação",
  );

  const canary = await postJson("/ops/canary", {});
  assert(canary.status === 200 && canary.data["ok"] === true, "POST /ops/canary aceita o canário");
  assert(
    typeof canary.data["message"] === "string" && canary.data["message"] !== "",
    "canary devolve message legível",
  );

  const stopAll = await postJson("/ops/stop-all", {});
  assert(stopAll.status === 200 && stopAll.data["ok"] === true, "POST /ops/stop-all aceita o stop");
  assert(Number(stopAll.data["acked"]) > 0, `stop-all devolve acked (${stopAll.data["acked"]})`);
  assert(Number(stopAll.data["total"]) >= Number(stopAll.data["acked"]), "stop-all devolve total coerente");

  const missing = await postJson("/ops/desconhecido", {});
  assert(missing.status === 404, "rota de ops desconhecida responde 404 (fallback pode tentar a próxima)");

  const probe = await probeCommandAck();
  assert(probe.acked, "command_ack confirma o comando do painel");
  assert(probe.updatedToStop, "bot_update reflete o stop na telemetria");

  console.log("\nsmoke de ops/ack do dashboard: tudo certo");
} finally {
  mock.kill();
  await mock.exited;
}
