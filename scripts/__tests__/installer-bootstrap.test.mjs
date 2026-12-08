/**
 * The installer reshape: the parts of the bootstrap-and-wizard split
 * that can be checked without a real terminal.
 *
 * Two things changed shape and are worth pinning. The bootstrap now owns
 * preflight, and preflight gained a pnpm check — because the bootstrap installs
 * with pnpm, so a machine without it must fail before the install, not during.
 * And the wizard is a separate entry the bootstrap launches through `tsx`,
 * handed its config paths as arguments: it must refuse to run without them, and
 * a piped (non-terminal) stdin must still reach the plain fallback and stop
 * cleanly without writing anything.
 *
 * The interactive Ink render is not asserted here — it needs a terminal and is
 * verified by a harness that renders the real wizard.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { preflight, nodeAtLeast, requiredNodeVersion, isYes, pinnedPnpm, pnpmCheck } from '../installer/steps.mjs'
import { AGENT_MODEL_SETTINGS, numberedProviders } from '../_lib/providers.mjs'
import { PICKS_FAILED_LINE } from '../installer/steps.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const WIZARD = join(ROOT, 'scripts', 'installer', 'main.mjs')

describe('preflight, now owned by the bootstrap', () => {
  test('checks Node, Docker, pnpm and the ports, in that order', async () => {
    // pnpm sits between Docker and the ports on purpose: the bootstrap installs
    // with pnpm right after preflight, so a missing pnpm has to stop the run
    // before the install rather than blow up inside it. The bootstrap keys off
    // `key` (not the label) to find the pnpm check it can heal by installing pnpm.
    const checks = await preflight()
    assert.deepEqual(checks.map((c) => c.key), ['node', 'docker', 'pnpm', 'ports'])
  })

  test('every check carries a stop message for when it fails', async () => {
    // A check that is not ok must tell the person what to do; the bootstrap
    // prints that and exits. An ok check needs no stop.
    for (const c of await preflight()) {
      if (c.ok) continue
      assert.ok(c.stop?.headline, `${c.key} must name what went wrong`)
      assert.ok(Array.isArray(c.stop.lines), `${c.key} must carry lines`)
    }
  })

  test('the pnpm check names installing pnpm when it is missing', async () => {
    // Only asserted when pnpm is actually absent (it is present in CI, so this
    // is a no-op there). When it is missing, the message must point somewhere
    // useful rather than just failing.
    const pnpmCheck = (await preflight()).find((c) => c.key === 'pnpm')
    assert.ok(pnpmCheck, 'a pnpm check must exist')
    if (!pnpmCheck.ok) {
      assert.match(pnpmCheck.stop.headline, /pnpm/i)
      assert.ok(pnpmCheck.stop.lines.join(' ').match(/pnpm\.io/), 'must say how to get pnpm')
    }
  })
})

describe('the pinned pnpm', () => {
  test('comes from package.json packageManager, not a hard-coded number', () => {
    // CI and the server images install the version `packageManager` names; a
    // copy in the installer would drift from it.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    assert.equal(pinnedPnpm(), pkg.packageManager.split('+')[0])
    assert.match(pinnedPnpm(), /^pnpm@\d+\.\d+\.\d+$/)
  })

  test('a missing pnpm names the npm command for that version, and never Corepack', () => {
    // Node 25 and later don't ship Corepack, so suggesting it sends the
    // person to a command that isn't there.
    const lines = pnpmCheck(false, 'pnpm@1.2.3').stop.lines.join(' ')
    assert.match(lines, /npm install -g pnpm@1\.2\.3/)
    assert.match(lines, /https:\/\/pnpm\.io\/installation/)
    assert.doesNotMatch(lines, /corepack/i)
  })

  test('without a readable pin, the fix is the link alone', () => {
    const lines = pnpmCheck(false, null).stop.lines.join(' ')
    assert.match(lines, /https:\/\/pnpm\.io\/installation/)
    assert.doesNotMatch(lines, /npm install/)
  })

  test('a working pnpm passes', () => {
    assert.deepEqual(pnpmCheck(true, 'pnpm@1.2.3'), { ok: true, key: 'pnpm', label: 'pnpm is installed' })
  })
})

describe('the Node version floor', () => {
  test('comes from package.json engines, not a hard-coded number', () => {
    // The floor is `engines.node` in the repo's package.json; a copy in the
    // installer would drift from it. Read engines independently here and assert
    // the function returns exactly that floor — so a restored hard-coded value
    // fails as soon as engines moves, which is the drift this issue removes.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    const floor = (pkg.engines?.node ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
    assert.ok(floor, 'package.json engines.node must carry a plain x.y.z floor')
    assert.equal(requiredNodeVersion(), `${floor[1]}.${floor[2]}.${floor[3]}`)
  })

  test('.nvmrc names an exact version that meets that floor', () => {
    // Every workflow and Cloudflare Pages read `.nvmrc`. A loose version
    // such as `24.22` let a runner reuse a cached 24.22.0 below the floor,
    // and raising the floor without moving `.nvmrc` would do the same. This
    // fails on every run, not only on a runner that has the old Node.
    const nvmrc = readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim()
    assert.match(nvmrc, /^\d+\.\d+\.\d+$/, `.nvmrc must name an exact x.y.z version, not "${nvmrc}"`)
    const floor = requiredNodeVersion()
    assert.equal(
      nodeAtLeast(nvmrc, floor),
      true,
      `.nvmrc says ${nvmrc}, below the ${floor} that engines.node in package.json requires`,
    )
  })

  test('the Node actually running this suite satisfies that floor', () => {
    // If it did not, the test runner would not be here — but assert it, so the
    // comparator and the floor are checked against a real version together.
    assert.equal(nodeAtLeast(process.versions.node, requiredNodeVersion()), true)
  })

  test('compares full x.y.z, so a patch below the floor is caught', () => {
    // The old check compared the major only, so 22.0.0 passed the 22.13.0 floor.
    assert.equal(nodeAtLeast('22.13.0', '22.13.0'), true)
    assert.equal(nodeAtLeast('22.13.1', '22.13.0'), true)
    assert.equal(nodeAtLeast('22.14.0', '22.13.0'), true)
    assert.equal(nodeAtLeast('23.0.0', '22.13.0'), true)
    assert.equal(nodeAtLeast('22.12.9', '22.13.0'), false)
    assert.equal(nodeAtLeast('22.0.0', '22.13.0'), false)
    assert.equal(nodeAtLeast('21.99.99', '22.13.0'), false)
  })
})

describe('consent to install pnpm', () => {
  test('only an explicit yes counts', () => {
    // The pnpm install offer changes the machine, so the gate must read only y/yes
    // as consent. Enter (blank) and any other word are a no, so nothing runs
    // unless the person actually said yes.
    for (const yes of ['y', 'Y', 'yes', 'YES', 'Yes', '  yes  ']) {
      assert.equal(isYes(yes), true, `${JSON.stringify(yes)} should be yes`)
    }
    for (const no of ['', '  ', 'n', 'no', 'nope', 'yeah', 'maybe', 'yolo', null, undefined]) {
      assert.equal(isYes(no), false, `${JSON.stringify(no)} should be no`)
    }
  })
})

// The wizard runs through tsx, which must be installed. On a depless checkout
// running only the script tests it is not — skip cleanly there, since the
// wizard genuinely needs the install the bootstrap does first.
let tsxAvailable = false
try {
  createRequire(join(ROOT, 'package.json')).resolve('tsx')
  tsxAvailable = true
} catch {
  tsxAvailable = false
}

/** Run the wizard entry through tsx with the given argv and stdin, capturing
 * how it exited. Mirrors how the bootstrap launches it. */
function runWizard(args, input, env = {}) {
  return spawnSync('pnpm', ['exec', 'tsx', WIZARD, ...args], {
    cwd: ROOT,
    input,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, ...env },
  })
}

/** The same as `runWizard`, without blocking this process, so a stand-in
 * server started by the test can answer the wizard's key check. */
function runWizardAsync(args, input, env = {}) {
  return new Promise((resolve) => {
    const child = spawn('pnpm', ['exec', 'tsx', WIZARD, ...args], {
      cwd: ROOT,
      shell: process.platform === 'win32',
      env: { ...process.env, ...env },
    })
    let stdout = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', () => {})
    child.on('close', (status) => resolve({ status, stdout }))
    child.stdin.end(input)
  })
}

/** A stand-in OttoCloud on this machine that answers every request with the
 * given status and body, except a path given its own `{ status, body }` in
 * `byPath`. Returns the address to reach it and the paths it was asked for. */
async function standInOttoCloud(status, body = {}, byPath = {}) {
  const paths = []
  const server = createServer((req, res) => {
    paths.push(req.url)
    const answer = byPath[req.url] ?? { status, body }
    res.writeHead(answer.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(answer.body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, paths, address: `http://127.0.0.1:${server.address().port}` }
}

/** Where setup asks OttoCloud for its picks, and a reply with a default and
 * a pick of its own for every agent, all on the stand-in's model list. */
const PICKS_PATH = '/v1/account/model-recommendations?supplier=ottocloud'
const OC_PICKS = ['default', ...Object.keys(AGENT_MODEL_SETTINGS)].map((role) => ({
  supplier: 'ottocloud',
  role,
  model: `ottocloud:vendor/${role}`,
  basis: 'seeded',
  runs: 0,
}))
const OC_LIST = { data: OC_PICKS.map((p) => ({ id: p.model.slice('ottocloud:'.length), pricing: { prompt: '0.000001', completion: '0.000001' } })) }
const PICKS_ANSWER = { [PICKS_PATH]: { status: 200, body: { recommendations: OC_PICKS } } }
const FALLBACK = numberedProviders().find((p) => p.id === 'ottocloud').fallbackModel
/** The key's list with setup's fallback model on it too. */
const OC_LIST_WITH_FALLBACK = {
  data: [...OC_LIST.data, { id: FALLBACK.slice('ottocloud:'.length), pricing: { prompt: '0.000001', completion: '0.000001' } }],
}

/** An install folder with only the two secrets in its example, so picking
 * OttoCloud goes straight to the key prompt. */
function freshInstall() {
  const dir = mkdtempSync(join(tmpdir(), 'otto-wiz-'))
  const envPath = join(dir, '.env')
  const examplePath = join(dir, '.env.example')
  writeFileSync(examplePath, 'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32\nBETTER_AUTH_SECRET=\n')
  return { envPath, examplePath }
}

describe('the wizard entry', { skip: tsxAvailable ? false : 'tsx not installed' }, () => {
  test('refuses to run without its config paths', () => {
    // The bootstrap owns the repo root and passes the paths down; run without
    // them, the wizard stops rather than guessing a location under scripts/.
    const r = runWizard([], '')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /without its config paths/)
  })

  test('a piped stdin falls back to the plain flow and stops cleanly', () => {
    // Non-terminal stdin means no Ink; the plain flow asks its first
    // question (the supplier), reads no answer from the closed pipe, and
    // stops, writing nothing.
    const dir = mkdtempSync(join(tmpdir(), 'otto-wiz-'))
    const envPath = join(dir, '.env')
    const examplePath = join(dir, '.env.example')
    writeFileSync(
      examplePath,
      'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32\nBETTER_AUTH_SECRET=\nDEFAULT_MODEL=openai:gpt-5.4-mini\n',
    )
    const r = runWizard([envPath, examplePath], '')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /Where should the AI models come from\?/)
    assert.doesNotMatch(r.stdout, /Share quality scores/)
    assert.match(r.stdout, /No answer given/)
    assert.equal(existsSync(envPath), false, 'nothing is written when the run stops')
  })

  test('a piped answer picks a provider and reaches the key step', () => {
    // Proves the fallback actually advances on input (not just that it stops on
    // none): choosing OpenAI, an API-key provider, prompts for the key. The
    // pipe ends there, so nothing is saved.
    const dir = mkdtempSync(join(tmpdir(), 'otto-wiz-'))
    const envPath = join(dir, '.env')
    const examplePath = join(dir, '.env.example')
    writeFileSync(
      examplePath,
      'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32\nBETTER_AUTH_SECRET=\nMODEL_API_KEY_OPENAI=sk-your-api-key-here\nDEFAULT_MODEL=openai:gpt-5.4-mini\n',
    )
    const r = runWizard([envPath, examplePath], '2\n')
    assert.match(r.stdout, /Paste your OpenAI key/)
    // The secrets step ran on the loaded text, but nothing is saved until a key
    // is accepted, and the pipe gave none.
    if (existsSync(envPath)) {
      assert.doesNotMatch(readFileSync(envPath, 'utf8'), /^MODEL_API_KEY_OPENAI=sk-your/m)
    }
  })

  /** An install that already has an OpenAI key and filled-in Google and
   * Microsoft sign-in, so the run keeps the key and needs no network. */
  function installWithSignInKeys() {
    const dir = mkdtempSync(join(tmpdir(), 'otto-wiz-'))
    const envPath = join(dir, '.env')
    const examplePath = join(dir, '.env.example')
    const text = [
      'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32',
      'BETTER_AUTH_SECRET=',
      'MODEL_API_KEY_OPENAI=sk-proj-kept-key',
      'DEFAULT_MODEL=openai:gpt-5.4-mini',
      '# OAuth providers (optional).',
      'GOOGLE_CLIENT_ID=123.apps.googleusercontent.com',
      'GOOGLE_CLIENT_SECRET=shh',
      'MICROSOFT_TENANT_ID=common',
      'GITHUB_APP_ID=42',
      '',
    ].join('\n')
    // The example ships the key blank, so the one in .env counts as chosen.
    writeFileSync(examplePath, text.replace('sk-proj-kept-key', ''))
    writeFileSync(envPath, text)
    return { envPath, examplePath }
  }

  test('an install from the release image saves .env without the Google, GitHub and Microsoft sign-in settings', () => {
    // OpenAI, then keep its key.
    const { envPath, examplePath } = installWithSignInKeys()
    const r = runWizard([envPath, examplePath, '--address', 'http://localhost:8095'], '2\nn\n', { OTTOCLOUD_API_URL: '' })
    assert.equal(r.status, 0, r.stdout)
    const saved = readFileSync(envPath, 'utf8')
    assert.doesNotMatch(saved, /GOOGLE_CLIENT|MICROSOFT_TENANT_ID|OAuth providers/)
    assert.match(saved, /^MODEL_API_KEY_OPENAI=sk-proj-kept-key$/m, 'the kept key stays')
    assert.match(saved, /^GITHUB_APP_ID=42$/m, "the GitHub App's settings stay")
    assert.match(saved, /^BETTER_AUTH_URL=http:\/\/localhost:8095$/m, 'the address step still ran')
  })

  test('a clone keeps the sign-in settings, since it is a development copy', () => {
    const { envPath, examplePath } = installWithSignInKeys()
    const r = runWizard([envPath, examplePath], '2\nn\n', { OTTOCLOUD_API_URL: '' })
    assert.equal(r.status, 0, r.stdout)
    assert.match(readFileSync(envPath, 'utf8'), /^GOOGLE_CLIENT_ID=123\.apps\.googleusercontent\.com$/m)
  })

  test('a piped run that picks OttoCloud says where to sign up and where the key is', () => {
    // Blank means production, the same as unset.
    const { envPath, examplePath } = freshInstall()
    const r = runWizard([envPath, examplePath], '1\n', { OTTOCLOUD_API_URL: '' })
    assert.match(
      r.stdout,
      /Sign up at https:\/\/cloud\.ottotester\.ai\/signup, then copy your key from https:\/\/cloud\.ottotester\.ai\/settings\/keys\./,
    )
    assert.ok(r.stdout.indexOf('Sign up at') < r.stdout.indexOf('Paste your OttoCloud key'), 'the line comes before the prompt')
  })

  test('pointed at another OttoCloud, the links, the key check, the picks and the saved addresses all use it', async () => {
    const { server, paths, address } = await standInOttoCloud(200, OC_LIST, PICKS_ANSWER)
    try {
      const { envPath, examplePath } = freshInstall()
      // OttoCloud, then the key. The setting is written with a trailing
      // version and slash, which is tolerated.
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: `${address}/v1/` })
      assert.equal(r.status, 0, r.stdout)
      assert.ok(
        r.stdout.includes(`Sign up at ${address}/signup, then copy your key from ${address}/settings/keys.`),
        r.stdout,
      )
      // The key check, whether the account may spend, then the picks.
      assert.deepEqual(paths, ['/v1/models', '/v1/account/spending', PICKS_PATH])
      assert.match(r.stdout, /Getting OttoCloud's model picks…/)
      assert.doesNotMatch(r.stdout, /Confirm your OttoCloud email|Couldn't get our model suggestions|Pick the model/)
      // Choosing OttoCloud says where the prompts go, before the key prompt.
      const prompts = r.stdout.indexOf('Because OttoCloud runs your models, your prompts are passed to the inference provider')
      assert.ok(prompts >= 0 && prompts < r.stdout.indexOf('Paste your OttoCloud key'), r.stdout)
      const saved = readFileSync(envPath, 'utf8')
      assert.match(saved, new RegExp(`^ACCOUNT_SERVICE_URL=${address}$`, 'm'))
      assert.match(saved, new RegExp(`^MODEL_BASE_URL_OTTOCLOUD=${address}/v1$`, 'm'))
      assert.match(saved, /^DEFAULT_MODEL=ottocloud:vendor\/default$/m)
      assert.doesNotMatch(r.stdout, /cloud\.ottotester\.ai/)
      assert.doesNotMatch(r.stdout, /Share quality|Sharing scores|sent\.log/)
      assert.doesNotMatch(saved, /^TELEMETRY_ENABLED=/m)
    } finally {
      server.close()
    }
  })

  test('a new OttoCloud key saves OttoCloud\'s pick for each agent', async () => {
    const { server, address } = await standInOttoCloud(200, OC_LIST, PICKS_ANSWER)
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.match(r.stdout, /Saved a model for each agent/)
      for (const name of Object.values(AGENT_MODEL_SETTINGS)) assert.ok(!r.stdout.includes(`Saved as ${name}`), name)
      const saved = readFileSync(envPath, 'utf8')
      for (const [role, name] of Object.entries(AGENT_MODEL_SETTINGS)) {
        assert.match(saved, new RegExp(`^${name}=ottocloud:vendor/${role}$`, 'm'), role)
      }
    } finally {
      server.close()
    }
  })

  test('OttoCloud\'s picks unreadable: the fallback model is saved with no question, and the failure line shows', async () => {
    for (const picksAnswer of [{ status: 500, body: {} }, { status: 200, body: { not: 'a reply' } }]) {
      const { server, address } = await standInOttoCloud(200, OC_LIST_WITH_FALLBACK, { [PICKS_PATH]: picksAnswer })
      try {
        const { envPath, examplePath } = freshInstall()
        // The example's commented-out line is a note, not a setting.
        writeFileSync(examplePath, readFileSync(examplePath, 'utf8') + '# TELEMETRY_ENABLED=true\n')
        const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
        assert.equal(r.status, 0, r.stdout)
        assert.ok(r.stdout.includes(`! ${PICKS_FAILED_LINE}`), r.stdout)
        assert.doesNotMatch(r.stdout, /Pick the model|Type the model/)
        const saved = readFileSync(envPath, 'utf8')
        assert.ok(saved.includes(`\nDEFAULT_MODEL=${FALLBACK}\n`), saved)
        for (const name of Object.values(AGENT_MODEL_SETTINGS)) assert.doesNotMatch(saved, new RegExp(`^${name}=`, 'm'), name)
        assert.doesNotMatch(saved, /^TELEMETRY_ENABLED=/m)
      } finally {
        server.close()
      }
    }
  })

  test('picks unreadable and the fallback not on the key\'s list: the fallback is still saved, and the failure line shows', async () => {
    const { server, address } = await standInOttoCloud(200, OC_LIST, { [PICKS_PATH]: { status: 500, body: {} } })
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.ok(r.stdout.includes(`! ${PICKS_FAILED_LINE}`), r.stdout)
      assert.ok(readFileSync(envPath, 'utf8').includes(`\nDEFAULT_MODEL=${FALLBACK}\n`))
    } finally {
      server.close()
    }
  })

  test('a key that can use neither the default pick nor the fallback: agents keep their usable picks, the fallback is saved, and it says so', async () => {
    const list = { data: OC_LIST.data.filter((m) => m.id !== 'vendor/default' && m.id !== 'vendor/healer') }
    const { server, address } = await standInOttoCloud(200, list, PICKS_ANSWER)
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.ok(r.stdout.includes('! Some agents have no model this key can use.'), r.stdout)
      const saved = readFileSync(envPath, 'utf8')
      assert.ok(saved.includes(`\nDEFAULT_MODEL=${FALLBACK}\n`), saved)
      assert.match(saved, /^GENERATOR_MODEL=ottocloud:vendor\/generator$/m)
      assert.doesNotMatch(saved, /^HEALER_MODEL=/m)
    } finally {
      server.close()
    }
  })

  test('an OttoCloud key that lists no models and whose picks fail still finishes, on the fallback', async () => {
    const { server, address } = await standInOttoCloud(200, { data: [] }, { [PICKS_PATH]: { status: 500, body: {} } })
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.ok(r.stdout.includes(`! ${PICKS_FAILED_LINE}`), r.stdout)
      assert.doesNotMatch(r.stdout, /listed no models/)
      const saved = readFileSync(envPath, 'utf8')
      assert.match(saved, /^MODEL_API_KEY_OTTOCLOUD=occ_test_key$/m)
      assert.ok(saved.includes(`\nDEFAULT_MODEL=${FALLBACK}\n`), saved)
    } finally {
      server.close()
    }
  })

  test('a piped run with an OttoCloud key whose email is unconfirmed says so, and finishes', async () => {
    const { server, address } = await standInOttoCloud(200, OC_LIST, {
      ...PICKS_ANSWER,
      '/v1/account/spending': { status: 200, body: { maySpend: false, balanceCents: 0, reason: 'unverified' } },
    })
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.ok(r.stdout.includes('Confirm your OttoCloud email first. Open the link OttoCloud emailed you.'), r.stdout)
      const saved = readFileSync(envPath, 'utf8')
      assert.match(saved, /^MODEL_API_KEY_OTTOCLOUD=occ_test_key$/m)
      assert.match(saved, /^DEFAULT_MODEL=ottocloud:vendor\/default$/m)
    } finally {
      server.close()
    }
  })

  test('a new OttoCloud key on an account that has not finished paying saves the fallback and links to its billing page', async () => {
    const { server, address } = await standInOttoCloud(402)
    try {
      const { envPath, examplePath } = freshInstall()
      const r = await runWizardAsync([envPath, examplePath], '1\nocc_test_key\n', { OTTOCLOUD_API_URL: address })
      assert.equal(r.status, 0, r.stdout)
      assert.match(r.stdout, /This account has not finished paying/)
      assert.ok(r.stdout.includes(`${address}/settings/billing`), r.stdout)
      assert.ok(r.stdout.includes(`! ${PICKS_FAILED_LINE}`), r.stdout)
      assert.ok(readFileSync(envPath, 'utf8').includes(`\nDEFAULT_MODEL=${FALLBACK}\n`))
    } finally {
      server.close()
    }
  })

  test('a refused OttoCloud address stops before the first question and writes nothing', () => {
    for (const bad of ['not a url', 'https://me:secret-word@cloud.example.com', 'https://cloud.example.com/?a=1']) {
      const { envPath, examplePath } = freshInstall()
      const r = runWizard([envPath, examplePath], '1\n', { OTTOCLOUD_API_URL: bad })
      assert.equal(r.status, 1, bad)
      assert.match(r.stdout, /OTTOCLOUD_API_URL must be a web address/, bad)
      assert.doesNotMatch(r.stdout, /Where should the AI models come from\?/, bad)
      assert.doesNotMatch(r.stdout, /secret-word/, bad)
      assert.doesNotMatch(r.stdout, /cloud\.example\.com/, bad)
      assert.equal(existsSync(envPath), false, bad)
    }
  })

  /** An install folder whose .env already holds a real OpenAI key, so the
   * flow can reach the last question with no network: keeping the key skips
   * the key check. */
  function installWithKey() {
    const dir = mkdtempSync(join(tmpdir(), 'otto-wiz-'))
    const envPath = join(dir, '.env')
    const examplePath = join(dir, '.env.example')
    writeFileSync(
      examplePath,
      'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32\nBETTER_AUTH_SECRET=\nMODEL_API_KEY_OPENAI=sk-your-api-key-here\nDEFAULT_MODEL=openai:gpt-5.4-mini\n',
    )
    const before =
      'MASTER_KEY=a-real-master-key\nBETTER_AUTH_SECRET=a-real-secret\nMODEL_API_KEY_OPENAI=sk-real-test-key\nDEFAULT_MODEL=openai:gpt-5.4-mini\n'
    writeFileSync(envPath, before)
    return { envPath, examplePath, before }
  }

  test('the run ends without a question about sharing scores, and writes no sharing setting', () => {
    // Pick OpenAI and keep its key: that is the whole run.
    const { envPath, examplePath } = installWithKey()
    const r = runWizard([envPath, examplePath], '2\nn\n')
    assert.equal(r.status, 0, r.stdout)
    assert.doesNotMatch(r.stdout, /Share quality scores|Sharing scores|sent\.log/)
    const saved = readFileSync(envPath, 'utf8')
    assert.doesNotMatch(saved, /TELEMETRY_ENABLED/)
    assert.match(saved, /^MODEL_API_KEY_OPENAI=sk-real-test-key$/m)
  })

  test('a run stopped at the replace question writes nothing', () => {
    const { envPath, examplePath, before } = installWithKey()
    const r = runWizard([envPath, examplePath], '2\n')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /No answer given/)
    assert.equal(readFileSync(envPath, 'utf8'), before, '.env is untouched')
  })

  test('keeping the existing key changes no agent\'s own model', () => {
    const { envPath, examplePath } = installWithKey()
    const agentLines = 'PLANNER_MODEL=openai:gpt-hand-picked\nAUDITOR_MODEL=openai:gpt-auditor\n'
    writeFileSync(envPath, readFileSync(envPath, 'utf8') + agentLines)
    const r = runWizard([envPath, examplePath], '2\nn\n')
    assert.equal(r.status, 0, r.stdout)
    const saved = readFileSync(envPath, 'utf8')
    assert.match(saved, /^PLANNER_MODEL=openai:gpt-hand-picked$/m)
    assert.match(saved, /^AUDITOR_MODEL=openai:gpt-auditor$/m)
    assert.doesNotMatch(r.stdout, /Saved a model for/)
  })

  test('running it again keeps sharing off when .env already turned it off', () => {
    const { envPath, examplePath } = installWithKey()
    writeFileSync(envPath, readFileSync(envPath, 'utf8') + 'TELEMETRY_ENABLED=false\n')
    const r = runWizard([envPath, examplePath], '2\nn\n')
    assert.equal(r.status, 0, r.stdout)
    assert.match(readFileSync(envPath, 'utf8'), /^TELEMETRY_ENABLED=false$/m)
  })

  test('refuses an option it does not know', () => {
    const { envPath, examplePath } = installWithKey()
    const r = runWizard([envPath, examplePath, '--nope', 'x'], '')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /The only option is --address/)
  })
})
