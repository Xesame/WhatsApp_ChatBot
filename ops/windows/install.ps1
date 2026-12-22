# Installs the server on a Windows PC. Safe to run again: it only adds what is
# missing and never changes existing settings, keys or data.
#
#   git clone https://github.com/Xesame/WhatsApp_ChatBot C:\reb\repo
#   powershell -ExecutionPolicy Bypass -File C:\reb\repo\ops\windows\install.ps1
#
# What it leaves in C:\reb is described in README.md. Plain ASCII only (see reb-lib.ps1).
param(
  [string]$Root = 'C:\reb',
  # For test-install.ps1: no questions, no programs needed, nothing is started.
  [switch]$Unattended,
  [string]$TaskPrefix = 'Real Estate Bot'
)
$ErrorActionPreference = 'Stop'
$onWindows = [IO.Path]::DirectorySeparatorChar -eq '\'

function Say([string]$Text) { Write-Host "`n$Text" -ForegroundColor Cyan }
function Stop-Install([string]$Text) { Write-Host "`nSTOPPED: $Text" -ForegroundColor Red; exit 1 }

# Runs a program without letting PowerShell 5.1 turn its messages into errors.
function Invoke-Quiet([string]$Program, [string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  try { $out = @(& $Program @Arguments 2>&1 | ForEach-Object { "$_" }) } catch { $script:Exit = 1; return @("$_") }
  $script:Exit = $LASTEXITCODE
  return $out
}

# 64 random characters, 0-9 and a-f: safe in every file and address.
function New-Secret {
  $bytes = New-Object byte[] 32
  $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
  $generator.GetBytes($bytes)
  $generator.Dispose()
  return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Read-Key([string]$Question) {
  while ($true) {
    $secure = Read-Host $Question -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $text = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    if ($text -match '^[A-Za-z0-9._-]*$') { return $text }
    Write-Host 'That does not look like a key (letters, digits, dots and dashes only). Copy it again.'
  }
}

function Test-PortBusy([int]$Port) {
  try {
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, $Port)
    $listener.Start(); $listener.Stop(); return $false
  } catch { return $true }
}

$copies = @(
  @{ name = 'production'; web = 4173; api = 3101; db = 5441; capture = 1; backup = $true }
  @{ name = 'staging'; web = 4174; api = 3102; db = 5442; capture = 0; backup = $false }
)
$repo = Join-Path $Root 'repo'
$address = 'localhost'
$tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$hasTailscale = $false

# --- 1. Programs -----------------------------------------------------------------
if (-not $Unattended) {
  Say '1 of 6: checking the programs'
  if (-not $onWindows -or [Environment]::OSVersion.Version.Build -lt 17763) { Stop-Install 'This needs Windows 10 (version 1809 or newer) or Windows 11.' }
  $me = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
  if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'This window runs as administrator. Better: close it and open PowerShell the normal way,'
    Write-Host 'otherwise the automatic updates may not be allowed to use the files made here.'
    if ((Read-Host 'Continue anyway? Type yes') -ne 'yes') { exit 1 }
  }
  Invoke-Quiet 'git' @('--version') | Out-Null
  if ($Exit -ne 0) { Stop-Install 'Git is missing. Install it from https://git-scm.com/download/win, open a new PowerShell window and run this again.' }
  $os = @(Invoke-Quiet 'docker' @('info', '--format', '{{.OSType}}'))
  if ($Exit -ne 0) { Stop-Install 'Docker is not running. Install Docker Desktop, open it, wait for "Engine running" and run this again.' }
  if ("$($os[-1])".Trim() -ne 'linux') { Stop-Install 'Docker is set to Windows containers. Right-click its icon near the clock, choose "Switch to Linux containers" and run this again.' }
  if (-not (Test-Path (Join-Path $repo '.git'))) { Stop-Install "The program files are not in $repo. Do the git clone step first." }
  $free = (Get-PSDrive -Name $Root.Substring(0, 1)).Free / 1GB
  if ($free -lt 30) { Write-Host ("Warning: only {0:n0} GB free on this disk; 30 GB or more is better." -f $free) -ForegroundColor Yellow }

  if (Test-Path $tailscale) {
    $ip = @(Invoke-Quiet $tailscale @('ip', '-4'))
    if ($Exit -eq 0 -and "$($ip[0])".Trim() -match '^100(\.\d{1,3}){3}$') { $address = "$($ip[0])".Trim(); $hasTailscale = $true }
    else { Stop-Install 'Tailscale is installed but not signed in. Click its icon near the clock, sign in and run this again.' }
  } else {
    Write-Host 'Tailscale is not installed, so the bot will only open on this PC itself.' -ForegroundColor Yellow
    if ((Read-Host 'Continue without it? Type yes') -ne 'yes') { exit 1 }
  }
  Write-Host 'All good.'
}

# --- 2. Folders and settings -------------------------------------------------------
Say '2 of 6: folders and settings'
foreach ($folder in 'releases', 'logs', 'backups', 'production', 'staging', 'ops') {
  New-Item -ItemType Directory -Force (Join-Path $Root $folder) | Out-Null
}
if ($onWindows) {
  # The settings hold keys, and backups hold the WhatsApp login: only this Windows
  # user, administrators and Windows itself may open the folder.
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Invoke-Quiet 'icacls' @($Root, '/inheritance:r', '/grant:r', "*${user}:(OI)(CI)F", '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F') | Out-Null
  if ($Exit -ne 0) { Stop-Install "Could not protect the folder $Root." }
}
if (Test-Path (Join-Path $repo '.git')) {
  # Windows must not change line endings (the files run inside Linux containers).
  Invoke-Quiet 'git' @('-C', $repo, 'config', 'core.autocrlf', 'false') | Out-Null
  Invoke-Quiet 'git' @('-C', $repo, 'config', 'core.longpaths', 'true') | Out-Null
}
# Later versions of these scripts arrive with each production update, so an older
# copy from the repo folder must not replace them.
foreach ($file in Get-ChildItem $PSScriptRoot -Filter '*.ps1') {
  $target = Join-Path (Join-Path $Root 'ops') $file.Name
  if (-not (Test-Path $target)) { Copy-Item $file.FullName $target }
}
[IO.File]::WriteAllText((Join-Path $Root 'reb.cmd'), "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0ops\reb.ps1`" %*`r`n")

$configFile = Join-Path $Root 'config.json'
if (Test-Path $configFile) { Write-Host 'config.json exists already; kept as it is.' }
else {
  $copyTo = ''
  if (-not $Unattended) {
    Write-Host 'Backups are kept on this PC. A second place protects you if its disk breaks:'
    Write-Host 'a USB disk (for example E:\reb-backup) or a synced folder (Google Drive, OneDrive).'
    Write-Host 'It must be private: backups contain the listings and the WhatsApp login.'
    while ($true) {
      $copyTo = (Read-Host 'Folder for the second copy (press Enter to skip for now)').Trim().Trim('"')
      if (-not $copyTo) { break }
      try { New-Item -ItemType Directory -Force $copyTo | Out-Null; break } catch { Write-Host 'That folder cannot be made. Try another.' }
    }
  }
  $environments = @($copies | ForEach-Object {
      [ordered]@{ name = $_.name; branch = "release/$($_.name)"; project = "reb-$($_.name)"; url = "http://${address}:$($_.web)"; backup = $_.backup }
    })
  $json = [ordered]@{ backupCopyDir = $copyTo; alertUrl = ''; heartbeatUrl = ''; environments = $environments } | ConvertTo-Json -Depth 5
  [IO.File]::WriteAllText($configFile, $json)
}

# --- 3. Secrets --------------------------------------------------------------------
Say '3 of 6: passwords and AI keys'
$missing = @($copies | Where-Object { -not (Test-Path (Join-Path $Root "$($_.name)/.env")) })
if ($missing.Count -eq 0) { Write-Host 'Both copies have their settings already; kept as they are.' }
else {
  foreach ($copy in $missing) {
    if ($Unattended) { continue }
    Invoke-Quiet 'docker' @('volume', 'inspect', "reb-$($copy.name)_pgdata") | Out-Null
    if ($Exit -eq 0) {
      Stop-Install ("There is already a $($copy.name) database on this PC, but its settings file $Root\$($copy.name)\.env is gone. " +
        'Put your saved copy of that file back; a new one could not open the database.')
    }
    foreach ($port in $copy.web, $copy.api, $copy.db) {
      if (Test-PortBusy $port) { Stop-Install "Another program on this PC uses port $port. Close it (or an older copy of the bot) and run this again." }
    }
  }
  $keys = [ordered]@{ GEMINI_API_KEY = ''; GROQ_API_KEY = ''; OPENROUTER_API_KEY = '' }
  if (-not $Unattended) {
    Write-Host 'Paste each key and press Enter. Nothing shows while you paste; that is normal.'
    $keys.GEMINI_API_KEY = Read-Key 'Gemini key (from aistudio.google.com)'
    $keys.GROQ_API_KEY = Read-Key 'Groq key (optional, Enter to skip)'
    $keys.OPENROUTER_API_KEY = Read-Key 'OpenRouter key (optional, Enter to skip)'
    if (-not $keys.GEMINI_API_KEY) { Write-Host 'No Gemini key: messages are saved but not read until you add one.' -ForegroundColor Yellow }
  }
  foreach ($copy in $missing) {
    $lines = @(
      "# Settings of the $($copy.name) copy, made by install.ps1. Keep a private copy of this"
      '# file somewhere safe: without it a backup cannot be used fully. Never share it.'
      "APP_ENV=$($copy.name)"
      "PUBLIC_URL=http://${address}:$($copy.web)"
      "WEB_HOST_PORT=$($copy.web)"
      "API_HOST_PORT=$($copy.api)"
      "DB_HOST_PORT=$($copy.db)"
      '# 1 = connects to WhatsApp. Never 1 in both copies with the same number.'
      "CAPTURE_REPLICAS=$($copy.capture)"
      "POSTGRES_PASSWORD=$(New-Secret)"
      "AUTH_SECRET=$(New-Secret)"
      '# Never change this one: the same sender would look like a new one.'
      "SENDER_HASH_SALT=$(New-Secret)"
    )
    foreach ($key in $keys.Keys) { $lines += "$key=$($keys[$key])" }
    [IO.File]::WriteAllText((Join-Path $Root "$($copy.name)/.env"), ($lines -join "`n") + "`n")
  }
  Write-Host 'Settings made for: ' ($missing.name -join ', ')
}

# --- 4. Automatic updates and backups ------------------------------------------------
Say '4 of 6: automatic updates and nightly backups'
if ($onWindows) {
  function Register-Job([string]$Title, [string]$Arguments, $Trigger, [int]$Hours) {
    # conhost --headless: no black window flashes up every 2 minutes.
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
      (Join-Path $Root 'ops\reb.ps1') + '" ' + $Arguments + ' -Background')
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -ExecutionTimeLimit (New-TimeSpan -Hours $Hours)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName "$TaskPrefix $Title" -Action $action -Trigger $Trigger -Settings $settings -Principal $principal -Force | Out-Null
  }
  try {
    # Starts in 15 minutes, so it does not get in the way of the first installation.
    Register-Job 'update' 'update' (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(15) -RepetitionInterval (New-TimeSpan -Minutes 2)) 3
    Register-Job 'backup' 'backup' (New-ScheduledTaskTrigger -Daily -At '04:30') 3
  } catch { Stop-Install "Windows did not accept the automatic jobs: $($_.Exception.Message)" }
  Write-Host 'Looks for a new version every 2 minutes; backs up every night at 04:30.'
} else { Write-Host 'Skipped (not Windows).' }
if ($Unattended) { exit 0 }

if ((Read-Host 'Keep this PC awake all the time while plugged in (needed for a server)? Type yes') -eq 'yes') {
  Invoke-Quiet 'powercfg' @('/change', 'standby-timeout-ac', '0') | Out-Null
  Invoke-Quiet 'powercfg' @('/change', 'hibernate-timeout-ac', '0') | Out-Null
}

# --- 5. Private address ----------------------------------------------------------------
Say '5 of 6: private address'
if ($hasTailscale) {
  foreach ($copy in $copies) {
    # Straight to the screen: the first time, Tailscale may show a link to allow this.
    & $tailscale serve --bg "--tcp=$($copy.web)" "tcp://127.0.0.1:$($copy.web)"
    if ($LASTEXITCODE -ne 0) { Stop-Install 'Tailscale did not accept the address. Read its message above, then run this again.' }
  }
} else { Write-Host 'Skipped: no Tailscale.' }

# --- 6. First start ----------------------------------------------------------------------
Say '6 of 6: downloading and starting the bot (10 to 30 minutes the first time)'
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'ops\reb.ps1') update
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'ops\reb.ps1') status

$waiting = @($copies | Where-Object {
    $file = Join-Path $Root "$($_.name)/state.json"
    -not (Test-Path $file) -or -not (Get-Content $file -Raw | ConvertFrom-Json).current
  } | ForEach-Object { $_.name })
if ($waiting.Count -gt 0) {
  Stop-Install ("Not running yet: $($waiting -join ' and '). The reason is a few lines above and in $Root\logs. " +
    "After fixing it, run: $Root\reb retry $($waiting[0])")
}

Say 'Installed.'
Write-Host "Now make your login (you choose the password, at least 10 characters):"
Write-Host "  $Root\reb login production YOUR-EMAIL `"YOUR NAME`""
Write-Host "  $Root\reb login staging YOUR-EMAIL `"YOUR NAME`""
foreach ($copy in $copies) { Write-Host ("{0,-11} http://{1}:{2}" -f $copy.name, $address, $copy.web) }
Write-Host "Keep a private copy of $Root\production\.env and $Root\staging\.env (not in chat or e-mail)."
