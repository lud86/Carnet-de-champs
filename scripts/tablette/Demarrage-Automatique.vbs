Set objShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
strScriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
objShell.Run """" & strScriptDir & "\Lancer-Carnet-de-Champs.bat""", 0, False
