/**
 * The spec contract counts each test's own checks, counts soft checks, holds
 * soft checks to the script set's rules, and refuses a skip in a generated
 * script. Through `evaluateSpecContract`, the verdict the generator's
 * attempt loop and its save both ask.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluateSpecContract } from '../validation.js'
import { keptTestOfProposed } from '../keptChecks.js'

let dir = ''
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }) })
const ACT = "await page.getByRole('button', { name: 'Search' }).click()"
const CHECK = "await expect(page.getByRole('table')).toBeVisible()"
const file = (body: string) => `import { test, expect } from '@playwright/test'\n\n${body}\n`
const t = (title: string, ...lines: string[]) => `test(${title}, async ({ page }) => {\n  ${[ACT, ...lines].join('\n  ')}\n})`
function contract(code: string, opts: Parameters<typeof evaluateSpecContract>[1] = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'per-test-'))
  const p = path.join(dir, 'a.spec.ts')
  fs.writeFileSync(p, code)
  return evaluateSpecContract(p, opts)
}
const errorOf = (r: ReturnType<typeof contract>) => (r.ok ? '' : r.error)

describe('checks per test', () => {
  it('refuses a file where only one of two tests has a check, naming the other', () => {
    const r = contract(file(`${t("'checks'", CHECK)}\n${t("'checks nothing'")}`))
    expect(r.ok).toBe(false)
    expect(errorOf(r)).toContain('has a test that makes no check of its own: "checks nothing"')
  })

  it('counts a check in an awaited test.step in the body', () => {
    expect(contract(file(t("'stepped'", `await test.step('look', async () => { ${CHECK} })`))).ok).toBe(true)
  })

  it.each([
    ['in its title', `test('expect(value) is fine', async ({ page }) => {\n  ${ACT}\n})\ntest('other', async ({ page }) => {\n  ${ACT}\n  ${CHECK}\n})`],
    ['in a comment', `${t("'commented'", '// expect(value).toBe(1)')}\n${t("'other'", CHECK)}`],
    ['in a string', `${t("'stringed'", "const note = 'expect(value)'")}\n${t("'other'", CHECK)}`],
    ['in a beforeEach', `test.beforeEach(async ({ page }) => { ${CHECK} })\n${t("'hooked'")}`],
  ])("refuses a test whose only 'check' is %s", (_, body) => {
    expect(contract(file(body)).ok).toBe(false)
  })

  it('holds a test with a title that is not a plain string to the same rule, found by its place', () => {
    const r = contract(file(`const name = 'dynamic'\n${t('name')}\n${t('`with ${name}`')}\n${t("'ok'", CHECK)}`))
    expect(errorOf(r)).toContain('the test at line 4')
    expect(errorOf(r)).toContain('the test at line 7')
  })

  it.each([
    ['expectNumber', "await expectNumber(async () => 3, 'equals', 3)"],
    ['an expectUrl comparison', "await expectUrl(page, { matches: /\\/pim/ })"],
  ])('passes a test checked only by %s', (_, check) => {
    const r = contract(file(t("'counted'", check)))
    expect(r.ok ? '' : r.error).toBe('')
  })

  it('refuses a test whose only call is an expectUrl that compares nothing, when another test has a check', () => {
    const r = contract(file(`${t("'real'", CHECK)}\n${t("'empty url'", 'await expectUrl(page, {})')}`))
    expect(errorOf(r)).toContain('has a test that makes no check of its own: "empty url"')
  })

  it('counts expect.poll, in a test and in a file with nothing else', () => {
    const POLL = "await expect.poll(async () => (await page.getByRole('row').count())).toBe(3)"
    expect(contract(file(`${t("'polled'", POLL)}\n${t("'other'", CHECK)}`)).ok).toBe(true)
    expect(contract(file(t("'only polled'", POLL))).ok).toBe(true)
  })

  it('keeps a kept test exempt from the minimum', () => {
    const kept = keptTestOfProposed({ name: 'Kept', steps: [{ expect: [{ description: 'It runs' }] }] })
    const r = contract(file(`test('Kept', async ({ page }) => {\n  ${ACT}\n  await test.step('It runs', async () => { ${ACT} })\n})`), { kept: { test: kept, runsSignedIn: () => false } })
    expect(errorOf(r)).not.toContain('makes no check of its own')
  })
})

describe('soft checks', () => {
  it('passes a test whose only check is a real soft check', () => {
    expect(contract(file(t("'soft'", "await expect.soft(page.getByRole('table')).toBeVisible()"))).ok).toBe(true)
  })
  it('refuses a soft expect with no matcher, as an expect with no matcher', () => {
    const r = contract(file(t("'soft empty'", "await expect.soft(page.getByRole('table'))")))
    expect(r.ok ? '' : r.summary).toContain('a check that checks nothing')
  })
  it('refuses a soft check of the page body, as a whole-page check', () => {
    const r = contract(file(t("'soft body'", "await expect.soft(page.locator('body')).toBeVisible()")))
    expect(r.ok ? '' : r.summary).toContain('a check passes on any page')
  })
})

describe('skips in a generated script', () => {
  it.each([
    ['test.skip()', "test.skip(true, 'not ready')"],
    ['test.fixme()', 'test.fixme()'],
    ['test.fail()', 'test.fail()'],
    ['testInfo.skip()', 'testInfo.skip()'],
    ['test.info().skip()', 'test.info().skip()'],
    ['a step skip', "await test.step.skip('later', async () => {})"],
  ])('refuses %s with the skip reason', (_, line) => {
    const r = contract(file(t("'skips'", CHECK, line)))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.summary).toContain('it skips a test or a step')
  })
  it('refuses a suite skip', () => {
    const r = contract(file(`test.describe.skip('suite', () => {\n${t("'inside'", CHECK)}\n})`))
    expect(r.ok ? '' : r.summary).toContain('it skips a test or a step')
  })
  it("leaves the words in a string or a comment, and page.skip(), alone", () => {
    expect(contract(file(t("'fine'", CHECK, "const note = 'test.skip()'", '// test.skip()', 'await page.skip?.()'))).ok).toBe(true)
  })
  it("leaves a kept test's skip to its own checks rule", () => {
    const kept = keptTestOfProposed({ name: 'Kept', steps: [{ expect: [{ description: 'It runs' }] }] })
    const r = contract(file(`test('Kept', async ({ page }) => {\n  ${ACT}\n  test.skip(true, 'team')\n  await test.step('It runs', async () => { ${ACT} })\n})`), { kept: { test: kept, runsSignedIn: () => false } })
    expect(r.ok ? '' : r.summary).not.toContain('it skips a test or a step')
  })
})
