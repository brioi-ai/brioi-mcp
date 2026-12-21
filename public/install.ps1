# Adds the hosted Brioi MCP server (https://mcp.brioi.com/mcp) to supported coding agents on Windows.
#
#   irm https://mcp.brioi.com/install.ps1 | iex
#
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "Run this installer in PowerShell 7 or newer (pwsh)." }
$ErrorActionPreference = "Stop"
$McpName = "brioi"
$McpUrl = "https://mcp.brioi.com/mcp"
$DocsUrl = "https://brioi.com/mcp/"

Write-Host "==> Configuring Brioi MCP ($McpUrl)" -ForegroundColor Cyan

function Merge-JsonMcp {
  param([string]$Label, [string]$Path, [string]$Parent, [hashtable]$Entry, [string]$Next)
  $dir = Split-Path -Parent $Path
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $obj = @{}
  if (Test-Path $Path) {
    $raw = Get-Content -Raw -Path $Path
    if (-not [string]::IsNullOrWhiteSpace($raw)) {
      $obj = $raw | ConvertFrom-Json -AsHashtable
    }
    if (-not (Test-Path "$Path.brioi.bak")) { Copy-Item $Path "$Path.brioi.bak" }
  }
  if (-not $obj.ContainsKey($Parent) -or $null -eq $obj[$Parent]) { $obj[$Parent] = @{} }
  if ($obj[$Parent].ContainsKey($McpName)) {
    Write-Host "  - $Label already configured ($Path)" -ForegroundColor DarkGray
    return
  }
  $obj[$Parent][$McpName] = $Entry
  ($obj | ConvertTo-Json -Depth 100 -WarningAction Stop) | Set-Content -Path $Path -Encoding UTF8
  Write-Host "  + $Label configured ($Path)" -ForegroundColor Green
  Write-Host "    Next: $Next" -ForegroundColor Gray
}

if (Get-Command claude -ErrorAction SilentlyContinue) {
  try {
    & claude mcp get $McpName *> $null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "  - Claude Code already configured" -ForegroundColor DarkGray
    } else {
      & claude mcp add --transport http --scope user $McpName $McpUrl *> $null
      if ($LASTEXITCODE -ne 0) { throw "Claude Code setup failed" }
      Write-Host "  + Claude Code configured (run /mcp -> brioi -> Authenticate)" -ForegroundColor Green
    }
  } catch {
    throw "Claude Code: run 'claude mcp add --transport http --scope user $McpName $McpUrl'"
  }
}

if (Get-Command codex -ErrorAction SilentlyContinue) {
  $codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME ".codex" }
  $codexCfg = Join-Path $codexDir "config.toml"
  if (-not (Test-Path $codexDir)) { New-Item -ItemType Directory -Force -Path $codexDir | Out-Null }
  & codex mcp get $McpName *> $null
  if ($LASTEXITCODE -eq 0) {
    Write-Host "  - Codex CLI already configured ($codexCfg)"
  } else {
    $oldHome = $env:CODEX_HOME
    $stage = Join-Path $codexDir ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
      $env:CODEX_HOME = $stage
      $candidate = Join-Path $stage "config.toml"
      if (Test-Path $codexCfg) { Copy-Item $codexCfg $candidate }
      Add-Content -Path $candidate -Value "`n[mcp_servers.$McpName]`nurl = `"$McpUrl`"`ntool_timeout_sec = 300`n"
      & codex mcp get $McpName *> $null
      if ($LASTEXITCODE -ne 0) { throw "Cannot validate TOML. Original unchanged." }
      if ((Test-Path $codexCfg) -and (-not (Test-Path "$codexCfg.brioi.bak"))) { Copy-Item $codexCfg "$codexCfg.brioi.bak" }
      Move-Item -Force $candidate $codexCfg
      Write-Host "  + Codex CLI configured (run: codex mcp login $McpName)"
    } finally {
      $env:CODEX_HOME = $oldHome
      Remove-Item -Recurse -Force $stage
    }
  }
}

if ((Test-Path (Join-Path $HOME ".cursor")) -or (Get-Command cursor -ErrorAction SilentlyContinue)) {
  Merge-JsonMcp "Cursor" (Join-Path $HOME ".cursor\mcp.json") "mcpServers" @{ url = $McpUrl } "Open Cursor Settings -> MCP -> Connect brioi"
}

$vsCodeDir = Join-Path $env:APPDATA "Code\User"
if (Test-Path $vsCodeDir) {
  Merge-JsonMcp "VS Code" (Join-Path $vsCodeDir "mcp.json") "servers" @{ type = "http"; url = $McpUrl } "Command Palette -> MCP: List Servers -> brioi -> Authenticate"
}

Write-Host "`nDocs & manual setup: $DocsUrl" -ForegroundColor Cyan
