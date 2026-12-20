#!/usr/bin/env bash
# Adds the hosted Brioi MCP server (https://mcp.brioi.com/mcp) to supported coding agents on this machine.
#
#   curl -fsSL https://mcp.brioi.com/install.sh | bash
#
# Remote server with OAuth 2.1 browser sign-in: nothing is installed locally and no
# API key is written to disk. Safe to re-run; existing entries are preserved.

set -euo pipefail

MCP_NAME="brioi"
MCP_URL="https://mcp.brioi.com/mcp"
DOCS_URL="https://brioi.com/mcp/"

if [[ -t 1 ]]; then
  GREEN='\033[0;32m'; YELLOW='\033[0;33m'; BLUE='\033[0;34m'; DIM='\033[2m'; BOLD='\033[1m'; NC='\033[0m'
else
  GREEN=''; YELLOW=''; BLUE=''; DIM=''; BOLD=''; NC=''
fi

info()    { printf '%b==>%b %b%s%b\n' "$BLUE" "$NC" "$BOLD" "$1" "$NC"; }
added()   { printf '  %b✓%b %s %b%s%b\n' "$GREEN" "$NC" "$1" "$DIM" "${2:-}" "$NC"; }
skipped() { printf '  %b–%b %s %b%s%b\n' "$DIM" "$NC" "$1" "$DIM" "$2" "$NC"; }
failed()  { printf '  %b!%b %s: %s\n' "$YELLOW" "$NC" "$1" "$2"; FAILED+=("$1"); }

has() { command -v "$1" >/dev/null 2>&1; }
pretty_path() { local t='~'; printf '%s' "${1/#"$HOME"/$t}"; }

CONFIGURED=()
NEXT_STEPS=()
FAILED=()

configured() {
  added "$1" "${3:-}"
  CONFIGURED+=("$1")
  NEXT_STEPS+=("$1: $2")
}

has_python() {
  has python3 && { [[ "$(uname -s)" != Darwin ]] || xcode-select -p >/dev/null 2>&1; }
}

json_has_key() {
  local file="$1" parent="$2"
  [[ -s "$file" ]] || return 1
  if has jq; then
    jq -e --arg p "$parent" --arg n "$MCP_NAME" '.[$p][$n] != null' "$file" >/dev/null 2>&1
  elif has node; then
    node -e '
      const fs = require("fs");
      const [file, parent, name] = process.argv.slice(1);
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      process.exit(cfg?.[parent]?.[name] ? 0 : 1);
    ' "$file" "$parent" "$MCP_NAME" 2>/dev/null
  elif has_python; then
    python3 -c '
import json, sys
file, parent, name = sys.argv[1:]
cfg = json.load(open(file))
sys.exit(0 if isinstance(cfg.get(parent), dict) and name in cfg[parent] else 1)
' "$file" "$parent" "$MCP_NAME" 2>/dev/null
  else
    return 1
  fi
}

json_merge_write() {
  local file="$1" parent="$2" entry="$3"
  local dir tmp
  dir="$(dirname "$file")"
  mkdir -p "$dir"
  [[ -f "$file" ]] && [[ ! -f "${file}.brioi.bak" ]] && cp "$file" "${file}.brioi.bak"
  tmp="$(mktemp)"
  local input="{}"
  [[ -s "$file" ]] && input="$(cat "$file")"

  if has jq; then
    printf '%s' "$input" | jq --arg p "$parent" --arg n "$MCP_NAME" --argjson e "$entry" \
      '.[$p] = ((.[$p] // {}) + {($n): $e})' >"$tmp" 2>/dev/null
  elif has node; then
    node -e '
      const fs = require("fs");
      const [input, parent, name, entry] = process.argv.slice(1);
      const cfg = JSON.parse(input);
      cfg[parent] = { ...(cfg[parent] || {}), [name]: JSON.parse(entry) };
      process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
    ' "$input" "$parent" "$MCP_NAME" "$entry" >"$tmp" 2>/dev/null
  elif has_python; then
    python3 -c '
import json, sys
raw, parent, name, entry = sys.argv[1:]
cfg = json.loads(raw)
cfg.setdefault(parent, {})[name] = json.loads(entry)
print(json.dumps(cfg, indent=2))
' "$input" "$parent" "$MCP_NAME" "$entry" >"$tmp" 2>/dev/null
  else
    rm -f "$tmp"
    return 1
  fi

  if [[ -s "$tmp" ]]; then
    mv "$tmp" "$file"
    return 0
  fi
  rm -f "$tmp"
  return 1
}

setup_json_client() {
  local label="$1" file="$2" parent="$3" entry="$4" next="$5"
  if json_has_key "$file" "$parent"; then
    skipped "$label" "already configured ($(pretty_path "$file"))"
    return 0
  fi
  if json_merge_write "$file" "$parent" "$entry"; then
    configured "$label" "$next" "$(pretty_path "$file")"
  else
    failed "$label" "could not update $(pretty_path "$file"); see $DOCS_URL"
  fi
}

setup_claude_code() {
  has claude || return 0
  if claude mcp get "$MCP_NAME" >/dev/null 2>&1; then
    skipped "Claude Code" "already configured"
  elif claude mcp add --transport http --scope user "$MCP_NAME" "$MCP_URL" >/dev/null 2>&1; then
    configured "Claude Code" "run /mcp, pick brioi, and click Authenticate"
  else
    failed "Claude Code" "run: claude mcp add --transport http --scope user $MCP_NAME $MCP_URL"
  fi
}

setup_codex() {
  has codex || return 0
  local config="${CODEX_HOME:-$HOME/.codex}/config.toml"
  if grep -qE "^\[mcp_servers\.${MCP_NAME}\]" "$config" 2>/dev/null; then
    skipped "Codex CLI" "already configured ($(pretty_path "$config"))"
    return 0
  fi
  mkdir -p "$(dirname "$config")"
  [[ -f "$config" && ! -f "${config}.brioi.bak" ]] && cp "$config" "${config}.brioi.bak"
  printf '\n[mcp_servers.%s]\nurl = "%s"\n' "$MCP_NAME" "$MCP_URL" >>"$config"
  configured "Codex CLI" "run: codex mcp login $MCP_NAME" "$(pretty_path "$config")"
}

setup_cursor() {
  [[ -d "$HOME/.cursor" ]] || has cursor || has cursor-agent || return 0
  setup_json_client "Cursor" "$HOME/.cursor/mcp.json" "mcpServers" \
    "{\"url\":\"$MCP_URL\"}" \
    "open Cursor Settings -> MCP and click Connect on brioi"
}

setup_windsurf() {
  if [[ -d "$HOME/.codeium/windsurf" ]]; then
    setup_json_client "Windsurf" "$HOME/.codeium/windsurf/mcp_config.json" "mcpServers" \
      "{\"serverUrl\":\"$MCP_URL\"}" \
      "reload Windsurf and authorize brioi when prompted"
  fi
}

setup_opencode() {
  local dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  [[ -d "$dir" ]] || has opencode || return 0
  setup_json_client "OpenCode" "$dir/opencode.json" "mcp" \
    "{\"type\":\"remote\",\"url\":\"$MCP_URL\",\"enabled\":true}" \
    "run: opencode mcp auth $MCP_NAME"
}

setup_vscode() {
  local cfg=""
  if [[ "$(uname -s)" == Darwin && -d "$HOME/Library/Application Support/Code/User" ]]; then
    cfg="$HOME/Library/Application Support/Code/User/mcp.json"
  elif [[ -d "${XDG_CONFIG_HOME:-$HOME/.config}/Code/User" ]]; then
    cfg="${XDG_CONFIG_HOME:-$HOME/.config}/Code/User/mcp.json"
  fi
  [[ -n "$cfg" ]] || return 0
  setup_json_client "VS Code" "$cfg" "servers" \
    "{\"type\":\"http\",\"url\":\"$MCP_URL\"}" \
    "open VS Code Command Palette -> MCP: List Servers -> brioi -> Authenticate"
}

info "Configuring Brioi MCP ($MCP_URL)"
setup_claude_code
setup_codex
setup_cursor
setup_vscode
setup_windsurf
setup_opencode

echo ""
if (( ${#CONFIGURED[@]} > 0 )); then
  info "Next steps (approve browser OAuth sign-in — creates a spend-capped MCP key):"
  for step in "${NEXT_STEPS[@]}"; do
    printf '  • %s\n' "$step"
  done
elif (( ${#FAILED[@]} == 0 )); then
  info "No new agents needed changes. Docs & manual setup: $DOCS_URL"
fi
