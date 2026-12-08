@echo off
REM Registra a tarefa "IPMI-FanController" para rodar no LOGON (oculto, maxima prioridade).
REM O deploy fica em D:\ipmi-fan-controller (o repositorio e E:\Cloud\Git\ipmi-fan-controller).
schtasks /create /tn "IPMI-FanController" /tr "\"C:\Windows\System32\wscript.exe\" \"D:\ipmi-fan-controller\run_hidden.vbs\"" /sc onlogon /rl highest /f
echo.
echo Tarefa criada. Verifique com:  schtasks /query /tn "IPMI-FanController"
pause
