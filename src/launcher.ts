#!/usr/bin/env node
/**
 * obsidian-mcp: launcher com sandbox. É ESTE o comando registrado no cliente MCP.
 *
 * Lê o policy.json, monta um sandbox bubblewrap e roda o servidor dentro dele:
 *  - sem rede (--unshare-all: só a interface lo, sem rota);
 *  - sistema de arquivos mínimo: /usr (somente leitura), o runtime do Node e o
 *    app (somente leitura), e em /vault APENAS as pastas full/restricted;
 *  - subpastas blocked e pastas que casam com `deny` dentro delas ficam
 *    cobertas por um tmpfs vazio e somente leitura (somem também para o SO);
 *  - o inbox é a única pasta do vault com escrita; os logs, a outra;
 *  - a pasta da policy é montada somente leitura (a pasta e não o arquivo,
 *    para enxergar a troca atômica feita pela GUI);
 *  - ambiente limpo (--clearenv), sem capabilities, nova sessão, morre junto
 *    com o processo pai.
 *
 * As montagens são calculadas na partida: RESTRINGIR na GUI vale na hora
 * (a política é relida a cada chamada); AMPLIAR exige reiniciar o cliente.
 *
 * stdout é o canal JSON-RPC: este processo nunca escreve nele.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilePolicy, foldKey, loadPolicyFileSync, type CompiledPolicy } from "./config";

export const SANDBOX_VAULT = "/vault";
export const SANDBOX_APP = "/app";
export const SANDBOX_CONFIG = "/config";
export const SANDBOX_LOGS = "/logs";

/** Limite da varredura de pastas negadas dentro das montagens. */
const MAX_SCAN_DIRS = 50_000;

export interface LauncherOptions {
  vaultRoot: string;
  policy: CompiledPolicy;
  policyPath: string;
  auditLogPath: string;
  /** Raiz do app instalado (contém dist/ e node_modules/). */
  appDir: string;
  /** Binário do Node (será resolvido com realpath). */
  nodePath: string;
  label?: string;
}

export interface BwrapPlan {
  /** Argumentos do bwrap, até e incluindo o `--`. */
  bwrapArgs: string[];
  /** Comando a rodar dentro do sandbox. */
  command: string[];
  /** Pastas efetivamente montadas, em caminho relativo (para log/diagnóstico). */
  mounted: { rel: string; kind: "ro" | "rw" | "hidden" }[];
  warnings: string[];
}

function log(msg: string): void {
  process.stderr.write(`[obsidian-mcp] ${msg}\n`);
}

/** Pasta real, sem symlink no caminho e dentro do vault? Devolve o caminho no host ou null. */
function realDirInVault(vaultReal: string, rel: string): string | null {
  const lexical = path.join(vaultReal, ...rel.split("/"));
  try {
    const real = realpathSync(lexical);
    if (real !== lexical || !real.startsWith(vaultReal + path.sep)) return null;
    if (!statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Acha a pasta no disco tolerando diferença NFC/NFD (como o policy.ts faz).
 * Devolve o caminho relativo como está no disco.
 */
function locateDirRel(vaultReal: string, rel: string): string | null {
  let cur = vaultReal;
  const out: string[] = [];
  for (const seg of rel.split("/")) {
    let name = seg;
    if (!existsSync(path.join(cur, seg))) {
      let hits: string[] = [];
      try {
        hits = readdirSync(cur).filter((n) => n.normalize("NFC") === seg.normalize("NFC"));
      } catch {
        return null;
      }
      if (hits.length !== 1) return null;
      name = hits[0]!;
    }
    out.push(name);
    cur = path.join(cur, name);
  }
  return out.join("/");
}

/**
 * A pasta da policy, dos logs e do app são montadas inteiras no sandbox:
 * nenhuma pode conter o vault nem estar dentro dele, senão o vault inteiro
 * vazaria por ali. Caminhos já resolvidos com realpath.
 */
export function assertNoVaultOverlap(vaultReal: string, dirs: readonly (readonly [string, string])[]): void {
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  for (const [what, dir] of dirs) {
    if (dir === "/") throw new Error(`${what} não pode ser a raiz /`);
    if (overlaps(dir, vaultReal)) throw new Error(`${what} (${dir}) não pode estar dentro do vault nem contê-lo`);
  }
}

/** Diretórios de sistema necessários para o Node rodar (merged-/usr ou não). */
function systemMounts(): string[] {
  const args = ["--ro-bind", "/usr", "/usr"];
  for (const d of ["/lib", "/lib64", "/lib32", "/bin", "/sbin"]) {
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink()) args.push("--symlink", readlinkSync(d), d);
      else if (st.isDirectory()) args.push("--ro-bind", d, d);
    } catch {
      /* não existe nesta distro */
    }
  }
  // Cache do ld.so: não é obrigatório, mas evita surpresas em distros com libs fora do padrão.
  if (existsSync("/etc/ld.so.cache")) args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  return args;
}

/**
 * Calcula o sandbox. Função pura em relação ao processo (só lê o disco),
 * exportada para teste.
 */
export function planBwrap(o: LauncherOptions): BwrapPlan {
  const warnings: string[] = [];
  const mounted: BwrapPlan["mounted"] = [];
  const pol = o.policy;
  const vaultReal = realpathSync(o.vaultRoot);

  const nodeReal = realpathSync(o.nodePath);
  const nodePrefix = path.dirname(path.dirname(nodeReal)); // .../bin/node → ...
  const appReal = realpathSync(o.appDir);
  const policyReal = realpathSync(o.policyPath);
  const logDir = realpathSync(path.dirname(path.resolve(o.auditLogPath)));

  assertNoVaultOverlap(vaultReal, [
    ["pasta do policy.json", path.dirname(policyReal)],
    ["pasta do log de auditoria", logDir],
    ["pasta do app", appReal],
  ]);

  const args: string[] = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--clearenv",
    ...systemMounts(),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  if (!nodePrefix.startsWith("/usr/")) args.push("--ro-bind", nodePrefix, nodePrefix);
  args.push("--ro-bind", appReal, SANDBOX_APP);
  args.push("--ro-bind", path.dirname(policyReal), SANDBOX_CONFIG);
  args.push("--bind", logDir, SANDBOX_LOGS);
  args.push("--dir", SANDBOX_VAULT);

  // --- pastas do vault, da mais rasa para a mais funda (pai montado antes do filho) ---
  type Op = { rel: string; depth: number; kind: "ro" | "rw" | "hidden" };
  const ops: Op[] = [];
  const liberating = pol.policy.folders.filter((f) => f.mode !== "blocked");

  for (const f of liberating) {
    const diskRel = locateDirRel(vaultReal, f.path);
    const real = diskRel && realDirInVault(vaultReal, diskRel);
    if (!diskRel || !real) {
      warnings.push(`pasta "${f.path}" não montada (inexistente, symlink ou fora do vault)`);
      continue;
    }
    ops.push({ rel: diskRel, depth: diskRel.split("/").length, kind: "ro" });
  }
  const isUnderMounted = (rel: string) =>
    ops.some((op) => op.kind === "ro" && (foldKey(rel) + "/").startsWith(foldKey(op.rel) + "/"));

  // Subpastas blocked que caem dentro de algo montado → escondidas.
  for (const f of pol.policy.folders.filter((x) => x.mode === "blocked")) {
    const diskRel = locateDirRel(vaultReal, f.path);
    if (diskRel && isUnderMounted(diskRel) && realDirInVault(vaultReal, diskRel)) {
      ops.push({ rel: diskRel, depth: diskRel.split("/").length, kind: "hidden" });
    }
  }

  // Pastas que casam com `deny` dentro das montagens → escondidas.
  let scanned = 0;
  const walk = (rel: string) => {
    if (scanned++ > MAX_SCAN_DIRS) return;
    let entries;
    try {
      entries = readdirSync(path.join(vaultReal, ...rel.split("/")), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue; // symlinks de pasta não são seguidos
      const child = `${rel}/${e.name}`;
      if (pol.isDenied(`${child}/x.md`) && pol.isDenied(`${child}/x.txt`)) {
        ops.push({ rel: child, depth: child.split("/").length, kind: "hidden" });
      } else {
        walk(child);
      }
    }
  };
  for (const op of ops.filter((x) => x.kind === "ro")) walk(op.rel);
  if (scanned > MAX_SCAN_DIRS) warnings.push("varredura de pastas negadas interrompida (vault grande demais)");

  // Inbox: única pasta do vault com escrita.
  if (pol.policy.inbox) {
    const diskRel = locateDirRel(vaultReal, pol.policy.inbox);
    if (diskRel && realDirInVault(vaultReal, diskRel)) {
      ops.push({ rel: diskRel, depth: diskRel.split("/").length, kind: "rw" });
    } else {
      warnings.push(`inbox "${pol.policy.inbox}" não montado (inexistente ou symlink): write_note vai falhar`);
    }
  }

  // Ordem: profundidade; no mesmo nível, montagens antes de esconder.
  const order = { ro: 0, rw: 1, hidden: 2 } as const;
  ops.sort((a, b) => a.depth - b.depth || order[a.kind] - order[b.kind]);
  const seen = new Set<string>();
  const remountRo: string[] = [];
  for (const op of ops) {
    const key = foldKey(op.rel);
    if (seen.has(key + ":" + op.kind)) continue;
    seen.add(key + ":" + op.kind);
    const host = path.join(vaultReal, ...op.rel.split("/"));
    const dest = `${SANDBOX_VAULT}/${op.rel}`;
    if (op.kind === "ro") args.push("--ro-bind", host, dest);
    else if (op.kind === "rw") args.push("--bind", host, dest);
    else {
      args.push("--tmpfs", dest);
      remountRo.push(dest);
    }
    mounted.push({ rel: op.rel, kind: op.kind });
  }
  for (const d of remountRo) args.push("--remount-ro", d);
  args.push("--remount-ro", "/");

  // Ambiente mínimo e explícito (nada de NODE_OPTIONS herdado).
  const env: Record<string, string> = {
    VAULT_ROOT: SANDBOX_VAULT,
    POLICY_PATH: `${SANDBOX_CONFIG}/${path.basename(policyReal)}`,
    AUDIT_LOG_PATH: `${SANDBOX_LOGS}/${path.basename(o.auditLogPath)}`,
    OBSIDIAN_MCP_SANDBOX: "bwrap",
    HOME: "/tmp",
    LANG: "C.UTF-8",
  };
  if (o.label) env.MCP_CLIENT_LABEL = o.label;
  for (const [k, v] of Object.entries(env)) args.push("--setenv", k, v);
  args.push("--chdir", "/", "--");

  return {
    bwrapArgs: args,
    command: [nodeReal, `${SANDBOX_APP}/dist/server.js`],
    mounted,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliArgs {
  policy: string;
  auditLog: string;
  vault?: string;
  label?: string;
  noSandbox: boolean;
  dryRun: boolean;
}

export function defaultPaths(env: NodeJS.ProcessEnv = process.env): { policy: string; auditLog: string } {
  const home = os.homedir();
  const cfg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const state = env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return {
    policy: path.join(cfg, "obsidian-mcp", "policy.json"),
    auditLog: path.join(state, "obsidian-mcp", "audit.jsonl"),
  };
}

const USAGE = `uso: obsidian-mcp [--policy ARQ] [--audit-log ARQ] [--vault PASTA] [--label NOME] [--no-sandbox] [--dry-run]

  --policy      policy.json (padrão: ~/.config/obsidian-mcp/policy.json)
  --audit-log   log JSONL   (padrão: ~/.local/state/obsidian-mcp/audit.jsonl)
  --vault       raiz do vault (padrão: "vaultRoot" do policy.json)
  --label       rótulo deste cliente no log de auditoria (ex.: claude-code-dev)
  --no-sandbox  roda SEM bubblewrap (registrado no log como sandbox "none")
  --dry-run     só mostra no stderr o que seria montado e sai`;

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
  const d = defaultPaths(env);
  const out: CliArgs = { policy: d.policy, auditLog: d.auditLog, noSandbox: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} precisa de um valor`);
      return v;
    };
    if (a === "--policy") out.policy = path.resolve(val());
    else if (a === "--audit-log") out.auditLog = path.resolve(val());
    else if (a === "--vault") out.vault = path.resolve(val());
    else if (a === "--label") out.label = val();
    else if (a === "--no-sandbox") out.noSandbox = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "-h" || a === "--help") throw new Error(USAGE);
    else throw new Error(`argumento desconhecido: ${a}\n${USAGE}`);
  }
  if (out.label !== undefined && !/^[\w.\-@: ]{0,64}$/.test(out.label)) {
    throw new Error("--label só aceita letras, números e . - _ @ : espaço (até 64)");
  }
  return out;
}

function findBwrap(): string | null {
  for (const p of ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"]) if (existsSync(p)) return p;
  return null;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let cli: CliArgs;
  let policy: CompiledPolicy;
  let vaultRoot: string;
  try {
    cli = parseArgs(argv);
    policy = compilePolicy(loadPolicyFileSync(cli.policy));
    const v = cli.vault ?? policy.policy.vaultRoot;
    if (!v) throw new Error('defina "vaultRoot" no policy.json ou use --vault');
    vaultRoot = v;
    if (!statSync(vaultRoot).isDirectory()) throw new Error("vault não é um diretório");
    mkdirSync(path.dirname(cli.auditLog), { recursive: true, mode: 0o700 });
  } catch (e) {
    log(`não foi possível iniciar: ${(e as Error).message}`);
    process.exit(2);
  }

  const appDir = path.resolve(__dirname, "..");

  if (cli.noSandbox) {
    log("ATENÇÃO: rodando SEM sandbox (--no-sandbox). Só a camada de política protege o vault.");
    process.env.VAULT_ROOT = vaultRoot;
    process.env.POLICY_PATH = cli.policy;
    process.env.AUDIT_LOG_PATH = cli.auditLog;
    process.env.OBSIDIAN_MCP_SANDBOX = "none";
    if (cli.label) process.env.MCP_CLIENT_LABEL = cli.label;
    else delete process.env.MCP_CLIENT_LABEL;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    await (require("./server") as typeof import("./server")).main();
    return;
  }

  const bwrap = findBwrap();
  if (!bwrap) {
    log("bubblewrap (bwrap) não encontrado. Instale com: sudo apt install bubblewrap");
    log("(ou rode com --no-sandbox, por sua conta e risco)");
    process.exit(3);
  }

  let plan: BwrapPlan;
  try {
    plan = planBwrap({
      vaultRoot,
      policy,
      policyPath: cli.policy,
      auditLogPath: cli.auditLog,
      appDir,
      nodePath: process.execPath,
      label: cli.label,
    });
  } catch (e) {
    log(`não foi possível montar o sandbox: ${(e as Error).message}`);
    process.exit(2);
  }
  for (const w of plan.warnings) log(`aviso: ${w}`);

  if (cli.dryRun) {
    for (const m of plan.mounted) log(`${m.kind.padEnd(6)} ${SANDBOX_VAULT}/${m.rel}`);
    log(`bwrap ${plan.bwrapArgs.join(" ")} ${plan.command.join(" ")}`);
    return;
  }

  // Autoteste: o kernel permite user namespaces? Sem isso, não inicia.
  const probe = spawnSync(bwrap, ["--unshare-all", "--ro-bind", "/", "/", "--", "/bin/true"], { stdio: "pipe" });
  if (probe.status !== 0) {
    log(`bubblewrap não conseguiu criar o sandbox: ${probe.stderr.toString().trim()}`);
    log("No Ubuntu 24.04+, verifique o perfil AppArmor do bwrap (pacote bubblewrap do apt).");
    process.exit(3);
  }

  const child = spawn(bwrap, [...plan.bwrapArgs, ...plan.command], { stdio: "inherit", env: {} });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => child.kill(sig));
  }
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
  child.on("error", (e) => {
    log(`falha ao iniciar o bwrap: ${e.message}`);
    process.exit(3);
  });
}

if (require.main === module) {
  main().catch((e) => {
    log(`erro fatal: ${(e as Error)?.stack ?? e}`);
    process.exit(1);
  });
}
