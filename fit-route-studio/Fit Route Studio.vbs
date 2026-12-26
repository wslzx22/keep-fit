' Fit Route Studio - silent launcher for the desktop shortcut.
' Reuses a server that is already running (port 3000..3010), otherwise starts
' one hidden and lets the server open the browser itself.
' Keep this file ASCII-only: wscript reads it as ANSI.

Option Explicit

Dim sh, fso, here, port, found, http
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)

found = ""
For port = 3000 To 3010
  On Error Resume Next
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.Open "GET", "http://127.0.0.1:" & port & "/api/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      If InStr(http.ResponseText, """app"":""fit-route-studio""") > 0 And InStr(http.ResponseText, """profileVersion"":1") > 0 Then
        found = "http://127.0.0.1:" & port & "/"
      End If
    End If
  End If
  Err.Clear
  On Error GoTo 0
  If found <> "" Then Exit For
Next

If found <> "" Then
  CreateObject("Shell.Application").ShellExecute found
  WScript.Quit 0
End If

If sh.Run("cmd /c where node >nul 2>nul", 0, True) <> 0 Then
  MsgBox "Node.js 20+ is required." & vbCrLf & _
         "Install it from https://nodejs.org/ and run this shortcut again.", _
         16, "Fit Route Studio"
  WScript.Quit 1
End If

sh.CurrentDirectory = here
sh.Run "cmd /c cd /d """ & here & """ && node src\server.js --open", 0, False
