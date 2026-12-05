/**
 * markBlocked / clearBlock behavior. Mocks the TestCase model
 * (matching caseRepositoryFixtureUpsert's style) and asserts the write
 * documents:
 *  - markBlocked stamps `blockedKind` alongside status + reason;
 *  - clearBlock returns the row to `scripted` when it already has a spec,
 *    else `planned`, and $unsets all three block markers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

let existingRow: (Record<string, unknown> & { _id: string }) | null = null
let lastUpdate: { filter: Record<string, unknown>; update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> } } | null = null

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    updateOne: (filter: Record<string, unknown>, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) => {
      lastUpdate = { filter, update }
      return Promise.resolve({ acknowledged: true, modifiedCount: 1 })
    },
    findById: (_id: string, _projection?: unknown) => ({
      lean: async () => existingRow,
    }),
  },
}))

// Side-effect-free stand-ins so importing the repo doesn't drag in the
// git / suite / application machinery these methods never touch.
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const { testCaseRepo } = await import('../caseRepository.js')

beforeEach(() => {
  existingRow = null
  lastUpdate = null
})

describe('markBlocked stamps the block cause', () => {
  it('records blockedKind alongside status + reason', async () => {
    await testCaseRepo.markBlocked('tc1', 'no sign-in details', 'sign-in')
    expect(lastUpdate?.update.$set).toMatchObject({
      status: 'blocked',
      blockedReason: 'no sign-in details',
      blockedKind: 'sign-in',
    })
  })

  it('stamps generation for a generation failure', async () => {
    await testCaseRepo.markBlocked('tc1', 'gen failed', 'generation')
    expect(lastUpdate?.update.$set?.blockedKind).toBe('generation')
  })

  it('never replaces a deleted-prerequisite block (ADR 0041)', async () => {
    await testCaseRepo.markBlocked('tc1', 'no sign-in details', 'sign-in')
    expect(lastUpdate?.filter).toEqual({ _id: 'tc1', $nor: [{ status: 'blocked', blockedKind: 'prerequisite' }] })
  })
})

describe('prerequisiteDeletedReason', () => {
  it('names the deleted test and says its label in words', async () => {
    const { prerequisiteDeletedReason } = await import('../caseRepository.js')
    expect(prerequisiteDeletedReason([{ stateId: 'employee:active', name: 'Create an employee' }])).toBe(
      'This test needs "Create an employee" to run first, and that test was deleted. It won\'t run until another test sets up an active employee. Create Tests can plan one.',
    )
  })

  it('names every deleted test still missing', async () => {
    const { prerequisiteDeletedReason } = await import('../caseRepository.js')
    expect(prerequisiteDeletedReason([
      { stateId: 'employee:active', name: 'Create an employee' },
      { stateId: 'team:exists', name: 'Create a team' },
    ])).toBe(
      'This test needs "Create an employee" and "Create a team" to run first, and those tests were deleted. It won\'t run until other tests set up an active employee and a team. Create Tests can plan them.',
    )
  })
})

describe('clearBlock', () => {
  it('returns a scripted test to scripted and drops the block markers', async () => {
    existingRow = { _id: 'tc1', testScriptId: 'ts1' }
    await testCaseRepo.clearBlock('tc1')
    expect(lastUpdate?.update.$set?.status).toBe('scripted')
    expect(lastUpdate?.update.$unset).toMatchObject({ blockedReason: '', blockedAt: '', blockedKind: '' })
  })

  it('returns a never-scripted test to planned', async () => {
    existingRow = { _id: 'tc1' } // no testScriptId
    await testCaseRepo.clearBlock('tc1')
    expect(lastUpdate?.update.$set?.status).toBe('planned')
    expect(lastUpdate?.update.$unset).toMatchObject({ blockedReason: '', blockedAt: '', blockedKind: '' })
  })
})

describe('markWritten leaves no block behind', () => {
  it('drops the three markers alongside the status change', async () => {
    // Writing a spec answers whatever blocked the write, but this used to
    // set the status and leave the reason, so a regenerated test carried a
    // stale reason for a block it no longer had — and anything reading the
    // reason rather than the status still saw one.
    await testCaseRepo.markWritten('tc1', 'ts1')
    expect(lastUpdate?.update.$set).toMatchObject({ status: 'scripted', testScriptId: 'ts1' })
    expect(lastUpdate?.update.$unset).toMatchObject({ blockedReason: '', blockedAt: '', blockedKind: '' })
  })
})
