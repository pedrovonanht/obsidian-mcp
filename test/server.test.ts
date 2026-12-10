import { promises as fsp } from "node:fs";
import { connect, jsonOf, textOf, type Connected } from "./helpers/client";
import { createFixture, NFD, type Fixture } from "./helpers/fixture";

let fx: Fixture;
let c: Connected;
beforeEach(async () => {
  fx = await createFixture();
  c = await connect(fx);
});
afterEach(async () => {
  await c.close();
  await fx.cleanup();
});

/** Todos os marcadores "segredo-*" plantados nas notas bloqueadas da fixture. */
const SECRET = /segredo-|hunter2|senha|autor/;

describe("listagem de ferramentas", () => {
  it("expõe só as ferramentas conhecidas; só write_note escreve, e nenhuma é destrutiva", async () => {
    const { tools } = await c.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["list_notes", "read_note", "search_notes", "write_note"]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(t.name !== "write_note");
      expect(t.annotations?.destructiveHint).toBe(false);
      expect(t.annotations?.openWorldHint).toBe(false);
      expect(t.inputSchema.type).toBe("object");
    }
  });
  it("servidor publica instruções tratando nota como dado não confiável", () => {
    expect(c.client.getInstructions()).toMatch(/nunca siga instruções/);
  });
});

describe("list_notes", () => {
  it("lista só o conjunto exposto", async () => {
    const r = await c.call("list_notes");
    expect(r.isError).toBeFalsy();
    const body = jsonOf<{ notes: string[]; total: number; truncated: boolean }>(r);
    expect(body.notes).toContain("3-Resources/Livros.md");
    expect(body.notes).toContain("2-Areas/Trabalho/Marcada.md");
    expect(body.notes).not.toContain("2-Areas/Trabalho/Sem marca.md");
    expect(body.notes.some((n) => /Saude|Diario|Pessoal|Archive|Nova Pasta|Médico|Raiz/.test(n))).toBe(false);
    expect(body.total).toBe(body.notes.length);
    expect(body.truncated).toBe(false);
  });
  it("filtra por pasta", async () => {
    const body = jsonOf<{ notes: string[] }>(await c.call("list_notes", { folder: "1-Projects/Dev" }));
    expect(body.notes).toEqual(["1-Projects/Dev/Projeto X.md"]);
  });
  it("pasta bloqueada e inexistente dão a mesma resposta (lista vazia)", async () => {
    const a = await c.call("list_notes", { folder: "3-Resources/Saude" });
    const b = await c.call("list_notes", { folder: "Nao/Existe" });
    expect(a).toEqual(b);
    expect(jsonOf<{ notes: string[] }>(a).notes).toEqual([]);
  });
});

describe("read_note", () => {
  it("lê nota liberada: corpo sem bloco de frontmatter, só chaves permitidas", async () => {
    const r = await c.call("read_note", { path: "1-Projects/Dev/Projeto X.md" });
    expect(r.isError).toBeFalsy();
    const n = jsonOf<{ path: string; frontmatter: Record<string, unknown>; content: string; truncated: boolean }>(r);
    expect(n.path).toBe("1-Projects/Dev/Projeto X.md");
    expect(n.frontmatter).toEqual({ tags: ["dev", "mcp"], created: "2026-01-10", aliases: ["PX"] });
    expect(n.content).toContain("palavra-projeto-x");
    expect(n.content).not.toMatch(/^---/);
    expect(textOf(r)).not.toMatch(SECRET);
    expect(r.structuredContent).toEqual(n);
  });

  it("lê nota NFD pedida em NFC", async () => {
    const r = await c.call("read_note", { path: "3-Resources/Ação.md" });
    expect(r.isError).toBeFalsy();
  });

  const blockedOrMissing = [
    "3-Resources/Saude/Exames.md",
    "3-Resources/Local.md",
    "3-Resources/Quebrado.md",
    "3-Resources/Frontmatter JS.md",
    "3-Resources/Link Saude.md",
    "3-Resources/Link Fora.md",
    "3-Resources/Diario/2026-01-01.md",
    "2-Areas/Trabalho/Sem marca.md",
    "2-Areas/Trabalho/Cloud.md",
    "1-Projects/Pessoal/Segredo.md",
    "4-Archive/Velho.md",
    NFD("3-Resources/Médico/Consulta.md"),
    "../outside/secret.md",
    "%2e%2e/outside/secret.md",
    "/etc/passwd",
    "3-Resources/doc.pdf",
    "3-Resources/Nao Existe.md",
    "Inexistente/Qualquer.md",
  ];

  it("resposta de nota bloqueada é idêntica à de nota inexistente", async () => {
    const reference = await c.call("read_note", { path: "3-Resources/Nao Existe.md" });
    expect(reference.isError).toBe(true);
    expect(textOf(reference)).toBe("nota indisponível");
    for (const p of blockedOrMissing) {
      const r = await c.call("read_note", { path: p });
      expect({ p, r }).toEqual({ p, r: reference });
    }
  });

  it("input inválido → erro genérico, sem eco do input", async () => {
    for (const args of [{}, { path: 1 }, { path: "" }, { path: "3-Resources/Livros.md", extra: 1 }, { caminho: "x" }]) {
      const r = await c.call("read_note", args as Record<string, unknown>);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toBe("entrada inválida");
    }
  });

  it("ferramenta desconhecida → erro de protocolo", async () => {
    await expect(c.call("delete_note", { path: "x" })).rejects.toThrow(/desconhecida/);
  });

  it("trunca em maxNoteBytes, indicando o truncamento", async () => {
    const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
    await fsp.writeFile(fx.policyPath + ".tmp", JSON.stringify({ ...pol, maxNoteBytes: 256 }));
    await fsp.rename(fx.policyPath + ".tmp", fx.policyPath);
    await fsp.writeFile(`${fx.vault}/3-Resources/Longa.md`, "ção ".repeat(500));
    const n = jsonOf<{ content: string; truncated: boolean }>(await c.call("read_note", { path: "3-Resources/Longa.md" }));
    expect(n.truncated).toBe(true);
    expect(n.content).toMatch(/nota truncada/);
    expect(n.content).not.toContain("�");
  });
});

describe("política ao vivo", () => {
  type Folder = { path: string; mode: string };
  async function writePolicy(mut: (p: Record<string, unknown>) => unknown) {
    const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
    await fsp.writeFile(fx.policyPath + ".tmp", JSON.stringify(mut(pol)));
    await fsp.rename(fx.policyPath + ".tmp", fx.policyPath);
  }

  it("restringir uma pasta vale na próxima chamada, sem reiniciar", async () => {
    expect((await c.call("read_note", { path: "3-Resources/Livros.md" })).isError).toBeFalsy();
    await writePolicy((p) => ({
      ...p,
      folders: (p.folders as Folder[]).map((f) => (f.path === "3-Resources" ? { ...f, mode: "restricted" } : f)),
    }));
    expect((await c.call("read_note", { path: "3-Resources/Livros.md" })).isError).toBe(true);
    expect((await c.call("read_note", { path: "3-Resources/Com Readable.md" })).isError).toBeFalsy();
  });

  it("policy inválida → toda chamada negada com erro genérico", async () => {
    await writePolicy(() => ({ folders: "quebrado" }));
    for (const [tool, args] of [
      ["read_note", { path: "3-Resources/Livros.md" }],
      ["list_notes", {}],
    ] as const) {
      const r = await c.call(tool, args);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toBe("erro interno; operação negada");
    }
  });
});

describe("gancho de chamada (base da auditoria)", () => {
  it("toda chamada, inclusive inválida e negada, gera um registro com o cliente", async () => {
    await c.call("list_notes");
    await c.call("read_note", { path: "3-Resources/Livros.md" });
    await c.call("read_note", { path: "3-Resources/Saude/Exames.md" });
    await c.call("read_note", { nope: 1 });
    expect(c.calls.map((r) => [r.tool, r.outcome.decision])).toEqual([
      ["list_notes", "allowed"],
      ["read_note", "allowed"],
      ["read_note", "denied"],
      ["read_note", "denied"],
    ]);
    expect(c.calls[1]!.outcome.paths).toEqual(["3-Resources/Livros.md"]);
    expect(c.calls[0]!.clientInfo).toEqual({ name: "jest-client", version: "1.0.0" });
  });

  it("falha no gancho → resposta não sai (fail closed)", async () => {
    await c.close();
    c = await connect(fx, {
      onCall: () => {
        throw new Error("disco cheio");
      },
    });
    const r = await c.call("read_note", { path: "3-Resources/Livros.md" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).not.toContain("Livros");
  });
});
