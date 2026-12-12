@echo off
REM Registra a tarefa "IPMI-FanController" para rodar no LOGON (oculto, maxima prioridade).
REM O deploy fica em D:\ipmi-fan-controller (o repositorio e E:\Cloud\Git\ipmi-fan-controller).
schtasks /create /tn "IPMI-FanController" /tr "\"C:\Windows\System32\wscript.exe\" \"D:\ipmi-fan-controller\run_hidden.vbs\"" /sc onlogon /rl highest /f
REM Sem este passo a tarefa herda o limite padrao de 72h do Task Scheduler e e ENCERRADA
REM 3 dias apos o logon (causa do outage de 2026-12-12). Remove o limite e permite rodar em bateria.
powershell -NoProfile -Command "$s=(Get-ScheduledTask -TaskName 'IPMI-FanController').Settings; $s.ExecutionTimeLimit='PT0S'; $s.DisallowStartIfOnBatteries=$false; Set-ScheduledTask -TaskName 'IPMI-FanController' -Settings $s | Out-Null"
echo.
echo Tarefa criada. Verifique com:  schtasks /query /tn "IPMI-FanController"
pause
