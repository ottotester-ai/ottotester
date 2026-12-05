/**
 * The floor that replaced a prompt rule.
 *
 * A hard "never propose a single-step candidate" shipped as
 * `proposer.system` v7 and failed twice over: a document read under it
 * still produced five, each scored a perfect CQI 100, and on a document
 * where it WAS obeyed it took about half the real coverage with the junk.
 * That prompt is reverted; this is what stands in its place.
 *
 * So most of what follows pins what it must NOT drop. Over-removal is the
 * failure already measured once, and a count of surviving candidates
 * could not tell it apart from working. The last case in the second block
 * pins the floor's own blind spot rather than a guarantee — read it
 * before assuming this catches more than it does.
 */
import { describe, it, expect } from 'vitest'
import { applyTrivialFloor } from '../trivialFloor.js'
import type { ProposedCandidateRaw } from '../proposeCandidates.js'

function candidate(name: string, steps: number | null, tags: string[] = []): ProposedCandidateRaw {
  const step = { expect: [{ kind: 'freeform' as const, description: 'something happens' }] }
  return {
    name,
    description: 'd',
    intent: 'happy-path',
    tags,
    ...(steps === null ? {} : { steps: Array.from({ length: steps }, () => step) }),
  } as ProposedCandidateRaw
}

/** Ordinals that are NOT 0,1,2… so a test cannot pass by accident on an
 * index that happens to equal its position. */
function ordinals(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i * 7 + 3)
}

describe('what it drops', () => {
  it('drops a candidate whose scenario is one action', () => {
    // Reported as a count, never as names: a candidate's name is written
    // from the customer's document and this travels to the server console.
    const res = applyTrivialFloor({
      candidates: [candidate('a', 2), candidate('open the preview', 1), candidate('c', 3)],
      sourceOrdinals: ordinals(3),
    })
    expect(res.candidates.map(c => c.name)).toEqual(['a', 'c'])
    expect(res.droppedCount).toBe(1)
  })
})

describe('what it must not drop', () => {
  it('keeps a candidate with no steps at all', () => {
    // The prompt tells the proposer to omit `steps` when a document is
    // high level, and the planner fills them in. There is no scenario
    // shape here to measure, so this is the prompt's call, not the code's.
    const res = applyTrivialFloor({
      candidates: [candidate('high level', null)],
      sourceOrdinals: [3],
    })
    expect(res.candidates).toHaveLength(1)
    expect(res.droppedCount).toBe(0)
  })

  it('keeps a multi-step candidate tagged navigation', () => {
    // Navigating on the way to asserting something real is fine. Dropping
    // by tag would take genuine tests with it.
    const res = applyTrivialFloor({
      candidates: [candidate('search then open a result', 3, ['navigation', 'search'])],
      sourceOrdinals: [3],
    })
    expect(res.candidates).toHaveLength(1)
  })

  it('keeps a one-step candidate when the source is a defect', () => {
    // A bug that IS one interaction has a correct regression test of one
    // step. The shape is decided by what broke.
    const res = applyTrivialFloor({
      candidates: [candidate('preview opens blank', 1)],
      sourceOrdinals: [3],
      sourceDimension: 'defect',
    })
    expect(res.candidates).toHaveLength(1)
    expect(res.droppedCount).toBe(0)
  })

  it('still applies to an imported requirement', () => {
    // Only defects are exempt. A requirement is a description like any
    // other and is held to the floor.
    const res = applyTrivialFloor({
      candidates: [candidate('one action', 1)],
      sourceOrdinals: [3],
      sourceDimension: 'requirement',
    })
    expect(res.candidates).toHaveLength(0)
  })

  it('lets a trivial scenario through when a navigation step precedes it', () => {
    // The floor's honest limit, pinned so nobody mistakes its scope. A
    // real example: "User Hides Databases Menu" is one action, but the
    // model writes "navigate to the page" as step 1, so the array has two
    // and this cannot see it. That is how models write tests by default,
    // not a corner case.
    //
    // Fixing it would mean deciding whether a step is a preamble, which
    // is judgment. It belongs to the prompt or the rubric. Do NOT widen
    // this function toward it by matching on the word "navigate".
    const res = applyTrivialFloor({
      candidates: [candidate('User Hides Databases Menu', 2)],
      sourceOrdinals: [3],
    })
    expect(res.candidates).toHaveLength(1)
  })
})

describe('ordinal alignment', () => {
  it('filters the ordinals in the same pass as the candidates', () => {
    // The contract that fails silently. `persistCandidateScores` walks
    // these in lockstep with the upsert's ids to map ordinal to candidate,
    // so filtering one list and not the other shifts every pair by the
    // number of drops and lands scores on the wrong candidates.
    const res = applyTrivialFloor({
      candidates: [candidate('a', 2), candidate('b', 1), candidate('c', 3), candidate('d', 1)],
      sourceOrdinals: [3, 10, 17, 24],
    })
    expect(res.candidates.map(c => c.name)).toEqual(['a', 'c'])
    expect(res.sourceOrdinals).toEqual([3, 17])
    expect(res.sourceOrdinals).toHaveLength(res.candidates.length)
  })

  it('returns mismatched input untouched rather than guessing', () => {
    // If the two lists have already drifted before reaching here,
    // filtering them would bake the drift in instead of surfacing it.
    const res = applyTrivialFloor({
      candidates: [candidate('a', 1), candidate('b', 1)],
      sourceOrdinals: [3],
    })
    expect(res.candidates).toHaveLength(2)
    expect(res.sourceOrdinals).toEqual([3])
    expect(res.droppedCount).toBe(0)
  })
})
