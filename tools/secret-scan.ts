#!/usr/bin/env bun
/**
 * secret-scan — procura segredos vazados no working tree do repo.
 *
 * Regras:
 *  - URI de MongoDB (`mongodb://` / `mongodb+srv://`) com usuário:senha;
 *  - senha legada de conta usada nos scripts antigos (literal conhecido);
 *  - credenciais em linhas de proxy (`host:port:user:pass` / `socks5://...`);
 *  - tokens (GitHub, AWS, Slack, JWT, webhook do Discord) e chave privada;
 *  - atribuições genéricas `password/token/secret/api_key = "..."`.
 *
 * Ignora `node_modules`, `.git`, caches/build (`target`, `dist`, `out`, ...),
 * binários, arquivos grandes e `.env`/`.env.*` (exceto `.env.example`).
 * `proxies.txt` é escaneado de propósito: é a origem histórica do vazamento.
 *
 * Uso:
 *   bun tools/secret-scan.ts                 # working tree atual
 *   bun tools/secret-scan.ts --root <dir>    # outro checkout
 *   bun tools/secret-scan.ts --json          # saída JSON (sem segredos)
 *
 * Exit codes: 0 = limpo, 1 = achou segredo, 2 = erro de uso/leitura.
 * Nenhum valor secreto é impresso: o preview sai com `<redacted>`.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type SecretRuleId =
  | "mongodb-uri"
  | "legacy-account-password"
  | "proxy-credentials"
  | "github-token"
  | "aws-access-key"
  | "slack-token"
  | "jwt"
  | "discord-webhook"
  | "private-key"
  | "generic-credential";

export interface Finding {
  /** Caminho relativo à raiz, com `/` como separador. */
  file: string;
  line: number;
  rule: SecretRuleId;
  description: string;
  /** Linha ofuscada; nunca contém o segredo. */
  preview: string;
  /** `true` se o arquivo está no índice do git. */
  tracked: boolean;
}

export interface ScanOptions {
  root: string;
  /** Limite de tamanho por arquivo (default 2 MiB). */
  maxFileBytes?: number;
  /** Escaneia só arquivos rastreados pelo git (modo CI). */
  trackedOnly?: boolean;
}

export interface ScanReport {
  root: string;
  filesScanned: number;
  filesSkipped: number;
  findings: Finding[];
}

export interface CliOptions {
  root: string;
  json: boolean;
  help: boolean;
  /** `--tracked-only` / `--ci`: ignora arquivos não rastreados (ex.: proxies.txt local). */
  trackedOnly: boolean;
}

interface LineRule {
  id: SecretRuleId;
  description: string;
  regex: RegExp;
}

// ---------------------------------------------------------------------------
// Segredos conhecidos / placeholders
// ---------------------------------------------------------------------------

// Montado em runtime para o próprio scanner não virar um hit de si mesmo.
const LEGACY_ACCOUNT_PASSWORD = ["Teste", "123"].join("");

const PLACEHOLDER_VALUES = new Set([
  "",
  "user",
  "usuario",
  "usuário",
  "pass",
  "senha",
  "password",
  "secret",
  "token",
  "example",
  "exemplo",
  "changeme",
  "redacted",
  "seu_cluster",
  "seu-cluster",
  "seucluster",
  "seu_servidor",
  "seu-servidor",
  "sua_senha",
  "sua-senha",
  "troque-este-token",
  "xxx",
]);

const PLACEHOLDER_PATTERN =
  /^(?:<.*>|\$\{.*\}|(?:seu|sua|your)[._-].*|.*placeholder.*|.*example.*|.*redacted.*)$/i;

// Valores típicos de fixture/teste: reduzem falso-positivo em `test/**`.
const PLACEHOLDER_VALUE_PATTERN =
  /(?:test|e2e|fake|mock|dummy|sample|example|placeholder|changeme|redacted|secret|local|alice|bob|usuario|senha|s3cr3t|s3cret|correct|certa|errada)/i;

const DOC_IP_PREFIXES = ["127.", "10.", "192.168.", "203.0.113.", "198.51.100.", "192.0.2."];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".bun",
  ".cache",
  ".turbo",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "__pycache__",
]);

const SKIP_FILES = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
]);

const SKIP_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".tgz",
  ".tar",
  ".jar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".wasm",
  ".rmeta",
  ".rlib",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".mp3",
]);

// ---------------------------------------------------------------------------
// Regras
// ---------------------------------------------------------------------------

const MONGO_URI =
  /mongodb(?:\+srv)?:\/\/([^\s"'`<>:]+):([^\s"'`<>@]+)@([^\s"'`<>/]+)/gi;

const LINE_RULES: LineRule[] = [
  {
    id: "mongodb-uri",
    description: "URI de MongoDB com usuário:senha embutidos",
    regex: MONGO_URI,
  },
  {
    id: "proxy-credentials",
    description: "credenciais de proxy em linha (host:port:user:pass)",
    regex: /^(?:socks5?|http):\/\/[^:\s/]+:[^@\s]+@[^:\s/]+:\d{2,5}\s*$/i,
  },
  {
    id: "proxy-credentials",
    description: "credenciais de proxy em linha (host:port:user:pass)",
    regex: /^[^\s:#]+:\d{2,5}:[^\s:]+:[^\s:]+\s*$/,
  },
  {
    id: "github-token",
    description: "token do GitHub",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  },
  {
    id: "aws-access-key",
    description: "access key da AWS",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: "slack-token",
    description: "token do Slack",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    id: "jwt",
    description: "JWT (possível token de sessão)",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    id: "discord-webhook",
    description: "webhook do Discord",
    regex: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/i,
  },
  {
    id: "private-key",
    description: "chave privada no arquivo",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  },
  {
    id: "generic-credential",
    description: "atribuição de senha/token/segredo com valor literal",
    regex:
      /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\b\s*[:=]\s*["']([^"']{6,})["']/i,
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const toPosix = (value: string): string => value.split(sep).join("/");

const isPlaceholder = (value: string): boolean => {
  const normalized = value.trim().toLowerCase();
  return (
    PLACEHOLDER_VALUES.has(normalized) ||
    PLACEHOLDER_PATTERN.test(normalized) ||
    PLACEHOLDER_VALUE_PATTERN.test(normalized)
  );
};

const isDocIp = (host: string): boolean => {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".example")) return true;
  return DOC_IP_PREFIXES.some((prefix) => normalized.startsWith(prefix));
};

const isPlaceholderMongoUri = (match: RegExpExecArray): boolean =>
  isPlaceholder(match[1] ?? "") || isPlaceholder(match[2] ?? "") || isDocIp(match[3] ?? "");

/** `host:port:user:pass` / `socks5://user:pass@host:port`. */
const isPlaceholderProxyLine = (line: string): boolean => {
  const trimmed = line.trim();
  const scheme = /^(?:socks5?|http):\/\/([^:\s/]+):([^@\s]+)@([^:\s/]+):(\d{2,5})$/i.exec(trimmed);
  if (scheme) {
    return isPlaceholder(scheme[1] ?? "") || isPlaceholder(scheme[2] ?? "") || isDocIp(scheme[3] ?? "");
  }
  const plain = /^([^\s:#]+):(\d{2,5}):([^\s:]+):([^\s:]+)$/.exec(trimmed);
  if (plain) {
    return isPlaceholder(plain[3] ?? "") || isPlaceholder(plain[4] ?? "") || isDocIp(plain[1] ?? "");
  }
  return true;
};

/** Substitui qualquer trecho sensível da linha por `<redacted>`. */
export const redactLine = (line: string): string => {
  let out = line;
  for (const rule of LINE_RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, "<redacted>");
  }
  if (out.includes(LEGACY_ACCOUNT_PASSWORD)) {
    out = out.split(LEGACY_ACCOUNT_PASSWORD).join("<redacted>");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 160);
};

// ---------------------------------------------------------------------------
// Scan de texto
// ---------------------------------------------------------------------------

export const scanText = (file: string, text: string, tracked = false): Finding[] => {
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;

    if (line.includes(LEGACY_ACCOUNT_PASSWORD)) {
      findings.push({
        file,
        line: lineNumber,
        rule: "legacy-account-password",
        description: "senha legada de conta detectada",
        preview: redactLine(line),
        tracked,
      });
      // A senha legada pode coexistir com outro padrão na mesma linha.
    }

    for (const rule of LINE_RULES) {
      rule.regex.lastIndex = 0;
      const match = rule.regex.exec(line);
      if (!match) continue;
      if (rule.id === "generic-credential" && isPlaceholder(match[1] ?? "")) continue;
      if (rule.id === "mongodb-uri" && isPlaceholderMongoUri(match)) continue;
      if (rule.id === "proxy-credentials" && isPlaceholderProxyLine(line)) continue;
      findings.push({
        file,
        line: lineNumber,
        rule: rule.id,
        description: rule.description,
        preview: redactLine(line),
        tracked,
      });
    }
  }

  return findings;
};

// ---------------------------------------------------------------------------
// Scan do repo
// ---------------------------------------------------------------------------

const listTrackedFiles = async (root: string): Promise<Set<string>> => {
  try {
    const result = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
    if (result.exitCode !== 0) return new Set();
    return new Set(
      result.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((path) => toPosix(path)),
    );
  } catch {
    return new Set();
  }
};

const looksBinary = (buffer: Uint8Array): boolean => {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000));
  return sample.includes(0);
};

export const scanRepo = async (options: ScanOptions): Promise<ScanReport> => {
  const root = options.root;
  const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
  const trackedFiles = await listTrackedFiles(root);
  const findings: Finding[] = [];
  let filesScanned = 0;
  let filesSkipped = 0;

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        filesSkipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          filesSkipped += 1;
          continue;
        }
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SKIP_FILES.has(entry.name)) {
        filesSkipped += 1;
        continue;
      }
      if (SKIP_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        filesSkipped += 1;
        continue;
      }

      const relPath = toPosix(relative(root, fullPath));
      if (options.trackedOnly && !trackedFiles.has(relPath)) {
        filesSkipped += 1;
        continue;
      }

      const info = await stat(fullPath);
      if (info.size > maxFileBytes) {
        filesSkipped += 1;
        continue;
      }

      const buffer = await readFile(fullPath);
      if (looksBinary(buffer)) {
        filesSkipped += 1;
        continue;
      }

      findings.push(...scanText(relPath, buffer.toString("utf8"), trackedFiles.has(relPath)));
      filesScanned += 1;
    }
  };

  await walk(root);
  return { root, filesScanned, filesSkipped, findings };
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const parseArgs = (argv: string[]): CliOptions => {
  let root = process.cwd();
  let json = false;
  let help = false;
  let trackedOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--tracked-only" || arg === "--ci") {
      trackedOnly = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root exige um diretório");
      root = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      root = arg.slice("--root=".length);
      if (!root) throw new Error("--root exige um diretório");
      continue;
    }
    throw new Error(`argumento desconhecido: ${arg}`);
  }

  return { root, json, help, trackedOnly };
};

const printHelp = (): void => {
  console.log(`secret-scan — procura segredos no working tree

Uso:
  bun tools/secret-scan.ts [--root <dir>] [--json] [--tracked-only|--ci]

  --tracked-only, --ci  escaneia só arquivos rastreados pelo git (CI);
                        ignora proxies.txt/arquivos locais não versionados.

Exit codes:
  0  limpo
  1  achou segredo
  2  erro de uso/leitura`);
};

export const formatReport = (report: ScanReport): string => {
  const byFile = new Map<string, Finding[]>();
  for (const finding of report.findings) {
    const list = byFile.get(finding.file) ?? [];
    list.push(finding);
    byFile.set(finding.file, list);
  }

  const header = `Secret scan — ${report.findings.length} achado(s) em ${byFile.size} arquivo(s) ` +
    `(${report.filesScanned} arquivos lidos, ${report.filesSkipped} ignorados)`;
  if (report.findings.length === 0) return `${header}\nOK: nenhum segredo encontrado.`;

  const blocks: string[] = [header];
  for (const [file, list] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const tracked = list.some((finding) => finding.tracked) ? "tracked" : "não rastreado";
    blocks.push(`\n${file} (${list.length} achado(s), ${tracked})`);
    for (const finding of list.slice(0, 5)) {
      blocks.push(`  L${finding.line} [${finding.rule}] ${finding.description}`);
      blocks.push(`    ${finding.preview}`);
    }
    if (list.length > 5) blocks.push(`  ... +${list.length - 5} linha(s)`);
  }
  return blocks.join("\n");
};

export const main = async (argv: string[] = process.argv.slice(2)): Promise<number> => {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`secret-scan: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  try {
    const info = await stat(options.root);
    if (!info.isDirectory()) throw new Error(`não é um diretório: ${options.root}`);
    const report = await scanRepo({ root: options.root, trackedOnly: options.trackedOnly });
    console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
    return report.findings.length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`secret-scan: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
};

if (import.meta.main) {
  process.exit(await main());
}
