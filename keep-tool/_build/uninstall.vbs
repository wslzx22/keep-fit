Option Explicit
Dim shell, fs, root, engine, result
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
root = fs.GetParentFolderName(WScript.ScriptFullName)
If MsgBox("卸载 Keep 工具箱？" & vbCrLf & "账号和预设会保留在 data 文件夹中。", 4 + 48, "Keep 工具箱") <> 6 Then WScript.Quit 0
engine = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")
result = shell.Run("""" & engine & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & root & "\卸载.ps1""", 0, True)
If result <> 0 Then
  MsgBox "无法确认安装目录，或有文件被占用。请关闭工具箱后重试。", 48, "Keep 工具箱"
Else
  MsgBox "卸载完成。账号和预设已保留在 " & root & "\data。", 64, "Keep 工具箱"
End If
WScript.Quit result
