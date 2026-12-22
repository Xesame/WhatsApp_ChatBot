# Tests what install.ps1 writes, without Docker, questions or a real installation.
# CI runs it on a real Windows machine with Windows PowerShell 5.1, and on Linux.
$ErrorActionPreference = 'Stop'
$onWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
$root = Join-Path ([IO.Path]::GetTempPath()) ('reb install ' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$prefix = Split-Path $root -Leaf
$shell = (Get-Process -Id $PID).Path
$script:failures = 0
function Check([string]$What, [bool]$Ok) {
  if ($Ok) { Write-Host "  ok    $What" -ForegroundColor Green }
  else { Write-Host "  FAIL  $What" -ForegroundColor Red; $script:failures++ }
}
function Install { & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install.ps1') -Root $root -Unattended -TaskPrefix $prefix | Out-Host; $LASTEXITCODE }
function Settings([string]$Copy) {
  $map = @{}
  foreach ($line in Get-Content (Join-Path $root "$Copy/.env")) { if ($line -match '^([A-Z_]+)=(.*)$') { $map[$Matches[1]] = $Matches[2] } }
  return $map
}

try {
  foreach ($file in Get-ChildItem $PSScriptRoot -Filter '*.ps1') {
    $errors = $null
    [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$errors) | Out-Null
    Check "$($file.Name) can be read by PowerShell $($PSVersionTable.PSVersion)" ($errors.Count -eq 0)
    Check "$($file.Name) is plain ASCII" (-not ([IO.File]::ReadAllBytes($file.FullName) | Where-Object { $_ -gt 127 }))
  }

  Check 'the installer finishes' ((Install) -eq 0)
  $production = Settings 'production'
  $staging = Settings 'staging'
  Check 'WhatsApp is on for production and off for staging' ($production.CAPTURE_REPLICAS -eq '1' -and $staging.CAPTURE_REPLICAS -eq '0')
  Check 'staging says it is staging' ($production.APP_ENV -eq 'production' -and $staging.APP_ENV -eq 'staging')
  $ports = @($production, $staging | ForEach-Object { $_.WEB_HOST_PORT; $_.API_HOST_PORT; $_.DB_HOST_PORT })
  Check 'the six ports are all different' (@($ports | Sort-Object -Unique).Count -eq 6)
  $secrets = @($production, $staging | ForEach-Object { $_.POSTGRES_PASSWORD; $_.AUTH_SECRET; $_.SENDER_HASH_SALT })
  Check 'every secret is random and different' (@($secrets | Where-Object { $_ -match '^[0-9a-f]{64}$' } | Sort-Object -Unique).Count -eq 6)
  $config = Get-Content (Join-Path $root 'config.json') -Raw | ConvertFrom-Json
  Check 'config.json names both copies' (($config.environments.name -join ' ') -eq 'production staging' -and $config.environments[0].branch -eq 'release/production')

  # A later version of the scripts must survive a second run, and so must the settings.
  $lib = Join-Path $root 'ops/reb-lib.ps1'
  Add-Content $lib '# newer version'
  $before = [IO.File]::ReadAllText((Join-Path $root 'production/.env'))
  Check 'it can run a second time' ((Install) -eq 0)
  Check 'and changes no settings or newer scripts' ([IO.File]::ReadAllText((Join-Path $root 'production/.env')) -eq $before -and (Get-Content $lib -Raw) -match '# newer version')

  if ($onWindows) {
    $out = & (Join-Path $root 'reb.cmd') help | Out-String
    Check 'reb.cmd works from a folder with a space' ($out -match 'reb status')
    $access = @((Get-Acl $root).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
    $allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-32-544', 'S-1-5-18')
    Check 'only this user, administrators and Windows can open the folder' (@($access | Where-Object { $allowed -notcontains $_ }).Count -eq 0 -and $access.Count -ge 2)
    Check 'the settings file is protected too' (@((Get-Acl (Join-Path $root 'production/.env')).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Where-Object { $allowed -notcontains $_ }).Count -eq 0)
    $job = Get-ScheduledTask -TaskName "$prefix update"
    Check 'the update job runs every 2 minutes' ($job.Triggers[0].Repetition.Interval -eq 'PT2M' -and -not $job.Triggers[0].Repetition.Duration)
    Check 'the backup job exists' ([bool](Get-ScheduledTask -TaskName "$prefix backup"))
    $action = $job.Actions[0]
    Check 'the job looks for updates in the background' ($action.Execute -eq 'conhost.exe' -and $action.Arguments -match 'reb\.ps1" update -Background$')
    # The same command line, started the way Windows starts it, with a harmless command.
    $run = Start-Process $action.Execute -ArgumentList ($action.Arguments -replace 'update -Background$', 'test-alert') -PassThru
    $run.WaitForExit(60000) | Out-Null
    $log = Get-ChildItem (Join-Path $root 'logs') -Filter '*.log' | Get-Content -Raw
    Check 'and that command line works' ("$log" -match 'this is a test alert')
  }
} catch {
  $script:failures++
  Write-Host "The test itself stopped: $($_.Exception.Message) $($_.ScriptStackTrace)" -ForegroundColor Red
} finally {
  if ($onWindows) { Get-ScheduledTask -TaskName "$prefix *" -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "`n$($script:failures) failed"
if ($script:failures) { exit 1 }
