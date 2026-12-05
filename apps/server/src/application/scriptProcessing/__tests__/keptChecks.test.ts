/**
 * Reading the checks of a team's own code, and the one comparison of what a
 * stage made with what the stage before it has. Pure.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checksIn, compareChecks, CHECK_CODE_MAX, KEPT_CHECKS_RULE } from '../keptChecks.js'
import { renderAssertion, typedCheckOf } from '@server/db/models/mcpStep.js'

const inTest = (body: string) => `import { test, expect } from '@playwright/test'\ntest('t', async ({ page }) => {\n${body}\n})\n`
const all = (code: string) => checksIn(code)
const codes = (code: string) => all(code).map(c => c.code.replace(/\s+/g, ' '))
const one = (body: string) => {
  const found = all(inTest(body)).filter(c => c.assertion)
  expect(found).toHaveLength(1)
  return found[0]!
}

describe('the checks in some code', () => {
  it('finds each expect by every name it has, where it starts, and none in a comment or a string', () => {
    const code = `import { test, expect as check } from '@playwright/test'
const strict = check.configure({ timeout: 100 })
test('t', async ({ page }) => {
  // await expect(page).toHaveTitle('a comment')
  const text = "expect(page).toHaveTitle('a string')"
  await check(page).toHaveTitle('A')
  await check.soft(page).toHaveTitle('B')
  await check.poll(() => text.length).toBe(3)
  await strict(page).toHaveTitle('C')
  await test.expect(page).toHaveTitle('D')
})`
    const found = all(code)
    expect(found.map(c => [c.assertion?.matcher, c.optional])).toEqual([
      ['toHaveTitle', false], ['toHaveTitle', false], ['toBe', false], ['toHaveTitle', false], ['toHaveTitle', false],
    ])
    expect(found.map(c => code.slice(c.start, c.start + 12))).toEqual(['check(page).', 'check.soft(p', 'check.poll((', 'strict(page)', 'test.expect('])
    expect(code.slice(found[0]!.start, found[0]!.end)).toBe("check(page).toHaveTitle('A')")
  })

  it('finds what else fails a test: a throw, a wait and an assert, which nobody has to keep', () => {
    const found = all(inTest("  await page.waitForURL('/search')\n  if (!page) throw new Error('no page')\n  assert(page)\n  assert.ok(page)\n  await page.getByText('x').waitFor()\n  await page.click('a')"))
    expect(found.map(c => [c.assertion, c.optional, c.code])).toEqual([
      [undefined, true, "await page.waitForURL('/search')"],
      [undefined, true, "throw new Error('no page')"],
      [undefined, true, 'assert(page)'],
      [undefined, true, 'assert.ok(page)'],
      [undefined, true, "await page.getByText('x').waitFor()"],
    ])
  })

  it.each([
    ['under an if', "if (wide) { await expect(page).toHaveTitle('A') }"],
    ['in an else', "if (wide) {} else { await expect(page).toHaveTitle('A') }"],
    ['in one half of a choice', "wide ? await expect(page).toHaveTitle('A') : null"],
    ['in a step under an if', "if (wide) { await test.step('look', async () => { await expect(page).toHaveTitle('A') }) }"],
    ['after &&', "wide && await expect(page).toHaveTitle('A')"],
    ['in a case', "switch (wide) { case 1: await expect(page).toHaveTitle('A') }"],
    ['whose failure is caught', "try { await expect(page).toHaveTitle('A') } catch {}"],
    ['in a catch', "try { go() } catch { await expect(page).toHaveTitle('A') }"],
    ['whose failure is caught on the line', "await expect(page).toHaveTitle('A').catch(() => {})"],
  ])('one %s runs only sometimes', (_, body) => {
    expect(one(body).optional).toBe(true)
  })

  it.each([
    ['in a step', "await test.step('look', async () => { await expect(page).toHaveTitle('A') })"],
    ['in a loop', "for (const t of ['A', 'B']) { await expect(page).toHaveTitle(t) }"],
    ['in the test of an if', "if (await expect(page).toHaveTitle('A')) {}"],
    ['in a try that only cleans up', "try { await expect(page).toHaveTitle('A') } finally { close() }"],
  ])('one %s always runs', (_, body) => {
    expect(one(body).optional).toBe(false)
  })

  it('a test written under an if still runs whole', () => {
    expect(all("if (process.env.CI) {\n  test('t', async ({ page }) => { await expect(page).toHaveTitle('A') })\n}")[0]!.optional).toBe(false)
  })

  it('one that holds another is not a check of its own', () => {
    const found = all(inTest("  await expect(async () => {\n    await expect(page).toHaveTitle('A')\n  }).toPass()"))
    expect(found.map(c => [c.assertion!.matcher, c.optional])).toEqual([['toPass', true], ['toHaveTitle', false]])
  })

  it("finds another library's, whose matcher isn't always called", () => {
    const found = all(inTest('  expect(status).to.equal(200)\n  expect(ok).to.be.true\n  expect(ok).to.not.be.empty\n  await expect(promise).resolves.toBe(1)'))
    expect(found.map(c => [c.assertion!.matcher, c.assertion!.not, c.code, c.optional])).toEqual([
      ['equal', false, 'expect(status).to.equal(200)', false],
      ['true', false, 'expect(ok).to.be.true', false],
      ['empty', true, 'expect(ok).to.not.be.empty', false],
      ['toBe', false, 'await expect(promise).resolves.toBe(1)', false],
    ])
    for (const c of found) expect(typedCheckOf(c.assertion!, { target: 'the box', value: '1' })).toBeUndefined()
  })

  it('is not an expect with no matcher, or another library\'s method of that name', () => {
    expect(all(inTest("  expect(page)\n  await request(app).get('/').expect(200)"))).toEqual([])
  })
})

describe('the code kept for a check', () => {
  it('writes each name out as the file gives it, the nearest one first', () => {
    expect(codes(`const TITLE = 'Home'
const heading = (page) => page.locator('h1')
test('t', async ({ page }) => {
  const rows = page.getByRole('row').filter({ hasText: TITLE })
  await expect(rows).toHaveCount(2)
  {
    const TITLE = 'Inner'
    await expect(page).toHaveTitle(TITLE)
  }
  await expect(page).toHaveTitle(TITLE)
  await expect(heading(page)).toBeVisible()
})`)).toEqual([
      "await expect(page.getByRole('row').filter({ hasText: 'Home' })).toHaveCount(2)",
      "await expect(page).toHaveTitle('Inner')",
      "await expect(page).toHaveTitle('Home')",
      'await expect(heading(page)).toBeVisible()',
    ])
  })

  it.each([
    ['awaited', "await expect(page).toHaveTitle('A')", "await expect(page).toHaveTitle('A')"],
    ['awaited in brackets', "await (expect(page).toHaveTitle('A'))", "await expect(page).toHaveTitle('A')"],
    ['returned', "return expect(page).toHaveTitle('A')", "await expect(page).toHaveTitle('A')"],
    ['what a step returns', "await test.step('look', () => expect(page).toHaveTitle('A'))", "await expect(page).toHaveTitle('A')"],
    ['in a Promise.all', "await Promise.all([expect(page).toHaveTitle('A')])", "await expect(page).toHaveTitle('A')"],
    ['kept for later', "const shown = expect(page).toHaveTitle('A')", "await expect(page).toHaveTitle('A')"],
    ['not waited for, by mistake', "expect(page).toHaveTitle('A')", "await expect(page).toHaveTitle('A')"],
    ['tried again', 'await expect(async () => { go() }).toPass()', 'await expect(async () => { go() }).toPass()'],
    ['polled', 'expect.poll(() => n).toBe(1)', 'await expect.poll(() => n).toBe(1)'],
    ['a matcher of the team, awaited', 'await expect(page).toBeSorted()', 'await expect(page).toBeSorted()'],
    ['a matcher of the team, awaited in brackets', 'await (expect(page).toBeSorted())', 'await expect(page).toBeSorted()'],
    ['a wait whose value is used', "const answer = await page.waitForResponse('/a')", "await page.waitForResponse('/a')"],
    ['a check on a value', 'expect(await page.title()).toBe(1)', 'expect(await page.title()).toBe(1)'],
    ['a throw', "throw new Error('no')", "throw new Error('no')"],
    ['an assert', 'assert(page)', 'assert(page)'],
  ])('has the await it needs: %s', (_, body, code) => {
    expect(codes(inTest(`  ${body}`))).toEqual([code])
  })

  it('leaves the keys of an object, and the properties of a name', () => {
    expect(codes(inTest("  const hasText = 'x'\n  const first = 'y'\n  await expect(page.locator('a').filter({ hasText: 'Home' }).first()).toBeVisible()")))
      .toEqual(["await expect(page.locator('a').filter({ hasText: 'Home' }).first()).toBeVisible()"])
  })

  it("writes out a page object's own fields, set where they are declared or in its constructor", () => {
    expect(codes(`class Search {
  readonly heading = this.page.locator('h1')
  readonly box: Locator
  constructor(readonly page: Page) { this.box = page.getByRole('searchbox') }
  async shown() {
    await expect(this.heading).toBeVisible()
    await expect(this.box).toHaveValue('')
    await expect(this.other).toBeVisible()
  }
}`)).toEqual([
      "await expect(this.page.locator('h1')).toBeVisible()",
      "await expect(page.getByRole('searchbox')).toHaveValue('')",
      'await expect(this.other).toBeVisible()',
    ])
  })

  it.each([
    ['later in the class', 'async load() { this.heading = null }'],
    ['with ++', 'async load() { this.heading++ }'],
    ['by its name in quotes', "async load() { this['heading'] = null }"],
    ['away', 'async load() { delete this.heading }'],
  ])('leaves the name of a field written %s', (_, more) => {
    for (const start of ["heading = this.page.locator('h1')", "constructor(page) { this.heading = page.locator('h1') }"]) {
      expect(codes(`class Search {\n  ${start}\n  ${more}\n  async shown() { await expect(this.heading).toBeVisible() }\n}`)).toEqual(['await expect(this.heading).toBeVisible()'])
    }
  })

  it.each([
    ['what was read at one time', 'const before = await rows.count()', 'expect(before).toBe(2)'],
    ['a list that fills up', 'const errors = []', 'expect(errors).toEqual([])'],
    ['one that can change', "let name = 'A'", 'expect(name).toBe(1)'],
    ['a function', "const go = () => 'A'", 'expect(go).toBe(1)'],
    ['a loop\'s', '', "for (const t of ['A']) expect(t).toBe(1)"],
    ['a parameter that hides an outer one', "const t = 'A'", 'const f = (t) => expect(t).toBe(1)'],
  ])('leaves the name of %s', (_, declared, check) => {
    expect(codes(inTest(`${declared}\n${check}`))).toEqual([check.slice(check.indexOf('expect('))])
  })

  it('is cut at its limit', () => {
    expect(all(inTest(`expect(page).toBe('${'x'.repeat(CHECK_CODE_MAX)}')`))[0]!.code).toHaveLength(CHECK_CODE_MAX)
  })
})

describe('the typed check that says the same', () => {
  const typed = (body: string, given: { target?: string; value?: string } = { target: 'the box' }) => {
    const check = typedCheckOf(one(body).assertion!, given)
    return check && renderAssertion(check)
  }

  it.each([
    ['await expect(x).toBeVisible()', 'the box is visible'],
    ['await expect(x).toBeVisible({ timeout: 5 })', 'the box is visible'],
    ['await expect(x).not.toBeVisible()', 'the box is not visible'],
    ['await expect(x).toBeHidden()', 'the box is not visible'],
    ['await expect(x).not.toBeHidden()', 'the box is visible'],
    ['await expect(x).toBeChecked()', 'the box is checked'],
    ['await expect(x).not.toBeChecked()', 'the box is not checked'],
    ['await expect(x).toBeDisabled()', 'the box is disabled'],
    ['await expect(x).not.toBeDisabled()', 'the box is enabled'],
    ['await expect(x).toBeEnabled()', 'the box is enabled'],
    ["await expect(x).toHaveText('A', { timeout: 5 })", 'the box has text "A"'],
    ["const A = 'Home'\nawait expect(x).toContainText(A)", 'the box contains text "Home"'],
    ["const L = { home: 'Home' } as const\nawait expect(x).toContainText(L.home)", 'the box contains text "Home"'],
    ["await expect(x).toHaveValue('')", 'the box has value ""'],
    ['await expect(x).toHaveCount(0)', 'the box count is 0'],
    ["await expect(page).toHaveURL('/search?q=a')", 'URL is exactly "/search?q=a"'],
    ['await expect(page).toHaveURL(/\\/search(\\?|$)/)', 'URL matches "/search(\\?|$)"'],
  ])('%s', (body, words) => {
    expect(typed(body)).toBe(words)
  })

  it.each([
    ['an option that changes what is compared', "await expect(x).toHaveText('a', { ignoreCase: true })"],
    ['an option of a check with no value', 'await expect(x).toBeChecked({ checked: false })'],
    ['options kept in a name', 'await expect(x).toBeVisible(opts)'],
    ['a pattern for a text', 'await expect(x).toHaveText(/a/)'],
    ['a list', "await expect(x).toHaveText(['a', 'b'])"],
    ['a list for a count', 'await expect(x).toHaveCount([7])'],
    ['a text for a count', "await expect(x).toHaveCount('7')"],
    ['a text that must not be there', "await expect(x).not.toHaveText('a')"],
    ['an address it must not be', "await expect(page).not.toHaveURL('/a')"],
    ["another tab's address", "await expect(tab).toHaveURL('/a')"],
    ['an address worked out when it runs', 'await expect(page).toHaveURL(url)'],
    ['a pattern with a flag', 'await expect(page).toHaveURL(/a/i)'],
    ['a function for the address', 'await expect(page).toHaveURL(u => true)'],
    ['a matcher with no kind', "await expect(page).toHaveTitle('a')"],
    ['a value the code worked out', 'expect(await x.count()).toBe(1)'],
  ])('is none for %s', (_, body) => {
    expect(typed(body)).toBeUndefined()
    expect(typed(body, { target: 'the box', value: '7' })).toBeUndefined()
  })

  it('takes a value the code works out from the reader, and never in place of one that is written', () => {
    expect(typed('await expect(x).toHaveValue(term)')).toBeUndefined()
    expect(typed('await expect(x).toHaveValue(term)', { target: 'the box', value: 'grants' })).toBe('the box has value "grants"')
    expect(typed('await expect(x).toHaveText(`${n} results`)', { target: 'the box', value: '2 results' })).toBe('the box has text "2 results"')
    expect(typed('await expect(x).toHaveCount(n)', { target: 'the box', value: ' 4 ' })).toBe('the box count is 4')
    for (const value of ['four', '', '1.5', '-1', '1e1']) expect(typed('await expect(x).toHaveCount(n)', { target: 'the box', value })).toBeUndefined()
    expect(typed("await expect(x).toHaveValue('A')", { target: 'the box', value: 'B' })).toBe('the box has value "A"')
  })

  it('takes the text of a field only when it is readonly, and of an object only when nothing writes it', () => {
    const text = (code: string) => {
      const check = all(code).find(c => c.assertion?.matcher === 'toHaveText')!
      return typedCheckOf(check.assertion!, { target: 'the box' })
    }
    const ready = { kind: 'text_equals', target: 'the box', value: 'Ready' }
    expect(text("class P { readonly t = 'Ready'; go() { expect(x).toHaveText(this.t) } }")).toEqual(ready)
    expect(text("class P { readonly t: string; constructor() { this.t = 'Ready' } go() { expect(x).toHaveText(this.t) } }")).toEqual(ready)
    // Another file can write these.
    expect(text("class P { t = 'Ready'; go() { expect(x).toHaveText(this.t) } }")).toBeUndefined()
    expect(text("class P { public t = 'Ready'; go() { expect(x).toHaveText(this.t) } }")).toBeUndefined()
    expect(text("class P { t; constructor() { this.t = 'Loading' } load() { this.t = 'Ready' } go() { expect(x).toHaveText(this.t) } }")).toBeUndefined()
    expect(text("const L = { t: 'Ready' }\nexpect(x).toHaveText(L.t)")).toEqual(ready)
    expect(text("const L = { t: 'Loading' }\nL.t = 'Ready'\nexpect(x).toHaveText(L.t)")).toBeUndefined()
  })

  it.each(['RegExp', 'string | RegExp', 'string[]', '() => string'])('is none for a parameter that can be a %s', (type) => {
    const [check] = all(`async function f(x: Locator, v: ${type}) { await expect(x).toHaveText(v) }`)
    expect(typedCheckOf(check!.assertion!, { target: 'the box', value: 'a' })).toBeUndefined()
  })

  it('tells a matcher\'s settings by their place, and writes out an object of them', () => {
    const at = (code: string) => all(code).map(c => [c.code, c.assertion?.plain, c.assertion?.value])
    expect(at('const o = { ignoreCase: true }\nexpect(x).toHaveText("a", o)')).toEqual([['await expect(x).toHaveText("a", { ignoreCase: true })', false, { text: 'a' }]])
    expect(at('const o = { timeout: 5 }\nexpect(x).toBeVisible(o)')).toEqual([['await expect(x).toBeVisible({ timeout: 5 })', true, undefined]])
    expect(at('const o = slow ? { timeout: 5 } : undefined\nexpect(x).toBeVisible(o)')).toEqual([['await expect(x).toBeVisible(o)', true, undefined]])
    expect(at('expect(x).toBeVisible(given)')).toEqual([['await expect(x).toBeVisible(given)', false, undefined]])
    expect(at('expect(x).toHaveAttribute("a", "b")')).toEqual([['await expect(x).toHaveAttribute("a", "b")', false, { text: 'a' }]])
    expect(at('expect(x).toHaveAttribute("a", { timeout: 1 })')).toEqual([['await expect(x).toHaveAttribute("a", { timeout: 1 })', true, { text: 'a' }]])
    expect(at('const timeout = 5\nexpect(x).toBeVisible({ timeout })')).toEqual([['await expect(x).toBeVisible({ timeout })', true, undefined]])
    // Not what it compares with, which may fill up.
    expect(at('const o = { a: 1 }\nexpect(x).toEqual(o)')[0]![0]).toBe('expect(x).toEqual(o)')
    expect(at('const o = { a: 1 }\nexpect(x).toHaveText(o.a, o)')[0]![0]).toBe('await expect(x).toHaveText(o.a, { a: 1 })')
    expect(typed('const o = slow ? { timeout: 5 } : undefined\n  await expect(x).toBeVisible(o)')).toBe('the box is visible')
    expect(typed('await expect(x).toBeVisible(given)')).toBeUndefined()
  })

  it('needs its target in words, except for the address', () => {
    expect(typed('await expect(x).toBeVisible()', {})).toBeUndefined()
    expect(typed('await expect(x).toBeVisible()', { target: ' ' })).toBeUndefined()
    expect(typed("await expect(page).toHaveURL('/a')", {})).toBe('URL is exactly "/a"')
  })
})

describe('whether a check always runs', () => {
  const runs = (code: string) => all(code).map(c => c.runs)

  it.each([
    ['in the test', 'await expect(x).toBeVisible()'],
    ['in a step', "await test.step('s', async () => { await expect(x).toBeVisible() })"],
    ['in a check tried again', 'await expect(async () => { await expect(x).toBeVisible() }).toPass()'],
    ['in a loop over a list it writes out', "for (const x of ['a']) { await expect(x).toBeVisible() }"],
    ['in a loop over a list with a name', "const list = ['a']\n  for (const x of list) { await expect(x).toBeVisible() }"],
    ['in a loop by a count it writes out', 'for (let i = 0; i < 3; i++) { await expect(x).toBeVisible() }'],
    ['after a function that returns', 'const f = () => { return 1 }\n  await expect(x).toBeVisible()'],
    ['before a return', 'await expect(x).toBeVisible()\n  return'],
    ['as the test of an if', 'if (await expect(x).toBeVisible()) done()'],
    ['of several at once', 'await Promise.all([expect(x).toBeVisible()])'],
    ['with a then', 'await expect(x).toBeVisible().then(() => 1)'],
    ['as a wait', "await page.waitForURL('/a')"],
  ])('it does %s', (_, body) => {
    expect(new Set(runs(inTest(body)))).toEqual(new Set(['always']))
  })

  it.each([
    ['under an if', 'if (a) await expect(x).toBeVisible()'],
    ['after an early return', 'if (a) return\n  await expect(x).toBeVisible()'],
    ['after one in a block', 'if (a) { await b(); return }\n  await expect(x).toBeVisible()'],
    ['in a step after one', "if (a) return\n  await test.step('s', async () => { await expect(x).toBeVisible() })"],
    ['in a step with one', "await test.step('s', async () => { if (a) return; await expect(x).toBeVisible() })"],
    ['caught', 'await expect(x).toBeVisible().catch(() => {})'],
    ['caught by a then', 'await expect(x).toBeVisible().then(() => 1, () => 0)'],
    ['in Promise.allSettled', 'await Promise.allSettled([expect(x).toBeVisible()])'],
    ['in Promise.any', 'await Promise.any([expect(x).toBeVisible()])'],
    ['in Promise.race', 'await Promise.race([expect(x).toBeVisible()])'],
  ])('it runs, or fails the test, only sometimes %s, and may be left out', (_, body) => {
    const found = all(inTest(body)).filter(c => c.assertion)
    expect(found.map(c => [c.runs, c.optional])).toEqual([['sometimes', true]])
  })

  it('nobody can say of a helper\'s, unless the helper itself runs it only sometimes, nor of a throw', () => {
    expect(runs('export async function shown(page) { await expect(page).toHaveTitle("a") }')).toEqual([undefined])
    expect(runs('class P { async shown() { await expect(this.page).toHaveTitle("a") } }')).toEqual([undefined])
    expect(runs(inTest("const shown = async () => { await expect(page).toHaveTitle('a') }\n  if (b) await shown()"))).toEqual([undefined])
    expect(runs('export async function shown(page) { if (a) await expect(page).toHaveTitle("a") }')).toEqual(['sometimes'])
    expect(runs(inTest("if (a) throw new Error('no')"))).toEqual([undefined])
  })

  it.each([
    ['in a loop over what it is given', 'for (const x of list) { await expect(x).toBeVisible() }'],
    ['in a list gone over', 'await Promise.all(list.map(async x => { await expect(x).toBeVisible() }))'],
    ['in a loop while something is so', 'while (more) { await expect(x).toBeVisible() }'],
  ])('nor of one %s, which may not be left out', (_, body) => {
    expect(all(inTest(body)).map(c => [c.runs, c.optional])).toEqual([[undefined, false]])
  })

  it('nor of one in no function', () => {
    expect(runs("expect(page).toHaveTitle('a')")).toEqual([undefined])
  })

  it('a hook\'s always does', () => {
    expect(runs("test.beforeEach(async ({ page }) => { await expect(page).toHaveTitle('a') })")).toEqual(['always'])
  })
})

describe('the comparison', () => {
  const key = (k: string, optional?: boolean) => ({ key: k, ...(optional ? { optional } : {}) })

  it('names what was left out and what was added, and nothing for a check made twice', () => {
    expect(compareChecks([key('1'), key('2'), key('3', true)], [key('1'), key('1'), key('9'), key('')]))
      .toEqual({ missing: [key('2')], added: [key('9'), key('')], changed: [] })
    expect(compareChecks([key('1'), key('3', true)], [key('1'), key('3')])).toEqual({ missing: [], added: [], changed: [] })
    expect(compareChecks([], [])).toEqual({ missing: [], added: [], changed: [] })
  })

  it('has one wording, which each of the four prompts that state it holds', () => {
    expect(KEPT_CHECKS_RULE).toMatch(/exactly what that test checks, as strictly, and nothing else/)
    const application = path.resolve(import.meta.dirname, '../..')
    const sources = fs.readdirSync(application, { recursive: true, encoding: 'utf8' })
      .filter(f => f.endsWith('.ts') && !f.includes('__tests__'))
      .map(f => ({ file: f.replaceAll('\\', '/'), text: fs.readFileSync(path.join(application, f), 'utf8') }))
    for (const prompt of ['agents/prompts/planner.ts', 'agents/prompts/generator.ts', 'agents/prompts/healer.ts', 'candidateProposer/proposerPrompt.ts']) {
      expect(sources.find(s => s.file === prompt)!.text).toContain('KEPT_CHECKS_RULE')
    }
    // A second wording of it, in code a model or a person is shown.
    const second = /(?:don't|do not|never) (?:drop|merge|loosen)[^.\n]{0,20} check|(?:don't|do not) add a check|Keeps? every check\b|must (?:carry over|stay a check)|fewer checks than/
    const inStrings = (text: string) => text.split('\n').filter(line => !/^\s*(?:\*|\/\/|\/\*)/.test(line) && second.test(line))
    expect(sources.filter(s => inStrings(s.text).length > 0).map(s => s.file)).toEqual(['scriptProcessing/keptChecks.ts'])
  })
})
