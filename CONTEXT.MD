# Spec — obsidian-mcp (porteiro de privacidade do vault)

## Objetivo

Servidor MCP local em TypeScript que expõe para um LLM na nuvem **apenas** um subconjunto explicitamente liberado de um vault do Obsidian (organizado em PARA). O servidor é a fronteira de privacidade: o modelo só vê o que este código devolve.

Princípio central: **fail closed**. Na dúvida, bloqueia. Pasta nova, frontmatter inválido, caminho estranho, erro de leitura → nada é exposto.

## Regras para esta sessão de desenvolvimento

- **Não leia o vault real.** Desenvolva e teste contra um vault de fixture em `test/fixtures/vault/`, com notas falsas cobrindo os casos (liberadas, bloqueadas, symlinks, frontmatter quebrado etc.).
- Implemente por fases (ordem no fim deste documento). Ao fim de cada fase, pare, rode os testes e explique as decisões e o *porquê* antes de seguir.
- Dependências enxutas: `@modelcontextprotocol/sdk`, `zod`, `gray-matter`, `picomatch`. Nada além disso sem justificar.
- Jest para testes. TypeScript estrito.

## Modelo de ameaça

O que o servidor precisa impedir:

1. Leitura de notas fora da allowlist (path traversal `../`, symlinks apontando para fora, encoding `%2e%2e`, variações Unicode NFC/NFD, maiúsculas/minúsculas).
2. Vazamento indireto de conteúdo bloqueado via snippets de busca, títulos em wikilinks, embeds `![[...]]` ou campos de frontmatter.
3. Exfiltração por injeção de prompt: conteúdo não confiável (ex.: páginas clipadas) instruindo o modelo a mandar dados para fora. Mitigação: este servidor **não tem acesso à rede** e **não tem ferramenta de fetch**. Web clipping fica em outro servidor MCP, que nunca é habilitado na mesma sessão.
4. Escrita destrutiva: o modelo nunca sobrescreve nem apaga notas.

Fora de escopo: proteger contra quem já tem acesso ao sistema de arquivos local.

## Arquitetura (defesa em camadas)

```
Cliente MCP (Claude Code com chave de API, numa pasta vazia)
   │ stdio
   ▼
Container: --network none, --read-only, só as pastas liberadas montadas :ro
   │
   ▼
Camada de política (código): allowlist + denylist + frontmatter
   │
   ▼
Camada de redação: wikilinks, embeds, frontmatter
   │
   ▼
Log de auditoria (JSONL)
```

As três camadas são independentes: um bug na política ainda é contido pelos mounts do container.

## Configuração

Arquivo `policy.json` (fora do vault):

```json
{
  "allow": ["3-Resources/**", "1-Projects/Dev/**"],
  "deny": ["**/Diario/**", "**/*.pdf", ".obsidian/**", ".trash/**"],
  "inbox": "0-Inbox/IA",
  "maxNoteBytes": 50000,
  "maxSearchResults": 20,
  "frontmatterKeysExposed": ["tags", "created", "aliases"]
}
```

Variáveis de ambiente: `VAULT_ROOT`, `POLICY_PATH`, `AUDIT_LOG_PATH`. Valide tudo com zod na inicialização e aborte o processo se a config for inválida.

## Camada de política (`src/policy.ts`)

`resolveExposable(rel: string): Promise<string | null>`

1. `realpath(path.resolve(VAULT_ROOT, rel))`. Se der erro → `null`.
2. O caminho absoluto precisa começar com `VAULT_ROOT + path.sep` (`VAULT_ROOT` também passa por `realpath`). Senão → `null`.
3. Normalize o caminho relativo com `.normalize("NFC")`.
4. Só arquivos `.md`.
5. `deny` vence `allow`. Se não casar com `allow` → `null`. O padrão é bloqueado.
6. Retorne o caminho absoluto resolvido. **Toda leitura usa esse caminho**, nunca o input original.

`frontmatterAllows(raw: string): boolean`

- Parse com gray-matter. Se der erro → `false`.
- `ai` ausente ou `ai === "cloud"` → `true`. Qualquer outro valor (`local`, `none`, erro de digitação) → `false`.
- O frontmatter **só restringe, nunca libera**: nota em pasta não permitida continua bloqueada mesmo com `ai: cloud`.

`isExposed(rel)` = `resolveExposable` + leitura + `frontmatterAllows`. Use em tudo.

## Camada de redação (`src/redact.ts`)

Aplicada a todo texto devolvido:

- `[[Alvo]]`, `[[Alvo|alias]]`, `[[Alvo#seção]]` → se `Alvo` não está exposto, substituir por `[[🔒]]`. Resolva o alvo com a mesma lógica de resolução de links do Obsidian (nome de arquivo único no vault ou caminho).
- `![[...]]` → nunca resolver conteúdo. Se o alvo não está exposto, `![[🔒]]`.
- Frontmatter: remover o bloco original e devolver só as chaves em `frontmatterKeysExposed`, como objeto separado.
- Truncar em `maxNoteBytes`, indicando o truncamento.

## Ferramentas MCP

Todas com input validado por zod. Erros genéricos: nunca diferenciar "não existe" de "bloqueado" na resposta, para não vazar a existência de notas.

| Ferramenta | Comportamento |
|---|---|
| `list_notes({ folder? })` | Lista caminhos do conjunto exposto (opcionalmente filtrado por pasta). |
| `read_note({ path })` | `isExposed` → conteúdo redigido + frontmatter filtrado. Senão: erro genérico "nota indisponível". |
| `search_notes({ query })` | Busca textual **apenas no conjunto exposto** (índice montado só com notas expostas; nunca buscar no vault inteiro e filtrar depois). Retorna caminho + snippet curto já redigido, até `maxSearchResults`. |
| `write_note({ title, content })` | Cria arquivo novo **somente** em `inbox`. Nome sanitizado a partir do título. Falha se o arquivo já existir (flag `wx`). Sem update, sem delete. |

O conjunto exposto é recalculado a cada chamada ou com cache curto invalidado por mtime. Sem watcher complexo na v1.

## Transporte e logs

- Transporte **stdio** apenas. Nenhuma porta aberta.
- **Nunca usar `console.log`**: o stdout é o canal JSON-RPC. Logs de debug vão para stderr.
- Log de auditoria append-only em JSONL, uma linha por chamada:
  `{ ts, tool, input, decision: "allowed"|"denied", path?, bytes, sha256 }`
  O log nunca contém o conteúdo das notas, só o hash.

## Container

Dockerfile multi-stage (build TS → runtime node slim, usuário não-root). Execução:

```bash
docker run -i --rm --network none --read-only \
  -v ~/vault/3-Resources:/vault/3-Resources:ro \
  -v ~/vault/1-Projects/Dev:/vault/1-Projects/Dev:ro \
  -v ~/vault/0-Inbox/IA:/vault/0-Inbox/IA \
  -v ~/.local/state/obsidian-mcp:/logs \
  -e VAULT_ROOT=/vault -e POLICY_PATH=/config/policy.json -e AUDIT_LOG_PATH=/logs/audit.jsonl \
  -v ~/.config/obsidian-mcp/policy.json:/config/policy.json:ro \
  obsidian-mcp
```

Esse comando inteiro é registrado no cliente como servidor stdio. Os mounts devem espelhar a allowlist do `policy.json`.

## Configuração do cliente (para documentar no README)

- Claude Code autenticado com **chave de API** do Console (termos comerciais), não com login da assinatura Pro/Max.
- Rodar a partir de uma **pasta vazia**, fora do vault.
- Negar as ferramentas nativas que leem arquivos ou acessam a rede (Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch) nas permissões do `.claude/settings.json`. Elas ignoram o porteiro.
- Limite de gasto configurado no Console.
- Não habilitar o servidor de web clipping na mesma sessão.

## Testes obrigatórios (Jest, contra o vault de fixture)

Política:
- `../`, `../../etc/passwd`, `%2e%2e/`, caminho absoluto → bloqueado
- symlink dentro de pasta liberada apontando para pasta bloqueada → bloqueado
- symlink apontando para fora do vault → bloqueado
- mesma nota com nome em NFC e NFD → mesma decisão
- arquivo não `.md` em pasta liberada → bloqueado
- pasta que casa com `allow` e com `deny` → bloqueado
- pasta nova não listada → bloqueado
- `ai: local`, `ai: none`, `ai: locla` → bloqueado
- frontmatter malformado → bloqueado
- `ai: cloud` em pasta não liberada → bloqueado

Redação:
- wikilink para nota bloqueada vira `[[🔒]]`; para nota liberada, fica intacto
- alias e âncora (`[[X|y]]`, `[[X#h]]`) tratados
- embed para nota bloqueada redigido
- frontmatter devolvido só com as chaves permitidas

Ferramentas:
- `search_notes` nunca retorna snippet de nota bloqueada, mesmo quando o termo só existe nela
- resposta de nota bloqueada é idêntica à de nota inexistente
- `write_note` fora do inbox impossível; segunda escrita com mesmo título falha
- toda chamada gera uma linha no log de auditoria; nenhuma linha contém conteúdo de nota

## Ordem de implementação

1. Fixture vault + `policy.ts` + testes de política. **Nenhuma ferramenta antes disso.**
2. `read_note` e `list_notes` com servidor stdio funcionando.
3. Teste manual: conectar no Claude Code (com chave de API, pasta vazia, ferramentas nativas negadas) e tentar ler uma nota bloqueada.
4. `redact.ts` + testes de redação.
5. `search_notes` no conjunto exposto.
6. `write_note` restrito ao inbox.
7. Log de auditoria.
8. Dockerfile + comando de execução + README.

## Critérios de aceite

- Todos os testes acima passando.
- Com o container rodando, as pastas bloqueadas não existem dentro dele (`ls /vault` mostra só as liberadas).
- `jq` no log de auditoria mostra cada nota que saiu, com hash, e nenhuma linha contém conteúdo.
- O servidor não faz nenhuma requisição de rede (garantido por `--network none`).

## Evolução futura (fora da v1)

- Cliente próprio mínimo (SDK da Anthropic + cliente MCP) para não depender das permissões do Claude Code.
- Busca semântica com embeddings locais, indexando só o conjunto exposto.