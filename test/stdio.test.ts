/**
 * Ponta a ponta via stdio: compila para dist/ e sobe o servidor como processo
 * filho, como o Claude Code faria. Verifica que stdout só carrega JSON-RPC
 * (o SDK quebraria se não) e que config inválida aborta a partida.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { createFixture, type Fixture } from "./helpers/fixture";

const ROOT = path.join(__dirname, "..");
const SERVER = path.join(ROOT, "dist", "server.js");

let fx: Fixture;
beforeAll(async () => {
  execFileSync(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  fx = await createFixture();
}, 60_000);
afterAll(async () => {
  await fx?.cleanup();
});

function env(over: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    VAULT_ROOT: fx.vault,
    POLICY_PATH: fx.policyPath,
    AUDIT_LOG_PATH: path.join(fx.dir, "audit.jsonl"),
    ...over,
  };
}

it("serve list_notes/read_note por stdio", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: env(), stderr: "pipe" });
  const client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport);
  try {
    const list = (await client.callTool({ name: "list_notes", arguments: {} })) as CallToolResult;
    expect(list.isError).toBeFalsy();
    const ok = (await client.callTool({ name: "read_note", arguments: { path: "3-Resources/Livros.md" } })) as CallToolResult;
    expect(ok.isError).toBeFalsy();
    const blocked = (await client.callTool({
      name: "read_note",
      arguments: { path: "3-Resources/Saude/Exames.md" },
    })) as CallToolResult;
    const missing = (await client.callTool({ name: "read_note", arguments: { path: "nao/existe.md" } })) as CallToolResult;
    expect(blocked).toEqual(missing);
  } finally {
    await client.close();
  }
}, 30_000);

it.each([
  ["policy inexistente", { POLICY_PATH: "/nao/existe/policy.json" }],
  ["vault inexistente", { VAULT_ROOT: "/nao/existe/vault" }],
  ["variável relativa", { VAULT_ROOT: "vault" }],
])("aborta na partida com %s", (_label, over) => {
  const r = spawnSync(process.execPath, [SERVER], { env: env(over), input: "", timeout: 10_000 });
  expect(r.status).toBe(1);
  expect(r.stdout.toString()).toBe("");
  expect(r.stderr.toString()).toMatch(/configuração inválida/);
});
