/**
 * Configuração: schema do policy.json, variáveis de ambiente e recarga por mtime.
 *
 * Tudo que entra por aqui é validado com zod. Config inválida → exceção; quem
 * chama (servidor, launcher, GUI) aborta ou nega tudo. Nunca há um "padrão
 * permissivo" quando algo dá errado.
 */
import { promises as fsp, statSync, readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { z } from "zod";

export const FOLDER_MODES = ["full", "restricted", "blocked"] as const;
export type FolderMode = (typeof FOLDER_MODES)[number];

/** Chave usada para comparar caminhos: NFC e minúsculas. */
export function foldKey(p: string): string {
  return p.normalize("NFC").toLowerCase();
}

/**
 * Caminho relativo ao vault, estilo POSIX, sem `.`/`..`, sem barra no início
 * ou no fim, sem segmentos vazios. Normalizado para NFC.
 */
export const RelPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .transform((s) => s.normalize("NFC"))
  .refine((s) => !s.includes("\0"), "caractere nulo no caminho")
  .refine((s) => !s.includes("\\"), "use / como separador")
  .refine((s) => !s.startsWith("/") && !s.endsWith("/"), "caminho deve ser relativo e sem barra no fim")
  .refine(
    (s) => s.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
    "segmentos vazios, '.' ou '..' não são permitidos",
  );

export const FolderRuleSchema = z
  .object({
    path: RelPathSchema,
    mode: z.enum(FOLDER_MODES),
  })
  .strict();
export type FolderRule = z.infer<typeof FolderRuleSchema>;

export const DEFAULT_DENY = ["**/*.pdf", ".obsidian/**", ".trash/**", ".git/**"];

export const PolicySchema = z
  .object({
    /** Caminho absoluto do vault no host. Usado pelo launcher e pela GUI; o servidor usa VAULT_ROOT. */
    vaultRoot: z.string().min(1).refine((s) => path.isAbsolute(s), "vaultRoot deve ser absoluto").optional(),
    folders: z.array(FolderRuleSchema).default([]),
    deny: z.array(z.string().min(1).max(512)).default(DEFAULT_DENY),
    inbox: RelPathSchema.optional(),
    maxNoteBytes: z.number().int().min(256).max(10_000_000).default(50_000),
    maxSearchResults: z.number().int().min(1).max(200).default(20),
    frontmatterKeysExposed: z.array(z.string().min(1).max(128)).default(["tags", "created", "aliases"]),
  })
  .strict()
  .superRefine((p, ctx) => {
    const seen = new Set<string>();
    for (const [i, f] of p.folders.entries()) {
      const k = foldKey(f.path);
      if (seen.has(k)) {
        ctx.addIssue({ code: "custom", path: ["folders", i, "path"], message: `pasta duplicada: ${f.path}` });
      }
      seen.add(k);
    }
    for (const [i, g] of p.deny.entries()) {
      try {
        picomatch(g);
      } catch {
        ctx.addIssue({ code: "custom", path: ["deny", i], message: `glob inválido: ${g}` });
      }
    }
    if (p.inbox) {
      const compiled = compilePolicy({ ...p, inbox: undefined });
      if (compiled.isDenied(`${p.inbox}/nota.md`)) {
        ctx.addIssue({ code: "custom", path: ["inbox"], message: "inbox casa com um padrão de deny" });
      }
      if (compiled.folderRuleFor(`${p.inbox}/nota.md`)?.mode === "blocked") {
        ctx.addIssue({ code: "custom", path: ["inbox"], message: "inbox está dentro de uma pasta bloqueada" });
      }
    }
  });

export type Policy = z.infer<typeof PolicySchema>;
export type PolicyInput = z.input<typeof PolicySchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Formata erros do zod em uma linha legível (sem conteúdo de nota, só config). */
export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`).join("; ");
}

export function parsePolicy(json: unknown): Policy {
  const r = PolicySchema.safeParse(json);
  if (!r.success) throw new ConfigError(`policy inválida: ${formatZodError(r.error)}`);
  return r.data;
}

export function parsePolicyText(text: string): Policy {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`policy não é JSON válido: ${(e as Error).message}`);
  }
  return parsePolicy(json);
}

export function loadPolicyFileSync(file: string): Policy {
  return parsePolicyText(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------
// Política compilada: casadores prontos para uso.
// ---------------------------------------------------------------------------

export interface CompiledPolicy {
  readonly policy: Policy;
  /** `rel` casa com algum glob de `deny`? (rel em NFC, relativo ao vault) */
  isDenied(rel: string): boolean;
  /** Regra de pasta mais específica que contém o arquivo `rel`, ou undefined. */
  folderRuleFor(rel: string): FolderRule | undefined;
  /** Modo efetivo para o arquivo `rel`. Sem regra → "blocked". */
  modeFor(rel: string): FolderMode;
}

const MODE_SEVERITY: Record<FolderMode, number> = { full: 0, restricted: 1, blocked: 2 };

/**
 * Regras que liberam (`full`/`restricted`) casam com diferença de maiúsculas
 * (estreito). Regras `blocked` casam sem diferenciar (largo). Assim, uma
 * diferença de caixa nunca amplia o acesso, só o reduz.
 */
function ruleMatches(rule: FolderRule, dirSegs: string[], dirSegsFolded: string[]): boolean {
  const ruleSegs = rule.path.split("/");
  if (ruleSegs.length > dirSegs.length) return false;
  const target = rule.mode === "blocked" ? dirSegsFolded : dirSegs;
  return ruleSegs.every((seg, i) => (rule.mode === "blocked" ? foldKey(seg) : seg) === target[i]);
}

export function compilePolicy(policy: Policy): CompiledPolicy {
  const denyMatcher = policy.deny.length
    ? picomatch(policy.deny, { dot: true, nocase: true })
    : () => false;

  function folderRuleFor(rel: string): FolderRule | undefined {
    const nfc = rel.normalize("NFC");
    const dirSegs = nfc.split("/").slice(0, -1);
    const dirSegsFolded = dirSegs.map(foldKey);
    let best: FolderRule | undefined;
    let bestDepth = -1;
    for (const rule of policy.folders) {
      if (!ruleMatches(rule, dirSegs, dirSegsFolded)) continue;
      const depth = rule.path.split("/").length;
      // Mais específica vence; em empate, a mais restritiva.
      if (depth > bestDepth || (depth === bestDepth && best && MODE_SEVERITY[rule.mode] > MODE_SEVERITY[best.mode])) {
        best = rule;
        bestDepth = depth;
      }
    }
    return best;
  }

  return {
    policy,
    isDenied: (rel) => denyMatcher(rel.normalize("NFC")),
    folderRuleFor,
    modeFor: (rel) => folderRuleFor(rel)?.mode ?? "blocked",
  };
}

// ---------------------------------------------------------------------------
// Recarga por mtime
// ---------------------------------------------------------------------------

/**
 * Lê o policy.json e o recarrega quando mtime/tamanho mudam. Se a nova versão
 * for inválida ou ilegível, `get()` lança: o servidor nega tudo até o arquivo
 * ser corrigido (fail closed). Nunca continua com a versão antiga.
 */
export class PolicyStore {
  private cached: { mtimeMs: number; size: number; ino: number; compiled: CompiledPolicy } | undefined;

  constructor(private readonly file: string) {}

  /** Carga inicial síncrona: lança se inválida, para o processo abortar na partida. */
  initSync(): CompiledPolicy {
    const st = statSync(this.file);
    const compiled = compilePolicy(loadPolicyFileSync(this.file));
    this.cached = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, compiled };
    return compiled;
  }

  async get(): Promise<CompiledPolicy> {
    let st;
    try {
      st = await fsp.stat(this.file);
    } catch (e) {
      this.cached = undefined;
      throw new ConfigError(`policy ilegível: ${(e as Error).message}`);
    }
    const c = this.cached;
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size && c.ino === st.ino) return c.compiled;
    this.cached = undefined;
    const compiled = compilePolicy(parsePolicyText(await fsp.readFile(this.file, "utf8")));
    this.cached = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, compiled };
    return compiled;
  }
}

// ---------------------------------------------------------------------------
// Ambiente
// ---------------------------------------------------------------------------

const EnvSchema = z.object({
  VAULT_ROOT: z.string().min(1).refine((s) => path.isAbsolute(s), "VAULT_ROOT deve ser absoluto"),
  POLICY_PATH: z.string().min(1).refine((s) => path.isAbsolute(s), "POLICY_PATH deve ser absoluto"),
  AUDIT_LOG_PATH: z.string().min(1).refine((s) => path.isAbsolute(s), "AUDIT_LOG_PATH deve ser absoluto"),
  MCP_CLIENT_LABEL: z
    .string()
    .max(64)
    .regex(/^[\w.\-@: ]*$/, "MCP_CLIENT_LABEL só aceita letras, números e . - _ @ : espaço")
    .optional(),
  OBSIDIAN_MCP_SANDBOX: z.enum(["bwrap", "none"]).optional(),
});
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): Env {
  const r = EnvSchema.safeParse(env);
  if (!r.success) throw new ConfigError(`ambiente inválido: ${formatZodError(r.error)}`);
  return r.data;
}
