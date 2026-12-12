import { SocksClient, type SocksProxy } from "socks";
import { isMushTarget } from "./net-bench.ts";

export interface TorProbeOptions {
  proxyHost: string;
  proxyPort: number;
  targetHost: string;
  targetPort: number;
  timeoutMs: number;
  samples: number;
  userId?: string;
  password?: string;
}

export interface TorProbeSample {
  attempt: number;
  ok: boolean;
  rttMs: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface TorProbeReport {
  proxy: { host: string; port: number };
  target: { host: string; port: number };
  samples: TorProbeSample[];
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    minMs: number | null;
    avgMs: number | null;
    maxMs: number | null;
    jitterMs: number | null;
    reachable: boolean;
  };
}

export const DEFAULT_TOR_PROBE_OPTIONS: TorProbeOptions = {
  proxyHost: "127.0.0.1",
  proxyPort: 9050,
  targetHost: "check.torproject.org",
  targetPort: 443,
  timeoutMs: 8000,
  samples: 3,
};

/**
 * Guardrail: prevents accidentally probing Mush servers.
 * Reuses the canonical guard from `net-bench` (IP, `mush.com.br`, `*.mush.com.br`).
 */
export const isBlockedTarget = isMushTarget;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractErrorInfo(err: unknown): { code?: string; message: string } {
  if (err instanceof Error) {
    const withCode = err as Error & { code?: unknown };
    const code = typeof withCode.code === "string" ? withCode.code : undefined;
    return { code, message: err.message };
  }
  return { message: String(err) };
}

/**
 * Performs a single SOCKS5 CONNECT probe through the configured proxy.
 */
export async function probeTorOnce(
  options: TorProbeOptions,
  attempt = 1,
): Promise<TorProbeSample> {
  if (isBlockedTarget(options.targetHost)) {
    throw new Error(`Refusing to probe blocked target: ${options.targetHost}`);
  }

  const proxy: SocksProxy = {
    host: options.proxyHost,
    port: options.proxyPort,
    type: 5,
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    ...(options.password !== undefined ? { password: options.password } : {}),
  };

  const startedAt = performance.now();

  try {
    const info = await SocksClient.createConnection({
      proxy,
      command: "connect",
      destination: {
        host: options.targetHost,
        port: options.targetPort,
      },
      timeout: options.timeoutMs,
    });

    const rttMs = round2(performance.now() - startedAt);
    info.socket.destroy();

    return {
      attempt,
      ok: true,
      rttMs,
    };
  } catch (err) {
    const rttMs = round2(performance.now() - startedAt);
    const { code, message } = extractErrorInfo(err);
    return {
      attempt,
      ok: false,
      rttMs,
      ...(code !== undefined ? { errorCode: code } : {}),
      errorMessage: message,
    };
  }
}

/**
 * Runs N SOCKS5 probes sequentially and computes latency/jitter summary.
 */
export async function runTorProbe(
  partial: Partial<TorProbeOptions> = {},
): Promise<TorProbeReport> {
  const options: TorProbeOptions = {
    ...DEFAULT_TOR_PROBE_OPTIONS,
    ...partial,
  };

  if (isBlockedTarget(options.targetHost)) {
    throw new Error(`Refusing to probe blocked target: ${options.targetHost}`);
  }

  const total = Math.max(1, options.samples);
  const samples: TorProbeSample[] = [];

  for (let i = 1; i <= total; i += 1) {
    const sample = await probeTorOnce(options, i);
    samples.push(sample);
  }

  const okRtts = samples.filter((s) => s.ok).map((s) => s.rttMs);
  const succeeded = okRtts.length;
  const failed = total - succeeded;

  const minMs = succeeded > 0 ? Math.min(...okRtts) : null;
  const maxMs = succeeded > 0 ? Math.max(...okRtts) : null;
  const avgMs =
    succeeded > 0
      ? round2(okRtts.reduce((acc, v) => acc + v, 0) / succeeded)
      : null;
  const jitterMs =
    minMs !== null && maxMs !== null
      ? round2(maxMs - minMs)
      : null;

  return {
    proxy: { host: options.proxyHost, port: options.proxyPort },
    target: { host: options.targetHost, port: options.targetPort },
    samples,
    summary: {
      total,
      succeeded,
      failed,
      minMs,
      avgMs,
      maxMs,
      jitterMs,
      reachable: succeeded > 0,
    },
  };
}

export interface CliParseResult {
  options: TorProbeOptions;
  json: boolean;
}

export function parseCliArgs(argv: string[]): CliParseResult {
  const options: TorProbeOptions = { ...DEFAULT_TOR_PROBE_OPTIONS };
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--json") {
      json = true;
    } else if (arg === "--host" && next) {
      options.proxyHost = next;
      i += 1;
    } else if (arg === "--port" && next) {
      options.proxyPort = Number(next);
      i += 1;
    } else if (arg === "--target-host" && next) {
      options.targetHost = next;
      i += 1;
    } else if (arg === "--target-port" && next) {
      options.targetPort = Number(next);
      i += 1;
    } else if (arg === "--samples" && next) {
      options.samples = Number(next);
      i += 1;
    } else if (arg === "--timeout" && next) {
      options.timeoutMs = Number(next);
      i += 1;
    } else if (arg === "--user" && next) {
      options.userId = next;
      i += 1;
    } else if (arg === "--pass" && next) {
      options.password = next;
      i += 1;
    }
  }

  return { options, json };
}

function formatReport(report: TorProbeReport): string {
  const lines: string[] = [
    `Tor SOCKS5 Probe -> ${report.proxy.host}:${report.proxy.port} (target ${report.target.host}:${report.target.port})`,
  ];

  for (const s of report.samples) {
    if (s.ok) {
      lines.push(`  [#${s.attempt}] OK (${s.rttMs} ms)`);
    } else {
      const code = s.errorCode ? `${s.errorCode}: ` : "";
      lines.push(`  [#${s.attempt}] FAIL (${s.rttMs} ms) - ${code}${s.errorMessage ?? "unknown error"}`);
    }
  }

  const { summary } = report;
  if (summary.reachable) {
    lines.push(
      `Summary: ${summary.succeeded}/${summary.total} ok | min=${summary.minMs}ms avg=${summary.avgMs}ms max=${summary.maxMs}ms jitter=${summary.jitterMs}ms`,
    );
  } else {
    lines.push(
      `Summary: 0/${summary.total} ok — Tor SOCKS5 unreachable at ${report.proxy.host}:${report.proxy.port}`,
    );
  }

  return lines.join("\n");
}

if (import.meta.main) {
  const { options, json } = parseCliArgs(Bun.argv.slice(2));

  try {
    const report = await runTorProbe(options);
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatReport(report));
    }
    process.exit(report.summary.reachable ? 0 : 1);
  } catch (err) {
    const { message } = extractErrorInfo(err);
    console.error(`Error: ${message}`);
    process.exit(2);
  }
}
