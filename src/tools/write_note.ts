/**
 * write_note: cria uma nota NOVA, somente no inbox. Sem update, sem delete.
 *
 * Defesas:
 *  - o nome do arquivo vem do título higienizado: sem separadores, sem
 *    caracteres especiais do Obsidian, sem ponto inicial, NFC, tamanho limitado;
 *  - o inbox é resolvido com realpath e precisa ser um diretório real dentro do
 *    vault, sem symlink no caminho (lexical === real);
 *  - abertura com O_CREAT|O_EXCL|O_NOFOLLOW ("wx" + não segue symlink): se
 *    já existe qualquer coisa com o nome (inclusive symlink plantado), falha;
 *  - falha sempre com a mesma mensagem: não revela se o nome já existia
 *    (o inbox pode ter notas que o modelo não pode ver).
 */
import { constants as FS, promises as fsp } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defineTool, errorResult, textResult } from "./types";

export const MAX_TITLE_LENGTH = 200;
export const MAX_FILENAME_BYTES = 200;
export const MAX_WRITE_BYTES = 256 * 1024;
export const MSG_WRITE_FAILED = "não foi possível criar a nota; tente outro título";

/** Higieniza o título para nome de arquivo. Devolve null se nada sobrar. */
export function sanitizeTitle(title: string): string | null {
  let s = title
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ") // controle, invisíveis, quebras
    .replace(/[\\/:*?"<>|#^[\]{}%~`$!&;=]/g, " ") // separadores e especiais (FS/Obsidian/shell)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+/, "") // sem arquivo oculto nem nome parecido com flag
    .replace(/[.\s]+$/, "");
  // Limite em bytes, sem partir caractere.
  while (Buffer.byteLength(s, "utf8") > MAX_FILENAME_BYTES) s = Array.from(s).slice(0, -1).join("");
  s = s.trim().replace(/[.\s]+$/, "");
  if (s === "" || s === "." || s === "..") return null;
  return s;
}

function frontmatterBlock(now: Date): string {
  return `---\norigem: obsidian-mcp\ncreated: ${now.toISOString()}\n---\n`;
}

export const writeNote = defineTool({
  name: "write_note",
  title: "Criar nota no inbox",
  description:
    "Cria uma nota NOVA no inbox do vault. Não edita nem apaga notas existentes. " +
    "Falha se já existir uma nota com o mesmo título; nesse caso escolha outro título.",
  input: z
    .object({
      title: z.string().min(1).max(MAX_TITLE_LENGTH).describe("Título da nota (vira o nome do arquivo)"),
      content: z.string().max(MAX_WRITE_BYTES).describe("Conteúdo em Markdown"),
    })
    .strict(),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async handler({ title, content }, { vault, policy }) {
    const denied = { result: errorResult(MSG_WRITE_FAILED), decision: "denied" as const, paths: [] };
    if (!policy.inbox) return denied;

    const name = sanitizeTitle(title);
    if (!name) return denied;
    const fileName = `${name}.md`;
    const rel = `${policy.inbox}/${fileName}`;

    // Defesa em profundidade: o schema já impede, mas checa de novo com a política vigente.
    // (O inbox pode não ter regra de pasta: escrever não implica poder ler.)
    if (vault.policy.isDenied(rel) || vault.policy.folderRuleFor(rel)?.mode === "blocked") return denied;

    const body = frontmatterBlock(new Date()) + content;
    if (Buffer.byteLength(body, "utf8") > MAX_WRITE_BYTES + 512) return denied;

    let fh: fsp.FileHandle | undefined;
    let created: string | undefined;
    try {
      const lexical = path.resolve(vault.root, ...policy.inbox.split("/"));
      const real = await fsp.realpath(lexical);
      if (real !== lexical || !real.startsWith(vault.root + path.sep)) return denied;
      if (!(await fsp.stat(real)).isDirectory()) return denied;

      const target = path.join(real, fileName);
      if (path.dirname(target) !== real) return denied;

      fh = await fsp.open(target, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
      created = target;
      await fh.writeFile(body, "utf8");
      await fh.close();
      fh = undefined;
    } catch {
      await fh?.close().catch(() => undefined);
      // Só remove o que ESTA chamada criou (O_EXCL garante): nunca toca em nota preexistente.
      if (created) await fsp.unlink(created).catch(() => undefined);
      return denied;
    }

    return { result: textResult({ created: rel }), decision: "allowed", paths: [rel] };
  },
});
