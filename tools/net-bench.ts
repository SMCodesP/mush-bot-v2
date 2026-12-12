#!/usr/bin/env bun
/**
 * net-bench — benchmark de rede para os proxies SOCKS5 de `proxies.txt`.
 *
 * Mede, por proxy:
 *  - latência TCP (SOCKS5 CONNECT -> destino), em N amostras;
 *  - jitter (média da variação absoluta entre amostras consecutivas);
 *  - throughput de download (GET HTTP/1.0 através do túnel).
 *
 * Concorrência limitada, timeout por fase, saída JSON/CSV e resumo em texto.
 * NÃO abre sessão de jogo: apenas TCP/SOCKS5. O alvo padrão é `example.com:80`,
 * nunca o Mush (há um guard explícito contra alvos do Mush).
 *
 * Uso:
 *   bun tools/net-bench.ts --proxies proxies.txt --samples 5 \
 *     --timeout 5000 --concurrency 8 --bytes 65536 \
 *     --json out/net-bench.json --csv out/net-bench.csv
 *
 * Proxies: `host:port:user:pass`, `host:port` ou `socks5://user:pass@host:port`.
 * Linhas vazias e iniciadas por `#` são ignoradas.
 */

import net from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import { SocksClient } from "socks";

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export interface ProxyEntry {
  /** Índice estável dentro do arquivo (1-based, sem contar comentários). */
  id: number;
  /** Rótulo público, sem credenciais, ex.: `1.2.3.4:1080`. */
  label: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface InvalidProxyLine {
  line: number;
  /** Linha com credenciais mascaradas; seguro para log. */
  masked: string;
  reason: string;
}

export interface ParsedProxies {
  proxies: ProxyEntry[];
  invalid: InvalidProxyLine[];
}

export interface BenchConfig {
  targetHost: string;
  targetPort: number;
  /** Amostras de latência por proxy. */
  samples: number;
  /** Timeout de cada fase (handshake e leitura), em ms. */
  timeoutMs: number;
  /** Nº máximo de proxies testados ao mesmo tempo. */
  concurrency: number;
  /** Bytes de resposta lidos no teste de throughput. */
  bytes: number;
  /** Caminho HTTP requisitado no teste de throughput. */
  httpPath: string;
  /** Pausa entre amostras de latência, em ms. */
  gapMs: number;
}

export interface LatencyStats {
  samples: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
}

export type ProxyStatus = "ok" | "degraded" | "failed";

export interface ProxyBenchResult {
  id: number;
  proxy: string;
  status: ProxyStatus;
  auth: boolean;
  probes: number;
  successes: number;
  timeouts: number;
  successRate: number;
  latency: LatencyStats | null;
  jitterMs: number | null;
  /** Bytes por segundo (download), excluindo o handshake SOCKS5. */
  throughputBps: number | null;
  bytesRead: number;
  totalMs: number;
  errors: string[];
}

export interface BenchSummary {
  total: number;
  ok: number;
  degraded: number;
  failed: number;
  withAuth: number;
  latencyP50MedianMs: number | null;
  bestLatency: { proxy: string; p50Ms: number } | null;
  bestThroughput: { proxy: string; bps: number } | null;
  avgThroughputBps: number | null;
}

export interface BenchReport {
  tool: "net-bench";
  version: 1;
  generatedAt: string;
  target: string;
  elapsedMs: number;
  config: BenchConfig;
  summary: BenchSummary;
  results: ProxyBenchResult[];
}

export type ProxyConnector = (
  proxy: ProxyEntry,
  cfg: BenchConfig,
) => Promise<net.Socket>;

export interface BenchDeps {
  connect: ProxyConnector;
}

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: BenchConfig = {
  targetHost: "example.com",
  targetPort: 80,
  samples: 5,
  timeoutMs: 5000,
  concurrency: 8,
  bytes: 64 * 1024,
  httpPath: "/",
  gapMs: 20,
};

/** Abaixo disso o proxy é "degraded", não "ok". */
export const OK_SUCCESS_RATE = 0.9;

const MUSH_HOST = "131.196.198.49";
const MUSH_DOMAIN = "mush.com.br";

// ---------------------------------------------------------------------------
// Parsing de proxies
// ---------------------------------------------------------------------------

export function parseProxyLine(raw: string, id: number): ProxyEntry {
  let rest = raw.trim();
  if (!rest) throw new Error("linha vazia");

  if (rest.startsWith("socks5h://")) rest = rest.slice("socks5h://".length);
  else if (rest.startsWith("socks5://")) rest = rest.slice("socks5://".length);
  else if (rest.startsWith("socks://")) rest = rest.slice("socks://".length);

  let username: string | undefined;
  let password: string | undefined;

  const at = rest.lastIndexOf("@");
  if (at !== -1) {
    const creds = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = creds.indexOf(":");
    if (colon === -1) throw new Error("credenciais SOCKS5 inválidas (esperado user:pass)");
    username = decodeURIComponent(creds.slice(0, colon));
    password = decodeURIComponent(creds.slice(colon + 1));
  }

  let host: string;
  let portText: string;
  let tail: string[];

  if (rest.startsWith("[")) {
    // IPv6: [::1]:1080[:user[:pass]]
    const close = rest.indexOf("]");
    if (close === -1) throw new Error("IPv6 sem ']'");
    host = rest.slice(1, close);
    const after = rest.slice(close + 1);
    if (!after.startsWith(":")) throw new Error("porta ausente");
    const parts = after.slice(1).split(":");
    portText = parts[0] ?? "";
    tail = parts.slice(1);
  } else {
    const parts = rest.split(":");
    if (parts.length < 2) throw new Error("esperado host:port");
    host = parts[0] ?? "";
    portText = parts[1] ?? "";
    tail = parts.slice(2);
  }

  if (!host) throw new Error("host vazio");
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`porta inválida: ${portText || "(vazia)"}`);
  }

  if (username === undefined && tail.length > 0) {
    username = tail[0] ?? "";
    password = tail.length > 1 ? tail.slice(1).join(":") : "";
  }

  return {
    id,
    label: `${host}:${port}`,
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

export function parseProxies(text: string): ParsedProxies {
  const proxies: ProxyEntry[] = [];
  const invalid: InvalidProxyLine[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    try {
      proxies.push(parseProxyLine(trimmed, proxies.length + 1));
    } catch (err) {
      invalid.push({
        line: i + 1,
        masked: maskProxyLine(trimmed),
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { proxies, invalid };
}

/** Mantém host:port (ou esquema@host:port) e esconde qualquer credencial. */
export function maskProxyLine(raw: string): string {
  const text = raw.trim();
  const schemeEnd = text.indexOf("://");
  const at = text.lastIndexOf("@");
  if (schemeEnd !== -1 && at > schemeEnd) {
    return `${text.slice(0, schemeEnd + 3)}****@${text.slice(at + 1)}`;
  }
  const parts = text.split(":");
  if (parts.length >= 3) return `${parts[0]}:${parts[1]}:****`;
  if (parts.length === 2) return text;
  return "****";
}

export function isMushTarget(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === MUSH_HOST || h === MUSH_DOMAIN || h.endsWith(`.${MUSH_DOMAIN}`);
}

// ---------------------------------------------------------------------------
// Estatísticas
// ---------------------------------------------------------------------------

export function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Percentil interpolado (0..100); lança em lista vazia. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error("percentile de lista vazia");
  if (p < 0 || p > 100) throw new Error(`percentil fora de 0..100: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return round(a + (b - a) * (rank - lo));
}

export function computeLatencyStats(samples: readonly number[]): LatencyStats | null {
  if (samples.length === 0) return null;
  const sum = samples.reduce((acc, v) => acc + v, 0);
  return {
    samples: samples.length,
    min: round(Math.min(...samples)),
    mean: round(sum / samples.length),
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: round(Math.max(...samples)),
  };
}

/**
 * Jitter como média de |x[i] - x[i-1]| (variação entre amostras
 * consecutivas, não desvio-padrão). Precisa de 2+ amostras.
 */
export function computeJitter(samples: readonly number[]): number | null {
  if (samples.length < 2) return null;
  let total = 0;
  for (let i = 1; i < samples.length; i++) {
    total += Math.abs((samples[i] ?? 0) - (samples[i - 1] ?? 0));
  }
  return round(total / (samples.length - 1));
}

// ---------------------------------------------------------------------------
// Conexões e medição
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTimeoutError(message: string): boolean {
  return /timeout|timed out|ETIMEDOUT/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Conector padrão: SOCKS5 com autenticação user/pass, via lib `socks`. */
export const socksConnector: ProxyConnector = async (proxy, cfg) => {
  const info = await SocksClient.createConnection({
    proxy: {
      host: proxy.host,
      port: proxy.port,
      type: 5,
      userId: proxy.username,
      password: proxy.password,
    },
    command: "connect",
    destination: { host: cfg.targetHost, port: cfg.targetPort },
    timeout: cfg.timeoutMs,
  });
  return info.socket;
};

export const defaultDeps: BenchDeps = { connect: socksConnector };

export interface ThroughputResult {
  bytes: number;
  ms: number;
  bytesPerSecond: number;
}

/**
 * Baixa até `cfg.bytes` de uma resposta HTTP/1.0 pelo socket já conectado.
 * O tempo medido começa no envio da requisição (handshake SOCKS5 excluído).
 */
export function measureThroughput(
  socket: net.Socket,
  cfg: BenchConfig,
): Promise<ThroughputResult> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const started = performance.now();
    let finishedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.removeListener("error", onError);
    };

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      if (err) {
        reject(err);
        return;
      }
      const ms = Math.max(finishedAt - started, 1);
      resolve({
        bytes,
        ms: round(ms),
        bytesPerSecond: round((bytes / ms) * 1000),
      });
    };

    const onData = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes >= cfg.bytes) {
        finishedAt = performance.now();
        finish();
      }
    };
    const onEnd = (): void => {
      finishedAt = performance.now();
      if (bytes === 0) finish(new Error("resposta vazia"));
      else finish();
    };
    const onError = (err: Error): void => finish(err);

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.once("error", onError);
    timer = setTimeout(
      () => finish(new Error(`timeout de throughput após ${cfg.timeoutMs}ms`)),
      cfg.timeoutMs,
    );

    if (socket.destroyed) {
      finish(new Error("socket fechado antes da resposta"));
      return;
    }
    if (socket.readableEnded) {
      finish(new Error("resposta vazia"));
      return;
    }

    const request =
      `GET ${cfg.httpPath} HTTP/1.0\r\n` +
      `Host: ${cfg.targetHost}\r\n` +
      `User-Agent: net-bench/1\r\n` +
      `Connection: close\r\n\r\n`;
    socket.write(request);
  });
}

export async function benchProxy(
  proxy: ProxyEntry,
  cfg: BenchConfig,
  deps: BenchDeps = defaultDeps,
): Promise<ProxyBenchResult> {
  const startedAt = performance.now();
  const samples: number[] = [];
  const errors: string[] = [];
  let timeouts = 0;

  for (let i = 0; i < cfg.samples; i++) {
    try {
      const t0 = performance.now();
      const socket = await deps.connect(proxy, cfg);
      samples.push(performance.now() - t0);
      socket.destroy();
    } catch (err) {
      const message = errorMessage(err);
      if (isTimeoutError(message)) timeouts++;
      errors.push(message);
    }
    if (cfg.gapMs > 0 && i < cfg.samples - 1) await sleep(cfg.gapMs);
  }

  let throughputBps: number | null = null;
  let bytesRead = 0;
  if (samples.length > 0) {
    try {
      const socket = await deps.connect(proxy, cfg);
      const transfer = await measureThroughput(socket, cfg);
      bytesRead = transfer.bytes;
      throughputBps = transfer.bytesPerSecond;
    } catch (err) {
      errors.push(`throughput: ${errorMessage(err)}`);
    }
  }

  const probes = cfg.samples;
  const successes = samples.length;
  const successRate = probes > 0 ? round(successes / probes, 4) : 0;
  const status: ProxyStatus =
    successes === 0 ? "failed" : successRate >= OK_SUCCESS_RATE ? "ok" : "degraded";

  return {
    id: proxy.id,
    proxy: proxy.label,
    status,
    auth: proxy.username !== undefined,
    probes,
    successes,
    timeouts,
    successRate,
    latency: computeLatencyStats(samples),
    jitterMs: computeJitter(samples),
    throughputBps,
    bytesRead,
    totalMs: round(performance.now() - startedAt),
    errors,
  };
}

/**
 * Executa `worker` sobre `items` com no máximo `limit` tarefas em voo,
 * preservando a ordem dos resultados.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const size = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;

  const runner = async (): Promise<void> => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  };

  await Promise.all(Array.from({ length: size }, () => runner()));
  return results;
}

export async function benchProxies(
  proxies: readonly ProxyEntry[],
  cfg: BenchConfig,
  deps: BenchDeps = defaultDeps,
): Promise<ProxyBenchResult[]> {
  return runWithConcurrency(proxies, cfg.concurrency, (proxy) =>
    benchProxy(proxy, cfg, deps),
  );
}

// ---------------------------------------------------------------------------
// Saída
// ---------------------------------------------------------------------------

export function summarize(results: readonly ProxyBenchResult[]): BenchSummary {
  const ok = results.filter((r) => r.status === "ok").length;
  const degraded = results.filter((r) => r.status === "degraded").length;
  const failed = results.filter((r) => r.status === "failed").length;

  const withLatency = results.filter((r) => r.latency !== null);
  const healthyLatency = withLatency.filter((r) => r.status === "ok");
  const latencyPool = healthyLatency.length > 0 ? healthyLatency : withLatency;
  let bestLatency: BenchSummary["bestLatency"] = null;
  for (const r of latencyPool) {
    const p50 = r.latency?.p50;
    if (p50 === undefined) continue;
    if (bestLatency === null || p50 < bestLatency.p50Ms) {
      bestLatency = { proxy: r.proxy, p50Ms: p50 };
    }
  }

  const withThroughput = results.filter(
    (r): r is ProxyBenchResult & { throughputBps: number } =>
      r.throughputBps !== null && r.throughputBps > 0,
  );
  const healthyThroughput = withThroughput.filter((r) => r.status === "ok");
  const throughputPool =
    healthyThroughput.length > 0 ? healthyThroughput : withThroughput;
  let bestThroughput: BenchSummary["bestThroughput"] = null;
  for (const r of throughputPool) {
    if (bestThroughput === null || r.throughputBps > bestThroughput.bps) {
      bestThroughput = { proxy: r.proxy, bps: r.throughputBps };
    }
  }

  const throughputAvg =
    withThroughput.length > 0
      ? round(
          withThroughput.reduce((acc, r) => acc + r.throughputBps, 0) /
            withThroughput.length,
        )
      : null;

  const p50s = latencyPool
    .map((r) => r.latency?.p50)
    .filter((v): v is number => v !== undefined);

  return {
    total: results.length,
    ok,
    degraded,
    failed,
    withAuth: results.filter((r) => r.auth).length,
    latencyP50MedianMs: p50s.length > 0 ? percentile(p50s, 50) : null,
    bestLatency,
    bestThroughput,
    avgThroughputBps: throughputAvg,
  };
}

function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function resultsToCsv(results: readonly ProxyBenchResult[]): string {
  const header = [
    "id",
    "proxy",
    "auth",
    "status",
    "probes",
    "successes",
    "success_rate",
    "lat_min_ms",
    "lat_mean_ms",
    "lat_p50_ms",
    "lat_p95_ms",
    "lat_max_ms",
    "jitter_ms",
    "throughput_bytes_s",
    "bytes_read",
    "total_ms",
    "errors",
  ];
  const rows = results.map((r) =>
    [
      r.id,
      r.proxy,
      r.auth,
      r.status,
      r.probes,
      r.successes,
      r.successRate,
      r.latency?.min ?? null,
      r.latency?.mean ?? null,
      r.latency?.p50 ?? null,
      r.latency?.p95 ?? null,
      r.latency?.max ?? null,
      r.jitterMs,
      r.throughputBps,
      r.bytesRead,
      r.totalMs,
      r.errors.join("; "),
    ]
      .map(csvCell)
      .join(","),
  );
  return `${[header.join(","), ...rows].join("\n")}\n`;
}

export function buildReport(
  results: readonly ProxyBenchResult[],
  cfg: BenchConfig,
  elapsedMs: number,
): BenchReport {
  return {
    tool: "net-bench",
    version: 1,
    generatedAt: new Date().toISOString(),
    target: `${cfg.targetHost}:${cfg.targetPort}`,
    elapsedMs: round(elapsedMs),
    config: { ...cfg },
    summary: summarize(results),
    results: [...results],
  };
}

export function resultsToJson(report: BenchReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function pad(value: string, width: number, align: "start" | "end" = "end"): string {
  return align === "start" ? value.padEnd(width) : value.padStart(width);
}

function formatBps(bps: number | null): string {
  if (bps === null) return "-";
  const kib = bps / 1024;
  if (kib >= 1024) return `${round(kib / 1024, 2)} MiB/s`;
  return `${round(kib, 1)} KiB/s`;
}

export function formatTable(results: readonly ProxyBenchResult[]): string {
  const header = [
    pad("proxy", 24, "start"),
    pad("status", 8, "start"),
    pad("ok%", 5),
    pad("p50", 8),
    pad("p95", 8),
    pad("jitter", 8),
    pad("throughput", 11),
  ].join(" ");
  const lines = results.map((r) =>
    [
      pad(r.proxy, 24, "start"),
      pad(r.status, 8, "start"),
      pad(`${Math.round(r.successRate * 100)}%`, 5),
      pad(r.latency ? `${r.latency.p50}` : "-", 8),
      pad(r.latency ? `${r.latency.p95}` : "-", 8),
      pad(r.jitterMs !== null ? `${r.jitterMs}` : "-", 8),
      pad(formatBps(r.throughputBps), 11),
    ].join(" "),
  );
  return [
    `${header}  (latências/jitter em ms; throughput do probe de download)`,
    ...lines,
  ].join("\n");
}

export function formatSummary(
  summary: BenchSummary,
  target: string,
  elapsedMs: number,
): string {
  const parts = [
    `alvo ${target}`,
    `total ${summary.total}`,
    `ok ${summary.ok}`,
    `degraded ${summary.degraded}`,
    `failed ${summary.failed}`,
    `com auth ${summary.withAuth}`,
    `p50 mediano ${summary.latencyP50MedianMs ?? "-"} ms`,
  ];
  if (summary.bestLatency) {
    parts.push(
      `melhor latência ${summary.bestLatency.proxy} (${summary.bestLatency.p50Ms} ms)`,
    );
  }
  if (summary.bestThroughput) {
    parts.push(
      `melhor throughput ${summary.bestThroughput.proxy} (${formatBps(
        summary.bestThroughput.bps,
      )})`,
    );
  }
  parts.push(`throughput médio ${formatBps(summary.avgThroughputBps)}`);
  parts.push(`tempo ${round(elapsedMs / 1000, 2)} s`);
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliOptions {
  proxiesPath: string;
  jsonPath: string | null;
  csvPath: string | null;
  quiet: boolean;
  allowMush: boolean;
  help: boolean;
  config: BenchConfig;
}

const HELP = `net-bench — latência/jitter/throughput de proxies SOCKS5

Uso:
  bun tools/net-bench.ts [opções]

Opções:
  --proxies <arquivo>    Lista host:port:user:pass (default: proxies.txt)
  --target <host:port>   Destino das medições (default: example.com:80)
  --samples <n>          Amostras de latência por proxy (default: 5)
  --timeout <ms>         Timeout de handshake/leitura (default: 5000)
  --concurrency <n>      Proxies testados em paralelo (default: 8)
  --bytes <n>            Bytes lidos no teste de throughput (default: 65536)
  --path <caminho>       Caminho HTTP do teste de throughput (default: /)
  --gap <ms>             Pausa entre amostras de latência (default: 20)
  --json <arquivo>       Escreve relatório JSON
  --csv <arquivo>        Escreve relatório CSV
  --allow-mush           Permite alvo do Mush (bloqueado por padrão)
  --quiet                Não imprime a tabela por proxy
  -h, --help             Mostra esta ajuda

O teste de throughput usa GET HTTP/1.0; o destino precisa falar HTTP em texto
claro (porta 80). Handshake SOCKS5 é excluído do throughput.
Saída: 0 se ao menos um proxy respondeu, 1 se nenhum, 2 em erro de uso.`;

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${flag} exige um valor`);
  return value;
}

function intArg(flag: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} deve ser inteiro entre ${min} e ${max}`);
  }
  return value;
}

export function parseHostPort(raw: string): { host: string; port: number } {
  const text = raw.trim();
  let host: string;
  let portText: string;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close === -1) throw new Error(`alvo inválido: ${raw}`);
    host = text.slice(1, close);
    const rest = text.slice(close + 1);
    if (!rest.startsWith(":")) throw new Error(`alvo sem porta: ${raw}`);
    portText = rest.slice(1);
  } else {
    const colon = text.lastIndexOf(":");
    if (colon === -1) throw new Error(`alvo sem porta: ${raw}`);
    host = text.slice(0, colon);
    portText = text.slice(colon + 1);
  }
  if (!host) throw new Error(`alvo sem host: ${raw}`);
  const port = intArg("--target", portText, 1, 65535);
  return { host, port };
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const config: BenchConfig = { ...DEFAULT_CONFIG };
  const options: CliOptions = {
    proxiesPath: "proxies.txt",
    jsonPath: null,
    csvPath: null,
    quiet: false,
    allowMush: false,
    help: false,
    config,
  };

  const args = [...argv];
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    const value = (): string => {
      if (inline !== undefined) return inline;
      const v = takeValue(args, i, flag);
      i++;
      return v;
    };

    switch (flag) {
      case "--proxies":
        options.proxiesPath = value();
        break;
      case "--target": {
        const target = parseHostPort(value());
        config.targetHost = target.host;
        config.targetPort = target.port;
        break;
      }
      case "--samples":
        config.samples = intArg(flag, value(), 1, 1000);
        break;
      case "--timeout":
        config.timeoutMs = intArg(flag, value(), 50, 600_000);
        break;
      case "--concurrency":
        config.concurrency = intArg(flag, value(), 1, 256);
        break;
      case "--bytes":
        config.bytes = intArg(flag, value(), 1, 1_073_741_824);
        break;
      case "--path":
        config.httpPath = value();
        break;
      case "--gap":
        config.gapMs = intArg(flag, value(), 0, 60_000);
        break;
      case "--json":
        options.jsonPath = value();
        break;
      case "--csv":
        options.csvPath = value();
        break;
      case "--allow-mush":
        options.allowMush = true;
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`opção desconhecida: ${flag}`);
    }
  }

  return options;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

export async function main(
  argv: readonly string[],
  io: CliIo = defaultIo,
): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (err) {
    io.stderr(`erro: ${errorMessage(err)}`);
    io.stderr("use --help para ver as opções");
    return 2;
  }

  if (options.help) {
    io.stdout(HELP);
    return 0;
  }

  const cfg = options.config;
  if (isMushTarget(cfg.targetHost) && !options.allowMush) {
    io.stderr(
      `erro: alvo ${cfg.targetHost} é o Mush; use --allow-mush se for intencional`,
    );
    return 2;
  }

  let text: string;
  try {
    text = await readFile(options.proxiesPath, "utf8");
  } catch (err) {
    io.stderr(`erro: não foi possível ler ${options.proxiesPath}: ${errorMessage(err)}`);
    return 2;
  }

  const { proxies, invalid } = parseProxies(text);
  for (const bad of invalid) {
    io.stderr(`aviso: linha ${bad.line} ignorada (${bad.reason}): ${bad.masked}`);
  }
  if (proxies.length === 0) {
    io.stderr(`erro: nenhum proxy válido em ${options.proxiesPath}`);
    return 1;
  }

  io.stdout(
    `net-bench: ${proxies.length} proxies, alvo ${cfg.targetHost}:${cfg.targetPort}, ` +
      `${cfg.samples} amostras, concorrência ${cfg.concurrency}, timeout ${cfg.timeoutMs} ms`,
  );

  const startedAt = performance.now();
  const results = await benchProxies(proxies, cfg);
  const elapsedMs = performance.now() - startedAt;
  const report = buildReport(results, cfg, elapsedMs);

  if (!options.quiet) io.stdout(formatTable(results));
  io.stdout(formatSummary(report.summary, report.target, elapsedMs));

  if (options.jsonPath) {
    try {
      await writeFile(options.jsonPath, resultsToJson(report), "utf8");
      io.stdout(`json: ${options.jsonPath}`);
    } catch (err) {
      io.stderr(`erro ao escrever JSON: ${errorMessage(err)}`);
      return 2;
    }
  }
  if (options.csvPath) {
    try {
      await writeFile(options.csvPath, resultsToCsv(results), "utf8");
      io.stdout(`csv: ${options.csvPath}`);
    } catch (err) {
      io.stderr(`erro ao escrever CSV: ${errorMessage(err)}`);
      return 2;
    }
  }

  return results.some((r) => r.status !== "failed") ? 0 : 1;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
