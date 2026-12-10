/**
 * Parse seguro de frontmatter.
 *
 * ATENÇÃO: por padrão o gray-matter aceita `---js` e faz `eval` do bloco, ou
 * seja, uma nota clipada viraria execução de código. Aqui:
 *   1. a primeira linha precisa ser exatamente `---` (sem idioma);
 *   2. o bloco precisa ter delimitador de fechamento;
 *   3. engines executáveis são substituídos por funções que lançam;
 *   4. passar `options` desliga o cache interno do gray-matter (que guardaria
 *      o conteúdo das notas em memória indefinidamente).
 * Qualquer desvio → `null` (frontmatter malformado → a nota é bloqueada).
 */
import matter from "gray-matter";

export interface ParsedNote {
  /** Objeto do frontmatter (vazio se a nota não tem frontmatter). */
  data: Record<string, unknown>;
  /** Corpo da nota, sem o bloco de frontmatter. */
  body: string;
  hasFrontmatter: boolean;
}

const refuse = (): never => {
  throw new Error("engine de frontmatter não permitido");
};

const SAFE_OPTIONS = {
  language: "yaml",
  engines: {
    js: refuse,
    javascript: refuse,
    coffee: refuse,
    coffeescript: refuse,
    cson: refuse,
    toml: refuse,
  },
};

// O tipo público do gray-matter não aceita sobrescrever engines com funções que lançam.
const parseYaml = matter as unknown as (input: string, options: object) => { data: unknown };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

export function parseNote(raw: string): ParsedNote | null {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const firstNl = text.indexOf("\n");
  const firstLine = (firstNl === -1 ? text : text.slice(0, firstNl)).replace(/\r$/, "");

  if (!firstLine.startsWith("---")) {
    return { data: {}, body: text, hasFrontmatter: false };
  }
  if (firstLine.trimEnd() !== "---" || firstNl === -1) return null;

  // Procura a linha de fechamento.
  const lines = text.slice(firstNl + 1).split("\n");
  let closeIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").replace(/\r$/, "").trimEnd() === "---") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;

  const yaml = lines.slice(0, closeIdx).join("\n");
  const body = lines.slice(closeIdx + 1).join("\n");

  let data: unknown;
  try {
    data = parseYaml(`---\n${yaml}\n---\n`, SAFE_OPTIONS).data;
  } catch {
    return null;
  }
  if (yaml.trim() === "") data = {};
  if (!isPlainObject(data)) return null;
  return { data, body, hasFrontmatter: true };
}
