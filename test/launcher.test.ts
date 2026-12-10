/**
 * Launcher/sandbox. Os testes de integração rodam o bubblewrap de verdade e
 * são pulados se ele não estiver instalado.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import path from "node:path";
import { compilePolicy, loadPolicyFileSync } from "../src/config";
import { parseArgs, planBwrap, type LauncherOptions } from "../src/launcher";
import { createFixture, type Fixture } from "./helpers/fixture";

const ROOT = path.join(__dirname, "..");
const BWRAP = ["/usr/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => existsSync(p));
const itBwrap = BWRAP ? it : it.skip;

let fx: Fixture;
let cfgDir: string;
let logDir: string;
let opts: LauncherOptions;

beforeAll(() => {
  execFileSync(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
    cwd: ROOT,
    stdio: "pipe",
  });
}, 60_000);

beforeEach(async () => {
  fx = await createFixture();
  // policy e logs FORA da pasta que contém o vault (o launcher recusa sobreposição)
  cfgDir = path.join(fx.dir, "config");
  logDir = path.join(fx.dir, "logs");
  await fsp.mkdir(cfgDir);
  await fsp.mkdir(logDir);
  await fsp.copyFile(fx.policyPath, path.join(cfgDir, "policy.json"));
  opts = {
    vaultRoot: fx.vault,
    policy: compilePolicy(loadPolicyFileSync(path.join(cfgDir, "policy.json"))),
    policyPath: path.join(cfgDir, "policy.json"),
    auditLogPath: path.join(logDir, "audit.jsonl"),
    appDir: ROOT,
    nodePath: process.execPath,
    label: "teste",
  };
});
afterEach(async () => {
  await fx.cleanup();
});

describe("planBwrap", () => {
  it("isola rede, limpa ambiente e tira capabilities", () => {
    const { bwrapArgs, command } = planBwrap(opts);
    for (const f of ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"]) expect(bwrapArgs).toContain(f);
    expect(bwrapArgs.join(" ")).toContain("--cap-drop ALL");
    expect(bwrapArgs.at(-1)).toBe("--");
    expect(command[1]).toBe("/app/dist/server.js");
    expect(bwrapArgs.join(" ")).toContain("--setenv OBSIDIAN_MCP_SANDBOX bwrap");
    expect(bwrapArgs.join(" ")).toContain("--setenv MCP_CLIENT_LABEL teste");
    expect(bwrapArgs.join(" ")).not.toMatch(/--share-net|NODE_OPTIONS/);
  });

  it("monta só pastas liberadas (ro), inbox (rw) e esconde blocked/deny", () => {
    const { mounted } = planBwrap(opts);
    const by = (k: string) => mounted.filter((m) => m.kind === k).map((m) => m.rel.normalize("NFC")).sort();
    expect(by("ro")).toEqual(["1-Projects/Ciência", "1-Projects/Dev", "2-Areas/Trabalho", "3-Resources"].sort());
    expect(by("rw")).toEqual(["0-Inbox/IA"]);
    expect(by("hidden")).toEqual(["3-Resources/Diario", "3-Resources/Médico", "3-Resources/Saude"].sort());
  });

  it("pai montado antes do filho; esconder vem depois de montar", () => {
    const { bwrapArgs } = planBwrap(opts);
    const idx = (s: string) => bwrapArgs.findIndex((a, i) => bwrapArgs[i - 1] !== undefined && a === s);
    expect(idx("/vault/3-Resources")).toBeLessThan(idx("/vault/3-Resources/Saude"));
    expect(bwrapArgs.lastIndexOf("--remount-ro")).toBeGreaterThan(idx("/vault/3-Resources/Saude"));
  });

  it("pasta liberada que é symlink não é montada", async () => {
    await fsp.symlink(path.join(fx.vault, "4-Archive"), path.join(fx.vault, "Link Pasta"));
    const pol = JSON.parse(await fsp.readFile(opts.policyPath, "utf8"));
    pol.folders.push({ path: "Link Pasta", mode: "full" });
    const plan = planBwrap({ ...opts, policy: compilePolicy(pol) });
    expect(plan.mounted.map((m) => m.rel)).not.toContain("Link Pasta");
    expect(plan.warnings.join()).toMatch(/Link Pasta/);
    expect(plan.bwrapArgs.join(" ")).not.toContain("4-Archive");
  });

  it("recusa policy ou log dentro do vault, ou pasta que contém o vault", () => {
    expect(() => planBwrap({ ...opts, policyPath: path.join(fx.vault, "Raiz.md") })).toThrow(/policy/);
    expect(() => planBwrap({ ...opts, policyPath: fx.policyPath })).toThrow(/policy/); // <tmp>/policy.json: pasta contém o vault
    expect(() => planBwrap({ ...opts, auditLogPath: path.join(fx.vault, "audit.jsonl") })).toThrow(/log/);
    expect(() => planBwrap({ ...opts, appDir: fx.dir })).toThrow(/app/);
  });
});

describe("parseArgs", () => {
  it("defaults XDG e flags", () => {
    const a = parseArgs(["--label", "cc", "--no-sandbox"], { HOME: "/h", XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s" });
    expect(a).toMatchObject({
      policy: "/c/obsidian-mcp/policy.json",
      auditLog: "/s/obsidian-mcp/audit.jsonl",
      label: "cc",
      noSandbox: true,
    });
  });
  it("recusa argumento desconhecido e rótulo estranho", () => {
    expect(() => parseArgs(["--share-net"])).toThrow(/desconhecido/);
    expect(() => parseArgs(["--label", 'a"b'])).toThrow(/label/);
    expect(() => parseArgs(["--policy"])).toThrow(/valor/);
  });
});

/** Script rodado DENTRO do sandbox com exatamente os mesmos argumentos do bwrap. */
const PROBE = `
const fs = require("fs"), net = require("net"), os = require("os");
const out = {};
function tree(d, rel = "") {
  const r = [];
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = rel ? rel + "/" + e.name : e.name;
    r.push(p + (e.isDirectory() ? "/" : e.isSymbolicLink() ? "@" : ""));
    if (e.isDirectory()) r.push(...tree(d + "/" + e.name, p));
  }
  return r;
}
out.vault = tree("/vault").map((s) => s.normalize("NFC")).sort();
out.root = fs.readdirSync("/").sort();
out.ifaces = Object.keys(os.networkInterfaces());
const tryW = (f) => { try { fs.writeFileSync(f, "x"); return "ok"; } catch (e) { return e.code; } };
out.writeAllowed = tryW("/vault/3-Resources/novo.md");
out.writeInbox = tryW("/vault/0-Inbox/IA/teste.md");
out.writeConfig = tryW("/config/policy.json");
out.writeHidden = tryW("/vault/3-Resources/Saude/x.md");
out.writeRoot = tryW("/vault/x.md");
out.hostTmp = fs.existsSync(process.argv[1]);
out.env = Object.keys(process.env).sort();
out.capEff = fs.readFileSync("/proc/self/status", "utf8").match(/CapEff:\\s*(\\w+)/)[1];
const s = net.connect(53, "1.1.1.1");
s.setTimeout(3000);
const done = (r) => { out.net = r; process.stdout.write(JSON.stringify(out)); process.exit(0); };
s.on("connect", () => done("CONECTOU")); s.on("error", (e) => done(e.code)); s.on("timeout", () => done("timeout"));
`;

describe("sandbox real (bubblewrap)", () => {
  itBwrap("dentro do sandbox: só pastas liberadas, sem rede, escrita só no inbox", () => {
    const { bwrapArgs, command } = planBwrap(opts);
    const r = spawnSync(BWRAP!, [...bwrapArgs, command[0]!, "-e", PROBE, fx.dir], { encoding: "utf8", timeout: 20_000 });
    expect(r.stderr).toBe("");
    const out = JSON.parse(r.stdout);

    expect(out.net).toMatch(/ENETUNREACH|EHOSTUNREACH|EACCES|ECONNREFUSED/);
    expect(out.ifaces).toEqual(["lo"]);
    expect(out.capEff).toMatch(/^0+$/);
    expect(out.hostTmp).toBe(false); // /tmp do host não é visível

    // /vault só tem as pastas liberadas e o inbox; blocked/deny aparecem vazias.
    const top = out.vault.filter((p: string) => !p.slice(0, -1).includes("/"));
    expect(top.sort()).toEqual(["0-Inbox/", "1-Projects/", "2-Areas/", "3-Resources/"]);
    expect(out.vault).not.toEqual(expect.arrayContaining([expect.stringMatching(/4-Archive|Nova Pasta|Raiz|Pessoal|\.obsidian|\.trash|2-Areas\/Saude/)]));
    expect(out.vault.filter((p: string) => /3-Resources\/(Saude|Diario|Médico)\/./.test(p))).toEqual([]);
    expect(out.vault).toContain("3-Resources/Saude/"); // existe como ponto de montagem vazio
    expect(out.vault).toContain("2-Areas/Trabalho/Sem marca.md"); // está na pasta: quem filtra é a política

    expect(out.writeAllowed).toBe("EROFS");
    expect(out.writeHidden).toBe("EROFS");
    expect(out.writeRoot).toMatch(/EROFS|EACCES/);
    expect(out.writeConfig).toBe("EROFS");
    expect(out.writeInbox).toBe("ok");

    expect(out.root).not.toContain("home");
    expect(out.root).not.toContain("workspaces");
    expect(out.env).toEqual(
      ["AUDIT_LOG_PATH", "HOME", "LANG", "MCP_CLIENT_LABEL", "OBSIDIAN_MCP_SANDBOX", "POLICY_PATH", "PWD", "VAULT_ROOT"].sort(),
    );
  }, 30_000);

  itBwrap("MCP ponta a ponta pelo launcher, com auditoria marcando sandbox bwrap", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        path.join(ROOT, "dist", "launcher.js"),
        "--policy", opts.policyPath,
        "--vault", fx.vault,
        "--audit-log", opts.auditLogPath,
        "--label", "claude-code-teste",
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stderr: "pipe",
    });
    const client = new Client({ name: "launcher-test", version: "1" });
    await client.connect(transport);
    try {
      const call = async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect((await call("read_note", { path: "3-Resources/Livros.md" })).isError).toBeFalsy();
      expect((await call("read_note", { path: "1-Projects/Ciência/Experimento.md" })).isError).toBeFalsy();
      const blocked = await call("read_note", { path: "3-Resources/Saude/Exames.md" });
      const missing = await call("read_note", { path: "nao/existe.md" });
      expect(blocked).toEqual(missing);
      expect((await call("write_note", { title: "Do sandbox", content: "oi" })).isError).toBeFalsy();
    } finally {
      await client.close();
    }
    expect(await fsp.readFile(path.join(fx.vault, "0-Inbox", "IA", "Do sandbox.md"), "utf8")).toMatch(/oi$/);
    const lines = (await fsp.readFile(opts.auditLogPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(5);
    for (const l of lines) {
      expect(l.sandbox).toBe("bwrap");
      expect(l.client.label).toBe("claude-code-teste");
    }
  }, 30_000);

  it("--dry-run mostra o plano no stderr e não escreve no stdout", () => {
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "dist", "launcher.js"), "--policy", opts.policyPath, "--vault", fx.vault, "--audit-log", opts.auditLogPath, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/hidden \/vault\/3-Resources\/Saude/);
  });

  it("policy inválida → não inicia (exit 2), nada no stdout", async () => {
    await fsp.writeFile(opts.policyPath, '{"folders":[{"path":"../x","mode":"full"}]}');
    const r = spawnSync(process.execPath, [path.join(ROOT, "dist", "launcher.js"), "--policy", opts.policyPath, "--vault", fx.vault], {
      encoding: "utf8",
      input: "",
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
  });
});
