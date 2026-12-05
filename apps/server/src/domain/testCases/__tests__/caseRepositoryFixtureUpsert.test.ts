/**
 * upsertFixturePlanByRole status-decision tests.
 *
 * The bug: the planner re-walks sign-in every run, so a fixture's
 * freshly-captured steps routinely drift from the saved ones. Before the
 * fix, that drift reset an already-`scripted` fixture to `planned`, which
 * stranded it (the generator never rebuilds a passing script, and the
 * fixtures menu hides non-scripted fixtures), blocking every dependent
 * test. The fix: a `scripted` fixture stays `scripted` across step
 * drift; only non-scripted fixtures still reset.
 *
 * These mock the TestCase model (matching caseRepositoryCascade's style)
 * and assert the `status` written by `updateOne`. `materialStepsChanged`
 * runs for real — differing `perform` text makes a step change.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Row = Record<string, unknown> & { _id: string; status?: string }

let existingRow: Row | null = null
let lastUpdate: { filter: Record<string, unknown>; update: { $set: Record<string, unknown> } } | null = null

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    // findFixturePlanByRole now chains `.collation(...)` before
    // `.lean()`. Return a self-chaining stub so both `findOne().lean()` and
    // `findOne().collation().lean()` resolve the same row.
    findOne: (_filter: Record<string, unknown>) => {
      const q = { collation: () => q, lean: async () => existingRow }
      return q
    },
    updateOne: (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
      lastUpdate = { filter, update }
      return Promise.resolve({ acknowledged: true, modifiedCount: 1 })
    },
    findById: (id: string) => ({
      lean: async () => ({ ...(existingRow ?? { _id: id }), ...(lastUpdate?.update.$set ?? {}) }),
    }),
  },
}))

// Side-effect-free stand-ins so importing the repo doesn't drag in the
// git / suite / application machinery the upsert path never touches.
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
// No saved login matches, so roles are stored as given, as before keys.
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({ resolveLoginForRole: async () => null }))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const { testCaseRepo } = await import('../caseRepository.js')

const SAVED_STEPS = [{ perform: 'click Login' }]
const DRIFTED_STEPS = [{ perform: 'click Sign in' }] // different perform → material change

beforeEach(() => {
  existingRow = null
  lastUpdate = null
})

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    variantId: 'v1',
    role: 'Admin',
    name: 'Login as Admin',
    mcpSteps: DRIFTED_STEPS,
    ...overrides,
  } as Parameters<typeof testCaseRepo.upsertFixturePlanByRole>[0]
}

describe('upsertFixturePlanByRole — status on step drift', () => {
  it('keeps a scripted fixture scripted when the planner steps drift', async () => {
    existingRow = { _id: 'fx1', status: 'scripted', mcpSteps: SAVED_STEPS, role: 'Admin', variantId: 'v1' }
    await testCaseRepo.upsertFixturePlanByRole(baseInput())
    expect(lastUpdate?.update.$set.status).toBe('scripted')
  })

  it('still resets a planned fixture (first-time capture) on step drift', async () => {
    existingRow = { _id: 'fx1', status: 'planned', mcpSteps: SAVED_STEPS, role: 'Admin', variantId: 'v1' }
    await testCaseRepo.upsertFixturePlanByRole(baseInput())
    expect(lastUpdate?.update.$set.status).toBe('planned')
  })

  it('leaves a scripted fixture scripted when steps are unchanged', async () => {
    existingRow = { _id: 'fx1', status: 'scripted', mcpSteps: SAVED_STEPS, role: 'Admin', variantId: 'v1' }
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ mcpSteps: SAVED_STEPS }))
    expect(lastUpdate?.update.$set.status).toBe('scripted')
  })

  it('honors an explicit input.status (library copy path) over the drift logic', async () => {
    existingRow = { _id: 'fx1', status: 'planned', mcpSteps: SAVED_STEPS, role: 'Admin', variantId: 'v1' }
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ status: 'scripted', testScriptId: 'ts1' }))
    expect(lastUpdate?.update.$set.status).toBe('scripted')
  })
})
