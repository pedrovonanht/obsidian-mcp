/**
 * Camada de política: decide se uma nota pode ser exposta.
 *
 * Princípio: fail closed. Toda função aqui devolve `null`/`false` em qualquer
 * situação inesperada (erro de I/O, caminho estranho, frontmatter inválido).
 * Toda leitura usa o caminho absoluto resolvido aqui, nunca o input original.
 */
import { constants as FS, promises as fsp, type Dirent } from "node:fs";
import path from "node:path";
import { foldKey, type CompiledPolicy, type FolderMode } from "./config";
import { parseNote } from "./frontmatter";

/** Teto de leitura de uma nota (antes de truncar para a resposta). Acima disso → bloqueia. */
export const MAX_READ_BYTES = 10 * 1024 * 1024;
/** Limites de varredura de diretórios, contra vaults patológicos. */
const MAX_WALK_DEPTH = 64;
const MAX_WALK_FILES = 200_000;

export interface VaultContext {
  /** Raiz do vault, já passada por realpath. */
  readonly root: string;
  readonly policy: CompiledPolicy;
}

export interface ResolvedNote {
  /** Caminho absoluto real (pós-realpath). Única coisa usada para ler. */
  abs: string;
  /** Caminho relativo pedido, em NFC: é o identificador mostrado ao modelo. */
  rel: string;
  /** Caminho relativo do alvo real (difere de `rel` se houver symlink). */
  realRel: string;
  /** Modo efetivo (o mais restritivo entre o caminho pedido e o alvo). */
  mode: Exclude<FolderMode, "blocked">;
}

export interface ExposedNote extends ResolvedNote {
  raw: string;
}

export async function createVaultContext(vaultRoot: string, policy: CompiledPolicy): Promise<VaultContext> {
  const root = await fsp.realpath(vaultRoot);
  const st = await fsp.stat(root);
  if (!st.isDirectory()) throw new Error("VAULT_ROOT não é um diretório");
  return { root, policy };
}

const SEVERITY: Record<FolderMode, number> = { full: 0, restricted: 1, blocked: 2 };
function stricter(a: FolderMode, b: FolderMode): FolderMode {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

/**
 * Valida a forma do caminho pedido e o divide em segmentos. Recusa caminho
 * absoluto, `.`/`..`, segmentos vazios, barra invertida, nulo e excesso de
 * tamanho. Não decodifica `%xx`: `%2e%2e` é só um nome de pasta literal
 * (que não existe).
 */
export function parseRequestPath(rel: unknown): string[] | null {
  if (typeof rel !== "string") return null;
  if (rel.length === 0 || rel.length > 4096) return null;
  if (rel.includes("\0") || rel.includes("\\")) return null;
  if (path.posix.isAbsolute(rel) || path.isAbsolute(rel)) return null;
  const segs = rel.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return null;
  return segs;
}

function toRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function isInside(root: string, abs: string): boolean {
  return abs.startsWith(root + path.sep);
}

/**
 * Acha cada segmento no disco. Tenta o nome exato e, se não existir, procura
 * na pasta um único nome igual após NFC. Isso faz NFC e NFD resolverem para o
 * mesmo arquivo. Ambiguidade (dois nomes que viram o mesmo em NFC) → null.
 * Não diferencia maiúsculas: nomes de caixa diferente são arquivos diferentes
 * no Linux.
 */
async function locateOnDisk(root: string, segs: string[]): Promise<string | null> {
  let cur = root;
  for (const seg of segs) {
    const exact = path.join(cur, seg);
    try {
      await fsp.lstat(exact);
      cur = exact;
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    let entries: string[];
    try {
      entries = await fsp.readdir(cur);
    } catch {
      return null;
    }
    const want = seg.normalize("NFC");
    const hits = entries.filter((n) => n.normalize("NFC") === want);
    if (hits.length !== 1) return null;
    cur = path.join(cur, hits[0]!);
  }
  return cur;
}

/**
 * Resolve o caminho pedido para um arquivo exponível (só a parte de caminho e
 * pasta; o frontmatter é checado em `isExposed`). Retorna null se bloqueado,
 * inexistente ou estranho, sem distinguir os casos.
 */
export async function resolveExposable(ctx: VaultContext, rel: unknown): Promise<ResolvedNote | null> {
  try {
    const segs = parseRequestPath(rel);
    if (!segs) return null;
    const reqRel = segs.join("/").normalize("NFC");

    // Checagem lexical antes de tocar no disco.
    const lexical = path.resolve(ctx.root, ...segs);
    if (!isInside(ctx.root, lexical)) return null;

    const onDisk = await locateOnDisk(ctx.root, segs);
    if (!onDisk) return null;

    const real = await fsp.realpath(onDisk);
    if (!isInside(ctx.root, real)) return null;
    const realRel = toRel(ctx.root, real).normalize("NFC");

    // Só .md, tanto no nome pedido quanto no alvo real.
    if (path.posix.extname(reqRel) !== ".md" || path.posix.extname(realRel) !== ".md") return null;

    const st = await fsp.stat(real);
    if (!st.isFile()) return null;

    // deny vence tudo, e vale para o caminho pedido e para o alvo do symlink.
    const pol = ctx.policy;
    if (pol.isDenied(reqRel) || pol.isDenied(realRel)) return null;

    const mode = stricter(pol.modeFor(reqRel), pol.modeFor(realRel));
    if (mode === "blocked") return null;

    return { abs: real, rel: reqRel, realRel, mode };
  } catch {
    return null;
  }
}

/** Valores de `ai` que liberam no modo full. Qualquer outro valor bloqueia. */
const FULL_ALLOWED = new Set(["cloud", "readable"]);

/**
 * Decide pelo frontmatter. Ele só restringe, nunca libera uma pasta: quem
 * chama já garantiu que a pasta é full/restricted.
 *  - full:        `ai` ausente, `cloud` ou `readable` → true
 *  - restricted:  só `ai: readable` → true
 * Erro de parse, `ai` repetido (ai/AI) ou valor não-string → false.
 */
export function frontmatterAllows(raw: string, mode: FolderMode = "full"): boolean {
  if (mode === "blocked") return false;
  const parsed = parseNote(raw);
  if (!parsed) return false;
  const aiKeys = Object.keys(parsed.data).filter((k) => k.toLowerCase() === "ai");
  if (aiKeys.length > 1) return false;

  if (aiKeys.length === 0) return mode === "full";

  const v = parsed.data[aiKeys[0]!];
  if (typeof v !== "string") return false;
  const val = v.trim().toLowerCase();
  if (mode === "restricted") return val === "readable";
  return FULL_ALLOWED.has(val);
}

async function readCapped(abs: string): Promise<string | null> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    const buf = await fh.readFile();
    if (buf.length > MAX_READ_BYTES) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** `resolveExposable`, leitura e `frontmatterAllows`. Use em tudo. */
export async function isExposed(ctx: VaultContext, rel: unknown): Promise<ExposedNote | null> {
  const r = await resolveExposable(ctx, rel);
  if (!r) return null;
  const raw = await readCapped(r.abs);
  if (raw === null) return null;
  if (!frontmatterAllows(raw, r.mode)) return null;
  return { ...r, raw };
}

/**
 * A pasta `dirRel` pode conter algo exponível? Falso se ela é coberta por uma
 * regra blocked (ou nenhuma regra) e nenhuma regra liberadora está abaixo
 * dela. Serve só para podar a varredura; a decisão final é sempre `isExposed`.
 */
function mayContainExposed(pol: CompiledPolicy, dirRel: string): boolean {
  if (pol.modeFor(`${dirRel}/x.md`) !== "blocked") return true;
  const prefix = foldKey(dirRel) + "/";
  return pol.policy.folders.some((f) => f.mode !== "blocked" && foldKey(f.path).startsWith(prefix));
}

/**
 * Lista o conjunto exposto (caminhos relativos em NFC, ordenados). A varredura
 * começa só nas pastas liberadas, nunca no vault inteiro. Diretórios que são
 * symlink não são seguidos. Arquivos que são symlink passam por `isExposed`
 * como qualquer outro. Cada nota é lida para checar o frontmatter.
 */
export async function listExposed(ctx: VaultContext, folder?: string): Promise<ExposedNote[]> {
  const pol = ctx.policy;
  let filterKey: string | undefined;
  if (folder !== undefined) {
    const segs = parseRequestPath(folder.replace(/\/+$/, ""));
    if (!segs) return [];
    filterKey = foldKey(segs.join("/")) + "/";
  }

  const starts = pol.policy.folders
    .filter((f) => f.mode !== "blocked")
    .map((f) => f.path)
    .sort((a, b) => a.length - b.length);
  const roots: string[] = [];
  for (const s of starts) {
    if (!roots.some((r) => foldKey(s).startsWith(foldKey(r) + "/"))) roots.push(s);
  }

  const out = new Map<string, ExposedNote>();
  let seenFiles = 0;

  async function walk(dirAbs: string, dirRel: string, depth: number): Promise<void> {
    if (depth > MAX_WALK_DEPTH || seenFiles > MAX_WALK_FILES) return;
    if (!mayContainExposed(pol, dirRel)) return;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = `${dirRel}/${e.name}`;
      if (e.isDirectory()) {
        await walk(path.join(dirAbs, e.name), childRel, depth + 1);
      } else if ((e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md")) {
        seenFiles++;
        const key = childRel.normalize("NFC");
        if (filterKey && !foldKey(key).startsWith(filterKey)) continue;
        if (out.has(key)) continue;
        const note = await isExposed(ctx, childRel);
        if (note) out.set(note.rel, note);
      }
    }
  }

  for (const r of roots) {
    const segs = r.split("/");
    const dirAbs = await locateOnDisk(ctx.root, segs);
    if (!dirAbs) continue;
    try {
      // A raiz da varredura em si não pode ser symlink para fora/para outra pasta.
      const real = await fsp.realpath(dirAbs);
      if (real !== dirAbs || !isInside(ctx.root, real)) continue;
    } catch {
      continue;
    }
    await walk(dirAbs, toRel(ctx.root, dirAbs), 1);
  }

  return [...out.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}
