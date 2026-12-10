/**
 * Busca textual sobre o conjunto exposto.
 *
 * O "índice" é montado a cada chamada SÓ com as notas de `listExposed`, e o
 * texto pesquisado é o mesmo que `read_note` devolveria: já redigido (links
 * para notas bloqueadas viram 🔒) e truncado. Consequências:
 *  - um termo que só existe numa nota bloqueada nunca dá resultado;
 *  - um nome de nota bloqueada citado num link de nota exposta também não
 *    dá resultado (o link foi redigido antes da busca), então a busca não
 *    serve de oráculo para confirmar que uma nota bloqueada existe.
 */
import type { Policy } from "./config";
import { listExposed, type VaultContext } from "./policy";
import { buildLinkIndex, renderNote } from "./redact";

export const MAX_QUERY_LENGTH = 256;
export const SNIPPET_CONTEXT = 80;

export interface SearchHit {
  path: string;
  snippet: string;
}

export interface SearchResult {
  results: SearchHit[];
  total: number;
  truncated: boolean;
}

/**
 * Dobra o texto para comparação (minúsculas, sem acentos) mantendo um mapa
 * de cada posição dobrada para a posição no texto original, para recortar
 * o snippet do texto original.
 */
export function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  let i = 0;
  for (const ch of text.normalize("NFC")) {
    const f = ch.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    for (let k = 0; k < f.length; k++) map.push(i);
    folded += f;
    i += ch.length;
  }
  map.push(i);
  return { folded, map };
}

export function foldQuery(q: string): string {
  return foldWithMap(q).folded;
}

export function queryTerms(query: string): string[] {
  return [...new Set(foldQuery(query).split(/\s+/).filter((t) => t.length > 0))];
}

function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

export function makeSnippet(original: string, start: number, end: number): string {
  // Recorta por code point para não partir pares substitutos (emoji, 🔒).
  const chars = Array.from(original.slice(0, start));
  const pre = chars.slice(Math.max(0, chars.length - SNIPPET_CONTEXT)).join("");
  const post = Array.from(original.slice(end)).slice(0, SNIPPET_CONTEXT).join("");
  const s = (pre + original.slice(start, end) + post).replace(/\s+/g, " ").trim();
  const head = pre.length < start ? "…" : "";
  const tail = end + post.length < original.length ? "…" : "";
  return head + s + tail;
}

/** Busca AND: todos os termos precisam aparecer (no caminho ou no corpo). */
export async function searchExposed(vault: VaultContext, policy: Policy, query: string): Promise<SearchResult> {
  const terms = queryTerms(query);
  if (terms.length === 0) return { results: [], total: 0, truncated: false };

  const notes = await listExposed(vault);
  const index = buildLinkIndex(notes.map((n) => n.rel));

  const scored: { hit: SearchHit; score: number }[] = [];
  for (const note of notes) {
    const rendered = renderNote(note, policy, index);
    if (!rendered) continue; // fail closed: nota que não renderiza não entra no índice
    const body = foldWithMap(rendered.content);
    const pathFolded = foldQuery(rendered.path);

    let score = 0;
    let ok = true;
    for (const t of terms) {
      const inBody = countOccurrences(body.folded, t);
      const inPath = pathFolded.includes(t) ? 1 : 0;
      if (inBody + inPath === 0) {
        ok = false;
        break;
      }
      score += inBody + inPath * 5;
    }
    if (!ok) continue;

    // Snippet em volta da primeira ocorrência de qualquer termo no corpo.
    let first = -1;
    let firstTerm = "";
    for (const t of terms) {
      const at = body.folded.indexOf(t);
      if (at !== -1 && (first === -1 || at < first)) {
        first = at;
        firstTerm = t;
      }
    }
    const snippet =
      first === -1
        ? makeSnippet(rendered.content, 0, 0)
        : makeSnippet(rendered.content, body.map[first]!, body.map[first + firstTerm.length]!);

    scored.push({ hit: { path: rendered.path, snippet }, score });
  }

  scored.sort((a, b) => b.score - a.score || (a.hit.path < b.hit.path ? -1 : 1));
  const results = scored.slice(0, policy.maxSearchResults).map((s) => s.hit);
  return { results, total: scored.length, truncated: results.length < scored.length };
}
