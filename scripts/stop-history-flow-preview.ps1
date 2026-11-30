#Requires -Version 7.2
param()
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This launcher requires Windows.' }
$state = Join-Path $env:LOCALAPPDATA 'VocabularyApp/C4Preview'
if (-not (Test-Path -LiteralPath $state -PathType Container)) {
    Write-Host 'No C-4 launcher state is present. Use tailscale serve status to verify withdrawal.'
    return
}
[IO.File]::WriteAllText((Join-Path $state 'stop'), '')
for ($i = 0; $i -lt 60; $i++) {
    if (-not (Test-Path -LiteralPath $state)) {
        Write-Host 'C-4 launcher stopped. Verify the Serve route is gone.'
        return
    }
    Start-Sleep -Milliseconds 500
}
throw 'The launcher has not confirmed shutdown. Check its terminal and the documented recovery steps.'
