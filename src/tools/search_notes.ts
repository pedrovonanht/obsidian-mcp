import { z } from "zod";
import { MAX_QUERY_LENGTH, searchExposed } from "../search";
import { defineTool, READ_ONLY, textResult } from "./types";

export const searchNotes = defineTool({
  name: "search_notes",
  title: "Buscar notas",
  description:
    "Busca textual (sem diferenciar maiúsculas e acentos) nas notas que você tem permissão de ler. " +
    "Todos os termos da consulta precisam aparecer. Devolve caminho e um trecho curto; " +
    "use read_note para ler a nota inteira.",
  input: z
    .object({
      query: z
        .string()
        .max(MAX_QUERY_LENGTH)
        .refine((s) => s.trim().length > 0, "consulta vazia")
        .describe("Termos de busca"),
    })
    .strict(),
  annotations: READ_ONLY,
  async handler({ query }, { vault, policy }) {
    const r = await searchExposed(vault, policy, query);
    return { result: textResult(r), decision: "allowed", paths: r.results.map((h) => h.path) };
  },
});
