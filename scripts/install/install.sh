#!/usr/bin/env bash
# Install OttoTester from its release image. No clone, Node or pnpm needed:
# only Docker.
#
#   curl -fsSL https://docs.ottotester.ai/install.sh | bash
#
# What it does, in order:
#   1. checks Docker is installed and running, and the port is free
#   2. pulls the release image
#   3. makes the install folder and copies the Compose file and the
#      `ottotester` helper out of the image, so they match its version
#   4. runs the setup wizard from the image, which writes .env
#   5. starts OttoTester, waits until it answers, and prints the address
#
# It stops before writing anything if Docker is missing, not running, or not
# open to this user, and removes the folder it made if a later step fails.
#
# Settings, all optional:
#   OTTOTESTER_DIR      where to install           (default: ~/ottotester)
#   OTTOTESTER_PORT     the port to open it on     (default: 8090)
#   OTTOTESTER_VERSION  an exact release, vX.Y.Z   (default: the newest)
#   OTTOTESTER_IMAGE_REPO  where the images come from
#                       (default: ghcr.io/ottotester-ai/ottotester)
#   OTTOCLOUD_API_URL   the OttoCloud to use, for testing against one that
#                       is not production (default: https://cloud.ottotester.ai)
#
#   curl -fsSL https://docs.ottotester.ai/install.sh | OTTOCLOUD_API_URL=https://cloud.example.com bash
#
# The Windows PowerShell version is install.ps1. Both live in
# scripts/install/ and the docs site publishes them.

set -euo pipefail

REPO="${OTTOTESTER_IMAGE_REPO:-ghcr.io/ottotester-ai/ottotester}"
VERSION="${OTTOTESTER_VERSION:-latest}"
DIR="${OTTOTESTER_DIR:-$HOME/ottotester}"
PORT="${OTTOTESTER_PORT:-8090}"
ADDRESS="http://localhost:${PORT}"

say() { printf '%s\n' "$*"; }
stop() {
  say ""
  say "x $1"
  shift
  for line in "$@"; do say "  $line"; done
  say ""
  exit 1
}

# ── 1. checks, before anything is written ──────────────────────────
command -v docker >/dev/null 2>&1 || stop "Docker is not installed." \
  "Install Docker Desktop (Mac or Windows) or Docker Engine (Linux), then run this again." \
  "Get it here: https://docs.docker.com/get-docker/" \
  "Nothing was installed."
# `docker info` fails the same way when Docker is stopped and when this user
# may not use it, so its error decides which. On Linux a user outside the
# `docker` group gets "permission denied while trying to connect" from a
# Docker that is running, and telling them to start it would send them in
# circles. Only that connection error counts: Docker says "permission denied"
# about other things too, such as an unreadable config file, where joining the
# group does nothing. The Docker CLI prints its errors in English only, so the
# match is stable. The group advice is Linux-only; `$OSTYPE` is bash's own, so
# no outside command is needed to tell.
if ! info_err=$(docker info 2>&1 >/dev/null); then
  case "$info_err" in
    *[Pp]"ermission denied while trying to connect"*)
      case "${OSTYPE:-}" in
        linux*)
          stop "Your user is not allowed to use Docker." \
            "Add yourself to the docker group: sudo usermod -aG docker \$USER" \
            "Then log out and back in, and run this again." \
            "Docker's guide: https://docs.docker.com/engine/install/linux-postinstall/" \
            "Nothing was installed." ;;
        *)
          stop "Your user is not allowed to use Docker." \
            "Check that your user is allowed to use Docker, then run this again." \
            "Nothing was installed." ;;
      esac ;;
    *)
      stop "Docker is installed but not running." \
        "Start Docker, wait until it says it is running, then run this again." \
        "Nothing was installed." ;;
  esac
fi
docker compose version >/dev/null 2>&1 || stop "This Docker has no 'docker compose'." \
  "Update Docker to a recent version, then run this again." \
  "Nothing was installed."
if [ -e "$DIR/docker-compose.yml" ]; then
  stop "OttoTester is already installed in $DIR." \
    "Start it with: $DIR/ottotester start"
fi
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  stop "Something is already using port $PORT." \
    "Stop it, or pick another port: OTTOTESTER_PORT=8091 and run this again." \
    "Nothing was installed."
fi
case "$VERSION" in
  latest) ;;
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) stop "OTTOTESTER_VERSION must be an exact release like v1.2.3, not '$VERSION'." "Nothing was installed." ;;
esac

# ── 2. the image ───────────────────────────────────────────────────
IMAGE="$REPO:$VERSION"
say "Getting OttoTester ($IMAGE). The first time takes a few minutes."
# Downloaded through Compose, not `docker pull`, so the progress bars look
# like step 5's, which starts the app with Compose. The one-service file
# goes in on stdin and names only the image; pulling creates nothing.
# Docker's reason shows too when the download fails.
if ! printf 'services:\n  ottotester:\n    image: %s\n' "$IMAGE" | docker compose -p ottotester-download -f - pull; then
  # No internet, or an image loaded by hand (docker load) on a machine that
  # cannot reach the registry: use the copy already here, if there is one.
  docker image inspect "$IMAGE" >/dev/null 2>&1 || stop "Could not download $IMAGE." \
    "Check your internet connection, then run this again." \
    "Nothing was installed."
  say "Could not download $IMAGE, so using the copy already on this machine."
fi
RELEASE=$(docker run --rm --entrypoint node "$IMAGE" dist/scripts/version.js info | sed -n 's/.*"release":"\([^"]*\)".*/\1/p')
[ -n "$RELEASE" ] || RELEASE="$VERSION"

# ── 3. the install folder ──────────────────────────────────────────
MADE_DIR=0
if [ ! -d "$DIR" ]; then mkdir -p "$DIR"; MADE_DIR=1; fi
cleanup() {
  if [ "$MADE_DIR" = 1 ]; then rm -rf "$DIR"; else rm -f "$DIR/docker-compose.yml" "$DIR/ottotester"; fi
}
copy_out() {
  docker run --rm --entrypoint cat "$IMAGE" "$1" > "$2" || { cleanup; stop "Could not copy $1 out of the image." "Nothing was installed."; }
}
copy_out /app/compose/docker-compose.yml "$DIR/docker-compose.yml"
copy_out /app/install/ottotester "$DIR/ottotester"
chmod +x "$DIR/ottotester"

# The license, so the install folder holds the terms of the version it runs.
# As the helper's copy_license does: through a temporary file, so a copy that
# stops partway never leaves half a file; none for an image confirmed to have
# no license (exit 3); and a warning, never a stop, on any other failure.
# Every step that can fail is guarded, because this script runs with set -e.
LICENSE_STATUS=0
docker run --rm --entrypoint sh "$IMAGE" -c 'if [ -f /app/LICENSE ]; then cat /app/LICENSE; else exit 3; fi' \
  > "$DIR/LICENSE.new" 2>/dev/null || LICENSE_STATUS=$?
case $LICENSE_STATUS in
  0) mv -f "$DIR/LICENSE.new" "$DIR/LICENSE" 2>/dev/null || LICENSE_STATUS=1 ;;
  3) rm -f "$DIR/LICENSE.new" "$DIR/LICENSE" 2>/dev/null || LICENSE_STATUS=1 ;;
esac
if [ "$LICENSE_STATUS" != 0 ] && [ "$LICENSE_STATUS" != 3 ]; then
  rm -f "$DIR/LICENSE.new" 2>/dev/null || true
  say "Could not copy the license file, LICENSE, into $DIR."
fi

# The Compose file names the exact release. When only `:latest` is on this
# machine (no internet, or loaded by hand), give it that name too, or
# Compose would try to download the exact one and fail.
APP_IMAGE=$(sed -n 's/^    image: *\([^ ]*\).*/\1/p' "$DIR/docker-compose.yml" | head -1)
if [ -n "$APP_IMAGE" ] && [ "$APP_IMAGE" != "$IMAGE" ] && ! docker image inspect "$APP_IMAGE" >/dev/null 2>&1; then
  docker tag "$IMAGE" "$APP_IMAGE" || { cleanup; stop "Could not name the image $APP_IMAGE." "Nothing was installed."; }
fi

# ── 4. the setup wizard, from the image ────────────────────────────
# `curl ... | bash` gives this script the download as its input, so the
# wizard reads the keyboard from the terminal instead.
say ""
say "A few questions, then OttoTester starts."
WIZARD=(docker run --rm -i -v "$DIR:/install" -w /app/installer --entrypoint node)
# On Linux the container would write .env as root; write it as you instead.
if [ "$(uname -s)" = "Linux" ]; then WIZARD+=(--user "$(id -u):$(id -g)"); fi
# A terminal to type into, when there is one. Checked by opening it: a
# /dev/tty that exists but has no terminal behind it fails to open.
HAVE_TTY=0
if { : </dev/tty; } 2>/dev/null; then HAVE_TTY=1; WIZARD+=(-t); fi
# The OttoCloud to use, passed only when set so a normal install is
# unchanged. The wizard checks it before its first question. An image from
# before the wizard built its links from it still checks the key there and
# saves it, but shows production's links.
if [ -n "${OTTOCLOUD_API_URL:-}" ]; then WIZARD+=(-e "OTTOCLOUD_API_URL=$OTTOCLOUD_API_URL"); fi
WIZARD+=("$IMAGE" --import tsx scripts/installer/main.mjs /install/.env .env.example --address "$ADDRESS")
if [ "$HAVE_TTY" = 1 ]; then
  "${WIZARD[@]}" </dev/tty || { cleanup; exit 1; }
else
  "${WIZARD[@]}" || { cleanup; exit 1; }
fi

# ── 5. start, and wait until it answers ────────────────────────────
# What to do next, under the address: create an account for OttoTester,
# which is not the AI company account the wizard just asked about, and the
# first one is the admin. Read from the running app, which names the
# company the same way its Create account screen does. An app that sends
# no firstAccount already has an account (or predates the field), so
# nothing is added. If the app can't be asked, the plain wording. Never
# stops the install.
next_steps() {
  local settings="" supplier="" other
  settings=$(curl -fsS --max-time 5 "$ADDRESS/api/public-settings" 2>/dev/null) || settings=""
  if [ -n "$settings" ]; then
    case "$settings" in *'"firstAccount"'*) ;; *) return 0 ;; esac
    supplier=$(printf '%s' "$settings" | sed -n 's/.*"supplierName":"\([^"]*\)".*/\1/p')
  fi
  if [ -n "$supplier" ]; then other="your $supplier account"; else other="the account you set up for AI models"; fi
  say "Open it and create an account for OttoTester. It's separate from $other."
  case "$settings" in *'"becomesAdmin":false'*) ;; *) say "The first account you create is the admin." ;; esac
}

# The closing summary of a finished install: where OttoTester is, and the
# helper's commands to stop, start, read the log, back up, update and
# uninstall it.
show_commands() {
  say "  Installed in   $DIR"
  say "  Stop it        $DIR/ottotester stop"
  say "  Start it       $DIR/ottotester start"
  say "  See the log    $DIR/ottotester logs"
  say "  Back it up     $DIR/ottotester backup"
  say "  Update it      $DIR/ottotester update"
  say "  Uninstall it   $DIR/ottotester uninstall"
}

say ""
say "Starting OttoTester $RELEASE..."
(cd "$DIR" && docker compose up -d) || stop "OttoTester did not start." \
  "See what happened with: $DIR/ottotester logs"
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null "$ADDRESS/api/health" 2>/dev/null; then
    say ""
    say "OttoTester $RELEASE is running at $ADDRESS"
    next_steps
    say ""
    show_commands
    say ""
    exit 0
  fi
  sleep 5
done
stop "OttoTester started but is not answering at $ADDRESS after 10 minutes." \
  "See what happened with: $DIR/ottotester logs"
