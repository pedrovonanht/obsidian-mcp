#!/usr/bin/env node
/**
 * obsidian-mcp-gui: interface web LOCAL para editar o policy.json e ver o log
 * de auditoria.
 *
 * Totalmente separada do servidor MCP (que continua sem rede). Segurança:
 *  - escuta só em 127.0.0.1, porta aleatória;
 *  - token aleatório de 256 bits, passado no fragmento da URL (#t=...), que o
 *    navegador não envia em requisições nem em Referer; a página o manda no
 *    cabeçalho X-Token. Um cabeçalho customizado força preflight CORS, que
 *    nunca é respondido: outro site aberto no navegador não consegue chamar a API;
 *  - Host precisa ser 127.0.0.1:<porta> (contra DNS rebinding) e, se houver
 *    Origin, ela precisa ser a própria GUI;
 *  - CSP estrita, sem scripts inline e sem recursos externos;
 *  - a API devolve nomes de PASTAS e contagens, nunca nomes ou conteúdo de notas.
 *
 * Salvar = validar (zod, mesmo schema do servidor) → gravar .tmp → fsync →
 * renomear por cima (troca atômica), guardando a versão anterior em .bak.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants as FS, existsSync, promises as fsp, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  ConfigError,
  compilePolicy,
  foldKey,
  formatZodError,
  PolicySchema,
  type CompiledPolicy,
  type FolderMode,
  type Policy,
} from "../config";
import { assertNoVaultOverlap, defaultPaths } from "../launcher";
import { createVaultContext, listExposed } from "../policy";

const MAX_BODY = 1024 * 1024;
const MAX_TREE_DIRS = 5000;
const MAX_AUDIT_READ = 8 * 1024 * 1024;
const DEFAULT_AUDIT_LINES = 2000;

const ASSETS: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/app.css": "app.css",
};
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export interface GuiOptions {
  policyPath: string;
  auditLogPath: string;
  port?: number;
  /** Diretório dos arquivos estáticos (padrão: ao lado deste arquivo, ou src/gui em dev). */
  assetsDir?: string;
}

export interface TreeNode {
  rel: string;
  name: string;
  depth: number;
  /** Regra explícita nesta pasta, se houver. */
  rule: FolderMode | null;
  /** Modo efetivo para notas diretamente nesta pasta. */
  effective: FolderMode;
  /** Pasta casa com um padrão de deny. */
  denied: boolean;
  symlink: boolean;
  /** Notas .md nesta pasta e abaixo. */
  total: number;
  /** Notas expostas nesta pasta e abaixo (já considerando frontmatter). */
  exposed: number;
}

export interface TreeResult {
  ok: boolean;
  error?: string;
  vaultRoot?: string;
  nodes: TreeNode[];
  exposedTotal: number;
  inboxExists: boolean;
  truncated: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Lógica (exportada para teste)
// ---------------------------------------------------------------------------

/** Valida um rascunho de policy com o mesmo schema do servidor, mais checagens do vault. */
export function validateDraft(draft: unknown, policyPath: string, auditLogPath: string): Policy {
  const r = PolicySchema.safeParse(draft);
  if (!r.success) throw new HttpError(400, "policy inválida", r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  const p = r.data;
  if (!p.vaultRoot) throw new HttpError(400, "policy inválida", [{ path: "vaultRoot", message: "informe a pasta do vault" }]);
  let vaultReal: string;
  try {
    vaultReal = realpathSync(p.vaultRoot);
  } catch {
    throw new HttpError(400, "policy inválida", [{ path: "vaultRoot", message: "pasta do vault não encontrada" }]);
  }
  try {
    assertNoVaultOverlap(vaultReal, [
      ["pasta do policy.json", path.dirname(path.resolve(policyPath))],
      ["pasta do log de auditoria", path.dirname(path.resolve(auditLogPath))],
    ]);
  } catch (e) {
    throw new HttpError(400, "policy inválida", [{ path: "vaultRoot", message: (e as Error).message }]);
  }
  return p;
}

/** Árvore de pastas do vault com modos efetivos e contagens. */
export async function buildTree(policy: Policy): Promise<TreeResult> {
  const empty: TreeResult = { ok: false, nodes: [], exposedTotal: 0, inboxExists: false, truncated: false };
  if (!policy.vaultRoot) return { ...empty, error: "vaultRoot não definido" };
  let compiled: CompiledPolicy;
  let root: string;
  try {
    compiled = compilePolicy(policy);
    root = realpathSync(policy.vaultRoot);
  } catch (e) {
    return { ...empty, error: e instanceof ConfigError ? e.message : "pasta do vault não encontrada" };
  }

  const nodes: TreeNode[] = [];
  const index = new Map<string, TreeNode>();
  let truncated = false;

  async function walk(abs: string, rel: string, depth: number): Promise<number> {
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      return 0;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { numeric: true }));
    let md = 0;
    for (const e of entries) {
      if (e.isFile() || e.isSymbolicLink()) {
        if (e.name.endsWith(".md")) md++;
      }
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const childRel = (rel ? `${rel}/${e.name}` : e.name).normalize("NFC");
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = (await fsp.stat(path.join(abs, e.name))).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) continue;
      }
      if (nodes.length >= MAX_TREE_DIRS) {
        truncated = true;
        continue;
      }
      const probe = `${childRel}/x.md`;
      const rule = policy.folders.find((f) => foldKey(f.path) === foldKey(childRel))?.mode ?? null;
      const node: TreeNode = {
        rel: childRel,
        name: e.name.normalize("NFC"),
        depth,
        rule,
        effective: compiled.modeFor(probe),
        denied: compiled.isDenied(probe),
        symlink: e.isSymbolicLink(),
        total: 0,
        exposed: 0,
      };
      nodes.push(node);
      index.set(childRel, node);
      // Não desce em symlinks (o servidor também não segue pastas-symlink).
      node.total = e.isSymbolicLink() ? 0 : await walk(path.join(abs, e.name), childRel, depth + 1);
      md += node.total;
    }
    return md;
  }
  await walk(root, "", 0);

  // Conjunto exposto real (mesma função do servidor), agregado por pasta.
  const ctx = await createVaultContext(root, compiled);
  const exposed = await listExposed(ctx);
  for (const n of exposed) {
    const segs = n.rel.split("/");
    for (let i = 1; i < segs.length; i++) {
      const node = index.get(segs.slice(0, i).join("/"));
      if (node) node.exposed++;
    }
  }

  let inboxExists = false;
  if (policy.inbox) {
    const lexical = path.join(root, ...policy.inbox.split("/"));
    try {
      inboxExists = realpathSync(lexical) === lexical;
    } catch {
      inboxExists = false;
    }
  }
  return { ok: true, vaultRoot: root, nodes, exposedTotal: exposed.length, inboxExists, truncated };
}

async function exposedSet(policy: Policy | null): Promise<Set<string>> {
  if (!policy?.vaultRoot) return new Set();
  try {
    const ctx = await createVaultContext(policy.vaultRoot, compilePolicy(policy));
    return new Set((await listExposed(ctx)).map((n) => n.rel));
  } catch {
    return new Set();
  }
}

/** Grava a policy de forma atômica, guardando a anterior em .bak. */
export async function savePolicyAtomic(policyPath: string, policy: Policy): Promise<void> {
  const dir = path.dirname(policyPath);
  const tmp = path.join(dir, `.${path.basename(policyPath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const text = JSON.stringify(policy, null, 2) + "\n";
  const fh = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try {
    await fh.writeFile(text, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    if (existsSync(policyPath)) await fsp.copyFile(policyPath, policyPath + ".bak");
    await fsp.rename(tmp, policyPath);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

async function readCurrentPolicy(policyPath: string): Promise<{ raw: unknown; policy: Policy | null; error?: string }> {
  let text: string;
  try {
    text = await fsp.readFile(policyPath, "utf8");
  } catch (e) {
    return { raw: null, policy: null, error: `não foi possível ler ${policyPath}: ${(e as NodeJS.ErrnoException).code}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { raw: null, policy: null, error: "policy.json não é JSON válido" };
  }
  const r = PolicySchema.safeParse(raw);
  return r.success ? { raw, policy: r.data } : { raw, policy: null, error: formatZodError(r.error) };
}

/** Últimas linhas do log de auditoria (mais recentes por último). */
export async function readAudit(file: string, limit = DEFAULT_AUDIT_LINES): Promise<unknown[]> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, "r");
  } catch {
    return [];
  }
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - MAX_AUDIT_READ);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let lines = buf.toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1); // primeira linha pode estar cortada
    const out: unknown[] = [];
    for (const l of lines.slice(-limit - 1)) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        out.push({ invalid: true });
      }
    }
    return out.slice(-limit);
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function resolveAssetsDir(given?: string): string {
  if (given) return given;
  const here = __dirname;
  if (existsSync(path.join(here, "index.html"))) return here;
  return path.join(here, "..", "..", "src", "gui"); // ts-jest / desenvolvimento
}

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8"): void {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type });
  res.end(data);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const ct = req.headers["content-type"] ?? "";
  if (!ct.startsWith("application/json")) throw new HttpError(415, "use application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "corpo grande demais");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "JSON inválido");
  }
}

export interface GuiHandle {
  server: http.Server;
  port: number;
  token: string;
  url: string;
  close(): Promise<void>;
}

export async function startGui(o: GuiOptions): Promise<GuiHandle> {
  const token = randomBytes(32).toString("base64url");
  const tokenBuf = Buffer.from(token);
  const assets = resolveAssetsDir(o.assetsDir);
  const policyPath = path.resolve(o.policyPath);
  const auditLogPath = path.resolve(o.auditLogPath);
  let port = 0;

  const tokenOk = (v: string | string[] | undefined) => {
    if (typeof v !== "string") return false;
    const b = Buffer.from(v);
    return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Contra DNS rebinding: Host tem que ser exatamente o nosso.
    if (req.headers.host !== `127.0.0.1:${port}`) throw new HttpError(403, "host não permitido");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${port}`) throw new HttpError(403, "origem não permitida");

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

    // Arquivos estáticos: não sensíveis, servidos sem token.
    const asset = ASSETS[url.pathname];
    if (asset) {
      if (req.method !== "GET") throw new HttpError(405, "método não permitido");
      const file = path.join(assets, asset);
      send(res, 200, readFileSync(file), MIME[path.extname(file)]);
      return;
    }

    if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "não encontrado");
    if (!tokenOk(req.headers["x-token"])) throw new HttpError(401, "token inválido");

    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /api/state": {
        const cur = await readCurrentPolicy(policyPath);
        const tree = cur.policy ? await buildTree(cur.policy) : null;
        send(res, 200, { policyPath, auditLogPath, policy: cur.raw, error: cur.error ?? null, tree });
        return;
      }
      case "POST /api/preview": {
        const body = (await readJsonBody(req)) as { policy?: unknown };
        const p = validateDraft(body?.policy, policyPath, auditLogPath);
        send(res, 200, { tree: await buildTree(p) });
        return;
      }
      case "POST /api/save": {
        const body = (await readJsonBody(req)) as { policy?: unknown };
        const p = validateDraft(body?.policy, policyPath, auditLogPath);
        const before = await exposedSet((await readCurrentPolicy(policyPath)).policy);
        await savePolicyAtomic(policyPath, p);
        const after = await exposedSet(p);
        const added = [...after].filter((x) => !before.has(x)).length;
        const removed = [...before].filter((x) => !after.has(x)).length;
        send(res, 200, { saved: true, added, removed, exposedTotal: after.size, restartNeeded: added > 0 });
        return;
      }
      case "GET /api/audit": {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || DEFAULT_AUDIT_LINES, 1), 20_000);
        send(res, 200, { lines: await readAudit(auditLogPath, limit) });
        return;
      }
      default:
        throw new HttpError(url.pathname.startsWith("/api/") ? 405 : 404, "rota não encontrada");
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) send(res, e.status, { error: e.message, details: e.details ?? null });
      else {
        process.stderr.write(`[obsidian-mcp-gui] erro: ${(e as Error)?.stack ?? e}\n`);
        send(res, 500, { error: "erro interno" });
      }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/#t=${token}`;
  return {
    server,
    port,
    token,
    url,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)): Promise<void> {
  const d = defaultPaths();
  let policyPath = d.policy;
  let auditLogPath = d.auditLog;
  let port = 0;
  let open = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} precisa de um valor`);
      return v;
    };
    if (a === "--policy") policyPath = path.resolve(val());
    else if (a === "--audit-log") auditLogPath = path.resolve(val());
    else if (a === "--port") port = Number(val());
    else if (a === "--no-open") open = false;
    else {
      process.stderr.write("uso: obsidian-mcp-gui [--policy ARQ] [--audit-log ARQ] [--port N] [--no-open]\n");
      process.exit(a === "-h" || a === "--help" ? 0 : 1);
    }
  }
  if (!existsSync(policyPath)) {
    process.stderr.write(`policy não encontrada em ${policyPath}. Rode scripts/install.sh primeiro.\n`);
    process.exit(1);
  }
  const gui = await startGui({ policyPath, auditLogPath, port });
  process.stdout.write(`obsidian-mcp-gui em ${gui.url}\n(Ctrl+C para sair)\n`);
  if (open) {
    const child = spawn("xdg-open", [gui.url], { stdio: "ignore", detached: true });
    child.on("error", () => process.stdout.write("abra o endereço acima no navegador\n"));
    child.unref();
  }
  const stop = () => gui.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`[obsidian-mcp-gui] ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
