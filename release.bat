@echo off
rem Release the Vectra VS Code extension from Windows.
rem
rem   1. Edit VERSION and MESSAGE at the top of release.sh.
rem   2. Add a "## <VERSION>" section at the top of apps\vscode-extension\CHANGELOG.md.
rem   3. Run:  release.bat
rem
rem This runs release.sh in Git Bash, so Windows and macOS/Linux share one set
rem of release steps. release.sh tests, packages, commits, and pushes main;
rem GitHub Actions then publishes to the Marketplace and creates the release.
setlocal

rem Git for Windows' bash, not the WSL bash.exe that "where bash" finds first.
set "BASH_EXE=%ProgramFiles%\Git\bin\bash.exe"
if not exist "%BASH_EXE%" set "BASH_EXE=%LocalAppData%\Programs\Git\bin\bash.exe"
if not exist "%BASH_EXE%" for /f "delims=" %%G in ('where git 2^>nul') do if not exist "%BASH_EXE%" set "BASH_EXE=%%~dpG..\bin\bash.exe"
if not exist "%BASH_EXE%" (
  echo Error: Git Bash was not found. Install Git for Windows from https://git-scm.com/download/win
  exit /b 1
)

where node >nul 2>nul || (echo Error: Node.js is not installed or not on PATH. & exit /b 1)

echo This will test, package, commit ALL changes, and PUSH main, which publishes the release.
choice /c YN /n /m "Continue? [Y/N] "
if errorlevel 2 (echo Cancelled. & exit /b 1)

pushd "%~dp0"
"%BASH_EXE%" release.sh
set "RESULT=%errorlevel%"
popd
endlocal & exit /b %RESULT%
