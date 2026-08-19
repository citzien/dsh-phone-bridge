' dsh-phone-bridge: hidden autostart with crash-restart loop.
' Launched by Windows Startup folder (runs at user logon).
Set sh = CreateObject("Wscript.Shell")
sh.CurrentDirectory = "D:\dsh\dsh-phone-bridge"
Do
  sh.Run """D:\codex huanjing\node.exe"" ""D:\dsh\dsh-phone-bridge\bridge.mjs""", 0, True
  WScript.Sleep 5000
Loop
