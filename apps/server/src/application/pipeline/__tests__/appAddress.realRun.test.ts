/**
 * Saved tests that name the app's pages by path, against real Playwright in
 * a real browser.
 *
 * Two copies of a small app, both under `/basic/`: one at the variant's
 * address and one standing in for a CI deployment. The run folder is laid
 * out the way a run lays it out: the real config writer given the run's
 * address, `tests/app.ts` as emitted, and the run's address and sign-in page
 * in the environment, built by the same builder a run uses. The tests:
 *   - one saved before tests named pages by path, with the variant's full
 *     address in it, put through the startup pass's rewrite;
 *   - one as the generator writes it now: `page.goto('/')`, which the shared
 *     rewrite points at the plan's start page and saves as `appUrl`;
 *   - a sign-in step that opens the role's saved sign-in page.
 * Each copy of the app counts the requests it gets, so the run on the
 * deployment can show it never opened the variant's copy (criteria 6, 7, 8
 * and 10), with one exception that is the rule: code that runs in the page
 * can't reach `appUrl`, so a full address there is left as written. The
 * old test's in-page fetch keeps working and still reaches the variant's
 * copy; the new test passes its address in, which is rewritten.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { APP_URL_ENV, APP_URL_HELPER_SOURCE, composeCredentialEnv, getEnvKey } from '@server/application/fixtures/runtime.js'
import { applySourceRewrites, saveAppAddressesAsPaths } from '@server/application/scriptProcessing/index.js'
import { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } from '@server/infrastructure/playwright/index.js'
import { ensureNodeModulesLink } from '@server/infrastructure/playwright/executor.js'
import type { ICredential } from '@server/db/models/TestData.js'

const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

interface App { address: string; hits: string[]; close: () => Promise<void> }

/** A copy of the app under `/basic/`, with a home, a search and a login
 * page. Anything outside `/basic/` is a 404, so a goto that dropped the
 * address's path fails the test. */
async function startApp(name: string): Promise<App> {
  const hits: string[] = []
  const page = (title: string) => `<!doctype html><title>${title}</title><h1>${title}</h1><p>${name}</p>`
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    hits.push(url)
    const route = url.split('?')[0]
    const body = route === '/basic/' ? page('Home') : route === '/basic/search' ? page('Search') : route === '/basic/login' ? page('Login') : route === '/basic/ping' ? 'ok' : undefined
    // The other copy's pages fetch this one, so allow it.
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'access-control-allow-origin': '*' })
    res.end(body ?? 'not found')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { address: `http://127.0.0.1:${port}/basic/`, hits, close: () => new Promise(resolve => server.close(() => resolve())) }
}

let variantApp: App
let deployedApp: App
let dir: string
const stored: Record<string, string> = {}
let namedAsWritten = ''

/** One run against `runAddress`, as a run sets it up. Returns each test's
 * status by title. */
async function runOn(runAddress: string): Promise<Record<string, string>> {
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
    baseUrl: runAddress, video: 'off', trace: 'off', screenshot: 'off',
    signIns: [{ name: 'Sign in as Applicant', file: 'tests/_fixtures/sign-in.spec.ts', dependsOn: [] }],
  }))
  const login = 'Applicant'
  const signInEnv = composeCredentialEnv(
    [{ roles: [login], steps: [{ name: 's', method: 'basic', username: 'a', password: 'b', loginUrl: `${variantApp.address}login`, loginUrlSource: 'operator' }] } as unknown as ICredential],
    { variant: variantApp.address, run: runAddress },
  )
  const env = { ...process.env, ...signInEnv, [APP_URL_ENV]: runAddress, LOGIN_KEY: getEnvKey(login, 'LOGIN_URL') }
  const report = path.join(dir, 'results.json')
  fs.rmSync(report, { force: true })
  const output = await new Promise<string>(resolve => {
    const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts', '--workers=1', '--reporter=json'], {
      cwd: dir,
      env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    child.on('close', () => resolve(out))
  })
  if (!fs.existsSync(report)) throw new Error(`Playwright wrote no report:\n${output}`)
  const statuses: Record<string, string> = {}
  const walk = (suite: { specs?: Array<{ title: string; tests: Array<{ results: Array<{ status: string }> }> }>; suites?: unknown[] }) => {
    for (const s of suite.specs ?? []) statuses[s.title] = s.tests[0]?.results.at(-1)?.status ?? 'none'
    for (const child of (suite.suites ?? []) as typeof suite[]) walk(child)
  }
  for (const suite of JSON.parse(fs.readFileSync(report, 'utf8')).suites ?? []) walk(suite)
  return statuses
}

beforeAll(async () => {
  variantApp = await startApp('variant copy')
  deployedApp = await startApp('deployed copy')
  dir = await mkdtemp(path.join(tmpdir(), 'app-address-'))
  fs.mkdirSync(path.join(dir, 'tests', '_fixtures'), { recursive: true })
  ensureNodeModulesLink(dir)
  fs.writeFileSync(path.join(dir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())

  // Saved before this change: the variant's full address, written in. The
  // startup pass gives it the path form.
  const before = `import { test, expect } from '@playwright/test'
test('a test saved with the full address', async ({ page }) => {
  await page.goto('${variantApp.address}search?q=1')
  await expect(page.getByRole('heading')).toHaveText('Search')
  await expect(page).toHaveURL('${variantApp.address}search?q=1')
  expect(await page.evaluate(() => fetch('${variantApp.address}ping').then(r => r.status))).toBe(200)
})
`
  stored['before.spec.ts'] = saveAppAddressesAsPaths(before, 'tests/before.spec.ts', [variantApp.address]).code

  // As the generator writes it now, on a CI run at the deployment: a bare
  // goto the shared rewrite points at the plan's start page.
  const written = `import { test, expect } from '@playwright/test'
test('a test the generator wrote', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Search')
  await page.goto('${deployedApp.address}login')
  await expect(page.getByRole('heading')).toHaveText('Login')
  expect(await page.evaluate((url) => fetch(url).then(r => r.status), '${deployedApp.address}ping')).toBe(200)
})
`
  stored['after.spec.ts'] = applySourceRewrites(written, {
    file: 'tests/after.spec.ts',
    planStartUrl: `${deployedApp.address}search`,
    baseUrl: deployedApp.address,
    variantAddress: variantApp.address,
  }).code

  // Saved with the variant's address in a regex, in each call that takes one.
  const escaped = variantApp.address.replace(/[/.]/g, '\\$&')
  stored['pattern.spec.ts'] = saveAppAddressesAsPaths(`import { test, expect } from '@playwright/test'
import { expectUrl } from './app'
test('a test that checks the address with a pattern', async ({ page }) => {
  await page.goto('${variantApp.address}search?q=1')
  await page.waitForURL(/^${escaped}search\\?q=1$/)
  await expect(page).toHaveURL(/${escaped}search(\\?|$)/)
  await expect(page).not.toHaveURL(/${escaped}login/)
  await expectUrl(page, { matches: /${escaped}SEARCH/i, params: { q: '1' } })
})
`, 'tests/pattern.spec.ts', [variantApp.address]).code

  // An older test that hands the page a function by name. Its body runs in
  // the page, where appUrl does not exist, so the whole test is left as
  // written and keeps working on the variant's copy.
  const named = `import { test, expect } from '@playwright/test'
test('a test that hands the page a named function', async ({ page }) => {
  const probe = () => fetch('${variantApp.address}ping').then(r => r.status)
  await page.goto('${variantApp.address}')
  await expect(page.getByRole('heading')).toHaveText('Home')
  expect(await page.evaluate(probe)).toBe(200)
})
`
  stored['named.spec.ts'] = saveAppAddressesAsPaths(named, 'tests/named.spec.ts', [variantApp.address]).code
  namedAsWritten = named

  stored['_fixtures/sign-in.spec.ts'] = `import { test, expect } from '@playwright/test'
test('a sign-in step', async ({ page }) => {
  await page.goto(process.env[process.env.LOGIN_KEY!]!)
  await expect(page.getByRole('heading')).toHaveText('Login')
})
`
  for (const [file, code] of Object.entries(stored)) fs.writeFileSync(path.join(dir, 'tests', file), code)
}, 60_000)

afterAll(async () => {
  await variantApp?.close()
  await deployedApp?.close()
  if (!dir) return
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('the saved tests', () => {
  it('hold no address of either copy, only appUrl paths', () => {
    expect(stored['before.spec.ts']).toContain("page.goto(appUrl('/search?q=1'))")
    expect(stored['before.spec.ts']).toContain("toHaveURL(appUrl('/search?q=1'))")
    expect(stored['after.spec.ts']).toContain("page.goto(appUrl('/search'))")
    expect(stored['after.spec.ts']).toContain("page.goto(appUrl('/login'))")
    expect(stored['after.spec.ts']).toContain("fetch(url).then(r => r.status), appUrl('/ping'))")
    expect(stored['after.spec.ts']).not.toContain('127.0.0.1')
    expect(stored['before.spec.ts']).toContain("import { appUrl } from './app'")
    expect(stored['after.spec.ts']).toContain("import { appUrl } from './app'")
  })

  it('hold no address in a pattern either', () => {
    expect(stored['pattern.spec.ts']).not.toContain('127')
    for (const check of [String.raw`waitForURL(appUrl(/^\/search\?q=1$/))`, String.raw`toHaveURL(appUrl(/\/search(\?|$)/))`, String.raw`not.toHaveURL(appUrl(/\/login/))`, String.raw`matches: appUrl(/\/SEARCH/i)`]) {
      expect(stored['pattern.spec.ts']).toContain(check)
    }
  })

  it('leave a whole test that hands the page a named function as written', () => {
    expect(stored['named.spec.ts']).toBe(namedAsWritten)
  })

  it('leave a full address inside code that runs in the page as written', () => {
    expect(stored['before.spec.ts']).toContain(`page.evaluate(() => fetch('${variantApp.address}ping')`)
    expect(stored['before.spec.ts'].split('127.0.0.1')).toHaveLength(2)
  })
})

describe('a real run', () => {
  it("passes on the variant's address, opening only the variant's copy", async () => {
    const statuses = await runOn(variantApp.address)
    expect(statuses).toEqual({
      'a test saved with the full address': 'passed',
      'a test the generator wrote': 'passed',
      'a sign-in step': 'passed',
      'a test that hands the page a named function': 'passed',
      'a test that checks the address with a pattern': 'passed',
    })
    expect(variantApp.hits).toEqual(expect.arrayContaining(['/basic/search?q=1', '/basic/search', '/basic/login', '/basic/ping']))
    expect(deployedApp.hits).toEqual([])
  }, 120_000)

  it("passes on a CI deployment's address, sign-in included, opening the variant's copy only from what was left as written", async () => {
    variantApp.hits.length = 0
    const statuses = await runOn(deployedApp.address)
    expect(statuses).toEqual({
      'a test saved with the full address': 'passed',
      'a test the generator wrote': 'passed',
      'a sign-in step': 'passed',
      'a test that hands the page a named function': 'passed',
      'a test that checks the address with a pattern': 'passed',
    })
    expect(deployedApp.hits).toEqual(expect.arrayContaining(['/basic/search?q=1', '/basic/search', '/basic/login', '/basic/ping']))
    // Only what was left as written reaches it: the old test's in-page
    // fetch, and the whole test that hands the page a named function.
    expect([...new Set(variantApp.hits)].sort()).toEqual(['/basic/', '/basic/ping'])
  }, 120_000)
})
