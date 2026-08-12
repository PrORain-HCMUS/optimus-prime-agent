@echo off
REM Windows launcher for Prime Agent (runs from local source build).
REM Usage: prime-agent-win.cmd [options] [message...]
setlocal
set "SCRIPT_DIR=%~dp0"
set "BUNDLE=%SCRIPT_DIR%packages\coding-agent\dist\bundle\cli.js"
if exist "%BUNDLE%" (
  node "%BUNDLE%" %*
) else (
  "%SCRIPT_DIR%node_modules\.bin\tsx.cmd" "%SCRIPT_DIR%packages\coding-agent\src\cli.ts" %*
)
endlocal
