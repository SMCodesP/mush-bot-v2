#!/usr/bin/env bun
/**
 * proxy-qualify — qualificação de IPs de proxy antes de entrar no pool.
 *
 * Consulta `ip-api.com` e/ou `proxycheck.io` (com rate limit, cache e timeout)
 * e rejeita IP hosting/datacenter, proxy, VPN e Tor. Exige geolocalização BR
 * (configurável) e gera relatório de ASN/diversidade em JSON e/ou CSV.
 *
 * Não conecta nos proxies nem no Mush: só faz HTTP GET nas APIs de reputação.
 * Os proxies são lidos de `host:port:user:pass` (ou `host:port`), igual ao
 * `ProxyPool`; credenciais nunca entram no relatório.
 *
 * Uso:
 *   bun tools/proxy-qualify.ts --proxies proxies.txt \
 *     --json out/qualify.json --csv out/qualify.csv --cache out/qualify-cache.json
 *
 * Encadeamento com o pool:
 *   const resultados = await qualifier.qualifyAll(proxies);
 *   const pool = await ProxyPool.fromText(texto, {
 *     filter: createQualificationFilter(resultados),
 *   });
 */

import { readFile, writeFile } from "node:fs/promises";
import { parseProxyList } from "../src/net/proxy-health.ts";
import type { ProxyQualificationMetadata } from "../src/net/proxy-pool.ts";

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type ProxyProvider = "ip-api" | "proxycheck";

/** Assinatura mínima de `fetch`, injetável para testes sem rede. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Campos usados do endpoint `http://ip-api.com/json/{ip}`. */
export interface ProviderSnapshot {
  provider: ProxyProvider;
  ip: string;
  ok: boolean;
  error: string | null;
  countryCode: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  /** ASN normalizado, ex.: `AS53013`. */
  asn: string | null;
  asnName: string | null;
  isp: string | null;
  hosting: boolean;
  proxy: boolean;
  vpn: boolean;
  tor: boolean;
  /** Classificação do proxycheck (`Hosting`, `VPN`, `Residential`, ...). */
  type: string | null;
  /** Risco 0..100 informado pelo proxycheck. */
  risk: number | null;
  mobile: boolean;
  checkedAt: number;
}

export interface QualifyConfig {
  providers: ProxyProvider[];
  /** País exigido (ISO 3166-1 alpha-2). Default: `BR`. */
  country: string;
  timeoutMs: number;
  /** Intervalo mínimo por provedor; `null` usa o default de cada um. */
  minIntervalMs: number | null;
  cacheTtlMs: number;
  maxRisk: number | null;
  rejectTypes: string[];
  rejectHosting: boolean;
  rejectProxy: boolean;
  rejectVpn: boolean;
  rejectTor: boolean;
  /** Exige resposta OK de todos os provedores configurados (fail-closed). */
  requireAllProviders: boolean;
}

export interface ProxyLike {
  id: string;
  host: string;
  port: number;
}

export interface Evaluation {
  eligible: boolean;
  reasons: string[];
  countryCode: string | null;
  asn: string | null;
  asnName: string | null;
}

export interface QualificationResult extends Evaluation {
  id: string;
  host: string;
  port: number;
  providers: ProviderSnapshot[];
}

export interface DiversityConfig {
  maxPerAsn: number;
  maxPerSubnet: number;
  minDistinctAsns: number;
}

export interface AsnBreakdown {
  asn: string;
  asnName: string | null;
  total: number;
  eligible: number;
}

export interface SubnetBreakdown {
  prefix: string;
  count: number;
}

export interface DiversityReport {
  distinctAsns: number;
  asnBreakdown: AsnBreakdown[];
  subnets: SubnetBreakdown[];
  warnings: string[];
}

export interface QualifierStats {
  cacheHits: number;
  providerCalls: number;
  providerErrors: Record<string, number>;
}

export interface QualifySummary {
  total: number;
  eligible: number;
  rejected: number;
  byReason: Record<string, number>;
  countries: Record<string, number>;
  diversity: DiversityReport;
  cacheHits: number;
  providerCalls: number;
  providerErrors: Record<string, number>;
}

export interface QualifyReport {
  tool: "proxy-qualify";
  version: 1;
  generatedAt: string;
  elapsedMs: number;
  config: QualifyConfig;
  summary: QualifySummary;
  results: QualificationResult[];
}

export interface QualifyCacheFile {
  version: 1;
  generatedAt: string;
  entries: Array<{ key: string; expiresAt: number; snapshot: ProviderSnapshot }>;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_QUALIFY_CONFIG: QualifyConfig = {
  providers: ["ip-api", "proxycheck"],
  country: "BR",
  timeoutMs: 8_000,
  minIntervalMs: null,
  cacheTtlMs: 24 * 60 * 60 * 1_000,
  maxRisk: 66,
  rejectTypes: [
    "hosting",
    "vpn",
    "tor",
    "public proxy",
    "web proxy",
    "open proxy",
    "socks",
    "compromised server",
  ],
  rejectHosting: true,
  rejectProxy: true,
  rejectVpn: true,
  rejectTor: true,
  requireAllProviders: true,
};

export const DEFAULT_DIVERSITY_CONFIG: DiversityConfig = {
  maxPerAsn: 10,
  maxPerSubnet: 1,
  minDistinctAsns: 3,
};

/** Limites conservadores: ip-api grátis aceita ~45 req/min; proxycheck, ~100/dia. */
export const PROVIDER_MIN_INTERVAL_MS: Record<ProxyProvider, number> = {
  "ip-api": 1_400,
  proxycheck: 1_100,
};

export const DEFAULT_IP_API_URL = "http://ip-api.com/json";
export const DEFAULT_PROXYCHECK_URL = "https://proxycheck.io/v2";

const IP_API_FIELDS =
  "status,message,query,country,countryCode,regionName,city,isp,org,as,asname,proxy,hosting,mobile";

// ---------------------------------------------------------------------------
// Helpers de parsing defensivo
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asBoolean(value: unknown): boolean {
  return value === true || value === "true" || value === 1;
}

function asYesNo(value: unknown): boolean {
  const text = asString(value)?.toLowerCase();
  return text === "yes" || text === "true";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emptySnapshot(provider: ProxyProvider, ip: string, now: number): ProviderSnapshot {
  return {
    provider,
    ip,
    ok: false,
    error: null,
    countryCode: null,
    country: null,
    region: null,
    city: null,
    asn: null,
    asnName: null,
    isp: null,
    hosting: false,
    proxy: false,
    vpn: false,
    tor: false,
    type: null,
    risk: null,
    mobile: false,
    checkedAt: now,
  };
}

function parseIpApiResponse(data: unknown, ip: string, now: number): ProviderSnapshot {
  const snapshot = emptySnapshot("ip-api", ip, now);
  if (!isRecord(data)) {
    snapshot.error = "resposta inválida";
    return snapshot;
  }

  if (asString(data["status"])?.toLowerCase() !== "success") {
    snapshot.error = asString(data["message"]) ?? "status inesperado";
    return snapshot;
  }

  const asField = asString(data["as"]);
  const asnMatch = asField ? /^(AS\d+)\s+(.*)$/i.exec(asField) : null;

  snapshot.countryCode = asString(data["countryCode"])?.toUpperCase() ?? null;
  snapshot.country = asString(data["country"]);
  snapshot.region = asString(data["regionName"]);
  snapshot.city = asString(data["city"]);
  snapshot.asn = asnMatch?.[1]?.toUpperCase() ?? asField;
  snapshot.asnName = asnMatch?.[2] ?? asString(data["asname"]) ?? asString(data["isp"]);
  snapshot.isp = asString(data["isp"]) ?? asString(data["org"]);
  snapshot.hosting = asBoolean(data["hosting"]);
  snapshot.proxy = asBoolean(data["proxy"]);
  snapshot.mobile = asBoolean(data["mobile"]);
  snapshot.ok = true;
  return snapshot;
}

function parseProxyCheckResponse(data: unknown, ip: string, now: number): ProviderSnapshot {
  const snapshot = emptySnapshot("proxycheck", ip, now);
  if (!isRecord(data)) {
    snapshot.error = "resposta inválida";
    return snapshot;
  }

  const status = asString(data["status"])?.toLowerCase();
  if (status !== "ok" && status !== "warning") {
    snapshot.error = asString(data["message"]) ?? `status ${status ?? "desconhecido"}`;
    return snapshot;
  }

  const info = data[ip];
  if (!isRecord(info)) {
    snapshot.error = "resposta sem dados do IP";
    return snapshot;
  }

  const type = asString(info["type"]);
  const typeLower = type?.toLowerCase() ?? "";

  snapshot.countryCode =
    asString(info["isocode"])?.toUpperCase() ??
    asString(info["country_code"])?.toUpperCase() ??
    null;
  snapshot.country = asString(info["country"]);
  snapshot.region = asString(info["region"]);
  snapshot.city = asString(info["city"]);
  snapshot.asn = asString(info["asn"])?.toUpperCase() ?? null;
  snapshot.asnName =
    asString(info["organisation"]) ?? asString(info["organization"]) ?? asString(info["provider"]);
  snapshot.isp = asString(info["provider"]) ?? snapshot.asnName;
  snapshot.proxy = asYesNo(info["proxy"]);
  snapshot.hosting = typeLower === "hosting";
  snapshot.vpn = typeLower.includes("vpn");
  snapshot.tor = typeLower.includes("tor");
  snapshot.type = type;
  snapshot.risk = asNumber(info["risk"]);
  snapshot.ok = true;
  return snapshot;
}

// ---------------------------------------------------------------------------
// Rate limit
// ---------------------------------------------------------------------------

export interface RateLimiterOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Serializa chamadas com intervalo mínimo entre inícios. Filas por provedor
 * evitam estourar o limite mesmo com vários IPs na mesma execução.
 */
export class RateLimiter {
  private nextAt = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(minIntervalMs: number, options: RateLimiterOptions = {}) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  acquire(): Promise<void> {
    const run = this.chain.then(async () => {
      const wait = this.nextAt - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextAt = this.now() + this.minIntervalMs;
    });
    // Um erro não deve travar a fila das próximas chamadas.
    this.chain = run.catch(() => {});
    return run;
  }
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

export class QualifyCache {
  private readonly entries = new Map<string, { expiresAt: number; snapshot: ProviderSnapshot }>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number, now: () => number = () => Date.now()) {
    this.ttlMs = Math.max(0, ttlMs);
    this.now = now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): ProviderSnapshot | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.snapshot;
  }

  set(key: string, snapshot: ProviderSnapshot): void {
    this.entries.set(key, { expiresAt: this.now() + this.ttlMs, snapshot });
  }

  toFileData(): QualifyCacheFile {
    return {
      version: 1,
      generatedAt: new Date(this.now()).toISOString(),
      entries: Array.from(this.entries.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => ({ key, expiresAt: entry.expiresAt, snapshot: entry.snapshot })),
    };
  }

  static fromFileData(raw: unknown, ttlMs: number, now: () => number): QualifyCache {
    const cache = new QualifyCache(ttlMs, now);
    if (!isRecord(raw) || !Array.isArray(raw["entries"])) return cache;

    for (const entry of raw["entries"]) {
      if (!isRecord(entry)) continue;
      const key = asString(entry["key"]);
      const expiresAt = asNumber(entry["expiresAt"]);
      const snapshot = entry["snapshot"];
      if (!key || expiresAt === null || !isCachedSnapshot(snapshot)) continue;
      if (expiresAt <= now()) continue;
      cache.entries.set(key, { expiresAt, snapshot });
    }

    return cache;
  }
}

function isCachedSnapshot(value: unknown): value is ProviderSnapshot {
  if (!isRecord(value)) return false;
  const provider = value["provider"];
  return (
    (provider === "ip-api" || provider === "proxycheck") &&
    typeof value["ip"] === "string" &&
    typeof value["ok"] === "boolean"
  );
}

export async function loadQualifyCache(
  path: string,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<QualifyCache> {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DEFAULT_QUALIFY_CONFIG.cacheTtlMs;
  const raw = await Bun.file(path).json().catch(() => null);
  return QualifyCache.fromFileData(raw, ttlMs, now);
}

export async function saveQualifyCache(path: string, cache: QualifyCache): Promise<void> {
  await writeFile(path, `${JSON.stringify(cache.toFileData(), null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Avaliação
// ---------------------------------------------------------------------------

/**
 * Decide elegibilidade a partir das respostas dos provedores. Falha fechada:
 * dado ausente/ambíguo (país, ASN, provedor fora do ar) rejeita o IP.
 */
export function evaluateSnapshots(
  snapshots: readonly ProviderSnapshot[],
  config: QualifyConfig,
): Evaluation {
  const reasons = new Set<string>();
  const okSnapshots = snapshots.filter((snapshot) => snapshot.ok);

  if (config.requireAllProviders) {
    for (const provider of config.providers) {
      if (!okSnapshots.some((snapshot) => snapshot.provider === provider)) {
        reasons.add(`provider_missing:${provider}`);
      }
    }
  }

  if (okSnapshots.length === 0) {
    reasons.add("provider_unavailable");
  }

  if (config.rejectHosting && okSnapshots.some((snapshot) => snapshot.hosting)) {
    reasons.add("hosting");
  }
  if (config.rejectProxy && okSnapshots.some((snapshot) => snapshot.proxy)) {
    reasons.add("proxy");
  }
  if (config.rejectVpn && okSnapshots.some((snapshot) => snapshot.vpn)) {
    reasons.add("vpn");
  }
  if (config.rejectTor && okSnapshots.some((snapshot) => snapshot.tor)) {
    reasons.add("tor");
  }

  const requiredCountry = config.country.trim().toUpperCase();
  const countries = okSnapshots
    .map((snapshot) => snapshot.countryCode?.toUpperCase())
    .filter((code): code is string => typeof code === "string" && code !== "");

  if (!countries.includes(requiredCountry)) {
    reasons.add(`country:${countries.length > 0 ? Array.from(new Set(countries)).join("|") : "unknown"}`);
  }
  for (const code of new Set(countries)) {
    if (code !== requiredCountry) reasons.add(`country:${code}`);
  }

  const rejectTypes = config.rejectTypes
    .map((type) => type.toLowerCase().trim())
    .filter((type) => type !== "");
  for (const snapshot of okSnapshots) {
    const type = snapshot.type?.toLowerCase().trim();
    if (!type) continue;
    if (rejectTypes.some((token) => type === token || type.includes(token))) {
      reasons.add(`type:${type}`);
    }
  }

  if (config.maxRisk !== null) {
    for (const snapshot of okSnapshots) {
      if (snapshot.risk !== null && snapshot.risk > config.maxRisk) {
        reasons.add(`risk:${snapshot.risk}`);
      }
    }
  }

  const asnSnapshot = okSnapshots.find((snapshot) => snapshot.asn !== null) ?? null;
  if (!asnSnapshot) {
    reasons.add("asn:unknown");
  }

  const countrySnapshot =
    okSnapshots.find((snapshot) => snapshot.countryCode?.toUpperCase() === requiredCountry) ??
    okSnapshots.find((snapshot) => snapshot.countryCode !== null) ??
    null;

  const sortedReasons = Array.from(reasons).sort();
  return {
    eligible: sortedReasons.length === 0,
    reasons: sortedReasons,
    countryCode: countrySnapshot?.countryCode?.toUpperCase() ?? null,
    asn: asnSnapshot?.asn ?? null,
    asnName: asnSnapshot?.asnName ?? null,
  };
}

// ---------------------------------------------------------------------------
// Qualificador
// ---------------------------------------------------------------------------

export interface QualifierOptions extends Partial<QualifyConfig> {
  fetch?: FetchLike;
  now?: () => number;
  cache?: QualifyCache;
  endpoints?: { ipApi?: string; proxyCheck?: string };
  proxyCheckKey?: string;
}

/**
 * Consulta provedores de reputação para um IP/proxy, com cache em memória,
 * deduplicação de requisições simultâneas e rate limit por provedor.
 */
export class ProxyQualifier {
  readonly config: QualifyConfig;
  readonly cache: QualifyCache;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly ipApiUrl: string;
  private readonly proxyCheckUrl: string;
  private readonly proxyCheckKey: string | undefined;
  private readonly limiters = new Map<ProxyProvider, RateLimiter>();
  private readonly inflight = new Map<string, Promise<ProviderSnapshot>>();
  private cacheHits = 0;
  private providerCalls = 0;
  private readonly providerErrors: Record<ProxyProvider, number> = {
    "ip-api": 0,
    proxycheck: 0,
  };

  constructor(options: QualifierOptions = {}) {
    const providers = options.providers ? [...new Set(options.providers)] : [
      ...DEFAULT_QUALIFY_CONFIG.providers,
    ];
    if (providers.length === 0) {
      throw new Error("Ao menos um provedor deve ser configurado");
    }

    this.config = {
      providers,
      country: (options.country ?? DEFAULT_QUALIFY_CONFIG.country).toUpperCase(),
      timeoutMs: options.timeoutMs ?? DEFAULT_QUALIFY_CONFIG.timeoutMs,
      minIntervalMs:
        options.minIntervalMs === undefined
          ? DEFAULT_QUALIFY_CONFIG.minIntervalMs
          : options.minIntervalMs,
      cacheTtlMs: options.cacheTtlMs ?? DEFAULT_QUALIFY_CONFIG.cacheTtlMs,
      maxRisk: options.maxRisk === undefined ? DEFAULT_QUALIFY_CONFIG.maxRisk : options.maxRisk,
      rejectTypes: options.rejectTypes
        ? [...options.rejectTypes]
        : [...DEFAULT_QUALIFY_CONFIG.rejectTypes],
      rejectHosting: options.rejectHosting ?? DEFAULT_QUALIFY_CONFIG.rejectHosting,
      rejectProxy: options.rejectProxy ?? DEFAULT_QUALIFY_CONFIG.rejectProxy,
      rejectVpn: options.rejectVpn ?? DEFAULT_QUALIFY_CONFIG.rejectVpn,
      rejectTor: options.rejectTor ?? DEFAULT_QUALIFY_CONFIG.rejectTor,
      requireAllProviders:
        options.requireAllProviders ?? DEFAULT_QUALIFY_CONFIG.requireAllProviders,
    };

    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
    this.cache = options.cache ?? new QualifyCache(this.config.cacheTtlMs, this.now);
    this.ipApiUrl = options.endpoints?.ipApi ?? DEFAULT_IP_API_URL;
    this.proxyCheckUrl = options.endpoints?.proxyCheck ?? DEFAULT_PROXYCHECK_URL;
    this.proxyCheckKey = options.proxyCheckKey;

    for (const provider of this.config.providers) {
      const interval = this.config.minIntervalMs ?? PROVIDER_MIN_INTERVAL_MS[provider];
      this.limiters.set(provider, new RateLimiter(interval));
    }
  }

  getStats(): QualifierStats {
    return {
      cacheHits: this.cacheHits,
      providerCalls: this.providerCalls,
      providerErrors: { ...this.providerErrors },
    };
  }

  async lookup(ip: string, options: { signal?: AbortSignal } = {}): Promise<ProviderSnapshot[]> {
    return Promise.all(
      this.config.providers.map((provider) =>
        this.lookupProvider(provider, ip.trim(), options.signal),
      ),
    );
  }

  async qualify(
    proxy: ProxyLike,
    options: { signal?: AbortSignal } = {},
  ): Promise<QualificationResult> {
    const host = proxy.host.trim();
    const snapshots = await this.lookup(host, options);
    return {
      id: proxy.id,
      host,
      port: proxy.port,
      ...evaluateSnapshots(snapshots, this.config),
      providers: snapshots,
    };
  }

  async qualifyAll(
    proxies: readonly ProxyLike[],
    options: { signal?: AbortSignal } = {},
  ): Promise<QualificationResult[]> {
    const results: QualificationResult[] = [];
    for (const proxy of proxies) {
      if (options.signal?.aborted) {
        throw new Error("Qualificação abortada");
      }
      results.push(await this.qualify(proxy, options));
    }
    return results;
  }

  private async lookupProvider(
    provider: ProxyProvider,
    ip: string,
    signal?: AbortSignal,
  ): Promise<ProviderSnapshot> {
    const key = `${provider}:${ip}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cacheHits += 1;
      return cached;
    }

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const promise = this.fetchSnapshot(provider, ip, signal)
      .then((snapshot) => {
        if (snapshot.ok) {
          this.cache.set(key, snapshot);
        } else {
          this.providerErrors[provider] += 1;
        }
        return snapshot;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchSnapshot(
    provider: ProxyProvider,
    ip: string,
    externalSignal?: AbortSignal,
  ): Promise<ProviderSnapshot> {
    const limiter = this.limiters.get(provider);
    if (!limiter) throw new Error(`Provedor não configurado: ${provider}`);

    await limiter.acquire();

    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const signal =
      externalSignal && !externalSignal.aborted
        ? AbortSignal.any([externalSignal, timeoutSignal])
        : timeoutSignal;

    this.providerCalls += 1;

    try {
      const response = await this.fetchImpl(this.buildUrl(provider, ip), {
        signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data: unknown = await response.json();
      return provider === "ip-api"
        ? parseIpApiResponse(data, ip, this.now())
        : parseProxyCheckResponse(data, ip, this.now());
    } catch (err) {
      const snapshot = emptySnapshot(provider, ip, this.now());
      const aborted = signal.aborted || (err instanceof Error && err.name === "AbortError");
      snapshot.error = aborted ? "timeout/abort" : errorMessage(err);
      return snapshot;
    }
  }

  private buildUrl(provider: ProxyProvider, ip: string): string {
    if (provider === "ip-api") {
      const url = new URL(`${this.ipApiUrl.replace(/\/$/, "")}/${encodeURIComponent(ip)}`);
      url.searchParams.set("fields", IP_API_FIELDS);
      return url.toString();
    }

    const url = new URL(`${this.proxyCheckUrl.replace(/\/$/, "")}/${encodeURIComponent(ip)}`);
    url.searchParams.set("vpn", "1");
    url.searchParams.set("asn", "1");
    url.searchParams.set("risk", "1");
    if (this.proxyCheckKey) url.searchParams.set("key", this.proxyCheckKey);
    return url.toString();
  }
}

/**
 * Converte o resultado da qualificação em um filtro para
 * `ProxyPoolOptions.filter` / `pool.applyFilter`. Hosts sem resultado ficam
 * bloqueados; os elegíveis carregam ASN/país para a diversidade do pool.
 */
export function createQualificationFilter(
  results: readonly QualificationResult[],
): (proxy: { host: string }) => ProxyQualificationMetadata {
  const byHost = new Map<string, QualificationResult>();
  for (const result of results) {
    byHost.set(result.host.trim().toLowerCase(), result);
  }

  return (proxy) => {
    const result = byHost.get(proxy.host.trim().toLowerCase());
    if (!result) {
      return { qualified: false, reason: "not_qualified" };
    }

    const okSnapshots = result.providers.filter((snapshot) => snapshot.ok);
    return {
      qualified: result.eligible,
      ...(result.asn ? { asn: result.asn } : {}),
      ...(result.asnName ? { asnName: result.asnName } : {}),
      ...(result.countryCode ? { country: result.countryCode } : {}),
      isHosting: okSnapshots.some((snapshot) => snapshot.hosting),
      ...(okSnapshots.some((snapshot) => snapshot.vpn) ? { isVpn: true } : {}),
      ...(result.eligible ? {} : { reason: result.reasons.join(",") }),
    };
  };
}

// ---------------------------------------------------------------------------
// Relatório
// ---------------------------------------------------------------------------

function ipv4Subnet24(host: string): string | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

export function computeDiversity(
  results: readonly QualificationResult[],
  config: DiversityConfig = DEFAULT_DIVERSITY_CONFIG,
): DiversityReport {
  const byAsn = new Map<string, { asnName: string | null; total: number; eligible: number }>();
  const subnetCounts = new Map<string, number>();

  for (const result of results) {
    const asn = result.asn ?? "unknown";
    const entry = byAsn.get(asn) ?? { asnName: result.asnName, total: 0, eligible: 0 };
    entry.total += 1;
    if (result.eligible) {
      entry.eligible += 1;
      if (!entry.asnName) entry.asnName = result.asnName;
      const subnet = ipv4Subnet24(result.host);
      if (subnet) subnetCounts.set(subnet, (subnetCounts.get(subnet) ?? 0) + 1);
    }
    byAsn.set(asn, entry);
  }

  const asnBreakdown: AsnBreakdown[] = Array.from(byAsn.entries())
    .map(([asn, entry]) => ({ asn, ...entry }))
    .sort((a, b) => b.eligible - a.eligible || b.total - a.total || a.asn.localeCompare(b.asn));

  const subnets: SubnetBreakdown[] = Array.from(subnetCounts.entries())
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix));

  const warnings: string[] = [];

  for (const entry of asnBreakdown) {
    if (entry.asn === "unknown") {
      if (entry.eligible > 0) {
        warnings.push(`${entry.eligible} IP(s) elegível(is) sem ASN identificado`);
      }
      continue;
    }
    if (entry.eligible > config.maxPerAsn) {
      warnings.push(
        `ASN ${entry.asn} com ${entry.eligible} IPs elegíveis (máx ${config.maxPerAsn})`,
      );
    }
  }

  for (const subnet of subnets) {
    if (subnet.count > config.maxPerSubnet) {
      warnings.push(
        `sub-rede ${subnet.prefix} com ${subnet.count} IPs elegíveis (máx ${config.maxPerSubnet})`,
      );
    }
  }

  const distinctAsns = asnBreakdown.filter(
    (entry) => entry.eligible > 0 && entry.asn !== "unknown",
  ).length;
  const eligibleCount = results.filter((result) => result.eligible).length;
  if (eligibleCount > 0 && distinctAsns < config.minDistinctAsns) {
    warnings.push(
      `apenas ${distinctAsns} ASN(s) distinto(s) para ${eligibleCount} IP(s) elegível(is) (mín ${config.minDistinctAsns})`,
    );
  }

  return { distinctAsns, asnBreakdown, subnets, warnings };
}

export function buildQualifyReport(
  results: readonly QualificationResult[],
  config: QualifyConfig,
  elapsedMs: number,
  options: {
    diversity?: DiversityConfig;
    stats?: QualifierStats;
    now?: () => number;
  } = {},
): QualifyReport {
  const stats = options.stats ?? { cacheHits: 0, providerCalls: 0, providerErrors: {} };
  const byReason: Record<string, number> = {};
  const countries: Record<string, number> = {};

  for (const result of results) {
    if (result.eligible && result.countryCode) {
      countries[result.countryCode] = (countries[result.countryCode] ?? 0) + 1;
    }
    for (const reason of result.reasons) {
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
  }

  const eligible = results.filter((result) => result.eligible).length;
  const summary: QualifySummary = {
    total: results.length,
    eligible,
    rejected: results.length - eligible,
    byReason,
    countries,
    diversity: computeDiversity(results, options.diversity),
    cacheHits: stats.cacheHits,
    providerCalls: stats.providerCalls,
    providerErrors: { ...stats.providerErrors },
  };

  return {
    tool: "proxy-qualify",
    version: 1,
    generatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
    elapsedMs: Math.round(elapsedMs * 1000) / 1000,
    config: { ...config, providers: [...config.providers], rejectTypes: [...config.rejectTypes] },
    summary,
    results: [...results],
  };
}

export function resultsToJson(report: QualifyReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function resultsToCsv(results: readonly QualificationResult[]): string {
  const header = [
    "proxy",
    "eligible",
    "country",
    "asn",
    "asn_name",
    "hosting",
    "is_proxy",
    "vpn",
    "tor",
    "type",
    "risk",
    "reasons",
  ];

  const lines = [header.join(",")];
  for (const result of results) {
    const okSnapshots = result.providers.filter((snapshot) => snapshot.ok);
    const flag = (field: "hosting" | "proxy" | "vpn" | "tor"): string =>
      okSnapshots.some((snapshot) => snapshot[field]) ? "yes" : "no";
    const types = Array.from(
      new Set(
        okSnapshots
          .map((snapshot) => snapshot.type)
          .filter((type): type is string => type !== null),
      ),
    ).join("|");
    const risks = okSnapshots
      .map((snapshot) => snapshot.risk)
      .filter((risk): risk is number => risk !== null);

    lines.push(
      [
        `${result.host}:${result.port}`,
        result.eligible ? "yes" : "no",
        result.countryCode ?? "",
        result.asn ?? "",
        result.asnName ?? "",
        flag("hosting"),
        flag("proxy"),
        flag("vpn"),
        flag("tor"),
        types,
        risks.length > 0 ? Math.max(...risks) : "",
        result.reasons.join("|"),
      ]
        .map(csvCell)
        .join(","),
    );
  }

  return `${lines.join("\n")}\n`;
}

export function formatQualifySummary(report: QualifyReport): string {
  const { summary } = report;
  const lines = [
    `proxy-qualify: ${summary.eligible}/${summary.total} elegíveis (${summary.rejected} rejeitados)`,
  ];

  const asns = summary.diversity.asnBreakdown
    .filter((entry) => entry.eligible > 0)
    .slice(0, 10)
    .map((entry) => `${entry.asn}${entry.asnName ? ` ${entry.asnName}` : ""} (${entry.eligible})`);
  if (asns.length > 0) {
    lines.push(
      `ASNs elegíveis: ${asns.join(", ")} — ${summary.diversity.distinctAsns} distinto(s)`,
    );
  }

  const reasons = Object.entries(summary.byReason)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}=${count}`);
  if (reasons.length > 0) {
    lines.push(`motivos: ${reasons.join(", ")}`);
  }

  lines.push(`chamadas: ${summary.providerCalls} (cache ${summary.cacheHits})`);

  if (summary.diversity.warnings.length > 0) {
    lines.push("avisos:");
    for (const warning of summary.diversity.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  const rejected = report.results.filter((result) => !result.eligible);
  if (rejected.length > 0) {
    lines.push("rejeitados:");
    for (const result of rejected) {
      lines.push(`  ${result.host}:${result.port} — ${result.reasons.join(", ")}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface QualifyCliOptions {
  proxiesPath: string;
  jsonPath: string | null;
  csvPath: string | null;
  cachePath: string | null;
  quiet: boolean;
  help: boolean;
  config: QualifyConfig;
  diversity: DiversityConfig;
  endpoints: { ipApi?: string; proxyCheck?: string };
  proxyCheckKey?: string;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const HELP = `proxy-qualify — qualifica IPs de proxy (hosting/proxy/VPN/geo/ASN)

Uso:
  bun tools/proxy-qualify.ts [opções]

Opções:
  --proxies <arquivo>      Lista host:port:user:pass (default: proxies.txt)
  --provider <nome>        ip-api | proxycheck | both (default: both)
  --country <cc>           País exigido, ISO alpha-2 (default: BR)
  --timeout <ms>           Timeout por consulta (default: 8000)
  --min-interval <ms>      Intervalo mínimo por provedor (default: específico)
  --cache-ttl <ms>         Validade do cache de IPs (default: 86400000)
  --cache <arquivo>        Cache persistente JSON (reaproveita entre execuções)
  --max-risk <n|off>       Risco máximo do proxycheck (default: 66)
  --max-per-asn <n>        Alerta de concentração por ASN (default: 10)
  --max-per-subnet <n>     Alerta de concentração por /24 (default: 1)
  --min-asns <n>           Mínimo de ASNs distintos (default: 3)
  --proxycheck-key <key>   Chave da API do proxycheck.io
  --ip-api-url <url>       Base da API ip-api (default: ${DEFAULT_IP_API_URL})
  --proxycheck-url <url>   Base da API proxycheck (default: ${DEFAULT_PROXYCHECK_URL})
  --json <arquivo>         Escreve relatório JSON
  --csv <arquivo>          Escreve relatório CSV
  --quiet                  Não imprime o resumo
  -h, --help               Mostra esta ajuda

Não conecta nos proxies nem no Mush: apenas consulta APIs de reputação via HTTP.
Saída: 0 se ao menos um proxy é elegível, 1 se nenhum, 2 em erro de uso.`;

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

function providersArg(raw: string): ProxyProvider[] {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "both") return ["ip-api", "proxycheck"];
  if (normalized === "ip-api" || normalized === "proxycheck") return [normalized];
  throw new Error(`--provider inválido: ${raw} (ip-api|proxycheck|both)`);
}

function countryArg(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) {
    throw new Error(`--country deve ser ISO alpha-2 (ex.: BR): ${raw}`);
  }
  return code;
}

function maxRiskArg(raw: string): number | null {
  if (raw.trim().toLowerCase() === "off") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error("--max-risk deve ser 0..100 ou off");
  }
  return value;
}

export function parseQualifyArgs(argv: readonly string[]): QualifyCliOptions {
  const config: QualifyConfig = {
    ...DEFAULT_QUALIFY_CONFIG,
    providers: [...DEFAULT_QUALIFY_CONFIG.providers],
    rejectTypes: [...DEFAULT_QUALIFY_CONFIG.rejectTypes],
  };
  const options: QualifyCliOptions = {
    proxiesPath: "proxies.txt",
    jsonPath: null,
    csvPath: null,
    cachePath: null,
    quiet: false,
    help: false,
    config,
    diversity: { ...DEFAULT_DIVERSITY_CONFIG },
    endpoints: {},
  };

  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string;
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = takeValue(args, i, flag);
      i += 1;
      return next;
    };

    switch (flag) {
      case "--proxies":
        options.proxiesPath = value();
        break;
      case "--provider":
        config.providers = providersArg(value());
        break;
      case "--country":
        config.country = countryArg(value());
        break;
      case "--timeout":
        config.timeoutMs = intArg(flag, value(), 50, 120_000);
        break;
      case "--min-interval":
        config.minIntervalMs = intArg(flag, value(), 0, 600_000);
        break;
      case "--cache-ttl":
        config.cacheTtlMs = intArg(flag, value(), 0, 30 * 24 * 60 * 60 * 1_000);
        break;
      case "--cache":
        options.cachePath = value();
        break;
      case "--max-risk":
        config.maxRisk = maxRiskArg(value());
        break;
      case "--max-per-asn":
        options.diversity.maxPerAsn = intArg(flag, value(), 1, 10_000);
        break;
      case "--max-per-subnet":
        options.diversity.maxPerSubnet = intArg(flag, value(), 1, 10_000);
        break;
      case "--min-asns":
        options.diversity.minDistinctAsns = intArg(flag, value(), 0, 10_000);
        break;
      case "--proxycheck-key":
        options.proxyCheckKey = value();
        break;
      case "--ip-api-url":
        options.endpoints.ipApi = value();
        break;
      case "--proxycheck-url":
        options.endpoints.proxyCheck = value();
        break;
      case "--json":
        options.jsonPath = value();
        break;
      case "--csv":
        options.csvPath = value();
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

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

export interface MainDeps {
  fetch?: FetchLike;
  now?: () => number;
}

export async function main(
  argv: readonly string[],
  io: CliIo = defaultIo,
  deps: MainDeps = {},
): Promise<number> {
  let options: QualifyCliOptions;
  try {
    options = parseQualifyArgs(argv);
  } catch (err) {
    io.stderr(`erro: ${errorMessage(err)}`);
    io.stderr("use --help para ver as opções");
    return 2;
  }

  if (options.help) {
    io.stdout(HELP);
    return 0;
  }

  let text: string;
  try {
    text = await readFile(options.proxiesPath, "utf8");
  } catch (err) {
    io.stderr(`erro: não foi possível ler ${options.proxiesPath}: ${errorMessage(err)}`);
    return 2;
  }

  const parsed = parseProxyList(text);
  if (parsed.errors.length > 0) {
    io.stderr(`aviso: ${parsed.errors.length} linha(s) inválida(s) ignorada(s)`);
  }
  if (parsed.proxies.length === 0) {
    io.stderr(`erro: nenhum proxy válido em ${options.proxiesPath}`);
    return 1;
  }

  const now = deps.now ?? (() => Date.now());

  let cache: QualifyCache;
  try {
    cache = options.cachePath
      ? await loadQualifyCache(options.cachePath, { ttlMs: options.config.cacheTtlMs, now })
      : new QualifyCache(options.config.cacheTtlMs, now);
  } catch (err) {
    io.stderr(`erro: não foi possível carregar o cache: ${errorMessage(err)}`);
    return 2;
  }

  const qualifier = new ProxyQualifier({
    ...options.config,
    fetch: deps.fetch,
    now,
    cache,
    endpoints: options.endpoints,
    proxyCheckKey: options.proxyCheckKey,
  });

  const startedAt = performance.now();
  let results: QualificationResult[];
  try {
    results = await qualifier.qualifyAll(parsed.proxies);
  } catch (err) {
    io.stderr(`erro na qualificação: ${errorMessage(err)}`);
    return 2;
  }

  const report = buildQualifyReport(
    results,
    qualifier.config,
    performance.now() - startedAt,
    { diversity: options.diversity, stats: qualifier.getStats(), now },
  );

  try {
    if (options.jsonPath) {
      await writeFile(options.jsonPath, resultsToJson(report), "utf8");
    }
    if (options.csvPath) {
      await writeFile(options.csvPath, resultsToCsv(report.results), "utf8");
    }
    if (options.cachePath) {
      await saveQualifyCache(options.cachePath, cache);
    }
  } catch (err) {
    io.stderr(`erro ao escrever saída: ${errorMessage(err)}`);
    return 2;
  }

  if (!options.quiet) {
    io.stdout(formatQualifySummary(report));
  }

  return report.summary.eligible > 0 ? 0 : 1;
}

if (import.meta.main) {
  const code = await main(Bun.argv.slice(2));
  process.exit(code);
}
