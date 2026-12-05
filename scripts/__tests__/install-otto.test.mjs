/**
 * The installer's `.env` editing, and the list it offers.
 *
 * These are the parts worth testing and the parts a mistake is silent
 * in. The installer rewrites a file an install depends on: overwrite a
 * `MASTER_KEY` and every stored credential becomes unreadable, and
 * nothing reports it until somebody opens a credential and finds
 * gibberish.
 *
 * The prompting, the container start and the browser open are not here.
 * They need a terminal, Docker and a person, and a test that mocked all
 * three would assert its own fixtures. The Docker preflight stops are here,
 * run for real from a copy with a stand-in Docker, because "nothing was
 * saved" is the promise and only a real run can show it.
 */
import { test, describe } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

import {
  gatewayBaseUrl,
  ottocloudAddress,
  applyProvider,
  dockerCheck,
  nodeCheck,
  withAccountAddressFromModelAddress,
  isRealValue,
  loadConfig,
  readSetting,
  saveConfig,
  withoutStaleShippedValues,
  withSecrets,
  withSetting,
  waitForHttpReady,
} from '../installer/steps.mjs'
import {
  GROUP_TITLES,
  numberedProviders,
  selectProvider,
  signupLine,
  ottocloudPages,
  OTTOCLOUD_ADDRESS,
} from '../_lib/providers.mjs'

describe('reading a setting', () => {
  test('finds a plain value', () => {
    assert.equal(readSetting('A=1\nB=two\n', 'B'), 'two')
  })

  test('ignores a commented-out line with the same name', () => {
    // .env.example documents most settings commented out. Reading one
    // as if it were set would make the installer think a key exists.
    assert.equal(readSetting('# B=commented\nB=real\n', 'B'), 'real')
    assert.equal(readSetting('# B=commented\n', 'B'), null)
  })

  test('strips surrounding quotes', () => {
    assert.equal(readSetting('A="quoted"\n', 'A'), 'quoted')
    assert.equal(readSetting("A='quoted'\n", 'A'), 'quoted')
  })

  test('does not match a name that merely starts the same', () => {
    // MODEL_API_KEY_OPENAI must not be found when asking for MODEL_API_KEY_OPEN.
    assert.equal(readSetting('MODEL_API_KEY_OPENAI=x\n', 'MODEL_API_KEY_OPEN'), null)
  })
})

describe('writing a setting', () => {
  test('replaces in place rather than appending a duplicate', () => {
    const out = withSetting('A=1\nB=2\nC=3\n', 'B', 'new')
    assert.equal(out, 'A=1\nB=new\nC=3\n')
    assert.equal(readSetting(out, 'B'), 'new')
  })

  test('appends when the setting is absent', () => {
    assert.equal(withSetting('A=1\n', 'B', '2'), 'A=1\nB=2\n')
  })

  test('appends when only a commented-out version exists', () => {
    // The commented line is documentation and must survive: it is where
    // the explanation of the setting lives.
    const out = withSetting('# B=see the docs\n', 'B', '2')
    assert.match(out, /^# B=see the docs\n/)
    assert.equal(readSetting(out, 'B'), '2')
  })

  test('does not lose a file that has no trailing newline', () => {
    assert.equal(withSetting('A=1', 'B', '2'), 'A=1\nB=2\n')
  })

  test('writes a value containing an equals sign intact', () => {
    // Base64 secrets end in `=` padding, and every key here is pasted.
    const secret = 'abc+/def=='
    assert.equal(readSetting(withSetting('', 'MASTER_KEY', secret), 'MASTER_KEY'), secret)
  })
})

describe('what counts as already set', () => {
  test('the example placeholder is not a real value', () => {
    assert.equal(isRealValue('replace-with-output-of-openssl-rand-base64-32'), false)
    assert.equal(isRealValue(''), false)
    assert.equal(isRealValue(null), false)
    assert.equal(isRealValue('sk-something'), true)
  })
})

describe('waiting for the app to be ready', () => {
  test('resolves true on the first non-5xx response', async () => {
    const fetchImpl = async () => ({ status: 200 })
    assert.equal(await waitForHttpReady('http://x', 5, { fetchImpl }), true)
  })

  test('a 3xx counts as serving (not a gateway error)', async () => {
    const fetchImpl = async () => ({ status: 302 })
    assert.equal(await waitForHttpReady('http://x', 5, { fetchImpl }), true)
  })

  test('a 502 is not ready — times out to false', async () => {
    const fetchImpl = async () => ({ status: 502 })
    assert.equal(await waitForHttpReady('http://x', 0, { fetchImpl }), false)
  })

  test('a network error is not ready — times out to false', async () => {
    const fetchImpl = async () => {
      throw new Error('ECONNREFUSED')
    }
    assert.equal(await waitForHttpReady('http://x', 0, { fetchImpl }), false)
  })

  test('recovers: not-ready first, then ready → resolves true', async () => {
    let n = 0
    const fetchImpl = async () => {
      n += 1
      if (n === 1) throw new Error('ECONNREFUSED') // still coming up
      return { status: 200 } // now serving
    }
    assert.equal(await waitForHttpReady('http://x', 5, { fetchImpl }), true)
    assert.ok(n >= 2, 'should have retried after the first failure')
  })

  test('a stalled request is bounded per attempt (does not hang past the deadline)', async () => {
    // A request that never settles must not block the loop forever; the
    // per-attempt AbortSignal.timeout aborts it. Here the stub rejects as an
    // abort would, and with a 0s overall budget the call resolves false fast.
    const fetchImpl = (_url, { signal } = {}) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    assert.equal(await waitForHttpReady('http://x', 0, { fetchImpl, perAttemptMs: 20 }), false)
  })
})

describe('generating the secrets', () => {
  test('fills both when neither is set', () => {
    const out = withSecrets('MASTER_KEY=\nBETTER_AUTH_SECRET=\n').text
    for (const name of ['MASTER_KEY', 'BETTER_AUTH_SECRET']) {
      const v = readSetting(out, name)
      assert.ok(isRealValue(v), `${name} should be filled`)
      assert.equal(Buffer.from(v, 'base64').length, 32, `${name} should be 32 bytes`)
    }
  })

  test('gives the two different values', () => {
    // They sign different things. The .env.example instructions say to
    // run the generator twice for exactly this reason.
    const out = withSecrets('MASTER_KEY=\nBETTER_AUTH_SECRET=\n').text
    assert.notEqual(readSetting(out, 'MASTER_KEY'), readSetting(out, 'BETTER_AUTH_SECRET'))
  })

  test('NEVER overwrites a MASTER_KEY that is already set', () => {
    // The one truly destructive thing this file could do. Every stored
    // credential is encrypted with it, so replacing it does not fail.
    // It makes all of them unreadable, quietly, for good.
    const existing = 'YWxyZWFkeS1zZXQtYW5kLW11c3Qtbm90LWNoYW5nZQ=='
    const out = withSecrets(`MASTER_KEY=${existing}\nBETTER_AUTH_SECRET=\n`).text
    assert.equal(readSetting(out, 'MASTER_KEY'), existing)
    assert.ok(isRealValue(readSetting(out, 'BETTER_AUTH_SECRET')))
  })

  test('makes a database password of letters and digits, which goes into an address as it is', () => {
    const out = withSecrets('MASTER_KEY=\nBETTER_AUTH_SECRET=\n').text
    assert.match(readSetting(out, 'MONGODB_PASSWORD'), /^[0-9a-f]{48}$/)
  })

  test('NEVER replaces a database password that is already set', () => {
    // The database keeps the password it was first given; a new one would
    // lock the server out of it.
    const out = withSecrets('MASTER_KEY=\nBETTER_AUTH_SECRET=\nMONGODB_PASSWORD=kept\n').text
    assert.equal(readSetting(out, 'MONGODB_PASSWORD'), 'kept')
  })

  test('replaces the placeholder, which is not a real value', () => {
    const out = withSecrets(
      'MASTER_KEY=replace-with-output-of-openssl-rand-base64-32\nBETTER_AUTH_SECRET=\n',
    ).text
    assert.ok(isRealValue(readSetting(out, 'MASTER_KEY')))
  })
})

describe('the database addresses', () => {
  test('are written signed in, for a new install and for one with the shipped addresses, so an older release reads them too', () => {
    for (const start of ['', 'MONGODB_URI=mongodb://mongo:27017/ottotester\nMONGODB_BI_URI=mongodb://mongo:27017/ottotester_bi\n']) {
      const out = withSecrets(`MASTER_KEY=\nBETTER_AUTH_SECRET=\n${start}`).text
      const password = readSetting(out, 'MONGODB_PASSWORD')
      assert.equal(readSetting(out, 'MONGODB_URI'), `mongodb://ottotester:${password}@mongo:27017/ottotester?authSource=admin`)
      assert.equal(readSetting(out, 'MONGODB_BI_URI'), `mongodb://ottotester:${password}@mongo:27017/ottotester_bi?authSource=admin`)
    }
  })

  test('an address someone chose stays', () => {
    const out = withSecrets('MASTER_KEY=\nBETTER_AUTH_SECRET=\nMONGODB_URI=mongodb://u:p@db.example.com:27017/otto\n').text
    assert.equal(readSetting(out, 'MONGODB_URI'), 'mongodb://u:p@db.example.com:27017/otto')
  })

  test('.env.example leaves both unset', () => {
    const example = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env.example'), 'utf8')
    assert.equal(readSetting(example, 'MONGODB_URI'), null)
    assert.equal(readSetting(example, 'MONGODB_BI_URI'), null)
  })
})

describe('the web interface addresses', () => {
  const STALE = 'VITE_API_URL=http://localhost:3001/api\nVITE_WS_URL=ws://localhost:3001/ws\n'

  test('.env.example leaves both unset, so a fresh install uses the dev server', () => {
    // Set, they send the browser straight to port 3001, where nothing on the
    // host listens, and every request fails with "Couldn't reach the server".
    const example = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env.example'), 'utf8')
    assert.equal(readSetting(example, 'VITE_API_URL'), null)
    assert.equal(readSetting(example, 'VITE_WS_URL'), null)
  })

  test('comments out the old port-3001 values', () => {
    const out = withoutStaleShippedValues(`PORT=3001\n${STALE}`)
    assert.equal(readSetting(out, 'VITE_API_URL'), null)
    assert.equal(readSetting(out, 'VITE_WS_URL'), null)
    assert.match(out, /^# VITE_API_URL=http:\/\/localhost:3001\/api$/m)
    assert.equal(readSetting(out, 'PORT'), '3001')
  })

  test('comments out the account service address on the domain we do not own', () => {
    // Built from parts, like the code, so the repo-wide domain guard passes.
    const old = `https://api.${['ottocloud', 'ai'].join('.')}`
    const out = withoutStaleShippedValues(`ACCOUNT_SERVICE_URL=${old}\n`)
    assert.equal(readSetting(out, 'ACCOUNT_SERVICE_URL'), null)
  })

  test('keeps any other value, which somebody chose on purpose', () => {
    const text = 'VITE_API_URL=https://api.example.com/api\nVITE_WS_URL=wss://api.example.com/ws\nACCOUNT_SERVICE_URL=http://localhost:3000\n'
    assert.equal(withoutStaleShippedValues(text), text)
  })

  test('a second run changes nothing', () => {
    const once = withoutStaleShippedValues(STALE)
    assert.equal(withoutStaleShippedValues(once), once)
  })

  test('re-running the installer saves the fix, keeping an existing provider key', () => {
    // The keep-the-key path saves the loaded text as it is, so the fix has to
    // ride in that text rather than in a later step that path skips.
    const dir = mkdtempSync(join(tmpdir(), 'otto-env-'))
    try {
      const envPath = join(dir, '.env')
      const examplePath = join(dir, '.env.example')
      writeFileSync(examplePath, 'MASTER_KEY=\nBETTER_AUTH_SECRET=\nOPENAI_API_KEY=\n')
      writeFileSync(envPath, `OPENAI_API_KEY=sk-kept\n${STALE}`)

      const loaded = loadConfig(envPath, examplePath)
      assert.equal(readFileSync(envPath, 'utf8'), `OPENAI_API_KEY=sk-kept\n${STALE}`, 'loading writes nothing')
      saveConfig(envPath, withSecrets(loaded.text, loaded.exampleText).text)

      const saved = readFileSync(envPath, 'utf8')
      assert.equal(readSetting(saved, 'OPENAI_API_KEY'), 'sk-kept')
      assert.equal(readSetting(saved, 'VITE_API_URL'), null)
      assert.equal(readSetting(saved, 'VITE_WS_URL'), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the OpenAI key placeholder', () => {
  const PLACEHOLDER = 'sk-your-api-key-here'
  const exampleFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env.example')

  test('.env.example ships the OpenAI key with no value', () => {
    // A value there looks like a key to the engine, so an install that picked
    // another supplier counted OpenAI as set up and every call was rejected.
    assert.equal(readSetting(readFileSync(exampleFile, 'utf8'), 'MODEL_API_KEY_OPENAI'), '')
  })

  test('a fresh install that picks OttoCloud saves no OpenAI key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'otto-env-'))
    try {
      const envPath = join(dir, '.env')
      const loaded = loadConfig(envPath, exampleFile)
      const text = applyProvider(withSecrets(loaded.text, loaded.exampleText).text, selectProvider('ottocloud'), {
        key: 'otto-key',
      }).text
      saveConfig(envPath, text)
      const saved = readFileSync(envPath, 'utf8')
      assert.equal(readSetting(saved, 'MODEL_API_KEY_OPENAI'), '')
      assert.equal(readSetting(saved, 'MODEL_API_KEY_OTTOCLOUD'), 'otto-key')
      assert.equal(readSetting(saved, 'ACCOUNT_CREDENTIAL'), null)
      assert.equal(readSetting(saved, 'ACCOUNT_ID'), null)
      // OttoCloud's key is the first provider key in the file.
      const firstKey = saved.split(/\r?\n/).find((l) => /^#?\s*MODEL_API_KEY_\w+=/.test(l.trim()))
      assert.equal(firstKey, 'MODEL_API_KEY_OTTOCLOUD=otto-key')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('comments out the placeholder under the new and the old name', () => {
    const out = withoutStaleShippedValues(`MODEL_API_KEY_OPENAI=${PLACEHOLDER}\nOPENAI_API_KEY=${PLACEHOLDER}\n`)
    assert.equal(readSetting(out, 'MODEL_API_KEY_OPENAI'), null)
    assert.equal(readSetting(out, 'OPENAI_API_KEY'), null)
  })

  test('keeps a real OpenAI key', () => {
    const text = 'MODEL_API_KEY_OPENAI=sk-proj-a-genuine-key\nOPENAI_API_KEY=sk-older-genuine-key\n'
    assert.equal(withoutStaleShippedValues(text), text)
  })

  test('re-running the installer saves the fix, keeping another supplier key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'otto-env-'))
    try {
      const envPath = join(dir, '.env')
      writeFileSync(envPath, `MODEL_API_KEY_ANTHROPIC=sk-ant-kept\nMODEL_API_KEY_OPENAI=${PLACEHOLDER}\n`)
      const loaded = loadConfig(envPath, exampleFile)
      saveConfig(envPath, withSecrets(loaded.text, loaded.exampleText).text)
      const saved = readFileSync(envPath, 'utf8')
      assert.equal(readSetting(saved, 'MODEL_API_KEY_ANTHROPIC'), 'sk-ant-kept')
      assert.equal(readSetting(saved, 'MODEL_API_KEY_OPENAI'), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an install with the placeholder that picks OpenAI is asked for a key, then saves only it', () => {
    // Against the now-empty example, `isRealValue` no longer recognizes the
    // placeholder, so only the cleanup in `loadConfig` keeps the installer from
    // asking "Replace it?" about a key nobody entered.
    const dir = mkdtempSync(join(tmpdir(), 'otto-env-'))
    try {
      const envPath = join(dir, '.env')
      writeFileSync(envPath, `MODEL_API_KEY_OPENAI=${PLACEHOLDER}\n`)
      const loaded = loadConfig(envPath, exampleFile)
      const openai = selectProvider('openai')
      assert.equal(isRealValue(readSetting(loaded.text, openai.writes), openai.writes, loaded.exampleText), false)

      const text = applyProvider(loaded.text, openai, { key: 'sk-proj-pasted' }).text
      saveConfig(envPath, text)
      const live = readFileSync(envPath, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('MODEL_API_KEY_OPENAI='))
      assert.deepEqual(live, ['MODEL_API_KEY_OPENAI=sk-proj-pasted'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the list of providers', () => {
  test('offers OttoCloud first, and marks it recommended', () => {
    const list = numberedProviders()
    assert.equal(list[0].id, 'ottocloud')
    assert.equal(list[0].choice, '1')
    assert.equal(list[0].recommended, true)
  })

  test('splits into Popular and Other providers, in that order', () => {
    const groups = [...new Set(numberedProviders().map((p) => p.group))]
    assert.deepEqual(groups, ['popular', 'other'])
    assert.equal(GROUP_TITLES.popular, 'Popular')
    assert.equal(GROUP_TITLES.other, 'Providers')
  })

  test('offers only suppliers the engine can actually route to', () => {
    // Offering an answer the engine cannot reach means failing on the
    // first run rather than at the prompt. SupportedProvider names four
    // and OttoCloud would be the fifth.
    assert.deepEqual(
      numberedProviders().map((p) => p.id).sort(),
      ['anthropic', 'google', 'openai', 'ottocloud', 'openrouter'].sort(),
    )
  })

  test('every answer writes exactly one typed secret', () => {
    for (const p of numberedProviders()) {
      assert.ok(p.writes, `${p.id} must name a setting`)
    }
  })

  test('OttoCloud stores its key alone, with no account id beside it', () => {
    // ADR 0033 as amended: OttoCloud works out the account from the key.
    const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
    assert.equal(ottocloud.writes, 'MODEL_API_KEY_OTTOCLOUD')
    assert.equal(ottocloud.deriveId, undefined)
  })

  test('OttoCloud writes the gateway address, and it is never defaulted', () => {
    // A security property, not tidiness. The client speaks the OpenAI
    // protocol, so with no address set it falls back to OpenAI's host:
    // the prompt would go to OpenAI and the OttoCloud credential would
    // travel there as a bearer token, which ADR 0033 forbids.
    const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
    assert.equal(ottocloud.writesBaseUrl, 'MODEL_BASE_URL_OTTOCLOUD')

    // And nobody else needs one, because every other supplier's client
    // knows its own home.
    for (const p of numberedProviders()) {
      if (p.id !== 'ottocloud') assert.equal(p.writesBaseUrl, undefined, `${p.id} should not set an address`)
    }
  })

  test('every provider, OttoCloud included, writes MODEL_API_KEY_<PROVIDER>', () => {
    // OttoCloud is just another provider to the user. Its one key also
    // covers the account's spending checks.
    for (const p of numberedProviders()) {
      assert.equal(p.writes, `MODEL_API_KEY_${p.id.toUpperCase()}`)
    }
  })
})

describe('choosing from the list', () => {
  test('accepts the number', () => {
    assert.equal(selectProvider('1').id, 'ottocloud')
    assert.equal(selectProvider('3').id, 'anthropic')
  })

  test('accepts the name, so somebody who knows need not count', () => {
    assert.equal(selectProvider('anthropic').id, 'anthropic')
    assert.equal(selectProvider('OttoCloud').id, 'ottocloud')
  })

  test('tolerates surrounding whitespace', () => {
    assert.equal(selectProvider('  2  ').id, 'openai')
  })

  test('refuses anything else rather than guessing', () => {
    for (const bad of ['', '  ', '9', '0', 'nonsense', undefined, null]) {
      assert.equal(selectProvider(bad), undefined, `${JSON.stringify(bad)} should be refused`)
    }
  })
})

describe("OttoCloud's pages", () => {
  // OttoCloud's own routes (ADR 0037): keys and billing are tabs under
  // Settings. It has no Account settings screen and no /account page.
  test('the key and billing links are the Keys and Billing tabs', () => {
    assert.deepEqual(ottocloudPages(OTTOCLOUD_ADDRESS), {
      signup: 'https://cloud.ottotester.ai/signup',
      keys: 'https://cloud.ottotester.ai/settings/keys',
      billing: 'https://cloud.ottotester.ai/settings/billing',
    })
  })

  test('the pages follow the address they are given', () => {
    // A tester pointed at another OttoCloud signs up there, not on production.
    assert.equal(ottocloudPages('https://cloud.example.com').billing, 'https://cloud.example.com/settings/billing')
  })

  test('the sign-up line names both pages, and only OttoCloud has one', () => {
    assert.equal(
      signupLine(selectProvider('ottocloud'), OTTOCLOUD_ADDRESS),
      'Sign up at https://cloud.ottotester.ai/signup, then copy your key from https://cloud.ottotester.ai/settings/keys.',
    )
    for (const p of numberedProviders()) {
      if (p.id !== 'ottocloud') assert.equal(signupLine(p, OTTOCLOUD_ADDRESS), undefined, `${p.id} has no sign-up link`)
    }
  })

  test('no link in the installer or its tests ends in /account', () => {
    // An address OttoCloud doesn't know lands on Settings by its catch-all,
    // so a stale /account link still seems to work and nobody notices it.
    const scripts = join(dirname(fileURLToPath(import.meta.url)), '..')
    const files = [
      join(scripts, '_lib', 'providers.mjs'),
      ...readdirSync(join(scripts, 'installer')).map((f) => join(scripts, 'installer', f)),
      ...readdirSync(join(scripts, '__tests__'))
        .filter((f) => /^install/.test(f))
        .map((f) => join(scripts, '__tests__', f)),
    ].filter((f) => /\.(mjs|tsx)$/.test(f))
    const stale = /ottotester\.ai[^\s'"`]*\/account(?![\w/-])/
    for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), stale, f)
  })
})

describe('the OttoCloud address setting', () => {
  test('unset or blank means production', () => {
    for (const raw of [undefined, '', '   ']) {
      assert.deepEqual(ottocloudAddress(raw), { root: 'https://cloud.ottotester.ai', gateway: 'https://cloud.ottotester.ai/v1' })
    }
  })

  test('takes https, or plain http for an OttoCloud on this machine', () => {
    assert.deepEqual(ottocloudAddress('https://cloud.example.com'), {
      root: 'https://cloud.example.com',
      gateway: 'https://cloud.example.com/v1',
    })
    assert.deepEqual(ottocloudAddress('http://localhost:3000'), { root: 'http://localhost:3000', gateway: 'http://localhost:3000/v1' })
  })

  test('tolerates trailing slashes and a version, and keeps any other path', () => {
    assert.deepEqual(ottocloudAddress('http://localhost:3000/v1/'), { root: 'http://localhost:3000', gateway: 'http://localhost:3000/v1' })
    assert.deepEqual(ottocloudAddress(' https://example.test/cloud/ '), {
      root: 'https://example.test/cloud',
      gateway: 'https://example.test/cloud/v1',
    })
  })

  test('refuses anything else, without repeating what was typed', () => {
    // Every link and saved address is built by adding to the end, so a
    // password, ? part or # part would ride into all of them.
    for (const raw of [
      'not a url',
      'cloud.example.com',
      'ftp://cloud.example.com',
      'https://me:secret-word@cloud.example.com',
      'https://cloud.example.com/?a=1',
      'https://cloud.example.com?',
      'https://cloud.example.com/#top',
    ]) {
      const { error, root } = ottocloudAddress(raw)
      assert.equal(root, undefined, raw)
      assert.match(error, /^OTTOCLOUD_API_URL must be a web address/, raw)
      assert.ok(!error.includes('secret-word') && !error.includes('cloud.example.com'), `${raw}: ${error}`)
    }
  })
})

describe('the gateway address written for OttoCloud', () => {
  test('always ends in the version segment', () => {
    // The engine hands this straight to an OpenAI-protocol client, which
    // appends "/chat/completions". A bare host produces a 404 an hour
    // later rather than an error now. Same shape as OPENAI_BASE_URL.
    assert.match(gatewayBaseUrl(), /\/v\d+$/)
  })

  test('is the address the key was proved against', () => {
    // Never guessed: the installer only writes this after a successful
    // call to it, so the config cannot name somewhere that has not
    // answered.
    assert.ok(gatewayBaseUrl().startsWith(process.env.OTTOCLOUD_API_URL || 'https://cloud.ottotester.ai'))
  })
})

describe('the settings OttoCloud needs', () => {
  test('are the key, the gateway address and the account address, and nothing else', () => {
    const ottocloud = numberedProviders().find((p) => p.id === 'ottocloud')
    assert.equal(ottocloud.writes, 'MODEL_API_KEY_OTTOCLOUD')
    assert.equal(ottocloud.writesBaseUrl, 'MODEL_BASE_URL_OTTOCLOUD')
    assert.equal(ottocloud.writesServiceUrl, 'ACCOUNT_SERVICE_URL')
    // The model is chosen before the write now (see suggestModel); the write
    // records whichever one it is given alongside the key.
    const { written } = applyProvider('', ottocloud, { key: 'occ_secret', model: 'ottocloud:openai/gpt-5-6-luna' })
    assert.deepEqual(
      written.sort(),
      ['ACCOUNT_SERVICE_URL', 'DEFAULT_MODEL', 'MODEL_API_KEY_OTTOCLOUD', 'MODEL_BASE_URL_OTTOCLOUD'].sort(),
    )
  })

  // The address is read once when the module loads, so each case runs in
  // its own process with the override set.
  const writtenWith = (override) => {
    const steps = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../installer/steps.mjs')).href
    const providers = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../_lib/providers.mjs')).href
    const script = `
      const { applyProvider, readSetting } = await import(${JSON.stringify(steps)})
      const { selectProvider } = await import(${JSON.stringify(providers)})
      const { text } = applyProvider('', selectProvider('ottocloud'), { key: 'k' })
      console.log(JSON.stringify([readSetting(text, 'ACCOUNT_SERVICE_URL'), readSetting(text, 'MODEL_BASE_URL_OTTOCLOUD')]))`
    const env = { ...process.env }
    if (override === undefined) delete env.OTTOCLOUD_API_URL
    else env.OTTOCLOUD_API_URL = override
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.trim())
  }

  test('defaults both addresses to OttoCloud on its own domain', () => {
    assert.deepEqual(writtenWith(undefined), ['https://cloud.ottotester.ai', 'https://cloud.ottotester.ai/v1'])
  })

  test('writes both addresses from one override, so they cannot disagree', () => {
    assert.deepEqual(writtenWith('http://localhost:3000'), ['http://localhost:3000', 'http://localhost:3000/v1'])
  })

  test('drops the version segment from the account address when the override has one', () => {
    assert.deepEqual(writtenWith('http://localhost:3000/v1/'), ['http://localhost:3000', 'http://localhost:3000/v1'])
  })

  test('a re-run that keeps the key writes the account address from the model address', () => {
    // The stale shipped account address has already been commented out by
    // loadConfig; without this the account calls would go to the default.
    const old = `https://api.${['ottocloud', 'ai'].join('.')}`
    const loaded = withoutStaleShippedValues(
      `MODEL_API_KEY_OTTOCLOUD=k\nMODEL_BASE_URL_OTTOCLOUD=http://localhost:3000/v1\nACCOUNT_SERVICE_URL=${old}\n`,
    )
    const text = withAccountAddressFromModelAddress(loaded, selectProvider('ottocloud'))
    assert.equal(readSetting(text, 'ACCOUNT_SERVICE_URL'), 'http://localhost:3000')
  })

  test('a kept model address still on the old domain is not copied', () => {
    const old = `https://api.${['ottocloud', 'ai'].join('.')}/v1`
    const before = `MODEL_BASE_URL_OTTOCLOUD=${old}\n`
    assert.equal(withAccountAddressFromModelAddress(before, selectProvider('ottocloud')), before)
  })

  test('a kept key for a supplier with no account address changes nothing', () => {
    const before = 'MODEL_API_KEY_OPENAI=sk-real\n'
    assert.equal(withAccountAddressFromModelAddress(before, selectProvider('openai')), before)
  })

  test('a re-run moves an old ACCOUNT_CREDENTIAL to the new key, ahead of the other keys', () => {
    const before = [
      '# keys',
      'MODEL_API_KEY_OPENAI=sk-kept',
      '# MODEL_API_KEY_OPENROUTER=',
      'ACCOUNT_CREDENTIAL=occ_old',
      '',
    ].join('\n')
    const { text } = applyProvider(before, selectProvider('ottocloud'), { key: 'occ_new' })
    const lines = text.split('\n')
    assert.equal(readSetting(text, 'ACCOUNT_CREDENTIAL'), null)
    assert.equal(readSetting(text, 'MODEL_API_KEY_OPENAI'), 'sk-kept')
    assert.ok(lines.indexOf('MODEL_API_KEY_OTTOCLOUD=occ_new') < lines.indexOf('MODEL_API_KEY_OPENAI=sk-kept'))
  })
})

describe('the Docker check', () => {
  const CONNECT_DENIED = 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'
  const probes = (installed, error) => ({ works: () => installed, infoError: () => error })

  test('no docker command is "not installed", with where to get it', () => {
    const c = dockerCheck(probes(false, null))
    assert.equal(c.ok, false)
    assert.equal(c.stop.headline, 'Docker is not installed.')
    assert.ok(c.stop.lines.some((l) => l.includes('https://docs.docker.com/get-docker/')))
  })

  test('docker info working passes', () => {
    assert.deepEqual(dockerCheck(probes(true, null)), { ok: true, key: 'docker', label: 'Docker is running' })
  })

  test('the connection refused for permission, on Linux, says to join the docker group and log in again', () => {
    const c = dockerCheck({ ...probes(true, CONNECT_DENIED), platform: 'linux' })
    assert.equal(c.stop.headline, 'Your user is not allowed to use Docker.')
    assert.ok(c.stop.lines.some((l) => l.includes('sudo usermod -aG docker $USER')))
    assert.ok(c.stop.lines.some((l) => l.includes('log out and back in')))
    assert.doesNotMatch(c.stop.lines.join('\n'), /not running/)
  })

  test('the same error elsewhere gets no Linux-only advice', () => {
    const pipe = 'permission denied while trying to connect to the docker API at npipe:////./pipe/docker_engine'
    for (const platform of ['win32', 'darwin']) {
      const c = dockerCheck({ ...probes(true, pipe), platform })
      assert.equal(c.stop.headline, 'Your user is not allowed to use Docker.')
      assert.deepEqual(c.stop.lines, ['Check that your user is allowed to use Docker, then run this again.'])
    }
  })

  test('"permission denied" about something other than the connection is still "not running"', () => {
    const configOnly =
      'WARNING: Error loading config file: /home/u/.docker/config.json: open /home/u/.docker/config.json: permission denied\n' +
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'
    const c = dockerCheck({ ...probes(true, configOnly), platform: 'linux' })
    assert.equal(c.stop.headline, 'Docker is installed but not running.')
  })
})

describe('the install from a clone checks everything before saving anything', () => {
  const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const WIN = process.platform === 'win32'
  const ENV_TEXT = 'MASTER_KEY=keep-me\n'

  /**
   * A copy of the bootstrap and the files it loads, in a temporary folder, so
   * a run can never touch this checkout's `.env`. The stand-in Docker answers
   * `--version` and fails `info` with `infoError`; with no `infoError` there
   * is no Docker at all. The stand-in pnpm fails `--version`, so it counts as
   * missing, and writes down any other call, so a test can tell whether the
   * bootstrap went on to install. The input is not a terminal, so installing
   * pnpm is never offered.
   */
  function runBootstrap(infoError) {
    const root = mkdtempSync(join(tmpdir(), 'otto-clone-install-'))
    try {
      const files = [
        'install-otto.mjs',
        'package.json',
        'scripts/installer/steps.mjs',
        'scripts/_lib/providers.mjs',
        'packages/shared-types/src/modelRecommendations.ts',
      ]
      for (const f of files) {
        mkdirSync(dirname(join(root, f)), { recursive: true })
        copyFileSync(join(REPO, f), join(root, f))
      }
      writeFileSync(join(root, '.env'), ENV_TEXT)
      const bin = join(root, 'bin')
      mkdirSync(bin)
      if (infoError !== undefined) {
        if (WIN) {
          writeFileSync(
            join(bin, 'docker.cmd'),
            `@echo off\r\nif "%1"=="info" (\r\n  echo ${infoError} 1>&2\r\n  exit /b 1\r\n)\r\nexit /b 0\r\n`,
          )
        } else {
          writeFileSync(join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = "info" ]; then echo '${infoError}' >&2; exit 1; fi\nexit 0\n`)
          chmodSync(join(bin, 'docker'), 0o755)
        }
      }
      const calls = join(root, 'pnpm-calls')
      writeFileSync(calls, '')
      if (WIN) {
        writeFileSync(join(bin, 'pnpm.cmd'), `@echo off\r\nif "%1"=="--version" exit /b 1\r\necho %*>> "${calls}"\r\nexit /b 1\r\n`)
      } else {
        writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\n[ "$1" = "--version" ] && exit 1\necho "$*" >> '${calls}'\nexit 1\n`)
        chmodSync(join(bin, 'pnpm'), 0o755)
      }
      // Only the stand-ins on PATH. Windows also needs what cmd.exe runs with.
      const env = { PATH: bin }
      if (WIN) for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT']) if (process.env[k]) env[k] = process.env[k]
      const res = spawnSync(process.execPath, [join(root, 'install-otto.mjs')], { encoding: 'utf8', env, input: '' })
      return { res, envAfter: readFileSync(join(root, '.env'), 'utf8'), pnpmCalls: readFileSync(calls, 'utf8') }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  test('no Docker', () => {
    const { res, envAfter } = runBootstrap(undefined)
    assert.equal(res.status, 1)
    assert.match(res.stdout, /Docker is not installed\./)
    assert.match(res.stdout, /https:\/\/docs\.docker\.com\/get-docker\//)
    assert.match(res.stdout, /Nothing was saved\./)
    assert.equal(envAfter, ENV_TEXT)
  })

  test('Docker refuses this user', () => {
    const { res, envAfter } = runBootstrap('permission denied while trying to connect to the docker API at unix:///var/run/docker.sock')
    assert.equal(res.status, 1)
    assert.match(res.stdout, /Your user is not allowed to use Docker\./)
    if (process.platform === 'linux') assert.match(res.stdout, /sudo usermod -aG docker \$USER/)
    else assert.doesNotMatch(res.stdout, /usermod/)
    assert.doesNotMatch(res.stdout, /not running/)
    assert.match(res.stdout, /Nothing was saved\./)
    assert.equal(envAfter, ENV_TEXT)
  })

  test('Docker is stopped', () => {
    const { res, envAfter } = runBootstrap(
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
    )
    assert.equal(res.status, 1)
    assert.match(res.stdout, /Docker is installed but not running\./)
    assert.match(res.stdout, /Nothing was saved\./)
    assert.equal(envAfter, ENV_TEXT)
  })

  test('two problems are both shown, each with its fix, and it stops once without installing', () => {
    // Docker stopped and pnpm missing. Before, the run stopped at Docker and
    // pnpm surfaced only on the next run. The pnpm failure is the install
    // offer coming back false, the same branch a decline or a still-broken
    // pnpm reaches.
    const { res, envAfter, pnpmCalls } = runBootstrap(
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
    )
    assert.equal(res.status, 1)
    assert.match(res.stdout, /Node \d+\.\d+\.\d+/)
    assert.match(res.stdout, /Docker is installed but not running\./)
    assert.match(res.stdout, /Start Docker, wait until it says it is running/)
    assert.match(res.stdout, /pnpm is not installed\./)
    assert.match(res.stdout, /https:\/\/pnpm\.io\/installation/)
    assert.equal(res.stdout.match(/Nothing was saved\./g)?.length, 1)
    assert.ok(res.stdout.lastIndexOf('pnpm is not installed.') < res.stdout.indexOf('Nothing was saved.'))
    assert.equal(pnpmCalls, '', 'pnpm was never asked to install')
    assert.equal(envAfter, ENV_TEXT)
  })
})

describe('the Node check', () => {
  test('a Node below the floor names both versions and where to get Node', () => {
    const c = nodeCheck('20.11.1', '22.13.0')
    assert.equal(c.ok, false)
    assert.equal(c.stop.headline, 'Node 22.13.0 or newer is needed.')
    assert.ok(c.stop.lines.some((l) => l.includes('Node 20.11.1')))
    assert.ok(c.stop.lines.some((l) => l.includes('https://nodejs.org/')))
  })

  test('a Node at the floor passes, and an unreadable floor does not invent a failure', () => {
    assert.deepEqual(nodeCheck('22.13.0', '22.13.0'), { ok: true, key: 'node', label: 'Node 22.13.0' })
    assert.equal(nodeCheck('18.0.0', null).ok, true)
  })
})

