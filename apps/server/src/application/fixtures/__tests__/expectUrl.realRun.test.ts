/**
 * `expectUrl` in `tests/app.ts`, as emitted, in real Playwright and a real
 * browser.
 *
 * One run over a small app served under `/app/`, laid out the way a run
 * lays it out: the real config writer, `tests/app.ts`, the run's address in
 * the environment. The scripts that were written before the helper go
 * through the whole rewrite chain (`applySourceRewrites`) first, then run
 * and type-check, so what is proved is what a saved test becomes.
 *
 * Each test reads its words from the page it opens, never from the check:
 * a page puts a value in its address the way the app under test would
 * (`+` or `%20` for a space, at once or after a while, in the query or in
 * the hash).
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
import { APP_URL_ENV, APP_URL_HELPER_SOURCE } from '@server/application/fixtures/runtime.js'
import { applySourceRewrites } from '@server/application/scriptProcessing/index.js'
import { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } from '@server/infrastructure/playwright/index.js'
import { ensureNodeModulesLink } from '@server/infrastructure/playwright/executor.js'
import { categorizeFailure } from '@server/infrastructure/playwright/failureCategorizer.js'
import { typeCheckSpec } from '@server/infrastructure/playwright/typeCheck.js'

const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

/** The run's assertion timeout. Long enough for a late address, short
 * enough that the checks that never hold don't slow the suite. */
const ASSERTION_TIMEOUT = 1500

/** What the app's data holds when a script runs: the value the script was
 * written with, then others. */
const KEYWORDS = ['laptops', 'desk lamp', 'phones', 'c++', '50%']

let address: string
let server: http.Server
let dir: string

interface Outcome { status: string; message: string; line?: number; file?: string; ms: number }
let outcomes: Record<string, Outcome> = {}
const specs: Record<string, string> = {}

/** Every page answers the same small page. `/slow.png` never answers, so a
 * page holding it never finishes loading, and `/nothing` answers 204, which
 * aborts a navigation to it. */
async function startApp(): Promise<void> {
  server = http.createServer((req, res) => {
    const route = (req.url ?? '/').split('?')[0]!
    if (route === '/app/slow.png') return
    if (route === '/app/nothing') {
      res.writeHead(204).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(route === '/app/loading' ? '<!doctype html><h1>Loading</h1><img src="slow.png">' : '<!doctype html><h1>Page</h1>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/app/`
}

const HEAD = `import { test, expect, type Page } from '@playwright/test'
import { appUrl, expectUrl } from './app'
const later = (page: Page, script: string, ms: number) => page.evaluate(([s, wait]) => { setTimeout(() => new Function(s)(), wait) }, [script, ms] as const)
`

/** Every check that should hold. */
const HOLDS = `${HEAD}
test('holds: a value written as a form writes it, or with percent signs', async ({ page }) => {
  for (const value of ['laptops', 'phones', 'desk lamp', 'c++', '50%', 'a&b=c', 'café']) {
    for (const written of [new URLSearchParams({ query: value }).toString(), 'query=' + encodeURIComponent(value)]) {
      await page.goto(appUrl('/search?' + written))
      await expectUrl(page, { params: { query: value } })
    }
  }
})
test('holds: beside other parameters, the first of a repeated one', async ({ page }) => {
  await page.goto(appUrl('/search?tab=all&query=laptops&query=phones#top'))
  await expectUrl(page, { matches: /\\/search\\?/, params: { query: 'laptops', tab: 'all' } })
})
test('holds: a parameter that arrives late', async ({ page }) => {
  await page.goto(appUrl('/search'))
  await later(page, "history.pushState({}, '', '?query=laptops')", 600)
  await expectUrl(page, { params: { query: 'laptops' } })
})
test('holds: a hash-routed app', async ({ page }) => {
  await page.goto(appUrl('/#/search?query=desk+lamp'))
  await expectUrl(page, { params: { query: 'desk lamp' } })
  await expectUrl(page, { matches: /#\\/search\\?/, params: { query: 'desk lamp' } })
  await expectUrl(page, { exactly: appUrl('/#/search'), params: { query: 'desk lamp' } })
  // The route's own parameter, beside one of the address with its name.
  await page.goto(appUrl('/?query=laptops&lang=en#/search?query=phones'))
  await expectUrl(page, { params: { query: 'phones', lang: 'en' } })
})
test('holds: the whole address', async ({ page }) => {
  await page.goto(appUrl('/search?tab=all&query=desk%20lamp#top'))
  await expectUrl(page, { exactly: appUrl('/search#top'), params: { tab: 'all', query: 'desk lamp' } })
  await expectUrl(page, { exactly: appUrl('/search?tab=all&query=desk+lamp#top') })
  // A parameter named twice, in exactly and in params, is one parameter.
  await expectUrl(page, { exactly: appUrl('/search?tab=all&query=old#top'), params: { query: 'desk lamp' } })
})
test('holds: a path segment that needs encoding', async ({ page }) => {
  await page.goto(appUrl('/people/' + encodeURI("a@b.com, o'neil")))
  await expectUrl(page, { exactly: appUrl('/people/' + encodeURIComponent("a@b.com, o'neil")) })
})
test('holds: a pattern whose flags say where it starts', async ({ page }) => {
  await page.goto(appUrl('/search?query=laptops'))
  await expectUrl(page, { matches: /search/g })
  await expectUrl(page, { matches: /search/y })
})
test('holds: a page that never finishes loading', async ({ page }) => {
  await page.goto(appUrl('/loading?query=laptops'), { waitUntil: 'commit' })
  await expectUrl(page, { params: { query: 'laptops' } })
})
test('holds: a navigation is aborted before the address is right', async ({ page }) => {
  await page.goto(appUrl('/search'))
  await later(page, "location.href = 'nothing'", 200)
  await later(page, "history.pushState({}, '', '?query=laptops')", 700)
  await expectUrl(page, { params: { query: 'laptops' } })
})
test('holds: longer than the run allows, with a timeout of its own', async ({ page }) => {
  await page.goto(appUrl('/search'))
  await later(page, "history.pushState({}, '', '?query=laptops')", 2200)
  await expectUrl(page, { params: { query: 'laptops' } }, { timeout: 6000 })
})
`

/** Every check that should fail. Each failing call is the line after its
 * `// here`. Marked as expected to, so Playwright keeps its worker for the next. */
const FAILS = `${HEAD}
test.fail('fails: a longer value', async ({ page }) => {
  await page.goto(appUrl('/search?query=laptopsxyz'))
  // here
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: no such parameter', async ({ page }) => {
  await page.goto(appUrl('/search'))
  // here
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: inside a step, on the last line of a statement', async ({ page }) => {
  await page.goto(appUrl('/search?query=phones'))
  await test.step('look', async () => {
    // here
    await expectUrl(page, {
      matches: /\\/find\\?/,
      params: { query: 'laptops' },
    })
  })
})
test.fail('fails: the parameter of the address, on a route with one of its own', async ({ page }) => {
  await page.goto(appUrl('/?query=laptops#/search?query=phones'))
  // here
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: a plain hash is not a parameter', async ({ page }) => {
  await page.goto(appUrl('/search#query=laptops?query=laptops'))
  // here
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: right page, then right value, never together', async ({ page }) => {
  await page.goto(appUrl('/search?query=wrong'))
  await later(page, "history.pushState({}, '', '/app/other?query=laptops')", 300)
  // here
  await expectUrl(page, { matches: /\\/search\\?/, params: { query: 'laptops' } })
})
test.fail('fails: one parameter more than the whole address', async ({ page }) => {
  await page.goto(appUrl('/search?query=laptops&page=2'))
  // here
  await expectUrl(page, { exactly: appUrl('/search'), params: { query: 'laptops' } })
})
test.fail('fails: another order than the whole address', async ({ page }) => {
  await page.goto(appUrl('/search?query=laptops&tab=all'))
  // here
  await expectUrl(page, { exactly: appUrl('/search?tab=all'), params: { query: 'laptops' } })
})
test.fail('fails: another value in a repeated parameter', async ({ page }) => {
  await page.goto(appUrl('/search?query=laptops&query=phones'))
  // here
  await expectUrl(page, { exactly: appUrl('/search?query=a&query=b'), params: { query: 'laptops' } })
})
test.fail('fails: a page whose path only ends the same', async ({ page }) => {
  await page.goto(appUrl('/help/search?query=laptops'))
  // here
  await expectUrl(page, { exactly: appUrl('/search'), params: { query: 'laptops' } })
})
test.fail('fails: a parameter in the query of a hash-routed address', async ({ page }) => {
  await page.goto(appUrl('/?query=laptops#/search'))
  // here
  await expectUrl(page, { exactly: appUrl('/#/search'), params: { query: 'laptops' } })
})
test.fail('fails: an aborted navigation, and the address never right', async ({ page }) => {
  await page.goto(appUrl('/search'))
  await later(page, "location.href = 'nothing'", 200)
  // here
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: no value in Test Data', async ({ page }) => {
  const data: Record<string, any> = {}
  await page.goto(appUrl('/search'))
  // here
  await expectUrl(page, { params: { query: data.searchKeyword } })
})
test.fail('fails: nothing to check', async ({ page }) => {
  await page.goto(appUrl('/search'))
  // here
  await expectUrl(page, { params: {} })
})
test.fail('fails: a path is not a whole address', async ({ page }) => {
  await page.goto(appUrl('/search'))
  // here
  await expectUrl(page, { exactly: '/search' })
})
test.fail('fails: a closed page', async ({ page }) => {
  await page.goto(appUrl('/search'))
  setTimeout(() => { page.close().catch(() => undefined) }, 300)
  await expectUrl(page, { params: { query: 'laptops' } })
})
test.fail('fails: the time limit of the test itself', async ({ page }) => {
  test.setTimeout(1500)
  await page.goto(appUrl('/search'))
  await expectUrl(page, { params: { query: 'laptops' } }, { timeout: 20000 })
})
`

/** Scripts as they were written before the helper, put through every
 * rewrite. */
function beforeTheHelper(): Record<string, string> {
  // The values come from the run, so none is text the rewrite could take.
  const script = (title: string, body: string, values = 1) => `import { test, expect } from '@playwright/test'
for (const keyword of process.env.KEYWORDS!.split('|').slice(0, ${values})) test('${title} [' + keyword + ']', async ({ page }) => {
  await page.goto('${address}start')
  const data = await readData('tc-1')
  // The app, put to work by the value the test typed.
  const open = (path: string) => page.evaluate(p => { history.pushState({}, '', p) }, path)
  const typed = new URLSearchParams({ query: data.searchKeyword }).toString()
${body}
})
`
  const files: Record<string, string> = {
    'regex.spec.ts': script('rewritten: a regex', `  await open('search?' + typed + '&page=2')
  await expect(page).toHaveURL(/\\/search\\?query=laptops/)`, KEYWORDS.length),
    'regexEnd.spec.ts': script('rewritten: a regex that says where the value ends', `  await open('search?' + typed)
  await expect(page).toHaveURL(/\\/search\\?query=laptops(&|$)/, { timeout: 3000 });`, 2),
    'regexWrong.spec.ts': script('rewritten: a regex, and a longer value', `  await open('search?' + typed + 'xyz')
  await expect(page).toHaveURL(/\\/search\\?query=laptops/)`),
    'regexOther.spec.ts': script('rewritten: a regex, right page then right value', `  await open('search?query=wrong')
  await page.evaluate(q => { setTimeout(() => history.pushState({}, '', '/app/other?' + q), 300) }, typed)
  await expect(page).toHaveURL(/\\/search\\?query=laptops/)`),
    'whole.spec.ts': script('rewritten: the whole address', `  await open('search?' + typed)
  await expect(page).toHaveURL('${address}search?query=laptops')`, 2),
    'wholeExtra.spec.ts': script('rewritten: the whole address, and a parameter more', `  await open('search?' + typed + '&page=2')
  await expect(page).toHaveURL('${address}search?query=laptops')`),
    'otherSite.spec.ts': script('rewritten: an address on another site', `  await page.route('https://other.example/**', r => r.fulfill({ contentType: 'text/html', body: 'other' }))
  await page.goto('https://other.example/find?' + typed)
  await expect(page).toHaveURL('https://other.example/find?query=laptops')`, 2),
    'segment.spec.ts': script('rewritten: a path segment', `  await open('people/E-1042')
  await expect(page).toHaveURL('${address}people/E-1042')`),
    'wait.spec.ts': script('rewritten: a wait for a regex', `  await page.evaluate(q => { setTimeout(() => history.pushState({}, '', 'search?' + q), 2000) }, typed)
  await page.waitForURL(/\\/search\\?query=laptops/)
  await expect(page.getByRole('heading')).toBeVisible()`, 2),
    'waitWrong.spec.ts': script('rewritten: a wait for a regex, and another value', `  await open('search?query=wrong')
  await page.waitForURL(/\\/search\\?query=laptops/)`),
  }
  const out: Record<string, string> = {}
  for (const [name, code] of Object.entries(files)) {
    out[name] = applySourceRewrites(code, {
      file: `tests/${name}`,
      plannedDataFields: [
        { key: 'searchKeyword', value: 'laptops', source: 'fill' },
        { key: 'employeeId', value: 'E-1042', source: 'fill' },
      ],
      testCaseId: 'tc-1',
      baseUrl: address,
      variantAddress: address,
    }).code
  }
  return out
}

async function run(): Promise<Record<string, Outcome>> {
  const report = path.join(dir, 'results.json')
  fs.rmSync(report, { force: true })
  const output = await new Promise<string>(resolve => {
    const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts', '--workers=4', '--reporter=json'], {
      cwd: dir,
      env: { ...process.env, [APP_URL_ENV]: address, KEYWORDS: KEYWORDS.join('|'), PLAYWRIGHT_JSON_OUTPUT_NAME: report },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    // A run that hangs says what it had done by then.
    const limit = setTimeout(() => { child.kill() }, 200_000)
    child.on('close', () => {
      clearTimeout(limit)
      resolve(out)
    })
  })
  if (!fs.existsSync(report)) throw new Error(`Playwright wrote no report:\n${output}`)
  const found: Record<string, Outcome> = {}
  type Result = { status: string; duration: number; error?: { message?: string; location?: { line: number; file: string } } }
  type Suite = { specs?: Array<{ title: string; tests: Array<{ results: Result[] }> }>; suites?: Suite[] }
  const walk = (suite: Suite) => {
    for (const s of suite.specs ?? []) {
      const r = s.tests[0]?.results.at(-1)
      found[s.title] = {
        status: r?.status ?? 'none',
        // eslint-disable-next-line no-control-regex
        message: (r?.error?.message ?? '').replace(/\u001b\[[0-9;]*m/g, ''),
        line: r?.error?.location?.line,
        file: r?.error?.location && path.basename(r.error.location.file),
        ms: r?.duration ?? 0,
      }
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of JSON.parse(fs.readFileSync(report, 'utf8')).suites ?? []) walk(suite)
  return found
}

/** The line of the failing call: the one after its `// here`. */
function lineOf(title: string): number {
  const lines = FAILS.split('\n')
  const at = lines.findIndex(l => l.includes(`('${title}'`))
  return lines.findIndex((l, i) => i > at && l.includes('// here')) + 2
}

beforeAll(async () => {
  await startApp()
  dir = await mkdtemp(path.join(tmpdir(), 'expect-url-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  ensureNodeModulesLink(dir)
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
    baseUrl: address, video: 'off', trace: 'off', screenshot: 'off', expectTimeout: ASSERTION_TIMEOUT,
  }))
  fs.writeFileSync(path.join(dir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
  // What the run would read from Test Data: the keyword in the title.
  fs.writeFileSync(path.join(dir, 'tests', 'shared-set.ts'), `import { test } from '@playwright/test'
export const readData = async (id: string): Promise<Record<string, any>> => ({ searchKeyword: test.info().title.split('[')[1]!.slice(0, -1), employeeId: 'E-1042' })
`)
  Object.assign(specs, { 'holds.spec.ts': HOLDS, 'fails.spec.ts': FAILS, ...beforeTheHelper() })
  for (const [file, code] of Object.entries(specs)) fs.writeFileSync(path.join(dir, 'tests', file), code)
  outcomes = await run()
}, 240_000)

afterAll(async () => {
  server?.closeAllConnections()
  server?.close()
  if (!dir) return
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

const holding = () => Object.keys(outcomes).filter(t => t.startsWith('holds: '))

describe('a check that holds', () => {
  it('passes, however the app writes the value, where it is and when it arrives (criteria 2, 3 and 17)', () => {
    expect(holding()).toHaveLength(10)
    expect(Object.fromEntries(holding().map(t => [t, outcomes[t]!.status]))).toEqual(
      Object.fromEntries(holding().map(t => [t, 'passed'])))
  })
})

describe('a check that fails', () => {
  it('names the parameter, both values and the address, at the line of the test, as a failed check (criteria 2 and 3)', () => {
    const { status, message, line, file } = outcomes['fails: a longer value']!
    expect(message).toBe(`Error: The URL is not what the test expects.

URL parameter "query"
Expected: "laptops"
Received: "laptopsxyz"

Address: "${address}search?query=laptopsxyz"`)
    expect({ status, line, file }).toEqual({ status: 'failed', line: lineOf('fails: a longer value'), file: 'fails.spec.ts' })
    expect(categorizeFailure(message)).toBe('assertion-failure')
  })

  it('fails at the run\'s assertion timeout when the parameter never comes (criterion 3)', () => {
    const o = outcomes['fails: no such parameter']!
    expect(o.status).toBe('failed')
    expect(o.message).toContain('URL parameter "query"\nExpected: "laptops"\nReceived: no parameter of this name')
    expect(categorizeFailure(o.message)).toBe('assertion-failure')
    expect(o.ms).toBeGreaterThanOrEqual(ASSERTION_TIMEOUT)
    expect(o.ms).toBeLessThan(ASSERTION_TIMEOUT + 4000)
  })

  it('names each part that is wrong', () => {
    const o = outcomes['fails: inside a step, on the last line of a statement']!
    expect(o.message).toContain(`URL parameter "query"
Expected: "laptops"
Received: "phones"

URL
Expected: /\\/find\\?/
Received: "${address}search?query=phones"`)
  })

  it('wants every part on one address (criterion 6)', () => {
    const o = outcomes['fails: right page, then right value, never together']!
    expect(o.message).toContain('URL\nExpected: /\\/search\\?/')
    expect(o.message).not.toContain('URL parameter')
  })

  it('wants no parameter, order, path or place other than the whole address has', () => {
    const extra = outcomes['fails: one parameter more than the whole address']!
    expect(extra.message).toContain(`URL
Expected: "${address}search?query=laptops"
Received: "${address}search?query=laptops&page=2"`)
    for (const title of ['fails: another order than the whole address', 'fails: another value in a repeated parameter', 'fails: a page whose path only ends the same', 'fails: a parameter in the query of a hash-routed address']) {
      expect(outcomes[title]!.message).toContain('\nURL\nExpected: ')
    }
  })

  it('every one points at its own line, a hash, an aborted navigation and a missing value included', () => {
    const titles = Object.keys(outcomes).filter(t => t.startsWith('fails: ') && !t.includes('closed page') && !t.includes('time limit'))
    expect(titles).toHaveLength(15)
    for (const title of titles) {
      const { status, line, file } = outcomes[title]!
      expect({ title, status, line, file }).toEqual({ title, status: 'failed', line: lineOf(title), file: 'fails.spec.ts' })
    }
    expect(outcomes['fails: no value in Test Data']!.message).toContain('no value for the URL parameter "query"')
    expect(outcomes['fails: nothing to check']!.message).toContain('nothing to check')
    expect(outcomes['fails: a path is not a whole address']!.message).toContain('by calling appUrl')
    // Waited the whole time, though the aborted navigation ended Playwright's own wait.
    expect(outcomes['fails: an aborted navigation, and the address never right']!.ms).toBeGreaterThanOrEqual(ASSERTION_TIMEOUT)
  })

  it('passes on a failure that is not about the address', () => {
    const closed = outcomes['fails: a closed page']!
    expect(closed.status).toBe('failed')
    expect(closed.message).not.toContain('The URL is not')
    const limit = outcomes['fails: the time limit of the test itself']!
    expect(limit.status).toBe('timedOut')
    expect(limit.message).not.toContain('The URL is not')
  })
})

describe('a script written before the helper, after every rewrite (criterion 6)', () => {
  const rewritten = () => Object.keys(specs).filter(f => f !== 'holds.spec.ts' && f !== 'fails.spec.ts')

  it('checks the same things with the value read from its field', () => {
    expect(specs['regex.spec.ts']).toContain('await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })')
    expect(specs['regexEnd.spec.ts']).toContain('await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } }, { timeout: 3000 });')
    expect(specs['whole.spec.ts']).toContain("await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })")
    expect(specs['otherSite.spec.ts']).toContain("await expectUrl(page, { exactly: 'https://other.example/find', params: { query: data.searchKeyword } })")
    expect(specs['segment.spec.ts']).toContain('await expectUrl(page, { exactly: appUrl(`/people/${encodeURIComponent(data.employeeId)}`) })')
    expect(specs['wait.spec.ts']).toContain('  await page.waitForURL(/\\/search\\?/)\n  await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })\n')
    for (const file of rewritten()) expect(specs[file]!.match(/toHaveURL|laptops/g)).toBeNull()
  })

  it('compiles, its import included', async () => {
    for (const file of rewritten()) {
      expect(specs[file]).toMatch(/^import \{[^}]*\bexpectUrl\b[^}]*\} from '\.\/app'$/m)
    }
    const checked = ['regex.spec.ts', 'whole.spec.ts', 'segment.spec.ts', 'wait.spec.ts', 'holds.spec.ts']
    const checks = await Promise.all(checked.map(file => typeCheckSpec(dir, `tests/${file}`)))
    expect(checks.map((c, i) => ({ file: checked[i], diagnostics: c.diagnostics }))).toEqual(checked.map(file => ({ file, diagnostics: [] })))
  }, 240_000)

  const statusOf = (title: string, keyword = 'laptops') => outcomes[`rewritten: ${title} [${keyword}]`]?.status

  it('passes and fails as it did, and no longer on a longer value', () => {
    const titles = {
      'a regex': 'passed',
      'a regex that says where the value ends': 'passed',
      'a regex, and a longer value': 'failed',
      'a regex, right page then right value': 'failed',
      'the whole address': 'passed',
      'the whole address, and a parameter more': 'failed',
      'an address on another site': 'passed',
      'a path segment': 'passed',
      'a wait for a regex': 'passed',
      'a wait for a regex, and another value': 'failed',
    }
    expect(Object.fromEntries(Object.keys(titles).map(t => [t, statusOf(t)]))).toEqual(titles)
  })

  it('follows its data, whatever the value (criterion 2)', () => {
    expect(KEYWORDS.map(keyword => statusOf('a regex', keyword))).toEqual(KEYWORDS.map(() => 'passed'))
  })

  it.each(['a regex that says where the value ends', 'the whole address', 'an address on another site', 'a wait for a regex'])('follows its data: %s', title => {
    expect(statusOf(title, KEYWORDS[1])).toBe('passed')
  })
})
