/**
 * findLegacyTestDataViolations — unit tests.
 *
 * The defense-in-depth guard that fails a generated spec still carrying
 * the retired two-set emission, so a generator-prompt regression can't
 * silently ship specs that read from the legacy store. Pure string
 * check — exhaustively pinned here since it's the backstop the
 * generator's emission gate relies on.
 */
import { describe, it, expect } from 'vitest'
import {
  countUnusedDataReads,
  findLegacyTestDataViolations,
  hasUnusedDataRead,
  UNUSED_DATA_READ_REASON,
} from '@server/application/scriptProcessing/validation.js'

const CLEAN_SPEC = `
import { test, expect } from '@playwright/test'
import { readData } from './shared-set'
test('submit', async ({ page }) => {
  await page.goto('/')
  const data = await readData('tc-abc')
  await page.getByLabel('Org').fill(data.organizationName)
  await expect(page.getByRole('status')).toHaveText(data.confirmationNumber)
})
`

describe('findLegacyTestDataViolations', () => {
  it('returns no violations for a spec on the unified readData contract', () => {
    expect(findLegacyTestDataViolations(CLEAN_SPEC)).toEqual([])
  })

  it('flags readInputs(', () => {
    const v = findLegacyTestDataViolations("const i = await readInputs('inputs-tc-1')")
    expect(v).toHaveLength(1)
    expect(v[0]).toMatch(/readInputs/)
  })

  it('flags readExpectedValues(', () => {
    const v = findLegacyTestDataViolations("const e = await readExpectedValues('expected-values-tc-1')")
    // Both the helper rule AND the set-id rule fire on this line.
    expect(v.some((m) => /readExpectedValues/.test(m))).toBe(true)
  })

  it('flags claimRow(', () => {
    const v = findLegacyTestDataViolations("const q = await claimRow('order-data', 'quantity')")
    expect(v.some((m) => /claimRow/.test(m))).toBe(true)
  })

  it('flags a data-set id passed to readData (inputs- / expected-values- prefix)', () => {
    expect(findLegacyTestDataViolations("await readData('inputs-tc-1')").some((m) => /set id/.test(m))).toBe(true)
    expect(findLegacyTestDataViolations("await readData('expected-values-tc-1')").some((m) => /set id/.test(m))).toBe(true)
  })

  it('does NOT flag readData with a plain testCaseId', () => {
    expect(findLegacyTestDataViolations("const data = await readData('tc-abc123'); await el.fill(data.name)")).toEqual([])
  })

  it('flags the legacy set-id helper names if they leak into a spec', () => {
    expect(findLegacyTestDataViolations('inputsSetIdFor(x)').some((m) => /set-id helpers/.test(m))).toBe(true)
    expect(findLegacyTestDataViolations('expectedValuesSetIdFor(x)').some((m) => /set-id helpers/.test(m))).toBe(true)
  })

  it('accumulates multiple distinct violations', () => {
    const spec = "await readInputs('inputs-x'); await claimRow('p','c')"
    const v = findLegacyTestDataViolations(spec)
    expect(v.length).toBeGreaterThanOrEqual(2)
  })

  describe('with expectedTestCaseId (the effective guard)', () => {
    it('passes when every readData call uses the test\'s own id', () => {
      expect(findLegacyTestDataViolations("const data = await readData('tc-abc'); await el.fill(data.name)", 'tc-abc')).toEqual([])
    })

    it('flags a UUID set-id that the prefix-only check would miss', () => {
      const v = findLegacyTestDataViolations("await readData('9f3c1e2a-0000-4abc-9def-000000000001')", 'tc-abc')
      expect(v.some((m) => /own id/.test(m))).toBe(true)
    })

    it('flags a different test\'s id', () => {
      const v = findLegacyTestDataViolations("await readData('tc-OTHER')", 'tc-abc')
      expect(v.some((m) => /own id/.test(m))).toBe(true)
    })

    it('flags a legacy prefixed set-id too', () => {
      expect(findLegacyTestDataViolations("await readData('inputs-tc-1')", 'tc-1').length).toBeGreaterThan(0)
    })
  })

  describe('with plannedFields (the positive contract)', () => {
    const planned = [
      { key: 'organizationName', value: 'Acme Inc' },
      { key: 'confirmationNumber', value: 'CONF-42' },
    ]

    it('passes a clean readData spec that references data.<key>', () => {
      const spec = `
        const data = await readData('tc-abc')
        await page.getByLabel('Org').fill(data.organizationName)
        await expect(page.getByRole('status')).toHaveText(data.confirmationNumber)
      `
      expect(findLegacyTestDataViolations(spec, 'tc-abc', planned)).toEqual([])
    })

    it('flags a spec that has planned fields but never calls readData', () => {
      const spec = `
        await page.getByLabel('Org').fill('Acme Inc')
        await expect(page.getByRole('status')).toHaveText('CONF-42')
      `
      const v = findLegacyTestDataViolations(spec, 'tc-abc', planned)
      expect(v.some((m) => /never calls readData/.test(m))).toBe(true)
    })

    it('flags a planned value hardcoded inline even when readData is present', () => {
      // readData is called, but one fill still hardcodes the planned value.
      const spec = `
        const data = await readData('tc-abc')
        await page.getByLabel('Org').fill('Acme Inc')
        await expect(page.getByRole('status')).toHaveText(data.confirmationNumber)
      `
      const v = findLegacyTestDataViolations(spec, 'tc-abc', planned)
      expect(v.some((m) => /hardcodes the value "Acme Inc".*data\.organizationName/.test(m))).toBe(true)
      // The other planned field IS parameterized — not flagged.
      expect(v.some((m) => /CONF-42/.test(m))).toBe(false)
    })

    it('names the field but never the value of one a prerequisite test made', () => {
      const planneds = [{ key: 'employeeId', value: 'E-1042', from: { stateId: 'employee:exists', key: 'employeeId' } }]
      const spec = `const data = await readData('tc-x'); await el.fill('E-1042')`
      const v = findLegacyTestDataViolations(spec, 'tc-x', planneds)
      expect(v).toEqual(['hardcodes the value of planned data field "employeeId" inline, which a prerequisite test provides; reference data.employeeId instead'])
    })

    it('does not flag a planned value that contains regex metacharacters', () => {
      const planneds = [{ key: 'total', value: '$1,000.00 (USD)' }]
      const spec = `const data = await readData('tc-x'); await field.fill(data.total)`
      // escapeRegExp keeps the metachar-laden value from throwing / mis-matching.
      expect(findLegacyTestDataViolations(spec, 'tc-x', planneds)).toEqual([])
    })

    it('flags a metachar-laden planned value when hardcoded literally', () => {
      const planneds = [{ key: 'total', value: '$1,000.00 (USD)' }]
      const spec = `const data = await readData('tc-x'); await el.fill('$1,000.00 (USD)')`
      const v = findLegacyTestDataViolations(spec, 'tc-x', planneds)
      expect(v.some((m) => /data\.total/.test(m))).toBe(true)
    })

    it('ignores trivial (<2 char) planned values for the hardcode check', () => {
      const planneds = [{ key: 'flag', value: 'Y' }]
      const spec = `const data = await readData('tc-x'); await el.fill('Y')`
      // No hardcode violation for the 1-char value; readData is present so no missing-readData either.
      expect(findLegacyTestDataViolations(spec, 'tc-x', planneds)).toEqual([])
    })

    it('does nothing extra when plannedFields is empty', () => {
      const spec = `await page.fill('[name=x]', 'whatever')`
      expect(findLegacyTestDataViolations(spec, 'tc-x', [])).toEqual([])
    })
  })
})

describe('findLegacyTestDataViolations — a value the test hands on (ADR 0041)', () => {
  const HANDS_ON = `import { test } from '@playwright/test'
test('Create an employee', async ({ page }) => {
  const employeeId = (await page.getByTestId('employee-id').textContent()) ?? ''
  expect(employeeId).not.toBe('E-0001')
  await writeFixtureOutput('employee:exists', { employeeId })
})
`

  it('needs no readData when every planned field is one it hands on, and a sample of the value is no hardcode', () => {
    expect(findLegacyTestDataViolations(HANDS_ON, 'tc-create', [{ key: 'employeeId', value: 'E-0001', source: 'handOn' }])).toEqual([])
  })

  it('still needs readData when it also reads a field', () => {
    expect(findLegacyTestDataViolations(HANDS_ON, 'tc-create', [
      { key: 'employeeId', source: 'handOn' },
      { key: 'employeeFirstName', value: 'Ada', source: 'fill' },
    ])).toEqual([expect.stringContaining('never calls readData')])
  })
})

// A test with no data fields has no Test Data, so a `readData` call fails
// its run on the first line. The one seen live: the read kept in `data`,
// then nothing uses `data`.
describe('findLegacyTestDataViolations — a data read the script never uses', () => {
  const UNUSED = `import { test, expect } from '@playwright/test'
import { readData, appUrl } from './shared-set'
test('Roadmap page opens', async ({ page }) => {
  await page.goto(appUrl('/roadmap'))
  const data = await readData('tc-roadmap')
  await expect(page).toHaveTitle('Roadmap')
})
`

  it('refuses it when the test has no data fields, absent or empty alike', () => {
    expect(findLegacyTestDataViolations(UNUSED, 'tc-roadmap')).toEqual([UNUSED_DATA_READ_REASON])
    expect(findLegacyTestDataViolations(UNUSED, 'tc-roadmap', [])).toEqual([UNUSED_DATA_READ_REASON])
  })

  it('refuses it when every field is one the test hands on', () => {
    expect(findLegacyTestDataViolations(UNUSED, 'tc-roadmap', [{ key: 'roadmapId', source: 'handOn' }]))
      .toEqual([UNUSED_DATA_READ_REASON])
  })

  it('names no script text or id in its reason', () => {
    expect(UNUSED_DATA_READ_REASON).not.toMatch(/tc-roadmap|Roadmap/)
  })

  it('refuses a result thrown away, and a name only a comment or string mentions', () => {
    expect(hasUnusedDataRead("await page.goto(u)\nawait readData('tc-x')\nawait expect(page).toHaveTitle('T')")).toBe(true)
    expect(hasUnusedDataRead("const data = await readData('tc-x')\n// data is read here\nawait page.goto(u)")).toBe(true)
  })

  it('leaves a read alone when the test reads a field', () => {
    expect(findLegacyTestDataViolations(UNUSED, 'tc-roadmap', [{ key: 'title', value: 'Roadmap', source: 'assertion' }]))
      .not.toContain(UNUSED_DATA_READ_REASON)
  })

  it('counts every way a script uses the result', () => {
    // A field the writer added while writing, read in a template.
    expect(hasUnusedDataRead("const data = await readData('tc-x')\nawait el.fill(`${data.first} ${data.last}`)")).toBe(false)
    expect(hasUnusedDataRead("const data = await readData('tc-x')\nawait el.fill(data.name)")).toBe(false)
    expect(hasUnusedDataRead("const { name } = await readData('tc-x')\nawait el.fill(name)")).toBe(false)
    expect(hasUnusedDataRead("await expect(page.getByText((await readData('tc-x')).name)).toBeVisible()")).toBe(false)
    expect(hasUnusedDataRead("expect(await readData('tc-x')).toBeTruthy()")).toBe(false)
  })

  it('still finds an unused read with a comment after it', () => {
    expect(hasUnusedDataRead("const data = await readData('tc-x') // read test inputs\nawait page.goto(u)")).toBe(true)
    expect(hasUnusedDataRead("const data = await readData('tc-x') /* inputs */\nawait page.goto(u)")).toBe(true)
    expect(hasUnusedDataRead("await readData('tc-x') // nothing kept\nawait page.goto(u)")).toBe(true)
    // A comment after a read that is used changes nothing.
    expect(hasUnusedDataRead("const data = await readData('tc-x') // inputs\nawait el.fill(data.name)")).toBe(false)
  })

  it('counts each unused read', () => {
    expect(countUnusedDataReads("const data = await readData('tc-x')\nawait readData('tc-x')\nawait page.goto(u)")).toBe(2)
    expect(countUnusedDataReads("const data = await readData('tc-x')\nawait el.fill(data.name)")).toBe(0)
  })

  it('finds no read in a comment or a string', () => {
    expect(hasUnusedDataRead("// await readData('tc-x')\nawait page.goto(u)")).toBe(false)
    expect(hasUnusedDataRead("const note = \"await readData('tc-x')\"\nawait el.fill(note)")).toBe(false)
  })

  it('accepts the script once the read is removed', () => {
    const removed = UNUSED.replace("  const data = await readData('tc-roadmap')\n", '').replace('readData, ', '')
    expect(findLegacyTestDataViolations(removed, 'tc-roadmap')).toEqual([])
  })
})

describe('findLegacyTestDataViolations — a Test Data value in a URL check', () => {
  const PLANNED = [{ key: 'searchKeyword', value: 'laptops', source: 'fill' }]
  const spec = (check: string) => `test('search', async ({ page }) => {
  await page.goto(appUrl('/'))
  const data = await readData('tc-1')
  await page.getByLabel('Search').fill(data.searchKeyword)
  ${check}
})
`

  it('refuses one the rewrite left, with the field and the form to use (criterion 9)', () => {
    const [line, ...rest] = findLegacyTestDataViolations(spec('await expect(page).toHaveURL(/\\/search.*query=laptops/)'), 'tc-1', PLANNED)
    expect(rest).toEqual([])
    expect(line).toContain('checks the URL parameter "query" against the fixed value "laptops", which is data field "searchKeyword"')
    expect(line).toContain('use expectUrl(page, { params: { query: data.searchKeyword } })')
  })

  it('refuses one held by a field found while writing, and nothing else with its value (criterion 18)', () => {
    const found = [{ key: 'search', value: 'laptops', source: 'fill' }]
    const check = 'await expect(page).toHaveURL(/\\/search.*query=laptops/)'
    expect(findLegacyTestDataViolations(spec(check), 'tc-1', [], found)).toHaveLength(1)
    expect(findLegacyTestDataViolations(spec(check), 'tc-1', [])).toEqual([])
    expect(findLegacyTestDataViolations(spec("await page.getByTitle('laptops').click()"), 'tc-1', [], found)).toEqual([])
  })

  it('refuses one kept in a name, planned or found', () => {
    const check = 'const expected = /\\/search\\?query=laptops/\n  await expect(page).toHaveURL(expected)'
    expect(findLegacyTestDataViolations(spec(check), 'tc-1', PLANNED)).toHaveLength(1)
    expect(findLegacyTestDataViolations(spec(check), 'tc-1', [], PLANNED)).toHaveLength(1)
  })

  it('names a quoted value in the helper once, whichever check owns it', () => {
    const quoted = "await expectUrl(page, { params: { query: 'laptops' } })"
    const planned = findLegacyTestDataViolations(spec(quoted), 'tc-1', PLANNED)
    expect(planned).toHaveLength(1)
    expect(planned[0]).toContain('hardcodes the value "laptops" inline')
    const twice = [{ key: 'a', value: 'laptops' }, { key: 'b', value: 'laptops' }]
    const found = findLegacyTestDataViolations(spec(quoted), 'tc-1', [], twice)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('which data fields "a" and "b" both have')
  })

  it('says the same thing once, and accepts the helper reading the field', () => {
    const twice = 'await expect(page).toHaveURL(/\\/a.*query=laptops/)\n  await expect(page).toHaveURL(/\\/b.*query=laptops/)'
    expect(findLegacyTestDataViolations(spec(twice), 'tc-1', PLANNED)).toHaveLength(1)
    expect(findLegacyTestDataViolations(spec('await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })'), 'tc-1', PLANNED)).toEqual([])
  })
})
