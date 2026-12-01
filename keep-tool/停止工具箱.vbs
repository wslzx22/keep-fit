' Keep toolbox - stop the local server.
Option Explicit
Dim http
On Error Resume Next
Set http = CreateObject("MSXML2.XMLHTTP")
http.Open "GET", "http://127.0.0.1:8791/shutdown", False
http.Send
