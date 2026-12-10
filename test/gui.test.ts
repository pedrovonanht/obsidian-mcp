import { promises as fsp } from "node:fs";
import http from "node:http";
import path from "node:path";
import { PolicyStore } from "../src/config";
import { buildTree, startGui, type GuiHandle, type TreeResult } from "../src/gui/server";
import { connect } from "./helpers/client";
import { createFixture, type Fixture } from "./helpers/fixture";

let fx: Fixture;
let gui: GuiHandle;
let policyPath: string;
let auditLogPath: string;

beforeEach(async () => {
  fx = await createFixture();
  const cfg = path.join(fx.dir, "config");
  await fsp.mkdir(cfg);
  policyPath = path.join(cfg, "policy.json");
  auditLogPath = path.join(fx.dir, "logs", "audit.jsonl");
  const pol = JSON.parse(await fsp.readFile(fx.policyPath, "utf8"));
  await fsp.writeFile(policyPath, JSON.stringify({ ...pol, vaultRoot: fx.vault }, null, 2));
  gui = await startGui({ policyPath, auditLogPath });
});
afterEach(async () => {
  await gui.close();
  await fx.cleanup();
});

interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: () => any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** Requisição crua (permite forjar Host/Origin, o que o fetch não deixa). */
function req(
  method: string,
  p: string,
  opts: { token?: string | null; host?: string; origin?: string; body?: unknown; contentType?: string; rawBody?: string } = {},
): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: opts.host ?? `127.0.0.1:${gui.port}` };
    const token = opts.token === undefined ? gui.token : opts.token;
    if (token) headers["X-Token"] = token;
    if (opts.origin) headers.Origin = opts.origin;
    const data = opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
    if (data !== undefined) headers["Content-Type"] = opts.contentType ?? "application/json";
    const r = http.request({ host: "127.0.0.1", port: gui.port, method, path: p, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body, json: () => JSON.parse(body) }));
    });
    r.on("error", reject);
    if (data !== undefined) r.write(data);
    r.end();
  });
}

const currentPolicy = async () => JSON.parse(await fsp.readFile(policyPath, "utf8"));

describe("acesso", () => {
  it("escuta só em 127.0.0.1 e a URL leva o token no fragmento", () => {
    expect((gui.server.address() as { address: string }).address).toBe("127.0.0.1");
    expect(gui.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${gui.port}/#t=[\\w-]{43}$`));
  });

  it("API sem token ou com token errado → 401", async () => {
    expect((await req("GET", "/api/state", { token: null })).status).toBe(401);
    expect((await req("GET", "/api/state", { token: "x".repeat(43) })).status).toBe(401);
    expect((await req("GET", "/api/state", { token: gui.token.slice(0, -1) })).status).toBe(401);
    expect((await req("GET", "/api/audit", { token: null })).status).toBe(401);
  });

  it("Host diferente (DNS rebinding) → 403, mesmo com token", async () => {
    for (const host of ["evil.com", `localhost:${gui.port}`, "127.0.0.1", `127.0.0.1:${gui.port}.evil.com`]) {
      expect((await req("GET", "/api/state", { host })).status).toBe(403);
    }
    expect((await req("GET", "/", { host: "evil.com" })).status).toBe(403);
  });

  it("Origin de outro site → 403", async () => {
    expect((await req("POST", "/api/save", { origin: "https://evil.com", body: { policy: {} } })).status).toBe(403);
    expect((await req("GET", "/api/state", { origin: `http://127.0.0.1:${gui.port}` })).status).toBe(200);
  });

  it("página com CSP estrita, sem frame, sem referrer, sem cache", async () => {
    const r = await req("GET", "/", { token: null });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/html/);
    expect(r.headers["content-security-policy"]).toMatch(/default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/);
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body).not.toMatch(/<script>[^<]/); // nenhum script inline
    for (const a of ["/app.js", "/app.css"]) expect((await req("GET", a, { token: null })).status).toBe(200);
  });

  it("rotas e métodos desconhecidos, corpo errado", async () => {
    expect((await req("GET", "/../../etc/passwd")).status).toBe(404);
    expect((await req("GET", "/api/nada")).status).toBe(405);
    expect((await req("DELETE", "/api/state")).status).toBe(405);
    expect((await req("POST", "/app.js")).status).toBe(405);
    expect((await req("POST", "/api/save", { rawBody: "policy=x", contentType: "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await req("POST", "/api/save", { rawBody: "{" })).status).toBe(400);
    expect((await req("POST", "/api/save", { rawBody: JSON.stringify({ x: "a".repeat(1024 * 1024 + 10) }) })).status).toBe(413);
  });
});

describe("estado e árvore", () => {
  it("devolve pastas e contagens, nunca nomes nem conteúdo de notas", async () => {
    const r = await req("GET", "/api/state");
    expect(r.status).toBe(200);
    const s = r.json();
    expect(s.policy.vaultRoot).toBe(fx.vault);
    const tree: TreeResult = s.tree;
    expect(tree.ok).toBe(true);
    expect(r.body).not.toMatch(/\.md"|Livros|Exames|segredo|palavra-|hunter2/);
    const node = (rel: string) => tree.nodes.find((n) => n.rel === rel)!;
    expect(node("3-Resources")).toMatchObject({ rule: "full", effective: "full", denied: false });
    expect(node("3-Resources/Saude")).toMatchObject({ rule: "blocked", effective: "blocked", exposed: 0, total: 1 });
    expect(node("3-Resources/Diario")).toMatchObject({ rule: null, denied: true, exposed: 0 });
    expect(node("2-Areas/Trabalho")).toMatchObject({ rule: "restricted", exposed: 2, total: 4 });
    expect(node("2-Areas")).toMatchObject({ rule: null, effective: "blocked", exposed: 2 });
    expect(node("4-Archive")).toMatchObject({ effective: "blocked", exposed: 0 });
    expect(node("3-Resources/Pasta Link")).toMatchObject({ symlink: true, total: 0 });
    expect(tree.exposedTotal).toBe(10);
    expect(tree.inboxExists).toBe(true);
  });

  it("buildTree conta exatamente o que o servidor exporia", async () => {
    const t = await buildTree({ ...(await currentPolicy()), deny: [], folders: [{ path: "4-Archive", mode: "full" }], maxNoteBytes: 50000, maxSearchResults: 20, frontmatterKeysExposed: [] });
    // Velho.md entra; "Link Para Livros.md" não: o alvo (3-Resources) não está liberado nesta policy.
    expect(t.exposedTotal).toBe(1);
  });
});

describe("pré-visualização", () => {
  it("mostra o efeito de um rascunho sem gravar nada", async () => {
    const before = await fsp.readFile(policyPath, "utf8");
    const draft = { ...(await currentPolicy()) };
    draft.folders = draft.folders.map((f: { path: string; mode: string }) => (f.path === "2-Areas/Trabalho" ? { ...f, mode: "full" } : f));
    const r = await req("POST", "/api/preview", { body: { policy: draft } });
    expect(r.status).toBe(200);
    expect(r.json().tree.nodes.find((n: { rel: string }) => n.rel === "2-Areas/Trabalho").exposed).toBe(4);
    expect(await fsp.readFile(policyPath, "utf8")).toBe(before);
  });

  it("rascunho inválido → 400 com detalhes por campo", async () => {
    const r = await req("POST", "/api/preview", { body: { policy: { vaultRoot: fx.vault, folders: [{ path: "../x", mode: "full" }] } } });
    expect(r.status).toBe(400);
    expect(r.json().details[0].path).toBe("folders.0.path");
  });
});

describe("salvar", () => {
  it("grava de forma atômica, guarda .bak e informa o que ampliou/restringiu", async () => {
    const old = await fsp.readFile(policyPath, "utf8");
    const draft = await currentPolicy();
    draft.folders.push({ path: "4-Archive", mode: "full" });
    draft.folders = draft.folders.filter((f: { path: string }) => f.path !== "2-Areas/Trabalho");
    const r = await req("POST", "/api/save", { body: { policy: draft } });
    expect(r.status).toBe(200);
    // +Velho.md e +"Link Para Livros.md" (o alvo, 3-Resources, está liberado); −2 notas de Trabalho
    expect(r.json()).toMatchObject({ saved: true, added: 2, removed: 2, restartNeeded: true });
    expect(await fsp.readFile(policyPath + ".bak", "utf8")).toBe(old);
    expect((await currentPolicy()).folders).toContainEqual({ path: "4-Archive", mode: "full" });
    expect((await fsp.stat(policyPath)).mode & 0o777).toBe(0o600);
    expect((await fsp.readdir(path.dirname(policyPath))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("só restringir → restartNeeded false", async () => {
    const draft = await currentPolicy();
    draft.folders = draft.folders.filter((f: { path: string }) => f.path !== "2-Areas/Trabalho");
    expect((await req("POST", "/api/save", { body: { policy: draft } })).json()).toMatchObject({ added: 0, removed: 2, restartNeeded: false });
  });

  it.each([
    ["schema inválido", (p: any) => ({ ...p, folders: [{ path: "/abs", mode: "full" }] })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["modo desconhecido", (p: any) => ({ ...p, folders: [{ path: "A", mode: "open" }] })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["sem vaultRoot", (p: any) => ({ ...p, vaultRoot: undefined })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["vault inexistente", (p: any) => ({ ...p, vaultRoot: "/nao/existe" })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["vault que contém a pasta da policy", (p: any) => ({ ...p, vaultRoot: fx.dir })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["inbox em pasta bloqueada", (p: any) => ({ ...p, inbox: "3-Resources/Saude/IA" })], // eslint-disable-line @typescript-eslint/no-explicit-any
    ["chave extra", (p: any) => ({ ...p, allowAll: true })], // eslint-disable-line @typescript-eslint/no-explicit-any
  ])("recusa %s e não altera o arquivo", async (_l, mut) => {
    const before = await fsp.readFile(policyPath, "utf8");
    const r = await req("POST", "/api/save", { body: { policy: mut(await currentPolicy()) } });
    expect(r.status).toBe(400);
    expect(await fsp.readFile(policyPath, "utf8")).toBe(before);
  });

  it("servidor MCP já rodando enxerga a policy salva pela GUI (restrição imediata)", async () => {
    // o servidor lê o mesmo arquivo que a GUI grava
    const pol = await currentPolicy();
    await fsp.copyFile(policyPath, fx.policyPath);
    const store = new PolicyStore(fx.policyPath);
    store.initSync();
    const c = await connect({ ...fx, policyPath });
    try {
      expect((await c.call("read_note", { path: "3-Resources/Livros.md" })).isError).toBeFalsy();
      pol.folders = pol.folders.map((f: { path: string; mode: string }) => (f.path === "3-Resources" ? { ...f, mode: "blocked" } : f));
      expect((await req("POST", "/api/save", { body: { policy: pol } })).status).toBe(200);
      expect((await c.call("read_note", { path: "3-Resources/Livros.md" })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });
});

describe("auditoria", () => {
  it("devolve as últimas linhas, com dados maliciosos tratados como texto", async () => {
    await fsp.mkdir(path.dirname(auditLogPath), { recursive: true });
    const lines = [
      { ts: "2026-12-10T10:00:00.000Z", tool: "read_note", decision: "allowed", paths: ["a.md"], client: { name: "<img src=x onerror=alert(1)>" } },
      { ts: "2026-12-10T10:01:00.000Z", tool: "list_notes", decision: "allowed", paths: [] },
    ];
    await fsp.writeFile(auditLogPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\nlinha quebrada\n");
    const r = await req("GET", "/api/audit?limit=10");
    expect(r.status).toBe(200);
    const got = r.json().lines;
    expect(got).toHaveLength(3);
    expect(got[0].client.name).toBe("<img src=x onerror=alert(1)>");
    expect(got[2]).toEqual({ invalid: true });
    expect(r.headers["content-type"]).toMatch(/application\/json/);
    expect((await req("GET", "/api/audit?limit=1")).json().lines).toHaveLength(1);
  });

  it("log inexistente → lista vazia", async () => {
    expect((await req("GET", "/api/audit")).json()).toEqual({ lines: [] });
  });
});
