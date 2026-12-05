/**
 * A scratch self-host install with stand-ins for `docker`, `curl` and
 * `sleep` first on the PATH, shared by the tests of the helper's `update`,
 * `uninstall`, `backup` and `restore` commands (scripts/install/ottotester).
 *
 * The stand-in Docker logs every call and answers like a release install
 * would. Its answers are set per test through FAKE_* variables. It remembers
 * the images and volumes the helper removed (in <log>.gone), so a second
 * look sees them gone, and FAKE_DOWN_AFTER_STOP makes it stop answering
 * once OttoTester is stopped. It changes no container or volume, so these
 * tests check what the helper does and in what order, never that a
 * container or volume is actually gone. That was checked by hand against
 * real Docker. The one real thing it does: a command the helper runs in a
 * container on /data is run on the install's own data folder, so a backup
 * holds that folder and a restore puts it back. A dump of the database is
 * one line, and a restore keeps what it was given in <log>.restored.
 *
 * Not a test file itself: the runner picks up only `*.test.mjs`.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const HELPER = path.join(REPO_ROOT, 'scripts/install/ottotester')
export const REPO = 'ghcr.io/example/ottotester'

function findBash() {
  const script = process.platform === 'win32' ? 'cygpath -w "$(command -v bash)"' : 'command -v bash'
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}
export const BASH = findBash()
export const HAVE_BASH = BASH !== null

const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
# Docker has stopped answering.
[ -e "$FAKE_LOG.down" ] && exit 1
gone=" $(cat "$FAKE_LOG.gone" 2>/dev/null | tr '\\n' ' ') "
case "$1" in
  pull) [ -n "$FAKE_PULL_FAIL" ] && exit 1; exit 0 ;;
  image) [ -n "$FAKE_PULL_FAIL" ] && exit 1
    case "$3" in *"$FAKE_MISSING"*) [ -n "$FAKE_MISSING" ] && exit 1 ;; esac
    exit 0 ;;
  tag) [ -n "$FAKE_TAG_FAIL" ] && exit 1; exit 0 ;;
  run)
    # run --rm --entrypoint <program> <image> <args...>
    program=$4; image=$5; shift 5
    if [ "$program" = sh ]; then
      # The license copy: each image's own text, none (exit 3), or Docker
      # failing, per FAKE_LICENSE.
      case "$FAKE_LICENSE" in absent) exit 3 ;; fail) exit 125 ;; esac
      printf 'License for %s\\n' "$image"
      exit 0
    elif [ "$program" = node ]; then
      printf '{"release":"%s","oldestCompatible":"%s"}\\n' "$FAKE_NEW" "$FAKE_OLDEST"
    elif [ "$1" = /app/compose/docker-compose.yml ]; then
      # The release's own Compose file, as an install holds it: the
      # image's tag when it names a release, else FAKE_NEW's.
      tag=\${image##*:}; case "$tag" in v[0-9]*) ;; *) tag=$FAKE_NEW ;; esac
      printf 'name: ottotester-install\\nservices:\\n  app:\\n    image: %s:%s\\n' "$FAKE_REPO" "$tag"
      # A release that passes the database password on, when the test says so.
      [ -n "$FAKE_PASSWORD_COMPOSE" ] && printf '%s' "$PASSWORD_COMPOSE"
    elif [ -n "$FAKE_HELPER" ]; then
      # The new release's own helper, when a test names one.
      cat "$FAKE_HELPER"
    else
      printf '#!/bin/sh\\necho new helper\\n'
    fi
    exit 0 ;;
  compose)
    # compose [--profile <name> | -f <file> | --env-file <file>]... <command> <args...>
    shift
    while [ "$1" = --profile ] || [ "$1" = -f ] || [ "$1" = --env-file ]; do shift 2; done
    command=$1; shift
    # The services running, as words: FAKE_RUNNING to begin with, then as
    # the helper starts and stops them.
    running="$FAKE_LOG.running"
    [ -e "$running" ] || echo "$FAKE_RUNNING" > "$running"
    case "$command" in
      logs) echo "the new version's log" ;;
      pull) [ -n "$FAKE_COMPOSE_PULL_FAIL" ] && exit 1 ;;
      config) for i in $FAKE_IMAGES; do echo "$i"; done ;;
      stop)
        [ -n "$FAKE_STOP_FAIL" ] && exit 1
        [ -n "$FAKE_DOWN_AFTER_STOP" ] && : > "$FAKE_LOG.down"
        : > "$running" ;;
      down) : > "$running" ;;
      # up -d, or up -d --no-deps <service>. The first time the database
      # starts with MONGODB_PASSWORD in .env, it keeps that password from
      # then on (in <log>.dbpassword), as mongo's own startup does.
      up) if [ "$2" = --no-deps ]; then echo "$(cat "$running") $3" > "$running"; else echo app mongo > "$running"; fi
        if [ "$3" = mongo ] || [ "$2" != --no-deps ]; then
          [ -s "$FAKE_LOG.dbpassword" ] || sed -n 's/^MONGODB_PASSWORD=//p' .env > "$FAKE_LOG.dbpassword"
        fi ;;
      # rm -sf <service>
      rm) echo " $(cat "$running") " | sed "s/ $2 / /" > "$running.new"; mv "$running.new" "$running" ;;
      # ps --status running -q <service>: an id while it runs.
      # ps mongo --format {{.Health}}: always ready.
      ps)
        if [ "$1" = --status ]; then
          case " $(cat "$running") " in *" $4 "*) echo "id-$4" ;; esac
        else
          echo healthy
        fi ;;
      pause) [ -n "$FAKE_PAUSE_FAIL" ] && exit 1 ;;
      # exec -T mongo <program> ...: the database's size, a dump that is one
      # line, and a restore that keeps what it was given.
      # A tool run through the helper's sign-in wrapper is
      # exec -T mongo sh -c <script> sh <program> ...
      exec)
        program=$3
        [ "$program" = sh ] && program=$7
        case "$program" in
          # Straight in, with no password: refused, as a database with sign-in
          # turned on does, unless the test says it is still open.
          # Straight in, with no password: let in only while the database
          # has none, or the test says it is still open.
          mongosh)
            if [ "$3" = mongosh ]; then
              [ -n "$FAKE_DB_OPEN" ] && exit 0
              [ -s "$FAKE_LOG.dbpassword" ] && exit 1
              exit 0
            fi
            echo "\${FAKE_DB_BYTES:-2048}" ;;
          # exec -T -e DB_CHECK_URI mongo sh -c 'mongosh "$DB_CHECK_URI" ...':
          # signs in only with the password the database keeps.
          DB_CHECK_URI) [ -s "$FAKE_LOG.dbpassword" ] || exit 0
            case "$DB_CHECK_URI" in *":$(cat "$FAKE_LOG.dbpassword")@"*) exit 0 ;; esac
            exit 1 ;;
          # exec -T app node dist/scripts/version.js commit: the release is
          # confirmed in use.
          node) case "$*" in *" commit"*) : > "$FAKE_LOG.committed" ;; esac ;;
          mongodump) [ -n "$FAKE_DUMP_FAIL" ] && exit 1; printf 'the database\\n' | gzip ;;
          mongorestore) [ -n "$FAKE_RESTORE_FAIL" ] && exit 1; gzip -dc > "$FAKE_LOG.restored" ;;
        esac ;;
      # run --rm --no-deps -T --user 0 --entrypoint <program> app <args...>:
      # done for real on the install's own data folder, standing in for the
      # container's /data.
      run)
        program=$7; shift 8
        mkdir -p data
        case "$program" in
          du) printf '%s\\t/data\\n' "\${FAKE_DATA_KB:-4}" ;;
          tar) case "$1" in -czf) tar -czf - -C data . ;; -xzf) tar -xzf - -C data ;; esac ;;
          sh) find data -mindepth 1 -delete ;;
        esac ;;
    esac
    exit 0 ;;
  images)
    # images -q <image>: an id while it is here.
    # images --format ...: every image here, by name.
    if [ "$2" = --format ]; then
      for i in $FAKE_IMAGES $FAKE_OTHER_IMAGES; do case "$gone" in *" $i "*) ;; *) echo "$i" ;; esac; done
      exit 0
    fi
    case "$gone" in *" $3 "*) exit 0 ;; esac
    case " $FAKE_IMAGES $FAKE_OTHER_IMAGES " in *" $3 "*) echo "id-$3" ;; esac
    exit 0 ;;
  ps)
    # ps -aq --filter label=... | ancestor=<image>
    case "$4" in
      label=*) for c in $FAKE_LEFT_CONTAINERS; do echo "$c"; done ;;
      ancestor=*) [ "\${4#ancestor=}" = "$FAKE_SHARED" ] && echo shared-container ;;
    esac
    exit 0 ;;
  volume)
    case "$2" in
      # ls -q [--filter label=...]: the labeled ones, or every one
      ls) list="$FAKE_VOLUMES"; [ -z "$4" ] && list="$FAKE_VOLUMES $FAKE_OLD_VOLUMES"
        for v in $list; do case "$gone" in *" $v "*) ;; *) echo "$v" ;; esac; done ;;
      rm) [ "$3" = "$FAKE_VOLUME_RM_FAIL" ] && exit 1; echo "$3" >> "$FAKE_LOG.gone" ;;
    esac
    exit 0 ;;
  rmi) [ "$2" = "$FAKE_RMI_FAIL" ] && exit 1; echo "$2" >> "$FAKE_LOG.gone"; exit 0 ;;
esac
exit 0
`

// The app answers only while the Compose file names the healthy version.
// Like the server, it won't start on a database with no password once its
// release is confirmed in use.
const FAKE_CURL = `#!/bin/sh
echo "curl $*" >> "$FAKE_LOG"
if [ -e "$FAKE_LOG.committed" ] && ! [ -s "$FAKE_LOG.dbpassword" ]; then
  case "$(sed -n 's/^MONGODB_URI=//p' .env)" in ''|mongodb://mongo:*|mongodb://mongo/*) exit 7 ;; esac
fi
grep -q "image: .*:$FAKE_HEALTHY\\$" docker-compose.yml
`

/** The database password and signed-in addresses every install made since
 * passwords has. An install without them is one from before, which the
 * helper gives them. */
export const DB_PASSWORD_LINE = 'MONGODB_PASSWORD=standinpassword\nMONGODB_URI=mongodb://ottotester:standinpassword@mongo:27017/ottotester?authSource=admin\nMONGODB_BI_URI=mongodb://ottotester:standinpassword@mongo:27017/ottotester_bi?authSource=admin\n'

/** The lines a release's Compose file has once it passes the database
 * password on to mongo. Restore turns the password on only for such a
 * release. */
export const PASSWORD_COMPOSE = '  mongo:\n    environment:\n      MONGO_INITDB_ROOT_PASSWORD: ${MONGODB_PASSWORD:-}\n'

/** A scratch install on v1.2.0, with the stand-ins on its PATH.
 * `passwordCompose` gives it, and the release images, a Compose file that
 * passes the database password on (run it with FAKE_PASSWORD_COMPOSE=1). */
export function install({ env = `OTTOTESTER_PORT=8090\n${DB_PASSWORD_LINE}`, data = false, passwordCompose = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'otto-helper-'))
  const bin = path.join(root, 'bin')
  const dir = path.join(root, 'install')
  mkdirSync(bin)
  mkdirSync(dir)
  for (const [name, body] of [['docker', FAKE_DOCKER], ['curl', FAKE_CURL], ['sleep', '#!/bin/sh\nexit 0\n']]) {
    writeFileSync(path.join(bin, name), body)
    chmodSync(path.join(bin, name), 0o755)
  }
  writeFileSync(path.join(dir, 'docker-compose.yml'), `name: ottotester-install\nservices:\n  app:\n    image: ${REPO}:v1.2.0\n${passwordCompose ? PASSWORD_COMPOSE : ''}`)
  writeFileSync(path.join(dir, '.env'), env)
  if (data) {
    mkdirSync(path.join(dir, 'data'))
    writeFileSync(path.join(dir, 'data', 'report.html'), 'a saved run\n')
  }
  copyFileSync(HELPER, path.join(dir, 'ottotester'))
  const helperBefore = readFileSync(path.join(dir, 'ottotester'), 'utf8')
  return { root, bin, dir, helperBefore }
}

/** Runs `./ottotester <command> <args>` in the scratch install. `fake` sets
 * the stand-ins' answers; `input` is what is typed, if anything. */
export function runHelper({ bin, dir, root }, command, args, fake = {}, input = '') {
  const log = path.join(root, 'docker.log')
  writeFileSync(log, '')
  // Each run starts with the services FAKE_RUNNING names.
  rmSync(`${log}.running`, { force: true })
  const res = spawnSync(BASH, [path.join(dir, 'ottotester'), command, ...args], {
    encoding: 'utf8',
    input,
    // Run from outside the install, as a person might, so the helper's own
    // `cd` is what puts it in the folder.
    cwd: root,
    env: {
      ...process.env,
      PATH: [bin, path.dirname(BASH), process.env.PATH].join(path.delimiter),
      FAKE_LOG: log,
      FAKE_REPO: REPO,
      FAKE_NEW: 'v1.3.0',
      FAKE_OLDEST: 'v1.0.0',
      FAKE_HEALTHY: 'none',
      // The services running: OttoTester is up unless a test says not.
      FAKE_RUNNING: 'app mongo',
      PASSWORD_COMPOSE,
      ...fake,
    },
  })
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return { ...res, output: res.stdout + res.stderr, calls }
}
