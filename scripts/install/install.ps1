# Install OttoTester from its release image, on Windows. No clone, Node or
# pnpm needed: only Docker Desktop.
#
#   irm https://docs.ottotester.ai/install.ps1 | iex
#
# The same steps as install.sh, which explains them: check Docker and the
# port, pull the image, copy the Compose file and the helper out of it, run
# the setup wizard from it, start, and wait until it answers. It stops
# before writing anything if Docker is missing or not running, and removes
# the folder it made if a later step fails.
#
# Settings, all optional: OTTOTESTER_DIR (default: ~\ottotester),
# OTTOTESTER_PORT (default: 8090), OTTOTESTER_VERSION (an exact vX.Y.Z,
# default: the newest), OTTOTESTER_IMAGE_REPO (default:
# ghcr.io/ottotester-ai/ottotester), OTTOCLOUD_API_URL (the OttoCloud to
# use, for testing against one that is not production; default:
# https://cloud.ottotester.ai).
#
#   $env:OTTOCLOUD_API_URL = 'https://cloud.example.com'; irm https://docs.ottotester.ai/install.ps1 | iex
#
# Written for Windows PowerShell 5.1 as well as PowerShell 7. Two rules
# follow from that:
#   - Docker's own commands are checked by their exit code, never by a
#     thrown error. In 5.1, a native command writing to its error output
#     can throw before its exit code is read, which would skip the
#     fallbacks below.
#   - The whole install runs inside one function, and a stop is a thrown
#     error caught at the end, never `exit`: under `irm ... | iex` the
#     script runs in the person's own session, and `exit` would close
#     their PowerShell window.

function Install-OttoTester {
  $ErrorActionPreference = 'Continue'

  $Repo = if ($env:OTTOTESTER_IMAGE_REPO) { $env:OTTOTESTER_IMAGE_REPO } else { 'ghcr.io/ottotester-ai/ottotester' }
  $Version = if ($env:OTTOTESTER_VERSION) { $env:OTTOTESTER_VERSION } else { 'latest' }
  $Dir = if ($env:OTTOTESTER_DIR) { $env:OTTOTESTER_DIR } else { Join-Path $HOME 'ottotester' }
  $Port = if ($env:OTTOTESTER_PORT) { $env:OTTOTESTER_PORT } else { '8090' }
  $Address = "http://localhost:$Port"

  function Stop-Install([string]$Headline, [string[]]$Lines = @()) {
    Write-Host ''
    Write-Host "x $Headline"
    foreach ($l in $Lines) { Write-Host "  $l" }
    Write-Host ''
    throw 'ottotester-install-stopped'
  }

  # What to do next, under the address: create an account for OttoTester,
  # which is not the AI company account the wizard just asked about, and the
  # first one is the admin. Read from the running app, which names the
  # company the same way its Create account screen does. An app that sends
  # no firstAccount already has an account (or predates the field), so
  # nothing is added. If the app can't be asked, the plain wording. Never
  # throws: it runs inside the health check's try, where a throw would read
  # as "not answering yet".
  function Write-NextSteps {
    $settings = $null
    try { $settings = Invoke-RestMethod -UseBasicParsing -TimeoutSec 5 "$Address/api/public-settings" } catch { $settings = $null }
    if ($settings -and -not $settings.firstAccount) { return }
    $supplier = if ($settings) { $settings.firstAccount.supplierName } else { $null }
    $other = if ($supplier) { "your $supplier account" } else { 'the account you set up for AI models' }
    Write-Host "Open it and create an account for OttoTester. It's separate from $other."
    if (-not $settings -or $settings.firstAccount.becomesAdmin -ne $false) { Write-Host 'The first account you create is the admin.' }
  }

  # The closing summary of a finished install: where OttoTester is, and the
  # helper's commands to stop, start, read the log, back up, update and
  # uninstall it.
  function Write-Commands {
    Write-Host "  Installed in   $Dir"
    Write-Host "  Stop it        $Dir\ottotester.ps1 stop"
    Write-Host "  Start it       $Dir\ottotester.ps1 start"
    Write-Host "  See the log    $Dir\ottotester.ps1 logs"
    Write-Host "  Back it up     $Dir\ottotester.ps1 backup"
    Write-Host "  Update it      $Dir\ottotester.ps1 update"
    Write-Host "  Uninstall it   $Dir\ottotester.ps1 uninstall"
  }

  # Runs docker with its output (and error output) swallowed, and says
  # whether it succeeded.
  function Test-Docker {
    & docker @args *> $null
    return ($LASTEXITCODE -eq 0)
  }

  # 1. checks, before anything is written
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Stop-Install 'Docker is not installed.' @('Install Docker Desktop, then run this again.', 'Get it here: https://docs.docker.com/get-docker/', 'Nothing was installed.')
  }
  if (-not (Test-Docker info)) {
    Stop-Install 'Docker is installed but not running.' @('Start Docker Desktop, wait until it says it is running, then run this again.', 'Nothing was installed.')
  }
  if (-not (Test-Docker compose version)) {
    Stop-Install "This Docker has no 'docker compose'." @('Update Docker Desktop, then run this again.', 'Nothing was installed.')
  }
  if (Test-Path (Join-Path $Dir 'docker-compose.yml')) {
    Stop-Install "OttoTester is already installed in $Dir." @("Start it with: $Dir\ottotester.ps1 start")
  }
  $probe = New-Object System.Net.Sockets.TcpClient
  $portInUse = try { $probe.Connect('127.0.0.1', [int]$Port); $true } catch { $false } finally { $probe.Dispose() }
  if ($portInUse) {
    Stop-Install "Something is already using port $Port." @('Stop it, or pick another port: $env:OTTOTESTER_PORT = "8091", and run this again.', 'Nothing was installed.')
  }
  if ($Version -ne 'latest' -and $Version -notmatch '^v\d+\.\d+\.\d+$') {
    Stop-Install "OTTOTESTER_VERSION must be an exact release like v1.2.3, not '$Version'." @('Nothing was installed.')
  }

  # 2. the image
  $Image = "${Repo}:$Version"
  Write-Host "Getting OttoTester ($Image). The first time takes a few minutes."
  # Downloaded through Compose, not `docker pull`, so the progress bars look
  # like step 5's, which starts the app with Compose. The one-service file
  # goes in on stdin and names only the image; pulling creates nothing.
  # Docker's reason shows too when the download fails. No closing newline:
  # PowerShell adds one when it pipes text into a program.
  "services:`n  ottotester:`n    image: $Image" | & docker compose -p ottotester-download -f - pull
  if ($LASTEXITCODE -ne 0) {
    # No internet, or an image loaded by hand (docker load): use the copy
    # already here, if there is one.
    if (-not (Test-Docker image inspect $Image)) {
      Stop-Install "Could not download $Image." @('Check your internet connection, then run this again.', 'Nothing was installed.')
    }
    Write-Host "Could not download $Image, so using the copy already on this machine."
  }
  $infoLine = & docker run --rm --entrypoint node $Image dist/scripts/version.js info 2>$null | Select-Object -Last 1
  $Release = $Version
  if ($LASTEXITCODE -eq 0 -and $infoLine) {
    $info = $infoLine | ConvertFrom-Json
    if ($info.release) { $Release = $info.release }
  }

  # 3. the install folder
  $MadeDir = $false
  if (-not (Test-Path $Dir)) { New-Item -ItemType Directory -Path $Dir | Out-Null; $MadeDir = $true }
  function Undo-Install {
    if ($MadeDir) { Remove-Item -Recurse -Force $Dir }
    else { Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $Dir 'docker-compose.yml'), (Join-Path $Dir 'ottotester.ps1') }
  }
  function Copy-Out([string]$From, [string]$To) {
    $text = & docker run --rm --entrypoint cat $Image $From 2>$null
    if ($LASTEXITCODE -ne 0) { Undo-Install; Stop-Install "Could not copy $From out of the image." @('Nothing was installed.') }
    # Unix line endings, no byte-order mark: Docker reads the Compose file as is.
    [System.IO.File]::WriteAllText($To, (($text -join "`n") + "`n"))
  }
  $composeFile = Join-Path $Dir 'docker-compose.yml'
  Copy-Out '/app/compose/docker-compose.yml' $composeFile
  Copy-Out '/app/install/ottotester.ps1' (Join-Path $Dir 'ottotester.ps1')

  # The license, so the install folder holds the terms of the version it
  # runs. As the helper's Copy-License does: through a temporary file, so a
  # copy that stops partway never leaves half a file; none for an image
  # confirmed to have no license (exit 3); and a warning, never a stop, on
  # any other failure. Read as UTF-8: the license has characters beyond ASCII.
  $license = Join-Path $Dir 'LICENSE'
  $licenseTemp = Join-Path $Dir 'LICENSE.new'
  $encodingBefore = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $licenseLines = & docker run --rm --entrypoint sh $Image -c 'if [ -f /app/LICENSE ]; then cat /app/LICENSE; else exit 3; fi' 2>$null
    $licenseCode = $LASTEXITCODE
  } finally {
    [Console]::OutputEncoding = $encodingBefore
  }
  if ($licenseCode -eq 3) {
    Remove-Item $license, $licenseTemp -Force -ErrorAction SilentlyContinue
  } else {
    try {
      if ($licenseCode -ne 0) { throw "docker exited with $licenseCode" }
      [System.IO.File]::WriteAllText($licenseTemp, (($licenseLines -join "`n") + "`n"))
      Move-Item $licenseTemp $license -Force -ErrorAction Stop
    } catch {
      Remove-Item $licenseTemp -Force -ErrorAction SilentlyContinue
      Write-Host "Could not copy the license file, LICENSE, into $Dir."
    }
  }

  # The Compose file names the exact release. When only `:latest` is on
  # this machine (no internet, or loaded by hand), give it that name too,
  # or Compose would try to download the exact one and fail.
  $appImage = (Get-Content $composeFile | Where-Object { $_ -match '^\s{4}image:\s*(\S+)' } | Select-Object -First 1) -replace '^\s{4}image:\s*', ''
  if ($appImage -and $appImage -ne $Image -and -not (Test-Docker image inspect $appImage)) {
    if (-not (Test-Docker tag $Image $appImage)) {
      Undo-Install; Stop-Install "Could not name the image $appImage." @('Nothing was installed.')
    }
  }

  # 4. the setup wizard, from the image
  Write-Host ''
  Write-Host 'A few questions, then OttoTester starts.'
  $WizardEnv = @()
  # The OttoCloud to use, passed only when set; see install.sh.
  if ($env:OTTOCLOUD_API_URL) { $WizardEnv += @('-e', "OTTOCLOUD_API_URL=$env:OTTOCLOUD_API_URL") }
  & docker run --rm -it -v "${Dir}:/install" @WizardEnv -w /app/installer --entrypoint node $Image --import tsx scripts/installer/main.mjs /install/.env .env.example --address $Address
  if ($LASTEXITCODE -ne 0) { Undo-Install; throw 'ottotester-install-stopped' }

  # 5. start, and wait until it answers
  Write-Host ''
  Write-Host "Starting OttoTester $Release..."
  Push-Location $Dir
  try { & docker compose up -d; $started = ($LASTEXITCODE -eq 0) } finally { Pop-Location }
  if (-not $started) { Stop-Install 'OttoTester did not start.' @("See what happened with: $Dir\ottotester.ps1 logs") }
  for ($i = 0; $i -lt 120; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$Address/api/health" | Out-Null
      Write-Host ''
      Write-Host "OttoTester $Release is running at $Address"
      Write-NextSteps
      Write-Host ''
      Write-Commands
      Write-Host ''
      return
    } catch { Start-Sleep -Seconds 5 }
  }
  Stop-Install "OttoTester started but is not answering at $Address after 10 minutes." @("See what happened with: $Dir\ottotester.ps1 logs")
}

try {
  Install-OttoTester
} catch {
  if ($_.Exception.Message -ne 'ottotester-install-stopped') { Write-Host "x $($_.Exception.Message)" }
  # Run as a file (powershell -File install.ps1), fail with a code a
  # calling script can see. Run with iex, leave the person's window open.
  if ($PSCommandPath) { exit 1 }
  $global:LASTEXITCODE = 1
}
