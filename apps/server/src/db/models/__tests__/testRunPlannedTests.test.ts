/**
 * `TestRun.testsPlannedIds`, `testsPlanned` and `testsWritten` survive the
 * schema.
 *
 * Real Mongoose, per the test-depth rule: the orchestrator saves these with
 * `updateRunStatus`, and a key the schema does not list is dropped without a
 * word. The run analytics' "N of M written" reads them, so a missing path
 * would leave the card looking like an older run's, with nothing failing.
 */
import { describe, it, expect } from 'vitest'
import { TestRun } from '@server/db/models/TestRun.js'

const base = {
  _id: 'run-planned-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'v-1',
  templateId: 'tpl-1',
}

describe('TestRun planned and written tests', () => {
  it('keeps the planned test ids and both counts', () => {
    const doc = new TestRun({ ...base, testsPlannedIds: ['tc-1', 'tc-2'], testsPlanned: 2, testsWritten: 1 }).toObject()
    expect(doc.testsPlannedIds).toEqual(['tc-1', 'tc-2'])
    expect(doc.testsPlanned).toBe(2)
    expect(doc.testsWritten).toBe(1)
  })

  it('leaves them absent on a run that saved none, as a Resume and older runs do', () => {
    const doc = new TestRun(base).toObject()
    expect(doc.testsPlannedIds).toBeUndefined()
    expect(doc.testsPlanned).toBeUndefined()
    expect(doc.testsWritten).toBeUndefined()
  })
})
