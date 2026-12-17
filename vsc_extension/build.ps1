[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$extDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $extDir
try {
    $manifest = Get-Content (Join-Path $extDir 'package.json') -Raw | ConvertFrom-Json
    $vsixPath = Join-Path $extDir "$($manifest.name)-$($manifest.version).vsix"

    if (-not (Test-Path (Join-Path $extDir 'node_modules'))) {
        Write-Host 'Installing dependencies...'
        npm install
        if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }
    }

    if (-not $SkipTests) {
        Write-Host 'Running parser tests...'
        npm test
        if ($LASTEXITCODE -ne 0) { throw 'Tests failed.' }
    }

    Write-Host 'Bundling extension...'
    npm run bundle
    if ($LASTEXITCODE -ne 0) { throw 'Bundle failed.' }

    if (Test-Path $vsixPath) { Remove-Item $vsixPath -Force }
    Write-Host 'Packaging VSIX...'
    npx --yes '@vscode/vsce' package --allow-missing-repository
    if ($LASTEXITCODE -ne 0) { throw 'VSIX packaging failed.' }
    if (-not (Test-Path $vsixPath)) { throw "VSIX not found at $vsixPath" }
    Write-Host "Created: $vsixPath"

    if ($Install) {
        $code = (Get-Command code.cmd, code.exe, code -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $code) { throw 'VS Code CLI (code) not found on PATH.' }
        Write-Host "Installing $($manifest.displayName) $($manifest.version) into VS Code..."
        # Suppress the DEP0169 url.parse() deprecation warning from VS Code's CLI.
        $output = & $code --install-extension $vsixPath --force 2>&1 | Where-Object { $_ -notmatch 'DEP0169' }
        if ($LASTEXITCODE -ne 0) { throw 'VS Code extension install failed.' }
        Write-Host 'Installed. Reload VS Code windows to activate the extension.'
    } else {
        Write-Host 'Skipped install. Re-run with -Install to install into local VS Code.'
    }
} finally {
    Pop-Location
}