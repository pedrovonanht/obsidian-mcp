import { z } from "zod";
import { listExposed } from "../policy";
import { defineTool, READ_ONLY, textResult } from "./types";

/** Teto de itens numa listagem, para não estourar o contexto do cliente. */
export const MAX_LIST_ITEMS = 2000;

export const listNotes = defineTool({
  name: "list_notes",
  title: "Listar notas",
  description:
    "Lista os caminhos das notas que você tem permissão de ler. Opcionalmente filtra por pasta " +
    "(caminho relativo, ex.: '3-Resources/Livros'). Notas fora da permissão nunca aparecem.",
  input: z
    .object({
      folder: z.string().min(1).max(1024).optional().describe("Pasta relativa ao vault para filtrar a lista"),
    })
    .strict(),
  annotations: READ_ONLY,
  async handler({ folder }, { vault }) {
    const notes = await listExposed(vault, folder);
    const paths = notes.map((n) => n.rel);
    const shown = paths.slice(0, MAX_LIST_ITEMS);
    return {
      result: textResult({ notes: shown, total: paths.length, truncated: shown.length < paths.length }),
      decision: "allowed",
      paths: shown,
    };
  },
});
