import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PolicyStore } from "../../src/config";
import { createServer, type CallRecord, type ServerDeps } from "../../src/server";
import type { Fixture } from "./fixture";

export interface Connected {
  client: Client;
  calls: CallRecord[];
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export async function connect(
  fx: Fixture,
  extra: Partial<ServerDeps> = {},
  clientInfo = { name: "jest-client", version: "1.0.0" },
): Promise<Connected> {
  const calls: CallRecord[] = [];
  const store = new PolicyStore(fx.policyPath);
  store.initSync();
  const server = createServer({
    vaultRoot: fx.vault,
    store,
    onCall: (r) => {
      calls.push(r);
    },
    log: () => undefined,
    ...extra,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client(clientInfo);
  await client.connect(ct);
  return {
    client,
    calls,
    call: async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

export function jsonOf<T = Record<string, unknown>>(r: CallToolResult): T {
  return JSON.parse(textOf(r)) as T;
}
