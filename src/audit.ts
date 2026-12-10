/**
 * Log de auditoria append-only em JSONL: uma linha por chamada de ferramenta.
 *
 *   { ts, sessionId, sandbox, client: { name, version, label }, tool, input,
 *     decision, paths, bytes, sha256 }
 *
 *  - `paths`: notas que saíram (read/list/search) ou foram criadas (write).
 *  - `bytes`/`sha256`: tamanho e hash da resposta que foi para o cliente.
 *    Com o hash dá para provar depois o que saiu sem guardar o conteúdo.
 *  - `input`: só campos conhecidos (path, folder, query, title) e com limite de
 *    tamanho. Qualquer outro valor, inclusive o `content` do write_note, vira
 *    `{ bytes, sha256 }`. O log NUNCA contém conteúdo de nota.
 *  - `client.name/version`: autodeclarados no handshake MCP (não confiáveis);
 *    `client.label`: definido por você na config do cliente (MCP_CLIENT_LABEL).
 *
 * Se gravar falhar, quem chama nega a resposta (fail closed).
 */
import { createHash, randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { CallRecord } from "./server";

export type SandboxMode = "bwrap" | "none" | "unknown";

export interface AuditLine {
  ts: string;
  sessionId: string;
  sandbox: SandboxMode;
  client: { name: string | null; version: string | null; label: string | null };
  tool: string;
  input: Record<string, unknown> | { invalid: true; bytes: number; sha256: string };
  decision: "allowed" | "denied";
  paths: string[];
  bytes: number;
  sha256: string;
}

/** Campos de input que podem ir por extenso, com tamanho máximo. */
const LOGGABLE_FIELDS: Record<string, number> = { path: 1024, folder: 1024, query: 256, title: 200 };
const MAX_CLIENT_FIELD = 100;
const MAX_TOOL_NAME = 64;

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function digest(v: unknown): { bytes: number; sha256: string } {
  const s = typeof v === "string" ? v : (JSON.stringify(v) ?? String(v));
  return { bytes: Buffer.byteLength(s, "utf8"), sha256: sha256(s) };
}

function cap(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : s;
}

/** Reduz o input ao que é seguro gravar. */
export function sanitizeInput(input: unknown): AuditLine["input"] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { invalid: true, ...digest(input) };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>).slice(0, 16)) {
    const key = cap(k, 64);
    const max = LOGGABLE_FIELDS[k];
    out[key] = max !== undefined && typeof v === "string" ? cap(v, max) : digest(v);
  }
  return out;
}

function clientField(v: string | undefined): string | null {
  return v === undefined ? null : cap(v, MAX_CLIENT_FIELD);
}

export function responseText(rec: CallRecord): string {
  return rec.outcome.result.content.map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("");
}

export function buildLine(
  rec: CallRecord,
  session: { sessionId: string; sandbox: SandboxMode; label?: string },
  now = new Date(),
): AuditLine {
  const text = responseText(rec);
  return {
    ts: now.toISOString(),
    sessionId: session.sessionId,
    sandbox: session.sandbox,
    client: {
      name: clientField(rec.clientInfo?.name),
      version: clientField(rec.clientInfo?.version),
      label: session.label ?? null,
    },
    tool: cap(rec.tool, MAX_TOOL_NAME),
    input: sanitizeInput(rec.input),
    decision: rec.outcome.decision,
    paths: rec.outcome.paths,
    bytes: Buffer.byteLength(text, "utf8"),
    sha256: sha256(text),
  };
}

export interface AuditOptions {
  label?: string;
  sandbox?: SandboxMode;
  sessionId?: string;
}

export class AuditLog {
  readonly sessionId: string;
  private readonly sandbox: SandboxMode;
  private readonly label: string | undefined;
  /** Serializa as escritas para manter a ordem das linhas. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    opts: AuditOptions = {},
  ) {
    this.sessionId = opts.sessionId ?? randomUUID();
    this.sandbox = opts.sandbox ?? "unknown";
    this.label = opts.label;
  }

  /** Garante que o log é gravável. Chamado na partida: se falhar, o servidor aborta. */
  async init(): Promise<void> {
    await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fh = await fsp.open(this.file, "a", 0o600);
    await fh.close();
  }

  record = (rec: CallRecord): Promise<void> => {
    const line = JSON.stringify(buildLine(rec, { sessionId: this.sessionId, sandbox: this.sandbox, label: this.label })) + "\n";
    const next = this.chain.then(() => fsp.appendFile(this.file, line, { flag: "a", mode: 0o600 }));
    // A cadeia segue mesmo após falha; o erro volta para esta chamada (que será negada).
    this.chain = next.catch(() => undefined);
    return next;
  };
}
