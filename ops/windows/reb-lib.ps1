# Shared functions for the server scripts (reb.ps1, install.ps1, test.ps1).
#
# Works in Windows PowerShell 5.1 (built into Windows) and PowerShell 7.
# Keep this file plain ASCII: PowerShell 5.1 misreads anything else.
#
# How it fits together: see README.md in this folder.

$ErrorActionPreference = 'Stop'
# Older Windows 10 setups do not switch this on by themselves.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# --- Paths, settings and state ---------------------------------------------------

function Set-RebRoot([string]$Root) {
  $script:Root = $Root
  # Not Get-Content: PowerShell 5.1 would garble Arabic folder names.
  $script:Config = [IO.File]::ReadAllText((Join-Path $Root 'config.json')) | ConvertFrom-Json
  $script:LogFile = Join-Path (Join-Path $Root 'logs') ('reb-' + (Get-Date -Format 'yyyy-MM') + '.log')
}

function Get-Setting([string]$Name, $Default) {
  $property = $script:Config.PSObject.Properties[$Name]
  if ($property -and $null -ne $property.Value -and "$($property.Value)" -ne '') { return $property.Value }
  return $Default
}

function Get-RebEnvironment([string]$Name) {
  $found = @($script:Config.environments | Where-Object { $_.name -eq $Name })
  if ($found.Count -ne 1) {
    $names = ($script:Config.environments | ForEach-Object { $_.name }) -join ' or '
    throw "Unknown copy '$Name'. Use $names."
  }
  return $found[0]
}

function Get-RepoDir { Join-Path $script:Root 'repo' }
function Get-EnvDir($Environment) { Join-Path $script:Root $Environment.name }
function Get-EnvFile($Environment) { Join-Path (Get-EnvDir $Environment) '.env' }
function Get-ReleaseDir([string]$Sha) { Join-Path (Join-Path $script:Root 'releases') $Sha.Substring(0, 12) }
function Get-BackupDir($Environment) { Join-Path (Join-Path $script:Root 'backups') $Environment.name }

function Write-TextFile([string]$Path, [string]$Text) {
  # Write beside it, then swap: a power cut never leaves half a file.
  $temporary = "$Path.new"
  [IO.File]::WriteAllText($temporary, $Text)
  Move-Item -LiteralPath $temporary -Destination $Path -Force
}

# What the updater remembers about each copy (state.json).
$script:StateFields = [ordered]@{
  current = $null        # version that is running
  previous = $null       # version before it, for a rollback
  skip = $null           # version that failed or was rolled back; not installed again
  deploying = $null      # set while an update is in progress: { sha, backup, phase }
  buildFailures = 0
  unhealthy = 0          # checks in a row that found a problem
  whatsappDown = 0       # checks in a row without a WhatsApp connection
  paused = $false
  stopped = $false       # switched off with `reb stop`
  updatedAt = $null
}

function Get-State($Environment) {
  $state = [pscustomobject]$script:StateFields
  $path = Join-Path (Get-EnvDir $Environment) 'state.json'
  if (Test-Path $path) {
    $saved = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    foreach ($property in $saved.PSObject.Properties) {
      if ($script:StateFields.Contains($property.Name)) { $state.($property.Name) = $property.Value }
    }
  }
  return $state
}

function Save-State($Environment, $State) {
  Write-TextFile (Join-Path (Get-EnvDir $Environment) 'state.json') ($State | ConvertTo-Json -Depth 5)
}

# --- Log and alerts --------------------------------------------------------------

# Two commands can write at the same moment; a busy log file must never stop an update.
function Add-LogLine([string]$Line) {
  for ($try = 0; $try -lt 5; $try++) {
    try { [IO.File]::AppendAllText($script:LogFile, $Line + [Environment]::NewLine); return } catch { Start-Sleep -Milliseconds 100 }
  }
}

function Write-Log([string]$Message) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $Message
  Write-Host $line
  Add-LogLine $line
}

# Alerts never contain listings, names, numbers, addresses or keys: only which copy
# and what happened. They go to the log, and to alertUrl (config.json) if it is set.
function Send-Alert([string]$Message) {
  Write-Log "ALERT: $Message"
  $url = Get-Setting 'alertUrl' ''
  if (-not $url) { return }
  try {
    Invoke-RestMethod -Method Post -Uri $url -Body "Real Estate Bot: $Message" -TimeoutSec 20 | Out-Null
  } catch {
    Write-Log "The alert could not be sent: $($_.Exception.Message)"
  }
}

# --- Running programs ------------------------------------------------------------

# Runs a program, writes its output to the log, returns its lines, and stops with
# an error when it fails (unless -AllowFailure; then check $script:LastExit).
function Invoke-Program {
  param([string]$Program, [string[]]$Arguments, [switch]$AllowFailure, [switch]$Quiet)
  # PowerShell 5.1 turns anything a program writes to stderr into an "error";
  # only the exit code counts here.
  $ErrorActionPreference = 'Continue'
  $all = New-Object Collections.Generic.List[string]
  $lines = @(& $Program @Arguments 2>&1 | ForEach-Object {
      $text = "$_"
      $all.Add($text)
      if (-not $Quiet -and $text.Trim()) { Add-LogLine "    $text" }
      # Warnings (stderr) go to the log, never into the answer.
      if ($_ -isnot [Management.Automation.ErrorRecord]) { $text }
    })
  $script:LastExit = $LASTEXITCODE
  if ($script:LastExit -ne 0 -and -not $AllowFailure) {
    $tail = ($all | Where-Object { $_.Trim() } | Select-Object -Last 5) -join ' | '
    throw "$Program $($Arguments[0]) failed (exit $($script:LastExit)): $tail"
  }
  return $lines
}

function Invoke-Git {
  param([string[]]$Arguments, [switch]$AllowFailure, [switch]$Quiet)
  Invoke-Program 'git' (@('-C', (Get-RepoDir)) + $Arguments) -AllowFailure:$AllowFailure -Quiet:$Quiet
}

# docker compose for one copy, using the compose file of one release.
function Get-ComposeArguments($Environment, [string]$Sha) {
  @('compose', '-p', $Environment.project, '--env-file', (Get-EnvFile $Environment),
    '-f', (Join-Path (Get-ReleaseDir $Sha) 'docker-compose.yml'))
}

function Set-ReleaseVariables([string]$Sha) {
  # Variables set here win over the .env file.
  $env:APP_IMAGE = Get-ImageName $Sha
  $env:APP_VERSION = $Sha.Substring(0, 7)
}

function Invoke-Compose {
  param($Environment, [string]$Sha, [string[]]$Arguments, [switch]$AllowFailure, [switch]$Quiet)
  Set-ReleaseVariables $Sha
  Invoke-Program 'docker' ((Get-ComposeArguments $Environment $Sha) + $Arguments) -AllowFailure:$AllowFailure -Quiet:$Quiet
}

# Runs a small shell script inside the database container. No double quotes in
# the script: PowerShell 5.1 loses them when it starts a program.
function Invoke-InPostgres {
  param($Environment, [string]$Sha, [string]$Script, [switch]$AllowFailure, [switch]$Quiet)
  if ($Script.Contains('"')) { throw 'No double quotes in database scripts' }
  Invoke-Compose $Environment $Sha @('exec', '-T', 'postgres', 'sh', '-c', "set -e; $Script") -AllowFailure:$AllowFailure -Quiet:$Quiet
}

# One update, backup or restore at a time. The lock disappears by itself if the PC
# is switched off, because Windows closes the file.
function Lock-Reb([int]$WaitSeconds) {
  $path = Join-Path $script:Root 'reb.lock'
  $until = (Get-Date).AddSeconds($WaitSeconds)
  while ($true) {
    try {
      $script:Lock = [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None')
      return $true
    } catch [IO.IOException] {
      if ((Get-Date) -ge $until) { return $false }
      Start-Sleep -Seconds 2
    }
  }
}
function Unlock-Reb { if ($script:Lock) { $script:Lock.Dispose(); $script:Lock = $null } }

function Test-Docker {
  Invoke-Program 'docker' @('info', '--format', '{{.ServerVersion}}') -AllowFailure -Quiet | Out-Null
  return $script:LastExit -eq 0
}

# --- Releases --------------------------------------------------------------------

# Named after the content (git "tree"), not the commit. When staging's version is
# approved and moved to production, the content is the same, so production runs
# the very image that was tested instead of building a new one.
function Get-ImageName([string]$Sha) {
  $tree = @(Invoke-Git @('rev-parse', "$Sha`:") -Quiet)[-1]
  return (Get-ImageFamily) + ':t-' + $tree.Substring(0, 12)
}
# Its own name in the test, so that cleaning up there never removes the real bot's images.
function Get-ImageFamily { Get-Setting 'imageName' 'reb-release' }

function New-Release([string]$Sha) {
  $directory = Get-ReleaseDir $Sha
  # The marker is written last, so a checkout cut short by a power cut is done again.
  $ready = "$directory.ready"
  if (-not (Test-Path $ready) -or -not (Test-Path (Join-Path $directory 'docker-compose.yml'))) {
    if (Test-Path $directory) { Remove-Item -LiteralPath $directory -Recurse -Force }
    Invoke-Git @('worktree', 'prune') | Out-Null
    Invoke-Git @('worktree', 'add', '--force', '--detach', $directory, $Sha) | Out-Null
    Write-TextFile $ready $Sha
  }
  $image = Get-ImageName $Sha
  Invoke-Program 'docker' @('image', 'inspect', $image) -AllowFailure -Quiet | Out-Null
  if ($script:LastExit -ne 0) {
    Write-Log "Building version $($Sha.Substring(0, 7)) (the running version keeps working meanwhile)"
    Invoke-Program 'docker' @('build', '-t', $image, $directory) | Out-Null
  }
}

function Remove-OldReleases {
  $keep = @()
  foreach ($environment in $script:Config.environments) {
    $state = Get-State $environment
    $keep += @($state.current, $state.previous) | Where-Object { $_ }
    if ($state.deploying) { $keep += $state.deploying.sha }
  }
  $directories = @($keep | ForEach-Object { Split-Path (Get-ReleaseDir $_) -Leaf })
  $images = @($keep | ForEach-Object { Get-ImageName $_ })
  foreach ($directory in Get-ChildItem (Join-Path $script:Root 'releases') -Directory) {
    if ($directories -contains $directory.Name) { continue }
    Remove-Item -LiteralPath "$($directory.FullName).ready" -Force -ErrorAction SilentlyContinue
    Invoke-Git @('worktree', 'remove', '--force', $directory.FullName) -AllowFailure | Out-Null
  }
  $all = Invoke-Program 'docker' @('images', (Get-ImageFamily), '--format', '{{.Repository}}:{{.Tag}}') -Quiet -AllowFailure
  foreach ($image in $all) {
    if ($image -like "$(Get-ImageFamily):t-*" -and $images -notcontains $image) {
      Invoke-Program 'docker' @('rmi', $image) -AllowFailure | Out-Null
    }
  }
}

# --- Health ----------------------------------------------------------------------

function Get-ExpectedServices($Environment, [string]$Sha) {
  # `config` lists every service, so drop the one-shot step and switched-off services.
  $services = @(Invoke-Compose $Environment $Sha @('config', '--services') -Quiet)
  $services = @($services | Where-Object { $_ -and $_ -ne 'migrate' })
  if (-not (Test-Capture $Environment)) { $services = @($services | Where-Object { $_ -ne 'capture' }) }
  return $services
}

function Test-Capture($Environment) {
  $line = Get-Content (Get-EnvFile $Environment) | Where-Object { $_ -match '^CAPTURE_REPLICAS=' } | Select-Object -Last 1
  return "$line".Trim() -ne 'CAPTURE_REPLICAS=0'
}

# Names of the services that are not healthy right now.
function Get-UnhealthyServices($Environment, [string]$Sha, [string[]]$Services) {
  $healthy = @(Invoke-Compose $Environment $Sha @('ps', '--format', '{{.Service}}|{{.Health}}') -Quiet -AllowFailure |
      Where-Object { $_ -match '\|healthy$' } | ForEach-Object { $_.Split('|')[0] })
  return @($Services | Where-Object { $healthy -notcontains $_ })
}

function Wait-Healthy($Environment, [string]$Sha, [string[]]$Services) {
  $until = (Get-Date).AddSeconds([int](Get-Setting 'healthTimeoutSeconds' 240))
  while ($true) {
    $waiting = @(Get-UnhealthyServices $Environment $Sha $Services)
    if ($waiting.Count -eq 0) { return }
    if ((Get-Date) -ge $until) { throw "Not healthy in time: $($waiting -join ', ')" }
    Start-Sleep -Seconds 3
  }
}

function Start-Postgres($Environment, [string]$Sha) {
  Invoke-Compose $Environment $Sha @('up', '-d', '--no-build', '--no-deps', 'postgres') | Out-Null
  Wait-Healthy $Environment $Sha @('postgres')
}

function Stop-Apps($Environment, [string]$Sha) {
  $apps = @(Invoke-Compose $Environment $Sha @('config', '--services') -Quiet | Where-Object { $_ -and $_ -ne 'postgres' })
  Invoke-Compose $Environment $Sha (@('stop') + $apps) | Out-Null
}

# Everything except WhatsApp first; WhatsApp only once the rest is healthy.
function Start-Release($Environment, [string]$Sha, [scriptblock]$BeforeWhatsApp) {
  # Usually there already. If someone cleaned up Docker, this makes the image again.
  New-Release $Sha
  $services = @(Get-ExpectedServices $Environment $Sha)
  $first = @($services | Where-Object { $_ -ne 'capture' })
  # `up` leaves services it is not told about alone, so switch it off by name.
  if ($services -notcontains 'capture') { Invoke-Compose $Environment $Sha @('stop', 'capture') | Out-Null }
  Invoke-Compose $Environment $Sha (@('up', '-d', '--no-build') + $first) | Out-Null
  Wait-Healthy $Environment $Sha $first
  if ($BeforeWhatsApp) { & $BeforeWhatsApp }
  if ($services -contains 'capture') {
    Invoke-Compose $Environment $Sha @('up', '-d', '--no-build', 'capture') | Out-Null
    Wait-Healthy $Environment $Sha $services
  }
}

# --- Database backups --------------------------------------------------------------

function Backup-Database($Environment, [string]$Sha, [string]$Kind) {
  $directory = Get-BackupDir $Environment
  New-Item -ItemType Directory -Force $directory | Out-Null
  $file = Join-Path $directory ("$Kind-" + (Get-Date -Format 'yyyy-MM-dd-HHmmss') + '.dump')
  Invoke-InPostgres $Environment $Sha 'pg_dump -U $POSTGRES_USER -Fc -f /tmp/reb.dump $POSTGRES_DB' | Out-Null
  Invoke-Compose $Environment $Sha @('cp', 'postgres:/tmp/reb.dump', "$file.new") | Out-Null
  Invoke-InPostgres $Environment $Sha 'rm -f /tmp/reb.dump' | Out-Null
  if ((Get-Item "$file.new").Length -lt 100) { throw 'The backup file is empty' }
  Move-Item -LiteralPath "$file.new" -Destination $file
  # Newest 30 of each kind are kept.
  Get-ChildItem $directory -Filter "$Kind-*.dump" | Sort-Object Name -Descending |
    Select-Object -Skip ([int](Get-Setting 'backupsToKeep' 30)) | Remove-Item -Force
  return $file
}

# Loads the backup into a new database next to the live one. Nothing that is live
# is touched, so a broken backup file can never damage anything.
function Import-Backup($Environment, [string]$Sha, [string]$File, [string]$Database) {
  Invoke-Compose $Environment $Sha @('cp', $File, 'postgres:/tmp/restore.dump') | Out-Null
  Invoke-InPostgres $Environment $Sha ("dropdb --if-exists --force -U `$POSTGRES_USER $Database; " +
    "createdb -U `$POSTGRES_USER $Database; " +
    "pg_restore --exit-on-error -U `$POSTGRES_USER -d $Database /tmp/restore.dump; rm -f /tmp/restore.dump") | Out-Null
}

# Replaces the live database with a backup. The apps must be stopped. The replaced
# database is kept as `replaced_by_restore` until the next restore.
function Restore-Database($Environment, [string]$Sha, [string]$File) {
  Import-Backup $Environment $Sha $File 'restored'
  Invoke-InPostgres $Environment $Sha ('dropdb --if-exists --force -U $POSTGRES_USER replaced_by_restore; ' +
    'psql -q -U $POSTGRES_USER -d postgres -c ''select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname is not null''; ' +
    'echo ''begin; alter database ''$POSTGRES_DB'' rename to replaced_by_restore; alter database restored rename to ''$POSTGRES_DB''; commit;'' | ' +
    'psql -v ON_ERROR_STOP=1 -q -U $POSTGRES_USER -d postgres') | Out-Null
}

# --- Deploying ---------------------------------------------------------------------

function Set-Deploying($Environment, $State, $Value) {
  $State.deploying = $Value
  Save-State $Environment $State
}

# If an update stopped halfway, before WhatsApp started, puts its backup back. Needs
# the apps stopped and Postgres running. Remembered at once: from then on new data
# can come in, and putting the same backup back a second time would erase it.
function Complete-Undo($Environment, $State, [string]$Sha) {
  $pending = $State.deploying
  if (-not $pending -or $pending.phase -ne 'before-whatsapp' -or -not $pending.backup) { return }
  if (Test-Path $pending.backup) {
    Write-Log 'Putting back the database from before the unfinished update'
    Restore-Database $Environment $Sha $pending.backup
  } else { Write-Log "The backup of the unfinished update is gone: $($pending.backup)" }
  Set-Deploying $Environment $State ([pscustomobject]@{ sha = $pending.sha; backup = $pending.backup; phase = 'restored' })
}

# `reb start`, and the end of a restore.
function Start-Copy($Environment, $State) {
  if ($State.deploying) {
    Stop-Apps $Environment $State.current
    Start-Postgres $Environment $State.current
    Complete-Undo $Environment $State $State.current
  }
  Start-Release $Environment $State.current
  Set-Deploying $Environment $State $null
}

# Moves one copy to a version:
#   1. build it while the old version keeps running
#   2. stop the apps and back up the database (so nothing is written after the backup)
#   3. start the new version, WhatsApp last
#   4. if anything is unhealthy before WhatsApp starts: put the database back and
#      start the old version. Nothing is lost, because nothing new came in.
#      If only WhatsApp itself fails, the database is kept (going back would undo
#      WhatsApp's login keys) and only the version goes back.
# Returns $true when the new version runs.
function Update-ToVersion($Environment, [string]$Sha) {
  $state = Get-State $Environment
  $name = $Environment.name
  $short = $Sha.Substring(0, 7)
  $old = $state.current

  try {
    New-Release $Sha
    $state.buildFailures = 0
  } catch {
    # Often just a lost connection, so try a few more times before giving up.
    $state.buildFailures = [int]$state.buildFailures + 1
    Write-Log "Could not build $short for ${name}: $($_.Exception.Message)"
    if ($state.buildFailures -ge 5) {
      $state.skip = $Sha
      $state.buildFailures = 0
      Send-Alert "$name could not build version $short after 5 tries. The running version is untouched."
    }
    Save-State $Environment $state
    return $false
  }

  Write-Log "Updating $name to $short"
  $backup = $null
  try {
    if ($old) {
      Stop-Apps $Environment $old
      Start-Postgres $Environment $old
      # A power cut in the middle of the last update: first undo the half-done part.
      Complete-Undo $Environment $state $old
      $backup = Backup-Database $Environment $old 'before-update'
    }
    Set-Deploying $Environment $state ([pscustomobject]@{ sha = $Sha; backup = $backup; phase = 'before-whatsapp' })
    Start-Release $Environment $Sha {
      Set-Deploying $Environment $state ([pscustomobject]@{ sha = $Sha; backup = $backup; phase = 'whatsapp' })
    }
  } catch {
    $reason = $_.Exception.Message
    Write-Log "Version $short does not work on ${name}: $reason"
    $state.skip = $Sha
    if (-not $old) {
      Set-Deploying $Environment $state $null
      Send-Alert "$name could not start its first version $short."
      return $false
    }
    try {
      Stop-Apps $Environment $Sha
      if ($state.deploying) {
        Start-Postgres $Environment $old
        Complete-Undo $Environment $state $old
      }
      Start-Release $Environment $old
      Set-Deploying $Environment $state $null
      Send-Alert "$name could not update to $short and went back to $($old.Substring(0, 7)), which is running normally."
    } catch {
      # Keep `deploying`, so the next run tries again to get a working state.
      Write-Log "Going back failed too: $($_.Exception.Message)"
      Send-Alert "$name IS DOWN: the update to $short failed and going back failed too. Look at the log on the server."
    }
    return $false
  }

  # When this only repaired the current version, a version that failed stays skipped.
  if ($old -ne $Sha) { $state.previous = $old; $state.skip = $null }
  $state.current = $Sha
  $state.unhealthy = 0
  $state.updatedAt = (Get-Date).ToString('s')
  Set-Deploying $Environment $state $null
  Send-Alert "$name now runs version $short."
  return $true
}

# The version GitHub released for this copy, or nothing if there is none yet.
function Get-ReleasedVersion($Environment) {
  $line = @(Invoke-Git @('rev-parse', '--verify', '--quiet', "refs/remotes/origin/$($Environment.branch)") -AllowFailure -Quiet)
  if ($script:LastExit -eq 0) { return $line[-1] }
  return $null
}

function Test-RunningCopy($Environment, $State) {
  $bad = @(Get-UnhealthyServices $Environment $State.current (Get-ExpectedServices $Environment $State.current))
  $before = [int]$State.unhealthy
  if ($bad.Count -gt 0) {
    $State.unhealthy = $before + 1
    Write-Log "$($Environment.name): not healthy: $($bad -join ', ') (check $($State.unhealthy))"
    # Starting does nothing to services that run, and brings back missing ones.
    try { New-Release $State.current } catch { Write-Log "Could not make the image again: $($_.Exception.Message)" }
    Invoke-Compose $Environment $State.current (@('up', '-d', '--no-build') + (Get-ExpectedServices $Environment $State.current)) -AllowFailure | Out-Null
    if ($State.unhealthy -eq 3) { Send-Alert "$($Environment.name) has a problem: $($bad -join ', ') not healthy." }
  } else {
    if ($before -ge 3) { Send-Alert "$($Environment.name) is healthy again." }
    $State.unhealthy = 0
  }

  # WhatsApp has its own watch: an outage there is not a fault of this version, so it
  # never counts as unhealthy. Counted in rounds (one every 2 minutes) because the bot
  # reconnects by itself all the time; only a problem that stays is worth an alert.
  # Waiting for the very first QR scan is normal, so that raises none.
  if ($bad.Count -eq 0 -and (Test-Capture $Environment)) {
    $answer = Invoke-InPostgres $Environment $State.current ('echo ''select count(*) from wa_connections where state <> $$open$$ ' +
      'and not (state = $$awaiting_pairing$$ and last_connected_at is null)'' | psql -At -U $POSTGRES_USER -d $POSTGRES_DB') -Quiet -AllowFailure
    if ($script:LastExit -eq 0) {
      $limit = [int](Get-Setting 'whatsappAlertRounds' 5)
      $rounds = [int]$State.whatsappDown
      if ("$(@($answer)[-1])".Trim() -ne '0') {
        $State.whatsappDown = $rounds + 1
        if ($State.whatsappDown -eq $limit) {
          Send-Alert "$($Environment.name) is not connected to WhatsApp. Open the WhatsApp page; it may need a new QR scan."
        }
      } else {
        if ($rounds -ge $limit) { Send-Alert "$($Environment.name) is connected to WhatsApp again." }
        $State.whatsappDown = 0
      }
    }
  }
  Save-State $Environment $State
}

# New server scripts arrive with a production release. They are only taken over if
# they can be read without errors.
function Update-Scripts([string]$Sha) {
  $source = Join-Path (Join-Path (Get-ReleaseDir $Sha) 'ops') 'windows'
  if (-not (Test-Path $source)) { return }
  $scripts = @(Get-ChildItem $source -Filter '*.ps1')
  foreach ($file in $scripts) {
    $errors = $null
    [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$errors) | Out-Null
    if ($errors.Count -gt 0) {
      Send-Alert "The new server scripts were not installed: $($file.Name) has an error."
      return
    }
  }
  foreach ($file in $scripts) { Copy-Item $file.FullName (Join-Path (Join-Path $script:Root 'ops') $file.Name) -Force }
}

# One round: look for released versions, install them, check health.
function Invoke-Update([string[]]$Names, [switch]$Retry) {
  # In the background nobody can answer a sign-in window, so never open one.
  $env:GIT_TERMINAL_PROMPT = '0'
  $env:GCM_INTERACTIVE = 'never'
  $counter = Join-Path $script:Root 'fetch-failures.txt'
  Invoke-Git @('fetch', '--prune', '--quiet', 'origin') -AllowFailure | Out-Null
  if ($script:LastExit -ne 0) {
    $failures = 1
    if (Test-Path $counter) { $failures = [int](Get-Content $counter -Raw) + 1 }
    Write-TextFile $counter "$failures"
    Write-Log "Could not reach GitHub (time $failures)"
    if ($failures -eq 30) { Send-Alert 'The server has not reached GitHub for about an hour, so it gets no updates. The bot itself keeps running.' }
  } elseif (Test-Path $counter) { Remove-Item $counter -Force }

  $changed = $false
  foreach ($environment in $script:Config.environments) {
    if ($Names -and $Names -notcontains $environment.name) { continue }
    try {
      $state = Get-State $environment
      if ($state.stopped) { continue }
      if ($Retry -and $state.skip) { $state.skip = $null; Save-State $environment $state }
      $target = Get-ReleasedVersion $environment
      if ($state.paused -or -not $target -or $target -eq $state.skip) { $target = $state.current }
      if (-not $target) {
        if ($state.skip) { Write-Log "$($environment.name): version $($state.skip.Substring(0, 7)) failed; try again with: reb retry $($environment.name)" }
        else { Write-Log "$($environment.name): GitHub has no released version yet" }
        continue
      }
      if ($target -ne $state.current -or $state.deploying) {
        if (Update-ToVersion $environment $target) {
          $changed = $true
          if ($environment.name -eq 'production') { Update-Scripts $target }
        }
      } else {
        Test-RunningCopy $environment $state
      }
    } catch {
      # One copy's problem must not stop the other copy's update.
      Write-Log "$($environment.name): $($_.Exception.Message)"
    }
  }
  if ($changed) {
    Remove-OldReleases
    # Keeps the disk from filling up; two weeks of cache makes builds quick.
    Invoke-Program 'docker' @('builder', 'prune', '-f', '--filter', 'until=336h') -AllowFailure | Out-Null
  }

  $heartbeat = Get-Setting 'heartbeatUrl' ''
  if ($heartbeat) {
    try { Invoke-RestMethod -Uri $heartbeat -TimeoutSec 20 | Out-Null } catch { Write-Log 'The heartbeat could not be sent' }
  }
}

# --- Nightly backup, restore, rollback ----------------------------------------------

function Invoke-NightlyBackup([string[]]$Names) {
  foreach ($environment in $script:Config.environments) {
    if ($Names -and $Names -notcontains $environment.name) { continue }
    if (-not $Names -and -not $environment.backup) { continue }
    $state = Get-State $environment
    if (-not $state.current) { continue }
    try {
      $file = Backup-Database $environment $state.current 'nightly'
      # A backup that was never restored is only a hope: load it, count, throw away.
      Import-Backup $environment $state.current $file 'backup_check'
      $tables = Invoke-InPostgres $environment $state.current ('echo ''select count(*) from information_schema.tables where table_schema = $$public$$'' | psql -At -U $POSTGRES_USER -d backup_check; ' +
        'dropdb --force -U $POSTGRES_USER backup_check') -Quiet
      if ([int]"$(@($tables)[0])".Trim() -lt 1) { throw 'The restored backup has no tables' }

      # WhatsApp flyers, PDFs and sheets: copies only what is new, never deletes.
      $media = Join-Path (Get-BackupDir $environment) 'media'
      New-Item -ItemType Directory -Force $media | Out-Null
      Invoke-Program 'docker' @('run', '--rm', '--user', 'root', '-v', "$($environment.project)_media:/from:ro", '-v', "${media}:/to",
        'postgres:16-alpine', 'sh', '-c', 'cp -ru /from/. /to/') | Out-Null

      $copyTo = Get-Setting 'backupCopyDir' ''
      if ($copyTo) {
        $target = Join-Path $copyTo $environment.name
        New-Item -ItemType Directory -Force (Join-Path $target 'media') | Out-Null
        Copy-Item $file $target -Force
        Get-ChildItem $target -Filter 'nightly-*.dump' | Sort-Object Name -Descending |
          Select-Object -Skip ([int](Get-Setting 'backupsToKeep' 30)) | Remove-Item -Force
        foreach ($item in Get-ChildItem $media -Recurse -File) {
          $destination = Join-Path (Join-Path $target 'media') $item.FullName.Substring($media.Length).TrimStart('\', '/')
          if ((Test-Path -LiteralPath $destination) -and (Get-Item -LiteralPath $destination).Length -eq $item.Length) { continue }
          New-Item -ItemType Directory -Force (Split-Path $destination) | Out-Null
          Copy-Item $item.FullName $destination -Force
        }
      }
      Write-Log "$($environment.name): backup made and checked: $(Split-Path $file -Leaf)"
    } catch {
      Write-Log "Backup error: $($_.Exception.Message)"
      Send-Alert "The backup of $($environment.name) failed. Look at the log on the server."
    }
  }
  Get-ChildItem (Join-Path $script:Root 'logs') -Filter 'reb-*.log' |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-180) } | Remove-Item -Force
}

function Invoke-Restore($Environment, [string]$File) {
  $state = Get-State $Environment
  if (-not $state.current) { throw "$($Environment.name) has not been installed yet" }
  $sha = $state.current
  Stop-Apps $Environment $sha
  Start-Postgres $Environment $sha
  Complete-Undo $Environment $state $sha
  $safety = Backup-Database $Environment $sha 'before-restore'
  Write-Log "Today's data was saved first as $(Split-Path $safety -Leaf)"
  try {
    Restore-Database $Environment $sha $File
    Write-Log "Restored $(Split-Path $File -Leaf)"
  } finally {
    # Also after a failed restore: the live database was not touched then.
    # A copy that is switched off stays off: its WhatsApp login may be in use elsewhere.
    if ($state.stopped) { Write-Log "$($Environment.name) is still switched off. Start it with: reb start $($Environment.name)" }
    else { Start-Copy $Environment $state }
  }
}

function Invoke-Rollback($Environment) {
  $state = Get-State $Environment
  if (-not $state.previous) { throw "$($Environment.name) has no earlier version to go back to" }
  if ($state.stopped) { throw "$($Environment.name) is switched off. Start it first with: reb start $($Environment.name)" }
  $bad = $state.current
  if (-not (Update-ToVersion $Environment $state.previous)) { throw 'Going back did not work; see the log' }
  $state = Get-State $Environment
  # Stay here until GitHub releases something newer than the version we left.
  $state.skip = $bad
  $state.previous = $null
  Save-State $Environment $state
}
