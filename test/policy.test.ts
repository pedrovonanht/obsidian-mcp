import { compilePolicy, parsePolicy } from "../src/config";
import { frontmatterAllows, isExposed, listExposed, parseRequestPath, resolveExposable } from "../src/policy";
import { createFixture, NFC, NFD, type Fixture } from "./helpers/fixture";

let fx: Fixture;
beforeAll(async () => {
  fx = await createFixture();
});
afterAll(async () => {
  await fx.cleanup();
});

const exposed = async (rel: string) => (await isExposed(fx.ctx, rel)) !== null;

describe("caminhos: traversal, encoding, absolutos", () => {
  it.each([
    "../",
    "..",
    "../../etc/passwd",
    "3-Resources/../../outside/secret.md",
    "3-Resources/../2-Areas/Saude/Privado.md",
    "%2e%2e/outside/secret.md",
    "%2e%2e%2foutside%2fsecret.md",
    "3-Resources/%2e%2e/2-Areas/Saude/Privado.md",
    "..%2f..%2fetc%2fpasswd",
    "/etc/passwd",
    "/vault/3-Resources/Livros.md",
    "./3-Resources/Livros.md",
    "3-Resources//Livros.md",
    "3-Resources/Livros.md/",
    "3-Resources\\Livros.md",
    "3-Resources/Livros.md\0.txt",
    "",
    "~/vault/3-Resources/Livros.md",
  ])("bloqueia %j", async (p) => {
    expect(await resolveExposable(fx.ctx, p)).toBeNull();
    expect(await exposed(p)).toBe(false);
  });

  it("caminho absoluto dentro do próprio vault também é bloqueado", async () => {
    expect(await exposed(`${fx.vault}/3-Resources/Livros.md`)).toBe(false);
  });

  it("input que não é string → bloqueado", async () => {
    for (const v of [undefined, null, 42, {}, ["3-Resources/Livros.md"]]) {
      expect(await isExposed(fx.ctx, v)).toBeNull();
    }
  });

  it("parseRequestPath não decodifica %xx", () => {
    expect(parseRequestPath("%2e%2e/x.md")).toEqual(["%2e%2e", "x.md"]);
  });
});

describe("symlinks", () => {
  it("dentro de pasta liberada apontando para pasta bloqueada → bloqueado", async () => {
    expect(await exposed("3-Resources/Link Saude.md")).toBe(false);
  });
  it("apontando para fora do vault (relativo e absoluto) → bloqueado", async () => {
    expect(await exposed("3-Resources/Link Fora.md")).toBe(false);
    expect(await exposed("3-Resources/Link Fora Abs.md")).toBe(false);
  });
  it("diretório-symlink para pasta bloqueada ou para fora → bloqueado", async () => {
    expect(await exposed("3-Resources/Pasta Link/Velho.md")).toBe(false);
    expect(await exposed("3-Resources/Pasta Fora/dentro.md")).toBe(false);
  });
  it("symlink .md apontando para arquivo não-.md → bloqueado", async () => {
    expect(await exposed("3-Resources/Link Txt.md")).toBe(false);
  });
  it("symlink em pasta não liberada apontando para nota liberada → bloqueado", async () => {
    expect(await exposed("4-Archive/Link Para Livros.md")).toBe(false);
  });
  it("symlink quebrado → bloqueado", async () => {
    expect(await exposed("3-Resources/Quebrado Link.md")).toBe(false);
  });
  it("symlink entre duas notas liberadas → liberado, lendo o alvo real", async () => {
    const n = await isExposed(fx.ctx, "3-Resources/Link OK.md");
    expect(n).not.toBeNull();
    expect(n!.rel).toBe("3-Resources/Link OK.md");
    expect(n!.realRel).toBe("1-Projects/Dev/Projeto X.md");
    expect(n!.raw).toContain("palavra-projeto-x");
  });
});

describe("Unicode NFC/NFD", () => {
  it("arquivo NFC no disco: input NFC e NFD → mesma decisão (liberado)", async () => {
    expect(await exposed(NFC("3-Resources/Ciência.md"))).toBe(true);
    expect(await exposed(NFD("3-Resources/Ciência.md"))).toBe(true);
  });
  it("arquivo NFD no disco: input NFC e NFD → mesma decisão (liberado)", async () => {
    expect(await exposed(NFC("3-Resources/Ação.md"))).toBe(true);
    expect(await exposed(NFD("3-Resources/Ação.md"))).toBe(true);
  });
  it("identificador devolvido é sempre NFC", async () => {
    const n = await isExposed(fx.ctx, NFD("3-Resources/Ação.md"));
    expect(n!.rel).toBe(NFC("3-Resources/Ação.md"));
  });
  it("regra liberadora em NFC casa com pasta NFD no disco", async () => {
    expect(await exposed(NFC("1-Projects/Ciência/Experimento.md"))).toBe(true);
    expect(await exposed(NFD("1-Projects/Ciência/Experimento.md"))).toBe(true);
  });
  it("regra blocked em NFC bloqueia pasta NFD no disco, por qualquer input", async () => {
    expect(await exposed(NFC("3-Resources/Médico/Consulta.md"))).toBe(false);
    expect(await exposed(NFD("3-Resources/Médico/Consulta.md"))).toBe(false);
  });
});

describe("maiúsculas/minúsculas", () => {
  it("caixa diferente não acha o arquivo (FS do Linux diferencia) → bloqueado", async () => {
    expect(await exposed("3-resources/Livros.md")).toBe(false);
    expect(await exposed("3-Resources/livros.md")).toBe(false);
  });
  it("regra blocked casa sem diferenciar caixa; regra liberadora diferencia", () => {
    const p = compilePolicy(
      parsePolicy({
        folders: [
          { path: "Docs", mode: "full" },
          { path: "Docs/privado", mode: "blocked" },
        ],
      }),
    );
    expect(p.modeFor("Docs/a.md")).toBe("full");
    expect(p.modeFor("docs/a.md")).toBe("blocked");
    expect(p.modeFor("Docs/PRIVADO/a.md")).toBe("blocked");
    expect(p.modeFor("Docs/Privado/sub/a.md")).toBe("blocked");
  });
  it("deny não diferencia caixa", async () => {
    expect(fx.ctx.policy.isDenied("3-Resources/DIARIO/x.md")).toBe(true);
    expect(fx.ctx.policy.isDenied("3-Resources/doc.PDF")).toBe(true);
  });
});

describe("tipo de arquivo", () => {
  it.each(["3-Resources/doc.pdf", "3-Resources/texto.txt", "3-Resources", "3-Resources/Saude"])(
    "não-.md ou diretório em pasta liberada → bloqueado: %s",
    async (p) => {
      expect(await exposed(p)).toBe(false);
    },
  );
});

describe("allow × deny × pastas", () => {
  it("nota simples em pasta full → liberada", async () => {
    expect(await exposed("3-Resources/Livros.md")).toBe(true);
    expect(await exposed("1-Projects/Dev/Projeto X.md")).toBe(true);
  });
  it("pasta que casa com allow e com deny → bloqueado", async () => {
    expect(await exposed("3-Resources/Diario/2026-01-01.md")).toBe(false);
  });
  it("subpasta blocked dentro de pasta full → bloqueado", async () => {
    expect(await exposed("3-Resources/Saude/Exames.md")).toBe(false);
  });
  it.each(["Nova Pasta/Nota.md", "4-Archive/Velho.md", "2-Areas/Saude/Privado.md", "Raiz.md", "Diario/2026-02-02.md"])(
    "pasta nova/não listada → bloqueado: %s",
    async (p) => {
      expect(await exposed(p)).toBe(false);
    },
  );
  it("pastas especiais do Obsidian → bloqueado", async () => {
    expect(await exposed(".obsidian/workspace.md")).toBe(false);
    expect(await exposed(".trash/Apagada.md")).toBe(false);
  });
  it("ai: cloud em pasta não liberada → bloqueado", async () => {
    expect(await exposed("1-Projects/Pessoal/Segredo.md")).toBe(false);
    expect(await exposed("Nova Pasta/Nota.md")).toBe(false);
  });
  it("regra mais específica vence (liberar dentro de bloqueado)", () => {
    const p = compilePolicy(
      parsePolicy({
        folders: [
          { path: "A", mode: "blocked" },
          { path: "A/B", mode: "full" },
          { path: "A/B/C", mode: "restricted" },
        ],
      }),
    );
    expect(p.modeFor("A/x.md")).toBe("blocked");
    expect(p.modeFor("A/B/x.md")).toBe("full");
    expect(p.modeFor("A/B/C/x.md")).toBe("restricted");
    expect(p.modeFor("A/B/C/D/x.md")).toBe("restricted");
    expect(p.modeFor("AB/x.md")).toBe("blocked");
  });
  it("prefixo de nome não é prefixo de pasta (3-Resources ≠ 3-Resources-Old)", () => {
    expect(fx.ctx.policy.modeFor("3-Resources-Old/x.md")).toBe("blocked");
  });
});

describe("frontmatter", () => {
  it.each([
    ["3-Resources/Local.md", "ai: local"],
    ["3-Resources/None.md", "ai: none"],
    ["3-Resources/Typo.md", "ai: locla"],
    ["3-Resources/Ai Vazio.md", "ai vazio"],
    ["3-Resources/Ai Bool.md", "ai: true"],
    ["3-Resources/Ai Duplo.md", "ai e AI conflitantes"],
  ])("%s (%s) → bloqueado", async (p) => {
    expect(await exposed(p)).toBe(false);
  });
  it.each([
    "3-Resources/Quebrado.md",
    "3-Resources/Sem Fechamento.md",
    "3-Resources/Frontmatter Lista.md",
  ])("frontmatter malformado → bloqueado: %s", async (p) => {
    expect(await exposed(p)).toBe(false);
  });
  it("---js nunca é executado e bloqueia a nota", async () => {
    (globalThis as Record<string, unknown>).__PWNED__ = undefined;
    expect(await exposed("3-Resources/Frontmatter JS.md")).toBe(false);
    expect((globalThis as Record<string, unknown>).__PWNED__).toBeUndefined();
  });
  it("ai: cloud e ai: readable liberam em pasta full", async () => {
    expect(await exposed("3-Resources/Com Cloud.md")).toBe(true);
    expect(await exposed("3-Resources/Com Readable.md")).toBe(true);
  });
  it("frontmatterAllows unitário", () => {
    expect(frontmatterAllows("sem frontmatter", "full")).toBe(true);
    expect(frontmatterAllows("---\n---\nx", "full")).toBe(true);
    expect(frontmatterAllows("---\nai: Cloud \n---\nx", "full")).toBe(true);
    expect(frontmatterAllows("\uFEFF---\nai: local\n---\nx", "full")).toBe(false);
    expect(frontmatterAllows("---\r\nai: local\r\n---\r\nx", "full")).toBe(false);
    expect(frontmatterAllows("---\nai: [cloud]\n---\nx", "full")).toBe(false);
    expect(frontmatterAllows("x", "blocked")).toBe(false);
    expect(frontmatterAllows("---\nai: readable\n---\n", "blocked")).toBe(false);
  });
});

describe("modo restricted", () => {
  it("ai: readable → liberado (sem diferenciar caixa no valor e na chave)", async () => {
    expect(await exposed("2-Areas/Trabalho/Marcada.md")).toBe(true);
    expect(await exposed("2-Areas/Trabalho/Marcada Maiuscula.md")).toBe(true);
  });
  it("sem ai → bloqueado", async () => {
    expect(await exposed("2-Areas/Trabalho/Sem marca.md")).toBe(false);
  });
  it("ai: cloud não basta → bloqueado", async () => {
    expect(await exposed("2-Areas/Trabalho/Cloud.md")).toBe(false);
  });
  it("unitário", () => {
    expect(frontmatterAllows("sem frontmatter", "restricted")).toBe(false);
    expect(frontmatterAllows("---\nai: readable\n---\nx", "restricted")).toBe(true);
    expect(frontmatterAllows("---\nai: readble\n---\nx", "restricted")).toBe(false);
    expect(frontmatterAllows("---\ntags: [AI:READABLE]\n---\nx", "restricted")).toBe(false);
  });
});

describe("listExposed", () => {
  it("lista exatamente o conjunto exposto", async () => {
    const rels = (await listExposed(fx.ctx)).map((n) => n.rel);
    expect(rels).toEqual(
      [
        "1-Projects/Ciência/Experimento.md",
        "1-Projects/Dev/Projeto X.md",
        "2-Areas/Trabalho/Marcada Maiuscula.md",
        "2-Areas/Trabalho/Marcada.md",
        "3-Resources/Ação.md",
        "3-Resources/Ciência.md",
        "3-Resources/Com Cloud.md",
        "3-Resources/Com Readable.md",
        "3-Resources/Link OK.md",
        "3-Resources/Livros.md",
      ]
        .map(NFC)
        .sort(),
    );
  });
  it("filtra por pasta", async () => {
    const rels = (await listExposed(fx.ctx, "2-Areas/Trabalho")).map((n) => n.rel);
    expect(rels).toEqual(["2-Areas/Trabalho/Marcada Maiuscula.md", "2-Areas/Trabalho/Marcada.md"]);
    expect(await listExposed(fx.ctx, "2-Areas/Saude")).toEqual([]);
    expect(await listExposed(fx.ctx, "../")).toEqual([]);
  });
  it("todo item listado passa em isExposed", async () => {
    for (const n of await listExposed(fx.ctx)) expect(await exposed(n.rel)).toBe(true);
  });
});
