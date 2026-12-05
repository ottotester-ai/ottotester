/**
 * candidateTestId plumbing through testCaseRepo.
 *
 * Covers the schema field + repo plumbing for the candidate ↔
 * TestCase foreign key. This file pins the behavior of the THREE
 * persist paths the field flows through:
 *
 *   1. `create(input)` — passes `input.candidateTestId` to `TestCase.create`
 *   2. `upsertByName(input)` insert branch (no existing row) → delegates
 *      to `create` and therefore inherits the same passthrough
 *   3. `upsertByName(input)` update branch (existing row found) →
 *      preserves the existing row's candidateTestId when input has
 *      none, allows upgrade from null/absent → set when the planner
 *      gains new context (e.g. retrieval log now resolves it). NEVER
 *      silently wipes a stamped value back to undefined — that would
 *      lose attribution history.
 *
 * Mocks the TestCase Mongoose model at the boundary so the test runs
 * without Mongo. Mirrors the mock shape in `caseRepositoryCascade.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

type RowShape = {
  _id: string
  workspaceId: string
  planId: string
  applicationId: string
  variantId: string
  name: string
  candidateTestId?: string
  mcpSteps?: unknown[]
  status?: string
  type?: string
}

const tcCreate = vi.fn<(input: Record<string, unknown>) => Promise<{ toObject: () => RowShape }>>()
const tcFindOne = vi.fn<(filter: Record<string, unknown>) => Promise<RowShape | null>>()
const tcFindById = vi.fn<(id: string) => Promise<RowShape | null>>()
const tcUpdateOne = vi.fn<(
  filter: Record<string, unknown>,
  update: Record<string, unknown>,
) => Promise<{ matchedCount: number; modifiedCount: number }>>()

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    create: (input: Record<string, unknown>) => tcCreate(input),
    findOne: (filter: Record<string, unknown>) => ({
      lean: async () => tcFindOne(filter),
    }),
    findById: (id: string) => ({
      lean: async () => tcFindById(id),
    }),
    updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) =>
      tcUpdateOne(filter, update),
  },
}))

// The repo touches a handful of adjacent modules; stub them with
// no-op shapes so the import chain resolves. None of these are
// exercised by the candidateTestId tests below.
vi.mock('@server/db/models/index.js', () => ({
  Application: {
    findById: () => ({ select: () => ({ lean: async () => null }) }),
  },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseId: async () => null,
  deleteForTestCases: async () => 0,
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  pullTestCaseIds: async () => {},
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: async () => ({ committed: false, removedCount: 0 }),
  upsertCanonicalOnMain: async () => ({ committed: false }),
}))

const { TestCaseRepository } = await import('../caseRepository.js')

const baseInput = {
  workspaceId: 'ws-1',
  planId: 'plan-1',
  applicationId: 'app-1',
  variantId: 'var-1',
  name: 'A sample test',
}

beforeEach(() => {
  tcCreate.mockReset()
  tcFindOne.mockReset()
  tcFindById.mockReset()
  tcUpdateOne.mockReset()
})

describe('testCaseRepo.create — candidateTestId passthrough', () => {
  it('passes candidateTestId through to TestCase.create when set', async () => {
    tcCreate.mockResolvedValue({ toObject: () => ({ ...baseInput, _id: 'tc-1', candidateTestId: 'cand-7' }) })
    const repo = new TestCaseRepository()
    await repo.create({ ...baseInput, candidateTestId: 'cand-7' })
    expect(tcCreate).toHaveBeenCalledTimes(1)
    expect(tcCreate.mock.calls[0][0]).toMatchObject({ candidateTestId: 'cand-7' })
  })

  it('omits candidateTestId from the create payload when input has none (left undefined)', async () => {
    tcCreate.mockResolvedValue({ toObject: () => ({ ...baseInput, _id: 'tc-2' }) })
    const repo = new TestCaseRepository()
    await repo.create({ ...baseInput })
    expect(tcCreate.mock.calls[0][0]).toHaveProperty('candidateTestId', undefined)
  })

  it('returned row carries the candidateTestId the create produced', async () => {
    tcCreate.mockResolvedValue({ toObject: () => ({ ...baseInput, _id: 'tc-3', candidateTestId: 'cand-3' }) })
    const repo = new TestCaseRepository()
    const row = await repo.create({ ...baseInput, candidateTestId: 'cand-3' })
    expect(row.candidateTestId).toBe('cand-3')
  })
})

describe('testCaseRepo.upsertByName — candidateTestId semantics', () => {
  it('insert branch (no existing row) inherits the create passthrough', async () => {
    tcFindOne.mockResolvedValue(null) // no existing row → take the insert path
    tcCreate.mockResolvedValue({ toObject: () => ({ ...baseInput, _id: 'tc-4', candidateTestId: 'cand-new' }) })
    const repo = new TestCaseRepository()
    await repo.upsertByName({ ...baseInput, candidateTestId: 'cand-new' })
    expect(tcCreate).toHaveBeenCalledTimes(1)
    expect(tcCreate.mock.calls[0][0]).toMatchObject({ candidateTestId: 'cand-new' })
  })

  it('update branch preserves existing candidateTestId when input has none', async () => {
    // Existing row was stamped on a prior planner run; this re-plan
    // doesn't supply the field. MUST NOT wipe — attribution stays.
    tcFindOne.mockResolvedValue({ ...baseInput, _id: 'tc-5', candidateTestId: 'cand-prior' })
    tcFindById.mockResolvedValue({ ...baseInput, _id: 'tc-5', candidateTestId: 'cand-prior' })
    tcUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const repo = new TestCaseRepository()
    await repo.upsertByName({ ...baseInput }) // candidateTestId omitted
    const $set = (tcUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }).$set
    expect($set.candidateTestId).toBe('cand-prior')
  })

  it('update branch allows upgrade from absent → set when planner gains new context', async () => {
    // Existing row had no attribution; planner now has retrieval
    // context and can stamp it. Upgrade is fine; only DOWNGRADE
    // (set → undefined) is forbidden by the preserve-existing fallback.
    tcFindOne.mockResolvedValue({ ...baseInput, _id: 'tc-6' }) // existing, no candidateTestId
    tcFindById.mockResolvedValue({ ...baseInput, _id: 'tc-6', candidateTestId: 'cand-late' })
    tcUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const repo = new TestCaseRepository()
    await repo.upsertByName({ ...baseInput, candidateTestId: 'cand-late' })
    const $set = (tcUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }).$set
    expect($set.candidateTestId).toBe('cand-late')
  })

  it('update branch — input value wins when both existing and input have a value', async () => {
    // Edge case: planner re-resolves the source on a re-plan (e.g.
    // retrieval ranking shifted). Trust the latest stamp — it's
    // the most current attribution signal.
    tcFindOne.mockResolvedValue({ ...baseInput, _id: 'tc-7', candidateTestId: 'cand-old' })
    tcFindById.mockResolvedValue({ ...baseInput, _id: 'tc-7', candidateTestId: 'cand-new' })
    tcUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    const repo = new TestCaseRepository()
    await repo.upsertByName({ ...baseInput, candidateTestId: 'cand-new' })
    const $set = (tcUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }).$set
    expect($set.candidateTestId).toBe('cand-new')
  })
})

