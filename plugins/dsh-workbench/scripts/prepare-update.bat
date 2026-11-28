@echo off
setlocal
chcp 65001 >nul
node "%~dp0safe-start-launcher.mjs" --prepare-next "%~dp0safe-start.local.json"
pause
