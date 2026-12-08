' Inicia o controlador unificado (controle total + web UI) sem janela - usado no logon.
' Roda o DEPLOY em D:\ipmi-fan-controller via supervisor (D:\Ops\lib\supervise.ps1),
' entao parar a tarefa encerra o node de verdade.
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""D:\Ops\lib\supervise.ps1"" -Alvo ipmi", 0, True
