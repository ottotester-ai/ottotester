/**
 * The test page reads a script's cleanup status through `mergeTestCases`,
 * a hand-kept copy of the server's script fields: a field it doesn't copy
 * never reaches the Run and Fix button, with no error anywhere.
 */
import { describe, it, expect } from 'vitest'
import { mergeTestCases } from '@/types'

const planCase = { id: 'tc-1', name: 'Add a new employee', status: 'scripted', categories: ['crud'], mcpSteps: [] }
const script = { _id: 's-1', testCaseId: 'tc-1', name: 'Add a new employee', scriptCode: 'x', healthStatus: 'passing' as const }

describe('mergeTestCases', () => {
  it("carries the script's cleanup status onto the test", () => {
    const [merged] = mergeTestCases([planCase as never], [{ ...script, cleanupStatus: 'not-confirmed' }])
    expect(merged!.cleanupStatus).toBe('not-confirmed')
  })

  it('leaves it out for a script that has none', () => {
    const [merged] = mergeTestCases([planCase as never], [script])
    expect(merged!.cleanupStatus).toBeUndefined()
  })
})
