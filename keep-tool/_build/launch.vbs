Option Explicit
Dim shell, fs, root, py, app, data
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
root = fs.GetParentFolderName(WScript.ScriptFullName)
py = root & "\py\pythonw.exe"
app = root & "\app\keep_tool.py"
data = root & "\data"
If Not (fs.FileExists(py) And fs.FileExists(app)) Then
  MsgBox "缺少程序文件，请重新安装 Keep 工具箱。", 48, "Keep 工具箱"
  WScript.Quit 1
End If
If Not fs.FolderExists(data) Then fs.CreateFolder data
shell.Environment("Process")("KEEP_TOOL_DATA") = data
shell.Environment("Process")("PYTHONDONTWRITEBYTECODE") = "1"
shell.CurrentDirectory = root
shell.Run """" & py & """ """ & app & """", 0, False
