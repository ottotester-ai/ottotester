/**
 * Cascade tests for testCaseRepo delete methods.
 *
 * Before this cascade, only the HTTP delete routes pulled testCaseIds from
 * affected TestSuites; planRepository.clearTestCases (overwrite-mode
 * runs) and planRepository.delete called testCaseRepo.deleteByPlan
 * which left stale ids in suites. Replay would then bail with
 * "No test scripts found for the given IDs" because the suite
 * referenced TestCases that no longer existed.
 *
 * The cascade now lives in `suiteRepo.pullTestCaseIds`
 * and testCaseRepo calls into the suite repo for the cascade. These
 * tests mock the suite repo module + the TestCase model and verify
 * the wiring — the cascade primitive itself has its own test under
 * `domain/testSuites/__tests__/suiteRepositoryCascade.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock the model + suite repo BEFORE importing the case repo. The
// mocks return the minimum shape the repo expects so we can assert on
// the call args.
type RowShape = { _id: string; applicationId?: string; variantId?: string; name?: string; file?: string }
const tcFindOne = vi.fn(async (_filter: Record<string, unknown>): Promise<RowShape | null> => null)
const tcDeleteOne = vi.fn(async (_filter: Record<string, unknown>) => ({ deletedCount: 1 }))
const tcDeleteMany = vi.fn(async (_filter: Record<string, unknown>) => ({ deletedCount: 2 }))
const tcFindRows = vi.fn(async (_filter: Record<string, unknown>): Promise<RowShape[]> => [])

const pullTestCaseIdsSpy = vi.fn(async (_ids: string[]): Promise<void> => {})

const appFindById = vi.fn(async (_id: string): Promise<{ _id: string; name: string; workspaceId: string } | null> => null)

const removeCanonicalFromMainSpy = vi.fn(async (_opts: unknown) => ({ committed: false, removedCount: 0 }))

// The repository now owns the TestScript cascade; spy on it.
const scriptDeleteByTestCaseId = vi.fn(async (_id: string) => ({ deletedCount: 1 }))
const scriptDeleteByTestCaseIds = vi.fn(async (_ids: string[]) => ({ deletedCount: 2 }))
const scriptDeleteByVariant = vi.fn(async (_opts: unknown) => ({ deletedCount: 2 }))

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    deleteOne: (filter: Record<string, unknown>) => tcDeleteOne(filter),
    deleteMany: (filter: Record<string, unknown>) => tcDeleteMany(filter),
    find: (filter: Record<string, unknown>) => ({
      lean: async () => tcFindRows(filter),
      select: () => ({ lean: async () => tcFindRows(filter) }),
    }),
    findById: (id: string) => ({
      lean: async () => tcFindOne({ _id: id }),
    }),
  },
}))

vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  pullTestCaseIds: (ids: string[]) => pullTestCaseIdsSpy(ids),
}))

// Application + git helper — mocked because removeCanonicalForCases
// calls them after each delete. The unit test exercises
// the wiring and call shape, not the underlying git operation; the
// git path is covered by appRepo's own tests.
vi.mock('@server/db/models/index.js', () => ({
  Application: {
    findById: (id: string) => ({
      select: () => ({ lean: async () => appFindById(id) }),
    }),
  },
}))

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: (opts: unknown) => removeCanonicalFromMainSpy(opts),
}))

// The case repo is now the single owner of the script cascade.
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  deleteByTestCaseId: (id: string) => scriptDeleteByTestCaseId(id),
  deleteByTestCaseIds: (ids: string[]) => scriptDeleteByTestCaseIds(ids),
  deleteByVariant: (opts: unknown) => scriptDeleteByVariant(opts),
}))

const { testCaseRepo } = await import('@server/domain/testCases/caseRepository.js')

beforeEach(() => {
  tcFindOne.mockClear()
  tcDeleteOne.mockClear()
  tcDeleteMany.mockClear()
  tcFindRows.mockClear()
  pullTestCaseIdsSpy.mockClear()
  appFindById.mockClear()
  removeCanonicalFromMainSpy.mockClear()
  scriptDeleteByTestCaseId.mockClear()
  scriptDeleteByTestCaseIds.mockClear()
  scriptDeleteByVariant.mockClear()
  tcFindRows.mockResolvedValue([])
  tcFindOne.mockResolvedValue(null)
  // Default: app exists, so removeCanonicalForCases proceeds to call
  // removeCanonicalFromMain. Tests that need a missing-app branch
  // override this.
  appFindById.mockResolvedValue({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' })
})

describe('testCaseRepo.deleteById — cascades', () => {
  it('removes the case, pulls its id from suites, AND removes canonical from git main', async () => {
    tcFindOne.mockResolvedValueOnce({
      _id: 'tc-doomed',
      applicationId: 'app-1',
      variantId: 'v-1',
      name: 'doomed test',
      file: 'tests/account-management/doomed.spec.ts',
    })

    await testCaseRepo.deleteById('tc-doomed')

    // Captures row first (the eager git sync needs name + file + variantId
    // for the git-cleanup call), then deletes, then cascades.
    expect(tcFindOne).toHaveBeenCalledWith({ _id: 'tc-doomed' })
    expect(tcDeleteOne).toHaveBeenCalledWith({ _id: 'tc-doomed' })
    expect(pullTestCaseIdsSpy).toHaveBeenCalledTimes(1)
    expect(pullTestCaseIdsSpy).toHaveBeenCalledWith(['tc-doomed'])
    // Deletes the paired script too (repository owns the cascade).
    expect(scriptDeleteByTestCaseId).toHaveBeenCalledWith('tc-doomed')

    // Eager git sync: Application looked up, helper called.
    expect(appFindById).toHaveBeenCalledWith('app-1')
    expect(removeCanonicalFromMainSpy).toHaveBeenCalledTimes(1)
    const [args] = removeCanonicalFromMainSpy.mock.calls[0] as unknown as [{ items: unknown[]; reason: string }]
    expect(args.reason).toBe('UI delete')
    expect(args.items).toHaveLength(1)
  })

  it('skips git cleanup when the row is gone before we read it (race)', async () => {
    tcFindOne.mockResolvedValueOnce(null)
    await testCaseRepo.deleteById('tc-missing')
    expect(tcDeleteOne).toHaveBeenCalled()
    expect(removeCanonicalFromMainSpy).not.toHaveBeenCalled()
  })
})

describe('testCaseRepo.deleteByPlan — cascades', () => {
  const fullRow = (over: Partial<RowShape> & Pick<RowShape, '_id'>): RowShape => ({
    applicationId: 'app-1', variantId: 'v-1', name: `case-${over._id}`, file: `tests/x/${over._id}.spec.ts`,
    ...over,
  })

  it('captures rows first, then deletes, then cascades to suites + git', async () => {
    tcFindRows.mockResolvedValueOnce([fullRow({ _id: 'tc-1' }), fullRow({ _id: 'tc-2' })])

    const deletedCount = await testCaseRepo.deleteByPlan('plan-x')

    expect(deletedCount).toBe(2)
    expect(tcFindRows).toHaveBeenCalledTimes(1)
    expect(tcDeleteMany).toHaveBeenCalledWith({ planId: 'plan-x' })
    expect(pullTestCaseIdsSpy).toHaveBeenCalledTimes(1)
    expect(pullTestCaseIdsSpy).toHaveBeenCalledWith(['tc-1', 'tc-2'])
    // Cascades the scripts for those cases.
    expect(scriptDeleteByTestCaseIds).toHaveBeenCalledWith(['tc-1', 'tc-2'])

    // Git cleanup invoked once with both items batched.
    expect(removeCanonicalFromMainSpy).toHaveBeenCalledTimes(1)
    const [args] = removeCanonicalFromMainSpy.mock.calls[0] as unknown as [{ items: unknown[]; reason: string }]
    expect(args.reason).toBe('plan delete')
    expect(args.items).toHaveLength(2)
  })

  it('skips both cascades when no cases match (empty plan)', async () => {
    tcFindRows.mockResolvedValueOnce([])
    tcDeleteMany.mockResolvedValueOnce({ deletedCount: 0 })

    const deleted = await testCaseRepo.deleteByPlan('plan-empty')

    expect(deleted).toBe(0)
    expect(tcDeleteMany).toHaveBeenCalledWith({ planId: 'plan-empty' })
    expect(pullTestCaseIdsSpy).not.toHaveBeenCalled()
    expect(removeCanonicalFromMainSpy).not.toHaveBeenCalled()
  })
})

describe('testCaseRepo.deleteByVariant — cascades', () => {
  const fullRow = (over: Partial<RowShape> & Pick<RowShape, '_id'>): RowShape => ({
    applicationId: 'app-1', variantId: 'v-1', name: `case-${over._id}`, file: `tests/x/${over._id}.spec.ts`,
    ...over,
  })

  it('captures, deletes, cascades to suites + git', async () => {
    tcFindRows.mockResolvedValueOnce([fullRow({ _id: 'tc-v1-a' }), fullRow({ _id: 'tc-v1-b' })])

    const deletedCount = await testCaseRepo.deleteByVariant({ applicationId: 'app-1', variantId: 'v-1' })

    expect(deletedCount).toBe(2)
    expect(tcDeleteMany).toHaveBeenCalledWith({ applicationId: 'app-1', variantId: 'v-1' })
    expect(pullTestCaseIdsSpy).toHaveBeenCalledTimes(1)
    expect(pullTestCaseIdsSpy).toHaveBeenCalledWith(['tc-v1-a', 'tc-v1-b'])
    // Cascades the scripts for the variant.
    expect(scriptDeleteByVariant).toHaveBeenCalledWith({ applicationId: 'app-1', variantId: 'v-1' })

    // Git cleanup invoked with the variant-overwrite reason for log clarity.
    expect(removeCanonicalFromMainSpy).toHaveBeenCalledTimes(1)
    const [args] = removeCanonicalFromMainSpy.mock.calls[0] as unknown as [{ reason: string }]
    expect(args.reason).toBe('variant overwrite')
  })
})
