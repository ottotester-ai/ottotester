/**
 * parameterizeTypedValues — a value a spec types as fixed text becomes a
 * Test Data field. Pins what it swaps, the field it names, and every case
 * it leaves alone, since a wrong swap changes what the test does.
 */
import { describe, it, expect } from 'vitest'
import { parameterizeTypedValues } from '@server/application/scriptProcessing/parameterizeTypedValues.js'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

/** A spec that reads its data, with `body` inside its test. */
const spec = (body: string) => `import { test, expect } from '@playwright/test'
import { readData } from './shared-set'
test('leave', async ({ page }) => {
  await page.goto('/leave')
  const data = await readData('tc-1')
${body}
})
`
const run = (code: string, extra: Partial<Parameters<typeof parameterizeTypedValues>[1]> = {}) =>
  parameterizeTypedValues(code, { testCaseId: 'tc-1', ...extra })

describe('parameterizeTypedValues', () => {
  it('gives an unplanned typed value a field named after its field, and swaps where the test picks it', () => {
    const out = run(spec(`  await page.getByPlaceholder('Type for hints...').fill('OrangeHRM Admin')
  await page.getByRole('option', { name: 'OrangeHRM Admin' }).click()
  await page.getByLabel('Days').fill('10')`))
    expect(out.added).toEqual([
      { key: 'typeForHints', value: 'OrangeHRM Admin', source: 'fill' },
      { key: 'days', value: '10', source: 'fill' },
    ])
    expect(out.code).toContain(".fill(data.typeForHints)")
    expect(out.code).toContain("{ name: data.typeForHints }")
    expect(out.code).toContain("getByLabel('Days').fill(data.days)")
    expect(out.swapped).toBe(3)
  })

  it('reads every call shape that types a value', () => {
    const out = run(spec(`  await page.fill('#from', '2020-01-01')
  await page.getByLabel('To').type('2030-12-31')
  await page.getByRole('textbox', { name: 'Note' }).pressSequentially('hello there')
  await page.getByLabel('Type').selectOption('Annual Leave')
  await page.getByLabel('Status').selectOption({ label: 'Pending' })
  await page.locator('#size').fill("Large", { timeout: 5000 })`))
    expect(out.code).toContain("page.fill('#from', data.from)")
    expect(out.code).toContain(".type(data.to)")
    expect(out.code).toContain(".pressSequentially(data.note)")
    expect(out.code).toContain(".selectOption(data.type)")
    expect(out.code).toContain(".selectOption({ label: data.status })")
    expect(out.code).toContain('.fill(data.size, { timeout: 5000 })')
    expect(out.added.map(f => f.key)).toEqual(['from', 'to', 'note', 'type', 'status', 'size'])
  })

  it('leaves a value built from the run, the environment, a date or data, an empty value, and a list', () => {
    const body = `  await page.getByLabel('Name').fill(\`user-\${runId}\`)
  await page.getByLabel('Token').fill(process.env.TOKEN!)
  await page.getByLabel('When').fill(new Date().toISOString())
  await page.getByLabel('Org').fill(data.organizationName)
  await page.getByLabel('Search').fill('')
  await page.getByLabel('Tags').selectOption(['red', 'blue'])
  await page.getByLabel('Pick').selectOption({ index: 2 })`
    const out = run(spec(body))
    expect(out.code).toBe(spec(body))
    expect(out.added).toEqual([])
  })

  it('reads a planned or Test Data field that holds the value, and adds nothing', () => {
    const planned: IPlannedDataField[] = [{ key: 'employeeName', value: 'Ann Lee', source: 'fill' }]
    const out = run(spec(`  await page.getByLabel('Employee').fill('Ann Lee')
  await page.getByLabel('Days').fill('3')`), { plannedDataFields: planned, testDataValues: { leaveDays: '3' } })
    expect(out.added).toEqual([])
    expect(out.code).toContain(".fill(data.employeeName)")
    expect(out.code).toContain(".fill(data.leaveDays)")
  })

  it('leaves a value two fields hold, since there is no telling which it meant', () => {
    const planned: IPlannedDataField[] = [
      { key: 'firstName', value: 'Test', source: 'fill' },
      { key: 'lastName', value: 'Test', source: 'fill' },
    ]
    const body = `  await page.getByLabel('Nickname').fill('Test')`
    const out = run(spec(body), { plannedDataFields: planned })
    expect(out.code).toBe(spec(body))
  })

  it('makes one field for a value typed into two fields', () => {
    const out = run(spec(`  await page.getByLabel('First name').fill('Sam')
  await page.getByLabel('Last name').fill('Sam')
  await expect(page.getByRole('heading')).toHaveText('Sam')`))
    expect(out.added).toEqual([{ key: 'firstName', value: 'Sam', source: 'fill' }])
    expect(out.code.match(/data\.firstName/g)).toHaveLength(3)
  })

  it('swaps the value in picks and checks, but never in a URL, a title, a comment or other text', () => {
    const out = run(spec(`  await test.step('Find Pat Kim', async () => {
    // search for Pat Kim
    await page.getByRole('searchbox').fill('Pat Kim')
    await page.getByText('Pat Kim').click()
    await page.locator('li', { hasText: 'Pat Kim' }).click()
    await page.getByRole('row').filter({ hasText: 'Pat Kim' }).click()
    await expect(page.getByLabel('Name')).toHaveValue('Pat Kim')
    await expect(page.getByRole('status')).toContainText('Pat Kim')
    await page.goto('/people/Pat Kim')
    await expect(page.getByTitle('Pat Kim')).toBeVisible()
  })`))
    expect(out.code).toContain("test.step('Find Pat Kim'")
    expect(out.code).toContain('// search for Pat Kim')
    expect(out.code).toContain("goto('/people/Pat Kim')")
    expect(out.code).toContain("getByTitle('Pat Kim')")
    expect(out.code).toContain('getByText(data.typedValue)')
    expect(out.code).toContain("{ hasText: data.typedValue }")
    expect(out.code).toContain('toHaveValue(data.typedValue)')
    expect(out.code).toContain('toContainText(data.typedValue)')
    expect(out.code.match(/data\.typedValue/g)).toHaveLength(6)
  })

  it('swaps a one-character value only where it is typed', () => {
    const out = run(spec(`  await page.getByLabel('Rooms').fill('2')
  await expect(page.getByRole('status')).toHaveText('2')`))
    expect(out.code).toContain('.fill(data.rooms)')
    expect(out.code).toContain("toHaveText('2')")
  })

  it('never makes a sign-in value a field', () => {
    const body = `  await page.getByLabel('Password').fill('hunter22')`
    const out = run(spec(body), { secretValues: ['hunter22'] })
    expect(out.code).toBe(spec(body))
  })

  it('adds the data read after the first goto at the top of the body', () => {
    const code = `import { test, expect } from '@playwright/test'
test('leave', async ({ page }) => {
  await page.goto('/leave');
  await test.step('Fill', async () => {
    await page.getByLabel('Days').fill('10')
  })
})
`
    const out = run(code)
    expect(out.code).toContain("await page.goto('/leave');\n  const data = await readData('tc-1')\n")
    expect(out.code).toContain('.fill(data.days)')
  })

  it('puts the read first in the body when the only goto is inside a step', () => {
    const code = `test('leave', async ({ page }) => {
  await test.step('Open', async () => {
    await page.goto('/leave')
    await page.getByLabel('Days').fill('10')
  })
})
`
    const out = run(code)
    expect(out.code.startsWith("test('leave', async ({ page }) => {\n  const data = await readData('tc-1')\n  await test.step")).toBe(true)
  })

  it('leaves a file with two tests and no read alone', () => {
    const code = `test('a', async ({ page }) => {
  await page.getByLabel('Days').fill('10')
})
test('b', async ({ page }) => {
  await page.getByLabel('Days').fill('11')
})
`
    expect(run(code).code).toBe(code)
  })

  it('leaves values outside the test body that reads the data, and before the read', () => {
    const code = `test.afterEach(async ({ page }) => {
  await page.getByLabel('Search').fill('cleanup name')
})
test('leave', async ({ page }) => {
  await page.getByLabel('Early').fill('too soon')
  const data = await readData('tc-1')
  await page.getByLabel('Days').fill('10')
})
`
    const out = run(code)
    expect(out.code).toContain("fill('cleanup name')")
    expect(out.code).toContain("fill('too soon')")
    expect(out.code).toContain('.fill(data.days)')
  })

  it('names a field from a locator variable, and numbers a name that is taken', () => {
    const planned: IPlannedDataField[] = [{ key: 'days', value: '5', source: 'fill' }]
    const out = run(spec(`  const daysInput = page.locator('input').nth(2)
  await daysInput.fill('10')
  await page.keyboard.type('note text')`), { plannedDataFields: planned })
    expect(out.added).toEqual([
      { key: 'days2', value: '10', source: 'fill' },
      { key: 'typedValue', value: 'note text', source: 'fill' },
    ])
  })

  it('names a field from a CSS id and from a variable when the locator has no text', () => {
    const out = run(spec(`  await page.locator('#leave_days').fill('10')
  await reasonField.fill('Family event')`))
    expect(out.added.map(f => f.key)).toEqual(['leaveDays', 'reason'])
  })
})
