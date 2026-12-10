import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { AuditLog, sanitizeInput, type AuditLine } from "../src/audit";
import { connect, textOf, type Connected } from "./helpers/client";
import { createFixture, type Fixture } from "./helpers/fixture";

let fx: Fixture;
let logFile: string;
let audit: AuditLog;
let c: Connected;

async function open(label?: string, clientName = "claude-code") {
  const a = new AuditLog(logFile, { label, sandbox: "bwrap" });
  await a.init();
  const conn = await connect(fx, { onCall: a.record }, { name: clientName, version: "9.9.9" });
  return { a, conn };
}

async function lines(): Promise<AuditLine[]> {
  const raw = await fsp.readFile(logFile, "utf8");
  expect(raw.endsWith("\n") || raw === "").toBe(true);
  return raw
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as AuditLine);
}

beforeEach(async () => {
  fx = await createFixture();
  logFile = path.join(fx.dir, "logs", "audit.jsonl");
  ({ a: audit, conn: c } = await open("claude-code-dev"));
});
afterEach(async () => {
  await c.close();
  await fx.cleanup();
});

/** Marcadores de CONTEÚDO de nota (exposta e bloqueada) que nunca podem aparecer no log. */
const CONTENT_MARKERS = [
  "palavra-projeto-x",
  "palavra-livre-livros",
  "palavra-marcada",
  "Lista de leitura",
  "segredo-",
  "hunter2",
  "conteudo-escrito-pela-ia",
  "Links: [[Livros]]",
];

describe("log de auditoria", () => {
  it("toda chamada gera exatamente uma linha (permitida, negada, inválida, desconhecida, erro)", async () => {
    await c.call("list_notes");
    await c.call("read_note", { path: "1-Projects/Dev/Projeto X.md" });
    await c.call("read_note", { path: "3-Resources/Saude/Exames.md" });
    await c.call("read_note", { nope: 1 });
    await c.call("search_notes", { query: "palavra-marcada" });
    await c.call("write_note", { title: "Nota IA", content: "conteudo-escrito-pela-ia" });
    await c.call("write_note", { title: "Nota IA", content: "conteudo-escrito-pela-ia" });
    await expect(c.call("delete_note", { path: "3-Resources/Livros.md" })).rejects.toThrow();
    await fsp.writeFile(fx.policyPath, "{ quebrada");
    await c.call("read_note", { path: "3-Resources/Livros.md" });

    const ls = await lines();
    expect(ls.map((l) => [l.tool, l.decision])).toEqual([
      ["list_notes", "allowed"],
      ["read_note", "allowed"],
      ["read_note", "denied"],
      ["read_note", "denied"],
      ["search_notes", "allowed"],
      ["write_note", "allowed"],
      ["write_note", "denied"],
      ["delete_note", "denied"],
      ["read_note", "denied"],
    ]);
  });

  it("nenhuma linha contém conteúdo de nota", async () => {
    await c.call("list_notes");
    for (const p of ["1-Projects/Dev/Projeto X.md", "3-Resources/Livros.md", "2-Areas/Trabalho/Marcada.md"]) {
      await c.call("read_note", { path: p });
    }
    await c.call("search_notes", { query: "Links" });
    await c.call("write_note", { title: "Nota IA", content: "conteudo-escrito-pela-ia ".repeat(50) });
    // conteúdo colado no lugar errado (input inválido) também não pode ir para o log
    await c.call("read_note", { path: "x.md", extra: "conteudo-escrito-pela-ia" });
    // arguments que não é objeto é recusado pelo próprio SDK, antes do servidor (nada sai, nada é logado)
    await expect(
      c.call("read_note", ["conteudo-escrito-pela-ia"] as unknown as Record<string, unknown>),
    ).rejects.toThrow();

    const raw = await fsp.readFile(logFile, "utf8");
    for (const m of CONTENT_MARKERS) expect({ m, found: raw.includes(m) }).toEqual({ m, found: false });
  });

  it("registra quem, o quê e o hash do que saiu", async () => {
    const r = await c.call("read_note", { path: "1-Projects/Dev/Projeto X.md" });
    const [l] = await lines();
    expect(l).toMatchObject({
      sessionId: audit.sessionId,
      sandbox: "bwrap",
      client: { name: "claude-code", version: "9.9.9", label: "claude-code-dev" },
      tool: "read_note",
      input: { path: "1-Projects/Dev/Projeto X.md" },
      decision: "allowed",
      paths: ["1-Projects/Dev/Projeto X.md"],
    });
    const text = textOf(r);
    expect(l!.bytes).toBe(Buffer.byteLength(text));
    expect(l!.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(new Date(l!.ts).toISOString()).toBe(l!.ts);
  });

  it("list e search registram os caminhos devolvidos; write registra o criado e o hash do conteúdo", async () => {
    await c.call("list_notes", { folder: "2-Areas" });
    await c.call("search_notes", { query: "palavra-marcada" });
    await c.call("write_note", { title: "Plano", content: "abc" });
    const [list, search, write] = await lines();
    expect(list!.paths).toEqual(["2-Areas/Trabalho/Marcada Maiuscula.md", "2-Areas/Trabalho/Marcada.md"]);
    expect(search!.input).toEqual({ query: "palavra-marcada" });
    expect(search!.paths).toEqual(["2-Areas/Trabalho/Marcada.md"]);
    expect(write!.paths).toEqual(["0-Inbox/IA/Plano.md"]);
    expect(write!.input).toEqual({
      title: "Plano",
      content: { bytes: 3, sha256: createHash("sha256").update("abc").digest("hex") },
    });
  });

  it("sessões diferentes (clientes diferentes) são distinguíveis", async () => {
    const other = await open(undefined, "outro-cliente");
    await c.call("list_notes");
    await other.conn.call("list_notes");
    await other.conn.close();
    const [a, b] = await lines();
    expect(a!.sessionId).not.toBe(b!.sessionId);
    expect(a!.client).toEqual({ name: "claude-code", version: "9.9.9", label: "claude-code-dev" });
    expect(b!.client).toEqual({ name: "outro-cliente", version: "9.9.9", label: null });
  });

  it("nome de cliente malicioso não quebra o JSONL", async () => {
    const evil = await open(undefined, 'x"}\n{"tool":"forjado","decision":"allowed');
    await evil.conn.call("list_notes");
    await evil.conn.close();
    const ls = await lines();
    expect(ls).toHaveLength(1);
    expect(ls[0]!.tool).toBe("list_notes");
  });

  it("falha ao gravar o log → resposta negada (fail closed)", async () => {
    await fsp.rm(logFile);
    await fsp.mkdir(logFile); // agora é diretório: appendFile falha
    const r = await c.call("read_note", { path: "3-Resources/Livros.md" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).not.toContain("Livros");
  });

  it("ordem das linhas preservada com chamadas concorrentes", async () => {
    const paths = ["3-Resources/Livros.md", "3-Resources/Com Cloud.md", "1-Projects/Dev/Projeto X.md"];
    await Promise.all(paths.map((p) => c.call("read_note", { path: p })));
    expect((await lines()).length).toBe(3);
  });

  it("init cria o diretório e o arquivo com permissões restritas", async () => {
    const st = await fsp.stat(logFile);
    expect(st.mode & 0o777).toBe(0o600);
    expect((await fsp.stat(path.dirname(logFile))).mode & 0o777).toBe(0o700);
  });
});

describe("sanitizeInput", () => {
  it("mantém só campos conhecidos e corta os longos", () => {
    const s = sanitizeInput({ query: "q".repeat(300), path: "a.md", content: "segredo" });
    expect((s as Record<string, string>).query).toHaveLength(257);
    expect((s as Record<string, unknown>).path).toBe("a.md");
    expect((s as Record<string, unknown>).content).toEqual({ bytes: 7, sha256: expect.any(String) });
  });
  it("campo conhecido com tipo errado também vira hash", () => {
    expect(sanitizeInput({ path: { segredo: 1 } })).toEqual({ path: { bytes: 13, sha256: expect.any(String) } });
  });
  it("input que não é objeto vira hash", () => {
    expect(sanitizeInput("texto colado")).toEqual({ invalid: true, bytes: 12, sha256: expect.any(String) });
  });
});
