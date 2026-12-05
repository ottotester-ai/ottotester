/**
 * findPlannedValueHardcodes — unit tests.
 *
 * The shared detector extracted from `findLegacyTestDataViolations` so
 * the contract gate and the generator's parameterizing swap flag EXACTLY
 * the same set (one rule, two callers). These pin the whole-quoted +
 * short-value + file-field rules the swap relies on.
 */
import { describe, it, expect } from 'vitest'
import { findPlannedValueHardcodes } from '@server/application/scriptProcessing/validation.js'

describe('findPlannedValueHardcodes', () => {
  it('returns one {value,key} per planned value present whole-quoted', () => {
    const code = `await page.fill('#a', 'Acme Inc'); await expect(x).toHaveText('CONF-42')`
    const hits = findPlannedValueHardcodes(code, [
      { key: 'organizationName', value: 'Acme Inc' },
      { key: 'confirmationNumber', value: 'CONF-42' },
    ])
    expect(hits).toEqual([
      { value: 'Acme Inc', key: 'organizationName', fromPrerequisite: false },
      { value: 'CONF-42', key: 'confirmationNumber', fromPrerequisite: false },
    ])
  })

  it('marks a value a prerequisite test made', () => {
    const hits = findPlannedValueHardcodes(`el.fill('E-1042')`, [
      { key: 'employeeId', value: 'E-1042', from: { stateId: 'employee:exists', key: 'employeeId' } },
    ])
    expect(hits).toEqual([{ value: 'E-1042', key: 'employeeId', fromPrerequisite: true }])
  })

  it('matches only a WHOLE-quoted value, not a substring or embedded occurrence', () => {
    const code = `await page.fill('#c', 'ADDRESS'); await page.getByText('search ESS users')`
    // 'ESS' is a substring of 'ADDRESS' and embedded in a longer title —
    // neither is a standalone 'ESS' literal.
    expect(findPlannedValueHardcodes(code, [{ key: 'userRole', value: 'ESS' }])).toEqual([])
  })

  it.each([
    ['in a longer string that quotes it', `test.step('The URL parameter "query" is "grants"', f)`],
    ['in a template around a name', '`Pick "grants" in ${list}`'],
    ['in a comment', `// fills 'grants'\nel.fill(data.q) /* "grants" */`],
    ['in a pattern', `page.getByText(/"grants"/)`],
    ['that is a pattern', 'page.getByText(/grants/)'],
  ])('never finds a value %s', (_, code) => {
    expect(findPlannedValueHardcodes(code, [{ key: 'query', value: 'grants' }])).toEqual([])
  })

  it.each(["'grants'", '"grants"', '`grants`'])('finds it as the whole of %s', literal => {
    expect(findPlannedValueHardcodes(`test.step('Search for "grants"', async () => { await el.fill(${literal}) })`, [{ key: 'query', value: 'grants' }])).toHaveLength(1)
  })

  it('ignores values shorter than 2 chars', () => {
    expect(findPlannedValueHardcodes(`el.fill('Y')`, [{ key: 'flag', value: 'Y' }])).toEqual([])
  })

  it('ignores file fields (they carry no string literal)', () => {
    const code = `await page.setInputFiles('#doc', 'resume.pdf')`
    expect(findPlannedValueHardcodes(code, [{ key: 'doc', value: 'resume.pdf', kind: 'file' }])).toEqual([])
  })

  it('ignores fields with no value', () => {
    expect(findPlannedValueHardcodes(`el.fill('x')`, [{ key: 'thing' }])).toEqual([])
  })

  it('returns empty for no planned fields', () => {
    expect(findPlannedValueHardcodes(`el.fill('anything')`, undefined)).toEqual([])
    expect(findPlannedValueHardcodes(`el.fill('anything')`, [])).toEqual([])
  })
})
