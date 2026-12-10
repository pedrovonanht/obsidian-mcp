import { promises as fsp } from "node:fs";
import { compilePolicy, parsePolicy } from "../src/config";
import { buildLinkIndex, filterFrontmatter, LOCK, redactLinks, renderNote, truncateUtf8 } from "../src/redact";
import { connect, jsonOf, type Connected } from "./helpers/client";
import { createFixture, type Fixture } from "./helpers/fixture";

const EXPOSED = [
  "3-Resources/Livros.md",
  "1-Projects/Dev/Projeto X.md",
  "2-Areas/Trabalho/Marcada.md",
  "3-Resources/Ação.md",
];
const idx = buildLinkIndex(EXPOSED);
const r = (t: string, from = "3-Resources/Livros.md") => redactLinks(t, idx, from);
const L = `[[${LOCK}]]`;

describe("wikilinks", () => {
  it("nota bloqueada vira [[🔒]]; nota liberada fica intacta", () => {
    expect(r("ver [[Exames]] e [[Livros]]")).toBe(`ver ${L} e [[Livros]]`);
  });
  it("alias e âncora: alvo decide, alias some junto quando bloqueado", () => {
    expect(r("[[Livros|meus livros]]")).toBe("[[Livros|meus livros]]");
    expect(r("[[Exames|exame de sangue]]")).toBe(L);
    expect(r("[[Livros#Seção]]")).toBe("[[Livros#Seção]]");
    expect(r("[[Exames#Resultado]]")).toBe(L);
    expect(r("[[Exames#Resultado|ver]]")).toBe(L);
    expect(r("[[Livros#^bloco123]]")).toBe("[[Livros#^bloco123]]");
    expect(r("| [[Exames\\|alias]] |")).toBe(`| ${L} |`);
    expect(r("| [[Livros\\|alias]] |")).toBe("| [[Livros\\|alias]] |");
  });
  it("âncora na própria nota fica intacta", () => {
    expect(r("[[#Seção]]")).toBe("[[#Seção]]");
  });
  it("caminho completo, parcial, com .md, maiúsculas e NFD", () => {
    expect(r("[[1-Projects/Dev/Projeto X]]")).toBe("[[1-Projects/Dev/Projeto X]]");
    expect(r("[[Dev/Projeto X.md]]")).toBe("[[Dev/Projeto X.md]]");
    expect(r("[[projeto x]]")).toBe("[[projeto x]]");
    expect(r("[[Ação]]".normalize("NFD"))).toBe("[[Ação]]".normalize("NFD"));
    expect(r("[[2-Areas/Saude/Privado]]")).toBe(L);
    expect(r("[[Outra/Livros]]")).toBe(L);
    expect(r("[[s/Livros]]")).toBe(L); // sufixo só vale na fronteira de pasta
    expect(r("[[Resources/Livros]]")).toBe(L);
    expect(r("[[../3-Resources/Livros]]")).toBe(L);
  });
  it("nome igual a uma nota bloqueada mas resolvível para uma exposta fica (nada novo vaza)", () => {
    expect(r("[[Livros]]")).toBe("[[Livros]]");
  });
  it("vazio, só espaços, anexos e vários na mesma linha", () => {
    expect(r("[[]]")).toBe(L);
    expect(r("[[  ]]")).toBe(L);
    expect(r("[[foto.png]] [[doc.pdf]]")).toBe(`${L} ${L}`);
    expect(r("[[Exames]][[Livros]][[Segredo]]")).toBe(`${L}[[Livros]]${L}`);
  });
  it("dentro de blocos de código também é redigido", () => {
    expect(r("```\n[[Exames]]\n```")).toBe(`\`\`\`\n${L}\n\`\`\``);
  });
});

describe("embeds", () => {
  it("nunca resolve conteúdo; bloqueado vira ![[🔒]]", () => {
    expect(r("![[Exames]]")).toBe(`!${L}`);
    expect(r("![[Livros]]")).toBe("![[Livros]]");
    expect(r("![[Exames#Seção|200]]")).toBe(`!${L}`);
    expect(r("![[imagem.png]]")).toBe(`!${L}`);
  });
});

describe("links markdown internos", () => {
  const M = `[${LOCK}](${LOCK})`;
  it("redige alvo bloqueado, mantém alvo exposto e URLs externas", () => {
    expect(r("[exame](Saude/Exames.md)")).toBe(M);
    expect(r("[livros](Livros.md)")).toBe("[livros](Livros.md)");
    expect(r("[px](../1-Projects/Dev/Projeto%20X.md)")).toBe("[px](../1-Projects/Dev/Projeto%20X.md)");
    expect(r("[px](<1-Projects/Dev/Projeto X.md>)")).toBe("[px](<1-Projects/Dev/Projeto X.md>)");
    expect(r("[x](../2-Areas/Saude/Privado.md)")).toBe(M);
    expect(r("[x](../../../etc/passwd)")).toBe(M);
    expect(r("[x](%zz)")).toBe(M);
    expect(r("![img](foto.png)")).toBe(`!${M}`);
    expect(r("[site](https://exemplo.com/a.md)")).toBe("[site](https://exemplo.com/a.md)");
    expect(r("[topo](#Seção)")).toBe("[topo](#Seção)");
    expect(r('[l](Livros.md "título")')).toBe('[l](Livros.md "título")');
  });
  it("obsidian:// e file:// sempre redigidos, em link ou soltos", () => {
    expect(r("[a](obsidian://open?vault=v&file=2-Areas%2FSaude%2FPrivado)")).toBe(M);
    expect(r("[a](file:///home/u/vault/x.md)")).toBe(M);
    expect(r("veja <obsidian://open?file=Segredo> ou obsidian://open?file=X")).toBe(`veja ${LOCK} ou ${LOCK}`);
  });
});

describe("frontmatter", () => {
  it("só as chaves permitidas, valores higienizados e com links redigidos", () => {
    const fm = filterFrontmatter(
      { tags: ["a"], created: new Date("2026-01-10"), aliases: ["[[Exames]]"], senha: "x", ai: "cloud" },
      ["tags", "created", "aliases", "inexistente"],
      (s) => r(s),
    );
    expect(fm).toEqual({ tags: ["a"], created: "2026-01-10", aliases: [L] });
  });
  it("chave permitida não puxa protótipo", () => {
    expect(filterFrontmatter({}, ["toString", "__proto__", "constructor"])).toEqual({});
  });
  it("orçamento de nós contém YAML gigante", () => {
    const big = Array.from({ length: 10_000 }, (_, i) => `t${i}`);
    const fm = filterFrontmatter({ tags: big }, ["tags"]);
    expect(fm.tags).toBeUndefined();
  });
});

describe("truncamento", () => {
  it("respeita UTF-8", () => {
    const { text, truncated } = truncateUtf8("ááá", 3);
    expect(truncated).toBe(true);
    expect(text).toBe("á");
  });
  it("redige antes de truncar: link cortado ao meio nunca vaza o nome", () => {
    const pol = compilePolicy(parsePolicy({ folders: [{ path: "3-Resources", mode: "full" }], maxNoteBytes: 256 }));
    const body = "x".repeat(250) + "[[Segredo Muito Sensível]]";
    const out = renderNote(
      { abs: "/x", rel: "3-Resources/A.md", realRel: "3-Resources/A.md", mode: "full", raw: body },
      pol.policy,
      idx,
    )!;
    expect(out.truncated).toBe(true);
    expect(out.content).not.toMatch(/Segredo|Sens/);
  });
});

describe("integração via read_note (vault de fixture)", () => {
  let fx: Fixture;
  let c: Connected;
  beforeAll(async () => {
    fx = await createFixture();
    c = await connect(fx);
  });
  afterAll(async () => {
    await c.close();
    await fx.cleanup();
  });

  it("Projeto X: links e embeds para notas bloqueadas redigidos", async () => {
    const n = jsonOf<{ content: string }>(await c.call("read_note", { path: "1-Projects/Dev/Projeto X.md" }));
    expect(n.content).toContain(
      `Links: [[Livros]], ${L}, ${L}, [[Livros#Seção]], [[Marcada]], ${L}.`,
    );
    expect(n.content).toContain(`Embeds: !${L} ![[Livros]] !${L}`);
    expect(n.content).not.toMatch(/Exames|Segredo|apelido|Sem marca|imagem/);
  });

  it("Livros: [[Projeto X]] fica, [[Exames]] some", async () => {
    const n = jsonOf<{ content: string }>(await c.call("read_note", { path: "3-Resources/Livros.md" }));
    expect(n.content).toContain(`Ver [[Projeto X]] e ${L}.`);
  });

  it("link para nota restrita sem ai: readable é redigido; com readable fica", async () => {
    await fsp.writeFile(`${fx.vault}/3-Resources/Trab.md`, "[[Sem marca]] [[Marcada]] [[Cloud]]");
    const n = jsonOf<{ content: string }>(await c.call("read_note", { path: "3-Resources/Trab.md" }));
    expect(n.content).toBe(`${L} [[Marcada]] ${L}`);
  });

  it("link para nota via symlink que aponta para bloqueada é redigido", async () => {
    await fsp.writeFile(`${fx.vault}/3-Resources/Sym.md`, "[[Link Saude]] [[Link OK]]");
    const n = jsonOf<{ content: string }>(await c.call("read_note", { path: "3-Resources/Sym.md" }));
    expect(n.content).toBe(`${L} [[Link OK]]`);
  });

  it("frontmatter exposto com wikilink para nota bloqueada é redigido", async () => {
    await fsp.writeFile(`${fx.vault}/3-Resources/FM.md`, "---\naliases: ['[[Exames]]', 'ok']\nsenha: x\n---\ncorpo");
    const n = jsonOf<{ frontmatter: Record<string, unknown> }>(await c.call("read_note", { path: "3-Resources/FM.md" }));
    expect(n.frontmatter).toEqual({ aliases: [L, "ok"] });
  });
});
