param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)
$ErrorActionPreference = 'Stop'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error 'Node.js 20 or newer is required. Install Node.js, then run this script again.'
  exit 1
}
$server = Join-Path $PSScriptRoot 'server.mjs'
& $node.Source $server @Rest
exit $LASTEXITCODE
