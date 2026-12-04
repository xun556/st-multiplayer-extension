param(
    [int] $Port = 8787,
    [string] $BindAddress = '0.0.0.0',
    [string] $DataDirectory,
    [string[]] $AllowedOrigin = @()
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not $DataDirectory) {
    $DataDirectory = if (Test-Path -LiteralPath 'D:\AppData') { 'D:\AppData\st-multiplayer' } else { Join-Path $ProjectRoot 'data' }
}
if ($Port -lt 1 -or $Port -gt 65535) { throw 'Port must be between 1 and 65535.' }
$NodeMajor = [int] ((& node --version).TrimStart('v').Split('.')[0])
if ($NodeMajor -lt 24) { throw 'Install Node.js 24 or later.' }

Push-Location -LiteralPath $ProjectRoot
try {
    if (-not (Test-Path -LiteralPath 'node_modules')) {
        & pnpm install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    & pnpm build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $env:STMP_HOST = $BindAddress
    $env:STMP_PORT = [string] $Port
    $env:STMP_DB_PATH = Join-Path ([IO.Path]::GetFullPath($DataDirectory)) 'rooms.db'
    $env:STMP_ALLOWED_ORIGINS = $AllowedOrigin -join ','
    & node packages/room-server/dist/cli.js
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
