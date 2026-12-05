/**
 * A finished run's view never shows the in-progress cost as if it were final
 * (ADR 0039).
 *
 * The run is marked finished a moment before its final cost is saved on
 * `RunMetrics`. The run view reads the live progress object, so in that
 * window it would show the in-progress figure next to a finished status,
 * and a caller that reads once (the eval tool) would record it. The view
 * leaves the cost out until it is settled instead.
 *
 * A run that has left memory is served from what was saved, and keeps the
 * tests that may have left data but have no result row.
 */
import { describe, it, expect } from 'vitest'
import { finishedRunView, persistedRunToProgress } from '../orchestrator.js'
import type { TestRunProgress } from '@server/types/index.js'

const progress = (status: TestRunProgress['status'], costCents?: number): TestRunProgress => ({
  runId: 'run-1',
  status,
  progress: status === 'running' ? 50 : 100,
  results: [],
  logs: [],
  ...(costCents !== undefined ? { costCents } : {}),
})

describe('finishedRunView', () => {
  it('shows the in-progress cost while the run is still going', () => {
    expect(finishedRunView(progress('running', 30), false).costCents).toBe(30)
  })

  it('leaves the cost out of a finished run until it is settled', () => {
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      expect(finishedRunView(progress(status, 30), false)).not.toHaveProperty('costCents')
    }
  })

  it('shows the cost once it is settled', () => {
    expect(finishedRunView(progress('completed', 42), true).costCents).toBe(42)
  })

  it('does not change the live progress object', () => {
    const live = progress('completed', 30)
    finishedRunView(live, false)
    expect(live.costCents).toBe(30)
  })
})

describe('persistedRunToProgress', () => {
  const saved = (extra: Record<string, unknown>) => ({ _id: 'run-1', status: 'completed', results: [], ...extra }) as unknown as Parameters<typeof persistedRunToProgress>[0]

  it('keeps the tests that may have left data but have no result row, for a page that reconnects', () => {
    const withoutResult = [{ test: 'Add a leave type', records: ['Leave-9'] }]
    expect(persistedRunToProgress(saved({ cleanupWithoutResult: withoutResult }), undefined)).toMatchObject({
      status: 'completed',
      results: [],
      cleanupWithoutResult: withoutResult,
    })
  })

  it('adds nothing for a run with none', () => {
    expect(persistedRunToProgress(saved({}), undefined)).not.toHaveProperty('cleanupWithoutResult')
  })
})
