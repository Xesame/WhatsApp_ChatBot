# The server's control command. `C:\reb\reb.cmd` calls this. See README.md.
param([Parameter(Position = 0)][string]$Command = 'help', [Parameter(Position = 1)][string]$Name = '',
  [Parameter(Position = 2)][string]$Value = '', [Parameter(Position = 3)][string]$Extra = '',
  [string]$Root = '', [switch]$Background, [switch]$Yes)

. (Join-Path $PSScriptRoot 'reb-lib.ps1')
# Not a default in param(): Windows PowerShell 5.1 does not know $PSScriptRoot there.
if (-not $Root) { $Root = Split-Path $PSScriptRoot -Parent }
Set-RebRoot $Root

function Show-Help {
  Write-Host @'
Real Estate Bot server. "COPY" is production or staging.

  reb status                        what is running, and is it healthy
  reb update [COPY]                 look for a new version now
  reb retry COPY                    try a version that failed once more
  reb rollback COPY                 go back to the version before this one
  reb pause COPY / reb resume COPY  stop / allow automatic updates
  reb login COPY EMAIL "NAME"       create an admin login, or reset its password
  reb logs COPY [SERVICE]           the last 100 log lines
  reb backup [COPY]                 back up now
  reb backups COPY                  list the backups
  reb restore COPY FILE             put a backup back (asks first)
  reb start COPY / reb stop COPY    start / stop one copy
  reb test-alert                    send a test alert
'@
}

function Confirm-Step([string]$Question) {
  if ($Yes) { return }
  if ((Read-Host "$Question Type yes to continue") -ne 'yes') { throw 'Nothing was changed.' }
}

function Get-Installed {
  $script:Target = Get-RebEnvironment $Name
  $script:TargetState = Get-State $script:Target
  if (-not $script:TargetState.current) { throw "$Name has not been installed yet. Run: reb update" }
}

$locked = $false
try {
  if ($Command -in 'update', 'retry', 'rollback', 'pause', 'resume', 'backup', 'restore', 'start', 'stop') {
    # The background check simply skips its turn; a person waits.
    $wait = 1800
    if ($Background) { $wait = 0; if ($Command -eq 'backup') { $wait = 3600 } }
    $locked = Lock-Reb $wait
    if (-not $locked) {
      if ($Background) { exit 0 }
      throw 'Another update or backup is still running. Try again later.'
    }
    if ($Command -notin 'pause', 'resume' -and -not (Test-Docker)) {
      $desktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
      if ($Background -and (Test-Path $desktop) -and -not (Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue)) {
        Write-Log 'Docker is not running; starting it'
        Start-Process $desktop
      }
      $until = (Get-Date).AddMinutes(4)
      while (-not (Test-Docker)) {
        if ((Get-Date) -ge $until) {
          $marker = Join-Path $Root 'docker-down.txt'
          if (-not (Test-Path $marker)) { Set-Content $marker 'down'; Send-Alert 'Docker is not running on the server, so the bot is down.' }
          throw 'Docker is not running. Open Docker Desktop and try again.'
        }
        Start-Sleep -Seconds 5
      }
    }
    $marker = Join-Path $Root 'docker-down.txt'
    if ((Test-Path $marker) -and (Test-Docker)) { Remove-Item $marker -Force; Send-Alert 'Docker is running again.' }
  }

  $names = @()
  if ($Name) { $names = @($Name) }
  switch ($Command) {
    'update' {
      if ($Name) { Get-RebEnvironment $Name | Out-Null }
      Invoke-Update $names
    }
    'retry' { Get-RebEnvironment $Name | Out-Null; Invoke-Update $names -Retry }
    'rollback' {
      Get-Installed
      Confirm-Step "This puts $Name back to the version before. Listings are kept."
      Invoke-Rollback $script:Target
    }
    'pause' { Get-Installed; $script:TargetState.paused = $true; Save-State $script:Target $script:TargetState; Write-Log "${Name}: automatic updates paused" }
    'resume' { Get-Installed; $script:TargetState.paused = $false; Save-State $script:Target $script:TargetState; Write-Log "${Name}: automatic updates on" }
    'backup' {
      if ($Name) { Get-Installed }
      Invoke-NightlyBackup $names
    }
    'backups' {
      Get-ChildItem (Get-BackupDir (Get-RebEnvironment $Name)) -Filter '*.dump' | Sort-Object LastWriteTime |
        ForEach-Object { '{0}  {1:yyyy-MM-dd HH:mm}  {2:n0} KB' -f $_.Name, $_.LastWriteTime, ($_.Length / 1KB) }
    }
    'restore' {
      Get-Installed
      $file = $Value
      if ($file -and -not (Test-Path $file)) { $file = Join-Path (Get-BackupDir $script:Target) $Value }
      if (-not $Value -or -not (Test-Path $file -PathType Leaf)) { throw "Backup file not found. List them with: reb backups $Name" }
      Confirm-Step "This replaces ALL current data of $Name with $(Split-Path $file -Leaf). Today's data is saved first."
      Invoke-Restore $script:Target (Resolve-Path $file).Path
    }
    'start' { Get-Installed; Start-Release $script:Target $script:TargetState.current; $script:TargetState.stopped = $false; Save-State $script:Target $script:TargetState; Write-Log "$Name started" }
    'stop' {
      Get-Installed
      $script:TargetState.stopped = $true
      Save-State $script:Target $script:TargetState
      Stop-Apps $script:Target $script:TargetState.current
      Write-Log "$Name stopped. Start it with: reb start $Name"
    }
    'login' {
      Get-Installed
      if (-not $Value) { throw 'Usage: reb login production EMAIL "NAME"' }
      Set-ReleaseVariables $script:TargetState.current
      $arguments = (Get-ComposeArguments $script:Target $script:TargetState.current) +
        @('exec', 'api', 'node', 'apps/api/src/create-owner.ts', '--email', $Value, '--another')
      if ($Extra) { $arguments += @('--name', $Extra) }
      # Straight to the screen: the password prompt needs the real keyboard.
      & docker @arguments
      if ($LASTEXITCODE -ne 0) { throw 'The login was not created.' }
    }
    'logs' {
      Get-Installed
      Set-ReleaseVariables $script:TargetState.current
      $arguments = (Get-ComposeArguments $script:Target $script:TargetState.current) + @('logs', '--tail', '100')
      if ($Value) { $arguments += $Value }
      & docker @arguments
    }
    'status' {
      if (-not (Test-Docker)) { throw 'Docker is not running. Open Docker Desktop.' }
      foreach ($environment in $script:Config.environments) {
        $state = Get-State $environment
        Write-Host ''
        if (-not $state.current) { Write-Host "$($environment.name): not installed yet"; continue }
        $bad = @(Get-UnhealthyServices $environment $state.current (Get-ExpectedServices $environment $state.current))
        $health = 'healthy'
        if ($bad.Count -gt 0) { $health = "NOT healthy: $($bad -join ', ')" }
        Write-Host "$($environment.name): $health"
        Write-Host "  version   $($state.current.Substring(0, 7)), installed $($state.updatedAt)"
        Write-Host "  address   $($environment.url)"
        if ($state.stopped) { Write-Host "  switched off with reb stop; start it with: reb start $($environment.name)" }
        if ($state.paused) { Write-Host '  updates   paused' }
        if ($state.skip) { Write-Host "  skipped   $($state.skip.Substring(0, 7)) (failed or rolled back)" }
        $last = Get-ChildItem (Get-BackupDir $environment) -Filter 'nightly-*.dump' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
        if ($last) { Write-Host "  backup    $($last.LastWriteTime.ToString('yyyy-MM-dd HH:mm'))" }
      }
      Write-Host ''
    }
    'test-alert' {
      Send-Alert 'this is a test alert.'
      if (-not (Get-Setting 'alertUrl' '')) { Write-Host 'No alertUrl is set in config.json, so it only went to the log.' }
    }
    'help' { Show-Help }
    default { Show-Help; throw "Unknown command: $Command" }
  }
} catch {
  Write-Log "ERROR: $($_.Exception.Message)"
  exit 1
} finally {
  if ($locked) { Unlock-Reb }
}
