/**
 * Monta uma cópia descartável do vault de fixture num diretório temporário e
 * adiciona o que o git não guarda bem: symlinks e nomes de arquivo em NFD.
 *
 * Layout:
 *   <tmp>/vault/...        cópia de test/fixtures/vault
 *   <tmp>/outside/...      arquivos fora do vault (alvos de symlink)
 *   <tmp>/policy.json      cópia da policy de fixture
 */
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilePolicy, loadPolicyFileSync, type Policy } from "../../src/config";
import { createVaultContext, type VaultContext } from "../../src/policy";

const FIXTURES = path.join(__dirname, "..", "fixtures");

export const NFD = (s: string) => s.normalize("NFD");
export const NFC = (s: string) => s.normalize("NFC");

export interface Fixture {
  dir: string;
  vault: string;
  outside: string;
  policyPath: string;
  policy: Policy;
  ctx: VaultContext;
  cleanup(): Promise<void>;
}

export async function createFixture(): Promise<Fixture> {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-test-")));
  const vault = path.join(dir, "vault");
  const outside = path.join(dir, "outside");
  await fsp.cp(path.join(FIXTURES, "vault"), vault, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, "secret.md"), "segredo-fora-do-vault-123\n");
  await fsp.mkdir(path.join(outside, "pasta"), { recursive: true });
  await fsp.writeFile(path.join(outside, "pasta", "dentro.md"), "segredo-pasta-fora-123\n");

  const v = (...p: string[]) => path.join(vault, ...p);

  // --- symlinks ---
  // arquivo em pasta liberada → nota em pasta bloqueada
  await fsp.symlink("../2-Areas/Saude/Privado.md", v("3-Resources", "Link Saude.md"));
  // arquivo em pasta liberada → fora do vault (relativo e absoluto)
  await fsp.symlink("../../outside/secret.md", v("3-Resources", "Link Fora.md"));
  await fsp.symlink(path.join(outside, "secret.md"), v("3-Resources", "Link Fora Abs.md"));
  // diretório em pasta liberada → pasta bloqueada / fora do vault
  await fsp.symlink("../4-Archive", v("3-Resources", "Pasta Link"));
  await fsp.symlink(path.join(outside, "pasta"), v("3-Resources", "Pasta Fora"));
  // arquivo em pasta liberada → outra nota liberada (permitido)
  await fsp.symlink("../1-Projects/Dev/Projeto X.md", v("3-Resources", "Link OK.md"));
  // nota .md em pasta liberada apontando para um .txt liberado
  await fsp.symlink("texto.txt", v("3-Resources", "Link Txt.md"));
  // symlink em pasta NÃO liberada apontando para nota liberada
  await fsp.symlink("../3-Resources/Livros.md", v("4-Archive", "Link Para Livros.md"));
  // symlink quebrado
  await fsp.symlink("nao-existe.md", v("3-Resources", "Quebrado Link.md"));

  // --- nomes em NFD no disco ---
  // nota em pasta liberada com nome NFD
  await fsp.writeFile(v("3-Resources", NFD("Ação.md")), "# Ação\n\nNome em NFD no disco.\n");
  // pasta liberada cuja regra está em NFC, mas o diretório no disco está em NFD
  await fsp.mkdir(v("1-Projects", NFD("Ciência")), { recursive: true });
  await fsp.writeFile(v("1-Projects", NFD("Ciência"), "Experimento.md"), "# Experimento\n");
  // pasta bloqueada cuja regra está em NFC, diretório no disco em NFD
  await fsp.mkdir(v("3-Resources", NFD("Médico")), { recursive: true });
  await fsp.writeFile(v("3-Resources", NFD("Médico"), "Consulta.md"), "segredo-medico-123\n");

  const policyPath = path.join(dir, "policy.json");
  await fsp.copyFile(path.join(FIXTURES, "policy.json"), policyPath);
  const policy = loadPolicyFileSync(policyPath);
  const ctx = await createVaultContext(vault, compilePolicy(policy));

  return {
    dir,
    vault,
    outside,
    policyPath,
    policy,
    ctx,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true }),
  };
}
