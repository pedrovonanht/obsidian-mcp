import { listNotes } from "./list_notes";
import { readNote } from "./read_note";
import { searchNotes } from "./search_notes";
import type { ToolDef } from "./types";

/** Todas as ferramentas expostas. Nada de rede, nada de fetch, nada de delete. */
export const TOOLS: readonly ToolDef[] = [listNotes, readNote, searchNotes] as unknown as ToolDef[];
