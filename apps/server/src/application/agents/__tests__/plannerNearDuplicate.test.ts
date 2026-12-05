/**
 * The `done` handler's near-duplicate check on new prerequisite tests
 * (ADR 0041), `planNearDuplicateProblems`, through the real shared engine
 * (`partitionBySemanticSimilarity`). Only the vectors and the judge's
 * verdict are stood in for: 3-D vectors keep the cases readable, and the
 * engine's own cosine runs over them.
 */
import { describe, it, expect, vi } from 'vitest'

const TEST_MODEL = 'test-embedding-model'

vi.mock('@server/domain/testCases/retrieval/embed.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/retrieval/embed.js')),
  resolveEmbeddingDimensions: () => 3,
  resolveEmbeddingModel: () => TEST_MODEL,
}))

const { planNearDuplicateProblems } = await import('@server/application/agents/planner.js')

const HEAD = 'The plan was not saved. These new prerequisite tests look like tests that already exist. Fix them, then call done again:\n'
const embedded = (vector: number[]) => ({ vector, embeddingModel: TEST_MODEL, embeddingDimensions: 3, embeddedAt: new Date() })
const saved = (name: string, vector: number[], extra: Record<string, unknown> = {}) =>
  ({ _id: `tc-${name}`, name, type: 'test', vector, embeddingModel: TEST_MODEL, embeddingDimensions: 3, ...extra }) as never
const planned = (name: string, stateId: string | undefined, vector: number[] | null) =>
  ({ name, description: name, type: 'test', stateId, mcpSteps: [], vector }) as never

/** Run the check with each planned test's vector, and a judge that answers `verdict`. */
function check(opts: {
  cases: unknown[]
  existing?: unknown[]
  keptNames?: string[]
  verdict?: 'same' | 'different' | null
  judge?: boolean
}) {
  const adjudicate = vi.fn(async () => (opts.verdict === null ? null : { verdict: opts.verdict ?? 'same', reason: 'Both create an employee record.' }))
  const result = planNearDuplicateProblems({
    cases: opts.cases as never,
    existingCases: (opts.existing ?? []) as never,
    keptNames: new Set(opts.keptNames ?? []),
    threshold: 0.9,
    resolveVector: tc => { const v = (tc as unknown as { vector: number[] | null }).vector; return v ? embedded(v) : null },
    adjudicate: opts.judge === false ? undefined : adjudicate as never,
  })
  return { result, adjudicate }
}

describe('planNearDuplicateProblems', () => {
  it('sends back a new prerequisite test judged the same as a saved one with a label, telling it to require that label', async () => {
    const { result } = check({
      cases: [planned('Add a worker', 'worker:exists', [0.99, 0.1, 0])],
      existing: [saved('Create an employee', [1, 0, 0], { stateId: 'employee:exists' })],
    })
    expect(await result).toBe(HEAD
      + '- "Add a worker" looks like the saved test "Create an employee", which already provides "employee:exists". '
      + 'Require "employee:exists" instead of planning another test for it.')
  })

  it('tells it to send a saved test with no label again under its exact name with the label', async () => {
    const { result } = check({
      cases: [planned('Create an employee for other tests', 'employee:exists', [0.99, 0.1, 0])],
      existing: [saved('Create an employee', [1, 0, 0])],
    })
    expect(await result).toBe(HEAD
      + '- "Create an employee for other tests" looks like the saved test "Create an employee". '
      + 'Send "Create an employee" again under its exact name with the label "employee:exists", instead of planning a second test.')
  })

  it('names both of two new tests judged the same, with their labels', async () => {
    const { result } = check({
      cases: [planned('Create an employee', 'employee:exists', [1, 0, 0]), planned('Add a worker', 'worker:exists', [0.99, 0.1, 0])],
    })
    expect(await result).toContain('- "Add a worker" and "Create an employee" look like the same test, but provide different labels ("worker:exists" and "employee:exists").')
  })

  it('counts a saved setup step with a label, and calls it one', async () => {
    const { result } = check({
      cases: [planned('Put in a pending leave request', 'leave:requested', [0.99, 0.1, 0])],
      existing: [saved('Leave is pending', [1, 0, 0], { type: 'fixture', stateId: 'leave:pending' })],
    })
    expect(await result).toContain('looks like the saved setup step "Leave is pending", which already provides "leave:pending"')
  })

  it('never sends a plan back on a close score alone: with the judge off it skips the check', async () => {
    // Close enough that the engine, given no judge, would drop it on score.
    const { result } = check({
      cases: [planned('Add a worker', 'worker:exists', [1, 0, 0])],
      existing: [saved('Create an employee', [1, 0, 0], { stateId: 'employee:exists' })],
      judge: false,
    })
    expect(await result).toBeNull()
  })

  it('sends nothing back without a `same` verdict', async () => {
    const existing = [saved('Create an employee', [1, 0, 0], { stateId: 'employee:exists' })]
    const cases = [planned('Add a worker', 'worker:exists', [0.99, 0.1, 0])]
    expect(await check({ cases, existing, verdict: 'different' }).result).toBeNull()
    // The judge failed: no verdict.
    expect(await check({ cases, existing, verdict: null }).result).toBeNull()
    // The judge is off.
    expect(await check({ cases, existing, judge: false }).result).toBeNull()
    // No vector for the test.
    expect(await check({ cases: [planned('Add a worker', 'worker:exists', null)], existing }).result).toBeNull()
  })

  it('leaves out a saved test sent again under its exact name, and tests with no label', async () => {
    const { result, adjudicate } = check({
      cases: [planned('Create an employee', 'employee:exists', [1, 0, 0]), planned('Search the directory', undefined, [0.99, 0.1, 0])],
      existing: [saved('Create an employee', [1, 0, 0])],
      keptNames: ['Create an employee'],
    })
    expect(await result).toBeNull()
    expect(adjudicate).not.toHaveBeenCalled()
  })
})
