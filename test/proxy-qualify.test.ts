import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RateLimiter,
  ProxyQualifier,
  buildQualifyReport,
  createQualificationFilter,
  resultsToCsv,
  resultsToJson,
  parseQualifyArgs,
  main,
  type FetchLike,
} from "../tools/proxy-qualify.ts";
import { ProxyPool } from "../src/net/proxy-pool.ts";

// ---------------------------------------------------------------------------
// Fetch fake: nunca toca na rede real
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ipApiBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "success",
    query: "200.1.2.3",
    country: "Brazil",
    countryCode: "BR",
    regionName: "Sao Paulo",
    city: "Sao Paulo",
    isp: "Fibra ISP",
    org: "Fibra ISP",
    as: "AS269000 FIBRA LTDA",
    asname: "FIBRA LTDA",
    proxy: false,
    hosting: false,
    mobile: false,
    ...overrides,
  };
}

function proxyCheckBody(
  ip: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    status: "ok",
    [ip]: {
      asn: "AS269000",
      provider: "FIBRA LTDA",
      organisation: "FIBRA LTDA",
      country: "Brazil",
      isocode: "BR",
      region: "Sao Paulo",
      city: "Sao Paulo",
      proxy: "no",
      type: "Residential",
      risk: 0,
      ...overrides,
    },
  };
}

interface FakeRoutes {
  ipApi?: (ip: string) => unknown;
  proxyCheck?: (ip: string) => unknown;
}

function makeFetch(routes: FakeRoutes): { impl: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const impl: FetchLike = async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    const ip = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");

    if (parsed.hostname === "ip-api.com") {
      if (!routes.ipApi) throw new Error("ip-api não configurado no teste");
      return jsonResponse(routes.ipApi(ip));
    }
    if (parsed.hostname === "proxycheck.io") {
      if (!routes.proxyCheck) throw new Error("proxycheck não configurado no teste");
      return jsonResponse(routes.proxyCheck(ip));
    }
    throw new Error(`URL inesperada no teste: ${url}`);
  };
  return { impl, calls };
}

function happyFetch(): { impl: FetchLike; calls: string[] } {
  return makeFetch({
    ipApi: (ip) => ipApiBody({ query: ip }),
    proxyCheck: (ip) => proxyCheckBody(ip),
  });
}

const proxy = (host: string, port = 1080) => ({ id: `${host}:${port}`, host, port });

// ---------------------------------------------------------------------------
// Elegibilidade
// ---------------------------------------------------------------------------

describe("ProxyQualifier: elegibilidade", () => {
  test("aceita IP residencial BR quando os dois provedores concordam", async () => {
    const { impl } = happyFetch();
    const qualifier = new ProxyQualifier({ fetch: impl, minIntervalMs: 0 });

    const [result] = await qualifier.qualifyAll([proxy("200.1.2.3")]);

    expect(result?.eligible).toBe(true);
    expect(result?.reasons).toEqual([]);
    expect(result?.countryCode).toBe("BR");
    expect(result?.asn).toBe("AS269000");
    expect(result?.asnName).toBe("FIBRA LTDA");
    expect(result?.providers).toHaveLength(2);
    expect(qualifier.getStats().providerCalls).toBe(2);
    expect(qualifier.getStats().providerErrors).toEqual({ "ip-api": 0, proxycheck: 0 });
  });

  const rejectionCases: Array<{
    name: string;
    reason: string;
    ipApi: (ip: string) => Record<string, unknown>;
    proxyCheck: (ip: string) => Record<string, unknown>;
  }> = [
    {
      name: "hosting",
      reason: "hosting",
      ipApi: (ip) => ipApiBody({ query: ip, hosting: true }),
      proxyCheck: (ip) => proxyCheckBody(ip),
    },
    {
      name: "proxy",
      reason: "proxy",
      ipApi: (ip) => ipApiBody({ query: ip, proxy: true }),
      proxyCheck: (ip) => proxyCheckBody(ip),
    },
    {
      name: "VPN",
      reason: "vpn",
      ipApi: (ip) => ipApiBody({ query: ip }),
      proxyCheck: (ip) => proxyCheckBody(ip, { type: "VPN" }),
    },
    {
      name: "país fora do BR",
      reason: "country:US",
      ipApi: (ip) => ipApiBody({ query: ip, country: "United States", countryCode: "US" }),
      proxyCheck: (ip) => proxyCheckBody(ip, { country: "United States", isocode: "US" }),
    },
    {
      name: "risco alto",
      reason: "risk:90",
      ipApi: (ip) => ipApiBody({ query: ip }),
      proxyCheck: (ip) => proxyCheckBody(ip, { risk: 90 }),
    },
    {
      name: "type Hosting mesmo com proxy=no",
      reason: "type:hosting",
      ipApi: (ip) => ipApiBody({ query: ip }),
      proxyCheck: (ip) => proxyCheckBody(ip, { type: "Hosting", proxy: "no" }),
    },
  ];

  for (const testCase of rejectionCases) {
    test(`rejeita ${testCase.name}`, async () => {
      const { impl } = makeFetch({
        ipApi: testCase.ipApi,
        proxyCheck: testCase.proxyCheck,
      });
      const qualifier = new ProxyQualifier({ fetch: impl, minIntervalMs: 0 });

      const [result] = await qualifier.qualifyAll([proxy("200.1.2.3")]);

      expect(result?.eligible).toBe(false);
      expect(result?.reasons).toContain(testCase.reason);
    });
  }

  test("falha fechada quando um provedor responde erro", async () => {
    const { impl } = makeFetch({
      ipApi: () => ({ status: "fail", message: "rate limited" }),
      proxyCheck: (ip) => proxyCheckBody(ip),
    });
    const qualifier = new ProxyQualifier({ fetch: impl, minIntervalMs: 0 });

    const [result] = await qualifier.qualifyAll([proxy("200.1.2.3")]);

    expect(result?.eligible).toBe(false);
    expect(result?.reasons).toContain("provider_missing:ip-api");
    expect(result?.providers[0]?.ok).toBe(false);
    expect(result?.providers[0]?.error).toBe("rate limited");
    expect(qualifier.getStats().providerErrors["ip-api"]).toBe(1);
  });

  test("timeout por consulta é registrado sem travar", async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });

    const qualifier = new ProxyQualifier({
      fetch: hangingFetch,
      providers: ["ip-api"],
      timeoutMs: 20,
      minIntervalMs: 0,
    });

    const startedAt = performance.now();
    const [result] = await qualifier.qualifyAll([proxy("200.1.2.3")]);
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeLessThan(2_000);
    expect(result?.eligible).toBe(false);
    expect(result?.providers[0]?.ok).toBe(false);
    expect(result?.providers[0]?.error).toMatch(/timeout|abort/i);
  });
});

// ---------------------------------------------------------------------------
// Rate limit e cache
// ---------------------------------------------------------------------------

describe("rate limit e cache", () => {
  test("RateLimiter respeita o intervalo mínimo com relógio falso", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter(200, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire();

    expect(sleeps).toEqual([200, 200]);
  });

  test("cache evita reconsultar o mesmo IP e expira pelo TTL", async () => {
    let now = 1_000_000;
    const { impl, calls } = happyFetch();
    const qualifier = new ProxyQualifier({
      fetch: impl,
      minIntervalMs: 0,
      cacheTtlMs: 1_000,
      now: () => now,
    });

    const proxies = [proxy("200.1.2.3", 1080), proxy("200.1.2.3", 1081)];
    await qualifier.qualifyAll(proxies);

    // 1 chamada por provedor; o segundo proxy (mesmo IP) veio do cache.
    expect(calls).toHaveLength(2);
    expect(qualifier.getStats().cacheHits).toBe(2);

    now += 1_001;
    await qualifier.qualifyAll([proxy("200.1.2.3", 1080)]);
    expect(calls).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// Relatório, CSV/JSON e diversidade
// ---------------------------------------------------------------------------

describe("relatório e diversidade", () => {
  async function buildSampleReport() {
    const { impl } = makeFetch({
      ipApi: (ip) => ipApiBody({ query: ip, hosting: ip === "45.6.7.8" }),
      proxyCheck: (ip) =>
        proxyCheckBody(ip, ip === "45.6.7.8" ? { type: "Hosting" } : {}),
    });
    const qualifier = new ProxyQualifier({ fetch: impl, minIntervalMs: 0 });
    const results = await qualifier.qualifyAll([
      proxy("200.1.2.1"),
      proxy("200.1.2.2"),
      proxy("200.1.2.3"),
      proxy("45.6.7.8"),
    ]);
    const report = buildQualifyReport(results, qualifier.config, 12.5, {
      diversity: { maxPerAsn: 2, maxPerSubnet: 1, minDistinctAsns: 2 },
      stats: qualifier.getStats(),
      now: () => 1_000_000,
    });
    return { report, results };
  }

  test("agrega elegíveis, motivos, ASN e concentração por /24", async () => {
    const { report } = await buildSampleReport();
    const { summary } = report;

    expect(summary.total).toBe(4);
    expect(summary.eligible).toBe(3);
    expect(summary.rejected).toBe(1);
    expect(summary.byReason["hosting"]).toBe(1);
    expect(summary.countries).toEqual({ BR: 3 });
    expect(summary.diversity.distinctAsns).toBe(1);
    expect(summary.diversity.asnBreakdown[0]).toMatchObject({
      asn: "AS269000",
      total: 4,
      eligible: 3,
    });
    expect(summary.diversity.subnets).toEqual([{ prefix: "200.1.2.0/24", count: 3 }]);
    expect(summary.diversity.warnings.length).toBeGreaterThanOrEqual(3);
    expect(summary.diversity.warnings.join(" ")).toMatch(/AS269000/);
    expect(summary.diversity.warnings.join(" ")).toMatch(/200\.1\.2\.0\/24/);
  });

  test("CSV tem cabeçalho, uma linha por proxy e nenhuma credencial", async () => {
    const { report } = await buildSampleReport();
    const csv = resultsToCsv(report.results);
    const lines = csv.trim().split("\n");

    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(
      "proxy,eligible,country,asn,asn_name,hosting,is_proxy,vpn,tor,type,risk,reasons",
    );
    expect(csv).toContain("200.1.2.1:1080,yes,BR,AS269000");
    expect(csv).toContain("45.6.7.8:1080,no,BR,AS269000,FIBRA LTDA,yes,no,no,no,Hosting");
    expect(csv).not.toContain("username");
    expect(csv).not.toContain("password");
  });

  test("JSON é um relatório completo e parseável", async () => {
    const { report } = await buildSampleReport();
    const parsed = JSON.parse(resultsToJson(report)) as {
      tool: string;
      version: number;
      summary: { eligible: number; diversity: { distinctAsns: number } };
      results: Array<{ eligible: boolean }>;
      config: Record<string, unknown>;
    };

    expect(parsed.tool).toBe("proxy-qualify");
    expect(parsed.version).toBe(1);
    expect(parsed.summary.eligible).toBe(3);
    expect(parsed.summary.diversity.distinctAsns).toBe(1);
    expect(parsed.results).toHaveLength(4);
    expect(parsed.config).not.toHaveProperty("proxyCheckKey");
  });
});

// ---------------------------------------------------------------------------
// Integração com ProxyPool
// ---------------------------------------------------------------------------

describe("integração com ProxyPool", () => {
  test("filtro de qualificação bane hosting e preserva ASN dos elegíveis", async () => {
    const { impl } = makeFetch({
      ipApi: (ip) =>
        ipApiBody({
          query: ip,
          as: ip === "10.0.0.2" ? "AS999 HOSTING" : ip === "10.0.0.1" ? "AS111 ISP-A" : "AS222 ISP-B",
          asname: ip === "10.0.0.2" ? "HOSTING" : ip === "10.0.0.1" ? "ISP-A" : "ISP-B",
          hosting: ip === "10.0.0.2",
        }),
      proxyCheck: (ip) =>
        proxyCheckBody(ip, {
          asn: ip === "10.0.0.2" ? "AS999" : ip === "10.0.0.1" ? "AS111" : "AS222",
          organisation: ip === "10.0.0.2" ? "HOSTING" : ip === "10.0.0.1" ? "ISP-A" : "ISP-B",
          type: ip === "10.0.0.2" ? "Hosting" : "Residential",
        }),
    });
    const qualifier = new ProxyQualifier({ fetch: impl, minIntervalMs: 0 });
    const results = await qualifier.qualifyAll([
      proxy("10.0.0.1"),
      proxy("10.0.0.2"),
      proxy("10.0.0.3"),
    ]);

    const pool = await ProxyPool.fromText(
      ["10.0.0.1:1080:u1:p1", "10.0.0.2:1080:u2:p2", "10.0.0.3:1080:u3:p3"].join("\n"),
      { filter: createQualificationFilter(results) },
    );

    const stats = pool.getStats();
    expect(stats.total).toBe(3);
    expect(stats.banned).toBe(1);
    expect(stats.available).toBe(2);

    expect(pool.getHealth("10.0.0.2:1080")?.banned).toBe(true);
    expect(pool.getHealth("10.0.0.1:1080")?.endpoint.asn).toBe("AS111");
    expect(pool.getHealth("10.0.0.3:1080")?.endpoint.asn).toBe("AS222");

    const picked = pool.tryAcquire("bot_a");
    const pickedId = picked?.id ?? "";
    expect(pickedId).not.toBe("");
    expect(["10.0.0.1:1080", "10.0.0.3:1080"]).toContain(pickedId);

    const diversity = pool.checkAsnDiversity({ onlyAvailable: true, maxSharePerAsn: 0.5 });
    expect(diversity.uniqueAsns).toBe(2);
    expect(diversity.diverse).toBe(true);
  });

  test("host sem resultado de qualificação também é bloqueado", () => {
    const filter = createQualificationFilter([]);
    expect(filter({ host: "203.0.113.9" })).toEqual({
      qualified: false,
      reason: "not_qualified",
    });
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe("CLI", () => {
  test("parseQualifyArgs valida provider, país, risco e inteiros", () => {
    const parsed = parseQualifyArgs([
      "--proxies=lista.txt",
      "--provider",
      "both",
      "--country",
      "br",
      "--max-risk",
      "off",
      "--min-interval",
      "0",
      "--timeout=500",
    ]);

    expect(parsed.proxiesPath).toBe("lista.txt");
    expect(parsed.config.providers).toEqual(["ip-api", "proxycheck"]);
    expect(parsed.config.country).toBe("BR");
    expect(parsed.config.maxRisk).toBeNull();
    expect(parsed.config.minIntervalMs).toBe(0);
    expect(parsed.config.timeoutMs).toBe(500);

    expect(() => parseQualifyArgs(["--provider", "x"])).toThrow(/provider/);
    expect(() => parseQualifyArgs(["--country", "BRA"])).toThrow(/country/);
    expect(() => parseQualifyArgs(["--max-risk", "200"])).toThrow(/max-risk/);
    expect(() => parseQualifyArgs(["--nope"])).toThrow(/desconhecida/);
  });

  test("main roda com fetch fake e escreve JSON/CSV sem credenciais", async () => {
    const dir = await mkdtemp(join(tmpdir(), "proxy-qualify-"));
    try {
      const proxiesPath = join(dir, "proxies.txt");
      const jsonPath = join(dir, "out.json");
      const csvPath = join(dir, "out.csv");
      await writeFile(
        proxiesPath,
        "200.1.2.1:1080:alice:s3cret\n45.6.7.8:1080:bob:hunter2\n",
        "utf8",
      );

      const { impl } = makeFetch({
        ipApi: (ip) => ipApiBody({ query: ip, hosting: ip === "45.6.7.8" }),
        proxyCheck: (ip) =>
          proxyCheckBody(ip, ip === "45.6.7.8" ? { type: "Hosting" } : {}),
      });

      const out: string[] = [];
      const err: string[] = [];
      const code = await main(
        [
          "--proxies",
          proxiesPath,
          "--json",
          jsonPath,
          "--csv",
          csvPath,
          "--min-interval",
          "0",
          "--timeout",
          "500",
        ],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
        { fetch: impl },
      );

      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(out.join("\n")).toContain("1/2 elegíveis");

      const report = JSON.parse(await readFile(jsonPath, "utf8")) as {
        summary: { eligible: number; rejected: number };
        results: Array<{ eligible: boolean }>;
      };
      expect(report.summary.eligible).toBe(1);
      expect(report.summary.rejected).toBe(1);
      expect(report.results).toHaveLength(2);

      const csv = await readFile(csvPath, "utf8");
      expect(csv).toContain("200.1.2.1:1080,yes");
      expect(csv).toContain("45.6.7.8:1080,no");
      expect(csv).not.toContain("alice");
      expect(csv).not.toContain("s3cret");
      expect(csv).not.toContain("hunter2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("main retorna 1 quando nenhum proxy é elegível", async () => {
    const dir = await mkdtemp(join(tmpdir(), "proxy-qualify-"));
    try {
      const proxiesPath = join(dir, "proxies.txt");
      await writeFile(proxiesPath, "45.6.7.8:1080\n", "utf8");
      const { impl } = makeFetch({
        ipApi: (ip) => ipApiBody({ query: ip, hosting: true }),
        proxyCheck: (ip) => proxyCheckBody(ip, { type: "Hosting" }),
      });

      const code = await main(
        ["--proxies", proxiesPath, "--min-interval", "0", "--timeout", "500", "--quiet"],
        { stdout: () => {}, stderr: () => {} },
        { fetch: impl },
      );

      expect(code).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
