# The OttoTester helper, in an install folder, on Windows.
#
#   .\ottotester.ps1 start   start OttoTester and wait until it answers
#   .\ottotester.ps1 stop    stop it; everything it saved is kept
#   .\ottotester.ps1 logs    follow the app's log (Ctrl-C to leave)
#   .\ottotester.ps1 demo    start the demo app and set up a workspace to test it
#   .\ottotester.ps1 backup  save the database, saved files and settings in one
#                            file in backups\
#   .\ottotester.ps1 restore [file] [--yes]
#                            put the install back as a backup has it; with no
#                            file, list the backups
#   .\ottotester.ps1 update [vX.Y.Z] [--yes]
#                            move to the newest release, or to that exact one
#   .\ottotester.ps1 uninstall [--yes]
#                            remove OttoTester and everything it saved, for good
#
# The installer copies this out of the release image, so it always matches
# the installed version. The bash version is `ottotester`.
#
# Docker's commands are checked by their exit code, which PowerShell does not
# turn into an error on its own, so a failed `docker compose` never reports
# success.

param([string]$Command = '', [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest = @())
# Where the command was run from, read before moving into the install
# folder: restore reads a relative path from there.
$CallerDir = (Get-Location).ProviderPath
Set-Location $PSScriptRoot

# A setting from .env, or from the settings file $File.
function Get-Setting([string]$Name, [string]$File = '.env') {
  $line = Get-Content -LiteralPath $File -Encoding UTF8 -ErrorAction SilentlyContinue | Where-Object { $_ -match "^$Name=(.*)$" } | Select-Object -Last 1
  if ($line -match "^$Name=(.*)$") { return $Matches[1] } else { return '' }
}

function Get-Port {
  $p = (Get-Setting 'OTTOTESTER_PORT') -replace '[^0-9]', ''
  if ($p) { return $p } else { return '8090' }
}

# True once the app answers within $Seconds. Each try is cut off after 5
# seconds, and the whole wait, tries and pauses together, ends at the
# deadline.
function Test-Answers([int]$Seconds) {
  $address = "http://localhost:$(Get-Port)"
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$address/api/health" | Out-Null
      return $true
    } catch { Start-Sleep -Seconds 5 }
  }
  return $false
}

function Wait-ForApp {
  if (Test-Answers 600) { return }
  Write-Host "OttoTester started but is not answering at http://localhost:$(Get-Port). See .\ottotester.ps1 logs"
  exit 1
}

# Stops with a message: what went wrong, then each line after it indented.
# An empty line is left out, so a reason that may be missing can be passed.
function Stop-With([string[]]$Lines) {
  Write-Host "x $($Lines[0])"
  foreach ($line in ($Lines | Select-Object -Skip 1)) { if ($line) { Write-Host "  $line" } }
  exit 1
}

# --- the install -------------------------------------------------

# The Compose project's name, worked out as Compose does: COMPOSE_PROJECT_NAME
# from the environment or .env, else the Compose file's own `name:`. Of this
# install, or of the settings file and Compose file a backup holds.
function Get-Project([string]$EnvFile = '.env', [string]$ComposeFile = 'docker-compose.yml') {
  $p = $env:COMPOSE_PROJECT_NAME
  if (-not $p) { $p = Get-Setting 'COMPOSE_PROJECT_NAME' $EnvFile }
  if (-not $p) {
    $line = Get-Content -LiteralPath $ComposeFile -Encoding UTF8 | Where-Object { $_ -match '^name: *([^ ]+)' } | Select-Object -First 1
    if ($line -match '^name: *([^ ]+)') { $p = $Matches[1] }
  }
  if ($p) { return $p } else { return 'ottotester-install' }
}

# True when a MongoDB address from .env points anywhere but the install's
# own `mongo` service. Such a database is never touched.
# An address with a user and password in it is still the install's own when
# its host is `mongo`.
# -notmatch ignores letter case, as the bash helper's check does.
function Test-OutsideDb([string]$Uri) { return ([bool]$Uri) -and ($Uri -notmatch '^mongodb://([^@/]*@)?mongo(:[0-9]+)?([/?]|$)') }

# The settings whose database is outside this install. By name only: an
# address can hold a password.
function Get-Outside { return @(@('MONGODB_URI', 'MONGODB_BI_URI') | Where-Object { Test-OutsideDb (Get-Setting $_) }) }

# The version the install runs, and where its images come from: the tag and
# the repository of the app's image.
# The address of the install's own database, signed in. The password is
# letters and digits only, so it goes in as is.
function Get-OwnDbUri([string]$User, [string]$Password, [string]$Db) { return "mongodb://${User}:${Password}@mongo:27017/${Db}?authSource=admin" }

# Step one of turning on the database password, as the bash helper's
# write_db_credentials does: .env gets the password and, for each database
# that is the install's own, its signed-in address, which an older release
# reads too, so it still connects after a rollback. Written in one step (a
# new file moved into place), so an interrupted run carries on next time.
# True when .env changed.
# $OnFail reports a failure: by default it stops and says nothing was
# changed; a restore passes its own, which names the backup of what was
# there before.
function Write-DbCredentials([scriptblock]$OnFail = { param([string[]]$Lines) Stop-With ($Lines + @('Nothing was changed.')) }) {
  $ownMain = -not (Test-OutsideDb (Get-Setting 'MONGODB_URI'))
  $ownBi = -not (Test-OutsideDb (Get-Setting 'MONGODB_BI_URI'))
  if (-not $ownMain -and -not $ownBi) { return $false }
  $user = Get-Setting 'MONGODB_USERNAME'
  if (-not $user) { $user = 'ottotester' }
  $password = Get-Setting 'MONGODB_PASSWORD'
  if (-not $password) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  }
  $main = Get-OwnDbUri $user $password 'ottotester'
  $bi = Get-OwnDbUri $user $password 'ottotester_bi'
  if ((Get-Setting 'MONGODB_PASSWORD') -eq $password -and (-not $ownMain -or (Get-Setting 'MONGODB_URI') -eq $main) -and (-not $ownBi -or (Get-Setting 'MONGODB_BI_URI') -eq $bi)) { return $false }
  $drop = @('MONGODB_PASSWORD=')
  if ($ownMain) { $drop += 'MONGODB_URI=' }
  if ($ownBi) { $drop += 'MONGODB_BI_URI=' }
  $lines = @(Get-Content -LiteralPath '.env' -Encoding UTF8 | Where-Object { $line = $_; -not ($drop | Where-Object { $line.StartsWith($_) }) })
  $lines += @('', "# The password of this install's own database, and its addresses. Made by ottotester.ps1.", "MONGODB_PASSWORD=$password")
  if ($ownMain) { $lines += "MONGODB_URI=$main" }
  if ($ownBi) { $lines += "MONGODB_BI_URI=$bi" }
  try {
    Copy-Item -LiteralPath '.env' -Destination '.env.new' -Force
    [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot '.env.new'), (($lines -join "`n") + "`n"))
    Move-Item -LiteralPath '.env.new' -Destination '.env' -Force
  } catch {
    Remove-Item -LiteralPath '.env.new' -Force -ErrorAction SilentlyContinue
    & $OnFail @('Could not write .env to turn on the database password.')
  }
  Write-Host 'The database password is saved in .env as MONGODB_PASSWORD.'
  return $true
}

# The rest of turning on the password, and the check every later run makes,
# as the bash helper's check_db_signin does: start the database with the
# password, then check it refuses a connection without it and that both
# addresses in .env sign in. Safe to repeat. True when all passed or there
# is nothing to check.
function Test-DbSignIn {
  if (-not (Get-Setting 'MONGODB_PASSWORD')) { return $true }
  if ((Test-OutsideDb (Get-Setting 'MONGODB_URI')) -and (Test-OutsideDb (Get-Setting 'MONGODB_BI_URI'))) { return $true }
  & cmd /c "docker compose up -d --no-deps mongo >nul 2>nul"
  if ($LASTEXITCODE -ne 0 -or -not (Wait-ForDb)) { Write-Host 'x Could not start the database with its password.'; return $false }
  & cmd /c "docker compose exec -T mongo mongosh --quiet --eval db.adminCommand({listDatabases:1}) <nul >nul 2>nul"
  if ($LASTEXITCODE -eq 0) { Write-Host 'x The database still lets anyone in without its password.'; return $false }
  foreach ($name in @('MONGODB_URI', 'MONGODB_BI_URI')) {
    $uri = Get-Setting $name
    if (Test-OutsideDb $uri) { continue }
    # Through the environment, never the command line.
    $env:DB_CHECK_URI = $uri
    try {
      & cmd /c 'docker compose exec -T -e DB_CHECK_URI mongo sh -c "mongosh $DB_CHECK_URI --quiet --eval db.runCommand({ping:1})" <nul >nul 2>nul'
      if ($LASTEXITCODE -ne 0) { Write-Host "x Could not sign in to the database with $name from .env."; return $false }
    } finally {
      Remove-Item Env:DB_CHECK_URI -ErrorAction SilentlyContinue
    }
  }
  return $true
}

# A database tool in the mongo container, signed in when the install has a
# password. The password is read inside the container, from mongo's own
# settings, so it is never on this machine's command line. No quotes inside
# the script: cmd and Windows split arguments by different rules.
$MongoTool = 'docker compose exec -T mongo sh -c "exec $0 ${MONGO_INITDB_ROOT_PASSWORD:+-u $MONGO_INITDB_ROOT_USERNAME -p $MONGO_INITDB_ROOT_PASSWORD --authenticationDatabase admin} $@"'

function Get-InstalledVersion {
  $image = @(Get-Images 'docker-compose.yml') | Select-Object -First 1
  if (-not $image) { return '' }
  return $image.Substring($image.LastIndexOf(':') + 1)
}
function Get-InstalledRepo {
  $image = @(Get-Images 'docker-compose.yml') | Select-Object -First 1
  if (-not $image) { return '' }
  return $image.Substring(0, $image.LastIndexOf(':'))
}

# Runs a Docker command quietly and says whether it worked. Its output goes
# nowhere, as in Get-Image: Windows PowerShell 5.1 turns a native program's
# error output into errors of its own.
function Test-Docker([string]$Arguments) {
  & cmd /c "docker $Arguments >nul 2>nul"
  return ($LASTEXITCODE -eq 0)
}

# Asks Docker something. `ok` is false when Docker didn't answer, which is
# never the same as an empty answer; `lines` holds the non-empty lines.
function Invoke-DockerQuery([string]$Arguments) {
  $out = @(& cmd /c "docker $Arguments 2>nul")
  return @{ ok = ($LASTEXITCODE -eq 0); lines = @($out | Where-Object { $_ }) }
}

# --- backup and restore ------------------------------------------

# A backup is one .tgz in backups\. It holds .env, docker-compose.yml,
# data.tar.gz (the saved files), database.archive.gz (from mongodump, when
# the database is this install's own), and $Manifest describing them: the
# format, the version, when it was made, whether the database is in it,
# which database settings point outside, and a SHA-256 checksum per part.
# The bash helper writes and reads the same format; keep the two in step.
#
# Docker's binary output and input go through `cmd /c` redirection, never
# through PowerShell, which would turn them into text. Those commands name
# files by paths relative to the install folder, so a space in the folder's
# own path never needs quoting.
$BackupFormat = '1'
$Manifest = 'ottotester-backup.txt'
# Windows' own tar, which reads paths with a drive letter.
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'

function Format-Size([long]$Bytes) {
  $units = @('bytes', 'KB', 'MB', 'GB', 'TB')
  $b = [double]$Bytes
  $i = 0
  while ($b -ge 1024 -and $i -lt 4) { $b /= 1024; $i++ }
  if ($i -eq 0) { return "$Bytes bytes" }
  return [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:0.0} {1}', $b, $units[$i])
}

function Get-Sha256([string]$Path) { return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() }

# True while a service of the install is running.
function Test-Running([string]$Service) { return ((Invoke-DockerQuery "compose ps --status running -q $Service").lines.Count -gt 0) }

# Waits up to two minutes for the database to say it is ready.
function Wait-ForDb {
  for ($i = 0; $i -lt 60; $i++) {
    if (((Invoke-DockerQuery 'compose ps mongo --format {{.Health}}').lines -join '') -eq 'healthy') { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}

# The last thing Docker said, from the file its errors went to, if any.
function Get-DockerSaid([string]$ErrFile) {
  $path = Join-Path $PSScriptRoot $ErrFile
  if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 0) {
    return "Docker said: $(@(Get-Content -LiteralPath $path) | Select-Object -Last 1)"
  }
  return ''
}

# Ends a step of a backup or a restore with a message, as lines, for the
# command that ran it to show with what it means there.
function Stop-Step([string[]]$Lines) { throw (($Lines | Where-Object { $_ }) -join "`n") }
function Get-StepLines($Failure) { return @($Failure.Exception.Message -split "`n") }

# The folder backups go in, readable by this user only. Everything made in
# it takes the same rule.
function New-BackupsFolder {
  $folder = Join-Path $PSScriptRoot 'backups'
  New-Item -ItemType Directory -Force -Path $folder -ErrorAction Stop | Out-Null
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & icacls $folder /inheritance:r /grant:r "*${me}:(OI)(CI)F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'icacls failed' }
  return $folder
}

# A working folder in backups\, by its path relative to the install folder.
function New-WorkFolder([string]$Prefix) {
  $name = "$Prefix$([guid]::NewGuid().ToString('N').Substring(0, 6))"
  New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot "backups\$name") -ErrorAction Stop | Out-Null
  return "backups\$name"
}

# The full path a new backup made at time $Stamp (yyyyMMdd-HHmmss) goes to.
function Get-BackupPath([string]$Stamp) {
  $version = (Get-InstalledVersion) -replace '[^A-Za-z0-9._-]', '-'
  if (-not $version) { $version = 'unknown' }
  return (Join-Path $PSScriptRoot "backups\ottotester-$version-$Stamp.tgz")
}

# Makes a backup at $File, made at time $Stamp, and says where it went on
# its last line. A failure ends it through Stop-Step, so the command that
# ran it can say what it means there. The finally block cleans up however it
# ends, Ctrl-C included.
#
# The app is paused while the database and the saved files are copied, so
# both are from one moment. The bundled database runs alone, with no replica
# set, so a dump taken while the app writes would not be. A stopped install
# has only its database started for the copy, and removed again after, as
# `stop` leaves it. The bash helper's make_backup does the same; keep the
# two in step.
function New-Backup([string]$File, [string]$Stamp) {
  $work = $null; $paused = $false; $started = $false
  $partial = "$File.partial"
  try {
    try { $folder = New-BackupsFolder } catch { Stop-Step @("Could not make the folder $(Join-Path $PSScriptRoot 'backups').", 'Nothing was written.') }
    try { $work = New-WorkFolder '.making-' } catch { Stop-Step @("Could not make a folder to work in, in $folder.", 'Nothing was written.') }
    $err = "$work\err"
    if (Test-Path -LiteralPath $File) { Stop-Step @("There is already a backup at $File.", 'Wait a second, then try again.', 'Nothing was written.') }

    $outside = @(Get-Outside)
    # Both databases outside: the bundled one holds nothing of this install's.
    $db = $outside.Count -lt 2

    if ($db -and -not (Test-Running 'mongo')) {
      Write-Host 'Starting the database to copy it...'
      $started = $true
      & cmd /c "docker compose up -d --no-deps mongo >nul 2>$err"
      if ($LASTEXITCODE -ne 0 -or -not (Wait-ForDb)) { Stop-Step @('Could not start the database to copy it.', (Get-DockerSaid $err), 'Nothing was written.') }
    }

    [long]$dbBytes = 0
    if ($db) {
      $out = @(& cmd /c "$MongoTool mongosh --quiet --eval print(db.adminCommand({listDatabases:1}).totalSize) <nul 2>$err")
      if ($LASTEXITCODE -ne 0) { Stop-Step @('Could not read how big the database is.', (Get-DockerSaid $err), 'Nothing was written.') }
      $digits = ($out -join '') -replace '[^0-9]', ''
      if ($digits) { $dbBytes = [long]$digits }
    }
    $out = @(& cmd /c "docker compose run --rm --no-deps -T --user 0 --entrypoint du app -sk /data <nul 2>$err")
    if ($LASTEXITCODE -ne 0) { Stop-Step @('Could not read how big the saved files are.', (Get-DockerSaid $err), 'Nothing was written.') }
    [long]$dataKb = 0
    $digits = (@($out | Where-Object { $_ }) | Select-Object -First 1) -replace '^([0-9]*).*$', '$1'
    if ($digits) { $dataKb = [long]$digits }
    $need = $dbBytes + $dataKb * 1024
    try { $free = ([System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($folder))).AvailableFreeSpace }
    catch { Stop-Step @("Could not tell how much free space there is in $folder.", 'Nothing was written.') }
    if ($free -lt $need) {
      Stop-Step @("There is not enough free space for a backup in $folder.", "It needs about $(Format-Size $need), and $(Format-Size $free) is free.", 'Nothing was written.')
    }

    if (Test-Running 'app') {
      Write-Host 'Pausing OttoTester while it is copied. It carries on afterwards.'
      $paused = $true
      & cmd /c "docker compose pause app >nul 2>$err"
      if ($LASTEXITCODE -ne 0) { Stop-Step @('Could not pause OttoTester to copy it.', (Get-DockerSaid $err), 'Nothing was written.') }
    }
    if ($db) {
      Write-Host 'Copying the database...'
      & cmd /c "$MongoTool mongodump --archive --gzip --quiet <nul >$work\database.archive.gz 2>$err"
      if ($LASTEXITCODE -ne 0) { Stop-Step @('Could not copy the database.', (Get-DockerSaid $err), 'Nothing was written.') }
    }
    # From inside a container, as root, as the bash helper must on Linux.
    Write-Host 'Copying the saved files...'
    & cmd /c "docker compose run --rm --no-deps -T --user 0 --entrypoint tar app -czf - -C /data . <nul >$work\data.tar.gz 2>$err"
    if ($LASTEXITCODE -ne 0) { Stop-Step @("Could not copy the saved files in $(Join-Path $PSScriptRoot 'data').", (Get-DockerSaid $err), 'Nothing was written.') }
    if ($paused) {
      if (-not (Test-Docker 'compose unpause app')) { Write-Host 'Could not resume OttoTester. Start it again with: .\ottotester.ps1 start' }
      $paused = $false
    }

    try { Copy-Item -LiteralPath '.env', 'docker-compose.yml' -Destination $work -ErrorAction Stop }
    catch { Stop-Step @('Could not copy .env and docker-compose.yml.', 'Nothing was written.') }
    $parts = @('.env', 'docker-compose.yml', 'data.tar.gz')
    if ($db) { $parts += 'database.archive.gz' }
    $lines = @(
      "format=$BackupFormat",
      "version=$(Get-InstalledVersion)",
      "made=$($Stamp.Substring(0, 4))-$($Stamp.Substring(4, 2))-$($Stamp.Substring(6, 2)) $($Stamp.Substring(9, 2)):$($Stamp.Substring(11, 2))",
      "database=$(if ($db) { 'yes' } else { 'no' })",
      "outside=$($outside -join ' ')")
    foreach ($part in $parts) { $lines += "part $(Get-Sha256 (Join-Path $PSScriptRoot "$work\$part")) $part" }
    [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot "$work\$Manifest"), (($lines -join "`n") + "`n"))
    & $Tar -czf $partial -C (Join-Path $PSScriptRoot $work) $Manifest @parts
    if ($LASTEXITCODE -ne 0) { Stop-Step @("Could not write the backup to $File.", 'Nothing was written.') }
    try { Move-Item -LiteralPath $partial -Destination $File -ErrorAction Stop }
    catch { Stop-Step @("Could not write the backup to $File.", 'Nothing was written.') }

    Write-Host "The backup holds this install's keys, in .env. Keep it where only you can get at it."
    if (-not $db) {
      Write-Host "The databases $($outside[0]) and $($outside[1]) point at are outside this install, so they are not in the backup. Back them up where they live."
    } elseif ($outside.Count -eq 1) {
      Write-Host "The database $($outside[0]) points at is outside this install, so it is not in the backup. Back it up where it lives."
    }
    Write-Host "Backup saved: $File ($(Format-Size (Get-Item -LiteralPath $File).Length))"
  } finally {
    if ($paused) { Test-Docker 'compose unpause app' | Out-Null }
    if ($started) { Test-Docker 'compose rm -sf mongo' | Out-Null }
    if ($work) { Remove-Item -LiteralPath (Join-Path $PSScriptRoot $work) -Recurse -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
  }
}

# Lists the backups in backups\, newest first by the time in their names.
function Show-Backups {
  $folder = Join-Path $PSScriptRoot 'backups'
  $files = @(Get-ChildItem -LiteralPath $folder -Filter 'ottotester-*.tgz' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^ottotester-.+-[0-9]{8}-[0-9]{6}[.]tgz$' })
  if ($files.Count -eq 0) {
    Write-Host "There are no backups in $folder."
    Write-Host 'Make one with: .\ottotester.ps1 backup'
    return
  }
  Write-Host "Backups in $folder, newest first:"
  # ottotester-<version>-<yyyyMMdd>-<HHmmss>.tgz
  $rows = foreach ($f in $files) {
    $rest = $f.Name.Substring('ottotester-'.Length)
    $rest = $rest.Substring(0, $rest.Length - '.tgz'.Length)
    $parts = $rest -split '-'
    $time = $parts[-1]; $day = $parts[-2]
    $version = ($parts[0..($parts.Count - 3)]) -join '-'
    [pscustomobject]@{ Stamp = "$day-$time"; File = $f; Version = $version; Day = $day; Time = $time }
  }
  foreach ($r in ($rows | Sort-Object Stamp -Descending)) {
    $made = "$($r.Day.Substring(0, 4))-$($r.Day.Substring(4, 2))-$($r.Day.Substring(6, 2)) $($r.Time.Substring(0, 2)):$($r.Time.Substring(2, 2))"
    Write-Host "  $($r.File.FullName)  ($($r.Version), made $made, $(Format-Size $r.File.Length))"
  }
  Write-Host 'To put one back, run: .\ottotester.ps1 restore <file>'
}

# Puts the install back as backup $File has it. Nothing changes until the
# whole file is read and checked and the person has said yes. Then what is
# here now is backed up, and only then is anything replaced: the database
# goes into new, empty storage, so nothing saved since the backup survives
# and an older MongoDB can start on it, and the data folder is emptied
# before the saved files go back. The helper that is running stays: an older
# backup's may not know restore at all. The bash helper's restore_from does
# the same; keep the two in step.
#
# What a backup holds is checked as untrusted: every part
# a plain file, the manifest consistent with what is there, the backup from
# this same install, and its Compose file exactly the one its release ships,
# so a crafted file can't run a Compose file of its own.
function Invoke-RestoreFrom([string]$File, [bool]$Yes) {
  $work = $null
  try {
    try { New-BackupsFolder | Out-Null; $work = New-WorkFolder '.restoring-' }
    catch { Stop-With @("Could not make a folder to work in, in $(Join-Path $PSScriptRoot 'backups').", 'Nothing was changed.') }
    $err = "$work\err"
    $stage = Join-Path $PSScriptRoot $work
    $notBackup = { param($Reason) Stop-With @("$File is not an OttoTester backup, or it is damaged.", $Reason, 'Nothing was changed.') }

    Write-Host "Checking $File..."
    $names = @(& $Tar -tzf $File 2>$null)
    if ($LASTEXITCODE -ne 0) { & $notBackup 'It could not be read as a .tgz file.' }
    foreach ($name in $names) {
      if (@($Manifest, '.env', 'docker-compose.yml', 'data.tar.gz', 'database.archive.gz') -cnotcontains $name) { & $notBackup "It holds $name, which a backup never does." }
    }
    # A link with a part's name would lead outside the folder it is unpacked
    # in. The long listing starts each plain file with "-".
    foreach ($line in @(& $Tar -tvzf $File 2>$null)) {
      if ($line -and -not $line.StartsWith('-')) { & $notBackup 'It holds something that is not a plain file.' }
    }
    & $Tar -xzf $File -C $stage 2>$null
    if ($LASTEXITCODE -ne 0) { & $notBackup 'It could not be unpacked.' }
    foreach ($name in $names) {
      $item = Get-Item -LiteralPath (Join-Path $stage $name) -Force -ErrorAction SilentlyContinue
      if (-not $item -or $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { & $notBackup 'It holds something that is not a plain file.' }
    }
    $manifestFile = Join-Path $stage $Manifest
    if (-not (Test-Path -LiteralPath $manifestFile)) { & $notBackup "It has no $Manifest." }
    $text = @(Get-Content -LiteralPath $manifestFile -Encoding UTF8)
    $value = { param($Key) $line = $text | Where-Object { $_.StartsWith("$Key=") } | Select-Object -First 1; if ($line) { $line.Substring($Key.Length + 1) } else { '' } }
    if ((& $value 'format') -ne $BackupFormat) { & $notBackup 'It is in a format this helper does not know.' }
    $version = & $value 'version'
    $made = & $value 'made'
    $db = & $value 'database'
    $outside = & $value 'outside'
    if (-not (Test-Release $version)) { & $notBackup "Its $Manifest names no OttoTester release." }
    if ($made -notmatch '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$') { & $notBackup "Its $Manifest does not say when it was made." }
    if (@('yes', 'no') -cnotcontains $db) { & $notBackup "Its $Manifest does not say whether the database is in it." }
    # The manifest has no checksum of its own, so what it says must agree with
    # what is there.
    if ($db -eq 'no' -and (Test-Path -LiteralPath (Join-Path $stage 'database.archive.gz'))) { & $notBackup "Its $Manifest says the database is not in it, but it holds one." }
    if (@('', 'MONGODB_URI', 'MONGODB_BI_URI', 'MONGODB_URI MONGODB_BI_URI') -cnotcontains $outside) { & $notBackup "Its $Manifest names a setting a backup never does." }
    $parts = @('.env', 'docker-compose.yml', 'data.tar.gz')
    if ($db -eq 'yes') { $parts += 'database.archive.gz' }
    foreach ($part in $parts) {
      $sum = $text | ForEach-Object { if ($_ -match "^part ([0-9a-f]{64}) $([regex]::Escape($part))$") { $Matches[1] } } | Select-Object -First 1
      $path = Join-Path $stage $part
      if (-not $sum -or -not (Test-Path -LiteralPath $path) -or (Get-Sha256 $path) -ne $sum) { & $notBackup "Its part $part is missing, or does not match its checksum." }
    }
    # The app image must be a release from where this install's comes from.
    $stagedCompose = Join-Path $stage 'docker-compose.yml'
    $image = @(Get-Images $stagedCompose) | Select-Object -First 1
    if ($image -cne "$(Get-InstalledRepo):$version") { & $notBackup "Its docker-compose.yml does not run OttoTester $version from $(Get-InstalledRepo)." }
    # The database storage restore empties is this install's, so the backup
    # must be of this same install.
    $theirs = Get-Project (Join-Path $stage '.env') $stagedCompose
    $ours = Get-Project
    if ($theirs -cne $ours) { Stop-With @("This backup is from another install, Compose project $theirs, and this one is $ours.", 'Restore it in the install that made it.', 'Nothing was changed.') }

    Write-Host "This backup is OttoTester $version, made $made."
    Write-Host 'Restoring it replaces what OttoTester has here now: its database, saved files and settings.'
    Write-Host 'What is here now is backed up first, so this can be undone.'
    if ($outside) { Write-Host "The database $outside points at is not in this backup. Put it back where it lives before you go on." }
    if (-not $Yes) {
      $answer = $null
      try {
        if ([Console]::IsInputRedirected) {
          Write-Host -NoNewline 'Type restore to go ahead: '
          $answer = [Console]::In.ReadLine()
        } else {
          $answer = Read-Host 'Type restore to go ahead'
        }
      } catch {}
      if ($null -eq $answer) { Stop-With @('There was nothing to answer with.', "To restore without the question, run: .\ottotester.ps1 restore $File --yes", 'Nothing was changed.') }
      if ($answer -ne 'restore') { Stop-With @("You didn't type restore.", 'Nothing was changed.') }
    }

    # The release itself, and its Compose file compared with the backup's,
    # before Compose reads the backup's at all.
    Write-Host "Getting OttoTester $version..."
    if (-not (Get-Image $image)) { Stop-With @("Could not download $image.", 'Check your internet connection.', 'Nothing was changed.') }
    $shipped = (& docker run --rm --entrypoint cat $image /app/compose/docker-compose.yml 2>$null) -join "`n"
    if ($LASTEXITCODE -ne 0) { Stop-With @("Could not read the Compose file OttoTester $version ships.", 'Nothing was changed.') }
    $theirsText = ([System.IO.File]::ReadAllText($stagedCompose) -replace "`r", '').TrimEnd([char]10)
    if ($shipped.TrimEnd([char]10) -cne $theirsText) { & $notBackup "Its docker-compose.yml is not the one OttoTester $version ships." }
    # Every other image it runs, with the backup's own settings, which say
    # whether the demo is on.
    Copy-Item -LiteralPath $stagedCompose -Destination 'docker-compose.yml.restore' -Force
    if (-not (Test-Docker "compose --env-file $work\.env -f docker-compose.yml.restore pull -q")) {
      foreach ($image in (Get-ImagesToRun 'docker-compose.yml.restore' (Join-Path $stage '.env'))) {
        if (-not (Test-Docker "image inspect $image")) { Stop-With @("Could not download $image, which OttoTester $version needs.", 'Check your internet connection.', 'Nothing was changed.') }
      }
    }

    $wasRunning = Test-Running 'app'
    Write-Host 'Stopping OttoTester...'
    & cmd /c "docker compose --profile demo down >nul 2>$err"
    if ($LASTEXITCODE -ne 0) { Stop-With @('Could not stop OttoTester.', (Get-DockerSaid $err), 'Nothing was changed.') }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $safety = Get-BackupPath $stamp
    Write-Host 'Backing up what is here now, first...'
    try { New-Backup $safety $stamp }
    catch {
      $lines = @(Get-StepLines $_)
      if (-not $wasRunning) { $lines += 'So nothing was replaced.' }
      elseif (Test-Docker 'compose up -d') { $lines += 'So nothing was replaced, and OttoTester was started again.' }
      else { $lines += 'So nothing was replaced. OttoTester did not start again: run .\ottotester.ps1 start' }
      Stop-With $lines
    }

    # From here on, a failure names that backup and how to go back to it.
    $failed = { param([string[]]$Lines) Stop-With (@($Lines | Where-Object { $_ }) + @("What was here before is saved in $safety", "To go back to it, run: .\ottotester.ps1 restore $safety")) }
    if ($db -eq 'yes') {
      $vol = "$(Get-Project)_mongo-data"
      if (Test-Docker "volume inspect $vol") {
        & cmd /c "docker volume rm $vol >nul 2>$err"
        if ($LASTEXITCODE -ne 0) { & $failed @("Could not empty the database's storage, the Docker volume $vol.", (Get-DockerSaid $err)) }
      }
    }
    try {
      Copy-Item -LiteralPath (Join-Path $stage '.env') -Destination '.env' -Force -ErrorAction Stop
      Move-Item -LiteralPath 'docker-compose.yml.restore' -Destination 'docker-compose.yml' -Force -ErrorAction Stop
    } catch { & $failed @('Could not put back .env and docker-compose.yml.') }
    # A backup made before the install turned the password on, from a
    # release whose Compose file can pass it on, as in the bash helper.
    if (Select-String -LiteralPath 'docker-compose.yml' -Pattern 'MONGO_INITDB_ROOT_PASSWORD' -SimpleMatch -Quiet) {
      $null = Write-DbCredentials $failed
    }
    Write-Host 'Putting back the saved files...'
    & cmd /c "docker compose run --rm --no-deps -T --user 0 --entrypoint sh app -c ""find /data -mindepth 1 -delete"" >nul 2>$err"
    if ($LASTEXITCODE -eq 0) { & cmd /c "docker compose run --rm --no-deps -T --user 0 --entrypoint tar app -xzf - -C /data <$work\data.tar.gz >nul 2>$err" }
    if ($LASTEXITCODE -ne 0) { & $failed @("Could not put back the saved files in $(Join-Path $PSScriptRoot 'data').", (Get-DockerSaid $err)) }
    if ($db -eq 'yes') {
      Write-Host 'Putting back the database...'
      # Mongo's own admin data (its users) is left out, as in the bash helper.
      & cmd /c "docker compose up -d --no-deps mongo >nul 2>$err"
      if ($LASTEXITCODE -ne 0 -or -not (Wait-ForDb)) { & $failed @('Could not start the database to put it back.', (Get-DockerSaid $err)) }
      & cmd /c "$MongoTool mongorestore --archive --gzip --drop --quiet --nsExclude=admin.* <$work\database.archive.gz >nul 2>$err"
      if ($LASTEXITCODE -ne 0) { & $failed @('Could not put back the database.', (Get-DockerSaid $err)) }
    }
    if (-not (Test-DbSignIn)) { & $failed @('The database password could not be turned on.') }
    Write-Host "Starting OttoTester $version..."
    & docker compose up -d
    if ($LASTEXITCODE -ne 0 -or -not (Test-Answers 600)) {
      & $failed @("OttoTester $version was put back, but it is not answering at http://localhost:$(Get-Port).", 'See its log with: .\ottotester.ps1 logs')
    }
    Copy-License (@(Get-Images 'docker-compose.yml') | Select-Object -First 1)
    if ($outside) { Write-Host "The database $outside points at was not in the backup. Put it back where it lives, if you have not yet." }
    Write-Host "Restored from $File. OttoTester $version is running at http://localhost:$(Get-Port)."
  } finally {
    if ($work) { Remove-Item -LiteralPath (Join-Path $PSScriptRoot $work) -Recurse -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath 'docker-compose.yml.restore' -Force -ErrorAction SilentlyContinue
  }
}

# `restore [file] [--yes]`: with no file, the list of backups. A relative
# path is read from the folder the command was run in.
function Invoke-Restore([string]$Given, [bool]$Yes) {
  if (-not (Test-Path 'docker-compose.yml')) { Stop-With @('This folder has no docker-compose.yml, so it is not an OttoTester install.') }
  if (-not $Given) { Show-Backups; return }
  $file = if ([System.IO.Path]::IsPathRooted($Given)) { $Given } else { Join-Path $CallerDir $Given }
  $file = [System.IO.Path]::GetFullPath($file)
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { Stop-With @("There is no file at $file.", 'Nothing was changed.') }
  Invoke-RestoreFrom $file $Yes
}

# --- update ------------------------------------------------------

function Test-Release([string]$Value) { return $Value -match '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' }
function ConvertTo-Version([string]$Release) { return [version]$Release.Substring(1) }

# Every `image:` in a Compose file. The app's is the first.
function Get-Images([string]$File) {
  return @(Get-Content $File -Encoding UTF8 | Where-Object { $_ -match '^    image: *([^ ]+)' } | ForEach-Object { ($_ -replace '^    image: *([^ ]+).*$', '$1') })
}

# The images the stack runs from a Compose file: the demo's only when the
# demo is turned on.
function Get-ImagesToRun([string]$File, [string]$EnvFile = '.env') {
  $demoOn = ",$(Get-Setting 'COMPOSE_PROFILES' $EnvFile)," -match ',demo,'
  return @(Get-Images $File | Where-Object { $demoOn -or $_ -notmatch '-demo:' })
}

# Downloads an image, or uses the copy already on this machine when it
# can't (no internet, or an image loaded by hand). Docker's own messages go
# nowhere: Windows PowerShell 5.1 turns a native program's error output into
# errors of its own.
function Get-Image([string]$Image) {
  & cmd /c "docker pull -q $Image >nul 2>nul"
  if ($LASTEXITCODE -eq 0) { return $true }
  & cmd /c "docker image inspect $Image >nul 2>nul"
  return ($LASTEXITCODE -eq 0)
}

# Copies a file out of an image, as UTF-8 text with the image's own line
# endings.
function Copy-FromImage([string]$Image, [string]$From, [string]$To) {
  $text = (& docker run --rm --entrypoint cat $Image $From) -join "`n"
  if ($LASTEXITCODE -ne 0) { return $false }
  [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot $To), $text + "`n")
  return $true
}

# Copies an image's license into LICENSE, so the install folder holds the
# terms of the version it runs. It goes through LICENSE.new, so a copy that
# stops partway never leaves half a file. An image confirmed to have no
# license (exit 3: releases before v1.1.18) leaves none here. Any other
# failure keeps the file that was here, says so, and never stops the command.
# The license has characters beyond ASCII, so Docker's output is read as
# UTF-8 for the copy. The bash helper and install.ps1 do the same; keep them
# in step.
function Copy-License([string]$Image) {
  $license = Join-Path $PSScriptRoot 'LICENSE'
  $temp = Join-Path $PSScriptRoot 'LICENSE.new'
  $before = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $lines = & docker run --rm --entrypoint sh $Image -c 'if [ -f /app/LICENSE ]; then cat /app/LICENSE; else exit 3; fi' 2>$null
    $code = $LASTEXITCODE
  } finally {
    [Console]::OutputEncoding = $before
  }
  if ($code -eq 3) { Remove-Item $license, $temp -Force -ErrorAction SilentlyContinue; return }
  try {
    if ($code -ne 0) { throw "docker exited with $code" }
    [System.IO.File]::WriteAllText($temp, (($lines -join "`n") + "`n"))
    Move-Item $temp $license -Force -ErrorAction Stop
  } catch {
    Remove-Item $temp -Force -ErrorAction SilentlyContinue
    Write-Host 'Could not update the license file, LICENSE. The one already here was kept.'
  }
}

# Everything that can fail without changing the install happens first:
# downloading, reading the new version, and the undo check. Only then is
# the Compose file swapped and the app restarted. A new version that does
# not answer within five minutes is replaced by the previous one, unless
# its startup updates mean the previous one can no longer read the data.
# Such an update backs the install up first, and names that backup if it
# fails. A database outside the install can't be in that backup, so then it
# needs --yes to say that database was backed up where it lives. The bash
# helper does the same; keep the two in step.
function Invoke-Update([string]$Target, [bool]$Yes) {
  $backup = ''
  $currentImage = @(Get-Images 'docker-compose.yml') | Select-Object -First 1
  if (-not $currentImage) { Stop-With @('Could not tell which version is installed from docker-compose.yml.') }
  $repo = $currentImage.Substring(0, $currentImage.LastIndexOf(':'))
  $current = $currentImage.Substring($currentImage.LastIndexOf(':') + 1)
  $tag = if ($Target) { $Target } else { 'latest' }
  $wanted = "${repo}:$tag"

  Write-Host "Getting $(if ($Target) { $Target } else { 'the newest release' }). OttoTester keeps running meanwhile."
  if (-not (Get-Image $wanted)) { Stop-With @("Could not download $wanted.", 'Check your internet connection, and that the version exists.', 'Nothing was changed.') }
  $new = ''; $oldest = ''
  try {
    $info = (& docker run --rm --entrypoint node $wanted dist/scripts/version.js info 2>$null) | ConvertFrom-Json
    $new = [string]$info.release
    $oldest = [string]$info.oldestCompatible
  } catch {}
  if (-not (Test-Release $new)) { Stop-With @("$wanted is not a release this helper can update to.", 'Nothing was changed.') }
  if ($new -eq $current) {
    # An install the old helper updated gets its database password here,
    # once; later runs only check it.
    $null = Write-DbCredentials
    if (-not (Test-DbSignIn)) { Stop-With @('The database password could not be turned on.', 'Run .\ottotester.ps1 update again to carry on from where it stopped.') }
    # Always, after the check: an earlier run may have saved the password
    # and stopped before OttoTester restarted with it. Compose restarts only
    # what changed.
    & docker compose up -d
    Wait-ForApp
    # Still copies the license: an older helper may have run the update
    # that put this one here, and it knew nothing about the file.
    Copy-License $currentImage
    Write-Host "OttoTester is already on $new."
    exit 0
  }
  if ((Test-Release $current) -and ((ConvertTo-Version $new) -lt (ConvertTo-Version $current))) {
    Stop-With @("$new is older than the installed $current.", 'Updates only move forward. Nothing was changed.')
  }

  # Could the installed version still read the data after the new one's
  # startup updates? If not, a failed update can't be undone by starting
  # it again.
  $undoable = (Test-Release $current) -and -not ((Test-Release $oldest) -and ((ConvertTo-Version $current) -lt (ConvertTo-Version $oldest)))
  $outside = @(Get-Outside)
  if (-not $undoable -and $outside.Count -gt 0 -and -not $Yes) {
    Stop-With @(
      "Updating from $current to $new can't be undone automatically.",
      "$new changes saved data in a way $current can't read.",
      "The database $($outside -join ' ') points at is outside this install, so the backup this update makes can't hold it.",
      "Back it up where it lives, then run: .\ottotester.ps1 update $new --yes",
      'Nothing was changed.')
  }

  # The new Compose file and helper, and every image they run, before
  # anything in the install changes.
  try {
    if (-not ((Copy-FromImage $wanted '/app/compose/docker-compose.yml' 'docker-compose.yml.new') -and
              (Copy-FromImage $wanted '/app/install/ottotester.ps1' 'ottotester.ps1.new'))) {
      Stop-With @("Could not copy the files for $new out of its image.", 'Nothing was changed.')
    }
    # Compose downloads what the new file runs: only the services turned
    # on, each for the platform the file names (the demo is Intel only).
    # When it can't (no internet, or images loaded by hand), each one must
    # already be here.
    & cmd /c "docker compose -f docker-compose.yml.new pull -q >nul 2>nul"
    if ($LASTEXITCODE -ne 0) {
      $newImage = @(Get-Images 'docker-compose.yml.new') | Select-Object -First 1
      foreach ($image in (Get-ImagesToRun 'docker-compose.yml.new')) {
        & cmd /c "docker image inspect $image >nul 2>nul"
        if ($LASTEXITCODE -eq 0) { continue }
        # Offline, only the newest-release name may be here: give it the
        # exact name the new Compose file uses.
        if ($image -eq $newImage) {
          & docker tag $wanted $image
          if ($LASTEXITCODE -eq 0) { continue }
        }
        Stop-With @("Could not download $image.", 'Nothing was changed.')
      }
    }

    if (-not $undoable) {
      Write-Host "$new changes saved data in a way $current can't read, so this install is backed up first."
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
      $backup = Get-BackupPath $stamp
      try { New-Backup $backup $stamp }
      catch { Stop-With (@(Get-StepLines $_) + @("So nothing was updated. OttoTester is still on $current.")) }
    }

    Copy-Item 'docker-compose.yml' 'docker-compose.yml.previous' -Force
    Move-Item 'docker-compose.yml.new' 'docker-compose.yml' -Force
    # The database password, if the install has none yet. If this update
    # goes back, the previous version still connects: it reads the signed-in
    # addresses from .env.
    $null = Write-DbCredentials
    Write-Host "Restarting on $new..."
    $signedIn = Test-DbSignIn
    if ($signedIn) { & docker compose up -d }
    if ($signedIn -and $LASTEXITCODE -eq 0 -and (Test-Answers 300)) {
      # Tells the new version it is in use, so the previous one can no
      # longer start on this data. If this fails, the new version does it
      # itself after 15 minutes of running.
      & docker compose exec -T app node dist/scripts/version.js commit
      if ($LASTEXITCODE -ne 0) { Write-Host "Could not confirm $new yet. It confirms itself after 15 minutes of running." }
      Remove-Item 'docker-compose.yml.previous' -Force
      # Only now, once the new version runs: a failed update that goes back
      # keeps the previous version's license.
      Copy-License (@(Get-Images 'docker-compose.yml') | Select-Object -First 1)
      # PowerShell read this whole script when it started, so replacing it
      # now is safe.
      Move-Item 'ottotester.ps1.new' 'ottotester.ps1' -Force
      Write-Host "OttoTester $new is running at http://localhost:$(Get-Port)"
      exit 0
    }

    $log = "update-to-$new.log"
    & cmd /c "docker compose logs --no-color app > $log 2>&1"
    if (-not $undoable) {
      Remove-Item 'docker-compose.yml.previous' -Force
      Stop-With @(
        "$new did not start within five minutes.",
        'It could not be undone automatically, so it was left in place.',
        "Its log is in $(Join-Path $PSScriptRoot $log)",
        "To go back to $current, run: .\ottotester.ps1 restore $backup")
    }
    Write-Host "$new did not start within five minutes. Going back to $current..."
    Move-Item 'docker-compose.yml.previous' 'docker-compose.yml' -Force
    & docker compose up -d
    if ($LASTEXITCODE -eq 0 -and (Test-Answers 600)) {
      Stop-With @("$new did not start, so OttoTester is back on $current.", "The log from $new is in $(Join-Path $PSScriptRoot $log)")
    }
    Stop-With @(
      "$new did not start, and $current did not start again either.",
      "The log from $new is in $(Join-Path $PSScriptRoot $log)",
      'See the current log with: .\ottotester.ps1 logs')
  } finally {
    Remove-Item 'docker-compose.yml.new', 'ottotester.ps1.new' -Force -ErrorAction SilentlyContinue
  }
}

# --- uninstall ---------------------------------------------------

# The project's volumes: every one Compose labeled for it, and the one older
# installs left, which the Compose file no longer names.
function Get-ProjectVolumes([string]$Project) {
  $labelled = Invoke-DockerQuery "volume ls -q --filter label=com.docker.compose.project=$Project"
  $all = Invoke-DockerQuery 'volume ls -q'
  $lines = @(@($labelled.lines) + @($all.lines | Where-Object { $_ -eq "${Project}_embeddings-data" }) | Select-Object -Unique)
  return @{ ok = ($labelled.ok -and $all.ok); lines = $lines }
}

# Every image from OttoTester's own repositories on this machine, whatever
# its tag: the app's and its -embeddings and -demo siblings. The installer
# and update download the app as `latest` before naming it after the
# release, and an update leaves the older release behind.
function Get-OwnImages([string]$Repo) {
  $q = Invoke-DockerQuery 'images --format {{.Repository}}:{{.Tag}}'
  $lines = @($q.lines | Where-Object {
    $_ -notmatch ':<none>$' -and ($_.StartsWith("${Repo}:") -or $_.StartsWith("${Repo}-embeddings:") -or $_.StartsWith("${Repo}-demo:"))
  })
  return @{ ok = $q.ok; lines = $lines }
}

# The files a second run of uninstall needs. They are deleted last.
$RetryFiles = @('ottotester.ps1', 'ottotester', '.env', 'docker-compose.yml')

# Removes everything the install made, in an order that is safe to stop and
# run again: stop every service so nothing writes, clear data from inside a
# container, remove the containers, volumes and images, then check what is
# really gone. Only an image another container still uses may stay.
# Anything else left over, or anything Docker won't answer about, stops it
# with an error, keeping this helper and .env, so running it again finishes
# the job. The rest of the folder goes next, and those retry files last.
# The bash helper does the same; keep the two in step.
function Invoke-Uninstall([bool]$Yes) {
  if (-not (Test-Path 'docker-compose.yml')) { Stop-With @('This folder has no docker-compose.yml, so it is not an OttoTester install.') }
  $dir = $PSScriptRoot
  $p = Get-Project
  $outside = @(Get-Outside)

  Write-Host 'This removes OttoTester from this machine, for good:'
  Write-Host "  - its database, with every test, run and upload (Docker volume ${p}_mongo-data)"
  Write-Host "  - this folder, $dir, with its settings (.env) and saved files (data)"
  Write-Host '  - its containers, its other volumes, and the images it uses'
  Write-Host "It can't be undone, and the data can't be got back."
  Write-Host 'To move to a new version instead, run .\ottotester.ps1 update. It keeps everything.'
  Write-Host "Backups in $(Join-Path $dir 'backups') are kept. To make one first, run: .\ottotester.ps1 backup"
  if ($outside.Count -gt 0) { Write-Host "The database $($outside -join ' ') points at is outside this install, and is kept." }
  if (-not $Yes) {
    $answer = $null
    try {
      if ([Console]::IsInputRedirected) {
        Write-Host -NoNewline 'Type delete to remove it: '
        $answer = [Console]::In.ReadLine()
      } else {
        $answer = Read-Host 'Type delete to remove it'
      }
    } catch {}
    if ($null -eq $answer) { Stop-With @('There was nothing to answer with.', 'To remove it without the question, run: .\ottotester.ps1 uninstall --yes', 'Nothing was changed.') }
    if ($answer -ne 'delete') { Stop-With @("You didn't type delete.", 'Nothing was changed.') }
  }

  # Read before anything is removed: Compose works these out from the files.
  $images = @((Invoke-DockerQuery 'compose --profile demo config --images').lines)
  if ($images.Count -eq 0) { $images = @(Get-Images 'docker-compose.yml' | Where-Object { $_ -notmatch '\$' }) }
  $appImage = @(Get-Images 'docker-compose.yml') | Select-Object -First 1
  # Other suppliers' images (the database, the virus scanner) go only under
  # the names the Compose file uses; OttoTester's own go under every name.
  $left = @()
  if ($appImage) {
    $own = Get-OwnImages $appImage.Substring(0, $appImage.LastIndexOf(':'))
    if ($own.ok) { $images = @($images + $own.lines | Select-Object -Unique) }
    else { $left += "its older images: Docker didn't answer, so they can't be checked" }
  }

  Write-Host 'Stopping OttoTester...'
  & docker compose --profile demo stop
  if ($LASTEXITCODE -ne 0) { Stop-With @('Could not stop OttoTester. Is Docker running?', 'Nothing was removed.') }

  # Done from inside a container, as root, as the bash helper must on Linux,
  # so both helpers clear data the same way.
  if (@(Get-ChildItem 'data' -Force -ErrorAction SilentlyContinue).Count -gt 0) {
    Write-Host 'Deleting saved files...'
    if ($appImage -and (Test-Docker "image inspect $appImage")) {
      Test-Docker 'compose run --rm --no-deps -T --user 0 --entrypoint sh app -c "find /data -mindepth 1 -delete"' | Out-Null
    }
    Remove-Item 'data' -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path 'data') {
      Stop-With @("Could not delete the saved files in $(Join-Path $dir 'data').", 'Delete that folder by hand, then run .\ottotester.ps1 uninstall again to finish.')
    }
  }

  Write-Host 'Removing its containers, volumes and images...'
  Test-Docker 'compose --profile demo down -v --remove-orphans' | Out-Null
  $vols = Get-ProjectVolumes $p
  if ($vols.ok) { foreach ($vol in $vols.lines) { Test-Docker "volume rm $vol" | Out-Null } }
  $kept = @()
  foreach ($image in $images) {
    $present = Invoke-DockerQuery "images -q $image"
    if (-not $present.ok -or $present.lines.Count -eq 0) { continue }
    $users = Invoke-DockerQuery "ps -aq --filter ancestor=$image"
    if (-not $users.ok) { continue }
    if ($users.lines.Count -gt 0) { $kept += $image; continue }
    Test-Docker "rmi $image" | Out-Null
  }

  # Then look again. A Docker question that fails counts as "can't tell",
  # never as "nothing there", so a Docker that stops answering can't turn
  # into a false success.
  $q = Invoke-DockerQuery "ps -aq --filter label=com.docker.compose.project=$p"
  if (-not $q.ok) { $left += "its containers: Docker didn't answer, so they can't be checked" }
  elseif ($q.lines.Count -gt 0) { $left += "containers of $p" }
  $vols = Get-ProjectVolumes $p
  if (-not $vols.ok) { $left += "its volumes: Docker didn't answer, so they can't be checked" }
  else { foreach ($vol in $vols.lines) { $left += "volume $vol" } }
  foreach ($image in $images) {
    if ($kept -contains $image) { continue }
    $q = Invoke-DockerQuery "images -q $image"
    if (-not $q.ok) { $left += "image ${image}: Docker didn't answer, so it can't be checked" }
    elseif ($q.lines.Count -gt 0) { $left += "image $image" }
  }
  if ($left.Count -gt 0) {
    $keptLines = @($kept | ForEach-Object { "image $_, kept on purpose: another container uses it" })
    Stop-With (@('Could not remove everything. Still here:') + $left + $keptLines + @('This helper and .env are kept. Run .\ottotester.ps1 uninstall again to finish.'))
  }

  Write-Host 'Removed its containers, volumes and images.'
  foreach ($image in $kept) { Write-Host "Kept the image ${image}: another container on this machine uses it." }
  if ($outside.Count -gt 0) { Write-Host "Kept the database $($outside -join ' ') points at, outside this install." }

  # Everything else in the folder before the retry files, so a file that
  # won't go leaves them in place for a second run. Backups are kept, so an
  # uninstall by mistake can be undone.
  $keep = @($RetryFiles) + @('backups')
  Get-ChildItem -Force | Where-Object { $keep -notcontains $_.Name } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $stuck = @(Get-ChildItem -Force | Where-Object { $keep -notcontains $_.Name } | ForEach-Object { $_.Name })
  if ($stuck.Count -gt 0) {
    Stop-With (@("Could not delete everything in $dir. Still there:") + $stuck + @('This helper and .env are kept. Delete those by hand, then run .\ottotester.ps1 uninstall again to finish.'))
  }
  # PowerShell read this whole script when it started, so deleting it now is
  # safe. With backups here, the folder stays around them, so installing
  # again into it and running restore brings everything back.
  if (Test-Path 'backups') {
    Remove-Item -LiteralPath $RetryFiles -Force -ErrorAction SilentlyContinue
    $stuck = @($RetryFiles | Where-Object { Test-Path -LiteralPath $_ })
    if ($stuck.Count -gt 0) { Stop-With (@("Could not delete the last files in $dir. Delete them by hand, but keep backups:") + $stuck) }
    Write-Host "Removed OttoTester, and kept your backups in $(Join-Path $dir 'backups')."
    Write-Host 'To get it back from one, install it again into the same folder:'
    Write-Host "  `$env:OTTOTESTER_DIR = '$dir'; irm https://docs.ottotester.ai/install.ps1 | iex"
    Write-Host "Then run: $(Join-Path $dir 'ottotester.ps1') restore"
    return
  }
  # Step out of the folder first: Windows won't delete a folder that a
  # program is in.
  Set-Location (Split-Path $dir -Parent)
  Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path $dir) { Stop-With @("Could not delete $dir. Delete it by hand.") }
  Write-Host "Removed $dir."
  Write-Host 'OttoTester is gone. To install it again: irm https://docs.ottotester.ai/install.ps1 | iex'
}

switch ($Command) {
  'start' {
    $null = Write-DbCredentials
    if (-not (Test-DbSignIn)) { Stop-With @('The database password could not be turned on.', 'Run .\ottotester.ps1 start again to carry on from where it stopped.') }
    & docker compose up -d
    if ($LASTEXITCODE -ne 0) { Write-Host 'OttoTester did not start. See .\ottotester.ps1 logs'; exit 1 }
    Wait-ForApp
    Copy-License (@(Get-Images 'docker-compose.yml') | Select-Object -First 1)
    Write-Host "OttoTester is running at http://localhost:$(Get-Port)"
  }
  'stop' {
    & docker compose down
    if ($LASTEXITCODE -ne 0) { Write-Host 'OttoTester could not be stopped. See the message above.'; exit 1 }
    Write-Host 'OttoTester is stopped. Everything it saved is kept.'
  }
  'logs' {
    & docker compose logs -f --tail 200 app
  }
  'demo' {
    # Turn the demo on for good, so start and stop include it from now on.
    $profiles = Get-Setting 'COMPOSE_PROFILES'
    if (",$profiles," -notmatch ',demo,') {
      # Read as UTF-8, as the wizard writes it. Windows PowerShell 5.1 would
      # otherwise read it in the local code page and garble any non-ASCII
      # setting when writing it back.
      $lines = @(Get-Content .env -Encoding UTF8 -ErrorAction SilentlyContinue)
      if ($profiles) {
        $lines = $lines | ForEach-Object { if ($_ -match '^COMPOSE_PROFILES=') { "COMPOSE_PROFILES=$profiles,demo" } else { $_ } }
      } else {
        $lines += 'COMPOSE_PROFILES=demo'
      }
      [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot '.env'), (($lines -join "`n") + "`n"))
    }
    Write-Host 'Starting OttoTester and the demo app. The first time, the demo takes a few minutes to install.'
    Write-Host 'The demo app is OrangeHRM, under its own license (GPL-3.0 or later). That license covers only the demo app, not OttoTester.'
    & docker compose up -d
    if ($LASTEXITCODE -ne 0) { Write-Host 'OttoTester did not start. See .\ottotester.ps1 logs'; exit 1 }
    Wait-ForApp
    $healthy = $false
    for ($i = 0; $i -lt 90; $i++) {
      if ((& docker compose ps demo --format '{{.Health}}' 2>$null) -eq 'healthy') { $healthy = $true; break }
      Start-Sleep -Seconds 10
    }
    if (-not $healthy) { Write-Host 'The demo app did not finish installing. See: docker compose logs demo'; exit 1 }
    Write-Host ''
    Write-Host 'To set up the demo, OttoTester needs a personal token.'
    Write-Host "Sign in at http://localhost:$(Get-Port), open Account settings, then API tokens, and make one."
    $secure = Read-Host -AsSecureString 'Paste the token'
    $token = [System.Net.NetworkCredential]::new('', $secure).Password
    if (-not $token) { Write-Host 'No token was entered. Run .\ottotester.ps1 demo again when you have one.'; exit 1 }
    # Through the environment, never the command line, so the token appears
    # in no process list or log.
    $env:OTTO_TOKEN = $token
    try {
      & docker compose exec -T -e OTTO_TOKEN app node dist/scripts/seedWorkspace.js --app-name 'OrangeHRM demo' --base-url http://demo --password Ohrm@1423 --api http://localhost:3001
      $seeded = ($LASTEXITCODE -eq 0)
    } finally { Remove-Item Env:OTTO_TOKEN -ErrorAction SilentlyContinue }
    if (-not $seeded) { Write-Host 'Setting up the demo failed. See the message above.'; exit 1 }
    $demoPort = (Get-Setting 'OTTOTESTER_DEMO_PORT') -replace '[^0-9]', ''
    if (-not $demoPort) { $demoPort = '8080' }
    Write-Host ''
    Write-Host 'The demo is ready. In OttoTester, open the application "OrangeHRM demo" and start its run template.'
    Write-Host "The demo app itself is at http://localhost:$demoPort (Admin / Ohrm@1423)."
  }
  'backup' {
    if ($Rest.Count -gt 0) { Write-Host 'Usage: .\ottotester.ps1 backup'; exit 2 }
    if (-not (Test-Path 'docker-compose.yml')) { Stop-With @('This folder has no docker-compose.yml, so it is not an OttoTester install.') }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    try { New-Backup (Get-BackupPath $stamp) $stamp } catch { Stop-With (Get-StepLines $_) }
  }
  'restore' {
    $file = ''
    $yes = $false
    foreach ($arg in $Rest) {
      if ($arg -eq '--yes') { $yes = $true }
      elseif (-not $file) { $file = $arg }
      else { Write-Host 'Usage: .\ottotester.ps1 restore [file] [--yes]'; exit 2 }
    }
    Invoke-Restore $file $yes
  }
  'update' {
    $target = ''
    $yes = $false
    foreach ($arg in $Rest) {
      if ($arg -eq '--yes') { $yes = $true }
      elseif ((Test-Release $arg) -and -not $target) { $target = $arg }
      else { Write-Host 'Usage: .\ottotester.ps1 update [vX.Y.Z] [--yes]'; exit 2 }
    }
    Invoke-Update $target $yes
  }
  'uninstall' {
    $yes = $false
    foreach ($arg in $Rest) {
      if ($arg -eq '--yes') { $yes = $true }
      else { Write-Host 'Usage: .\ottotester.ps1 uninstall [--yes]'; exit 2 }
    }
    Invoke-Uninstall $yes
  }
  default {
    Write-Host 'Usage: .\ottotester.ps1 start | stop | logs | demo | backup | restore [file] [--yes] | update [vX.Y.Z] [--yes] | uninstall [--yes]'
    exit 2
  }
}
