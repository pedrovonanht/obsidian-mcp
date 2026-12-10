/**
 * Contrato comum das ferramentas MCP.
 *
 * Cada ferramenta valida o input com zod (feito pelo servidor antes de chamar
 * o handler) e devolve, além do resultado para o cliente, os dados de
 * auditoria: decisão e caminhos que saíram. O servidor nunca loga conteúdo.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { Policy } from "../config";
import type { VaultContext } from "../policy";

export interface ToolEnv {
  /** Contexto do vault com a política vigente nesta chamada. */
  vault: VaultContext;
  policy: Policy;
}

export interface ToolOutcome {
  result: CallToolResult;
  decision: "allowed" | "denied";
  /** Caminhos de notas devolvidos (ou tentados, no caso de negação). */
  paths: string[];
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  handler(args: z.infer<S>, env: ToolEnv): Promise<ToolOutcome>;
}

export function defineTool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Mensagens genéricas: nunca distinguem "não existe" de "bloqueado". */
export const MSG_UNAVAILABLE = "nota indisponível";
export const MSG_INVALID_INPUT = "entrada inválida";
export const MSG_INTERNAL = "erro interno; operação negada";

export function textResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
