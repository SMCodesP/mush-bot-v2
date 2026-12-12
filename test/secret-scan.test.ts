import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatReport,
  main,
  parseArgs,
  redactLine,
  scanRepo,
  scanText,
  type ScanReport,
} from "../tools/secret-scan.ts";

// Segredos sintéticos montados em runtime: o próprio arquivo de teste não deve
// ser encontrado pelo scan do repo.
const MONGO_URI = ["mongodb+srv://", "k4lix", ":", "hunter2", "@cluster7.mongodb.net/db"].join("");
const LEGACY_PASSWORD = ["Teste", "123"].join("");
const GITHUB_TOKEN = ["gh", "p_", "a".repeat(36)].join("");
const PRIVATE_KEY_HEADER = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
const PROXY_LINE = ["45.9.8.7", "1080", "pxu7", "Qm4!zK9p"].join(":");
const MONGO_PLACEHOLDER = [
  "mongodb+srv://",
  "USUARIO",
  ":",
  "SENHA",
  "@",
  "SEU_CLUSTER",
  ".mongodb.net/db",
].join("");

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "secret-scan-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scanText", () => {
  it("detecta URI de MongoDB com credenciais", () => {
    const findings = scanText("app.ts", `const uri = "${MONGO_URI}";`);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("mongodb-uri");
    expect(findings[0]?.line).toBe(1);
  });

  it("detecta a senha legada de conta", () => {
    const findings = scanText("config.ts", `password: "${LEGACY_PASSWORD}"`);
    expect(findings.some((finding) => finding.rule === "legacy-account-password")).toBe(true);
  });

  it("detecta credenciais em linha de proxy", () => {
    const findings = scanText("proxies.txt", PROXY_LINE);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("proxy-credentials");
  });

  it("não marca placeholders de proxy", () => {
    expect(scanText("proxies.example.txt", "203.0.113.10:1080:usuario:senha")).toHaveLength(0);
    expect(scanText("proxies.example.txt", "socks5://usuario:senha@203.0.113.11:1080")).toHaveLength(0);
    expect(scanText("proxies.example.txt", "45.1.2.3:1080:USUARIO:SENHA")).toHaveLength(0);
  });

  it("não marca URI de Mongo com placeholders", () => {
    expect(scanText(".env.example", `MONGO_URI=${MONGO_PLACEHOLDER}`)).toHaveLength(0);
    expect(scanText(".env.example", 'API_TOKEN="troque-este-token"')).toHaveLength(0);
  });

  it("detecta tokens e chave privada", () => {
    expect(scanText("ci.yml", `token: ${GITHUB_TOKEN}`)[0]?.rule).toBe("github-token");
    expect(scanText("id_rsa", PRIVATE_KEY_HEADER)[0]?.rule).toBe("private-key");
  });

  it("detecta atribuição genérica, mas ignora placeholder", () => {
    const key = ["pass", "word"].join("");
    const dirty = scanText("a.ts", `${key} = "hunter2"`);
    expect(dirty[0]?.rule).toBe("generic-credential");
    expect(scanText("a.ts", `${key} = "changeme"`)).toHaveLength(0);
    expect(scanText("a.test.ts", `${key} = "painel-e2e-token"`)).toHaveLength(0);
  });

  it("ofusca o segredo no preview", () => {
    const findings = scanText("app.ts", `const uri = "${MONGO_URI}";`);
    const preview = findings[0]?.preview ?? "";
    expect(preview).toContain("<redacted>");
    expect(preview).not.toContain("hunter2");
    expect(redactLine(PROXY_LINE)).not.toContain("Qm4");
  });
});

describe("scanRepo", () => {
  it("encontra segredos e ignora node_modules/.git", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, "src", "clean.ts"), "export const ok = true;\n");
    await writeFile(join(root, "src", "bad.ts"), `export const uri = "${MONGO_URI}";\n`);
    await writeFile(join(root, "node_modules", "pkg", "index.js"), `const uri = "${MONGO_URI}";\n`);
    await writeFile(join(root, ".git", "config"), `url = ${MONGO_URI}\n`);

    const report = await scanRepo({ root });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.file).toBe("src/bad.ts");
    expect(report.findings[0]?.tracked).toBe(false);
  });

  it("pula .env e binários", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, ".env"), `MONGO_URI=${MONGO_URI}\n`);
    await writeFile(join(root, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    const report = await scanRepo({ root });
    expect(report.findings).toHaveLength(0);
  });

  it("continua flagrando credenciais em proxies.txt", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "proxies.txt"), `${PROXY_LINE}\n`);
    const report = await scanRepo({ root });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.file).toBe("proxies.txt");
    expect(report.findings[0]?.rule).toBe("proxy-credentials");
  });

  it("trackedOnly ainda encontra segredo em arquivo versionado", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "a.ts"), `const uri = "${MONGO_URI}";\n`);
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "add", "a.ts"], { cwd: root }).exitCode).toBe(0);

    const report = await scanRepo({ root, trackedOnly: true });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.tracked).toBe(true);
  });
});

describe("CLI", () => {
  it("parseia argumentos", () => {
    expect(parseArgs(["--root", "/tmp", "--json"])).toEqual({
      root: "/tmp",
      json: true,
      help: false,
      trackedOnly: false,
    });
    expect(parseArgs(["--root=/tmp"])).toEqual({
      root: "/tmp",
      json: false,
      help: false,
      trackedOnly: false,
    });
    expect(parseArgs(["--ci"]).trackedOnly).toBe(true);
    expect(parseArgs(["--tracked-only"]).trackedOnly).toBe(true);
    expect(() => parseArgs(["--nope"])).toThrow();
  });

  it("retorna 0 para repo limpo e 1 quando acha segredo", async () => {
    const clean = await makeTempDir();
    await writeFile(join(clean, "a.ts"), "export const ok = 1;\n");
    expect(await main(["--root", clean])).toBe(0);

    const dirty = await makeTempDir();
    await writeFile(join(dirty, "a.ts"), `const uri = "${MONGO_URI}";\n`);
    expect(await main(["--root", dirty])).toBe(1);
  });

  it("--ci ignora arquivo não rastreado (proxies.txt local)", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "proxies.txt"), `${PROXY_LINE}\n`);
    expect(await main(["--root", root])).toBe(1);
    expect(await main(["--root", root, "--ci"])).toBe(0);
  });

  it("formata relatório sem vazar segredo", () => {
    const report: ScanReport = {
      root: "/repo",
      filesScanned: 1,
      filesSkipped: 0,
      findings: [
        {
          file: "app.ts",
          line: 3,
          rule: "mongodb-uri",
          description: "URI de MongoDB com usuário:senha embutidos",
          preview: "const uri = <redacted>;",
          tracked: true,
        },
      ],
    };
    const text = formatReport(report);
    expect(text).toContain("app.ts (1 achado(s), tracked)");
    expect(text).not.toContain("hunter2");
  });
});
