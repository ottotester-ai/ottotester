/**
 * decidePlanningRoute — the planning-phase routing contract.
 *
 * The pick-and-go bypass is retired: a run carrying picked candidates
 * no longer skips the planner to copy their unverified doc steps into
 * TestCases. Picks now SEED the planner — it plans and live-verifies
 * each. These tests pin the one load-bearing guarantee that prevents the
 * bypass from creeping back: the ONLY run that skips planning is a resume
 * run. A run with picks (with or without a free-text prompt) always
 * routes to `'plan'`, exactly like a free-text run.
 *
 * This is the regression test the issue requires: reverting the gating
 * change — reintroducing a `materializeOnly`-style branch that routes
 * picks away from the planner — turns the "picks route to 'plan'" cases
 * red. The route decision is a pure exported predicate so the contract is
 * checkable without driving the whole `orchestrate` pipeline (same
 * testability reason `assertAgentPromptPresent` is exported).
 */
import { describe, it, expect } from 'vitest'
import { decidePlanningRoute } from '../orchestrator.js'
import type { TestRunRequest } from '@server/types/index.js'

/** Minimal request shaped to the predicate's param type. */
function req(o: {
  pickedCandidateIds?: string[]
  aiInstructions?: string
}): Pick<TestRunRequest, 'pickedCandidateIds' | 'aiInstructions'> {
  return o
}

describe('decidePlanningRoute', () => {
  it('resume mode loads the existing plan (does NOT plan)', () => {
    expect(decidePlanningRoute(req({}), true)).toBe('load-existing')
    // Resume wins even if picks/prompt happen to be present.
    expect(decidePlanningRoute(req({ pickedCandidateIds: ['c1'] }), true)).toBe('load-existing')
    expect(decidePlanningRoute(req({ aiInstructions: 'do a thing' }), true)).toBe('load-existing')
  })

  it('a run with picks and NO prompt routes through the planner (the retired bypass case)', () => {
    // This is the exact run that the old `materializeOnly` branch
    // diverted away from the planner. Now it plans. If a future
    // edit reintroduces the bypass for this shape, this case goes red.
    expect(decidePlanningRoute(req({ pickedCandidateIds: ['c1', 'c2'] }), false)).toBe('plan')
  })

  it('a run with picks AND a free-text prompt routes through the planner', () => {
    expect(
      decidePlanningRoute(req({ pickedCandidateIds: ['c1'], aiInstructions: 'also test reset' }), false),
    ).toBe('plan')
  })

  it('a free-text-only run routes through the planner (unchanged)', () => {
    expect(decidePlanningRoute(req({ aiInstructions: 'test the cart' }), false)).toBe('plan')
  })

  it('there is NO non-resume route that skips planning — picks never bypass the planner', () => {
    // Sweep the shapes a non-resume run can take; every one must plan.
    const shapes: Array<Pick<TestRunRequest, 'pickedCandidateIds' | 'aiInstructions'>> = [
      req({}),
      req({ pickedCandidateIds: [] }),
      req({ pickedCandidateIds: ['c1'] }),
      req({ aiInstructions: '' }),
      req({ aiInstructions: 'x' }),
      req({ pickedCandidateIds: ['c1'], aiInstructions: 'x' }),
    ]
    for (const s of shapes) {
      expect(decidePlanningRoute(s, false)).toBe('plan')
    }
  })
})
