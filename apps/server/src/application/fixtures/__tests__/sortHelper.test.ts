/**
 * The `tests/sorting.ts` helper generated specs import for a sort check.
 * Tested as emitted: `SORT_HELPER_SOURCE` is written to a file beside
 * `NUMBER_HELPER_SOURCE` as `numbers.ts`, which it imports from, and then
 * imported, so a fault in the escaping of either template literal shows up
 * here and not in a customer's run. The real page and Playwright's own
 * steps are checked in sortHelper.realRun.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NUMBER_HELPER_SOURCE, SORT_HELPER_SOURCE } from '../runtime.js'

/** Playwright's test, reduced to what the helpers' steps use, as in
 * numberHelper.test.ts. */
const playwright = vi.hoisted(() => ({
  inTest: false,
  steps: [] as Array<{ title: string; failure?: unknown }>,
}))
vi.mock('@playwright/test', () => ({
  test: {
    info: () => {
      if (!playwright.inTest) throw new Error('test.info() can only be called while test is running')
      return {}
    },
    step: async (title: string, body: () => Promise<void>) => {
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
const generatedDir = path.join(here, '__generated_sort_helper')

type Options = { by: 'date' | 'number' | 'text'; direction: 'ascending' | 'descending'; blanks?: 'first' | 'last'; dayFirst?: boolean; text?: 'plain' | 'natural'; timeout?: number }
let helper: {
  isBlank(text: string): boolean
  dateValue(text: string, dayFirst?: boolean): number | undefined
  orderProblem(cells: string[], opts: Options): string | undefined
  expectSorted(cells: unknown, opts: Options): Promise<void>
}

beforeAll(async () => {
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(path.join(generatedDir, 'numbers.ts'), NUMBER_HELPER_SOURCE, 'utf-8')
  fs.writeFileSync(path.join(generatedDir, 'sorting.ts'), SORT_HELPER_SOURCE, 'utf-8')
  helper = await import(pathToFileURL(path.join(generatedDir, 'sorting.ts')).href)
})

afterAll(() => {
  fs.rmSync(generatedDir, { recursive: true, force: true })
})

beforeEach(() => {
  playwright.inTest = false
  playwright.steps = []
})

/** Enough of a Locator for `expectSorted`: each read gives the next list,
 * then keeps giving the last. */
function cellsShowing(...reads: string[][]) {
  let i = 0
  return { allInnerTexts: async () => reads[Math.min(i++, reads.length - 1)] }
}

describe('dateValue', () => {
  it('keeps a year as written, so year 202 comes before year 1920', () => {
    const y202 = helper.dateValue('Mar 1, 202')!
    const y1920 = helper.dateValue('Jan 3, 1920')!
    const y2026 = helper.dateValue('Jan 3, 2026')!
    expect(y202).toBeLessThan(y1920)
    expect(y1920).toBeLessThan(y2026)
  })

  it('reads the common ways a date is written as the same day', () => {
    const day = helper.dateValue('2026-03-04')
    expect(helper.dateValue('Mar 4, 2026')).toBe(day)
    expect(helper.dateValue('4 March 2026')).toBe(day)
    expect(helper.dateValue('2026 Mar 4')).toBe(day)
    expect(helper.dateValue('3/4/2026')).toBe(day)
    expect(helper.dateValue('4/3/2026', true)).toBe(day)
    expect(helper.dateValue('04.03.2026', true)).toBe(day)
    expect(helper.dateValue('2026/03/04')).toBe(day)
  })

  it('orders times within a day', () => {
    expect(helper.dateValue('Mar 4, 2026 9:15 AM')!).toBeLessThan(helper.dateValue('Mar 4, 2026 2:05 PM')!)
    expect(helper.dateValue('2026-03-04T14:05:00Z')).toBe(helper.dateValue('Mar 4, 2026 2:05 PM'))
  })

  it('reads a timestamp with its own offset as a point in time', () => {
    // 10:00 at +02:00 is 08:00 UTC, before 09:00 UTC.
    expect(helper.dateValue('2026-03-04T10:00+02:00')!).toBeLessThan(helper.dateValue('2026-03-04T09:00:00Z')!)
    expect(helper.dateValue('2026-03-04T05:30:00-05:00')).toBe(helper.dateValue('2026-03-04T10:30:00Z'))
    expect(helper.dateValue('2026-03-04T23:30-01:00')).toBe(helper.dateValue('2026-03-05T00:30Z'))
    expect(helper.orderProblem(['2026-03-04T10:00+02:00', '2026-03-04T09:00:00Z'], { by: 'date', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(['2026-03-04T09:00:00Z', '2026-03-04T10:00+02:00'], { by: 'date', direction: 'ascending' })).toMatch(/^Rows 1 and 2/)
    // A year-202 date keeps its own reading.
    expect(helper.dateValue('Mar 1, 202')!).toBeLessThan(helper.dateValue('2026-03-04T09:00:00Z')!)
  })

  it('reads nothing that is not a date', () => {
    expect(helper.dateValue('Lamp')).toBeUndefined()
    expect(helper.dateValue('13/40/2026')).toBeUndefined()
    expect(helper.dateValue('12')).toBeUndefined()
  })
})

describe('orderProblem', () => {
  it('passes dates in order, and names the two rows of a date out of order', () => {
    expect(helper.orderProblem(['Mar 2, 2026', 'Jan 3, 2026', 'Mar 1, 202'], { by: 'date', direction: 'descending' })).toBeUndefined()
    const problem = helper.orderProblem(['Mar 2, 2026', 'Mar 1, 202', 'Jan 3, 1920'], { by: 'date', direction: 'descending' })
    expect(problem).toBe(
      'Rows 2 and 3 are out of descending date order: "Mar 1, 202" comes before "Jan 3, 1920". Values read: "Mar 2, 2026", "Mar 1, 202", "Jan 3, 1920"',
    )
  })

  it('orders amounts as numbers, not as text', () => {
    // As text, "$10.00" would come before "$9.50".
    expect(helper.orderProblem(['-$5.00', '$9.50', '$10.00', '$1,234.50'], { by: 'number', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(['$10.00', '$9.50'], { by: 'number', direction: 'ascending' })).toMatch(/^Rows 1 and 2 are out of ascending number order/)
  })

  it('orders text letter by letter unless asked for natural order, ignoring capitals and accents', () => {
    expect(helper.orderProblem(['apple', 'Banana', 'cherry'], { by: 'text', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(['Éclair', 'eel'], { by: 'text', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(['cherry', 'apple'], { by: 'text', direction: 'ascending' })).toMatch(/^Rows 1 and 2/)
    // Plain: "Item 10" comes before "Item 2", letter by letter.
    expect(helper.orderProblem(['Item 10', 'Item 2'], { by: 'text', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(['Item 2', 'Item 10'], { by: 'text', direction: 'ascending' })).toMatch(/^Rows 1 and 2 are out of ascending text order/)
    // Natural: its numbers read as numbers.
    expect(helper.orderProblem(['Item 2', 'Item 10'], { by: 'text', direction: 'ascending', text: 'natural' })).toBeUndefined()
    expect(helper.orderProblem(['Item 10', 'Item 2'], { by: 'text', direction: 'ascending', text: 'natural' })).toMatch(/^Rows 1 and 2 are out of ascending natural text order/)
  })

  it('fails a column sorted neither way, with one order for every pair', () => {
    // Each pair alone is in order one way or the other; the column is not.
    const cells = ['Item 2', 'Item 10', 'Item 2']
    expect(helper.orderProblem(cells, { by: 'text', direction: 'ascending' })).toMatch(/^Rows 1 and 2/)
    expect(helper.orderProblem(cells, { by: 'text', direction: 'ascending', text: 'natural' })).toMatch(/^Rows 2 and 3/)
  })

  it('cuts a long cell short in the message', () => {
    const long = 'x'.repeat(500)
    const problem = helper.orderProblem([long, 'a'], { by: 'text', direction: 'ascending' })!
    expect(problem).toContain('"' + 'x'.repeat(80) + '\u2026"')
    expect(problem).not.toContain('x'.repeat(81))
  })

  it('keeps blank cells at the end asked for, or at either end when none is asked for', () => {
    const cells = ['', '—', '$1.00', '$2.00']
    expect(helper.orderProblem(cells, { by: 'number', direction: 'ascending' })).toBeUndefined()
    expect(helper.orderProblem(cells, { by: 'number', direction: 'ascending', blanks: 'first' })).toBeUndefined()
    expect(helper.orderProblem(cells, { by: 'number', direction: 'ascending', blanks: 'last' })).toMatch(/^Row 1 is blank, but blank cells should come last/)
    expect(helper.orderProblem(['$1.00', '', '$2.00'], { by: 'number', direction: 'ascending' })).toMatch(/^Row 2 is blank, but blank cells should all be at one end/)
  })

  it('says which cell is not a date or a number', () => {
    expect(helper.orderProblem(['Mar 1, 2026', 'Lamp'], { by: 'date', direction: 'ascending' })).toBe(
      'Row 2 shows "Lamp", which is not a date this check can read.',
    )
    expect(helper.orderProblem(['1', '2 of 3'], { by: 'number', direction: 'ascending' })).toBe('Row 2 shows "2 of 3", which is not one number.')
  })

  it('refuses a list too short to have an order', () => {
    expect(helper.orderProblem([], { by: 'text', direction: 'ascending' })).toMatch(/^Found 0 filled cells to check/)
    expect(helper.orderProblem(['a', ''], { by: 'text', direction: 'ascending' })).toMatch(/^Found 1 filled cell to check/)
  })
})

describe('expectSorted', () => {
  it('reads again until the page has sorted, then says so in a step', async () => {
    playwright.inTest = true
    const cells = cellsShowing(['b', 'a'], ['b', 'a'], ['a', 'b'])
    await helper.expectSorted(cells, { by: 'text', direction: 'ascending', timeout: 3000 })
    expect(playwright.steps).toEqual([{ title: 'Sort check passed: 2 cells in ascending text order' }])
  })

  it('fails only once the time is up, naming the rows, in its error and its step', async () => {
    playwright.inTest = true
    const cells = cellsShowing(['Mar 2, 2026', 'Mar 1, 202', 'Jan 3, 1920'])
    const started = Date.now()
    const failed = helper.expectSorted(cells, { by: 'date', direction: 'descending', timeout: 600 })
    await expect(failed).rejects.toThrow('Rows 2 and 3 are out of descending date order: "Mar 1, 202" comes before "Jan 3, 1920".')
    expect(Date.now() - started).toBeGreaterThanOrEqual(600)
    expect(playwright.steps).toHaveLength(1)
    expect(playwright.steps[0]!.title).toMatch(/^Sort check failed: Rows 2 and 3/)
  })

  it('reports the rows out of order even when the last read is cut off', async () => {
    // Out of order first, then every read fails, as one cut off at the
    // deadline does.
    let reads = 0
    const cells = { allInnerTexts: async () => {
      if (reads++ === 0) return ['b', 'a']
      throw new Error('Timed out reading the cells to check their order.')
    } }
    await expect(helper.expectSorted(cells, { by: 'text', direction: 'ascending', timeout: 400 })).rejects.toThrow('Rows 1 and 2 are out of ascending text order')
  })

  it('never reads again past a short timeout, and reports the last bad order', async () => {
    // Sorted only on the second read, which would come 250ms in.
    const cells = cellsShowing(['b', 'a'], ['a', 'b'])
    const started = Date.now()
    await expect(helper.expectSorted(cells, { by: 'text', direction: 'ascending', timeout: 50 })).rejects.toThrow('Rows 1 and 2 are out of ascending text order')
    expect(Date.now() - started).toBeLessThan(200)
  })

  it('reports a read that keeps failing with its own message', async () => {
    const cells = { allInnerTexts: async () => { throw new Error('locator.allInnerTexts: Target page has been closed') } }
    await expect(helper.expectSorted(cells, { by: 'text', direction: 'ascending', timeout: 300 })).rejects.toThrow('Target page has been closed')
  })
})
