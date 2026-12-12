import { SocksClient } from "socks";

/**
 * Parsed SOCKS5 proxy endpoint from `host:port:user:pass` format.
 */
export interface ProxyEndpoint {
  /** Unique identifier in `host:port` format. */
  id: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** Optional ASN identifier (e.g. "AS15169" or "15169"). */
  asn?: string;
  /** Optional ASN/ISP organization name. */
  asnName?: string;
  /** Optional ISO country code (e.g. "BR"). */
  country?: string;
  /** Optional flag indicating datacenter/hosting ASN. */
  isHosting?: boolean;
}

export interface ProxyProbeTarget {
  host: string;
  port: number;
}

export interface ProxyConnectResult {
  latencyMs: number;
  close?: () => void;
}

/**
 * Dependency-injected connector used to test a proxy without hardcoding network I/O.
 */
export type ProxyConnector = (
  proxy: ProxyEndpoint,
  target: ProxyProbeTarget,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<void | ProxyConnectResult>;

export type ProxyFailureReason =
  | "connect_error"
  | "timeout"
  | "vpn_kick"
  | "kick"
  | "unknown";

export interface BackoffConfig {
  /** Base delay in milliseconds for the first failure. Default: 1000. */
  baseMs: number;
  /** Maximum delay cap in milliseconds. Default: 60000. */
  maxMs: number;
  /** Fractional jitter applied around the exponential delay (0..1). Default: 0.3. */
  jitterRatio: number;
}

export interface HealthScoreConfig {
  /** Initial score for newly registered proxies (0..100). Default: 80. */
  initialScore: number;
  /** Minimum score required for a proxy to be considered available. Default: 10. */
  minScore: number;
  /** Penalty applied on normal failures. Default: 20. */
  failurePenalty: number;
  /** Penalty applied when a proxy is kicked for VPN/ASN. Default: 50. */
  vpnKickPenalty: number;
  /** Whether a VPN/ASN kick immediately marks the proxy as banned. Default: false. */
  banOnVpnKick: boolean;
  /** Cooldown duration in ms before a temporary ban can auto-recover. Default: 300_000 (5 min). */
  banCooldownMs: number;
  /** Score restored when a proxy is unbanned after cooldown. Default: 40. */
  unbanRecoveryScore: number;
  /** Exponential moving average alpha for latency tracking (0..1). Default: 0.3. */
  latencyEmaAlpha: number;
}

export interface ProxyHealthState {
  id: string;
  endpoint: ProxyEndpoint;
  score: number;
  consecutiveFailures: number;
  totalSuccesses: number;
  totalFailures: number;
  lastLatencyMs: number | null;
  avgLatencyMs: number | null;
  cooldownUntil: number;
  lastCheckedAt: number | null;
  lastError: string | null;
  banned: boolean;
  /** Epoch ms when a temporary ban expires and can auto-unban; null if not banned or permanent. */
  bannedUntil: number | null;
  /** Total number of times this proxy has been banned. */
  banCount: number;
}

export interface ProxyHealthMetrics {
  total: number;
  healthy: number;
  inCooldown: number;
  banned: number;
  permanentlyBanned: number;
  recoverableBans: number;
  totalSuccesses: number;
  totalFailures: number;
  successRate: number;
  averageScore: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  uniqueAsns: number;
  asnDistribution: Record<string, number>;
}

export interface AsnDiversityOptions {
  /** Maximum allowed share (0..1) of proxies in a single ASN. Default: 0.35. */
  maxSharePerAsn?: number;
  /** Minimum number of distinct ASNs expected when pool has >= 2 known-ASN proxies. Default: 2. */
  minUniqueAsns?: number;
  /** Whether to evaluate only currently available (healthy) proxies. Default: true. */
  onlyAvailable?: boolean;
}

export interface AsnDistributionEntry {
  asn: string;
  asnName?: string;
  count: number;
  share: number;
}

export interface AsnDiversityReport {
  totalChecked: number;
  knownAsnCount: number;
  unknownAsnCount: number;
  uniqueAsns: number;
  dominantAsn: AsnDistributionEntry | null;
  distribution: AsnDistributionEntry[];
  concentratedAsns: string[];
  diverse: boolean;
  warnings: string[];
}

export interface ProxyHealthResult {
  proxyId: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
  checkedAt: number;
}

export interface ProxyHealthMonitorOptions {
  connector?: ProxyConnector;
  defaultTarget?: ProxyProbeTarget;
  defaultTimeoutMs?: number;
  backoff?: Partial<BackoffConfig>;
  scoring?: Partial<HealthScoreConfig>;
  now?: () => number;
  rng?: () => number;
}

export const DEFAULT_PROBE_TARGET: ProxyProbeTarget = {
  host: "1.1.1.1",
  port: 443,
};

export const DEFAULT_BACKOFF_CONFIG: BackoffConfig = {
  baseMs: 1_000,
  maxMs: 60_000,
  jitterRatio: 0.3,
};

export const DEFAULT_HEALTH_SCORE_CONFIG: HealthScoreConfig = {
  initialScore: 80,
  minScore: 10,
  failurePenalty: 20,
  vpnKickPenalty: 50,
  banOnVpnKick: false,
  banCooldownMs: 300_000,
  unbanRecoveryScore: 40,
  latencyEmaAlpha: 0.3,
};

/**
 * Builds the canonical identifier for a proxy endpoint (`host:port`).
 */
export function formatProxyId(proxy: Pick<ProxyEndpoint, "host" | "port">): string {
  return `${proxy.host}:${proxy.port}`;
}

/**
 * Parses a single proxy line in `host:port:user:pass` (or `host:port`) format.
 * Throws a descriptive error if the format or port is invalid.
 */
export function parseProxyLine(rawLine: string): ProxyEndpoint {
  const line = rawLine.trim();
  if (!line) {
    throw new Error("Proxy line is empty");
  }

  // Accepted: `host:port` (2 parts) or `host:port:user[:pass...]` (4+).
  const parts = line.split(":");
  if (parts.length < 2 || parts.length === 3) {
    throw new Error(`Invalid proxy format (expected host:port:user:pass): "${line}"`);
  }

  const host = parts[0]?.trim() ?? "";
  const portStr = parts[1]?.trim() ?? "";
  if (!host) {
    throw new Error(`Invalid proxy host in line: "${line}"`);
  }

  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid proxy port "${portStr}" in line: "${line}"`);
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Proxy port out of range (1-65535): ${port}`);
  }

  const id = formatProxyId({ host, port });

  if (parts.length === 2) {
    return { id, host, port };
  }

  const username = parts[2]?.trim() ?? "";
  // Preserve colons inside passwords if any exist.
  const password = parts.slice(3).join(":");
  if (!username) {
    throw new Error(`Missing proxy username in line: "${line}"`);
  }

  return { id, host, port, username, password };
}

/**
 * Parses a multi-line proxy list, skipping blank lines, `#` comments, and duplicate `host:port` entries.
 */
export function parseProxyList(content: string): {
  proxies: ProxyEndpoint[];
  errors: Array<{ lineNumber: number; line: string; error: string }>;
} {
  const proxies: ProxyEndpoint[] = [];
  const errors: Array<{ lineNumber: number; line: string; error: string }> = [];
  const seen = new Set<string>();

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    try {
      const parsed = parseProxyLine(trimmed);
      if (!seen.has(parsed.id)) {
        seen.add(parsed.id);
        proxies.push(parsed);
      }
    } catch (err) {
      errors.push({
        lineNumber: i + 1,
        line: trimmed,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { proxies, errors };
}

/**
 * Loads and parses proxies from a file on disk using Bun's file API.
 */
export async function loadProxiesFromFile(filePath: string): Promise<ProxyEndpoint[]> {
  const text = await Bun.file(filePath).text();
  const { proxies } = parseProxyList(text);
  return proxies;
}

/**
 * Computes exponential backoff with symmetric jitter for a 1-based failure attempt.
 */
export function computeBackoffMs(
  attempt: number,
  config: Partial<BackoffConfig> = {},
  rng: () => number = Math.random,
): number {
  const merged = { ...DEFAULT_BACKOFF_CONFIG, ...config };
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponential = Math.min(merged.maxMs, merged.baseMs * 2 ** (safeAttempt - 1));
  const jitter = Math.max(0, Math.min(1, merged.jitterRatio));

  if (jitter === 0) {
    return Math.round(exponential);
  }

  // Symmetric jitter in [1 - jitter, 1 + jitter], clamped to [0, maxMs].
  const factor = 1 - jitter + rng() * (2 * jitter);
  return Math.max(0, Math.min(merged.maxMs, Math.round(exponential * factor)));
}

/**
 * Default SOCKS5 connector backed by the `socks` package.
 * Performs a SOCKS5 handshake to the probe target and immediately closes the socket.
 */
export function createSocksProxyConnector(): ProxyConnector {
  return async (proxy, target, timeoutMs, signal) => {
    const startedAt = performance.now();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    if (combinedSignal.aborted) {
      throw new Error("Proxy probe aborted before start");
    }

    let abortListener: (() => void) | undefined;

    const connectPromise = SocksClient.createConnection({
      proxy: {
        host: proxy.host,
        port: proxy.port,
        type: 5,
        ...(proxy.username !== undefined ? { userId: proxy.username } : {}),
        ...(proxy.password !== undefined ? { password: proxy.password } : {}),
      },
      command: "connect",
      destination: {
        host: target.host,
        port: target.port,
      },
      timeout: timeoutMs,
    });

    const abortPromise = new Promise<never>((_, reject) => {
      abortListener = () => {
        reject(new Error(`Proxy health check timed out after ${timeoutMs}ms`));
      };
      combinedSignal.addEventListener("abort", abortListener, { once: true });
    });

    try {
      const info = await Promise.race([connectPromise, abortPromise]);
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      info.socket.destroy();
      return { latencyMs };
    } finally {
      if (abortListener) {
        combinedSignal.removeEventListener("abort", abortListener);
      }
      // Ensure late-resolving sockets don't leak if abort won the race.
      connectPromise
        .then((info) => {
          if (combinedSignal.aborted) {
            info.socket.destroy();
          }
        })
        .catch(() => {
          // Handled by caller or ignored after abort.
        });
    }
  };
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function latencyReward(latencyMs: number): number {
  if (latencyMs <= 150) return 10;
  if (latencyMs <= 400) return 6;
  return 2;
}

/**
 * Checks whether a proxy is eligible for assignment at the given timestamp.
 */
export function isProxyAvailable(
  state: ProxyHealthState,
  nowMs: number = Date.now(),
  minScore: number = DEFAULT_HEALTH_SCORE_CONFIG.minScore,
): boolean {
  const banExpired =
    state.banned && state.bannedUntil !== null && state.bannedUntil <= nowMs;
  if (state.banned && !banExpired) {
    return false;
  }
  return state.cooldownUntil <= nowMs && (banExpired || state.score >= minScore);
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? null;
}

/**
 * Evaluates ASN diversity across a list of proxies or health states to detect
 * single-provider/datacenter concentration risks.
 */
export function checkAsnDiversity(
  items: ReadonlyArray<ProxyEndpoint | ProxyHealthState>,
  options: AsnDiversityOptions = {},
): AsnDiversityReport {
  const maxShare = Math.max(0.05, Math.min(1, options.maxSharePerAsn ?? 0.35));
  const totalChecked = items.length;
  const counts = new Map<string, { asnName?: string; count: number }>();
  let unknownAsnCount = 0;

  for (const item of items) {
    const endpoint = "endpoint" in item ? item.endpoint : item;
    const rawAsn = endpoint.asn?.trim();
    if (!rawAsn) {
      unknownAsnCount += 1;
      continue;
    }
    const existing = counts.get(rawAsn);
    if (existing) {
      existing.count += 1;
      if (!existing.asnName && endpoint.asnName) {
        existing.asnName = endpoint.asnName;
      }
    } else {
      counts.set(rawAsn, { asnName: endpoint.asnName, count: 1 });
    }
  }

  const knownAsnCount = totalChecked - unknownAsnCount;
  const distribution: AsnDistributionEntry[] = Array.from(counts.entries())
    .map(([asn, info]) => ({
      asn,
      ...(info.asnName ? { asnName: info.asnName } : {}),
      count: info.count,
      share: knownAsnCount > 0 ? Number((info.count / knownAsnCount).toFixed(4)) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.asn.localeCompare(b.asn));

  const dominantAsn = distribution[0] ?? null;
  const concentratedAsns =
    knownAsnCount >= 2
      ? distribution.filter((entry) => entry.share > maxShare).map((entry) => entry.asn)
      : [];

  const minUnique = options.minUniqueAsns ?? (knownAsnCount >= 2 ? 2 : 1);
  const uniqueAsns = distribution.length;
  const warnings: string[] = [];

  if (totalChecked > 0 && knownAsnCount === 0) {
    warnings.push("No ASN metadata available on proxies; diversity cannot be verified");
  }
  if (knownAsnCount >= 2 && uniqueAsns < minUnique) {
    warnings.push(`Low ASN diversity: ${uniqueAsns} unique ASN(s) < minimum ${minUnique}`);
  }
  for (const entry of distribution) {
    if (knownAsnCount >= 2 && entry.share > maxShare) {
      warnings.push(
        `ASN ${entry.asn}${entry.asnName ? ` (${entry.asnName})` : ""} holds ${Math.round(entry.share * 100)}% of proxies (limit ${Math.round(maxShare * 100)}%)`,
      );
    }
  }

  const diverse =
    knownAsnCount === 0
      ? false
      : uniqueAsns >= minUnique && concentratedAsns.length === 0;

  return {
    totalChecked,
    knownAsnCount,
    unknownAsnCount,
    uniqueAsns,
    dominantAsn,
    distribution,
    concentratedAsns,
    diverse,
    warnings,
  };
}

/**
 * Tracks health, latency, score, and cooldown/backoff state for a set of proxies.
 */
export class ProxyHealthMonitor {
  private readonly states = new Map<string, ProxyHealthState>();
  private readonly connector: ProxyConnector;
  private readonly defaultTarget: ProxyProbeTarget;
  private readonly defaultTimeoutMs: number;
  private readonly backoffConfig: BackoffConfig;
  private readonly scoreConfig: HealthScoreConfig;
  private readonly now: () => number;
  private readonly rng: () => number;

  constructor(
    proxies: ProxyEndpoint[] = [],
    options: ProxyHealthMonitorOptions = {},
  ) {
    this.connector = options.connector ?? createSocksProxyConnector();
    this.defaultTarget = options.defaultTarget ?? DEFAULT_PROBE_TARGET;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5_000;
    this.backoffConfig = { ...DEFAULT_BACKOFF_CONFIG, ...options.backoff };
    this.scoreConfig = { ...DEFAULT_HEALTH_SCORE_CONFIG, ...options.scoring };
    this.now = options.now ?? (() => Date.now());
    this.rng = options.rng ?? Math.random;

    this.registerMany(proxies);
  }

  register(proxy: ProxyEndpoint): ProxyHealthState {
    const existing = this.states.get(proxy.id);
    if (existing) {
      return existing;
    }

    const state: ProxyHealthState = {
      id: proxy.id,
      endpoint: proxy,
      score: clampScore(this.scoreConfig.initialScore),
      consecutiveFailures: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      lastLatencyMs: null,
      avgLatencyMs: null,
      cooldownUntil: 0,
      lastCheckedAt: null,
      lastError: null,
      banned: false,
      bannedUntil: null,
      banCount: 0,
    };

    this.states.set(proxy.id, state);
    return state;
  }

  registerMany(proxies: ProxyEndpoint[]): void {
    for (const proxy of proxies) {
      this.register(proxy);
    }
  }

  unregister(proxyId: string): boolean {
    return this.states.delete(proxyId);
  }

  getState(proxyId: string): ProxyHealthState | undefined {
    return this.states.get(proxyId);
  }

  getAllStates(): ProxyHealthState[] {
    return Array.from(this.states.values());
  }

  isAvailable(proxyId: string): boolean {
    const state = this.states.get(proxyId);
    if (!state) return false;
    const currentNow = this.now();
    if (state.banned && state.bannedUntil !== null && state.bannedUntil <= currentNow) {
      this.unban(proxyId);
    }
    return isProxyAvailable(state, currentNow, this.scoreConfig.minScore);
  }

  recordSuccess(proxyId: string, latencyMs: number): ProxyHealthState {
    const state = this.requireState(proxyId);
    const currentNow = this.now();
    const safeLatency = Math.max(0, Math.round(latencyMs));

    state.consecutiveFailures = 0;
    state.totalSuccesses += 1;
    state.cooldownUntil = 0;
    state.lastError = null;
    state.lastCheckedAt = currentNow;
    state.lastLatencyMs = safeLatency;
    state.avgLatencyMs =
      state.avgLatencyMs === null
        ? safeLatency
        : Math.round(
            state.avgLatencyMs * (1 - this.scoreConfig.latencyEmaAlpha) +
              safeLatency * this.scoreConfig.latencyEmaAlpha,
          );
    state.score = clampScore(state.score + latencyReward(safeLatency));

    return state;
  }

  recordFailure(
    proxyId: string,
    reason: ProxyFailureReason = "unknown",
    errorMessage?: string,
  ): { state: ProxyHealthState; backoffMs: number } {
    const state = this.requireState(proxyId);
    const currentNow = this.now();

    state.consecutiveFailures += 1;
    state.totalFailures += 1;
    state.lastCheckedAt = currentNow;
    state.lastError = errorMessage ?? reason;

    const penalty =
      reason === "vpn_kick"
        ? this.scoreConfig.vpnKickPenalty
        : this.scoreConfig.failurePenalty;
    state.score = clampScore(state.score - penalty);

    if (reason === "vpn_kick" && this.scoreConfig.banOnVpnKick) {
      state.banned = true;
      state.banCount += 1;
      state.bannedUntil = currentNow + this.scoreConfig.banCooldownMs;
      state.cooldownUntil = state.bannedUntil;
      return { state, backoffMs: this.scoreConfig.banCooldownMs };
    }

    const backoffMs = computeBackoffMs(
      state.consecutiveFailures,
      this.backoffConfig,
      this.rng,
    );
    state.cooldownUntil = currentNow + backoffMs;

    return { state, backoffMs };
  }

  /**
   * Bans a proxy for `durationMs` (defaults to `banCooldownMs`).
   * Pass `Infinity` for a permanent ban that will not auto-recover.
   */
  ban(proxyId: string, reason = "banned", durationMs?: number): ProxyHealthState {
    const state = this.requireState(proxyId);
    const currentNow = this.now();
    const effectiveDuration = durationMs ?? this.scoreConfig.banCooldownMs;

    state.banned = true;
    state.banCount += 1;
    state.score = 0;
    state.lastError = reason;
    state.lastCheckedAt = currentNow;
    state.bannedUntil =
      Number.isFinite(effectiveDuration) && effectiveDuration >= 0
        ? currentNow + effectiveDuration
        : null;
    if (state.bannedUntil !== null) {
      state.cooldownUntil = Math.max(state.cooldownUntil, state.bannedUntil);
    }

    return state;
  }

  /**
   * Unbans a proxy and restores a recovery score so it can be re-evaluated or acquired.
   */
  unban(proxyId: string, recoveryScore?: number): ProxyHealthState {
    const state = this.requireState(proxyId);
    state.banned = false;
    state.bannedUntil = null;
    state.cooldownUntil = 0;
    state.consecutiveFailures = 0;
    state.lastError = null;
    state.score = clampScore(
      Math.max(state.score, recoveryScore ?? this.scoreConfig.unbanRecoveryScore),
    );
    return state;
  }

  /**
   * Unbans all proxies whose temporary ban cooldown has expired.
   * Returns the list of recovered proxy IDs.
   */
  recoverBanned(nowMs: number = this.now()): string[] {
    const recovered: string[] = [];
    for (const state of this.states.values()) {
      if (state.banned && state.bannedUntil !== null && state.bannedUntil <= nowMs) {
        this.unban(state.id);
        recovered.push(state.id);
      }
    }
    return recovered;
  }

  /**
   * Computes aggregated health, latency, ban recovery, and ASN metrics for the pool.
   */
  getMetrics(): ProxyHealthMetrics {
    const currentNow = this.now();
    this.recoverBanned(currentNow);

    const states = this.getAllStates();
    let healthy = 0;
    let inCooldown = 0;
    let banned = 0;
    let permanentlyBanned = 0;
    let recoverableBans = 0;
    let totalSuccesses = 0;
    let totalFailures = 0;
    let scoreSum = 0;
    const latencies: number[] = [];
    const asnDistribution: Record<string, number> = {};

    for (const state of states) {
      scoreSum += state.score;
      totalSuccesses += state.totalSuccesses;
      totalFailures += state.totalFailures;

      if (state.avgLatencyMs !== null) {
        latencies.push(state.avgLatencyMs);
      } else if (state.lastLatencyMs !== null) {
        latencies.push(state.lastLatencyMs);
      }

      const asn = state.endpoint.asn?.trim();
      if (asn) {
        asnDistribution[asn] = (asnDistribution[asn] ?? 0) + 1;
      }

      if (state.banned) {
        banned += 1;
        if (state.bannedUntil === null) {
          permanentlyBanned += 1;
        } else {
          recoverableBans += 1;
        }
      } else if (state.cooldownUntil > currentNow) {
        inCooldown += 1;
      } else if (state.score >= this.scoreConfig.minScore) {
        healthy += 1;
      }
    }

    latencies.sort((a, b) => a - b);
    const totalChecks = totalSuccesses + totalFailures;

    return {
      total: states.length,
      healthy,
      inCooldown,
      banned,
      permanentlyBanned,
      recoverableBans,
      totalSuccesses,
      totalFailures,
      successRate: totalChecks > 0 ? Number((totalSuccesses / totalChecks).toFixed(4)) : 1,
      averageScore: states.length > 0 ? Math.round(scoreSum / states.length) : 0,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      uniqueAsns: Object.keys(asnDistribution).length,
      asnDistribution,
    };
  }

  /**
   * Executes a health check probe against a single proxy with a hard timeout.
   */
  async checkOne(
    proxyId: string,
    options: { target?: ProxyProbeTarget; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ProxyHealthResult> {
    const state = this.requireState(proxyId);
    const target = options.target ?? this.defaultTarget;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = this.now();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const externalSignal = options.signal;

    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
        reject(new Error(`Health check timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([
        this.connector(state.endpoint, target, timeoutMs, controller.signal),
        timeoutPromise,
      ]);

      const measuredLatency =
        result && typeof result === "object" && typeof result.latencyMs === "number"
          ? result.latencyMs
          : Math.max(1, this.now() - startedAt);

      if (result && typeof result === "object" && result.close) {
        result.close();
      }

      this.recordSuccess(proxyId, measuredLatency);
      return {
        proxyId,
        ok: true,
        latencyMs: measuredLatency,
        checkedAt: this.now(),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = message.toLowerCase().includes("timed out") || message.toLowerCase().includes("timeout");
      this.recordFailure(proxyId, isTimeout ? "timeout" : "connect_error", message);
      return {
        proxyId,
        ok: false,
        latencyMs: Math.max(0, this.now() - startedAt),
        error: message,
        checkedAt: this.now(),
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  /**
   * Runs health checks across all registered proxies with bounded concurrency.
   */
  async checkAll(
    options: {
      target?: ProxyProbeTarget;
      timeoutMs?: number;
      concurrency?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ProxyHealthResult[]> {
    const ids = Array.from(this.states.keys());
    if (ids.length === 0) return [];

    const concurrency = Math.max(1, Math.min(options.concurrency ?? 10, ids.length));
    const results: ProxyHealthResult[] = new Array(ids.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < ids.length) {
        const index = cursor;
        cursor += 1;
        const id = ids[index];
        if (!id) continue;
        results[index] = await this.checkOne(id, {
          target: options.target,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results;
  }

  private requireState(proxyId: string): ProxyHealthState {
    const state = this.states.get(proxyId);
    if (!state) {
      throw new Error(`Unknown proxy "${proxyId}"`);
    }
    return state;
  }
}
