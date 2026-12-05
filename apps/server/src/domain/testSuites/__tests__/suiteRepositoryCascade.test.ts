/**
 * Cascade primitive tests for `suiteRepo.pullTestCaseIds`.
 *
 * Migrated from `domain/testCases/__tests__/caseRepositoryCascade.test.ts`.
 * The cascade hook used to live in `domain/testCases/caseRepository.ts` as
 * `pullTestCaseIdsFromSuites`; suite-side state now belongs to the suite
 * module. testCaseRepo's deleteById/deleteByPlan/deleteByVariant tests
 * still live next to the case repo, where they exercise the wiring by
 * mocking `suiteRepo.pullTestCaseIds`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const tsUpdateMany = vi.fn(async (_filter: Record<string, unknown>, _update: Record<string, unknown>) => ({ modifiedCount: 0 }))

vi.mock('@server/db/models/TestSuite.js', () => ({
  TestSuite: {
    updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => tsUpdateMany(filter, update),
  },
}))

const { pullTestCaseIds } = await import('@server/domain/testSuites/suiteRepository.js')

beforeEach(() => {
  tsUpdateMany.mockClear()
})

describe('suiteRepo.pullTestCaseIds — primitive', () => {
  it('issues a $pull updateMany filtered by the given ids + $unsets any matching workflowMetadata entries', async () => {
    // The cascade also drops orphan workflowMetadata
    // entries so the keys ⊆ testCaseIds invariant survives.
    await pullTestCaseIds(['tc-a', 'tc-b'])
    expect(tsUpdateMany).toHaveBeenCalledTimes(1)
    const [filter, update] = tsUpdateMany.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>]
    expect(filter).toEqual({ testCaseIds: { $in: ['tc-a', 'tc-b'] } })
    expect(update).toEqual({
      $pull: { testCaseIds: { $in: ['tc-a', 'tc-b'] } },
      $unset: {
        'workflowMetadata.tc-a': '',
        'workflowMetadata.tc-b': '',
      },
    })
  })

  it('is a no-op for an empty array', async () => {
    await pullTestCaseIds([])
    expect(tsUpdateMany).not.toHaveBeenCalled()
  })
})
