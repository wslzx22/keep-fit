# 只从安装目录运行。打包时将本版本的文件清单嵌入脚本，不扫描用户数据。
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
if ($root -notmatch '^[A-Za-z]:\\.' -or $PSCommandPath -ne "$root\卸载.ps1") {
    throw '未知安装目录'
}
$manifest = '__PACKAGED_FILES__'
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($manifest)).Split('|')
$dirs = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$files = [Collections.Generic.List[string]]::new()

function Assert-NoLink([string]$Path) {
    if ((Test-Path -LiteralPath $Path) -and
        ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "不能操作链接路径 $Path"
    }
}

# 先验证所有文件和每一级父目录。拒绝链接、跨盘、目录穿越和清单外路径。
for ($dir = [IO.DirectoryInfo]::new($root); $dir; $dir = $dir.Parent) {
    Assert-NoLink $dir.FullName
}
foreach ($relative in $paths) {
    if ($relative -notmatch '^(app/|py/|启动\.vbs$|卸载\.vbs$|LICENSE\.txt$|使用说明\.txt$|第三方组件声明\.txt$)' -or
        $relative -match '[:\\]|(^|/)\.{1,2}(/|$)') { throw '文件清单无效' }
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative))
    if (!$full.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { throw '文件不属于安装目录' }
    for ($parent = [IO.Path]::GetDirectoryName($full); $parent -ne $root; $parent = [IO.Path]::GetDirectoryName($parent)) {
        if (!$dirs.Add($parent)) { break }
        Assert-NoLink $parent
    }
    Assert-NoLink $full
    if ([IO.Directory]::Exists($full)) { throw '安装文件已被目录替代' }
    $files.Add($full)
}
foreach ($required in @('app\keep_tool.py', 'py\pythonw.exe', 'app\node\node.exe', '启动.vbs')) {
    if (![IO.File]::Exists("$root\$required")) { throw '无法确认安装目录' }
}

# 只匹配内置解释器正在运行的工具箱入口。不会关掉用户的浏览器。
$services = @{
    "$root\py\python.exe" = @("$root\app\keep_tool.py")
    "$root\py\pythonw.exe" = @("$root\app\keep_tool.py")
    "$root\app\node\node.exe" = @("$root\app\fit-route-studio\src\server.js", 'src\server.js', 'src/server.js')
}
Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe' OR Name='node.exe'" | ForEach-Object {
    $exe = $_.ExecutablePath
    if ($exe -and $services.ContainsKey($exe)) {
        foreach ($script in $services[$exe]) {
            $pattern = '^\s*"?' + [regex]::Escape($exe) + '"?\s+"?' + [regex]::Escape($script) + '"?\s*$'
            if ($_.CommandLine -match $pattern) {
                $process = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
                if ($process -and $process.Path -eq $exe) {
                    Stop-Process -InputObject $process -Force
                    if (!$process.WaitForExit(5000)) { throw '服务仍在运行' }
                }
                break
            }
        }
    }
}

$shell = New-Object -ComObject WScript.Shell
foreach ($folder in @('DesktopDirectory', 'Programs')) {
    $place = [Environment]::GetFolderPath($folder)
    if (!$place) { continue }
    foreach ($name in @('Keep 工具箱', '卸载 Keep 工具箱')) {
        $shortcut = [IO.Path]::Combine($place, "$name.lnk")
        if (![IO.File]::Exists($shortcut)) { continue }
        Assert-NoLink $shortcut
        $link = $shell.CreateShortcut($shortcut)
        if ([IO.Path]::GetFileName($link.TargetPath) -eq 'wscript.exe' -and
            $link.Arguments.Trim('"') -in @("$root\启动.vbs", "$root\卸载.vbs")) {
            [IO.File]::Delete($shortcut)
        }
    }
}
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$value = (Get-ItemProperty -LiteralPath $run -Name KeepToolbox -ErrorAction SilentlyContinue).KeepToolbox
if ($value -and $value.EndsWith('"' + $root + '\启动.vbs"', [StringComparison]::OrdinalIgnoreCase)) {
    Remove-ItemProperty -LiteralPath $run -Name KeepToolbox
}
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\KeepToolbox'
if ((Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).InstallLocation -eq $root -and
    (Get-Item -LiteralPath $key).SubKeyCount -eq 0) {
    Remove-Item -LiteralPath $key
}
foreach ($file in $files) { [IO.File]::Delete($file) }
[IO.File]::Delete($PSCommandPath)
# 非递归删除空目录，保留 data、用户文件及其它版本残留。
foreach ($dir in $dirs | Sort-Object -Property Length -Descending) {
    if ([IO.Directory]::Exists($dir) -and ![IO.Directory]::GetFileSystemEntries($dir).Length) {
        [IO.Directory]::Delete($dir, $false)
    }
}
exit 0
