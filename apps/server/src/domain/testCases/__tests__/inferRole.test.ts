/**
 * Role selection is STRICT: never silently pick a role when more
 * than one configured role could apply.
 *
 * The bug: `inferRole` returned the FIRST configured role whose name
 * appeared in the test text, so a test mentioning two roles ("Applicant
 * creates a request, Reviewer approves it") resolved by array order —
 * signing in as the wrong persona with no signal at all. And with several
 * roles configured, an untagged authenticated test silently ran signed out.
 *
 * Matching is TOLERANT (case/whitespace-insensitive), selection is
 * STRICT (ambiguity is an explicit state, not a guess).
 *
 * Pure — no Mongo, no filesystem.
 */
import { describe, it, expect } from 'vitest'
import { inferRole, shredPlan } from '../dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

/** A step whose `perform` text feeds the inference haystack. */
const step = (perform: string) => ({ perform, expect: [] })

describe('inferRole — naming exactly one configured role', () => {
  it('uses the single configured role named in the test text', () => {
    expect(inferRole('Applicant submits a request', [], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'role', role: 'Applicant' })
  })

  it('matches the role name regardless of case', () => {
    expect(inferRole('applicant submits a request', [], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'role', role: 'Applicant' })
  })

  it('reads role names out of step text, not just the name', () => {
    expect(inferRole('Submits a request', [step('Reviewer opens the queue')], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'role', role: 'Reviewer' })
  })

  it('does not treat a semantic synonym as naming a role', () => {
    // "the primary user" names no CONFIGURED role. The text does carry an
    // auth signal ("sign-in"), so with >1 role configured this is
    // ambiguous — never a guess at which persona was meant.
    expect(inferRole('The primary user sees the dashboard after sign-in', [], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'ambiguous', candidates: ['Applicant', 'Reviewer'] })
  })
})

describe('inferRole — ambiguity is explicit, never an order-dependent pick', () => {
  it('treats naming TWO configured roles the same as naming none', () => {
    const result = inferRole('Applicant creates a request, Reviewer approves it', [], ['Applicant', 'Reviewer'])
    expect(result).toEqual({ kind: 'ambiguous', candidates: ['Applicant', 'Reviewer'] })
  })

  it('does not depend on the order roles are configured in (the old bug)', () => {
    const forward = inferRole('Applicant creates it, Reviewer approves it', [], ['Applicant', 'Reviewer'])
    const reversed = inferRole('Applicant creates it, Reviewer approves it', [], ['Reviewer', 'Applicant'])
    expect(forward.kind).toBe('ambiguous')
    expect(reversed.kind).toBe('ambiguous')
  })

  it('is ambiguous for an authenticated test that names no role, with >1 role configured', () => {
    expect(inferRole('Dashboard loads after sign-in', [], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'ambiguous', candidates: ['Applicant', 'Reviewer'] })
  })

  it('folds roles that differ only by case into ONE candidate', () => {
    // Two spellings of one role must never read as two candidates.
    expect(inferRole('Dashboard loads after sign-in', [], ['Applicant', 'applicant']))
      .toEqual({ kind: 'role', role: 'Applicant' })
  })
})

describe('inferRole — unchanged paths', () => {
  it('auto-uses the only configured role for an authenticated test', () => {
    expect(inferRole('Dashboard loads after sign-in', [], ['Applicant']))
      .toEqual({ kind: 'role', role: 'Applicant' })
  })

  it('assigns no role to a test that does not look authenticated', () => {
    expect(inferRole('Public landing page renders', [], ['Applicant', 'Reviewer']))
      .toEqual({ kind: 'none' })
    expect(inferRole('Public landing page renders', [], ['Applicant']))
      .toEqual({ kind: 'none' })
  })

  it('assigns no role when the variant has no configured roles', () => {
    expect(inferRole('Dashboard loads after sign-in', [], [])).toEqual({ kind: 'none' })
  })
})

describe('shredPlan — ambiguity surfaces on the result', () => {
  function planWith(testName: string): PlaywrightPlan {
    return {
      suites: [{ name: 'Requests', tests: [{ name: testName, steps: [{ perform: 'do a thing', expect: [] }] }] }],
    } as unknown as PlaywrightPlan
  }

  it('leaves the role unset and reports the test + candidates', () => {
    const result = shredPlan(planWith('Applicant creates it, Reviewer approves it'), ['Applicant', 'Reviewer'])
    expect(result.testCases[0]!.role).toBeUndefined() // never guessed
    expect(result.ambiguousRoles).toEqual([
      { testName: 'Applicant creates it, Reviewer approves it', candidates: ['Applicant', 'Reviewer'] },
    ])
  })

  it('reports nothing when the role resolves', () => {
    const result = shredPlan(planWith('Applicant submits a request'), ['Applicant', 'Reviewer'])
    expect(result.testCases[0]!.role).toBe('Applicant')
    expect(result.ambiguousRoles).toEqual([])
  })

  it('honors an explicit planner tag over inference, even when text is ambiguous', () => {
    const plan = {
      suites: [{
        name: 'Requests',
        tests: [{
          name: 'Applicant creates it, Reviewer approves it',
          role: 'Reviewer', // planner said which one
          steps: [{ perform: 'do a thing', expect: [] }],
        }],
      }],
    } as unknown as PlaywrightPlan
    const result = shredPlan(plan, ['Applicant', 'Reviewer'])
    expect(result.testCases[0]!.role).toBe('Reviewer')
    expect(result.ambiguousRoles).toEqual([]) // tag wins; nothing to ask
  })
})
