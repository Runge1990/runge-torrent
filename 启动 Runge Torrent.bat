@echo off
setlocal
cd /d "%~dp0"

set "APP=%~dp0dist\Runge Torrent-win32-x64\Runge Torrent.exe"
if exist "%APP%" (
  start "" "%APP%"
  exit /b 0
)

set "APP=%~dp0node_modules\electron\dist\electron.exe"
if exist "%APP%" (
  start "" "%APP%" "%~dp0."
  exit /b 0
)

echo.
echo   [ERROR] Runge Torrent.exe / electron runtime not found.
echo   Please keep the folder structure as delivered.
echo.
pause
