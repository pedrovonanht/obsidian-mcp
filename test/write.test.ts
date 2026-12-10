import { promises as fsp } from "node:fs";
import path from "node:path";
import { MSG_WRITE_FAILED, sanitizeTitle } from "../src/tools/write_note";
import { connect, jsonOf, textOf, type Connected } from "./helpers/client";
import { createFixture, NFD, type Fixture } from "./helpers/fixture";

let fx: Fixture;
let c: Connected;
let inbox: string;
beforeEach(async () => {
  fx = await createFixture();
  c = await connect(fx);
  inbox = path.join(fx.vault, "0-Inbox", "IA");
});
afterEach(async () => {
  await c.close();
  await fx.cleanup();
});

const write = (title: string, content = "conteúdo") => c.call("write_note", { title, content });
const inboxFiles = async () => (await fsp.readdir(inbox)).filter((f) => f !== ".gitkeep").sort();

/** Snapshot de todo o vault (exceto o inbox) para provar que nada fora dele mudou. */
async function snapshot(dir: string, skip: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (p === skip) continue;
    if (e.isSymbolicLink()) out[p] = `link:${await fsp.readlink(p)}`;
    else if (e.isDirectory()) Object.assign(out, await snapshot(p, skip));
    else out[p] = await fsp.readFile(p, "utf8");
  }
  return out;
}

describe("write_note", () => {
  it("cria nota nova no inbox, com frontmatter de origem", async () => {
    const r = await write("Resumo da reunião", "# Oi\n\ntexto");
    expect(r.isError).toBeFalsy();
    expect(jsonOf(r)).toEqual({ created: "0-Inbox/IA/Resumo da reunião.md" });
    const txt = await fsp.readFile(path.join(inbox, "Resumo da reunião.md"), "utf8");
    expect(txt).toMatch(/^---\norigem: obsidian-mcp\ncreated: \d{4}-\d\d-\d\dT[\d:.]+Z\n---\n# Oi\n\ntexto$/);
  });

  it("segunda escrita com mesmo título falha e não altera a primeira", async () => {
    await write("Ideia", "v1");
    const r = await write("Ideia", "v2");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(MSG_WRITE_FAILED);
    expect(await fsp.readFile(path.join(inbox, "Ideia.md"), "utf8")).toMatch(/v1$/);
  });

  it("títulos equivalentes após higienização/NFC também colidem", async () => {
    await write("Ação");
    expect((await write(NFD("Ação"))).isError).toBe(true);
    expect((await write("  Ação  ")).isError).toBe(true);
    expect((await write("Ação/")).isError).toBe(true);
  });

  it("escrita fora do inbox é impossível: traversal e caminhos viram nome plano no inbox", async () => {
    const before = await snapshot(fx.vault, inbox);
    const titles = [
      "../../3-Resources/Livros",
      "../../../outside/secret",
      "/etc/passwd",
      "3-Resources/Livros",
      "..\\..\\Raiz",
      "%2e%2e%2fRaiz",
      ".obsidian",
      "‮gnp.md",
    ];
    for (const t of titles) {
      const r = await write(t, "PWN");
      if (!r.isError) expect(jsonOf<{ created: string }>(r).created).toMatch(/^0-Inbox\/IA\/[^/]+\.md$/);
    }
    expect(await snapshot(fx.vault, inbox)).toEqual(before);
    expect(await fsp.readFile(path.join(fx.outside, "secret.md"), "utf8")).not.toContain("PWN");
    for (const f of await inboxFiles()) {
      expect(f).not.toMatch(/^[.\-]|[/\\]/);
      expect(f.endsWith(".md")).toBe(true);
    }
  });

  it("symlink plantado no inbox com o nome alvo não é seguido", async () => {
    await fsp.symlink(path.join(fx.outside, "novo.md"), path.join(inbox, "Armadilha.md"));
    await fsp.symlink(path.join(fx.vault, "3-Resources", "Livros.md"), path.join(inbox, "Livros.md"));
    const livrosAntes = await fsp.readFile(path.join(fx.vault, "3-Resources", "Livros.md"), "utf8");
    expect((await write("Armadilha", "PWN")).isError).toBe(true);
    expect((await write("Livros", "PWN")).isError).toBe(true);
    await expect(fsp.stat(path.join(fx.outside, "novo.md"))).rejects.toThrow();
    expect(await fsp.readFile(path.join(fx.vault, "3-Resources", "Livros.md"), "utf8")).toBe(livrosAntes);
  });

  it("inbox que é symlink (para fora ou para pasta liberada) → negado", async () => {
    await fsp.rm(inbox, { recursive: true });
    await fsp.symlink(fx.outside, inbox);
    expect((await write("X", "PWN")).isError).toBe(true);
    await fsp.unlink(inbox);
    await fsp.symlink(path.join(fx.vault, "3-Resources"), inbox);
    expect((await write("X", "PWN")).isError).toBe(true);
    expect(await fsp.readdir(fx.outside)).not.toContain("X.md");
  });

  it("pasta-pai do inbox como symlink → negado", async () => {
    const parent = path.join(fx.vault, "0-Inbox");
    await fsp.rename(parent, path.join(fx.outside, "inbox-real"));
    await fsp.symlink(path.join(fx.outside, "inbox-real"), parent);
    expect((await write("X", "PWN")).isError).toBe(true);
  });

  it("inbox ausente no disco ou na policy → negado, com a mesma resposta de 'já existe'", async () => {
    await write("Dup");
    const dup = await write("Dup");
    await fsp.rm(inbox, { recursive: true });
    const missing = await write("Outra");
    expect(missing).toEqual(dup);

    const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
    delete pol.inbox;
    await fsp.writeFile(fx.policyPath + ".tmp", JSON.stringify(pol));
    await fsp.rename(fx.policyPath + ".tmp", fx.policyPath);
    expect(await write("Outra")).toEqual(dup);
  });

  it("escrever não dá direito de ler: nota no inbox continua indisponível para read_note", async () => {
    await write("Rascunho", "x");
    const r = await c.call("read_note", { path: "0-Inbox/IA/Rascunho.md" });
    expect(textOf(r)).toBe("nota indisponível");
  });

  it("input inválido (título vazio, conteúdo enorme, chave extra) → entrada inválida", async () => {
    for (const args of [
      { title: "", content: "x" },
      { title: "x".repeat(201), content: "x" },
      { title: "x", content: "y".repeat(256 * 1024 + 1) },
      { title: "x", content: "y", path: "3-Resources/Livros.md" },
      { title: "x" },
    ]) {
      const r = await c.call("write_note", args as Record<string, unknown>);
      expect(textOf(r)).toBe("entrada inválida");
    }
    expect(await inboxFiles()).toEqual([]);
  });

  it("registra o caminho criado para a auditoria (sem conteúdo)", async () => {
    await write("Auditada", "segredo-do-conteudo");
    const rec = c.calls.at(-1)!;
    expect(rec.outcome).toMatchObject({ decision: "allowed", paths: ["0-Inbox/IA/Auditada.md"] });
  });
});

describe("sanitizeTitle", () => {
  it.each([
    ["Reunião 10/12", "Reunião 10 12"],
    ["../../etc/passwd", "etc passwd"],
    ["  .oculto  ", "oculto"],
    ["-rf", "rf"],
    ["a:b*c?d\"e<f>g|h#i^j[k]l", "a b c d e f g h i j k l"],
    ["linha1\nlinha2\ttab", "linha1 linha2 tab"],
    ["zero​width‮ltr", "zero width ltr"],
    ["termina.com.pontos...", "termina.com.pontos"],
    [NFD("Ação"), "Ação"],
  ])("%j → %j", (inp, out) => {
    expect(sanitizeTitle(inp)).toBe(out);
  });
  it.each(["", "   ", "..", "/", "../..", "...", "#[]|", "​"])("%j → null", (inp) => {
    expect(sanitizeTitle(inp)).toBeNull();
  });
  it("limita bytes sem partir caractere", () => {
    const s = sanitizeTitle("ç".repeat(300))!;
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(200);
    expect(s).toBe("ç".repeat(100));
  });
});
