#Requires -Version 7.2
#Requires -RunAsAdministrator
param([Parameter(Mandatory)][string] $Profile, [switch] $CheckOnly)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This launcher requires Windows.' }
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe -ErrorAction Stop).Source
$tailscale = (Get-Command tailscale.exe -ErrorAction Stop).Source
$firebase = Join-Path $root 'node_modules/firebase-tools/lib/bin/firebase.js'
if (-not (Test-Path -LiteralPath $firebase -PathType Leaf)) { throw 'Run npm.cmd ci in the repository first.' }
foreach ($variable in 'GCLOUD_PROJECT','GOOGLE_CLOUD_PROJECT','GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_CONFIG',
    'FIRESTORE_EMULATOR_HOST','FIREBASE_AUTH_EMULATOR_HOST','HISTORY_PREVIEW_PASSPHRASE',
    'HISTORY_PREVIEW_PROXY_PROFILE','HISTORY_PREVIEW_STOP_FILE') {
    if (Test-Path -LiteralPath "Env:$variable") { throw 'Open a clean test-only PowerShell session without inherited cloud settings.' }
}
$inputFile = Get-Item -LiteralPath $Profile
if ($inputFile.Extension -ne '.json' -or $inputFile.Length -gt 4096 -or $inputFile.LinkType) {
    throw 'Use a small, non-secret JSON profile.'
}
$settings = Get-Content -LiteralPath $inputFile.FullName -Raw | ConvertFrom-Json -AsHashtable
if ($settings -isnot [System.Collections.IDictionary] -or $settings.Count -ne 3 -or
    $settings.origin -cnotmatch '^https://[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net$' -or
    $settings.owner -notmatch '^[^\s@,]+@[^\s@,]+\.[^\s@,]+$' -or
    $settings.productionOrigins -isnot [array] -or $settings.productionOrigins.Count -eq 0) {
    throw 'The expected Serve origin, owner and production origins are required.'
}
foreach ($item in $settings.productionOrigins) {
    $uri = $null
    if ($item -isnot [string] -or -not [Uri]::TryCreate($item, [UriKind]::Absolute, [ref] $uri) -or
        $uri.Scheme -ne 'https' -or $uri.GetLeftPart([UriPartial]::Authority) -cne $item -or
        $item -ceq $settings.origin) { throw 'The production origin inventory is invalid or overlaps.' }
}
$statusText = (& $tailscale status --json) -join "`n"
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the Tailscale account and node.' }
$status = $statusText | ConvertFrom-Json -AsHashtable
$self = $status.Self
if ($status.BackendState -ne 'Running' -or -not $self.Online -or -not $self.DNSName -or
    -not $self.UserID -or -not $status.User -or @($self.Tags).Where({ $_ }).Count -gt 0) {
    throw 'Tailscale must be running on a user-owned and untagged test node.'
}
$account = $status.User[[string] $self.UserID]
if ($account.LoginName -cne $settings.owner -or ('https://' + $self.DNSName.TrimEnd('.')) -cne $settings.origin) {
    throw 'The Tailscale account or DNS name differs from the profile.'
}
$serveConfig = (& $tailscale serve status --json) -join "`n"
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($serveConfig)) {
    throw 'Cannot verify existing Serve or Funnel configuration.'
}
$existing = ConvertFrom-Json -InputObject $serveConfig -AsHashtable
if ($null -ne $existing -and ($existing -isnot [System.Collections.IDictionary] -or $existing.Count -ne 0)) {
    throw 'Use a test node with no existing Serve or Funnel routes.'
}
# Check all fixed listeners before starting. A used loopback port must never trigger a fallback.
$busy = Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -in 3000,18080,19099,4400,4500,9150
if ($busy) { throw 'Close the existing local preview or emulator before starting.' }
if ($CheckOnly) {
    Write-Host 'Local prerequisites and the configured test targets match. No preview was started.'
    return
}

$state = Join-Path $env:LOCALAPPDATA 'VocabularyApp/C4Preview'
$stopFile = Join-Path $state 'stop'
New-Item -ItemType Directory -Path $state -ErrorAction Stop | Out-Null
$serve = $null
$emulators = $null
try {
    $secure = Read-Host 'Preview-only passphrase (16-128 characters)' -AsSecureString
    try {
        if ($secure.Length -lt 16 -or $secure.Length -gt 128) { throw 'Use a dedicated passphrase, 16-128 characters.' }
        $env:HISTORY_PREVIEW_PASSPHRASE = [System.Net.NetworkCredential]::new('', $secure).Password
        $env:HISTORY_PREVIEW_PROXY_PROFILE = $settings | ConvertTo-Json -Compress
        $env:HISTORY_PREVIEW_STOP_FILE = $stopFile
        $argsLine = "`"$firebase`" emulators:exec --config firebase.history-demo.json --project demo-vocab-app-security --only firestore,auth `"node scripts/serve-history-flow-preview.mjs`""
        $emulators = Start-Process -FilePath $node -ArgumentList $argsLine -WorkingDirectory $root -NoNewWindow -PassThru
    } finally {
        $secure.Dispose()
        Remove-Item Env:HISTORY_PREVIEW_PASSPHRASE, Env:HISTORY_PREVIEW_PROXY_PROFILE, Env:HISTORY_PREVIEW_STOP_FILE -ErrorAction SilentlyContinue
    }
    $ready = $false
    for ($i = 0; $i -lt 90 -and -not $emulators.HasExited -and -not (Test-Path -LiteralPath $stopFile); $i++) {
        try {
            $probe = Invoke-WebRequest 'http://127.0.0.1:3000/' -NoProxy -SkipHttpErrorCheck -TimeoutSec 1
            $ready = $probe.StatusCode -eq 403 -and $probe.Headers['X-C4-Preview-Build'] -match '^[a-f0-9]{20}$'
        } catch { }
        if ($ready) { break }
        Start-Sleep -Milliseconds 700
    }
    if (Test-Path -LiteralPath $stopFile) { return }
    if (-not $ready -or $emulators.HasExited) { throw 'The loopback gateway did not become ready. Serve was not started.' }
    $serve = Start-Process -FilePath $tailscale -ArgumentList @('serve', '--https=443', 'http://127.0.0.1:3000') -NoNewWindow -PassThru
    Write-Host ('Open from the iPhone signed in to the owner account: ' + $settings.origin)
    while (-not (Test-Path -LiteralPath $stopFile) -and -not $serve.HasExited -and -not $emulators.HasExited) {
        Start-Sleep -Milliseconds 500
    }
    if ((-not (Test-Path -LiteralPath $stopFile)) -and ($serve.HasExited -or $emulators.HasExited)) {
        throw 'A preview process exited. Check the test console.'
    }
} finally {
    if ($serve -and -not $serve.HasExited) {
        # Serve is a foreground session. Ending this particular process withdraws its route.
        Stop-Process -InputObject $serve -ErrorAction SilentlyContinue
        $serve.WaitForExit(5000) | Out-Null
    }
    if ($emulators -and -not $emulators.HasExited) {
        [IO.File]::WriteAllText($stopFile, '')
        if (-not $emulators.WaitForExit(20000)) {
            # Only this launcher's dedicated Firebase child and its descendants.
            & taskkill.exe /PID $emulators.Id /T /F | Out-Null
        }
    }
    if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
    Remove-Item -LiteralPath $state
}
