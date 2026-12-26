# Windows PowerShell 5.1 / PowerShell 7. No installation or downloads.
param(
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [string]$RuntimeRoot = (Join-Path $PSScriptRoot 'runtime')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $root
$studio = Join-Path $repo 'fit-route-studio'
$source = [IO.File]::ReadAllText((Join-Path $root 'keep_tool.py'))
if ($source -notmatch '(?m)^APP_VERSION = "(\d+\.\d+\.\d+)"') { throw 'Missing APP_VERSION' }
if (!$Version) { $Version = $Matches[1] }
if ($Version -ne $Matches[1]) { throw "Version must match keep_tool.py ($($Matches[1]))" }
$RuntimeRoot = (Get-Item -LiteralPath $RuntimeRoot -ErrorAction Stop).FullName
$py = Join-Path $RuntimeRoot 'py'
$node = Join-Path $RuntimeRoot 'app\node'
$utf8 = [Text.UTF8Encoding]::new($true)
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (!(Test-Path -LiteralPath $csc)) { throw 'Missing .NET Framework csc.exe' }

# Build directly into a fresh archive. Never stage from previously generated files.
$stem = Join-Path $PSScriptRoot ([Guid]::NewGuid().ToString('N'))
$temporaryZip = $stem + '.zip'
$temporarySource = $stem + '.cs'
$temporaryExe = $stem + '.exe'
$archive = Join-Path $PSScriptRoot 'payload.zip'
$installer = Join-Path $PSScriptRoot "KeepToolbox-Setup-$Version.exe"
$paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

function Assert-SourceFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Not a regular file: $Path"
    }
}

function Add-PayloadFile([string]$Name, [string]$Path, [byte[]]$Bytes) {
    $Name = $Name.Replace('\','/')
    if ($Name -match '(^|/)(\.{1,2}|data|__pycache__|\.env[^/]*|(?:keep_)?token[^/]*\.txt|accounts\.json|presets\.json|.*\.log.*|.*\.fit|.*\.pyc)(/|$)' -or
        $Name -match '[\r\n:"]|^/' -or !$paths.Add($Name)) {
        throw "Forbidden or duplicate file: $Name"
    }
    if ($Path) {
        Assert-SourceFile $Path
        $Bytes = [IO.File]::ReadAllBytes($Path)
    }
    if ($Name -notmatch '\.(exe|dll|pyd|png|ico|zip)$') {
        $encoding = [Text.Encoding]::UTF8
        if ($Name.EndsWith('.vbs')) { $encoding = [Text.Encoding]::Unicode }
        if ($encoding.GetString($Bytes) -cmatch 'eyJ[A-Za-z0-9_-]{20,}') {
            throw "Possible token in $Name"
        }
    }
    $entry = $zip.CreateEntry($Name, [IO.Compression.CompressionLevel]::Optimal)
    $out = $entry.Open()
    try { $out.Write($Bytes, 0, $Bytes.Length) } finally { $out.Dispose() }
}

function Add-PayloadTree([string]$Base, [string]$Prefix, [string]$Allowed) {
    $folder = Get-Item -LiteralPath $Base -Force
    if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked directory: $Base" }
    foreach ($file in Get-ChildItem -LiteralPath $Base -Force) {
        if ($file.Name -in @('data','out','.git','__pycache__','node_modules','.github','test','tests')) { continue }
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked path: $($file.Name)" }
        $name = "$Prefix/$($file.Name)"
        if ($file.PSIsContainer) {
            if ($name -like 'py/Lib/site-packages/*' -and $name -notlike 'py/Lib/site-packages/fitdecode*') { continue }
            Add-PayloadTree $file.FullName $name $Allowed
        } elseif ($file.Name -match $Allowed) {
            Add-PayloadFile $name $file.FullName
        }
    }
}

function Add-Script([string]$Name, [string]$Text, [Text.Encoding]$Encoding) {
    $text = $Text -replace '\r?\n', [Environment]::NewLine
    Add-PayloadFile $Name '' ($Encoding.GetPreamble() + $Encoding.GetBytes($text))
}

function Publish-Artifact([string]$Source, [string]$Destination) {
    if ([IO.File]::Exists($Destination)) {
        Assert-SourceFile $Destination
        [IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
        [IO.File]::Move($Source, $Destination)
    }
}

try {
    $zip = [IO.Compression.ZipFile]::Open($temporaryZip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in @('keep_tool.py','keep_import.py','records.py','workout.py','records.js',
                'keep.ico','LICENSE','default-presets.json')) {
            Add-PayloadFile "app/$file" (Join-Path $root $file)
        }
        foreach ($file in @('index.html','app.css','app.js','tools.js')) {
            Add-PayloadFile "app/ui/$file" (Join-Path $root "ui\$file")
        }
        foreach ($file in @('package.json','LICENSE','THIRD_PARTY_NOTICES.md')) {
            Add-PayloadFile "app/fit-route-studio/$file" (Join-Path $studio $file)
        }
        foreach ($dir in @('public','src','assets')) {
            Add-PayloadTree (Join-Path $studio $dir) "app/fit-route-studio/$dir" '\.(html|js|css|ico|png|svg|woff2)$'
        }
        foreach ($file in @('node.exe','LICENSE.txt')) {
            Add-PayloadFile "app/node/$file" (Join-Path $node $file)
        }
        # RuntimeRoot may be an installation. Only its runtime subtrees are used.
        foreach ($file in Get-ChildItem -LiteralPath $py -File) {
            if ($file.Name -match '^(pythonw?\.exe|python3\d*\.dll|python312\.(zip|_pth)|vcruntime140(_1)?\.dll|LICENSE\.txt)$') {
                Add-PayloadFile "py/$($file.Name)" $file.FullName
            }
        }
        Add-PayloadTree (Join-Path $py 'Lib') 'py/Lib' '\.(py|pyd|dll)$'
        if (Test-Path -LiteralPath (Join-Path $py 'DLLs')) {
            Add-PayloadTree (Join-Path $py 'DLLs') 'py/DLLs' '\.(pyd|dll)$'
        }
        foreach ($file in @('使用说明.txt','第三方组件声明.txt')) {
            Add-PayloadFile $file (Join-Path $repo "docs\$file")
        }
        Add-PayloadFile 'LICENSE.txt' (Join-Path $repo 'LICENSE')
        Add-Script '启动.vbs' ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'launch.vbs'))) ([Text.Encoding]::Unicode)
        Add-Script '卸载.vbs' ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'uninstall.vbs'))) ([Text.Encoding]::Unicode)
        foreach ($required in @('py/python.exe','py/pythonw.exe','py/python312.dll','py/LICENSE.txt',
             'py/Lib/site-packages/fitdecode/__init__.py','app/ui/index.html','app/ui/app.css','app/ui/app.js',
             'app/ui/tools.js',
             'app/fit-route-studio/src/server.js','app/fit-route-studio/public/profile-editor.js',
             'app/fit-route-studio/public/profile-editor.css')) {
            if (!$paths.Contains($required)) { throw "Missing from payload: $required" }
        }
        $uninstaller = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'uninstall.ps1'))
        $manifest = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($paths -join "|")))
        Add-Script '卸载.ps1' ($uninstaller.Replace('__PACKAGED_FILES__', $manifest)) $utf8
    } finally { $zip.Dispose() }

    $template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'installer.cs'))
    [IO.File]::WriteAllText($temporarySource, $template.Replace('__APP_VERSION__', $Version), $utf8)
    $cscArgs = @(
        '/nologo', '/target:winexe', '/platform:anycpu', '/codepage:65001',
        "/win32icon:$root\keep.ico", "/resource:$temporaryZip,payload.zip", "/out:$temporaryExe",
        '/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll',
        '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.dll','/r:System.Management.dll',
        $temporarySource
    )
    & $csc @cscArgs
    if ($LASTEXITCODE -ne 0) { throw 'csc failed' }
    if ([Diagnostics.FileVersionInfo]::GetVersionInfo($temporaryExe).FileVersion -ne "$Version.0") {
        throw 'Installer version mismatch'
    }
    Publish-Artifact $temporaryZip $archive
    Publish-Artifact $temporaryExe $installer
    Write-Host "Clean payload with $($paths.Count) files. Installer: $installer"
} finally {
    foreach ($file in @($temporarySource, $temporaryZip, $temporaryExe)) {
        if ([IO.File]::Exists($file)) { Remove-Item -LiteralPath $file -Force }
    }
}
