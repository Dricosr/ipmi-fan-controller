@echo off
REM Inicia o controller.js em JANELA VISIVEL (p/ debug/testes)
cd /d "D:\ipmi-fan-controller"
"C:\Program Files\nodejs\node.exe" controller.js %*
pause
