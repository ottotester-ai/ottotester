/**
 * The first goto opens the page the test is meant to start on.
 *
 * A generator can explore from the right page and still write
 * `page.goto('/')`. Playwright resolves that like a link, so against a base
 * URL with a path it opens the site root. One case per rule the check
 * makes, run through the real `sanitizeUrl` cleanup and, where it matters,
 * the real linter that follows it.
 */
import { describe, it, expect } from 'vitest'
import {
  alignFirstGoto,
  extractUrlsFromSteps,
  planStartUrl,
  relativizeAppAddresses,
} from '@server/application/scriptProcessing/sanitizeGotoUrls.js'
import { lintScript } from '@server/application/scriptProcessing/linter.js'
import { testBodyRange, testBodyRanges } from '@server/application/scriptProcessing/specScanner.js'

const BASE = 'https://ppubs.uspto.gov/basic/'
const PLAN = 'https://ppubs.uspto.gov/basic/'
const spec = (gotoLine: string, rest = '') =>
  `test('t', async ({ page }) => {\n  ${gotoLine}\n${rest}})\n`

describe('with a plan URL', () => {
  it("replaces goto('/') with the plan URL in full", () => {
    const out = alignFirstGoto(spec("await page.goto('/')"), { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.changed).toBe(true)
    expect(out.code).toContain(`await page.goto('${PLAN}')`)
  })

  it.each([
    ['no trailing slash', 'https://ppubs.uspto.gov/basic'],
    ['a leading space', ' https://ppubs.uspto.gov/basic/'],
  ])('does the same for a base URL with %s', (_label, baseUrl) => {
    const out = alignFirstGoto(spec("await page.goto('/')"), { planStartUrl: PLAN, baseUrl })
    expect(out.code).toContain(`await page.goto('${PLAN}')`)
  })

  it('writes the full plan URL when it is on another origin', () => {
    const other = 'https://login.example.gov:8443/start'
    const out = alignFirstGoto(spec("await page.goto('/')"), { planStartUrl: other, baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${other}')`)
  })

  it.each([
    ['in full', `await page.goto('${PLAN}')`],
    ['relative', "await page.goto('./')"],
    ['double-quoted', `await page.goto("${PLAN}")`],
  ])('leaves a goto that already lands on the plan URL alone, written %s', (_label, line) => {
    const src = spec(line)
    expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })).toEqual({ code: src, changed: false })
  })

  it('takes the plan URL without its tracking parameter, and the linter leaves the result alone', () => {
    const out = alignFirstGoto(spec("await page.goto('/')"), {
      planStartUrl: `${PLAN}?utm_source=x`,
      baseUrl: BASE,
    })
    expect(out.code).toContain(`await page.goto('${PLAN}')`)
    expect(out.code).not.toContain('utm_source')
    expect(lintScript(out.code).code).toBe(out.code)
  })

  it('treats a goto that differs only by a tracking parameter as a match, for the linter to clean', () => {
    const src = spec(`await page.goto('${PLAN}?utm_source=x')`)
    expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE }).changed).toBe(false)
    expect(lintScript(src).code).toContain(`await page.goto('${PLAN}')`)
  })
})

describe('without a plan URL', () => {
  it('repairs a goto to the site root when the base URL has a path', () => {
    const out = alignFirstGoto(spec("await page.goto('/')"), { baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${BASE}')`)
  })

  it('treats the root with only a tracking parameter as the root, so the linter cannot turn it back into /', () => {
    const out = alignFirstGoto(spec("await page.goto('/?utm_source=x')"), { baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${BASE}')`)
    expect(lintScript(out.code).code).toContain(`await page.goto('${BASE}')`)
  })

  it('leaves the root with a meaningful query alone', () => {
    const src = spec("await page.goto('/?page=2')")
    expect(alignFirstGoto(src, { baseUrl: BASE }).changed).toBe(false)
  })

  it('leaves a deep link alone', () => {
    const src = spec("await page.goto('/search?q=1')")
    expect(alignFirstGoto(src, { baseUrl: BASE }).changed).toBe(false)
  })

  it('leaves the root alone when the base URL has no path', () => {
    const src = spec("await page.goto('/')")
    expect(alignFirstGoto(src, { baseUrl: 'https://app.example.com' }).changed).toBe(false)
  })
})

describe('which goto counts', () => {
  it.each([
    ['a template literal', 'await page.goto(`/`)'],
    ['a variable', 'await page.goto(start)'],
    ['a concatenation', "await page.goto('/' + path)"],
  ])('stops, unchanged, when the first goto is %s, even if a quoted one follows', (_label, line) => {
    const src = spec(line, "  await page.goto('/')\n")
    expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })).toEqual({ code: src, changed: false })
  })

  it('skips a commented-out goto and checks the real one', () => {
    const src = spec("// await page.goto('/')\n  /* page.goto('/') */\n  await page.goto('/')")
    const out = alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.code).toContain("// await page.goto('/')")
    expect(out.code).toContain("/* page.goto('/') */")
    expect(out.code).toContain(`  await page.goto('${PLAN}')`)
  })

  it('skips page.goto text inside a string', () => {
    const src = spec(`console.log("page.goto('/')")\n  await page.goto('/')`)
    const out = alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.code).toContain(`console.log("page.goto('/')")`)
    expect(out.code).toContain(`await page.goto('${PLAN}')`)
  })

  it('touches no later goto or toHaveURL', () => {
    const rest = "  await page.goto('/')\n  await expect(page).toHaveURL('/')\n"
    const out = alignFirstGoto(spec("await page.goto('/')", rest), { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.code.split(`page.goto('${PLAN}')`)).toHaveLength(2)
    expect(out.code).toContain(rest)
  })

  it('does nothing without a base URL', () => {
    const src = spec("await page.goto('/')")
    expect(alignFirstGoto(src, { planStartUrl: PLAN }).changed).toBe(false)
  })
})

describe('a hook is not the test', () => {
  const LIST = 'https://ppubs.uspto.gov/basic/list'
  // A test that cleans up: its after-test hook comes first and opens the list.
  const hook = `test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({ exists: async (name) => { await page.goto('${LIST}'); return true }, remove: async () => {} })\n})\n`

  it("leaves the hook's goto as written and aligns the test's own first goto", () => {
    const out = alignFirstGoto(hook + spec("await page.goto('/')"), { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.changed).toBe(true)
    expect(out.code).toContain(`await page.goto('${LIST}')`)
    expect(out.code).toContain(`  await page.goto('${PLAN}')`)
  })

  it('leaves everything alone when the test already opens the start page', () => {
    const src = hook + spec(`await page.goto('${PLAN}')`)
    expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })).toEqual({ code: src, changed: false })
  })

  it('never touches a hook after the test either', () => {
    const src = spec("await page.goto('/')") + hook
    const out = alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${LIST}')`)
    expect(out.code).toContain(`  await page.goto('${PLAN}')`)
  })

  it('finds the test body past a regex holding a bracket', () => {
    const src = hook + `test('t', async ({ page }) => {\n  await expect(page).toHaveURL(/[)]/)\n  await page.goto('/')\n})\n`
    const out = alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${LIST}')`)
    expect(out.code).toContain(`  await page.goto('${PLAN}')`)
  })

  it('changes nothing when there is no test call, or its closing bracket is missing', () => {
    for (const src of [hook, hook + "test('t', async ({ page }) => {\n  await page.goto('/')\n"]) {
      expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })).toEqual({ code: src, changed: false })
    }
  })
})

describe('testBodyRange', () => {
  it('spans the first test call, skipping hooks, steps, comments and regexes', () => {
    const body = "test('t', async ({ page }) => {\n  await test.step('s', async () => { await expect(page).toHaveURL(/a\\)b/) })\n})"
    const src = `// test('old', () => {})\ntest.afterEach(async () => {})\n${body}\nconst after = 1\n`
    const range = testBodyRange(src)!
    expect(src.slice(range.start, range.end)).toBe(body)
  })

  it('finds every test call in a bundle, in order', () => {
    const a = "test('a', async () => { await page.goto('/a') })"
    const b = "test('b', async () => { expect(/[)]/.test(x)).toBe(true) })"
    const src = `test.describe.serial('w', () => {\n  ${a}\n  ${b}\n})\n`
    expect(testBodyRanges(src).map(r => src.slice(r.start, r.end))).toEqual([a, b])
  })

  it('reads a / after a value as a division, not a regex', () => {
    const body = "test('t', async () => {\n  const half = width / 2 / 1\n  const third = (width) / 3\n})"
    const range = testBodyRange(body)!
    expect(body.slice(range.start, range.end)).toBe(body)
  })

  it('reads a regex after a word that comes before a value, such as return', () => {
    const body = "test('t', async () => {\n  const odd = (v: string) => { return /[)]/.test(v) }\n  const kind = typeof /x/\n})"
    const src = `${body}\ntest.afterEach(async () => {})\n`
    const range = testBodyRange(src)!
    expect(src.slice(range.start, range.end)).toBe(body)
  })
})

describe('reading the plan', () => {
  it('takes the URL from the first step only, without sentence punctuation', () => {
    const steps = [
      { perform: 'Navigate to https://ppubs.uspto.gov/basic/.', expect: [] },
      { perform: 'Go to https://other.example.com/', expect: [] },
    ]
    expect(planStartUrl(steps as never)).toBe('https://ppubs.uspto.gov/basic/')
    expect(extractUrlsFromSteps(steps as never)).toEqual([
      'https://ppubs.uspto.gov/basic/',
      'https://other.example.com/',
    ])
  })

  it('finds no start URL when the first step names none', () => {
    const steps = [
      { perform: 'Open the search page', expect: [] },
      { perform: 'Navigate to https://ppubs.uspto.gov/basic/', expect: [] },
    ]
    expect(planStartUrl(steps as never)).toBeUndefined()
    expect(planStartUrl([])).toBeUndefined()
  })
})

describe('a saved path in the plan', () => {
  it("joins the first step's path to the run address, keeping that address's path", () => {
    const steps = [{ perform: 'Navigate to /search.', expect: [] }]
    expect(planStartUrl(steps as never, 'https://dev.example.gov/basic/')).toBe('https://dev.example.gov/basic/search')
    expect(extractUrlsFromSteps(steps as never, 'https://dev.example.gov/basic/')).toEqual(['https://dev.example.gov/basic/search'])
  })

  it('finds no start URL from a path without a run address', () => {
    expect(planStartUrl([{ perform: 'Navigate to /search', expect: [] }] as never)).toBeUndefined()
  })
})

describe('a goto written with appUrl', () => {
  it('counts it as landing under the run address, and leaves it as written when it matches', () => {
    const src = spec("await page.goto(appUrl('/'))")
    expect(alignFirstGoto(src, { planStartUrl: PLAN, baseUrl: BASE })).toEqual({ code: src, changed: false })
  })

  it('replaces the whole call with the plan URL in full when it lands elsewhere', () => {
    const out = alignFirstGoto(spec("await page.goto(appUrl('/other'))"), { planStartUrl: `${PLAN}search`, baseUrl: BASE })
    expect(out.code).toContain(`await page.goto('${PLAN}search')`)
    expect(out.code).not.toContain('appUrl')
  })

  it('stops at an appUrl whose argument is not one quoted string', () => {
    const src = spec('await page.goto(appUrl(path))')
    expect(alignFirstGoto(src, { planStartUrl: `${PLAN}search`, baseUrl: BASE }).changed).toBe(false)
  })
})

describe('an app address that is a single page', () => {
  // A plan saves its first step "Navigate to <the page>" as "Navigate to /".
  // Joined back with a slash added, the check expected `web-form.html/` and
  // rewrote every correct first goto to it.
  const WEB_FORM = 'https://www.selenium.dev/selenium/web/web-form.html'
  const steps = [{ perform: 'Navigate to /.', expect: [] }]

  it("reads the plan's start as the page itself", () => {
    expect(planStartUrl(steps as never, WEB_FORM)).toBe(WEB_FORM)
  })

  it('leaves a correct first goto as written, and saves the full address as the page', () => {
    const ctx = { planStartUrl: planStartUrl(steps as never, WEB_FORM), baseUrl: WEB_FORM }
    for (const goto of [`await page.goto('${WEB_FORM}')`, "await page.goto(appUrl(''))", "await page.goto(appUrl('/'))"]) {
      expect(alignFirstGoto(spec(goto), ctx), goto).toEqual({ code: spec(goto), changed: false })
    }
    const saved = relativizeAppAddresses(spec(`await page.goto('${WEB_FORM}')`), [WEB_FORM]).code
    expect(saved).toContain("await page.goto(appUrl(''))")
  })

  it('still sends a goto to the site root to the page', () => {
    const out = alignFirstGoto(spec("await page.goto('/')"), { planStartUrl: planStartUrl(steps as never, WEB_FORM), baseUrl: WEB_FORM })
    expect(out.code).toContain(`await page.goto('${WEB_FORM}')`)
  })
})
