/**
 * What a heal of a generated test may and may not do to its checks
 * (`healChecksLost`): pairs one to one within a step occurrence, allows
 * value, text and wait changes and added checks, refuses the rest.
 */
import { describe, expect, it } from 'vitest'
import { healChecksLost } from '../keptChecks.js'

const step = (title: string, body: string) => `  await test.step('${title}', async () => {\n    ${body}\n  })`
const script = (...steps: string[]) => `import { test, expect } from '@playwright/test'\n\ntest('t', async ({ page }) => {\n${steps.join('\n')}\n})\n`
const empty = "await expect(page.getByText('No Records Found')).toContainText('No Records Found')"
const search = (body: string) => script(step('Search for the employee', "await page.getByRole('button', { name: 'Search' }).click()"), step('The results show', body))
const lost = (from: string, to: string) => healChecksLost(search(from), search(to))

describe('a heal of a generated test', () => {
  it.each([
    ['a narrower matcher', empty, "await expect(page.getByText('No Records Found')).toBeVisible()"],
    ['a turned-around check', empty, "await expect(page.getByText('No Records Found')).not.toContainText('No Records Found')"],
    ['found by structure now', empty, "await expect(page.locator('span').first()).toContainText('No Records Found')"],
    ['under a condition', empty, `if (await page.isVisible('x')) ${empty}`],
    ['in a loop that may go over nothing', empty, `for (const r of rows) ${empty}`],
    ['its failure caught', empty, `try { ${empty} } catch {}`],
    ['made soft', empty, empty.replace('expect(', 'expect.soft(')],
    ['taken away', empty, "await page.waitForTimeout(1)"],
    ['a locator option changed', "await expect(page.getByText('Saved', { exact: true })).toBeVisible()", "await expect(page.getByText('Saved', { exact: false })).toBeVisible()"],
    ['a has filter turned to hasNot', "await expect(page.locator('tr', { has: page.getByText('Jo') })).toHaveCount(1)", "await expect(page.locator('tr', { hasNot: page.getByText('Jo') })).toHaveCount(1)"],
    ['a matcher option changed', "await expect(page.getByRole('status')).toHaveText('Saved', { ignoreCase: false })", "await expect(page.getByRole('status')).toHaveText('Saved', { ignoreCase: true })"],
  ])('refuses %s', (_, from, to) => {
    expect(lost(from, to)).toHaveLength(1)
  })

  it('refuses a check moved out of its step', () => {
    const before = search(empty)
    const after = script(step('Search for the employee', "await page.getByRole('button', { name: 'Search' }).click()"), step('The results show', 'await page.waitForTimeout(1)')).replace('\n})\n', `\n  ${empty}\n})\n`)
    expect(healChecksLost(before, after)).toHaveLength(1)
  })

  it.each([
    ['a changed expected value', "await expect(page.getByLabel('Status')).toHaveValue('Everything')", "await expect(page.getByLabel('Status')).toHaveValue('ALL')"],
    ['a changed found-by text', "await expect(page.getByText('Saved')).toBeVisible()", "await expect(page.getByText('Saved!')).toBeVisible()"],
    ['a made-up matcher made real', "await expect(page.getByRole('row')).toHaveCountGreaterThan(1)", "await expect(page.getByRole('row')).toHaveCount(2)"],
    ['a broken wait made an assertion wait', "await page.waitForSelector('#old')", "await expect(page.getByText('Loaded')).toBeVisible()"],
    ['a changed timeout', "await expect(page.getByText('Saved')).toBeVisible()", "await expect(page.getByText('Saved')).toBeVisible({ timeout: 9000 })"],
    ['a changed toEqual object', "expect(await read()).toEqual({ a: 1 })", "expect(await read()).toEqual({ a: 2 })"],
  ])('accepts %s', (_, from, to) => {
    expect(lost(from, to)).toEqual([])
  })

  it.each([
    ['before', (c: string) => `await expect(page.getByText('Added')).toBeVisible()\n    ${c}`],
    ['between', (c: string) => `${c}\n    await expect(page.getByText('Added')).toBeVisible()\n    await expect(page.getByRole('row')).toHaveCount(3)`],
    ['after', (c: string) => `${c}\n    await expect(page.getByText('Added')).toBeVisible()`],
  ])('accepts a check inserted %s the existing ones', (where, insert) => {
    const before = where === 'between' ? `${empty}\n    await expect(page.getByRole('row')).toHaveCount(3)` : empty
    expect(lost(before, insert(empty))).toEqual([])
  })

  it('refuses one of two same-matcher checks taken away while another is added', () => {
    const two = "await expect(page.getByRole('cell').nth(0)).toHaveText('A')\n    await expect(page.getByRole('cell').nth(1)).toHaveText('B')"
    const swapped = "await expect(page.getByRole('cell').nth(0)).toHaveText('A')\n    await expect(page.getByText('C')).toBeVisible()"
    expect(lost(two, swapped)).toHaveLength(1)
  })

  it('pairs within each occurrence of a repeated step title', () => {
    const twice = (a: string, b: string) => script(step('Check the list', a), step('Check the list', b))
    const a = "await expect(page.getByText('One')).toBeVisible()"
    const b = "await expect(page.getByText('Two')).toBeVisible()"
    expect(healChecksLost(twice(a, b), twice(a, "await page.waitForTimeout(1)"))).toHaveLength(1)
  })
})

describe("Playwright's matchers", () => {
  it('holds every web-first and value matcher, and the URL checks pick only real ones', async () => {
    const { isPlaywrightMatcher, OTHER_MATCHERS } = await import('../parsedCode.js')
    const { TEXT_MATCHERS } = await import('../urlChecks.js')
    expect(isPlaywrightMatcher('toBeVisible')).toBe(true)
    expect(isPlaywrightMatcher('toEqual')).toBe(true)
    expect(isPlaywrightMatcher('toHaveCountGreaterThan')).toBe(false)
    for (const m of TEXT_MATCHERS) expect(OTHER_MATCHERS.has(m), m).toBe(true)
  })
})
