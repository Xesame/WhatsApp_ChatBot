# Tests the whole update cycle with a small stand-in app and a pretend GitHub (a
# folder), but with real git, real Docker and a real Postgres. Takes about 2 minutes.
#
#   powershell -ExecutionPolicy Bypass -File ops\windows\test.ps1
#
# It uses its own temporary folder, project names and ports, and removes them at
# the end. It never touches an installed bot. CI runs it on every push.
$ErrorActionPreference = 'Stop'
$work = Join-Path ([IO.Path]::GetTempPath()) ('reb-test-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$root = Join-Path $work 'server'
$source = Join-Path $work 'source'
$github = Join-Path $work 'github.git'
$id = Split-Path $work -Leaf
$script:failures = 0
$shell = (Get-Process -Id $PID).Path

function Check([string]$What, [bool]$Ok) {
  if ($Ok) { Write-Host "  ok    $What" -ForegroundColor Green }
  else { Write-Host "  FAIL  $What" -ForegroundColor Red; $script:failures++ }
}
function Step([string]$What) { Write-Host "`n$What ($([int]$watch.Elapsed.TotalSeconds)s)" }
function Git-Source {
  $ErrorActionPreference = 'Continue'
  $out = & git -C $source -c user.name=test -c user.email=test@example.com @args 2>&1 | ForEach-Object { "$_" }
  if ($LASTEXITCODE -ne 0) { throw "git $args failed: $out" }
  $out
}
function Put([string]$File, [string]$Text) {
  $path = Join-Path $source $File
  New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
  [IO.File]::WriteAllText($path, $Text.Replace("`r`n", "`n"))
}
function Put-Raw([string]$Path, [string]$Text) {
  New-Item -ItemType Directory -Force (Split-Path $Path) | Out-Null
  [IO.File]::WriteAllText($Path, $Text)
}
# As if an update was interrupted after changing the database.
function Set-Interrupted([string]$Skip) {
  $state = State 'production'
  $dump = @(Get-ChildItem (Join-Path $root 'backups/production') -Filter 'nightly-*.dump')[-1].FullName
  $state.deploying = [pscustomobject]@{ sha = $seven; backup = $dump; phase = 'before-whatsapp' }
  if ($Skip) { $state.skip = $Skip }
  $state | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $root 'production/state.json')
  Sql 'production' 'drop table units' | Out-Null
}
# What the GitHub workflow does after the tests pass.
function Release([string]$Message, [string[]]$To) {
  Git-Source add -A | Out-Null
  Git-Source commit -q --allow-empty -m $Message | Out-Null
  foreach ($copy in $To) { Git-Source push -q -f origin "HEAD:refs/heads/release/$copy" | Out-Null }
  return @(Git-Source rev-parse HEAD)[-1]
}
function Reb {
  $ErrorActionPreference = 'Continue'
  $out = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'ops/reb.ps1') -Root $root @args 2>&1 | ForEach-Object { "$_" }
  $script:rebExit = $LASTEXITCODE
  return ($out -join "`n")
}
function State([string]$Copy) { Get-Content (Join-Path $root "$Copy/state.json") -Raw | ConvertFrom-Json }
function Container([string]$Copy, [string]$Service) {
  "$(docker ps -q --filter "label=com.docker.compose.project=$id-$Copy" --filter "label=com.docker.compose.service=$Service")".Trim()
}
function Sql([string]$Copy, [string]$Query) {
  "$(docker exec (Container $Copy 'postgres') psql -At -U reb -d reb -c $Query)".Trim()
}
function Remove-Images {
  $ErrorActionPreference = 'Continue'
  $images = @(docker images $id --format '{{.Repository}}:{{.Tag}}')
  if ($images) { docker rmi -f $images 2>&1 | Out-Null }
}
function Running-Version([string]$Copy) { "$(docker exec (Container $Copy 'api') cat /version.txt)".Trim() }

$watch = [Diagnostics.Stopwatch]::StartNew()
try {
  Step 'Preparing the stand-in app'
  New-Item -ItemType Directory -Force $source | Out-Null
  & git init -q --bare $github
  & git init -q $source
  Git-Source config core.autocrlf false | Out-Null
  Git-Source remote add origin $github | Out-Null
  Put 'Dockerfile' "FROM postgres:16-alpine`nCOPY version.txt migrate.sql healthy.txt /`nRUN test ! -s /nobuild.txt`nCOPY media.txt /media/media.txt`n"
  Put 'media.txt' 'a flyer'
  Put 'version.txt' 'one'
  Put 'healthy.txt' 'api worker web chatbot capture'
  Put 'migrate.sql' 'create table if not exists units (id int); create table if not exists wa_connections (last_connected_at timestamptz, last_disconnected_at timestamptz, state text);'
  $app = @'
x-app: &app
  build: .
  image: ${APP_IMAGE:-reb-test:local}
  stop_grace_period: 0s
  depends_on:
    postgres: { condition: service_healthy }
    migrate: { condition: service_completed_successfully }
services:
  postgres:
    image: postgres:16-alpine
    environment: { POSTGRES_USER: reb, POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}", POSTGRES_DB: reb }
    volumes: [ "pgdata:/var/lib/postgresql/data" ]
    healthcheck: { test: [CMD-SHELL, "pg_isready -h 127.0.0.1 -U reb -d reb"], interval: 1s, retries: 30 }
  migrate:
    <<: *app
    depends_on: { postgres: { condition: service_healthy } }
    environment: { PGPASSWORD: "${POSTGRES_PASSWORD}" }
    entrypoint: [psql, -v, ON_ERROR_STOP=1, -h, postgres, -U, reb, -d, reb, -f, /migrate.sql]
'@
  foreach ($service in 'api', 'worker', 'web', 'chatbot', 'capture') {
    $app += "`n  ${service}:`n    <<: *app`n    entrypoint: [sleep, '100000']`n" +
    "    healthcheck: { test: [CMD-SHELL, 'grep -qw $service /healthy.txt'], interval: 1s, retries: 2 }"
    if ($service -eq 'capture') { $app += "`n    deploy: { replicas: `"`${CAPTURE_REPLICAS:-1}`" }`n    volumes: [ `"media:/media`" ]" }
  }
  $app += "`nvolumes: { pgdata: , media: }`n"
  Put 'docker-compose.yml' $app
  foreach ($file in Get-ChildItem $PSScriptRoot -Filter '*.ps1') { Put "ops/windows/$($file.Name)" ([IO.File]::ReadAllText($file.FullName)) }

  foreach ($folder in 'releases', 'logs', 'backups', 'production', 'staging', 'offsite', 'ops') { New-Item -ItemType Directory -Force (Join-Path $root $folder) | Out-Null }
  Copy-Item (Join-Path $PSScriptRoot '*.ps1') (Join-Path $root 'ops')
  [IO.File]::WriteAllText((Join-Path $root 'production/.env'), "POSTGRES_PASSWORD=test-password`nCAPTURE_REPLICAS=1`n")
  [IO.File]::WriteAllText((Join-Path $root 'staging/.env'), "POSTGRES_PASSWORD=test-password`nCAPTURE_REPLICAS=0`n")
  @{
    healthTimeoutSeconds = 15; whatsappAlertRounds = 2; imageName = $id; backupsToKeep = 2; backupCopyDir = (Join-Path $root 'offsite')
    environments = @(
      @{ name = 'staging'; branch = 'release/staging'; project = "$id-staging"; url = 'http://staging'; backup = $false }
      @{ name = 'production'; branch = 'release/production'; project = "$id-production"; url = 'http://production'; backup = $true }
    )
  } | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $root 'config.json')

  Step '1. First installation of both copies'
  $one = Release 'one' 'staging', 'production'
  $ErrorActionPreference = 'Continue'; & git clone -q $github (Join-Path $root 'repo') 2>&1 | Out-Null; $ErrorActionPreference = 'Stop'
  $out = Reb update
  Check 'staging runs version one' ((State 'staging').current -eq $one -and (Running-Version 'staging') -eq 'one')
  Check 'production runs version one' ((State 'production').current -eq $one -and (Running-Version 'production') -eq 'one')
  Check 'WhatsApp runs on production only' ((Container 'production' 'capture') -and -not (Container 'staging' 'capture'))
  Check 'both use the same image' ((docker inspect -f '{{.Image}}' (Container 'production' 'api')) -eq (docker inspect -f '{{.Image}}' (Container 'staging' 'api')))
  if ($script:failures) { Write-Host $out }
  Sql 'production' 'insert into units values (1), (2)' | Out-Null

  Step '2. Nothing new: nothing restarts'
  $before = Container 'production' 'api'
  Reb update | Out-Null
  Check 'same container still running' ((Container 'production' 'api') -eq $before)

  Step '3. A new version goes to staging only, then to production'
  Put 'version.txt' 'two'
  Put 'migrate.sql' 'create table if not exists units (id int); create table if not exists added_in_two (id int);'
  $two = Release 'two' 'staging'
  Reb update | Out-Null
  Check 'staging runs version two' ((Running-Version 'staging') -eq 'two')
  Check 'production still runs version one' ((Running-Version 'production') -eq 'one')
  $two = Release 'merge of two' 'production'   # another commit with the same content
  $out = Reb update
  Check 'production runs version two' ((Running-Version 'production') -eq 'two' -and (State 'production').current -eq $two)
  Check 'the tested image was reused, not rebuilt' ($out -notmatch 'Building')
  Check 'the listings are still there' ((Sql 'production' 'select count(*) from units') -eq '2')
  Check 'a backup was made before the update' (@(Get-ChildItem (Join-Path $root 'backups/production') -Filter 'before-update-*.dump').Count -eq 1)

  Step '4. A version that changes the database and then does not start'
  Put 'version.txt' 'three'
  Put 'healthy.txt' 'worker web chatbot capture'
  Put 'migrate.sql' 'drop table units; create table broken (id int);'
  $three = Release 'three' 'production'
  $out = Reb update
  Check 'production went back to version two' ((Running-Version 'production') -eq 'two' -and (State 'production').current -eq $two)
  Check 'the database was put back' ((Sql 'production' 'select count(*) from units') -eq '2' -and (Sql 'production' "select count(*) from pg_tables where tablename = 'broken'") -eq '0')
  Check 'WhatsApp runs again' ([bool](Container 'production' 'capture'))
  Check 'an alert was raised' ($out -match 'ALERT: production could not update')
  $before = Container 'production' 'api'
  Reb update | Out-Null
  Check 'the broken version is not tried again' ((Container 'production' 'api') -eq $before)

  Step '5. A version that cannot be built, and a migration that fails'
  Put 'healthy.txt' 'api worker web chatbot capture'
  Put 'migrate.sql' 'select 1;'
  Put 'Dockerfile' "FROM postgres:16-alpine`nRUN false`n"
  Release 'four' 'production' | Out-Null
  Reb update | Out-Null
  Check 'production is untouched' ((Running-Version 'production') -eq 'two' -and (Container 'production' 'api') -eq $before)
  Put 'Dockerfile' "FROM postgres:16-alpine`nCOPY version.txt migrate.sql healthy.txt /`nCOPY media.txt /media/media.txt`n"
  Put 'version.txt' 'five'
  Put 'migrate.sql' 'insert into units values (99); select broken_on_purpose;'
  Release 'five' 'production' | Out-Null
  Reb update | Out-Null
  Check 'a failed migration is undone' ((Running-Version 'production') -eq 'two' -and (Sql 'production' 'select count(*) from units') -eq '2')

  Step '6. Only WhatsApp fails: the version goes back, the data stays'
  Put 'version.txt' 'six'
  Put 'healthy.txt' 'api worker web chatbot'
  # Safe to repeat, like the real migrations: Compose runs the step again for WhatsApp.
  Put 'migrate.sql' 'insert into units select 3 where not exists (select 1 from units where id = 3);'
  Release 'six' 'production' | Out-Null
  Reb update | Out-Null
  Check 'version two runs with the newest data' ((Running-Version 'production') -eq 'two' -and (Sql 'production' 'select count(*) from units') -eq '3')

  Step '7. Rollback by hand'
  Put 'version.txt' 'seven'
  Put 'healthy.txt' 'api worker web chatbot capture'
  Put 'migrate.sql' 'select 1;'
  $seven = Release 'seven' 'production'
  # As if the power went out while the files of this version were being written.
  Put-Raw (Join-Path $root "releases/$($seven.Substring(0, 12))/docker-compose.yml") 'half a file'
  Reb update | Out-Null
  Check 'version seven runs' ((Running-Version 'production') -eq 'seven')
  Reb rollback production -Yes | Out-Null
  Check 'back on version two' ((Running-Version 'production') -eq 'two')
  Reb update | Out-Null
  Check 'and it stays there' ((Running-Version 'production') -eq 'two')
  Reb retry production | Out-Null
  Check 'retry installs version seven again' ((Running-Version 'production') -eq 'seven')

  Step '8. Nightly backup and restore'
  $out = Reb backup
  Check 'the backup was made and test-restored' ($rebExit -eq 0 -and $out -match 'backup made and checked')
  $file = @(Get-ChildItem (Join-Path $root 'backups/production') -Filter 'nightly-*.dump')[-1]
  Check 'the second place has the database and the files' ((Test-Path (Join-Path $root "offsite/production/$($file.Name)")) -and (Test-Path (Join-Path $root 'offsite/production/media/media.txt')))
  Check 'the check left nothing behind' ((Sql 'production' "select count(*) from pg_database where datname = 'backup_check'") -eq '0')
  Check 'only the newest backups are kept' (@(Get-ChildItem (Join-Path $root 'backups/production') -Filter 'before-update-*.dump').Count -eq 2)
  Sql 'production' 'delete from units' | Out-Null
  Reb restore production $file.Name -Yes | Out-Null
  Check 'the deleted listings are back' ((Sql 'production' 'select count(*) from units') -eq '3')
  [IO.File]::WriteAllText((Join-Path $root 'backups/production/damaged.dump'), 'this is not a backup')
  $out = Reb restore production damaged.dump -Yes
  Check 'a damaged backup is refused and the data stays' ($rebExit -ne 0 -and (Sql 'production' 'select count(*) from units') -eq '3' -and [bool](Container 'production' 'api'))

  Step '9. Interrupted update, stop and start, WhatsApp alert, status'
  Set-Interrupted $three
  Reb update | Out-Null
  Check 'the half-done update was undone and finished' ((Sql 'production' 'select count(*) from units') -eq '3' -and -not (State 'production').deploying)
  Check 'and the version that failed before is still skipped' ((State 'production').skip -eq $three)
  Set-Interrupted
  Reb start production | Out-Null
  Sql 'production' 'insert into units values (4)' | Out-Null
  Reb update | Out-Null
  Check 'after a start by hand, newer listings are not overwritten' ((Sql 'production' 'select count(*) from units') -eq '4')
  Sql 'production' "insert into wa_connections values (null, null, 'awaiting_pairing')" | Out-Null
  Reb update | Out-Null
  Check 'waiting for the first QR scan is not a problem' ((State 'production').whatsappDown -eq 0)
  Sql 'production' "update wa_connections set state = 'reconnecting'" | Out-Null
  Check 'a short WhatsApp interruption raises no alert' ((Reb update) -notmatch 'not connected to WhatsApp')
  Check 'a lasting one does' ((Reb update) -match 'ALERT: production is not connected to WhatsApp')
  Check 'but only once' ((Reb update) -notmatch 'ALERT')
  Sql 'production' "update wa_connections set state = 'open'" | Out-Null
  Check 'and says when it is back' ((Reb update) -match 'is connected to WhatsApp again')
  Reb stop production | Out-Null
  Reb update | Out-Null
  Check 'a stopped copy stays off' (-not (Container 'production' 'api'))
  $dump = @(Get-ChildItem (Join-Path $root 'backups/production') -Filter 'nightly-*.dump')[-1].Name
  Reb restore production $dump -Yes | Out-Null
  Check 'also after a restore' ($rebExit -eq 0 -and -not (Container 'production' 'api') -and -not (Container 'production' 'capture'))
  Reb rollback production -Yes | Out-Null
  Check 'and a rollback is refused' ($rebExit -ne 0 -and -not (Container 'production' 'capture'))
  # As if someone cleaned up Docker while the copy was off.
  Remove-Images
  Reb start production | Out-Null
  $out = Reb status
  Check 'start and status work' ($rebExit -eq 0 -and $out -match 'production: healthy' -and $out -match 'staging: healthy')
  $settings = Join-Path $root 'production/.env'
  [IO.File]::WriteAllText($settings, [IO.File]::ReadAllText($settings).Replace('CAPTURE_REPLICAS=1', 'CAPTURE_REPLICAS=0'))
  Reb start production | Out-Null
  Check 'switching WhatsApp off in the settings really stops it' ((Container 'production' 'api') -and -not (Container 'production' 'capture'))
  Reb nonsense | Out-Null
  Check 'an unknown command is refused' ($rebExit -ne 0)
} catch {
  $script:failures++
  Write-Host "The test itself stopped: $($_.Exception.Message) $($_.ScriptStackTrace)" -ForegroundColor Red
} finally {
  $ErrorActionPreference = 'Continue'
  if ($script:failures) {
    Write-Host "`nServer log:"
    Get-ChildItem (Join-Path $root 'logs') -ErrorAction SilentlyContinue | ForEach-Object { Get-Content $_.FullName -Tail 80 }
  }
  foreach ($copy in 'production', 'staging') {
    $containers = @(docker ps -aq --filter "label=com.docker.compose.project=$id-$copy")
    if ($containers) { docker rm -f $containers | Out-Null }
    $volumes = @(docker volume ls -q --filter "label=com.docker.compose.project=$id-$copy")
    if ($volumes) { docker volume rm $volumes | Out-Null }
    $networks = @(docker network ls -q --filter "label=com.docker.compose.project=$id-$copy")
    if ($networks) { docker network rm $networks | Out-Null }
  }
  Remove-Images
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "`n$([int]$watch.Elapsed.TotalSeconds) seconds, $($script:failures) failed"
if ($script:failures) { exit 1 }
