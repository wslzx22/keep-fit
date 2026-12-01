' Keep toolbox silent launcher (no hardcoded user paths).
' Picks the first pythonw/python that exists, in this order:
'   1) %HERE%py\pythonw.exe      (installer layout: py\ next to app\)
'   2) %HERE%..\py\pythonw.exe
'   3) %HERE%runtime\pythonw.exe (source-repo layout)
'   4) pythonw.exe / python.exe on PATH
' Starts the local web UI (127.0.0.1:8791) hidden; the server opens the browser.
Option Explicit

Dim sh, fso, here, cands, i, py, pyw, cmd

Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)

cands = Array( _
  here & "\py\pythonw.exe", _
  here & "\..\py\pythonw.exe", _
  here & "\runtime\pythonw.exe", _
  here & "\runtime\python.exe", _
  here & "\py\python.exe" )

py = ""
For i = 0 To UBound(cands)
  If fso.FileExists(cands(i)) Then
    py = cands(i)
    Exit For
  End If
Next

If py = "" Then
  py = FindOnPath("pythonw.exe")
  If py = "" Then py = FindOnPath("python.exe")
End If

If py = "" Then
  MsgBox "没找到 Python 运行时。" & vbCrLf & vbCrLf & _
         "如果你是从源码运行，请先安装 Python 3.10+ 并加入 PATH；" & vbCrLf & _
         "如果是安装版，请用开始菜单里的「Keep 工具箱」重新安装。", 16, "Keep Toolbox"
  WScript.Quit 1
End If

If Not fso.FileExists(here & "\keep_tool.py") Then
  MsgBox "当前目录下找不到 keep_tool.py：" & vbCrLf & here, 16, "Keep Toolbox"
  WScript.Quit 1
End If

sh.CurrentDirectory = here
cmd = """" & py & """ """ & here & "\keep_tool.py"""
' 0 = hidden window, False = do not wait
sh.Run cmd, 0, False

' 在 PATH 里找可执行文件（不写死任何本机路径）
Function FindOnPath(exeName)
  Dim p, parts, j
  p = sh.ExpandEnvironmentStrings("%PATH%")
  parts = Split(p, ";")
  For j = 0 To UBound(parts)
    If Len(parts(j)) > 0 Then
      If fso.FileExists(parts(j) & "\" & exeName) Then
        FindOnPath = parts(j) & "\" & exeName
        Exit Function
      End If
    End If
  Next
  FindOnPath = ""
End Function
