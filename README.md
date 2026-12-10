# obsidian-mcp — porteiro de privacidade do vault

Servidor [MCP](https://modelcontextprotocol.io) local que deixa um LLM na nuvem
ler **apenas** as partes do seu vault do Obsidian que você liberou, e anota tudo
o que saiu.

Princípio: **fail closed**. Pasta nova, frontmatter inválido, caminho estranho,
symlink suspeito, erro de leitura ou de gravação do log: nada é exposto.

```
Claude Code (chave de API, pasta vazia, sem ferramentas nativas)
   │ stdio
   ▼
obsidian-mcp  ── sandbox bubblewrap: sem rede, só as pastas liberadas montadas (ro)
   │
   ▼
Política (código): pastas full / restricted / blocked + deny + frontmatter `ai:`
   │
   ▼
Redação: [[links]] e ![[embeds]] para notas bloqueadas viram [[🔒]], frontmatter filtrado
   │
   ▼
Auditoria JSONL: quem (cliente/rótulo/sessão) leu o quê, com sha256 da resposta
```

As camadas são independentes: um bug na política ainda é contido pelo sandbox,
porque as pastas bloqueadas **nem existem** dentro dele.

---

## Instalação

Requisitos: Linux, Node.js ≥ 20 e bubblewrap.

```bash
sudo apt install bubblewrap          # sandbox (obrigatório)
git clone <este repositório> && cd obsidian-mcp
./scripts/install.sh --vault ~/vault
```

O instalador não usa `sudo` e:

| Cria | Onde |
|---|---|
| app compilado | `~/.local/share/obsidian-mcp/` |
| comandos `obsidian-mcp` e `obsidian-mcp-gui` | `~/.local/bin/` |
| policy inicial, **sem nenhuma pasta liberada** | `~/.config/obsidian-mcp/policy.json` |
| pasta do log de auditoria | `~/.local/state/obsidian-mcp/` |

Rodar de novo atualiza o app e preserva a sua policy. Se `~/.local/bin` não
estiver no `PATH`, o instalador avisa.

> **Ubuntu 24.04+** restringe user namespaces via AppArmor. O pacote
> `bubblewrap` do apt já traz o perfil necessário; se o `obsidian-mcp` disser
> que não conseguiu criar o sandbox, reinstale-o pelo apt. Zorin 17 (base
> 22.04) funciona direto.

---

## Escolhendo o que a IA pode ver

```bash
obsidian-mcp-gui
```

Abre no navegador uma página local (só `127.0.0.1`, protegida por token) com:

- **Pastas**: a árvore do vault, com um modo por pasta e a contagem
  *notas expostas / total*, atualizada enquanto você edita, antes de salvar;
- **Configurações**: pasta do vault, inbox, padrões negados, limites;
- **Auditoria**: o que cada cliente leu, com filtros.

### Modos de pasta

| Modo | O que a IA vê |
|---|---|
| **liberada** (`full`) | todas as notas da pasta, exceto as marcadas com `ai: local`/`none`/qualquer valor desconhecido |
| **restrita** (`restricted`) | **só** notas com `ai: readable` no frontmatter |
| **bloqueada** (`blocked`) | nada; serve para fechar uma subpasta dentro de uma pasta liberada |
| *(sem regra)* | herda da pasta acima; sem regra em nenhum nível = **bloqueada** |

A regra mais específica vence (`3-Resources` liberada + `3-Resources/Saude`
bloqueada funciona como esperado). Padrões `deny` (globs) vencem qualquer
regra de pasta.

### Frontmatter

```yaml
---
ai: readable   # libera a nota numa pasta restrita (também vale em pasta liberada)
---
```

| `ai:` | pasta liberada | pasta restrita |
|---|---|---|
| ausente | ✅ | ❌ |
| `readable` | ✅ | ✅ |
| `cloud` | ✅ | ❌ |
| `local`, `none`, erro de digitação, vazio, não-texto | ❌ | ❌ |
| frontmatter quebrado | ❌ | ❌ |

O frontmatter **só restringe, nunca libera**: `ai: readable` numa pasta sem
regra continua bloqueada. Maiúsculas não importam (`AI: READABLE` vale);
a tag `#AI:READABLE` **não** libera.

### Quando as mudanças valem

- **Restringir** (bloquear pasta, tirar regra, marcar `ai: local`): na próxima
  chamada, sem reiniciar.
- **Ampliar** (liberar pasta nova): só na **próxima sessão** do cliente MCP. O
  sandbox monta as pastas na partida. A GUI avisa quando isso acontece.

### `policy.json`

```json
{
  "vaultRoot": "/home/voce/vault",
  "folders": [
    { "path": "3-Resources",       "mode": "full" },
    { "path": "3-Resources/Saude", "mode": "blocked" },
    { "path": "1-Projects/Dev",    "mode": "full" },
    { "path": "2-Areas/Trabalho",  "mode": "restricted" }
  ],
  "deny": ["**/Diario/**", "**/*.pdf", ".obsidian/**", ".trash/**", ".git/**"],
  "inbox": "0-Inbox/IA",
  "maxNoteBytes": 50000,
  "maxSearchResults": 20,
  "frontmatterKeysExposed": ["tags", "created", "aliases"]
}
```

Editar à mão funciona; o arquivo é validado ao iniciar e a cada mudança. Se
ficar inválido, o servidor **nega todas as chamadas** até ser corrigido.
A policy e o log não podem ficar dentro do vault (o launcher recusa).

---

## Conectando no Claude Code

Use um cliente que **só** enxergue o vault por este servidor. As ferramentas
nativas do Claude Code (Read, Grep, Bash, WebFetch…) ignoram o porteiro.

1. **Autentique com chave de API do Console** (termos comerciais), não com o
   login da assinatura Pro/Max: `export ANTHROPIC_API_KEY=...`. Configure um
   **limite de gasto** no Console.
2. **Crie uma pasta vazia fora do vault**:

   ```bash
   mkdir -p ~/ia-vault && cd ~/ia-vault
   cat > obsidian.mcp.json <<'EOF'
   { "mcpServers": { "obsidian": {
       "type": "stdio",
       "command": "/home/voce/.local/bin/obsidian-mcp",
       "args": ["--label", "claude-code"] } } }
   EOF
   mkdir -p .claude && cat > .claude/settings.json <<'EOF'
   { "permissions": {
       "deny": ["Read", "Grep", "Glob", "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"],
       "disableBypassPermissionsMode": "disable" } }
   EOF
   ```

3. **Inicie sem ferramentas nativas e só com este servidor MCP**:

   ```bash
   claude --tools "" --strict-mcp-config --mcp-config ./obsidian.mcp.json
   ```

   - `--tools ""` desliga todas as ferramentas nativas;
   - `--strict-mcp-config` ignora qualquer outro servidor MCP configurado (ex.:
     um de *web clipping*, que **nunca** deve estar na mesma sessão);
   - o `deny` do `settings.json` é uma segunda camada caso a primeira seja
     esquecida.

Use `--label` diferente para cada cliente/uso (`claude-code`, `script-resumo`…):
é o campo **confiável** para filtrar a auditoria (o nome/versão que o cliente
declara no handshake é autodeclarado).

### Ferramentas que o modelo recebe

| Ferramenta | Faz |
|---|---|
| `list_notes({ folder? })` | lista caminhos das notas expostas |
| `read_note({ path })` | corpo redigido + frontmatter filtrado; erro genérico `nota indisponível` para bloqueada **e** inexistente |
| `search_notes({ query })` | busca (sem diferenciar maiúsculas/acentos) **só** no texto já redigido das notas expostas |
| `write_note({ title, content })` | cria nota **nova** no inbox; nunca edita nem apaga; nome higienizado; falha se já existir |

Não há ferramenta de rede, fetch, edição ou exclusão.

---

## Auditoria

Uma linha JSON por chamada em `~/.local/state/obsidian-mcp/audit.jsonl`
(permissão `0600`):

```json
{"ts":"2026-12-10T18:00:07.123Z","sessionId":"cefd60df-…","sandbox":"bwrap",
 "client":{"name":"claude-code","version":"2.0","label":"claude-code"},
 "tool":"read_note","input":{"path":"3-Resources/Livros.md"},
 "decision":"allowed","paths":["3-Resources/Livros.md"],
 "bytes":812,"sha256":"04510e3d…"}
```

- `paths`: notas que saíram (ou foram criadas, no `write_note`);
- `sha256`/`bytes`: da resposta enviada; prova o que saiu sem guardar conteúdo;
- `input`: só `path`/`folder`/`query`/`title`; todo o resto (ex.: o `content`
  do `write_note`) vira `{bytes, sha256}`. **O log nunca contém conteúdo de nota.**
- `sandbox: "none"` indica que alguém rodou com `--no-sandbox`.

Se o log não puder ser gravado, a chamada é negada.

```bash
LOG=~/.local/state/obsidian-mcp/audit.jsonl

# cada nota que saiu, com hash
jq -r 'select(.decision=="allowed" and .tool=="read_note") | [.ts, .client.label, .paths[0], .sha256] | @tsv' $LOG

# notas mais lidas
jq -r 'select(.tool=="read_note" and .decision=="allowed") | .paths[]' $LOG | sort | uniq -c | sort -rn | head

# tudo que um cliente fez
jq -c 'select(.client.label=="claude-code") | {ts, tool, decision, paths}' $LOG

# tentativas negadas (ex.: o modelo tentando ler o que não pode)
jq -c 'select(.decision=="denied") | {ts, client: .client.label, tool, input}' $LOG

# alguma sessão sem sandbox?
jq -c 'select(.sandbox!="bwrap") | {ts, sessionId, client}' $LOG
```

A aba **Auditoria** da GUI mostra o mesmo, com filtros.

---

## Verificando o isolamento

```bash
obsidian-mcp --dry-run
```

Mostra (no stderr) o que seria montado, sem iniciar nada:

```
ro     /vault/3-Resources
ro     /vault/1-Projects/Dev
ro     /vault/2-Areas/Trabalho
rw     /vault/0-Inbox/IA
hidden /vault/3-Resources/Saude
hidden /vault/3-Resources/Diario
bwrap --unshare-all --die-with-parent … --clearenv … node /app/dist/server.js
```

Dentro do sandbox (verificado pelos testes de integração):

- a única interface de rede é `lo`; conexões externas falham com `ENETUNREACH`;
- `/vault` contém **só** as pastas liberadas e o inbox; subpastas bloqueadas e
  negadas aparecem vazias e somente leitura;
- tudo é somente leitura, exceto o inbox e a pasta de logs;
- nenhuma capability, ambiente limpo (sem `NODE_OPTIONS` herdado), `/home` e o
  `/tmp` do host invisíveis.

`obsidian-mcp --no-sandbox` existe para emergências; avisa no stderr e fica
marcado em toda linha do log.

---

## Limitações conhecidas

- **Hard links**: um hard link dentro de uma pasta liberada para um arquivo de
  pasta bloqueada é o mesmo arquivo, e nem o código nem o sandbox conseguem
  distinguir. Criar isso exige acesso ao seu sistema de arquivos (fora do
  modelo de ameaça), mas vale saber.
- **Links por alias** (`[[PX]]` resolvendo para `Projeto X` via `aliases:`) são
  redigidos como `[[🔒]]` mesmo quando o alvo está liberado (erro para o lado
  seguro).
- **Pastas que são symlink** não são montadas nem listadas.
- **Desempenho**: o conjunto exposto é recalculado a cada chamada (sem cache).
  Para alguns milhares de notas é instantâneo; vaults muito grandes podem pedir
  cache por mtime.
- Requisições com `arguments` que não é objeto são rejeitadas pelo SDK antes de
  chegar ao servidor: nada sai, mas também não geram linha de auditoria.
- `client.name/version` são autodeclarados pelo cliente; use `--label`.

---

## Desenvolvimento

```bash
npm install
npm test              # Jest: política, redação, busca, escrita, auditoria, sandbox, GUI
npm run build         # TypeScript → dist/
```

Os testes rodam contra o vault falso em `test/fixtures/vault/` (o helper
`test/helpers/fixture.ts` adiciona symlinks e nomes NFD numa cópia
temporária). Os testes do sandbox real são pulados se o `bwrap` não estiver
instalado.

| Arquivo | Papel |
|---|---|
| `src/config.ts` | schema zod do `policy.json`, regras de pasta, recarga por mtime |
| `src/frontmatter.ts` | parse seguro (sem o `---js` executável do gray-matter) |
| `src/policy.ts` | `resolveExposable`, `frontmatterAllows`, `isExposed`, `listExposed` |
| `src/redact.ts` | links, embeds, frontmatter, truncamento |
| `src/search.ts` | busca no conjunto exposto já redigido |
| `src/tools/*` | as quatro ferramentas MCP |
| `src/audit.ts` | log JSONL |
| `src/server.ts` | servidor stdio |
| `src/launcher.ts` | comando `obsidian-mcp`: sandbox bubblewrap |
| `src/gui/*` | comando `obsidian-mcp-gui` |

A especificação original está em [`CONTEXT.MD`](CONTEXT.MD). Desvios
deliberados: bubblewrap no lugar do Docker, modos por pasta no lugar de
`allow`, e auditoria por cliente.
