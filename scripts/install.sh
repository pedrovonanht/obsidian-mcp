#!/usr/bin/env bash
# Instala o obsidian-mcp para o usuário atual (sem sudo).
#
#   ./scripts/install.sh [--vault /caminho/do/vault]
#
# - compila o projeto e copia só o necessário para ~/.local/share/obsidian-mcp
# - cria os comandos ~/.local/bin/obsidian-mcp (e obsidian-mcp-gui)
# - cria ~/.config/obsidian-mcp/policy.json SE ainda não existir, sem nenhuma
#   pasta liberada (fail closed: nada é exposto até você configurar)
# - cria ~/.local/state/obsidian-mcp/ para o log de auditoria
# Rodar de novo atualiza o app e preserva a sua policy.
set -euo pipefail

VAULT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --vault) VAULT="$(realpath -e "$2")"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "argumento desconhecido: $1" >&2; exit 1 ;;
  esac
done

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/obsidian-mcp"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/obsidian-mcp"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/obsidian-mcp"
BIN="$HOME/.local/bin"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33maviso:\033[0m %s\n' "$*" >&2; }

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || { echo "Node.js não encontrado (precisa >= 20)" >&2; exit 1; }
NODE="$(realpath "$NODE")"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
(( MAJOR >= 20 )) || { echo "Node.js $MAJOR encontrado; precisa >= 20" >&2; exit 1; }

say "Compilando"
cd "$REPO"
npm ci --ignore-scripts --no-audit --no-fund >/dev/null
npm run build >/dev/null

say "Instalando em $DATA"
mkdir -p "$DATA"
rm -rf "$DATA/dist"
cp -r dist "$DATA/dist"
cp package.json package-lock.json "$DATA/"
(cd "$DATA" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)

say "Criando comandos em $BIN"
mkdir -p "$BIN"
cat > "$BIN/obsidian-mcp" <<EOF
#!/bin/sh
# Gerado por obsidian-mcp/scripts/install.sh. Caminho absoluto do Node: o
# cliente MCP pode rodar com PATH mínimo.
exec "$NODE" "$DATA/dist/launcher.js" "\$@"
EOF
chmod 755 "$BIN/obsidian-mcp"
if [[ -f "$DATA/dist/gui/server.js" ]]; then
  cat > "$BIN/obsidian-mcp-gui" <<EOF
#!/bin/sh
exec "$NODE" "$DATA/dist/gui/server.js" "\$@"
EOF
  chmod 755 "$BIN/obsidian-mcp-gui"
fi

mkdir -p "$CONFIG" "$STATE"
chmod 700 "$CONFIG" "$STATE"
if [[ ! -f "$CONFIG/policy.json" ]]; then
  say "Criando $CONFIG/policy.json (nenhuma pasta liberada ainda)"
  VAULT_JSON="${VAULT:-/caminho/do/seu/vault}"
  "$NODE" -e '
    const [vault] = process.argv.slice(1);
    const p = {
      vaultRoot: vault,
      folders: [],
      deny: ["**/*.pdf", ".obsidian/**", ".trash/**", ".git/**"],
      maxNoteBytes: 50000,
      maxSearchResults: 20,
      frontmatterKeysExposed: ["tags", "created", "aliases"],
    };
    process.stdout.write(JSON.stringify(p, null, 2) + "\n");
  ' "$VAULT_JSON" > "$CONFIG/policy.json"
  chmod 600 "$CONFIG/policy.json"
  [[ -n "$VAULT" ]] || warn "edite \"vaultRoot\" em $CONFIG/policy.json (ou use a GUI)"
else
  say "Mantendo a policy existente em $CONFIG/policy.json"
fi

if ! command -v bwrap >/dev/null; then
  warn "bubblewrap não instalado. Sem ele o servidor NÃO inicia. Instale com:"
  warn "  sudo apt install bubblewrap"
elif ! bwrap --unshare-all --ro-bind / / -- /bin/true 2>/dev/null; then
  warn "bubblewrap instalado mas não consegue criar o sandbox (user namespaces bloqueados?)."
  warn "No Ubuntu 24.04+, o pacote bubblewrap do apt traz o perfil AppArmor necessário."
fi

case ":$PATH:" in
  *":$BIN:"*) ;;
  *) warn "$BIN não está no PATH; adicione ao ~/.profile: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

say "Pronto. Teste com: obsidian-mcp --dry-run"
