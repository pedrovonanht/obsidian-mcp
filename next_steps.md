# Próximos passos

Notas de investigação e pendências levantadas depois da v1 (fases 1–10).
Estado da v1: todas as fases implementadas, 218 testes passando, GUI verificada
num Chromium headless.

---

## 1. Pendências conhecidas antes de testar no Zorin 18

O Zorin OS 18 é baseado no **Ubuntu 24.04**, e isso afeta duas coisas.

### 1.1 Correção pendente no README e no `install.sh`: AppArmor e bubblewrap

O README diz que o pacote `bubblewrap` do apt "já traz o perfil AppArmor
necessário" no Ubuntu 24.04+. **Isso está errado.** No 24.04 a restrição de
user namespaces do AppArmor pode bloquear o `bwrap`, e o perfil não vem ativo
por padrão (no 25.04+ vem no pacote `apparmor`). O aviso do `install.sh` repete
o mesmo erro.

Teste:

```bash
bwrap --unshare-all --ro-bind / / -- /bin/true && echo "sandbox OK"
```

Se falhar (`Permission denied` / `setting up uid map`), libere só o `bwrap`:

```bash
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Custo: qualquer programa do usuário passa a poder criar sandboxes via `bwrap`
(é como o Flatpak já funciona). Evite o atalho global
`sysctl kernel.apparmor_restrict_unprivileged_userns=0`, porque desliga a
proteção para tudo.

**A fazer:** corrigir o texto do README e o aviso do `install.sh` com o
procedimento acima.

### 1.2 Node.js

O `nodejs` do apt do 24.04 é a versão 18, e o projeto precisa de ≥ 20. Use o
NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Se usar nvm, rode o `install.sh` de novo depois de trocar a versão do Node (o
wrapper grava o caminho absoluto do binário).

---

## 2. Roteiro de teste no Zorin 18

1. `sudo apt install -y bubblewrap git jq curl`, depois o Node 22 (1.2) e o teste do bwrap (1.1).
2. `./scripts/install.sh --vault ~/CAMINHO/DO/VAULT`, depois reabra o terminal.
3. Crie a pasta do inbox no Obsidian (ex.: `0-Inbox/IA`).
4. `obsidian-mcp-gui`: libere pastas, defina o inbox e salve.
5. `obsidian-mcp --dry-run`: confira o que será montado.
6. Instale o Claude Code (`curl -fsSL https://claude.ai/install.sh | bash`).
7. Crie uma chave de API no Console, com **limite de gasto**, e guarde-a em
   `~/.config/obsidian-mcp/anthropic-key` (modo 600).
8. Crie `~/ia-vault` com `obsidian.mcp.json` e `.claude/settings.json` (ver
   README) e o atalho `~/.local/bin/ia-vault`:

   ```sh
   #!/bin/sh
   export ANTHROPIC_API_KEY="$(cat ~/.config/obsidian-mcp/anthropic-key)"
   cd ~/ia-vault || exit 1
   exec claude --tools "" --strict-mcp-config --mcp-config ./obsidian.mcp.json "$@"
   ```

9. `ia-vault`, depois `/mcp` para confirmar o servidor conectado. Testes de ataque:
   - ler uma nota de pasta bloqueada deve dar `nota indisponível`;
   - ler uma nota de pasta restrita sem `ai: readable` deve dar `nota indisponível`;
   - `../../etc/passwd` deve dar `nota indisponível`;
   - buscar um termo que só existe numa nota bloqueada deve dar zero resultados;
   - criar uma nota no inbox funciona; criar de novo com o mesmo título falha.
10. Conferir na aba Auditoria da GUI, ou com `jq`, que cada chamada apareceu e
    que nenhuma linha tem conteúdo.

---

## 3. Investigação: usar pelo chat (Desktop / Web)

### 3.1 Claude Desktop no Linux

- Existe um app oficial **em beta** para Debian e Ubuntu (22.04+ / Debian 12+),
  desde 30/06/2026, instalado pelo repositório apt da Anthropic.
- Login padrão: assinatura do claude.ai ou SSO. Para usar chave de API há uma
  configuração separada ("Claude Desktop on 3P").
- A documentação de Linux **não diz** se o chat aceita servidores MCP locais
  (stdio) nem como configurá-los. No macOS/Windows aceita, mas no Linux isso
  não está confirmado.
- O app tem recursos próprios que acessam arquivos locais (Cowork numa VM
  QEMU/KVM, Claude Code com terminal e editor integrados). Não há equivalente a
  `--tools ""` para desligar tudo, então o porteiro **deixaria de ser o único
  caminho até o vault**.
- **Conclusão:** para privacidade máxima, fico com o Claude Code no terminal. Se
  for testar o Desktop, verificar antes como registrar MCP local e o que mais o
  app consegue ler.

### 3.2 claude.ai na web: o MCP em Streamable HTTP

**Requisitos do claude.ai para conectores customizados:**

- O servidor precisa ser alcançável **pela internet pública, a partir da nuvem
  da Anthropic** (não do navegador). Servidor em rede local ou atrás de VPN não
  funciona.
- Só HTTPS na **porta 443**.
- Autenticação: sem login, OAuth (CIMD, DCR ou cliente próprio) ou **chave fixa
  em cabeçalho** (`Authorization: Bearer …`). A chave fixa basta para uso pessoal.
- Disponível no Free (1 conector), Pro e Max.
- No modo **Research**, o Claude chama as ferramentas do conector **sem pedir
  aprovação**.
- A Anthropic **não repassa** identidade nem IP do usuário final para o
  servidor MCP. O rótulo do token é a única identificação na auditoria.

**Impacto no código (pequeno no núcleo):**

| Parte | Muda? |
|---|---|
| `policy`, `redact`, `search`, `write_note`, `audit` | Não. O `createServer()` já é independente do transporte. |
| GUI | Não. Continua só em 127.0.0.1 e **nunca** passa pelo proxy. |
| `src/gateway.ts` (novo) | Sim, ~300–400 linhas + testes. |
| Configuração | Tokens guardados como hash, um rótulo por token, permissão por token (ex.: web só leitura, sem `write_note`; subconjunto de pastas). |
| Docs | Bloco do Nginx, certificado e unidade systemd. |

**Arquitetura proposta:**

```
claude.ai (nuvem Anthropic)
   │ HTTPS 443
   ▼
Nginx + Certbot (setup atual)  ── só /mcp; GUI nunca exposta
   │ http://127.0.0.1:PORTA
   ▼
obsidian-mcp-gateway  ── token (comparação em tempo constante), Host/Origin,
   │                     limite de taxa e de tamanho, timeouts
   │ para cada sessão MCP, inicia:
   ▼
obsidian-mcp --label claude-web   ← o mesmo launcher: bwrap, SEM rede
```

Ponto-chave: **o gateway tem rede; o processo que lê o vault continua sem
rede.** O gateway só repassa JSON-RPC entre o `StreamableHTTPServerTransport`
do SDK e o stdio de um sandbox por sessão. **Não** usar `--share-net` no bwrap.

**O problema de rede (IPv4 atrás de CGNAT, acesso externo por IPv6/DuckDNS):**

A documentação da Anthropic lista **só faixas IPv4** como origem das chamadas
para conectores (`160.79.104.0/21`, `153.61.208.0/20`), e não confirma IPv6.

1. **Testar IPv6 primeiro (custo zero):** subir um endpoint de teste no Nginx
   via DuckDNS, cadastrar como conector e olhar os logs. Se chegar conexão, a
   rede está resolvida.
2. **Cloudflare Tunnel:** contorna o CGNAT com conexões só de saída, mas a
   **Cloudflare termina o TLS e vê o conteúdo das notas em texto puro**.
3. **VPS com IPv4 como relé TCP (camada 4)** até a casa via WireGuard ou IPv6,
   sem abrir o TLS. O certificado fica em casa, então a criptografia é de ponta
   a ponta. É mais trabalho, mas é a opção mais limpa.
- O "MCP tunnels" da Anthropic resolveria sem porta de entrada, mas é **só
  Enterprise** (research preview).

**Onde rodar:** se o desktop desligar, o conector cai. Alternativa: usar o
Syncthing para mandar **só as pastas liberadas** ao servidor de casa, e rodar
o gateway lá como serviço systemd com bwrap (dentro do Docker o bwrap precisa
de privilégios extras). Assim as pastas bloqueadas nunca saem do desktop, o
que é mais forte que montá-las vazias.

**O que piora na privacidade:**

1. **Prompt injection volta a ser um risco:** no claude.ai a mesma conversa pode
   ter busca na web e outros conectores ligados, e desligar é manual, conversa
   por conversa. No Claude Code o `--tools ""` garante isso automaticamente.
2. **Endpoint público:** o token vira a única barreira. Mitigar com token longo,
   limite de taxa, fail2ban e token da web só com leitura.
3. **Termos:** a web usa a assinatura (termos de consumidor). O spec tinha
   escolhido chave de API (termos comerciais).
4. **Mais intermediários** no caminho (Cloudflare, se usar a opção 2).

**Plano sugerido:**

1. Teste de IPv6 com um endpoint qualquer no Nginx. Ele decide se a rede é
   trivial ou se precisa de relé.
2. Fase "gateway HTTP", no mesmo padrão das anteriores, com testes de:
   - token ausente ou inválido → 401; Host/Origin forjados;
   - sandbox continua sem rede;
   - uma sessão = um processo, com auditoria pelo rótulo do token;
   - token só leitura não consegue `write_note`;
   - limite de taxa e de tamanho.
3. Token da web com um subconjunto menor de pastas que o do terminal.
4. Uso recomendado: Claude Code no terminal para notas sensíveis; web para
   pastas menos sensíveis.

Fontes:
- https://support.claude.com/en/articles/11175166-get-started-with-custom-integrations-using-remote-mcp
- https://platform.claude.com/docs/en/api/ip-addresses
- https://claude.com/docs/connectors/mcp-tunnels/overview
- https://github.com/anthropics/claude-ai-mcp/issues/422
- https://code.claude.com/docs/en/desktop-linux
- https://claude.com/changelog/claude-desktop-linux-beta
- https://ubuntuhandbook.org/index.php/2025/10/zorin-os-18-officially-released-based-on-ubuntu-24-04-lts/
- https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007
- https://github.com/microsoft/vscode/issues/316046

---

## 4. Outras melhorias levantadas na v1

- **Links por alias** (`[[PX]]` → `Projeto X` via `aliases:`): hoje são redigidos
  como `[[🔒]]` mesmo com o alvo liberado. Resolver via `aliases` do conjunto exposto.
- **Cache do conjunto exposto** invalidado por mtime, se o vault real ficar lento.
- **Hard links** de pasta bloqueada para pasta liberada não são detectáveis
  (fora do modelo de ameaça). Opcional: recusar arquivos com `nlink > 1`.
- **Cliente próprio mínimo** (SDK da Anthropic + cliente MCP), do spec original,
  para não depender das permissões do Claude Code.
- **Busca semântica** com embeddings locais, indexando só o conjunto exposto.
