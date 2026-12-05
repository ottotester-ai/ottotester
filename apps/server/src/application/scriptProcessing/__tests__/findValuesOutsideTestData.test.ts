/**
 * The detections behind the typed-value rewrite and the writer's one retry:
 * values typed as fixed text (`findTypedLiterals`), records picked by a
 * name outside the plan and Test Data (`findUnplannedNamePicks`), and the
 * two together (`findValuesOutsideTestData`).
 */
import { describe, it, expect } from 'vitest'
import {
  findTypedLiterals,
  findUnplannedNamePicks,
  findValuesOutsideTestData,
} from '@server/application/scriptProcessing/validation.js'

describe('findTypedLiterals', () => {
  it('finds the value each typing call types, and nothing in comments or strings', () => {
    const code = `
// await page.fill('#x', 'commented')
const note = "page.fill('#y', 'in a string')"
await page.fill('#a', 'one')
await page.getByLabel('B').fill("two", { timeout: 1 })
await page.getByLabel('C').type(\`three\`)
await box.pressSequentially('four')
await page.selectOption('#d', { label: 'five' })
await page.getByLabel('E').selectOption({ value: 'six', index: 1 })
await page.getByLabel('F').selectOption(['seven', { label: 'eight' }])
`
    expect(findTypedLiterals(code).map(l => [l.value, l.form, l.selector])).toEqual([
      ['one', 'whole', '#a'],
      ['two', 'whole', undefined],
      ['three', 'whole', undefined],
      ['four', 'whole', undefined],
      ['five', 'option', '#d'],
      ['six', 'option', undefined],
      ['seven', 'listItem', undefined],
      ['eight', 'listItem', undefined],
    ])
  })

  it('skips a value that is built, not written out', () => {
    const code = `
await page.getByLabel('A').fill(\`u-\${id}\`)
await page.getByLabel('B').fill(data.name)
await page.getByLabel('C').fill(process.env.X!)
await page.getByLabel('D').fill('a' + b)
`
    expect(findTypedLiterals(code)).toEqual([])
  })
})

describe('findUnplannedNamePicks', () => {
  const code = `
await page.getByRole('row', { name: 'Pat Kim 2021' }).click()
await page.getByRole('option', { name: 'United States' }).click()
await page.getByRole('cell', { name: 'Ann Lee' }).click()
await page.getByRole('button', { name: 'Reject' }).click()
await page.getByRole('row').filter({ hasText: 'Lee Wu' }).click()
await page.getByRole('listitem', { name: /Regex/ }).click()
`
  it('finds a record picked by a name outside the plan and Test Data', () => {
    const plan = 'Select United States as the country. Click Reject on the first request.'
    expect(findUnplannedNamePicks(code, plan, ['ann lee'])).toEqual([
      { value: 'Pat Kim 2021', how: "getByRole('row')" },
      { value: 'Lee Wu', how: 'filter({ hasText })' },
    ])
  })

  it('counts a name the plan names only as whole words', () => {
    const plan = 'Open the request for Pat Kim 20210 and Lee Wu.'
    expect(findUnplannedNamePicks(code, plan, ['Ann Lee']).map(p => p.value)).toEqual(['Pat Kim 2021', 'United States'])
  })

  it('finds a part of a Test Data value even when the plan names it: the day of a date', () => {
    // A generated spec from a real run: the plan names the whole date, the
    // Test Data holds it, and the spec clicks the day as fixed text, which
    // breaks once the date or the month the calendar opens on changes.
    const spec = `
await page.getByRole('combobox', { name: 'Dropdown (select)' }).selectOption(data.selectOption)
await expect(page.getByRole('option', { name: 'Two' })).toBeSelected()
await page.getByRole('textbox', { name: 'Date picker' }).click()
await expect(page.getByRole('cell', { name: '20', exact: true })).toBeVisible()
await page.getByRole('cell', { name: '20', exact: true }).click()
await expect(page.getByRole('textbox', { name: 'Date picker' })).toHaveValue(data.dateValue)
`
    const plan = 'Select option Two in the Dropdown (select) control. Choose November 20, 2026 from the date picker calendar.'
    expect(findUnplannedNamePicks(spec, plan, ['Two', '11/20/2026'])).toEqual([
      { value: '20', how: "getByRole('cell')", partOf: '11/20/2026' },
    ])
  })
})

describe('findValuesOutsideTestData', () => {
  it("names what the test still types and picks, but not sign-in values, empty values or a hook's picks and typing", () => {
    const code = `test.afterEach(async ({ page }) => {
  await page.getByLabel('Search').fill('in the hook')
  await page.getByRole('row', { name: 'Hook Row' }).click()
  await page.getByRole('row').filter({ hasText: 'Hook Text' }).click()
})
test('t', async ({ page }) => {
  const data = await readData('tc-1')
  await page.getByLabel('Tags').selectOption(['red'])
  await page.getByLabel('Password').fill('hunter22')
  await page.getByLabel('Search').fill('')
  await page.getByRole('row', { name: 'Pat Kim' }).click()
})
`
    expect(findValuesOutsideTestData(code, { planText: '', knownValues: [], secretValues: ['hunter22'] })).toEqual([
      { value: 'red', how: 'typed' },
      { value: 'Pat Kim', how: "getByRole('row')" },
    ])
  })
})
