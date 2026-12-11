/**
 * The `tests/numbers.ts` helper generated specs import for the plan's
 * number checks. Tested as emitted: `NUMBER_HELPER_SOURCE` is written to
 * a file and imported, as the TOTP helper's test does, so a fault in the
 * escaping of the template literal shows up here and not in a customer's
 * run.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NUMBER_HELPER_SOURCE } from '../runtime.js'

/** Playwright's test, reduced to what the helper's steps use. Outside a
 * test, info() throws as the real one does, so by default the helper
 * adds no steps. Steps are recorded by title, with the failure if any.
 * stepBroken makes adding a step fail before its body runs. Where the
 * real steps land is checked against real Playwright in
 * numberHelper.realRun.test.ts. */
const playwright = vi.hoisted(() => ({
  inTest: false,
  stepBroken: false,
  steps: [] as Array<{ title: string; failure?: unknown }>,
}))
vi.mock('@playwright/test', () => ({
  test: {
    info: () => {
      if (!playwright.inTest) throw new Error('test.info() can only be called while test is running')
      return {}
    },
    step: async (title: string, body: () => Promise<void>) => {
      if (playwright.stepBroken) throw new Error('could not add the step')
      try {
        await body()
        playwright.steps.push({ title })
      } catch (failure) {
        playwright.steps.push({ title, failure })
        throw failure
      }
    },
  },
}))

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_number_helper.ts')

type Op = 'greater_than' | 'less_than' | 'equals' | 'not_equals'
let helper: {
  numbersIn(text: string): number[]
  readNumber(target: unknown, measure: 'shown' | 'elements', opts?: { pick?: 'first' | 'last' }): Promise<number>
  savedNumbers(): { save(name: string, value: number): void; get(name: string): number }
  expectNumber(read: () => Promise<number>, op: Op, expected: number, opts?: { timeout?: number; label?: string }): Promise<void>
}

beforeAll(async () => {
  fs.writeFileSync(generatedPath, NUMBER_HELPER_SOURCE, 'utf-8')
  helper = await import(pathToFileURL(generatedPath).href)
})

afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
})

/** Enough of a Playwright Locator for `readNumber`. */
function locatorShowing(text: string, count = 1) {
  return {
    evaluateAll: async () => count,
    first: () => ({ waitFor: async () => undefined, innerText: async () => text }),
  }
}

describe('numbersIn', () => {
  it('reads a number with thousands commas as one number', () => {
    expect(helper.numbersIn('1,234 results')).toEqual([1234])
  })

  it('reads the minus sign \u2212 as a minus', () => {
    expect(helper.numbersIn('Balance: \u2212500')).toEqual([-500])
  })

  it('reads a range as two numbers, not a negative one', () => {
    expect(helper.numbersIn('Showing 1-25 of 1,234')).toEqual([1, 25, 1234])
  })

  it('keeps a leading minus sign and a decimal part, and skips digits inside words', () => {
    expect(helper.numbersIn('Balance: -12.50 on plan A10 v2')).toEqual([-12.5])
  })
})

describe('readNumber', () => {
  it('counts again until a loading list stops growing', async () => {
    let n = 0
    const loading = { evaluateAll: async () => [0, 3, 3][Math.min(n++, 2)], first: () => ({}) }
    expect(await helper.readNumber(loading, 'elements')).toBe(3)
  })

  it('reads the number shown, or counts the elements', async () => {
    expect(await helper.readNumber(locatorShowing('1,234 results found'), 'shown')).toBe(1234)
    expect(await helper.readNumber(locatorShowing('ignored', 25), 'elements')).toBe(25)
  })

  it('fails in plain words when the page shows no number', async () => {
    await expect(helper.readNumber(locatorShowing('No results'), 'shown'))
      .rejects.toThrow('Expected a number here, but the page shows "No results".')
  })

  it('refuses to guess between several numbers unless told which', async () => {
    const paged = locatorShowing('Showing 1-25 of 1,234')
    await expect(helper.readNumber(paged, 'shown')).rejects.toThrow('shows more than one number')
    expect(await helper.readNumber(paged, 'shown', { pick: 'last' })).toBe(1234)
    expect(await helper.readNumber(paged, 'shown', { pick: 'first' })).toBe(1)
  })
})

describe('savedNumbers', () => {
  it('finds a saved number by name, ignoring capitals and spaces at either end', () => {
    const saved = helper.savedNumbers()
    saved.save('AND total', 812)
    expect(saved.get(' and TOTAL ')).toBe(812)
  })

  it('says which name was never saved', () => {
    expect(() => helper.savedNumbers().get('AND total'))
      .toThrow('No number was saved as "AND total" earlier in this test.')
  })
})

/** A reading that gives these values, or throws these errors, in turn,
 * then keeps giving the last one. */
const sequence = (...values: Array<number | Error>) => {
  let i = 0
  return async () => {
    const v = values[Math.min(i++, values.length - 1)]
    if (v instanceof Error) throw v
    return v
  }
}

describe('expectNumber', () => {
  it('passes once the number settles, reading again until then', async () => {
    await expect(helper.expectNumber(sequence(5, 5, 7), 'greater_than', 6, { timeout: 2000 })).resolves.toBeUndefined()
  })

  it('reads again when the number is not on the page yet', async () => {
    await expect(helper.expectNumber(sequence(new Error('not yet'), 9), 'equals', 9, { timeout: 2000 }))
      .resolves.toBeUndefined()
  })

  it('fails with both numbers in words when the comparison never holds', async () => {
    await expect(helper.expectNumber(sequence(812), 'greater_than', 812, { timeout: 300, label: 'the OR total' }))
      .rejects.toThrow('Expected the OR total to be more than 812, but it was 812.')
  })

  it('fails with the reading\'s own error when no number was ever read', async () => {
    await expect(helper.expectNumber(sequence(new Error('Expected a number here, but the page shows "".')), 'less_than', 3, { timeout: 300 }))
      .rejects.toThrow('Expected a number here')
  })

  it('ends at the deadline even when one reading never finishes', async () => {
    const never = () => new Promise<number>(() => undefined)
    const started = Date.now()
    await expect(helper.expectNumber(never, 'greater_than', 1, { timeout: 300, label: 'the OR total' }))
      .rejects.toThrow('Timed out reading the OR total.')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('compares each way', async () => {
    await expect(helper.expectNumber(sequence(2), 'less_than', 3, { timeout: 0 })).resolves.toBeUndefined()
    await expect(helper.expectNumber(sequence(2), 'not_equals', 3, { timeout: 0 })).resolves.toBeUndefined()
    await expect(helper.expectNumber(sequence(2), 'equals', 3, { timeout: 0 }))
      .rejects.toThrow('Expected the number to equal 3, but it was 2.')
  })
})

describe('steps in the report and trace', () => {
  beforeEach(() => {
    playwright.inTest = true
    playwright.steps.length = 0
  })
  afterEach(() => {
    playwright.inTest = false
    playwright.stepBroken = false
  })
  const titles = () => playwright.steps.map(s => s.title)

  it('names a saved number and its value, with every decimal digit', async () => {
    const saved = helper.savedNumbers()
    saved.save(' implicit OR total ', 4945562)
    saved.save('ratio', 1.23456)
    // save is called without await, and its steps end a moment later.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(titles()).toEqual(['Saved "implicit OR total": 4,945,562', 'Saved "ratio": 1.23456'])
  })

  it('writes very small and very large numbers out in full, never rounded', async () => {
    const saved = helper.savedNumbers()
    for (const [name, value] of [
      ['tiny', 1e-21], ['minus tiny', -1e-21], ['small', 0.000012345678901234568],
      ['seven places', 1.234e-7], ['huge', 1.5e21], ['minus zero', -0], ['thousands', 1234.5],
    ] as const) saved.save(name, value)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(titles()).toEqual([
      'Saved "tiny": 0.000000000000000000001',
      'Saved "minus tiny": -0.000000000000000000001',
      'Saved "small": 0.000012345678901234568',
      'Saved "seven places": 0.0000001234',
      'Saved "huge": 1,500,000,000,000,000,000,000',
      'Saved "minus zero": 0',
      'Saved "thousands": 1,234.5',
    ])
    playwright.steps.length = 0
    await helper.expectNumber(async () => 1e-21, 'greater_than', 0, { timeout: 0 })
    expect(titles()).toEqual(['Number check passed: 0.000000000000000000001 is more than 0'])
  })

  it('writes every number so that, without its commas, it reads back as the same number', async () => {
    const values: number[] = []
    for (let exp = -30; exp <= 30; exp++) {
      for (const base of [1, 1.5, 2.718281828459045, 9.999999999999998, 123456789.123]) {
        values.push(base * 10 ** exp, -base * 10 ** exp)
      }
    }
    const saved = helper.savedNumbers()
    values.forEach((v, i) => saved.save('n' + i, v))
    await new Promise(resolve => setTimeout(resolve, 0))
    const misread = titles()
      .map((title, i) => ({ value: values[i], shown: title.slice(title.indexOf(': ') + 2) }))
      .filter(t => Number(t.shown.replace(/,/g, '')) !== t.value || /e/i.test(t.shown))
    expect(misread).toEqual([])
  })

  it('names each passed comparison with both numbers', async () => {
    await helper.expectNumber(async () => 4945562, 'equals', 4945562, { timeout: 0 })
    await helper.expectNumber(async () => 2, 'greater_than', 1, { timeout: 0 })
    await helper.expectNumber(async () => -12.5, 'less_than', 2, { timeout: 0 })
    await helper.expectNumber(async () => 3, 'not_equals', 2, { timeout: 0 })
    expect(titles()).toEqual([
      'Number check passed: 4,945,562 equals 4,945,562',
      'Number check passed: 2 is more than 1',
      'Number check passed: -12.5 is less than 2',
      'Number check passed: 3 does not equal 2',
    ])
  })

  it('adds one step for a comparison that passes only after reading again', async () => {
    await helper.expectNumber(sequence(5, 5, 7), 'greater_than', 6, { timeout: 2000 })
    expect(titles()).toEqual(['Number check passed: 7 is more than 6'])
  })

  it('marks a failed comparison as a failed step, and fails with the same error', async () => {
    const failing = helper.expectNumber(async () => 4945560, 'equals', 4945562, { timeout: 0 })
    await expect(failing).rejects.toThrow('Expected the number to equal 4945562, but it was 4945560.')
    expect(playwright.steps).toHaveLength(1)
    expect(playwright.steps[0].title)
      .toBe('Number check failed: Expected the number to equal 4945562, but it was 4945560.')
    expect(playwright.steps[0].failure).toBeInstanceOf(Error)
  })

  it('names the reading\'s own error when no number was ever read', async () => {
    const unread = helper.expectNumber(sequence(new Error('Expected a number here, but the page shows "No results".')), 'greater_than', 0, { timeout: 0 })
    await expect(unread).rejects.toThrow('Expected a number here')
    expect(titles()).toEqual(['Number check failed: Expected a number here, but the page shows "No results".'])
  })

  it('cuts a long failure title at 200 characters, and keeps the thrown error whole', async () => {
    const pageText = 'x'.repeat(300)
    const message = 'Expected a number here, but the page shows "' + pageText + '".'
    await expect(helper.expectNumber(sequence(new Error(message)), 'equals', 1, { timeout: 0 }))
      .rejects.toThrow(message)
    expect(titles()).toEqual(['Number check failed: ' + message.slice(0, 200) + '…'])
  })

  it('keeps a failure title of exactly 200 characters whole', async () => {
    const message = 'y'.repeat(200)
    await expect(helper.expectNumber(sequence(new Error(message)), 'equals', 1, { timeout: 0 })).rejects.toThrow(message)
    expect(titles()).toEqual(['Number check failed: ' + message])
  })

  it('saves the number, without failing or an unhandled error, when its step cannot be added', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      playwright.stepBroken = true
      const saved = helper.savedNumbers()
      expect(() => saved.save('AND total', 812)).not.toThrow()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(saved.get('AND total')).toBe(812)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('adds no steps outside a Playwright test', async () => {
    playwright.inTest = false
    helper.savedNumbers().save('AND total', 812)
    await helper.expectNumber(async () => 812, 'equals', 812, { timeout: 0 })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(playwright.steps).toEqual([])
  })
})
