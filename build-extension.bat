@echo off
rem Build and verify the Vectra VS Code extension from any working directory.
setlocal
set "EXTENSION_DIR=%~dp0apps\vscode-extension"

where node >nul 2>nul || (echo Error: Node.js is not installed or not on PATH. & exit /b 1)
where npm >nul 2>nul || (echo Error: npm is not installed or not on PATH. & exit /b 1)

echo Testing Vectra extension...
call npm test --prefix "%EXTENSION_DIR%"
if errorlevel 1 exit /b %errorlevel%

echo Building Vectra extension bundle...
call npm run bundle --prefix "%EXTENSION_DIR%"
if errorlevel 1 exit /b %errorlevel%

echo Done. Extension bundle: %EXTENSION_DIR%\dist\extension.js
endlocal
