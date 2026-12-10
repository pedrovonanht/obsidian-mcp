import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigError, loadEnv, parsePolicy, parsePolicyText, PolicyStore } from "../src/config";

describe("schema do policy.json", () => {
  it("aceita a policy de fixture e aplica defaults", () => {
    const p = parsePolicy({ folders: [{ path: "A", mode: "full" }] });
    expect(p.maxNoteBytes).toBe(50000);
    expect(p.deny).toContain(".obsidian/**");
  });

  it.each<[unknown, string]>([
    [{ folders: [{ path: "../x", mode: "full" }] }, "path com .."],
    [{ folders: [{ path: "/abs", mode: "full" }] }, "path absoluto"],
    [{ folders: [{ path: "a/", mode: "full" }] }, "barra no fim"],
    [{ folders: [{ path: "a//b", mode: "full" }] }, "segmento vazio"],
    [{ folders: [{ path: "A", mode: "open" }] }, "modo desconhecido"],
    [{ folders: [{ path: "A", mode: "full" }, { path: "a", mode: "blocked" }] }, "pasta duplicada"],
    [{ folders: [], extra: true }, "chave desconhecida"],
    [{ folders: [], allow: ["**"] }, "formato antigo allow"],
    [{ folders: [], maxNoteBytes: -1 }, "limite negativo"],
    [{ folders: [], inbox: "../fora" }, "inbox com .."],
    [{ folders: [], inbox: ".obsidian/ia" }, "inbox em deny"],
    [{ folders: [{ path: "Priv", mode: "blocked" }], inbox: "Priv/IA" }, "inbox em pasta blocked"],
    [{ folders: [], vaultRoot: "relativo" }, "vaultRoot relativo"],
  ])("rejeita %j (%s)", (p: unknown) => {
    expect(() => parsePolicy(p)).toThrow(ConfigError);
  });

  it("rejeita JSON inválido", () => {
    expect(() => parsePolicyText("{")).toThrow(ConfigError);
  });

  it("normaliza caminhos de regra para NFC", () => {
    const p = parsePolicy({ folders: [{ path: "Ciência".normalize("NFD"), mode: "full" }] });
    expect(p.folders[0]!.path).toBe("Ciência".normalize("NFC"));
  });
});

describe("PolicyStore", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-store-"));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("recarrega quando o arquivo muda e falha fechado se ficar inválido", async () => {
    const f = path.join(dir, "policy.json");
    await fsp.writeFile(f, JSON.stringify({ folders: [{ path: "A", mode: "full" }] }));
    const store = new PolicyStore(f);
    expect(store.initSync().modeFor("A/x.md")).toBe("full");

    // troca atômica (como a GUI faz)
    await fsp.writeFile(f + ".tmp", JSON.stringify({ folders: [{ path: "A", mode: "restricted" }] }));
    await fsp.rename(f + ".tmp", f);
    expect((await store.get()).modeFor("A/x.md")).toBe("restricted");

    await fsp.writeFile(f + ".tmp", "{ quebrado");
    await fsp.rename(f + ".tmp", f);
    await expect(store.get()).rejects.toThrow(ConfigError);
    // continua negando enquanto inválido (não volta para a versão antiga)
    await expect(store.get()).rejects.toThrow(ConfigError);

    await fsp.rm(f);
    await expect(store.get()).rejects.toThrow(ConfigError);
  });
});

describe("loadEnv", () => {
  const base = { VAULT_ROOT: "/vault", POLICY_PATH: "/config/policy.json", AUDIT_LOG_PATH: "/logs/audit.jsonl" };
  it("aceita ambiente válido", () => {
    expect(loadEnv(base).VAULT_ROOT).toBe("/vault");
  });
  it("rejeita variável ausente ou relativa", () => {
    expect(() => loadEnv({ ...base, VAULT_ROOT: undefined })).toThrow(ConfigError);
    expect(() => loadEnv({ ...base, POLICY_PATH: "policy.json" })).toThrow(ConfigError);
  });
  it("rejeita rótulo de cliente com caracteres estranhos", () => {
    expect(() => loadEnv({ ...base, MCP_CLIENT_LABEL: 'x"\n{' })).toThrow(ConfigError);
  });
});
