import { listNotes } from "./list_notes";
import { readNote } from "./read_note";
import type { ToolDef } from "./types";

/** Todas as ferramentas expostas. Nada de rede, nada de fetch, nada de delete. */
export const TOOLS: readonly ToolDef[] = [listNotes, readNote] as unknown as ToolDef[];
