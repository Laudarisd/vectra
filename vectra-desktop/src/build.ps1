$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if ($env:OS -ne 'Windows_NT') { throw 'This WPF application must be built and tested on Windows.' }
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) { throw 'Install the .NET 10 SDK first.' }
Write-Host 'Restoring NuGet dependencies...'
dotnet restore ../VectraDesktopUI.slnx
if ($LASTEXITCODE -ne 0) { throw 'Restore failed' }
Write-Host 'Building the solution...'
dotnet build ../VectraDesktopUI.slnx -c Release --no-restore
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
Write-Host 'Running deterministic core tests...'
dotnet run --project Vectra.Tests -c Release --no-build
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
Write-Host 'Publishing a self-contained Windows x64 application...'
dotnet publish Vectra.Desktop -c Release -r win-x64 --self-contained true -o bin/publish
if ($LASTEXITCODE -ne 0) { throw 'Publish failed' }
Write-Host 'Launch src/bin/publish/VectraDesktopUI.exe'
