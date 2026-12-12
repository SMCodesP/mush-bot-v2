// Painel da frota — cliente WS sem dependências.
// Fala com o control plane (Hive) em /ws. O contrato está em README.md.

const WS_PATH = "/ws";
const RECONNECT_BASE_MS = 800;
const RECONNECT_MAX_MS = 30000;
const STALE_MS = 15000;
const ACK_TIMEOUT_MS = 2000;
const ACK_KEEP = 60;

// Endpoints do OpsRamp. O caminho principal é o contratado no README; as alternativas
// cobrem variações enquanto o serviço estabiliza (só caem em 404/405).
const OPS_ROUTES = {
  ramp: ["/ops/ramp", "/fleet/ramp", "/ramp"],
  canary: ["/ops/canary", "/fleet/canary", "/canary"],
  stopAll: ["/ops/stop-all", "/ops/stopAll", "/fleet/stop", "/stop-all"],
};

const ACTION_LABEL = {
  follow: "Follow",
  stop: "Stop",
  regroup: "Regroup",
  attack: "Attack",
};

const STATE_LABEL = {
  idle: "Idle",
  follow: "Follow",
  assist: "Assist",
  engage: "Combate",
  surround: "Cerco",
  retreat: "Recuo",
  heal: "Cura",
  refill: "Refill",
  regroup: "Regroup",
  dead: "Morto",
  offline: "Offline",
  spawn: "Entrando",
  error: "Erro",
  banned: "Banido",
};

const STATE_ALIASES = {
  idle: "idle",
  follow: "follow",
  following: "follow",
  assist: "assist",
  engaging: "engage",
  engage: "engage",
  fight: "engage",
  fighting: "engage",
  pvp: "engage",
  attack: "engage",
  attacking: "engage",
  surround: "surround",
  encircling: "surround",
  siege: "surround",
  retreat: "retreat",
  retreating: "retreat",
  flee: "retreat",
  healing: "heal",
  heal: "heal",
  eat: "heal",
  refilling: "refill",
  refill: "refill",
  regroup: "regroup",
  regrouping: "regroup",
  dead: "dead",
  died: "dead",
  offline: "offline",
  disconnected: "offline",
  spawn: "spawn",
  spawning: "spawn",
  login: "spawn",
  logging_in: "spawn",
  connecting: "spawn",
  error: "error",
  kicked: "error",
  failed: "error",
  banned: "banned",
};

const STATES_FOR_COUNT = [
  "engage", "surround", "follow", "assist", "regroup",
  "retreat", "heal", "refill", "idle", "spawn", "offline", "dead", "error", "banned",
];

const els = {
  grid: document.getElementById("grid"),
  empty: document.getElementById("empty"),
  emptyTitle: document.getElementById("empty-title"),
  emptyHelp: document.getElementById("empty-help"),
  conn: document.getElementById("conn"),
  connText: document.getElementById("conn-text"),
  counts: document.getElementById("counts"),
  target: document.getElementById("target"),
  filter: document.getElementById("filter"),
  lastMsg: document.getElementById("last-msg"),
  tpl: document.getElementById("card-tpl"),
  sumOnline: document.getElementById("sum-online"),
  sumOffline: document.getElementById("sum-offline"),
  sumErrors: document.getElementById("sum-errors"),
  rampCount: document.getElementById("ramp-count"),
  ramp: document.getElementById("ops-ramp"),
  canary: document.getElementById("ops-canary"),
  stopAll: document.getElementById("ops-stop-all"),
  opsStatus: document.getElementById("ops-status"),
  opsText: document.getElementById("ops-text"),
};

const state = {
  bots: new Map(),
  filter: "",
  lastMessageAt: 0,
  conn: "offline",
};

/** id do bot -> { el, refs } */
const cards = new Map();
/** id do comando enviado -> { id, botId, action, target, sentAt, status, ackedAt, error } */
const commands = new Map();
/** id do bot -> último comando enviado (registro vivo em `commands`) */
const lastCommand = new Map();
/** string da última ordem renderizada, para evitar reordenar o DOM à toa */
let lastOrder = "";

let socket = null;
let attempt = 0;
let retryAt = 0;
let retryTimer = 0;
let openedAt = 0;
let frame = 0;
let countdownTimer = 0;
let stopAllArmedUntil = 0;
let stopAllTimer = 0;

// ---------------------------------------------------------------- utilitários

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/** Converte qualquer coisa em número finito ou null. */
function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeState(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return STATE_ALIASES[key] ?? (STATE_LABEL[key] ? key : null);
}

/** Nunca expõe credenciais do proxy: só host:porta. */
function formatProxy(raw) {
  let value = raw;
  if (value && typeof value === "object") {
    const host = value.host ?? value.hostname;
    if (!host) return "—";
    return value.port ? `${host}:${value.port}` : String(host);
  }
  if (typeof value !== "string" || value.trim() === "") return "—";
  let text = value.trim().replace(/^socks5h?:\/\//i, "").replace(/^socks4:\/\//i, "");
  if (text.includes("@")) text = text.slice(text.lastIndexOf("@") + 1);
  const parts = text.split(":");
  if (parts.length >= 2) return `${parts[0]}:${parts[1]}`;
  return text;
}

function normalizeBot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? raw.botId ?? raw.name ?? raw.nick ?? "").trim();
  if (!id) return null;

  const health = num(raw.health ?? raw.hp ?? raw.healthValue);
  const maxHealth = num(raw.maxHealth ?? raw.maxHp) ?? 20;
  const stateKey = normalizeState(raw.state ?? raw.status ?? raw.mode ?? raw.activity);
  const online = raw.online ?? raw.connected;
  const name = String(raw.name ?? raw.nick ?? id);
  const rawTarget = raw.target ?? raw.goal;
  const updatedAt = num(raw.updatedAt);

  return {
    id,
    name,
    stateKey: stateKey ?? (online === false ? "offline" : "unknown"),
    online: online !== false,
    health: health === null ? null : clamp(health, 0, maxHealth),
    maxHealth,
    target: rawTarget == null ? null : String(rawTarget),
    proxy: formatProxy(raw.proxy ?? raw.proxyHost ?? raw.proxyAddress),
    latency: num(raw.latency ?? raw.ping ?? raw.rtt),
    party: raw.party ?? raw.squad ?? null,
    role: raw.role ?? null,
    updatedAt: updatedAt === null ? Date.now() : Math.min(updatedAt, Date.now()),
  };
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function relative(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 1) return "agora";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

function flashTarget() {
  els.target.classList.remove("flash");
  void els.target.offsetWidth; // reinicia a animação
  els.target.classList.add("flash");
  els.target.focus();
  els.target.select();
}

function toast(message) {
  const node = document.createElement("div");
  node.className = "toast";
  node.setAttribute("role", "alert");
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 4000);
}

// ------------------------------------------------------------------- conexão

/** Token do control plane: `?token=` na página, repassado ao WS e às chamadas /ops. */
function authToken() {
  return new URLSearchParams(location.search).get("token") ?? "";
}

function setConn(mode, waitMs = 0) {
  state.conn = mode;
  els.conn.dataset.state = mode;
  const text =
    mode === "online"
      ? "Conectado"
      : mode === "connecting"
        ? "Conectando…"
        : mode === "reconnecting"
          ? `Reconectando em ${Math.ceil(waitMs / 1000)}s`
          : "Desconectado";
  setText(els.connText, text);
  els.conn.title = mode === "online" ? "Conectado a /ws" : "Clique para reconectar agora";
}

function connect() {
  clearTimeout(retryTimer);
  clearInterval(countdownTimer);
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  setConn(attempt === 0 ? "connecting" : "reconnecting");

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  // o Hive aceita token no upgrade via query (src/control/api.ts: allowQueryToken)
  const token = authToken();
  const query = token ? `?token=${encodeURIComponent(token)}` : "";
  const url = `${protocol}//${location.host}${WS_PATH}${query}`;
  let ws;
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    openedAt = Date.now();
    setConn("online");
    // o Hive envia o payload "welcome" com a frota assim que a conexão abre
  };

  ws.onmessage = (event) => {
    if (socket !== ws) return;
    handleMessage(event.data);
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    scheduleReconnect();
  };

  ws.onerror = () => {
    // onclose cuida do backoff; fechar aqui evita socket pendurado
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };
}

function scheduleReconnect() {
  if (state.conn === "online") setConn("reconnecting", RECONNECT_BASE_MS);
  const livedFor = openedAt ? Date.now() - openedAt : 0;
  openedAt = 0;
  // Sessão que caiu logo depois de abrir conta como falha; sessão longa zera o backoff.
  if (livedFor > 5000) attempt = 0;
  attempt += 1;

  const exponential = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1));
  const delay = Math.round(exponential * (0.75 + Math.random() * 0.5));
  retryAt = Date.now() + delay;
  setConn("reconnecting", delay);

  clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    const left = retryAt - Date.now();
    if (left <= 0) {
      clearInterval(countdownTimer);
      return;
    }
    setConn("reconnecting", left);
  }, 1000);

  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, delay);
}

function send(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    toast("Sem conexão com o control plane.");
    return false;
  }
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    toast("Falha ao enviar comando.");
    return false;
  }
}

// -------------------------------------------------------------- protocolo WS

function handleMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;

  state.lastMessageAt = Date.now();

  // Snapshot em várias formas aceitáveis: array puro, {bots}, {type:"fleet"}.
  if (Array.isArray(message)) {
    replaceFleet(message);
    return;
  }
  if (Array.isArray(message.bots)) {
    replaceFleet(message.bots);
    return;
  }
  if (message.bots && typeof message.bots === "object") {
    replaceFleet(Object.values(message.bots));
    return;
  }
  if (message.bot && typeof message.bot === "object") {
    upsertBot(message.bot);
    return;
  }

  switch (message.type) {
    case "snapshot":
    case "fleet":
    case "state":
      if (Array.isArray(message.data)) replaceFleet(message.data);
      break;
    case "bot":
    case "bot_update":
    case "update":
      upsertBot(message.bot ?? message.data ?? message);
      break;
    case "bot_removed":
    case "remove": {
      const id = String(message.id ?? message.botId ?? "");
      if (id) {
        state.bots.delete(id);
        removeCard(id);
        scheduleRender();
      }
      break;
    }
    case "command_ack": {
      const requestId = String(message.requestId ?? message.command?.commandId ?? "");
      const ok = message.ok !== false;
      const error = message.result?.error ?? message.error;
      if (!markCommand(requestId, ok ? "acked" : "failed", error) && !ok) {
        toast(String(error ?? "Comando recusado."));
      }
      scheduleRender();
      break;
    }
    case "command_error": {
      const requestId = String(message.requestId ?? "");
      if (!markCommand(requestId, "failed", message.error)) {
        toast(String(message.error ?? "Comando recusado."));
      }
      scheduleRender();
      break;
    }
    case "command_dispatched":
      // despachado != acked: o estado do comando continua "pending" até o command_ack
      break;
    case "ack":
      if (message.id) {
        markCommand(String(message.id), message.ok === false ? "failed" : "acked", message.error);
      }
      scheduleRender();
      break;
    case "error":
      toast(String(message.message ?? message.error ?? "Erro do servidor"));
      break;
    case "pong":
      break;
    default:
      // tipo desconhecido: ignora sem quebrar a conexão
      break;
  }
}

function replaceFleet(list) {
  const seen = new Set();
  for (const raw of list) {
    const bot = normalizeBot(raw);
    if (!bot) continue;
    seen.add(bot.id);
    state.bots.set(bot.id, bot);
  }
  for (const id of state.bots.keys()) {
    if (!seen.has(id)) {
      state.bots.delete(id);
      removeCard(id);
    }
  }
  scheduleRender();
}

function upsertBot(raw) {
  const bot = normalizeBot(raw);
  if (!bot) return;
  state.bots.set(bot.id, bot);
  scheduleRender();
}

// ------------------------------------------------------------------ comandos

/** Atualiza o estado de ack de um comando enviado. */
function markCommand(id, status, error) {
  if (!id) return false;
  const entry = commands.get(String(id));
  if (!entry) return false;
  entry.status = status;
  if (status === "acked" || status === "failed") entry.ackedAt = Date.now();
  if (error) entry.error = String(error).slice(0, 120);
  return true;
}

function syncCommands(now) {
  for (const entry of commands.values()) {
    if (entry.status === "pending" && now - entry.sentAt >= ACK_TIMEOUT_MS) {
      entry.status = "timeout";
    }
  }
  while (commands.size > ACK_KEEP) {
    const oldest = commands.keys().next();
    if (oldest.done) break;
    commands.delete(oldest.value);
  }
}

function sendCommand(botId, action) {
  const bot = state.bots.get(botId);
  const typed = els.target.value.trim();
  // attack exige alvo explícito no campo; follow usa o campo ou o alvo atual do bot
  const target =
    action === "attack" ? typed : action === "follow" ? typed || bot?.target || "" : "";

  if (action === "attack" && !target) {
    toast("Informe o alvo no campo “Alvo / líder”.");
    flashTarget();
    return;
  }

  const commandId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  // Contrato do Hive (src/control/api.ts): comando direto com type = ação,
  // payload { leaderId } para follow e { targetId } para attack.
  const payload = {};
  if (target) payload[action === "follow" ? "leaderId" : "targetId"] = target;

  const command = {
    type: action,
    botId,
    commandId,
    requestId: commandId,
    payload,
  };

  if (!send(command)) return;
  const entry = {
    id: commandId,
    botId,
    action,
    target: target || "",
    sentAt: Date.now(),
    ackedAt: 0,
    status: "pending",
    error: "",
  };
  commands.set(commandId, entry);
  lastCommand.set(botId, entry);
  scheduleRender();
  // dispara o render logo após o timeout para o card sair de "aguardando"
  setTimeout(scheduleRender, ACK_TIMEOUT_MS + 20);
}

// ---------------------------------------------------------------- renderização

function createCard(bot) {
  const fragment = els.tpl.content.cloneNode(true);
  const el = fragment.querySelector(".card");
  const refs = {};
  for (const node of el.querySelectorAll("[data-ref]")) refs[node.dataset.ref] = node;
  el.dataset.id = bot.id;
  refs.name.textContent = bot.name;
  refs.name.title = bot.name;
  for (const button of el.querySelectorAll(".btn")) {
    button.setAttribute("aria-label", `${button.textContent} ${bot.name}`);
  }
  els.grid.append(fragment);
  cards.set(bot.id, { el, refs });
  return cards.get(bot.id);
}

function removeCard(id) {
  const entry = cards.get(id);
  if (!entry) return;
  entry.el.remove();
  cards.delete(id);
}

function matchesFilter(bot) {
  if (!state.filter) return true;
  const needle = state.filter.toLowerCase();
  const haystack = `${bot.name} ${bot.id} ${STATE_LABEL[bot.stateKey] ?? ""} ${bot.target ?? ""} ${bot.proxy}`;
  return haystack.toLowerCase().includes(needle);
}

function updateCard(entry, bot, now) {
  const { el, refs } = entry;
  const label = STATE_LABEL[bot.stateKey] ?? "—";
  const age = now - bot.updatedAt;
  const stale = age > STALE_MS;

  el.dataset.state = bot.stateKey;
  el.classList.toggle("is-offline", !bot.online || bot.stateKey === "offline" || bot.stateKey === "dead");
  el.classList.toggle("is-stale", stale);

  setText(refs.name, bot.name);
  if (refs.name.title !== bot.name) {
    refs.name.title = bot.name;
    for (const button of el.querySelectorAll(".btn")) {
      button.setAttribute("aria-label", `${button.textContent} ${bot.name}`);
    }
  }
  setText(refs.state, label);
  setText(refs.target, bot.target ? String(bot.target) : "—");
  setText(refs.proxy, bot.proxy);
  setText(refs.seen, relative(age));

  if (bot.party) {
    refs.party.hidden = false;
    setText(refs.party, String(bot.party));
  } else if (!refs.party.hidden) {
    refs.party.hidden = true;
    setText(refs.party, "");
  }

  // saúde
  if (bot.health === null) {
    setText(refs.health, "—");
    refs.bar.dataset.level = "none";
    refs.bar.setAttribute("aria-valuenow", "0");
    refs.fill.style.width = "0%";
  } else {
    const ratio = bot.maxHealth > 0 ? bot.health / bot.maxHealth : 0;
    const rounded = Math.round(bot.health * 10) / 10;
    setText(refs.health, `${rounded}/${Math.round(bot.maxHealth)}`);
    refs.bar.setAttribute("aria-valuenow", String(rounded));
    refs.bar.setAttribute("aria-valuemax", String(Math.round(bot.maxHealth)));
    refs.bar.dataset.level = ratio > 0.6 ? "good" : ratio > 0.3 ? "warn" : "bad";
    refs.fill.style.width = `${clamp(ratio * 100, 0, 100)}%`;
  }

  // latência
  if (bot.latency === null) {
    setText(refs.latency, "—");
    refs.latency.dataset.level = "none";
  } else {
    setText(refs.latency, `${Math.round(bot.latency)} ms`);
    refs.latency.dataset.level =
      bot.latency < 80 ? "good" : bot.latency < 160 ? "warn" : "bad";
  }

  // estado de ack do último comando enviado ao bot
  const command = lastCommand.get(bot.id);
  if (!command) {
    if (!refs.ack.hidden) refs.ack.hidden = true;
  } else {
    const name = ACTION_LABEL[command.action] ?? command.action;
    const suffix = command.target ? ` → ${command.target}` : "";
    let text;
    if (command.status === "pending") {
      text = `${name}${suffix} · aguardando`;
    } else if (command.status === "acked") {
      const took = Math.max(1, Math.round(command.ackedAt - command.sentAt));
      text = `${name}${suffix} · ok ${took} ms`;
    } else if (command.status === "failed") {
      text = `${name}${suffix} · erro: ${command.error || "recusado"}`;
    } else {
      text = `${name}${suffix} · sem resposta`;
    }
    refs.ack.hidden = false;
    refs.ack.dataset.status = command.status;
    refs.ack.title = text;
    setText(refs.ackText, text);
    setText(
      refs.ackIcon,
      command.status === "acked"
        ? "✓"
        : command.status === "failed"
          ? "✗"
          : command.status === "timeout"
            ? "!"
            : "…",
    );
  }
  el.classList.toggle("is-pending", command?.status === "pending");

  const visible = matchesFilter(bot);
  el.hidden = !visible;
  return visible;
}

function render() {
  frame = 0;
  const now = Date.now();

  syncCommands(now);

  const ids = [...state.bots.keys()].sort((a, b) =>
    (state.bots.get(a)?.name ?? a).localeCompare(state.bots.get(b)?.name ?? b, "pt-BR"),
  );

  let visible = 0;

  for (const id of ids) {
    const bot = state.bots.get(id);
    if (!bot) continue;
    const entry = cards.get(id) ?? createCard(bot);
    if (updateCard(entry, bot, now)) visible += 1;
  }

  for (const id of [...cards.keys()]) {
    if (!state.bots.has(id)) removeCard(id);
  }

  const order = ids.join("\u0000");
  if (order !== lastOrder) {
    lastOrder = order;
    for (const id of ids) {
      const entry = cards.get(id);
      if (entry) els.grid.append(entry.el);
    }
  }

  renderCounts();
  renderSummary();

  const fleetEmpty = state.bots.size === 0;
  const noMatch = !fleetEmpty && visible === 0;
  els.empty.hidden = !(fleetEmpty || noMatch);
  if (fleetEmpty) {
    setText(els.emptyTitle, "Nenhum bot na frota");
    setText(els.emptyHelp, "Aguardando telemetria do Hive em /ws. Verifique se o control plane está no ar.");
  } else if (noMatch) {
    setText(els.emptyTitle, "Nenhum bot corresponde ao filtro");
    setText(els.emptyHelp, "Ajuste a busca ou limpe o campo “Filtrar bots”.");
  }

  if (state.lastMessageAt) {
    setText(els.lastMsg, `telemetria ${relative(now - state.lastMessageAt)}`);
  } else {
    setText(els.lastMsg, "sem telemetria");
  }
}

function renderSummary() {
  let online = 0;
  let offline = 0;
  let errors = 0;
  for (const bot of state.bots.values()) {
    if (!bot.online || bot.stateKey === "offline") offline += 1;
    else online += 1;
    if (bot.stateKey === "error" || bot.stateKey === "banned") errors += 1;
  }
  setText(els.sumOnline, String(online));
  setText(els.sumOffline, String(offline));
  setText(els.sumErrors, String(errors));
}

function renderCounts() {
  const tally = new Map();
  for (const bot of state.bots.values()) {
    tally.set(bot.stateKey, (tally.get(bot.stateKey) ?? 0) + 1);
  }
  const total = state.bots.size;
  const parts = [`<span class="count count-total"><b>${total}</b> bots</span>`];
  for (const key of STATES_FOR_COUNT) {
    const count = tally.get(key) ?? 0;
    if (!count) continue;
    parts.push(
      `<span class="count" data-state="${key}"><i class="count-dot" aria-hidden="true"></i>` +
        `<b>${count}</b> ${STATE_LABEL[key]}</span>`,
    );
  }
  const html = parts.join("");
  if (els.counts.innerHTML !== html) els.counts.innerHTML = html;
}

function scheduleRender() {
  if (frame) return;
  frame = requestAnimationFrame(render);
}

// ------------------------------------------------------- operações (OpsRamp)

const OPS_LABEL = { ramp: "Ramp", canary: "Canary", stopAll: "Stop all" };

function setOpsStatus(kind, text) {
  els.opsStatus.dataset.kind = kind;
  setText(els.opsText, text);
}

function opsError(data, status) {
  if (status === 401) return "não autorizado — abra o painel com ?token=";
  const raw = data && typeof data === "object" ? (data.error ?? data.message) : "";
  const detail = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : `HTTP ${status}`;
  return detail.slice(0, 160);
}

async function postOps(action, body) {
  const routes = OPS_ROUTES[action] ?? [];
  const token = authToken();
  let lastMiss = "";

  for (const path of routes) {
    let response;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new Error(`falha de rede: ${error instanceof Error ? error.message : "desconhecida"}`);
    }

    if (response.status === 404 || response.status === 405) {
      lastMiss = `${path} → ${response.status}`;
      continue;
    }

    const raw = await response.text();
    let data = {};
    if (raw.trim() !== "") {
      try {
        data = JSON.parse(raw);
      } catch {
        data = { message: raw.slice(0, 160) };
      }
    }
    if (!response.ok) throw new Error(opsError(data, response.status));
    return data;
  }

  throw new Error(`endpoint não encontrado (${lastMiss || "nenhuma rota"})`);
}

/** Resume a resposta do OpsRamp sem depender de um schema único. */
function describeOps(action, data) {
  const label = OPS_LABEL[action];
  const bits = [];
  const numberAt = (...keys) => {
    for (const key of keys) {
      const value = Number(data?.[key]);
      if (Number.isFinite(value)) return value;
    }
    return null;
  };

  if (action === "ramp") {
    const count = numberAt("accepted", "queued", "planned", "count", "started");
    if (count !== null) bits.push(`${count} na fila`);
  } else if (action === "canary") {
    const phase = data?.state ?? data?.status;
    if (typeof phase === "string" && phase.trim() !== "") bits.push(`canário ${phase.trim()}`);
  } else {
    const acked = numberAt("acked", "acknowledged", "completed");
    const total = numberAt("total", "bots", "expected");
    if (acked !== null) bits.push(total !== null ? `${acked}/${total} ack` : `${acked} ack`);
  }

  if (bits.length === 0) {
    const id = data?.operationId ?? data?.id;
    if (id !== undefined) bits.push(`op ${String(id).slice(0, 8)}`);
  }

  const message = typeof data?.message === "string" ? data.message.trim() : "";
  const head = message || `${label} aceito`;
  return `${head}${bits.length ? ` · ${bits.join(" · ")}` : ""}`.slice(0, 160);
}

async function runOps(action, body, button) {
  if (button.disabled) return;
  const label = OPS_LABEL[action];
  button.disabled = true;
  setOpsStatus("busy", `${label} enviando…`);
  try {
    const data = await postOps(action, body);
    setOpsStatus("ok", describeOps(action, data));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setOpsStatus("error", `${label}: ${message}`);
    toast(`${label}: ${message}`);
  } finally {
    button.disabled = false;
  }
}

function resetStopAll() {
  clearTimeout(stopAllTimer);
  stopAllArmedUntil = 0;
  els.stopAll.dataset.armed = "false";
  els.stopAll.textContent = els.stopAll.dataset.label ?? "Stop all";
}

// ------------------------------------------------------------------- eventos

els.grid.addEventListener("click", (event) => {
  const button = event.target.closest(".btn");
  if (!button) return;
  const card = button.closest(".card");
  const botId = card?.dataset.id;
  const action = button.dataset.action;
  if (!botId || !action) return;
  sendCommand(botId, action);
});

els.filter.addEventListener("input", () => {
  state.filter = els.filter.value.trim();
  scheduleRender();
});

els.target.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    els.target.value = "";
    els.target.blur();
  }
});

els.target.addEventListener("input", () => els.target.classList.remove("flash"));

els.ramp.addEventListener("click", () => {
  const parsed = Number(els.rampCount.value);
  const count = Number.isFinite(parsed) ? clamp(Math.round(parsed), 1, 100) : 5;
  els.rampCount.value = String(count);
  void runOps("ramp", { count }, els.ramp);
});

els.canary.addEventListener("click", () => {
  void runOps("canary", {}, els.canary);
});

els.stopAll.addEventListener("click", () => {
  if (Date.now() > stopAllArmedUntil) {
    stopAllArmedUntil = Date.now() + 5000;
    els.stopAll.dataset.armed = "true";
    els.stopAll.textContent = "Confirmar?";
    setOpsStatus("warn", "Clique de novo para confirmar STOP ALL (5s).");
    clearTimeout(stopAllTimer);
    stopAllTimer = setTimeout(() => {
      resetStopAll();
      if (els.opsStatus.dataset.kind === "warn") setOpsStatus("idle", "STOP ALL cancelado.");
    }, 5000);
    return;
  }
  resetStopAll();
  void runOps("stopAll", {}, els.stopAll);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && stopAllArmedUntil !== 0) {
    resetStopAll();
    setOpsStatus("idle", "STOP ALL cancelado.");
  }
});

els.conn.addEventListener("click", () => {
  if (state.conn === "online") return;
  clearTimeout(retryTimer);
  clearInterval(countdownTimer);
  attempt = 0;
  if (socket) {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
    socket = null;
  }
  connect();
});

window.addEventListener("online", () => {
  if (state.conn !== "online") connect();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.conn !== "online") connect();
});

// relógio de 1 s: "atualizado há Xs", staleness e contador de reconexão
setInterval(() => {
  if (state.bots.size) scheduleRender();
  else if (state.lastMessageAt) setText(els.lastMsg, `telemetria ${relative(Date.now() - state.lastMessageAt)}`);
}, 1000);

scheduleRender();
connect();
