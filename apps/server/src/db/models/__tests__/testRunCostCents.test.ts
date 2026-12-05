/**
 * A run record saves no cost (ADR 0039).
 *
 * A run's cost lives on its `RunMetrics`, the one record that owns it.
 * The run used to carry a second copy, worked out by a different
 * calculation, and the two disagreed. These pin that the copy is gone, so
 * putting the field back is a test failure rather than a quiet third
 * source.
 *
 * No live Mongo connection: the schema can be inspected in memory.
 */
import { describe, it, expect } from 'vitest'

import { TestRun } from '@server/db/models/TestRun.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'

describe('a run saves no cost of its own', () => {
  it('declares no costCents on the run schema', () => {
    expect(TestRun.schema.path('costCents')).toBeUndefined()
  })

  it('gives a new run no costCents', () => {
    const doc = new TestRun({
      _id: 'run-test-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      templateId: 'tpl-1',
    })
    expect('costCents' in doc.toObject()).toBe(false)
  })

  it('declares no costCents on the execution summary schema', () => {
    expect(RunExecutionSummary.schema.path('costCents')).toBeUndefined()
  })
})
