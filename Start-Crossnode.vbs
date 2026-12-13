Option Explicit
Dim shell, files, root, app, pending, hostEntry, closingMarker, assets, startedMs
startedMs = CLng(CDbl(Timer) * 1000)
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
root = files.GetParentFolderName(WScript.ScriptFullName)
app = files.BuildPath(root, "dist\native\crossnode-desktop.exe")
pending = files.BuildPath(root, "dist\native\crossnode-desktop.pending.exe")
hostEntry = files.BuildPath(root, "dist\native\workbench-host.mjs")
closingMarker = files.BuildPath(root, ".crossnode\desktop-closing.json")
assets = files.BuildPath(root, "dist\workbench")
' The native instance guard owns activation and close handoff. A file left by
' a crashed process is never a reason to hold an ordinary launch.
If Not ApplyDesktopUpdate(app, pending) Then
  MsgBox "Close Crossnode completely, then open this shortcut again to finish the update.", 48, "Crossnode"
  WScript.Quit 1
End If
If Not files.FileExists(app) Then
  MsgBox "Crossnode desktop executable was not found: " & app, 16, "Crossnode"
  WScript.Quit 1
End If
If Not files.FileExists(hostEntry) Then
  MsgBox "The current Crossnode host bundle was not found: " & hostEntry, 16, "Crossnode"
  WScript.Quit 1
End If
If Not files.FileExists(files.BuildPath(assets, "index.html")) Then
  MsgBox "The current Crossnode frontend build was not found: " & assets, 16, "Crossnode"
  WScript.Quit 1
End If
shell.CurrentDirectory = root
shell.Environment("PROCESS")("CROSSNODE_WORKBENCH_ASSETS") = assets
shell.Run Chr(34) & app & Chr(34) & " --shortcut-start-ms " & CStr(startedMs), 1, False

' The native window handles ordinary relaunches. Only a staged binary which
' cannot replace the running file needs to wait here. A stale PID is no lock.
Function IsExitingBinary(appPath)
  Dim stream, pattern, matches, owner, marker
  IsExitingBinary = False
  If Not files.FileExists(closingMarker) Then Exit Function
  On Error Resume Next
  Set marker = files.GetFile(closingMarker)
  If Err.Number <> 0 Then Exit Function
  If Abs(DateDiff("s", Now, marker.DateLastModified)) > 25 Then Exit Function
  Set stream = marker.OpenAsTextStream(1)
  If Err.Number <> 0 Then Exit Function
  Set pattern = New RegExp
  pattern.Pattern = """pid""\s*:\s*([0-9]{1,10})\s*[,}]"
  Set matches = pattern.Execute(stream.Read(1024))
  stream.Close
  If Err.Number <> 0 Or matches.Count <> 1 Then Exit Function
  Set owner = GetObject("winmgmts:root\cimv2:Win32_Process.Handle='" & matches(0).SubMatches(0) & "'")
  If Err.Number <> 0 Then Exit Function
  If StrComp(owner.ExecutablePath, appPath, vbTextCompare) = 0 Then IsExitingBinary = True
End Function

' Promote only a complete local build. Keep the previous binary on failure.
Function ApplyDesktopUpdate(appPath, pendingPath)
  Dim previous, hadApp, moveError, attempt, exiting
  ApplyDesktopUpdate = True
  If Not files.FileExists(pendingPath) Then Exit Function
  previous = appPath & ".previous"
  exiting = False
  For attempt = 1 To 100
    If Not files.FileExists(pendingPath) Then Exit Function
    On Error Resume Next
    Err.Clear
    hadApp = files.FileExists(appPath)
    If hadApp And files.FileExists(previous) Then files.DeleteFile previous, True
    If Err.Number = 0 And hadApp Then files.MoveFile appPath, previous
    moveError = Err.Number
    Err.Clear
    If moveError = 0 Then
      files.MoveFile pendingPath, appPath
      If Err.Number = 0 Then Exit Function
      Err.Clear
      If hadApp And Not files.FileExists(appPath) Then
        files.MoveFile previous, appPath
        If Err.Number <> 0 Then
          ApplyDesktopUpdate = False
          Exit Function
        End If
      End If
    End If
    On Error GoTo 0
    If moveError = 70 And files.FileExists(appPath) Then
      If attempt = 1 Then exiting = IsExitingBinary(appPath)
      ' Keep the update staged while the existing instance can be activated.
      If Not exiting Or attempt = 100 Then Exit Function
    ElseIf attempt >= 10 Then
      ApplyDesktopUpdate = False
      Exit Function
    End If
    WScript.Sleep 150
  Next
End Function
