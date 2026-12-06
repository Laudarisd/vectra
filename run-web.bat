@echo off
rem Build the shared core and run Vectra Web. Stop it with Ctrl+C.
setlocal
set "WEB_DIR=%~dp0apps\web"

where node >nul 2>nul || (echo Error: Node.js is not installed or not on PATH. & exit /b 1)
where npm >nul 2>nul || (echo Error: npm is not installed or not on PATH. & exit /b 1)

echo Starting Vectra Web...
echo Press Ctrl+C to stop the server.
call npm start --prefix "%WEB_DIR%"
set "EXIT_CODE=%errorlevel%"
endlocal & exit /b %EXIT_CODE%
