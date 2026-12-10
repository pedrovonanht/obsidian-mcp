import { promises as fsp } from "node:fs";
import path from "node:path";
import { foldWithMap, makeSnippet, queryTerms } from "../src/search";
import { connect, jsonOf, textOf, type Connected } from "./helpers/client";
import { createFixture, type Fixture } from "./helpers/fixture";

type Res = { results: { path: string; snippet: string }[]; total: number; truncated: boolean };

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

const search = async (query: string) => jsonOf<Res>(await c.call("search_notes", { query }));

async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await allFiles(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

describe("search_notes: nunca vaza conteúdo bloqueado", () => {
  it("nenhum marcador secreto de nota bloqueada é encontrado (varredura de todo o vault + fora dele)", async () => {
    const markers = new Set<string>();
    for (const f of [...(await allFiles(fx.vault)), ...(await allFiles(fx.outside))]) {
      for (const m of (await fsp.readFile(f, "utf8")).matchAll(/segredo-[\w-]+/g)) markers.add(m[0]);
    }
    expect(markers.size).toBeGreaterThan(20);
    const empty = await search("termo-que-nao-existe-em-lugar-nenhum");
    for (const m of markers) {
      const r = await search(m);
      expect({ m, r }).toEqual({ m, r: empty });
    }
  });

  it("frontmatter não exposto não é pesquisável (senha, autor)", async () => {
    expect((await search("hunter2")).total).toBe(0);
    expect((await search("Fulano")).total).toBe(0);
  });

  it("nome de nota bloqueada citado em link de nota exposta não é encontrado", async () => {
    for (const q of ["Exames", "Segredo", "apelido", "Sem marca", "imagem.png"]) {
      const r = await search(q);
      expect({ q, total: r.total }).toEqual({ q, total: 0 });
    }
  });

  it("nota restrita sem ai: readable fica fora; com readable entra", async () => {
    expect((await search("segredo-trabalho-sem-marca-123")).total).toBe(0);
    const r = await search("palavra-marcada");
    expect(r.results.map((h) => h.path)).toEqual(["2-Areas/Trabalho/Marcada.md"]);
  });

  it("snippets já saem redigidos", async () => {
    const r = await search("palavra-projeto-x Embeds");
    // Projeto X e o symlink "Link OK" para ele: dois caminhos expostos.
    expect(r.results.map((h) => h.path).sort()).toEqual(["1-Projects/Dev/Projeto X.md", "3-Resources/Link OK.md"]);
    const all = textOf(await c.call("search_notes", { query: "Links" }));
    expect(all).toContain("🔒");
    expect(all).not.toMatch(/Exames|Segredo|apelido|Sem marca/);
    expect(r.results[0]!.snippet.length).toBeLessThan(260);
  });

  it("vale a mudança ao vivo da política: pasta passa a blocked e some da busca", async () => {
    expect((await search("palavra-livre-livros")).total).toBe(1);
    const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
    pol.folders.push({ path: "3-Resources/Sub", mode: "full" });
    pol.folders = pol.folders.map((f: { path: string; mode: string }) =>
      f.path === "3-Resources" ? { ...f, mode: "blocked" } : f,
    );
    await fsp.writeFile(fx.policyPath + ".tmp", JSON.stringify(pol));
    await fsp.rename(fx.policyPath + ".tmp", fx.policyPath);
    expect((await search("palavra-livre-livros")).total).toBe(0);
  });
});

describe("search_notes: comportamento", () => {
  it("sem diferenciar maiúsculas e acentos, inclusive nome NFD no disco", async () => {
    expect((await search("ACAO")).results.map((h) => h.path)).toContain("3-Resources/Ação.md");
    expect((await search("ciência")).results.map((h) => h.path)).toContain("3-Resources/Ciência.md");
    expect((await search("CIENCIA")).results.map((h) => h.path)).toContain("3-Resources/Ciência.md");
  });

  it("AND entre termos; casa também no caminho", async () => {
    expect((await search("palavra-projeto-x palavra-livre-livros")).total).toBe(0);
    expect((await search("Dev palavra-projeto-x")).total).toBeGreaterThanOrEqual(1);
  });

  it("limita a maxSearchResults e indica truncamento", async () => {
    const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
    await fsp.writeFile(fx.policyPath + ".tmp", JSON.stringify({ ...pol, maxSearchResults: 2 }));
    await fsp.rename(fx.policyPath + ".tmp", fx.policyPath);
    const r = await search("md");
    expect(r.results).toHaveLength(2);
    expect(r.total).toBeGreaterThan(2);
    expect(r.truncated).toBe(true);
  });

  it("consulta vazia, só espaços, longa demais ou com chave extra → entrada inválida", async () => {
    for (const args of [{ query: "" }, { query: "   " }, { query: "x".repeat(257) }, { query: "a", folder: "x" }, {}]) {
      const r = await c.call("search_notes", args as Record<string, unknown>);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toBe("entrada inválida");
    }
  });

  it("registra os caminhos devolvidos para a auditoria", async () => {
    await search("palavra-marcada");
    const rec = c.calls.at(-1)!;
    expect(rec.tool).toBe("search_notes");
    expect(rec.outcome.paths).toEqual(["2-Areas/Trabalho/Marcada.md"]);
  });
});

describe("utilitários", () => {
  it("foldWithMap mapeia de volta para o original", () => {
    const { folded, map } = foldWithMap("Olá Ação");
    expect(folded).toBe("ola acao");
    const at = folded.indexOf("acao");
    expect("Olá Ação".slice(map[at]!, map[at + 4]!)).toBe("Ação");
  });
  it("queryTerms deduplica e dobra", () => {
    expect(queryTerms("  Ação ACAO  x ")).toEqual(["acao", "x"]);
  });
  it("snippet não parte emoji e marca reticências", () => {
    const t = "🔒".repeat(100) + "alvo" + "🔒".repeat(100);
    const s = makeSnippet(t, 200, 204);
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(s).not.toContain("�");
    expect(Array.from(s).every((ch) => ch === "🔒" || /[a-z…]/.test(ch))).toBe(true);
  });
});
