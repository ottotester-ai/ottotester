/**
 * The self-host installer (scripts/install/install.sh) and the wizard step
 * that points an install's settings at its own address.
 *
 * The installer's promise is that it writes nothing until Docker is there
 * and running. These run it for real, with a PATH that has no Docker, or a
 * stand-in Docker whose `info` fails, and check it stops with the right
 * message and leaves no install folder behind. Needs bash, which the CI
 * runner and Git for Windows both have; skips otherwise.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyInstallAddress, readSetting, withoutSocialSignIn, SOCIAL_SIGN_IN_SETTINGS } from '../installer/steps.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const INSTALL_SH = path.join(REPO_ROOT, 'scripts/install/install.sh')
/** bash's full path, because the tests replace PATH and Node looks the
 * command up on the PATH it is given. Git for Windows needs its path turned
 * into a Windows one. */
function findBash() {
  const script = process.platform === 'win32' ? 'cygpath -w "$(command -v bash)"' : 'command -v bash'
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}
const BASH = findBash()
const HAVE_BASH = BASH !== null

/** Runs install.sh with only `binDir` on PATH (plus what bash needs to start). */
function runInstaller(binDir, installDir) {
  return spawnSync(BASH, [INSTALL_SH], {
    encoding: 'utf8',
    env: { PATH: binDir, HOME: path.dirname(installDir), OTTOTESTER_DIR: installDir },
  })
}

function scratch() {
  const root = mkdtempSync(path.join(tmpdir(), 'otto-install-'))
  const bin = path.join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  return { root, bin, installDir: path.join(root, 'ottotester') }
}

test('stops when Docker is not installed, and writes nothing', { skip: !HAVE_BASH }, () => {
  const { root, bin, installDir } = scratch()
  try {
    const res = runInstaller(bin, installDir)
    assert.notEqual(res.status, 0)
    assert.match(res.stdout, /Docker is not installed\./)
    assert.match(res.stdout, /Nothing was installed\./)
    assert.equal(existsSync(installDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stops when Docker is installed but not running, and writes nothing', { skip: !HAVE_BASH }, () => {
  const { root, bin, installDir } = scratch()
  try {
    // A stand-in Docker that exists but whose daemon is unreachable.
    const fake = path.join(bin, 'docker')
    writeFileSync(fake, '#!/bin/sh\n[ "$1" = "info" ] && exit 1\nexit 0\n')
    chmodSync(fake, 0o755)
    const res = runInstaller(bin, installDir)
    assert.notEqual(res.status, 0)
    assert.match(res.stdout, /Docker is installed but not running\./)
    assert.equal(existsSync(installDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** A stand-in Docker whose `info` fails with `message` on its error output. */
function failingInfo(bin, message) {
  const fake = path.join(bin, 'docker')
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "info" ]; then echo '${message}' >&2; exit 1; fi\nexit 0\n`)
  chmodSync(fake, 0o755)
}

test('stops when Docker refuses this user, without calling Docker stopped', { skip: !HAVE_BASH }, () => {
  const { root, bin, installDir } = scratch()
  try {
    failingInfo(bin, 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock')
    const res = runInstaller(bin, installDir)
    assert.notEqual(res.status, 0)
    assert.match(res.stdout, /Your user is not allowed to use Docker\./)
    // bash reports Linux through $OSTYPE; Git Bash on Windows and macOS get the plain advice.
    if (process.platform === 'linux') {
      assert.match(res.stdout, /sudo usermod -aG docker \$USER/)
      assert.match(res.stdout, /log out and back in/)
    } else {
      assert.doesNotMatch(res.stdout, /usermod/)
    }
    assert.doesNotMatch(res.stdout, /not running/)
    assert.equal(existsSync(installDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('"permission denied" about something other than the connection still means not running', { skip: !HAVE_BASH }, () => {
  const { root, bin, installDir } = scratch()
  try {
    failingInfo(bin, 'WARNING: Error loading config file: open /home/u/.docker/config.json: permission denied')
    const res = runInstaller(bin, installDir)
    assert.notEqual(res.status, 0)
    assert.match(res.stdout, /Docker is installed but not running\./)
    assert.equal(existsSync(installDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the "not installed" stop says where to get Docker, in both install scripts', () => {
  for (const file of ['scripts/install/install.sh', 'scripts/install/install.ps1']) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    const at = text.indexOf("'Docker is not installed.'") >= 0 ? text.indexOf("'Docker is not installed.'") : text.indexOf('"Docker is not installed."')
    assert.ok(at >= 0, `${file} has a "not installed" stop`)
    assert.match(text.slice(at, at + 400), /https:\/\/docs\.docker\.com\/get-docker\//, file)
  }
})

test('both install scripts give the wizard only arguments every released wizard accepts', async () => {
  // The install scripts are always the newest, but the image they run can be
  // an older pinned or cached release, whose wizard refuses any argument but
  // --address. Anything new reaches the wizard through the environment.
  const { readFileSync } = await import('node:fs')
  for (const [file, tail] of [
    ['scripts/install/install.sh', '--address "$ADDRESS")'],
    ['scripts/install/install.ps1', '--address $Address'],
  ]) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    const line = text.split(/\r?\n/).find((l) => l.includes('scripts/installer/main.mjs'))
    assert.ok(line, `${file} starts the wizard`)
    assert.ok(line.trimEnd().endsWith(`main.mjs /install/.env .env.example ${tail}`), `${file}: ${line.trim()}`)
  }
})

/**
 * Runs install.sh to the wizard with a stand-in Docker that answers every
 * step before it, records what the wizard is given, and stops there. Returns
 * the recorded arguments, one per line.
 */
function wizardArgs(extraEnv) {
  const { root, bin, installDir } = scratch()
  try {
    const record = path.join(root, 'wizard-args')
    const fake = path.join(bin, 'docker')
    writeFileSync(
      fake,
      [
        '#!/bin/sh',
        'if [ "$1" = run ]; then',
        '  case "$*" in',
        `    *version.js*) echo '{"release":"v9.9.9"}' ;;`,
        `    *main.mjs*) printf '%s\\n' "$@" > "$RECORD"; exit 1 ;;`,
        '  esac',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
    )
    chmodSync(fake, 0o755)
    const res = spawnSync(BASH, [INSTALL_SH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        HOME: root,
        OTTOTESTER_DIR: installDir,
        // A port nothing listens on, so the free-port check passes.
        OTTOTESTER_PORT: '18977',
        RECORD: record,
        ...extraEnv,
      },
    })
    assert.notEqual(res.status, 0, 'the stand-in wizard stops the install')
    assert.ok(existsSync(record), `the wizard was started\n${res.stdout}\n${res.stderr}`)
    assert.equal(existsSync(installDir), false, 'the folder it made is removed')
    return readFileSync(record, 'utf8').split(/\r?\n/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('install.sh passes OTTOCLOUD_API_URL to the wizard when it is set', { skip: !HAVE_BASH }, () => {
  const args = wizardArgs({ OTTOCLOUD_API_URL: 'https://cloud.example.com' })
  const i = args.indexOf('OTTOCLOUD_API_URL=https://cloud.example.com')
  assert.ok(i > 0 && args[i - 1] === '-e', args.join(' '))
})

test('install.sh passes no OttoCloud address when the setting is unset or blank', { skip: !HAVE_BASH }, () => {
  // Node leaves a variable set to undefined out of the child's environment.
  for (const value of [undefined, '']) {
    const args = wizardArgs({ OTTOCLOUD_API_URL: value })
    assert.ok(!args.some((a) => a.startsWith('OTTOCLOUD_API_URL')), args.join(' '))
  }
})

test('install.ps1 passes OTTOCLOUD_API_URL to the wizard only when it is set', () => {
  // No PowerShell on every runner, so this one reads the script: the setting
  // joins the wizard's environment inside a check that it is set, and the
  // wizard's docker command takes that environment.
  const text = readFileSync(path.join(REPO_ROOT, 'scripts/install/install.ps1'), 'utf8')
  assert.match(text, /if \(\$env:OTTOCLOUD_API_URL\) \{ \$WizardEnv \+= @\('-e', "OTTOCLOUD_API_URL=\$env:OTTOCLOUD_API_URL"\) \}/)
  const run = text.split(/\r?\n/).find((l) => l.includes('scripts/installer/main.mjs'))
  assert.match(run, /@WizardEnv/)
})

// ── Step 2: the image download ─────────────────────────────────────
//
// The download goes through `docker compose ... -f - pull`, fed a
// one-service file on stdin, so its progress bars match step 5's. The
// stand-in Docker below records that file and the arguments, fails the
// pull when PULL_EXIT says so, and has a copy of the image only when
// HAVE_IMAGE is 1. Everything else succeeds, and the wizard stops the
// install, so a run that gets past step 2 ends there.

const DOWNLOAD_DOCKER = [
  '#!/bin/sh',
  'case "$1 $2" in',
  '  "compose -p") cat > "$RECORD_STDIN"; printf \'%s\\n\' "$@" > "$RECORD_ARGS"; exit "${PULL_EXIT:-0}" ;;',
  '  "image inspect") [ "$HAVE_IMAGE" = 1 ] && exit 0; exit 1 ;;',
  'esac',
  'if [ "$1" = run ]; then',
  '  case "$*" in',
  `    *version.js*) echo '{"release":"v9.9.9"}' ;;`,
  '    *main.mjs*) : > "$RECORD_WIZARD"; exit 1 ;;',
  '  esac',
  'fi',
  'exit 0',
  '',
].join('\n')

const DEFAULT_IMAGE = 'ghcr.io/ottotester-ai/ottotester:latest'
const ONE_SERVICE_FILE = `services:\n  ottotester:\n    image: ${DEFAULT_IMAGE}\n`

/** Runs `run(env)` with the download stand-in on PATH and returns what it
 * recorded. `run` starts the script under test and returns its result. */
function withDownloadDocker({ pullExit, haveImage }, run) {
  const { root, bin, installDir } = scratch()
  try {
    writeFileSync(path.join(bin, 'docker'), DOWNLOAD_DOCKER)
    chmodSync(path.join(bin, 'docker'), 0o755)
    const rec = (name) => path.join(root, name)
    const res = run({
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: root,
      OTTOTESTER_DIR: installDir,
      OTTOTESTER_PORT: '18977',
      PULL_EXIT: String(pullExit),
      HAVE_IMAGE: haveImage ? '1' : '0',
      RECORD_STDIN: rec('stdin'),
      RECORD_ARGS: rec('args'),
      RECORD_WIZARD: rec('wizard'),
    })
    const read = (name) => (existsSync(rec(name)) ? readFileSync(rec(name), 'utf8') : null)
    return {
      res,
      stdin: read('stdin'),
      args: (read('args') ?? '').split(/\r?\n/).filter(Boolean),
      reachedWizard: existsSync(rec('wizard')),
      folderLeft: existsSync(installDir),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const runInstallSh = (env) => spawnSync(BASH, [INSTALL_SH], { encoding: 'utf8', env })

test('install.sh downloads the image through Compose with a one-service file', { skip: !HAVE_BASH }, () => {
  const r = withDownloadDocker({ pullExit: 0, haveImage: false }, runInstallSh)
  assert.equal(r.stdin, ONE_SERVICE_FILE)
  assert.deepEqual(r.args, ['compose', '-p', 'ottotester-download', '-f', '-', 'pull'])
  assert.ok(r.reachedWizard, r.res.stdout + r.res.stderr)
})

test('install.sh uses the copy already here when the download fails', { skip: !HAVE_BASH }, () => {
  const r = withDownloadDocker({ pullExit: 1, haveImage: true }, runInstallSh)
  assert.match(r.res.stdout, /so using the copy already on this machine\./)
  assert.ok(r.reachedWizard, r.res.stdout + r.res.stderr)
})

test('install.sh stops and writes nothing when the download fails with no copy here', { skip: !HAVE_BASH }, () => {
  const r = withDownloadDocker({ pullExit: 1, haveImage: false }, runInstallSh)
  assert.notEqual(r.res.status, 0)
  assert.match(r.res.stdout, /Could not download /)
  assert.match(r.res.stdout, /Nothing was installed\./)
  assert.equal(r.reachedWizard, false)
  assert.equal(r.folderLeft, false)
})

test('the install address replaces every development address and turns tracing off', () => {
  const example = [
    'BETTER_AUTH_URL=http://localhost:3002',
    'SLACK_REDIRECT_URI=http://localhost:8090/api/slack/oauth/callback',
    'CORS_ORIGINS=http://localhost:8090',
    'FRONTEND_URL=http://localhost:8090',
    'PHOENIX_ENDPOINT=http://phoenix:6006',
    'PHOENIX_PUBLIC_URL=http://localhost:6006',
    'MONGODB_URI=mongodb://mongo:27017/ottotester',
    '',
  ].join('\n')

  const text = applyInstallAddress(example, 'http://localhost:8095')

  assert.equal(readSetting(text, 'OTTOTESTER_PORT'), '8095')
  for (const name of ['BETTER_AUTH_URL', 'CORS_ORIGINS', 'FRONTEND_URL']) {
    assert.equal(readSetting(text, name), 'http://localhost:8095', name)
  }
  assert.equal(readSetting(text, 'SLACK_REDIRECT_URI'), 'http://localhost:8095/api/slack/oauth/callback')
  assert.equal(readSetting(text, 'PHOENIX_ENDPOINT'), '')
  assert.equal(readSetting(text, 'PHOENIX_PUBLIC_URL'), '')
  assert.equal(readSetting(text, 'MONGODB_URI'), 'mongodb://mongo:27017/ottotester', 'unrelated settings stay')
  assert.equal(
    readSetting(text, 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES'),
    'allowed',
    'a self-host install lets reference-doc links read its own network',
  )
  const chosen = applyInstallAddress(`${example}REFERENCE_DOC_LINK_INTERNAL_ADDRESSES=blocked\n`, 'http://localhost:8095')
  assert.equal(
    readSetting(chosen, 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES'),
    'blocked',
    'a rerun keeps a value someone set on purpose',
  )
  const blank = applyInstallAddress(`${example}REFERENCE_DOC_LINK_INTERNAL_ADDRESSES=\n`, 'http://localhost:8095')
  assert.equal(readSetting(blank, 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES'), 'allowed', 'a blank value is filled in')
  assert.equal(applyInstallAddress(text, 'http://localhost:8095'), text, 'a second run changes nothing')
})

test('every live development address in .env.example is one the install step rewrites', async () => {
  // Holds the list in applyInstallAddress against the template it rewrites:
  // a new development address added to .env.example would otherwise reach
  // every install unchanged.
  const { readFileSync } = await import('node:fs')
  const example = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8')
  const rewritten = applyInstallAddress(example, 'http://localhost:8095')
  const leftovers = rewritten
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l) && /localhost:(3002|8090|6006)|phoenix:6006|host\.docker\.internal/.test(l))
  assert.deepEqual(leftovers, [])
})

// ── Google, GitHub and Microsoft sign-in ─────────────────────────────
// An installed copy never offers them, so the image-install step takes their
// settings out of .env. The Compose file blanks them as well; that half is
// held in self-host-compose.test.mjs.

/** The shipped `.env.example`, with Windows line endings made plain. */
function readExample() {
  return readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8').replace(/\r\n/g, '\n')
}

/** Whether `out` is `text` with some lines taken out and nothing else changed. */
function onlyRemoved(text, out) {
  const before = text.split('\n')
  let i = 0
  for (const line of out.split('\n')) {
    while (i < before.length && before[i] !== line) i++
    if (i === before.length) return false
    i++
  }
  return true
}

test('the shipped .env.example loses every sign-in setting and its description, and nothing else', () => {
  const example = readExample()
  const out = withoutSocialSignIn(example)

  for (const name of SOCIAL_SIGN_IN_SETTINGS) {
    assert.doesNotMatch(out, new RegExp(`^#?\\s*${name}=`, 'm'), name)
  }
  assert.doesNotMatch(out, /OAuth providers|Microsoft tenant scope/, 'the comments describing them go too')
  assert.ok(onlyRemoved(example, out), 'lines are only taken out, never changed or added')
  const removed = example.split('\n').length - out.split('\n').length
  const kept = (t) => t.split('\n').filter((l) => /^\s*$|^#/.test(l) === false && !SOCIAL_SIGN_IN_SETTINGS.some((n) => l.startsWith(n + '=')))
  assert.deepEqual(kept(out), kept(example), 'every other setting stays, in order')
  assert.ok(removed > SOCIAL_SIGN_IN_SETTINGS.length, 'the description lines went with the settings')
  const doubled = (t) => (t.match(/\n\n\n/g) ?? []).length
  assert.equal(doubled(out), doubled(example), 'no new doubled blank line where the block was')
  assert.match(out, /^GITHUB_APP_ID=/m, "the GitHub App's settings are a different thing and stay")
})

test('keys someone filled in are taken out too, live or commented out', () => {
  const text = [
    'BETTER_AUTH_URL=http://localhost:8095',
    '',
    'GOOGLE_CLIENT_ID=123.apps.googleusercontent.com',
    'GOOGLE_CLIENT_SECRET="shh"',
    '# GITHUB_CLIENT_ID=old',
    'MICROSOFT_TENANT_ID=organizations',
    '',
    'SLACK_CLIENT_ID=abc',
    '',
  ].join('\n')
  assert.equal(withoutSocialSignIn(text), 'BETTER_AUTH_URL=http://localhost:8095\n\nSLACK_CLIENT_ID=abc\n')
})

test('keys written with export or with spaces around = are taken out too', () => {
  // A .env reader accepts both forms, so a key written either way would
  // still be in the saved file.
  const text = [
    'PORT=1',
    'GOOGLE_CLIENT_ID = abc',
    'export GOOGLE_CLIENT_SECRET=secret',
    '#export GITHUB_CLIENT_ID=old',
    '# export MICROSOFT_CLIENT_SECRET = old',
    'GOOGLE_CLIENT_IDENTITY=kept',
    'SLACK_CLIENT_ID=abc',
    '',
  ].join('\n')
  assert.equal(withoutSocialSignIn(text), 'PORT=1\nGOOGLE_CLIENT_IDENTITY=kept\nSLACK_CLIENT_ID=abc\n')
})

test('a note someone wrote above a key stays; only the shipped description goes', () => {
  const note = '# Keep this deployment note\nGOOGLE_CLIENT_ID=x\nPORT=1\n'
  assert.equal(withoutSocialSignIn(note), '# Keep this deployment note\nPORT=1\n')
  const shipped = '# OAuth providers (optional). Leave the variables blank or unset to\n# disable a provider.\nGOOGLE_CLIENT_ID=x\nPORT=1\n'
  assert.equal(withoutSocialSignIn(shipped), 'PORT=1\n')
})

test('a commented-out setting right above a shipped block is not taken as part of it', () => {
  const text = '# CORS_ORIGINS=http://example.com\n# OAuth providers (optional).\nGOOGLE_CLIENT_ID=x\nPORT=1\n'
  assert.equal(withoutSocialSignIn(text), '# CORS_ORIGINS=http://example.com\nPORT=1\n')
  const spaced = '# export CORS_ORIGINS = http://example.com\n# OAuth providers (optional).\nexport GOOGLE_CLIENT_ID = x\nPORT=1\n'
  assert.equal(withoutSocialSignIn(spaced), '# export CORS_ORIGINS = http://example.com\nPORT=1\n')
})

test('sign-in removal changes nothing when there is nothing to remove, and a second run is a no-op', () => {
  const plain = 'PORT=1\n\n\nGITHUB_APP_ID=2\n'
  assert.equal(withoutSocialSignIn(plain), plain, 'blank lines elsewhere are left alone')
  const example = readExample()
  const once = withoutSocialSignIn(example)
  assert.equal(withoutSocialSignIn(once), once)
  const windows = 'PORT=1\r\nGOOGLE_CLIENT_ID=x\r\nSLACK_CLIENT_ID=abc\r\n'
  assert.equal(withoutSocialSignIn(windows), 'PORT=1\r\nSLACK_CLIENT_ID=abc\r\n', 'Windows line endings are kept')
})

// ── The lines under "is running at" ──────────────────────────────────
// Each script's next-steps function runs on its own against a stand-in for
// the running app's /api/public-settings answer. NO_APP means the app
// could not be asked at all.

const NO_APP = null
const NEW_INSTALL = '{"email":{"enabled":false},"firstAccount":{"becomesAdmin":true,"supplierName":"OpenAI"}}'
const CASES = [
  {
    name: 'names the AI company and says the first account is the admin',
    settings: NEW_INSTALL,
    lines: [
      "Open it and create an account for OttoTester. It's separate from your OpenAI account.",
      'The first account you create is the admin.',
    ],
  },
  {
    name: 'leaves out the admin line when INITIAL_SUPERADMINS names someone',
    settings: '{"email":{"enabled":false},"firstAccount":{"becomesAdmin":false,"supplierName":"OttoCloud"}}',
    lines: ["Open it and create an account for OttoTester. It's separate from your OttoCloud account."],
  },
  {
    name: 'says "AI models" when the app names no company',
    settings: '{"email":{"enabled":false},"firstAccount":{"becomesAdmin":true}}',
    lines: [
      "Open it and create an account for OttoTester. It's separate from the account you set up for AI models.",
      'The first account you create is the admin.',
    ],
  },
  {
    name: 'adds nothing when the install already has an account',
    settings: '{"email":{"enabled":false}}',
    lines: [],
  },
  {
    name: 'gives the plain wording when the app cannot be asked',
    settings: NO_APP,
    lines: [
      "Open it and create an account for OttoTester. It's separate from the account you set up for AI models.",
      'The first account you create is the admin.',
    ],
  },
]

/** The function's text, from its first line to the closing brace at its
 * own indent. */
function functionText(file, firstLine, closing) {
  const lines = readFileSync(path.join(REPO_ROOT, file), 'utf8').split(/\r?\n/)
  const start = lines.indexOf(firstLine)
  assert.ok(start >= 0, `${file} has ${firstLine.trim()}`)
  const end = lines.indexOf(closing, start)
  return lines.slice(start, end + 1).join('\n')
}

for (const c of CASES) {
  test(`install.sh ${c.name}`, { skip: !HAVE_BASH }, () => {
    const { root, bin } = scratch()
    try {
      // A stand-in curl that answers with the case's settings, or fails.
      const fake = path.join(bin, 'curl')
      writeFileSync(fake, c.settings === NO_APP ? '#!/bin/sh\nexit 7\n' : `#!/bin/sh\nprintf '%s' '${c.settings}'\n`)
      chmodSync(fake, 0o755)
      const script = [
        'set -euo pipefail',
        `say() { printf '%s\n' "$*"; }`,
        'ADDRESS=http://localhost:18977',
        functionText('scripts/install/install.sh', 'next_steps() {', '}'),
        'next_steps',
      ].join('\n')
      const res = spawnSync(BASH, ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      })
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(res.stdout.split(/\r?\n/).filter(Boolean), c.lines)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

const PWSH = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0

for (const c of CASES) {
  // PowerShell is on GitHub's runners and on Windows; skipped where it isn't.
  test(`install.ps1 ${c.name}`, { skip: !PWSH }, () => {
    const answer =
      c.settings === NO_APP
        ? 'function Invoke-RestMethod { throw "no app" }'
        : `function Invoke-RestMethod { '${c.settings}' | ConvertFrom-Json }`
    const script = [
      "$Address = 'http://localhost:18977'",
      answer,
      functionText('scripts/install/install.ps1', '  function Write-NextSteps {', '  }'),
      'Write-NextSteps',
    ].join('\n')
    const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(res.stdout.split(/\r?\n/).filter(Boolean), c.lines)
  })
}

// The closing summary of a finished install, every line in order, the
// uninstall command included.
test('install.sh lists where OttoTester is and its commands, uninstall last', { skip: !HAVE_BASH }, () => {
  const script = [
    'set -euo pipefail',
    `say() { printf '%s\n' "$*"; }`,
    'DIR=/home/casey/ottotester',
    functionText('scripts/install/install.sh', 'show_commands() {', '}'),
    'show_commands',
  ].join('\n')
  const res = spawnSync(BASH, ['-c', script], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(res.stdout.split(/\r?\n/).filter(Boolean), [
    '  Installed in   /home/casey/ottotester',
    '  Stop it        /home/casey/ottotester/ottotester stop',
    '  Start it       /home/casey/ottotester/ottotester start',
    '  See the log    /home/casey/ottotester/ottotester logs',
    '  Back it up     /home/casey/ottotester/ottotester backup',
    '  Update it      /home/casey/ottotester/ottotester update',
    '  Uninstall it   /home/casey/ottotester/ottotester uninstall',
  ])
})

test('install.ps1 lists where OttoTester is and its commands, uninstall last', { skip: !PWSH }, () => {
  const script = [
    "$Dir = 'C:\\Users\\casey\\ottotester'",
    functionText('scripts/install/install.ps1', '  function Write-Commands {', '  }'),
    'Write-Commands',
  ].join('\n')
  const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(res.stdout.split(/\r?\n/).filter(Boolean), [
    '  Installed in   C:\\Users\\casey\\ottotester',
    '  Stop it        C:\\Users\\casey\\ottotester\\ottotester.ps1 stop',
    '  Start it       C:\\Users\\casey\\ottotester\\ottotester.ps1 start',
    '  See the log    C:\\Users\\casey\\ottotester\\ottotester.ps1 logs',
    '  Back it up     C:\\Users\\casey\\ottotester\\ottotester.ps1 backup',
    '  Update it      C:\\Users\\casey\\ottotester\\ottotester.ps1 update',
    '  Uninstall it   C:\\Users\\casey\\ottotester\\ottotester.ps1 uninstall',
  ])
})

/** Step 2 of install.ps1 on its own: from its heading to the line after
 * it, with a stand-in for `Stop-Install`. Docker is the real external
 * command on PATH (the stand-in script above), so the pipe into it is the
 * same native stdin the installer uses. */
function installPs1Step2(env) {
  const text = readFileSync(path.join(REPO_ROOT, 'scripts/install/install.ps1'), 'utf8')
  const start = text.indexOf('  # 2. the image')
  const end = text.indexOf('  $infoLine', start)
  assert.ok(start > 0 && end > start, 'install.ps1 still has its step 2 block')
  const script = [
    "$ErrorActionPreference = 'Continue'",
    "$Repo = 'ghcr.io/ottotester-ai/ottotester'",
    "$Version = 'latest'",
    'function Stop-Install([string]$Headline, [string[]]$Lines = @()) { Write-Host "STOPPED: $Headline"; foreach ($l in $Lines) { Write-Host $l }; exit 3 }',
    functionText('scripts/install/install.ps1', '  function Test-Docker {', '  }'),
    text.slice(start, end),
  ].join('\n')
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env })
}

// A shell-script stand-in for Docker needs a system that runs one as a
// command, so these skip on Windows as well as where there is no PowerShell.
const PS1_DOWNLOAD = !PWSH || process.platform === 'win32'

test('install.ps1 downloads the image through Compose with a one-service file', { skip: PS1_DOWNLOAD }, () => {
  const r = withDownloadDocker({ pullExit: 0, haveImage: false }, installPs1Step2)
  assert.equal(r.res.status, 0, r.res.stdout + r.res.stderr)
  assert.equal(r.stdin.replace(/\r\n/g, '\n'), ONE_SERVICE_FILE)
  assert.deepEqual(r.args, ['compose', '-p', 'ottotester-download', '-f', '-', 'pull'])
})

test('install.ps1 uses the copy already here when the download fails', { skip: PS1_DOWNLOAD }, () => {
  const r = withDownloadDocker({ pullExit: 1, haveImage: true }, installPs1Step2)
  assert.equal(r.res.status, 0, r.res.stdout + r.res.stderr)
  assert.match(r.res.stdout, /so using the copy already on this machine\./)
})

test('install.ps1 stops when the download fails with no copy here', { skip: PS1_DOWNLOAD }, () => {
  const r = withDownloadDocker({ pullExit: 1, haveImage: false }, installPs1Step2)
  assert.equal(r.res.status, 3, r.res.stdout + r.res.stderr)
  assert.match(r.res.stdout, /STOPPED: Could not download /)
})
