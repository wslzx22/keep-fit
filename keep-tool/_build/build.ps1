# Rebuild the payload and compile the installer (Keep toolbox + Fit Route Studio).
#
#   powershell -ExecutionPolicy Bypass -File _build\build.ps1
#   powershell -ExecutionPolicy Bypass -File _build\build.ps1 -Version 1.2.0
#
# Output: _build\KeepToolbox-Setup-<version>.exe
#
# Notes
#   * payload\app\node\node.exe is the bundled Node runtime (needed by the
#   * Anything under keep-tool\data (tokens, accounts) must never be packaged.
#   * This file is intentionally ASCII-only: Windows PowerShell 5.1 reads .ps1

param(
    [string]$Version = "1.2.0"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)   # keep-tool
$build = Join-Path $root "_build"
$app = Join-Path $build "payload\app"
$studioSrc = Join-Path (Split-Path -Parent $root) "fit-route-studio"

Write-Host "keep-tool : $root"
Write-Host "studio    : $studioSrc"

if (-not (Test-Path (Join-Path $studioSrc "src\server.js"))) {
    throw "route studio source not found: $studioSrc"
}

# 1) application files -- purge stale payload first (keep the bundled node.exe)
New-Item -ItemType Directory -Force -Path $app | Out-Null
Get-ChildItem $app -Force | Where-Object { $_.Name -ne "node" } | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force
}
Copy-Item (Join-Path $root "keep_tool.py")   $app -Force
Copy-Item (Join-Path $root "keep_import.py") $app -Force
Copy-Item (Join-Path $root "keep.ico")       $app -Force
Copy-Item (Join-Path $root "LICENSE")        $app -Force

# 2) route studio (drop local data, artifacts, temp files)
$studioDst = Join-Path $app "fit-route-studio"
if (Test-Path $studioDst) { Remove-Item $studioDst -Recurse -Force }
robocopy $studioSrc $studioDst /E /NFL /NDL /NJH /NJS /NP `
    /XD "data" ".git" "node_modules" "out" "_build" ".github" `
    /XF "_*" "*.log" "*.fit" | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed, exit $LASTEXITCODE" }
$global:LASTEXITCODE = 0

# 3) refuse to ship credentials, logs or artwork that is not source
$patterns = @("token.txt", "accounts.json", "requests.log", "_preview.*", ".env", "_pay*.jpg", "*.fit")
foreach ($p in $patterns) {
    $hit = Get-ChildItem $app -Recurse -Filter $p -File -ErrorAction SilentlyContinue
    if ($hit) { throw "payload would contain an unexpected file: $($hit.FullName -join ', ')" }
}

# 4) refuse to ship any JWT
$jwt = Get-ChildItem $app -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -lt 8MB } |
    Where-Object {
        $t = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
        $t -match "eyJ[A-Za-z0-9_\-]{20,}"
    }
if ($jwt) { throw "payload would contain a JWT: $($jwt.FullName -join ', ')" }
Write-Host "payload clean: no token / accounts / log / JWT"

# 5) zip
$zip = Join-Path $build "payload.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $build "payload\*") -DestinationPath $zip -CompressionLevel Optimal
Write-Host ("payload.zip : {0:N1} MB" -f ((Get-Item $zip).Length / 1MB))

# 6) compile the installer with the inbox csc.exe (works offline)
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if (-not (Test-Path $csc)) { throw "csc.exe not found" }

$exe = Join-Path $build ("KeepToolbox-Setup-{0}.exe" -f $Version)
$icon = Join-Path $app "keep.ico"
$cscArgs = @(
    "/nologo", "/target:winexe", "/platform:anycpu", "/codepage:65001",
    "/win32icon:$icon",
    "/resource:$zip,payload.zip",
    "/out:$exe",
    "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll",
    "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.dll",
    (Join-Path $build "installer.cs")
)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "csc failed" }

# 7) Clear the low mandatory-integrity label (build-machine specific).
#    This workspace tree carries a "Low Mandatory Level" ACL label and every file created
#    inside it inherits it. An exe with that label starts with a Low integrity token, so it
#    cannot write to the desktop / documents / %LOCALAPPDATA%, and the install fails with
#    "access to the path ... is denied" (usually on donate_qr.png). Custom install paths fail
#    the same way. Setting the exe to Medium fixes both.
try {
    & icacls $exe /setintegritylevel Medium | Out-Null
    Write-Host "integrity   : Medium (low label cleared)"
} catch {
    Write-Warning ("could not set integrity level: " + $_)
}

Write-Host ("installer   : {0} ({1:N1} MB)" -f $exe, ((Get-Item $exe).Length / 1MB))
