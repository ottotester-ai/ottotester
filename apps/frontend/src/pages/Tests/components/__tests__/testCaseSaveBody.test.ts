/**
 * The Test Case save body includes `scriptCode` only when a script row
 * exists (a not-yet-generated test has no row, and sending its empty
 * scriptCode made the server reject a Test-Case-only edit with "generate
 * first") AND only when the script text was changed. A save without it is a
 * step edit, which asks the server for a new script when the steps changed.
 */
import { describe, it, expect } from 'vitest'
import { buildTestCaseSaveBody } from '../testCaseSaveBody'

describe('buildTestCaseSaveBody', () => {
  it('omits scriptCode when there is no script row (a not-yet-generated test)', () => {
    const body = buildTestCaseSaveBody({
      name: 'Checkout', description: 'plan', mcpSteps: [], draftScript: '', savedScript: null,
    })
    expect(body).not.toHaveProperty('scriptCode')
    expect(body).toEqual({ name: 'Checkout', description: 'plan', mcpSteps: [] })
  })

  it('omits scriptCode on a step-only save, when the script text is unchanged', () => {
    const body = buildTestCaseSaveBody({
      name: 'Checkout', description: 'plan',
      mcpSteps: [{ perform: 'Click Preview', expect: [] }],
      draftScript: 'test("x", () => {})', savedScript: 'test("x", () => {})',
    })
    expect(body).not.toHaveProperty('scriptCode')
    expect(body.mcpSteps).toEqual([{ perform: 'Click Preview', expect: [] }])
  })

  it('includes scriptCode when the script text was edited', () => {
    const body = buildTestCaseSaveBody({
      name: 'Checkout', description: 'plan', mcpSteps: [],
      draftScript: 'test("y", () => {})', savedScript: 'test("x", () => {})',
    })
    expect(body.scriptCode).toBe('test("y", () => {})')
  })

  it('includes an emptied script, since clearing the text is an edit', () => {
    const body = buildTestCaseSaveBody({
      name: 'Checkout', description: 'plan', mcpSteps: [], draftScript: '', savedScript: 'test("x", () => {})',
    })
    expect(body).toHaveProperty('scriptCode', '')
  })
})
