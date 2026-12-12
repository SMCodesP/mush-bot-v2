import { afterEach, describe, expect, it } from "bun:test";
import net from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { SocksClient } from "socks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  benchProxies,
  benchProxy,
  buildReport,
  computeJitter,
  computeLatencyStats,
  formatSummary,
  formatTable,
  isMushTarget,
  main,
  maskProxyLine,
  measureThroughput,
  parseArgs,
  parseProxyLine,
  parseProxies,
  percentile,
  resultsToCsv,
  resultsToJson,
  round,
  runWithConcurrency,
  summarize,
  type BenchConfig,
  type ProxyBenchResult,
  type ProxyEntry,
} from "../tools/net-bench.ts";

// ---------------------------------------------------------------------------
// Servidores fake (SOCKS5 + HTTP) para testar sem tocar no Mush
// ---------------------------------------------------------------------------

interface FakeSocksOptions {
  username?: string;
  password?: string;
  /** Código de resposta SOCKS5 no CONNECT (default 0 = sucesso). */
  replyCode?: number;
  /** Atraso antes de responder o CONNECT, para simular proxy pendurado. */
  stallMs?: number;
  targetHost?: string;
  targetPort: number;
}

interface FakeSocks {
  port: number;
  connections: number;
  maxConcurrent: number;
  close: () => Promise<void>;
}

class SocketReader {
  private buf = Buffer.alloc(0);
  private failure: Error | null = null;
  private pending: Array<{
    needed: number;
    resolve: (chunk: Buffer) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.pump();
    });
    const fail = (err: Error): void => {
      this.failure = err;
      const waiting = this.pending;
      this.pending = [];
      for (const waiter of waiting) waiter.reject(err);
    };
    socket.once("end", () => fail(new Error("socket terminou")));
    socket.once("close", () => fail(new Error("socket fechou")));
    socket.once("error", (err) => fail(err));
  }

  read(needed: number): Promise<Buffer> {
    if (needed === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.failure) return Promise.reject(this.failure);
    if (this.buf.length >= needed) {
      const chunk = this.buf.subarray(0, needed);
      this.buf = this.buf.subarray(needed);
      return Promise.resolve(chunk);
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ needed, resolve, reject });
    });
  }

  /** Bytes que chegaram junto com o request SOCKS5 mas ainda não foram lidos. */
  takeRemaining(): Buffer {
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }

  private pump(): void {
    while (this.pending.length > 0) {
      const waiter = this.pending[0] as {
        needed: number;
        resolve: (chunk: Buffer) => void;
        reject: (err: Error) => void;
      };
      if (this.buf.length < waiter.needed) return;
      this.pending.shift();
      const chunk = this.buf.subarray(0, waiter.needed);
      this.buf = this.buf.subarray(waiter.needed);
      waiter.resolve(chunk);
    }
  }
}

function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

function onceConnect(socket: net.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startFakeSocks(options: FakeSocksOptions): Promise<FakeSocks> {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let active = 0;
  let maxConcurrent = 0;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    connections++;
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    socket.once("close", () => {
      active--;
      sockets.delete(socket);
    });
    void handle(socket).catch(() => socket.destroy());
  });

  async function handle(socket: net.Socket): Promise<void> {
    const reader = new SocketReader(socket);

    const greeting = await reader.read(2);
    if (greeting[0] !== 5) {
      socket.destroy();
      return;
    }
    const methods = await reader.read(greeting[1] as number);
    const needAuth = options.username !== undefined;
    const chosen = needAuth ? 2 : 0;
    if (!methods.includes(chosen)) {
      socket.end(Buffer.from([5, 0xff]));
      return;
    }
    socket.write(Buffer.from([5, chosen]));

    if (needAuth) {
      const authHeader = await reader.read(2);
      if (authHeader[0] !== 1) {
        socket.destroy();
        return;
      }
      const username = (await reader.read(authHeader[1] as number)).toString("utf8");
      const passLength = (await reader.read(1))[0] as number;
      const password = (await reader.read(passLength)).toString("utf8");
      const ok = username === options.username && password === options.password;
      socket.write(Buffer.from([1, ok ? 0 : 1]));
      if (!ok) {
        socket.end();
        return;
      }
    }

    const request = await reader.read(4);
    if (request[0] !== 5 || request[1] !== 1) {
      socket.end(socksReply(7));
      return;
    }
    const atyp = request[3] as number;
    if (atyp === 1) await reader.read(4);
    else if (atyp === 3) {
      const length = (await reader.read(1))[0] as number;
      await reader.read(length);
    } else if (atyp === 4) await reader.read(16);
    else {
      socket.end(socksReply(8));
      return;
    }
    await reader.read(2);

    if (options.stallMs) await sleep(options.stallMs);
    if (options.replyCode !== undefined && options.replyCode !== 0) {
      socket.end(socksReply(options.replyCode));
      return;
    }

    const upstream = net.connect({
      host: options.targetHost ?? "127.0.0.1",
      port: options.targetPort,
    });
    sockets.add(upstream);
    upstream.once("close", () => sockets.delete(upstream));
    upstream.once("error", () => socket.destroy());
    await onceConnect(upstream);

    socket.write(socksReply(0));
    const leftover = reader.takeRemaining();
    if (leftover.length > 0) upstream.write(leftover);
    socket.pipe(upstream).pipe(socket);
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake socks sem porta");
  }

  return {
    port: address.port,
    get connections() {
      return connections;
    },
    get maxConcurrent() {
      return maxConcurrent;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface FakeHttp {
  port: number;
  close: () => Promise<void>;
}

async function startFakeHttp(payloadBytes: number): Promise<FakeHttp> {
  const sockets = new Set<net.Socket>();
  const payload = Buffer.alloc(payloadBytes, 0x61);
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => socket.end(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake http sem porta");
  }
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function register<T extends { close: () => Promise<void> }>(fake: T): T {
  cleanups.push(fake.close);
  return fake;
}

function proxy(overrides: Partial<ProxyEntry> = {}): ProxyEntry {
  return {
    id: 1,
    label: "127.0.0.1:1080",
    host: "127.0.0.1",
    port: 1080,
    ...overrides,
  };
}

function config(overrides: Partial<BenchConfig> = {}): BenchConfig {
  return {
    ...DEFAULT_CONFIG,
    targetHost: "127.0.0.1",
    samples: 2,
    timeoutMs: 1000,
    concurrency: 2,
    bytes: 8192,
    gapMs: 0,
    ...overrides,
  };
}

async function fakeStack(
  socksOptions: Partial<FakeSocksOptions> = {},
): Promise<{ http: FakeHttp; socks: FakeSocks }> {
  const http = register(await startFakeHttp(32 * 1024));
  const socks = register(
    await startFakeSocks({
      targetPort: http.port,
      ...socksOptions,
    }),
  );
  return { http, socks };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

describe("parseProxyLine / parseProxies", () => {
  it("aceita host:port:user:pass e não vaza credencial no label", () => {
    const entry = parseProxyLine("1.2.3.4:1080:alice:s3cret", 7);
    expect(entry).toEqual({
      id: 7,
      label: "1.2.3.4:1080",
      host: "1.2.3.4",
      port: 1080,
      username: "alice",
      password: "s3cret",
    });
    expect(JSON.stringify(entry)).toContain("s3cret");
    expect(entry.label).not.toContain("s3cret");
  });

  it("aceita host:port sem auth", () => {
    const entry = parseProxyLine("10.0.0.1:8080", 1);
    expect(entry.username).toBeUndefined();
    expect(entry.password).toBeUndefined();
  });

  it("aceita socks5:// e socks5h:// com credenciais URL-encoded", () => {
    const a = parseProxyLine("socks5://user%40x:p%3Ass@proxy.local:1080", 1);
    expect(a.username).toBe("user@x");
    expect(a.password).toBe("p:ss");
    const b = parseProxyLine("socks5h://u:p@proxy.local:1080", 2);
    expect(b.host).toBe("proxy.local");
    expect(b.port).toBe(1080);
  });

  it("preserva ':' dentro da senha no formato host:port:user:pass", () => {
    const entry = parseProxyLine("1.2.3.4:1080:u:p:a", 1);
    expect(entry.username).toBe("u");
    expect(entry.password).toBe("p:a");
  });

  it("aceita IPv6 entre colchetes", () => {
    const entry = parseProxyLine("[::1]:1080:u:p", 1);
    expect(entry.host).toBe("::1");
    expect(entry.port).toBe(1080);
    expect(entry.username).toBe("u");
  });

  it("coleta linhas inválidas e ignora comentários/vazias com ids estáveis", () => {
    const parsed = parseProxies(
      [
        "# comentário",
        "",
        "1.2.3.4:1080:u:p",
        "sem-porta",
        "host:abc:u:p",
        "5.6.7.8:1081",
      ].join("\n"),
    );
    expect(parsed.proxies.map((p) => p.id)).toEqual([1, 2]);
    expect(parsed.proxies[1]?.label).toBe("5.6.7.8:1081");
    expect(parsed.invalid).toHaveLength(2);
    expect(parsed.invalid[0]?.line).toBe(4);
    expect(parsed.invalid[1]?.line).toBe(5);
    expect(parsed.proxies.length + parsed.invalid.length).toBe(4);
  });

  it("mascara credenciais de linha inválida", () => {
    expect(maskProxyLine("1.2.3.4:abc:alice:s3cret")).toBe("1.2.3.4:abc:****");
    expect(maskProxyLine("socks5://alice:s3cret@host:1080")).toBe(
      "socks5://****@host:1080",
    );
    expect(maskProxyLine("lixo")).toBe("****");
  });

  it("rejeita porta fora do range", () => {
    expect(() => parseProxyLine("1.2.3.4:99999:u:p", 1)).toThrow(/porta/);
    expect(() => parseProxyLine("1.2.3.4:0", 1)).toThrow(/porta/);
  });
});

// ---------------------------------------------------------------------------
// Estatísticas
// ---------------------------------------------------------------------------

describe("estatísticas", () => {
  it("percentil interpola linearmente", () => {
    expect(percentile([10, 20, 30, 40], 0)).toBe(10);
    expect(percentile([10, 20, 30, 40], 50)).toBe(25);
    expect(percentile([10, 20, 30, 40], 95)).toBe(38.5);
    expect(percentile([10, 20, 30, 40], 100)).toBe(40);
    expect(() => percentile([], 50)).toThrow();
  });

  it("computa min/mean/p50/p95/max arredondados", () => {
    const stats = computeLatencyStats([10, 20, 10, 40]);
    expect(stats).toEqual({
      samples: 4,
      min: 10,
      mean: 20,
      p50: 15,
      p95: 37,
      max: 40,
    });
  });

  it("jitter é a média da variação absoluta entre amostras", () => {
    expect(computeJitter([10])).toBeNull();
    expect(computeJitter([10, 20, 10])).toBe(10);
    expect(computeJitter([100, 100, 100])).toBe(0);
    expect(computeJitter([])).toBeNull();
  });

  it("round limita casas decimais", () => {
    expect(round(1.23456)).toBe(1.235);
    expect(round(2, 0)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Concorrência
// ---------------------------------------------------------------------------

describe("runWithConcurrency", () => {
  it("respeita o limite e preserva a ordem", async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);
    const results = await runWithConcurrency(items, 3, async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(10);
      active--;
      return item * 2;
    });
    expect(results).toEqual(items.map((i) => i * 2));
    expect(maxActive).toBe(3);
  });

  it("lida com lista vazia e limite maior que a lista", async () => {
    expect(await runWithConcurrency([], 5, async () => 1)).toEqual([]);
    expect(await runWithConcurrency([1, 2], 10, async (v) => v + 1)).toEqual([2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Integração com SOCKS5 fake (auth, timeout, falha de CONNECT)
// ---------------------------------------------------------------------------

describe("benchProxy contra SOCKS5 fake", () => {
  it("mede latência, jitter e throughput com auth user/pass", async () => {
    const { http, socks } = await fakeStack({ username: "alice", password: "s3cret" });
    const cfg = config({ targetPort: http.port, samples: 3, bytes: 8192 });
    const entry = proxy({
      port: socks.port,
      username: "alice",
      password: "s3cret",
    });

    const result = await benchProxy(entry, cfg);

    expect(result.status).toBe("ok");
    expect(result.auth).toBe(true);
    expect(result.probes).toBe(3);
    expect(result.successes).toBe(3);
    expect(result.timeouts).toBe(0);
    expect(result.successRate).toBe(1);
    expect(result.latency).not.toBeNull();
    expect(result.latency?.samples).toBe(3);
    expect(result.latency?.min).toBeGreaterThanOrEqual(0);
    expect(result.latency?.p50).toBeGreaterThanOrEqual(0);
    expect(result.jitterMs).not.toBeNull();
    expect(result.throughputBps).toBeGreaterThan(0);
    expect(result.bytesRead).toBeGreaterThan(0);
    expect(result.errors).toEqual([]);
  });

  it("usa o conector injetado (DI) e não a rede real", async () => {
    let calls = 0;
    const result = await benchProxy(proxy(), config({ samples: 2 }), {
      connect: async () => {
        calls++;
        return await new Promise<net.Socket>((resolve) => {
          const server = net.createServer((socket) => socket.end(Buffer.alloc(16)));
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as net.AddressInfo;
            const socket = net.connect({ host: "127.0.0.1", port }, () => {
              server.close();
              resolve(socket);
            });
          });
        });
      },
    });
    // 2 amostras + 1 conexão de throughput
    expect(calls).toBe(3);
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
  });

  it("falha quando a senha do proxy está errada", async () => {
    const { http, socks } = await fakeStack({ username: "alice", password: "certa" });
    const cfg = config({ targetPort: http.port, samples: 2 });
    const result = await benchProxy(
      proxy({ port: socks.port, username: "alice", password: "errada" }),
      cfg,
    );
    expect(result.status).toBe("failed");
    expect(result.successes).toBe(0);
    expect(result.latency).toBeNull();
    expect(result.throughputBps).toBeNull();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join(" ")).toMatch(/auth/i);
  });

  it("falha quando o proxy exige auth e não há credenciais", async () => {
    const { http, socks } = await fakeStack({ username: "alice", password: "x" });
    const cfg = config({ targetPort: http.port, samples: 1 });
    const result = await benchProxy(proxy({ port: socks.port }), cfg);
    expect(result.status).toBe("failed");
    expect(result.auth).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("respeita o timeout de handshake sem travar", async () => {
    const { http, socks } = await fakeStack({ stallMs: 600 });
    const cfg = config({ targetPort: http.port, samples: 1, timeoutMs: 120 });
    const startedAt = performance.now();
    const result = await benchProxy(proxy({ port: socks.port }), cfg);
    const elapsed = performance.now() - startedAt;
    expect(result.status).toBe("failed");
    expect(result.timeouts).toBe(1);
    expect(result.successes).toBe(0);
    expect(result.errors.join(" ")).toMatch(/tim(e|ed) ?out/i);
    expect(elapsed).toBeLessThan(500);
  });

  it("classifica CONNECT recusado como failed", async () => {
    const { http, socks } = await fakeStack({ replyCode: 5 });
    const cfg = config({ targetPort: http.port, samples: 1 });
    const result = await benchProxy(proxy({ port: socks.port }), cfg);
    expect(result.status).toBe("failed");
    expect(result.successes).toBe(0);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("benchProxies devolve resultados na ordem dos proxies", async () => {
    const { http } = await fakeStack();
    const proxies = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const socks = register(
          await startFakeSocks({ targetPort: http.port, stallMs: 30 }),
        );
        return proxy({ id: i + 1, port: socks.port, label: `fake-${i + 1}` });
      }),
    );
    const results = await benchProxies(
      proxies,
      config({ targetPort: http.port, samples: 1, concurrency: 2 }),
      {
        connect: async (entry, cfg) => {
          const info = await SocksClient.createConnection({
            proxy: {
              host: entry.host,
              port: entry.port,
              type: 5,
              userId: entry.username,
              password: entry.password,
            },
            command: "connect",
            destination: { host: cfg.targetHost, port: cfg.targetPort },
            timeout: cfg.timeoutMs,
          });
          return info.socket;
        },
      },
    );
    expect(results.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(results.every((r) => r.status === "ok")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Throughput e saída
// ---------------------------------------------------------------------------

describe("throughput", () => {
  it("mede bytes/segundo a partir de uma resposta HTTP", async () => {
    const http = register(await startFakeHttp(64 * 1024));
    const socket = net.connect({ host: "127.0.0.1", port: http.port });
    await onceConnect(socket);
    const transfer = await measureThroughput(socket, {
      ...DEFAULT_CONFIG,
      targetHost: "127.0.0.1",
      targetPort: http.port,
      bytes: 16 * 1024,
      timeoutMs: 1000,
    });
    expect(transfer.bytes).toBeGreaterThanOrEqual(16 * 1024);
    expect(transfer.bytesPerSecond).toBeGreaterThan(0);
    expect(transfer.ms).toBeGreaterThan(0);
  });

  it("erro quando a resposta é vazia", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const socket = net.connect({ host: "127.0.0.1", port });
    await onceConnect(socket);
    await expect(
      measureThroughput(socket, {
        ...DEFAULT_CONFIG,
        targetHost: "127.0.0.1",
        targetPort: port,
        bytes: 1024,
        timeoutMs: 500,
      }),
    ).rejects.toThrow(/vazia/);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("resumo e formatos de saída", () => {
  function sampleResults(): ProxyBenchResult[] {
    return [
      {
        id: 1,
        proxy: "1.1.1.1:1080",
        status: "ok",
        auth: true,
        probes: 5,
        successes: 5,
        timeouts: 0,
        successRate: 1,
        latency: { samples: 5, min: 40, mean: 50, p50: 48, p95: 60, max: 62 },
        jitterMs: 4,
        throughputBps: 2048,
        bytesRead: 4096,
        totalMs: 500,
        errors: [],
      },
      {
        id: 2,
        proxy: "2.2.2.2:1080",
        status: "degraded",
        auth: false,
        probes: 5,
        successes: 3,
        timeouts: 1,
        successRate: 0.6,
        latency: { samples: 3, min: 120, mean: 140, p50: 130, p95: 150, max: 155 },
        jitterMs: 15,
        throughputBps: 1024,
        bytesRead: 2048,
        totalMs: 700,
        errors: ["timeout"],
      },
      {
        id: 3,
        proxy: "3.3.3.3:1080",
        status: "failed",
        auth: true,
        probes: 5,
        successes: 0,
        timeouts: 5,
        successRate: 0,
        latency: null,
        jitterMs: null,
        throughputBps: null,
        bytesRead: 0,
        totalMs: 900,
        errors: ['timeout', 'throughput: timeout'],
      },
    ];
  }

  it("summarize agrega status, melhor latência e throughput", () => {
    const summary = summarize(sampleResults());
    expect(summary).toMatchObject({
      total: 3,
      ok: 1,
      degraded: 1,
      failed: 1,
      withAuth: 2,
      latencyP50MedianMs: 48,
      bestLatency: { proxy: "1.1.1.1:1080", p50Ms: 48 },
      bestThroughput: { proxy: "1.1.1.1:1080", bps: 2048 },
      avgThroughputBps: 1536,
    });
  });

  it("CSV tem cabeçalho, uma linha por proxy e não vaza credenciais", () => {
    const csv = resultsToCsv(sampleResults());
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("id,proxy,auth,status");
    expect(lines[1]).toContain("1.1.1.1:1080");
    expect(csv).not.toContain("s3cret");
  });

  it("JSON é relatório completo e parseável", () => {
    const report = buildReport(sampleResults(), DEFAULT_CONFIG, 1234.5);
    const parsed = JSON.parse(resultsToJson(report)) as {
      tool: string;
      target: string;
      elapsedMs: number;
      summary: { ok: number };
      results: unknown[];
      config: Record<string, unknown>;
    };
    expect(parsed.tool).toBe("net-bench");
    expect(parsed.target).toBe("example.com:80");
    expect(parsed.elapsedMs).toBe(1234.5);
    expect(parsed.summary.ok).toBe(1);
    expect(parsed.results).toHaveLength(3);
    expect(parsed.config).not.toHaveProperty("password");
  });

  it("tabela e resumo em texto são legíveis", () => {
    const table = formatTable(sampleResults());
    expect(table).toContain("1.1.1.1:1080");
    expect(table).toContain("degraded");
    const summary = formatSummary(summarize(sampleResults()), "example.com:80", 2000);
    expect(summary).toContain("total 3");
    expect(summary).toContain("melhor latência 1.1.1.1:1080");
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe("CLI", () => {
  it("bloqueia alvo do Mush por padrão", () => {
    expect(isMushTarget("mush.com.br")).toBe(true);
    expect(isMushTarget("br.mush.com.br")).toBe(true);
    expect(isMushTarget("131.196.198.49")).toBe(true);
    expect(isMushTarget("example.com")).toBe(false);
    expect(isMushTarget("notmush.com.br")).toBe(false);
  });

  it("parseArgs aceita --flag=valor e valida números", () => {
    const opts = parseArgs([
      "--proxies=lista.txt",
      "--target",
      "127.0.0.1:9000",
      "--samples",
      "3",
      "--concurrency=2",
      "--json",
      "o.json",
    ]);
    expect(opts.proxiesPath).toBe("lista.txt");
    expect(opts.config.targetHost).toBe("127.0.0.1");
    expect(opts.config.targetPort).toBe(9000);
    expect(opts.config.samples).toBe(3);
    expect(opts.config.concurrency).toBe(2);
    expect(opts.jsonPath).toBe("o.json");
    expect(() => parseArgs(["--samples", "0"])).toThrow(/samples/);
    expect(() => parseArgs(["--target", "sem-porta"])).toThrow(/porta/);
    expect(() => parseArgs(["--nope"])).toThrow(/desconhecida/);
  });

  it("main retorna 2 contra o Mush sem ler proxies", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["--target", "mush.com.br:25568"], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    });
    expect(code).toBe(2);
    expect(err.join(" ")).toMatch(/Mush/);
    expect(out).toEqual([]);
  });

  it("main roda ponta a ponta e escreve JSON/CSV", async () => {
    const { http, socks } = await fakeStack({ username: "u", password: "p" });
    const dir = await mkdtemp(join(tmpdir(), "net-bench-"));
    try {
      const proxiesPath = join(dir, "proxies.txt");
      const jsonPath = join(dir, "out.json");
      const csvPath = join(dir, "out.csv");
      await writeFile(proxiesPath, `127.0.0.1:${socks.port}:u:p\n`, "utf8");

      const out: string[] = [];
      const err: string[] = [];
      const code = await main(
        [
          "--proxies",
          proxiesPath,
          "--target",
          `127.0.0.1:${http.port}`,
          "--samples",
          "1",
          "--timeout",
          "1000",
          "--concurrency",
          "1",
          "--bytes",
          "4096",
          "--gap",
          "0",
          "--json",
          jsonPath,
          "--csv",
          csvPath,
        ],
        {
          stdout: (text) => out.push(text),
          stderr: (text) => err.push(text),
        },
      );

      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(out.join("\n")).toContain("total 1");

      const report = JSON.parse(await readFile(jsonPath, "utf8")) as {
        summary: { ok: number };
        results: Array<{ status: string; auth: boolean }>;
      };
      expect(report.summary.ok).toBe(1);
      expect(report.results[0]?.status).toBe("ok");
      expect(report.results[0]?.auth).toBe(true);

      const csv = await readFile(csvPath, "utf8");
      expect(csv).toContain("127.0.0.1:");
      expect(csv).not.toContain(":u:p");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("main retorna 1 quando todos os proxies falham", async () => {
    const dir = await mkdtemp(join(tmpdir(), "net-bench-"));
    try {
      const proxiesPath = join(dir, "proxies.txt");
      // Porta fechada: conexão recusada.
      await writeFile(proxiesPath, "127.0.0.1:1\n", "utf8");
      const code = await main(
        [
          "--proxies",
          proxiesPath,
          "--target",
          "127.0.0.1:1",
          "--samples",
          "1",
          "--timeout",
          "300",
          "--quiet",
        ],
        { stdout: () => {}, stderr: () => {} },
      );
      expect(code).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
