/**
 * Locks the run-summary decision predicate: whether a run executed
 * drives the adaptive summary (Planned/Generated vs execution stats) on both
 * the live run view and the results page.
 */
import { describe, it, expect } from 'vitest'
import { runDidExecute, createdTestCount, runStatusWord } from '@/lib/runPhases'

describe('runDidExecute', () => {
  it('is true when the phases include execute (a full run)', () => {
    expect(runDidExecute(['plan', 'generate', 'execute', 'heal'])).toBe(true)
    expect(runDidExecute(['execute'])).toBe(true)
  })

  it('is false when execute was skipped (Run off — plan/generate-only)', () => {
    expect(runDidExecute(['plan', 'generate'])).toBe(false)
    expect(runDidExecute(['plan'])).toBe(false)
    expect(runDidExecute([])).toBe(false)
  })

  it('treats a legacy run (no ranPhases) as executed — keeps the execution view', () => {
    // Runs created before phases were recorded have no ranPhases; defaulting to "executed"
    // means they render exactly as before (no false produced-view flip).
    expect(runDidExecute(undefined)).toBe(true)
  })
})

describe('createdTestCount', () => {
  it('prefers the generated count when scripts were produced', () => {
    expect(createdTestCount({ plannedCount: 12, generatedCount: 9 })).toBe(9)
  })

  it('falls back to planned when generated is 0 (generation-failed / plan-only)', () => {
    // The bug `??` would have caught: generatedCount: 0 is not nullish, so it
    // must NOT report "0 created" when planning produced cases.
    expect(createdTestCount({ plannedCount: 12, generatedCount: 0 })).toBe(12)
    expect(createdTestCount({ plannedCount: 12 })).toBe(12)
  })

  it('is 0 when nothing was planned or generated', () => {
    expect(createdTestCount({})).toBe(0)
    expect(createdTestCount({ plannedCount: 0, generatedCount: 0 })).toBe(0)
  })
})

describe('runStatusWord', () => {
  it('spells the stored cancelled status the American way on screen', () => {
    expect(runStatusWord('cancelled')).toBe('canceled')
  })

  it('shows every other status as stored', () => {
    for (const s of ['pending', 'running', 'completed', 'failed']) expect(runStatusWord(s)).toBe(s)
  })
})
