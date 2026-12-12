/**
 * Harness mínimo de DOM para rodar `apps/dashboard/app.js` (script clássico)
 * dentro do `bun test`, contra o Hive real.
 *
 * Não é um navegador: implementa só o que o painel usa — getElementById,
 * template/cloneNode, querySelector(All) para `[data-ref]`/classes, classList,
 * dataset, textContent, eventos com bubbling e timers rastreáveis.
 */

import { readFileSync } from "node:fs";

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

export type FakeEvent = { type: string; target: FakeElement };

function readSource(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function kebabCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

export class FakeFragment {
  readonly kind = "fragment";
  children: FakeElement[] = [];

  append(child: FakeElement): void {
    this.children.push(child);
  }

  querySelector(selector: string): FakeElement | null {
    return collect(this.children).find((element) => element.matches(selector)) ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return collect(this.children).filter((element) => element.matches(selector));
  }

  cloneNode(deep = true): FakeFragment {
    const clone = new FakeFragment();
    if (deep) {
      for (const child of this.children) clone.append(child.cloneNode(true));
    }
    return clone;
  }
}

export class FakeElement {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
  readonly content = new FakeFragment();
  nodes: Array<FakeElement | string> = [];
  parent: FakeElement | null = null;
  value = "";
  title = "";
  hidden = false;
  offsetWidth = 0;
  style: Record<string, string> = {};
  private html = "";
  private datasetProxy: Record<string, string> | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  set id(value: string) {
    this.attrs.set("id", value);
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  set className(value: string) {
    this.attrs.set("class", value);
  }

  get textContent(): string {
    return this.nodes
      .map((node) => (typeof node === "string" ? node : node.textContent))
      .join("");
  }

  set textContent(value: string) {
    for (const node of this.nodes) {
      if (typeof node !== "string") node.parent = null;
    }
    this.nodes = [String(value)];
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = String(value);
  }

  get dataset(): Record<string, string> {
    if (!this.datasetProxy) {
      this.datasetProxy = new Proxy({} as Record<string, string>, {
        get: (_target, property) =>
          typeof property === "string"
            ? (this.attrs.get(`data-${kebabCase(property)}`) ?? "")
            : undefined,
        set: (_target, property, value) => {
          if (typeof property === "string") {
            this.attrs.set(`data-${kebabCase(property)}`, String(value));
          }
          return true;
        },
        has: (_target, property) =>
          typeof property === "string" && this.attrs.has(`data-${kebabCase(property)}`),
      });
    }
    return this.datasetProxy;
  }

  get classList() {
    const tokens = (): Set<string> =>
      new Set(this.className.split(/\s+/).filter((token) => token.length > 0));
    const write = (set: Set<string>): void => {
      this.className = Array.from(set).join(" ");
    };
    return {
      add: (...names: string[]): void => {
        const set = tokens();
        for (const name of names) set.add(name);
        write(set);
      },
      remove: (...names: string[]): void => {
        const set = tokens();
        for (const name of names) set.delete(name);
        write(set);
      },
      contains: (name: string): boolean => tokens().has(name),
      toggle: (name: string, force?: boolean): boolean => {
        const set = tokens();
        const enabled = force ?? !set.has(name);
        if (enabled) set.add(name);
        else set.delete(name);
        write(set);
        return enabled;
      },
    };
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "hidden") this.hidden = true;
    if (name === "value") this.value = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "hidden") this.hidden = false;
  }

  append(...items: Array<FakeElement | FakeFragment | string>): void {
    for (const item of items) {
      if (typeof item === "string") {
        this.nodes.push(item);
        continue;
      }
      if (item instanceof FakeFragment) {
        for (const child of [...item.children]) this.append(child);
        continue;
      }
      if (item.parent) item.parent.detach(item);
      item.parent = this;
      this.nodes.push(item);
    }
  }

  remove(): void {
    if (this.parent) this.parent.detach(this);
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    const list = this.listeners.get(type);
    if (list) list.push(listener);
    else this.listeners.set(type, [listener]);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return collect(this.children()).filter((element) => element.matches(selector));
  }

  matches(selector: string): boolean {
    if (selector.startsWith(".")) {
      return this.classList.contains(selector.slice(1));
    }
    if (selector.startsWith("[")) {
      const match = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (!match) return false;
      const name = match[1] ?? "";
      const expected = match[2];
      if (!this.attrs.has(name)) return false;
      return expected === undefined || this.attrs.get(name) === expected;
    }
    return this.tagName === selector.toLowerCase();
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parent;
    }
    return null;
  }

  cloneNode(deep = true): FakeElement {
    const clone = new FakeElement(this.tagName);
    for (const [name, value] of this.attrs) clone.attrs.set(name, value);
    clone.value = this.value;
    clone.title = this.title;
    clone.hidden = this.hidden;
    clone.style = { ...this.style };
    clone.html = this.html;
    if (deep) {
      for (const node of this.nodes) {
        clone.append(typeof node === "string" ? node : node.cloneNode(true));
      }
    }
    return clone;
  }

  focus(): void {}
  select(): void {}
  blur(): void {}

  private children(): FakeElement[] {
    return this.nodes.filter((node): node is FakeElement => typeof node !== "string");
  }

  private detach(child: FakeElement): void {
    const index = this.nodes.indexOf(child);
    if (index >= 0) this.nodes.splice(index, 1);
    child.parent = null;
  }
}

function collect(roots: FakeElement[]): FakeElement[] {
  const result: FakeElement[] = [];
  const visit = (element: FakeElement): void => {
    result.push(element);
    for (const node of element.nodes) {
      if (typeof node !== "string") visit(node);
    }
  };
  for (const root of roots) visit(root);
  return result;
}

export class FakeDocument {
  readonly root: FakeElement;
  readonly body: FakeElement;
  visibilityState = "visible";
  private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
  private readonly index = new Map<string, FakeElement>();

  constructor(root: FakeElement) {
    this.root = root;
    this.body = collect([root]).find((element) => element.tagName === "body") ?? root;
    for (const element of collect([root])) {
      const id = element.id;
      if (id) this.index.set(id, element);
      if (element.tagName === "template") {
        for (const child of [...element.nodes]) {
          if (typeof child !== "string") element.content.append(child);
        }
      }
    }
  }

  getElementById(id: string): FakeElement | null {
    return this.index.get(id) ?? null;
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName);
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    const list = this.listeners.get(type);
    if (list) list.push(listener);
    else this.listeners.set(type, [listener]);
  }

  dispatch(type: string): void {
    const event = { type, target: this.body } satisfies FakeEvent;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  clearListeners(): void {
    this.listeners.clear();
  }
}

const ATTRIBUTE_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttributes(source: string): Array<[string, string]> {
  const attributes: Array<[string, string]> = [];
  let match: RegExpExecArray | null;
  ATTRIBUTE_RE.lastIndex = 0;
  while ((match = ATTRIBUTE_RE.exec(source))) {
    const name = match[1];
    if (!name) continue;
    attributes.push([name, match[2] ?? match[3] ?? match[4] ?? ""]);
  }
  return attributes;
}

/** Parser tolerante o bastante para o index.html estático do dashboard. */
export function parseHtml(source: string): FakeDocument {
  const root = new FakeElement("#document");
  const stack: FakeElement[] = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(source))) {
    const text = source.slice(cursor, match.index);
    if (text.trim().length > 0) {
      stack[stack.length - 1]?.append(text);
    }
    cursor = tokenRe.lastIndex;

    if (match[0].startsWith("<!--") || /^<!doctype/i.test(match[0])) continue;

    const closing = match[1] === "/";
    const tagName = (match[2] ?? "").toLowerCase();
    const rest = match[3] ?? "";

    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]?.tagName === tagName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const element = new FakeElement(tagName);
    const selfClosing = /\/\s*$/.test(rest);
    for (const [name, value] of parseAttributes(rest.replace(/\/\s*$/, ""))) {
      element.attrs.set(name, value);
      if (name === "hidden") element.hidden = true;
      if (name === "value") element.value = value;
    }
    stack[stack.length - 1]?.append(element);
    if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push(element);
  }

  return new FakeDocument(root);
}

export interface DashboardHarnessOptions {
  /** host usado pelo navegador em `location.host` (ex.: 127.0.0.1:8787). */
  host: string;
  /** token repassado ao upgrade de `/ws` via `?token=`. */
  token?: string;
  htmlPath?: string;
  scriptPath?: string;
}

export interface DashboardHarness {
  readonly document: FakeDocument;
  readonly sockets: WebSocket[];
  byId(id: string): FakeElement;
  cards(): FakeElement[];
  card(botId: string): FakeElement | undefined;
  ref(botId: string, ref: string): FakeElement | undefined;
  click(botId: string, action: string): boolean;
  setInput(id: string, value: string): void;
  connState(): string;
  connText(): string;
  toasts(): string[];
  waitFor(predicate: () => boolean, timeoutMs?: number, label?: string): Promise<void>;
  destroy(): void;
}

function requireElement(document: FakeDocument, id: string): FakeElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`elemento #${id} não encontrado no index.html`);
  return element;
}

function dispatch(element: FakeElement, type: string): void {
  const event: FakeEvent = { type, target: element };
  let node: FakeElement | null = element;
  while (node) {
    for (const listener of node.listeners.get(type) ?? []) listener(event);
    node = node.parent;
  }
}

/**
 * Carrega o `index.html` real + `app.js` real num sandbox com DOM falso e
 * timers rastreáveis. O WebSocket é o nativo do Bun.
 */
export function createDashboardHarness(options: DashboardHarnessOptions): DashboardHarness {
  const html = readSource(options.htmlPath ?? "../../apps/dashboard/index.html");
  const script = readSource(options.scriptPath ?? "../../apps/dashboard/app.js");
  const document = parseHtml(html);

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const sockets: WebSocket[] = [];
  const windowListeners = new Map<string, Array<(event: FakeEvent) => void>>();

  const trackedSetTimeout = (callback: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const id = setTimeout(() => {
      timers.delete(id);
      callback();
    }, ms ?? 0);
    timers.add(id);
    return id;
  };

  const trackedSetInterval = (callback: () => void, ms?: number): ReturnType<typeof setInterval> => {
    const id = setInterval(callback, ms ?? 0);
    intervals.add(id);
    return id;
  };

  const trackedClearTimeout = (id?: ReturnType<typeof setTimeout>): void => {
    if (id !== undefined) timers.delete(id);
    clearTimeout(id);
  };

  const trackedClearInterval = (id?: ReturnType<typeof setInterval>): void => {
    if (id !== undefined) intervals.delete(id);
    clearInterval(id);
  };

  const requestAnimationFrame = (callback: (time: number) => void): ReturnType<typeof setTimeout> =>
    trackedSetTimeout(() => callback(Date.now()), 0);

  function TrackingWebSocket(url: string | URL): WebSocket {
    const socket = new WebSocket(String(url));
    sockets.push(socket);
    return socket;
  }
  const TrackingWebSocketWithStatics = TrackingWebSocket as unknown as {
    (url: string | URL): WebSocket;
    new (url: string | URL): WebSocket;
    OPEN: number;
    CONNECTING: number;
    CLOSING: number;
    CLOSED: number;
  };
  TrackingWebSocketWithStatics.OPEN = WebSocket.OPEN;
  TrackingWebSocketWithStatics.CONNECTING = WebSocket.CONNECTING;
  TrackingWebSocketWithStatics.CLOSING = WebSocket.CLOSING;
  TrackingWebSocketWithStatics.CLOSED = WebSocket.CLOSED;

  const location = {
    protocol: "http:",
    host: options.host,
    search: options.token ? `?token=${encodeURIComponent(options.token)}` : "",
  };

  const windowObject = {
    addEventListener: (type: string, listener: (event: FakeEvent) => void): void => {
      const list = windowListeners.get(type);
      if (list) list.push(listener);
      else windowListeners.set(type, [listener]);
    },
  };

  const runner = new Function(
    "window",
    "document",
    "location",
    "WebSocket",
    "requestAnimationFrame",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "crypto",
    script,
  );
  runner(
    windowObject,
    document,
    location,
    TrackingWebSocketWithStatics,
    requestAnimationFrame,
    trackedSetTimeout,
    trackedSetInterval,
    trackedClearTimeout,
    trackedClearInterval,
    crypto,
  );

  const grid = requireElement(document, "grid");

  const cards = (): FakeElement[] =>
    grid.nodes.filter(
      (node): node is FakeElement =>
        typeof node !== "string" && node.classList.contains("card"),
    );

  const card = (botId: string): FakeElement | undefined =>
    cards().find((element) => element.dataset["id"] === botId);

  const ref = (botId: string, name: string): FakeElement | undefined =>
    card(botId)?.querySelector(`[data-ref="${name}"]`) ?? undefined;

  const click = (botId: string, action: string): boolean => {
    const button = card(botId)
      ?.querySelectorAll(".btn")
      .find((element) => element.dataset["action"] === action);
    if (!button) return false;
    dispatch(button, "click");
    return true;
  };

  const setInput = (id: string, value: string): void => {
    const element = requireElement(document, id);
    element.value = value;
    dispatch(element, "input");
  };

  const conn = requireElement(document, "conn");
  const connText = requireElement(document, "conn-text");

  const waitFor = async (
    predicate: () => boolean,
    timeoutMs = 5000,
    label = "condição",
  ): Promise<void> => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timeout (${timeoutMs}ms) esperando ${label}`);
  };

  return {
    document,
    sockets,
    byId: (id) => requireElement(document, id),
    cards,
    card,
    ref,
    click,
    setInput,
    connState: () => conn.dataset["state"] ?? "",
    connText: () => connText.textContent,
    toasts: () =>
      document.body.nodes
        .filter(
          (node): node is FakeElement =>
            typeof node !== "string" && node.classList.contains("toast"),
        )
        .map((node) => node.textContent),
    waitFor,
    destroy: () => {
      for (const socket of sockets) {
        try {
          socket.close();
        } catch {
          /* já fechado */
        }
      }
      sockets.length = 0;
      for (const id of timers) clearTimeout(id);
      timers.clear();
      for (const id of intervals) clearInterval(id);
      intervals.clear();
      document.clearListeners();
      windowListeners.clear();
    },
  };
}
