/**
 * What the customer views of a run keep: everything but the raw cost. The
 * Runs page's cleanup warning reads two fields through them, each test's
 * `cleanup` and the run's `cleanupWithoutResult`, so a view that copied
 * only the fields it knew would drop the warning without an error.
 */
import { describe, it, expect } from 'vitest'
import { runCreditsUsed, toCustomerRun, toCustomerRunDrillDown, toCustomerRunProgress } from '../customerRunView.js'
import type { TestRunProgress } from '@server/types/index.js'

const cleanup = { expected: true, outcome: 'not-confirmed' as const, unconfirmed: [{ record: 'Casey-1', reason: 'error' as const }] }
const cleanupWithoutResult = [{ test: 'Add a leave type', records: ['Leave-9'] }]

describe('the customer views of a run', () => {
  it('keep the cleanup warning on the live progress, leaving out only the cost', () => {
    const progress = {
      runId: 'run-1', status: 'completed', progress: 100, logs: [], costCents: 12,
      results: [{ id: 't-1', name: 'Add a new employee', status: 'passed', cleanup }],
      cleanupWithoutResult,
    } as unknown as TestRunProgress
    const view = toCustomerRunProgress(progress)
    expect(view).not.toHaveProperty('costCents')
    expect(view.results[0]).toMatchObject({ cleanup })
    expect(view.cleanupWithoutResult).toEqual(cleanupWithoutResult)
  })

  it('keep it on a saved run', () => {
    const run = { _id: 'run-1', costCents: 12, results: [{ name: 'Add a new employee', cleanup }], cleanupWithoutResult }
    const view = toCustomerRun(run as unknown as Parameters<typeof toCustomerRun>[0])
    expect(view).not.toHaveProperty('costCents')
    expect(view).toMatchObject({ results: [{ cleanup }], cleanupWithoutResult })
  })
})

describe('a run cost in AI credits', () => {
  it('is the saved cost, one credit per cent, where credits are on', () => {
    expect(runCreditsUsed(37, true)).toBe(37)
  })

  it('is 0 for a run that cost nothing', () => {
    expect(runCreditsUsed(0, true)).toBe(0)
  })

  it('is absent where credits are off, so raw spend never shows under another name', () => {
    expect(runCreditsUsed(37, false)).toBeUndefined()
  })

  it('is absent when the cost is not known', () => {
    expect(runCreditsUsed(undefined, true)).toBeUndefined()
    expect(runCreditsUsed(Number.NaN, true)).toBeUndefined()
    expect(runCreditsUsed(-1, true)).toBeUndefined()
  })
})

describe('the customer view of a run analytics reply', () => {
  const payload = () => ({
    runMetrics: {
      runId: 'run-1',
      totalCostCents: 37,
      totalTokens: 900,
      byAgent: { planner: { costCents: 12, iters: 3 } },
      byModel: { 'm-1': { costCents: 37, inputTokens: 800 } },
      lateCharges: [{ callId: 'c-1', chargeCents: 1.5 }],
      someLaterFieldCents: 4,
    },
    scoreSummary: { tqi: 80, testCount: 2 },
    creditsUsed: 37,
  })

  it('drops every cent field, at any depth, and the late charges', () => {
    const view = toCustomerRunDrillDown(payload() as unknown as Parameters<typeof toCustomerRunDrillDown>[0])
    expect(JSON.stringify(view)).not.toMatch(/Cents/)
    expect(view.runMetrics).not.toHaveProperty('lateCharges')
  })

  it('keeps everything else, the credits included', () => {
    const view = toCustomerRunDrillDown(payload() as unknown as Parameters<typeof toCustomerRunDrillDown>[0])
    expect(view).toMatchObject({
      creditsUsed: 37,
      scoreSummary: { tqi: 80, testCount: 2 },
      runMetrics: { runId: 'run-1', totalTokens: 900, byAgent: { planner: { iters: 3 } }, byModel: { 'm-1': { inputTokens: 800 } } },
    })
  })

  it('leaves the reply it was given alone', () => {
    const original = payload()
    toCustomerRunDrillDown(original as unknown as Parameters<typeof toCustomerRunDrillDown>[0])
    expect(original.runMetrics.totalCostCents).toBe(37)
    expect(original.runMetrics.byAgent.planner.costCents).toBe(12)
  })
})
