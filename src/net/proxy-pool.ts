import {
  DEFAULT_HEALTH_SCORE_CONFIG,
  ProxyHealthMonitor,
  checkAsnDiversity,
  loadProxiesFromFile,
  parseProxyList,
  type AsnDiversityOptions,
  type AsnDiversityReport,
  type BackoffConfig,
  type HealthScoreConfig,
  type ProxyConnector,
  type ProxyEndpoint,
  type ProxyFailureReason,
  type ProxyHealthMetrics,
  type ProxyHealthResult,
  type ProxyHealthState,
  type ProxyProbeTarget,
} from "./proxy-health.ts";

export {
  checkAsnDiversity,
  computeBackoffMs,
  createSocksProxyConnector,
  formatProxyId,
  isProxyAvailable,
  loadProxiesFromFile,
  parseProxyLine,
  parseProxyList,
  ProxyHealthMonitor,
} from "./proxy-health.ts";

export type {
  AsnDistributionEntry,
  AsnDiversityOptions,
  AsnDiversityReport,
  BackoffConfig,
  HealthScoreConfig,
  ProxyConnector,
  ProxyConnectResult,
  ProxyEndpoint,
  ProxyFailureReason,
  ProxyHealthMetrics,
  ProxyHealthMonitorOptions,
  ProxyHealthResult,
  ProxyHealthState,
  ProxyProbeTarget,
} from "./proxy-health.ts";

export class NoAvailableProxyError extends Error {
  readonly username: string;

  constructor(username: string, reason = "No healthy, unassigned proxy available") {
    super(`Cannot assign proxy for "${username}": ${reason}`);
    this.name = "NoAvailableProxyError";
    this.username = username;
  }
}

/**
 * Optional qualification metadata returned by external qualifiers (e.g. `tools/proxy-qualify.ts`).
 */
export interface ProxyQualificationMetadata {
  qualified: boolean;
  asn?: string;
  asnName?: string;
  country?: string;
  isHosting?: boolean;
  isVpn?: boolean;
  reason?: string;
}

/**
 * Optional filter/qualifier predicate compatible with `tools/proxy-qualify.ts`.
 */
export type ProxyQualificationFilter = (
  proxy: ProxyEndpoint,
) => boolean | ProxyQualificationMetadata | Promise<boolean | ProxyQualificationMetadata>;

export interface ProxyFilterSummary {
  total: number;
  qualified: number;
  rejected: number;
  rejectedIds: string[];
}

export interface ProxyPoolOptions {
  /** Number of consecutive failures before rotating a bot off its sticky proxy. Default: 3. */
  maxFailuresBeforeRotate?: number;
  /** Whether a VPN/ASN kick triggers immediate rotation. Default: true. */
  rotateOnVpnKick?: boolean;
  /** Prefer spreading bot assignments across distinct ASNs when ASN metadata is present. Default: true. */
  preferAsnDiversity?: boolean;
  /** Minimum score required for assignment. Default: 10. */
  minScore?: number;
  /** Optional qualification filter (e.g. from `tools/proxy-qualify.ts`). */
  filter?: ProxyQualificationFilter;
  connector?: ProxyConnector;
  defaultProbeTarget?: ProxyProbeTarget;
  defaultTimeoutMs?: number;
  backoff?: Partial<BackoffConfig>;
  scoring?: Partial<HealthScoreConfig>;
  now?: () => number;
  rng?: () => number;
}

export interface FailureReportResult {
  rotated: boolean;
  previousProxyId: string | null;
  proxy: ProxyEndpoint | null;
  backoffMs: number;
  consecutiveFailures: number;
}

export interface ProxyPoolStats {
  total: number;
  available: number;
  assigned: number;
  inCooldown: number;
  banned: number;
  averageScore: number;
}

/**
 * Sticky SOCKS5 proxy pool guaranteeing 1-to-1 bot-to-proxy assignment (zero IP collisions),
 * health scoring, cooldowns with jittered exponential backoff, and rotation after N failures.
 */
export class ProxyPool {
  readonly monitor: ProxyHealthMonitor;
  private readonly botToProxy = new Map<string, string>();
  private readonly proxyToBot = new Map<string, string>();
  private readonly maxFailuresBeforeRotate: number;
  private readonly rotateOnVpnKick: boolean;
  private readonly preferAsnDiversity: boolean;
  private readonly minScore: number;
  private readonly now: () => number;

  constructor(proxies: ProxyEndpoint[] = [], options: ProxyPoolOptions = {}) {
    this.maxFailuresBeforeRotate = Math.max(1, options.maxFailuresBeforeRotate ?? 3);
    this.rotateOnVpnKick = options.rotateOnVpnKick ?? true;
    this.preferAsnDiversity = options.preferAsnDiversity ?? true;
    this.minScore = options.minScore ?? options.scoring?.minScore ?? DEFAULT_HEALTH_SCORE_CONFIG.minScore;
    this.now = options.now ?? (() => Date.now());

    this.monitor = new ProxyHealthMonitor(proxies, {
      connector: options.connector,
      defaultTarget: options.defaultProbeTarget,
      defaultTimeoutMs: options.defaultTimeoutMs,
      backoff: options.backoff,
      scoring: {
        ...options.scoring,
        minScore: this.minScore,
      },
      now: this.now,
      rng: options.rng,
    });
  }

  static async fromText(content: string, options: ProxyPoolOptions = {}): Promise<ProxyPool> {
    const { proxies } = parseProxyList(content);
    const pool = new ProxyPool(proxies, options);
    if (options.filter) {
      await pool.applyFilter(options.filter);
    }
    return pool;
  }

  static async fromFile(filePath: string, options: ProxyPoolOptions = {}): Promise<ProxyPool> {
    const proxies = await loadProxiesFromFile(filePath);
    const pool = new ProxyPool(proxies, options);
    if (options.filter) {
      await pool.applyFilter(options.filter);
    }
    return pool;
  }

  addProxies(proxies: ProxyEndpoint[]): void {
    this.monitor.registerMany(proxies);
  }

  removeProxy(proxyId: string): boolean {
    const assignedBot = this.proxyToBot.get(proxyId);
    if (assignedBot) {
      this.botToProxy.delete(assignedBot);
      this.proxyToBot.delete(proxyId);
    }
    return this.monitor.unregister(proxyId);
  }

  /**
   * Acquires a sticky proxy for `username`.
   * Returns the existing sticky proxy if still healthy/available; otherwise selects
   * the highest-scoring unassigned proxy. Never assigns the same IP to two bots.
   */
  acquire(username: string): ProxyEndpoint {
    const proxy = this.tryAcquire(username);
    if (!proxy) {
      throw new NoAvailableProxyError(username);
    }
    return proxy;
  }

  /**
   * Non-throwing variant of `acquire(username)`. Returns `null` when no proxy is available.
   */
  tryAcquire(username: string): ProxyEndpoint | null {
    const cleanUser = username.trim();
    if (!cleanUser) {
      throw new Error("Username must not be empty");
    }

    const existingId = this.botToProxy.get(cleanUser);
    if (existingId) {
      const state = this.monitor.getState(existingId);
      if (state && this.monitor.isAvailable(existingId)) {
        return state.endpoint;
      }
      // Sticky proxy became unavailable (cooldown/banned/low score); unbind before reassigning.
      this.unbind(cleanUser);
    }

    const candidate = this.pickBestAvailable(existingId);
    if (!candidate) {
      return null;
    }

    this.bind(cleanUser, candidate.id);
    return candidate.endpoint;
  }

  /**
   * Forces rotation of `username` onto a different available proxy.
   */
  rotate(username: string): ProxyEndpoint {
    const cleanUser = username.trim();
    const previousId = this.botToProxy.get(cleanUser);
    if (previousId) {
      this.unbind(cleanUser);
    }

    const candidate = this.pickBestAvailable(previousId);
    if (!candidate) {
      throw new NoAvailableProxyError(cleanUser, "No replacement proxy available for rotation");
    }

    this.bind(cleanUser, candidate.id);
    return candidate.endpoint;
  }

  /**
   * Releases the sticky proxy held by `username`, making it available to other bots.
   */
  release(username: string): boolean {
    return this.unbind(username.trim());
  }

  getAssignment(username: string): ProxyEndpoint | undefined {
    const proxyId = this.botToProxy.get(username.trim());
    if (!proxyId) return undefined;
    return this.monitor.getState(proxyId)?.endpoint;
  }

  listAssignments(): Array<{ username: string; proxyId: string }> {
    return Array.from(this.botToProxy.entries()).map(([username, proxyId]) => ({
      username,
      proxyId,
    }));
  }

  reportSuccess(username: string, latencyMs: number): ProxyHealthState | undefined {
    const proxyId = this.botToProxy.get(username.trim());
    if (!proxyId) return undefined;
    return this.monitor.recordSuccess(proxyId, latencyMs);
  }

  /**
   * Records a failure for the bot's current sticky proxy.
   * Keeps the sticky binding with backoff cooldown until `maxFailuresBeforeRotate` is reached
   * (or immediately on `vpn_kick` when `rotateOnVpnKick` is enabled), then rotates.
   */
  reportFailure(
    username: string,
    reason: ProxyFailureReason = "unknown",
    errorMessage?: string,
  ): FailureReportResult {
    const cleanUser = username.trim();
    const currentId = this.botToProxy.get(cleanUser) ?? null;
    if (!currentId) {
      return {
        rotated: false,
        previousProxyId: null,
        proxy: null,
        backoffMs: 0,
        consecutiveFailures: 0,
      };
    }

    const { state, backoffMs } = this.monitor.recordFailure(currentId, reason, errorMessage);
    const shouldRotate =
      (reason === "vpn_kick" && this.rotateOnVpnKick) ||
      state.consecutiveFailures >= this.maxFailuresBeforeRotate ||
      state.banned ||
      state.score < this.minScore;

    if (!shouldRotate) {
      return {
        rotated: false,
        previousProxyId: currentId,
        proxy: state.endpoint,
        backoffMs,
        consecutiveFailures: state.consecutiveFailures,
      };
    }

    this.unbind(cleanUser);
    const nextCandidate = this.pickBestAvailable(currentId);
    if (nextCandidate) {
      this.bind(cleanUser, nextCandidate.id);
    }

    return {
      rotated: true,
      previousProxyId: currentId,
      proxy: nextCandidate ? nextCandidate.endpoint : null,
      backoffMs,
      consecutiveFailures: state.consecutiveFailures,
    };
  }

  async healthCheckAll(
    options: {
      target?: ProxyProbeTarget;
      timeoutMs?: number;
      concurrency?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ProxyHealthResult[]> {
    return this.monitor.checkAll(options);
  }

  getHealth(proxyId: string): ProxyHealthState | undefined {
    return this.monitor.getState(proxyId);
  }

  getAllHealth(): ProxyHealthState[] {
    return this.monitor.getAllStates();
  }

  /**
   * Unbans a specific proxy and restores its recovery score.
   */
  unban(proxyId: string, recoveryScore?: number): ProxyHealthState {
    return this.monitor.unban(proxyId, recoveryScore);
  }

  /**
   * Automatically unbans any proxies whose ban cooldown has expired.
   */
  recoverBanned(): string[] {
    return this.monitor.recoverBanned(this.now());
  }

  /**
   * Returns aggregated health, latency, ban recovery, and ASN distribution metrics.
   */
  getHealthMetrics(): ProxyHealthMetrics {
    return this.monitor.getMetrics();
  }

  /**
   * Evaluates ASN diversity across the pool (by default only currently available proxies).
   */
  checkAsnDiversity(options: AsnDiversityOptions = {}): AsnDiversityReport {
    this.monitor.recoverBanned(this.now());
    const onlyAvailable = options.onlyAvailable ?? true;
    const states = this.monitor
      .getAllStates()
      .filter((state) => !onlyAvailable || this.monitor.isAvailable(state.id));
    return checkAsnDiversity(states, options);
  }

  /**
   * Applies an optional qualification filter (e.g. from `tools/proxy-qualify.ts`)
   * to enrich ASN/geo metadata and permanently disqualify hosting/VPN/blocked proxies.
   */
  async applyFilter(filter: ProxyQualificationFilter): Promise<ProxyFilterSummary> {
    const states = this.monitor.getAllStates();
    const rejectedIds: string[] = [];

    for (const state of states) {
      const outcome = await filter(state.endpoint);
      const meta: ProxyQualificationMetadata =
        typeof outcome === "boolean" ? { qualified: outcome } : outcome;

      if (meta.asn !== undefined) state.endpoint.asn = meta.asn;
      if (meta.asnName !== undefined) state.endpoint.asnName = meta.asnName;
      if (meta.country !== undefined) state.endpoint.country = meta.country;
      if (meta.isHosting !== undefined) state.endpoint.isHosting = meta.isHosting;

      if (!meta.qualified) {
        rejectedIds.push(state.id);
        const owner = this.proxyToBot.get(state.id);
        if (owner) {
          this.unbind(owner);
        }
        this.monitor.ban(
          state.id,
          meta.reason ?? (meta.isHosting ? "disqualified: hosting ASN" : "disqualified by filter"),
          Infinity,
        );
      }
    }

    return {
      total: states.length,
      qualified: states.length - rejectedIds.length,
      rejected: rejectedIds.length,
      rejectedIds,
    };
  }

  getStats(): ProxyPoolStats {
    this.monitor.recoverBanned(this.now());
    const states = this.monitor.getAllStates();
    const currentNow = this.now();
    let available = 0;
    let inCooldown = 0;
    let banned = 0;
    let scoreSum = 0;

    for (const state of states) {
      scoreSum += state.score;
      if (state.banned) {
        banned += 1;
      } else if (state.cooldownUntil > currentNow) {
        inCooldown += 1;
      } else if (state.score >= this.minScore && !this.proxyToBot.has(state.id)) {
        available += 1;
      }
    }

    return {
      total: states.length,
      available,
      assigned: this.botToProxy.size,
      inCooldown,
      banned,
      averageScore: states.length > 0 ? Math.round(scoreSum / states.length) : 0,
    };
  }

  private bind(username: string, proxyId: string): void {
    const existingOwner = this.proxyToBot.get(proxyId);
    if (existingOwner && existingOwner !== username) {
      throw new Error(`Proxy "${proxyId}" is already assigned to "${existingOwner}"`);
    }
    this.botToProxy.set(username, proxyId);
    this.proxyToBot.set(proxyId, username);
  }

  private unbind(username: string): boolean {
    const proxyId = this.botToProxy.get(username);
    if (!proxyId) return false;
    this.botToProxy.delete(username);
    if (this.proxyToBot.get(proxyId) === username) {
      this.proxyToBot.delete(proxyId);
    }
    return true;
  }

  private pickBestAvailable(excludeProxyId?: string): ProxyHealthState | null {
    this.monitor.recoverBanned(this.now());

    const candidates = this.monitor
      .getAllStates()
      .filter(
        (state) =>
          state.id !== excludeProxyId &&
          !this.proxyToBot.has(state.id) &&
          this.monitor.isAvailable(state.id),
      );

    if (candidates.length === 0) {
      return null;
    }

    const activeAsnCounts = new Map<string, number>();
    if (this.preferAsnDiversity) {
      for (const proxyId of this.proxyToBot.values()) {
        const asn = this.monitor.getState(proxyId)?.endpoint.asn?.trim();
        if (asn) {
          activeAsnCounts.set(asn, (activeAsnCounts.get(asn) ?? 0) + 1);
        }
      }
    }

    candidates.sort((a, b) => {
      if (this.preferAsnDiversity) {
        const asnCountA = a.endpoint.asn ? (activeAsnCounts.get(a.endpoint.asn.trim()) ?? 0) : 0;
        const asnCountB = b.endpoint.asn ? (activeAsnCounts.get(b.endpoint.asn.trim()) ?? 0) : 0;
        if (asnCountA !== asnCountB) return asnCountA - asnCountB;
      }
      if (b.score !== a.score) return b.score - a.score;
      const latA = a.avgLatencyMs ?? Number.MAX_SAFE_INTEGER;
      const latB = b.avgLatencyMs ?? Number.MAX_SAFE_INTEGER;
      if (latA !== latB) return latA - latB;
      return a.id.localeCompare(b.id);
    });

    return candidates[0] ?? null;
  }
}
