@echo off
setlocal
chcp 65001 >nul
node "%~dp0safe-start-launcher.mjs" "%~dp0safe-start.local.json"
if errorlevel 1 pause
