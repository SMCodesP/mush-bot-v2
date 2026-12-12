import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import {
  isBlockedTarget,
  parseCliArgs,
  runTorProbe,
} from "../tools/tor-probe";

describe("tor-probe", () => {
  let targetServer: net.Server;
  let targetPort = 0;

  let socksServer: net.Server;
  let socksPort = 0;

  beforeAll(async () => {
    targetServer = net.createServer((socket) => {
      socket.end();
    });

    await new Promise<void>((resolve) => {
      targetServer.listen(0, "127.0.0.1", () => {
        const addr = targetServer.address();
        if (addr && typeof addr === "object") {
          targetPort = addr.port;
        }
        resolve();
      });
    });

    // Minimal SOCKS5 server supporting no-auth (0x00) and CONNECT (0x01) for IPv4/domain
    socksServer = net.createServer((clientSocket) => {
      let stage: "greeting" | "request" = "greeting";

      clientSocket.on("data", (chunk: Buffer) => {
        if (stage === "greeting") {
          // VER=0x05, METHOD=0x00 (no auth)
          clientSocket.write(Buffer.from([0x05, 0x00]));
          stage = "request";
          return;
        }

        if (stage === "request") {
          const atyp = chunk[3];
          let destHost = "127.0.0.1";
          let destPort = 0;

          if (atyp === 0x01 && chunk.length >= 10) {
            destHost = `${chunk[4]}.${chunk[5]}.${chunk[6]}.${chunk[7]}`;
            destPort = chunk.readUInt16BE(8);
          } else if (atyp === 0x03 && chunk.length >= 7) {
            const len = chunk[4] ?? 0;
            destHost = chunk.subarray(5, 5 + len).toString("utf8");
            destPort = chunk.readUInt16BE(5 + len);
          }

          const upstream = net.createConnection({ host: destHost, port: destPort }, () => {
            // Reply: VER=5, REP=0 (succeeded), RSV=0, ATYP=1, BND.ADDR=127.0.0.1, BND.PORT=0
            const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
            clientSocket.write(reply);
            clientSocket.pipe(upstream);
            upstream.pipe(clientSocket);
          });

          upstream.on("error", () => {
            clientSocket.destroy();
          });
        }
      });

      clientSocket.on("error", () => {
        // Ignore socket teardown errors in mock
      });
    });

    await new Promise<void>((resolve) => {
      socksServer.listen(0, "127.0.0.1", () => {
        const addr = socksServer.address();
        if (addr && typeof addr === "object") {
          socksPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterAll(() => {
    socksServer.close();
    targetServer.close();
  });

  test("blocks Mush domains and IP", () => {
    expect(isBlockedTarget("br.mush.com.br")).toBe(true);
    expect(isBlockedTarget("mush.com.br")).toBe(true);
    expect(isBlockedTarget("131.196.198.49")).toBe(true);
    expect(isBlockedTarget("check.torproject.org")).toBe(false);
    expect(isBlockedTarget("127.0.0.1")).toBe(false);
  });

  test("refuses to probe Mush target", async () => {
    await expect(
      runTorProbe({
        proxyHost: "127.0.0.1",
        proxyPort: socksPort,
        targetHost: "br.mush.com.br",
        targetPort: 25568,
        samples: 1,
      }),
    ).rejects.toThrow("Refusing to probe blocked target");
  });

  test("reports unreachable when SOCKS5 port is closed", async () => {
    // Get an ephemeral closed port
    const closedServer = net.createServer();
    const closedPort = await new Promise<number>((resolve) => {
      closedServer.listen(0, "127.0.0.1", () => {
        const addr = closedServer.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        closedServer.close(() => resolve(port));
      });
    });

    const report = await runTorProbe({
      proxyHost: "127.0.0.1",
      proxyPort: closedPort,
      targetHost: "127.0.0.1",
      targetPort,
      samples: 1,
      timeoutMs: 1000,
    });

    expect(report.summary.reachable).toBe(false);
    expect(report.summary.succeeded).toBe(0);
    expect(report.summary.failed).toBe(1);
    expect(report.samples[0]?.ok).toBe(false);
  });

  test("succeeds through mock SOCKS5 proxy and measures RTT", async () => {
    const report = await runTorProbe({
      proxyHost: "127.0.0.1",
      proxyPort: socksPort,
      targetHost: "127.0.0.1",
      targetPort,
      samples: 2,
      timeoutMs: 2000,
    });

    expect(report.summary.reachable).toBe(true);
    expect(report.summary.succeeded).toBe(2);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.minMs).not.toBeNull();
    expect(report.summary.avgMs).not.toBeNull();
    expect(report.summary.maxMs).not.toBeNull();
    expect(report.summary.jitterMs).not.toBeNull();
  });

  test("parses CLI arguments", () => {
    const parsed = parseCliArgs([
      "--host",
      "127.0.0.1",
      "--port",
      "9050",
      "--target-host",
      "example.com",
      "--target-port",
      "443",
      "--samples",
      "5",
      "--timeout",
      "3000",
      "--json",
    ]);

    expect(parsed.json).toBe(true);
    expect(parsed.options.proxyHost).toBe("127.0.0.1");
    expect(parsed.options.proxyPort).toBe(9050);
    expect(parsed.options.targetHost).toBe("example.com");
    expect(parsed.options.targetPort).toBe(443);
    expect(parsed.options.samples).toBe(5);
    expect(parsed.options.timeoutMs).toBe(3000);
  });
});
