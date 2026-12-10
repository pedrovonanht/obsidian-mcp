/**
 * Camada de redação: transforma uma nota exposta no que de fato sai pelo MCP.
 *
 *  - frontmatter: o bloco original é removido; só as chaves de
 *    `frontmatterKeysExposed` voltam, como objeto separado e higienizado;
 *  - links: `[[Alvo]]`, `[[Alvo|alias]]`, `[[Alvo#seção]]`, `![[embed]]` e links
 *    markdown internos `[t](caminho.md)` cujo alvo não está no conjunto
 *    exposto viram `[[🔒]]` / `![[🔒]]` / `[🔒](🔒)`. Embeds nunca têm o
 *    conteúdo resolvido. Links `obsidian://` e `file://` são sempre
 *    redigidos (carregam caminhos);
 *  - truncamento em `maxNoteBytes` (UTF-8, sem quebrar caractere).
 *
 * Resolução de alvo: o índice é montado SÓ com o conjunto exposto. Um link
 * fica intacto se o alvo casa (sem diferenciar maiúsculas, como o Obsidian)
 * com o caminho ou o nome de arquivo de uma nota exposta. Caso contrário,
 * é redigido. O único texto que sobrevive é o nome/caminho de uma nota já
 * visível, então mesmo uma ambiguidade de nome com uma nota bloqueada não
 * vaza nada novo. Links para anexos (imagens, pdf) são sempre redigidos.
 */
import path from "node:path";
import { foldKey, type Policy } from "./config";
import { parseNote } from "./frontmatter";
import type { ExposedNote } from "./policy";

export const LOCK = "🔒";

export const TRUNCATION_MARKER = "\n\n[… nota truncada pelo obsidian-mcp …]";

export interface RenderedNote {
  path: string;
  frontmatter: Record<string, unknown>;
  content: string;
  truncated: boolean;
}

/** Limites da higienização do frontmatter (contra YAML com aliases explosivos). */
const FM_MAX_NODES = 500;
const FM_MAX_DEPTH = 4;
const FM_MAX_STRING = 2000;

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/**
 * Converte um valor de YAML em JSON seguro, com orçamento de nós. Datas viram
 * ISO; funções, símbolos etc. somem; strings longas são cortadas. Devolve
 * undefined quando o orçamento estoura (a chave é omitida).
 */
function sanitize(v: unknown, depth: number, budget: { n: number }, mapString: (s: string) => string): Json | undefined {
  if (--budget.n < 0) return undefined;
  if (v === null) return null;
  if (typeof v === "string") return mapString(v.length > FM_MAX_STRING ? v.slice(0, FM_MAX_STRING) + "…" : v);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().replace(/T00:00:00\.000Z$/, "");
  if (depth >= FM_MAX_DEPTH) return undefined;
  if (Array.isArray(v)) {
    const out: Json[] = [];
    for (const item of v) {
      const s = sanitize(item, depth + 1, budget, mapString);
      if (budget.n < 0) return undefined;
      if (s !== undefined) out.push(s);
    }
    return out;
  }
  if (typeof v === "object") {
    const out: { [k: string]: Json } = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const s = sanitize(val, depth + 1, budget, mapString);
      if (budget.n < 0) return undefined;
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return undefined;
}

/** Só as chaves permitidas (nome exato), com valores higienizados. */
export function filterFrontmatter(
  data: Record<string, unknown>,
  allowedKeys: readonly string[],
  mapString: (s: string) => string = (s) => s,
): Record<string, Json> {
  const out: Record<string, Json> = {};
  const budget = { n: FM_MAX_NODES };
  for (const key of allowedKeys) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const s = sanitize(data[key], 0, budget, mapString);
    if (budget.n < 0) break;
    if (s !== undefined) out[key] = s;
  }
  return out;
}

/** Corta em `maxBytes` bytes UTF-8 sem partir um caractere no meio. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // recua até o início de um caractere (bytes de continuação são 10xxxxxx)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export interface LinkIndex {
  /** Alvo de wikilink (sem `#`/`|`) aponta para uma nota exposta? */
  resolvesWiki(target: string): boolean;
  /** Caminho relativo ao vault (já resolvido, NFC) é uma nota exposta? */
  hasPath(rel: string): boolean;
}

function stripMd(s: string): string {
  return s.toLowerCase().endsWith(".md") ? s.slice(0, -3) : s;
}

/** Índice de resolução montado exclusivamente a partir do conjunto exposto. */
export function buildLinkIndex(exposedRels: readonly string[]): LinkIndex {
  const paths = new Set<string>(); // "pasta/nota" (sem .md, dobrado)
  const names = new Set<string>(); // "nota"
  for (const rel of exposedRels) {
    const k = stripMd(foldKey(rel));
    paths.add(k);
    names.add(k.slice(k.lastIndexOf("/") + 1));
  }
  return {
    resolvesWiki(target) {
      let t = foldKey(target.trim()).replace(/^\/+/, "");
      if (t === "" || t.includes("\0")) return false;
      // Extensão diferente de .md → anexo → nunca resolvido.
      const ext = path.posix.extname(t);
      if (ext && ext !== ".md" && /^\.[a-z0-9]{1,8}$/.test(ext)) return false;
      t = stripMd(t);
      if (t.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
      if (!t.includes("/")) return names.has(t);
      if (paths.has(t)) return true;
      // Caminho parcial: o Obsidian casa pelo sufixo ("Dev/Projeto X").
      for (const p of paths) if (p.endsWith("/" + t)) return true;
      return false;
    },
    hasPath(rel) {
      return paths.has(stripMd(foldKey(rel)));
    },
  };
}

/** `[[...]]` e `![[...]]`, numa linha só. */
const WIKILINK = /(!?)\[\[([^\[\]\n]*)\]\]/g;
/** `[texto](destino)` e `![texto](destino)`; destino com ou sem `<>` e título opcional. */
const MDLINK = /(!?)\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*(<[^>\n]*>|[^)\s]+)(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** `<obsidian://...>` / `<file://...>` soltos (autolinks) e URLs nuas desses esquemas. */
const LOCAL_SCHEME_BARE = /<?\b(?:obsidian|file):\/\/[^\s>)\]]*>?/gi;

function wikiTarget(inner: string): string {
  // Alvo = antes do primeiro `|` (ou `\|` em tabelas), sem `#seção`/`#^bloco`.
  const pipe = inner.search(/\\?\|/);
  const beforeAlias = pipe === -1 ? inner : inner.slice(0, pipe);
  const hash = beforeAlias.indexOf("#");
  return hash === -1 ? beforeAlias : beforeAlias.slice(0, hash);
}

function mdLinkAllowed(rawDest: string, fromRel: string, index: LinkIndex): boolean {
  let dest = rawDest.startsWith("<") ? rawDest.slice(1, -1) : rawDest;
  if (dest.startsWith("#")) return true; // âncora na própria nota
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(dest);
  if (scheme) {
    const s = scheme[1]!.toLowerCase();
    return s !== "obsidian" && s !== "file" && s !== "app";
  }
  try {
    dest = decodeURIComponent(dest);
  } catch {
    return false;
  }
  const hash = dest.indexOf("#");
  if (hash !== -1) dest = dest.slice(0, hash);
  dest = dest.normalize("NFC");
  if (dest === "" || dest.includes("\0") || dest.includes("\\")) return false;
  const ext = path.posix.extname(dest).toLowerCase();
  if (ext && ext !== ".md") return false; // anexo
  // Relativo à nota, depois relativo à raiz do vault, como o Obsidian.
  const fromDir = path.posix.dirname(fromRel);
  const candidates = dest.startsWith("/")
    ? [path.posix.normalize(dest.slice(1))]
    : [path.posix.normalize(path.posix.join(fromDir, dest)), path.posix.normalize(dest)];
  for (const c of candidates) {
    if (c.startsWith("../") || c === ".." || c.startsWith("/")) continue;
    if (index.hasPath(c)) return true;
  }
  // Sem pasta: o Obsidian também resolve pelo nome.
  return !dest.includes("/") && index.resolvesWiki(dest);
}

/**
 * Redige links para notas fora do conjunto exposto. Aplica a todo o texto,
 * inclusive dentro de blocos de código (redigir a mais é aceitável;
 * redigir a menos, não).
 */
export function redactLinks(text: string, index: LinkIndex, fromRel: string): string {
  let out = text.replace(WIKILINK, (_m, bang: string, inner: string) => {
    const target = wikiTarget(inner);
    if (target.trim() === "" && inner.trim() !== "") return `${bang}[[${inner}]]`; // [[#seção]] da própria nota
    return index.resolvesWiki(target) ? `${bang}[[${inner}]]` : `${bang}[[${LOCK}]]`;
  });
  out = out.replace(MDLINK, (m, bang: string, _label: string, dest: string) =>
    mdLinkAllowed(dest, fromRel, index) ? m : `${bang}[${LOCK}](${LOCK})`,
  );
  out = out.replace(LOCAL_SCHEME_BARE, LOCK);
  return out;
}

/** Pipeline completo de saída de uma nota. Frontmatter ilegível aqui → null (fail closed). */
export function renderNote(note: ExposedNote, policy: Policy, index: LinkIndex): RenderedNote | null {
  const parsed = parseNote(note.raw);
  if (!parsed) return null;
  const mapString = (s: string) => redactLinks(s, index, note.rel);
  const frontmatter = filterFrontmatter(parsed.data, policy.frontmatterKeysExposed, mapString);
  // Redige ANTES de truncar: assim um corte nunca deixa um link pela metade
  // escapar da regex.
  const { text, truncated } = truncateUtf8(redactLinks(parsed.body, index, note.rel), policy.maxNoteBytes);
  return {
    path: note.rel,
    frontmatter,
    content: truncated ? text + TRUNCATION_MARKER : text,
    truncated,
  };
}
