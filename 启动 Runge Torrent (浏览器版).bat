@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo.
echo   Runge Torrent  -  browser mode
echo   Close this window to stop the service.
echo.
set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
start "" "http://127.0.0.1:7777/"
"%NODE_EXE%" "%~dp0server.js"
pause
