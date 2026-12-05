/**
 * Tests for the plan verifier.
 *
 * Pins the seven contract cases:
 *   1. All-tried + test passed → all canonical items `verified`,
 *      finalVerdict `complete`.
 *   2. All-tried + test failed → all canonical items `failed`,
 *      finalVerdict `failed`.
 *   3. Mix of `tried` + `failed`/`abandoned` + test passed →
 *      `verified` + `failed`/`abandoned`, finalVerdict `partial`.
 *   4. Mix + test failed → all canonical items `failed`/`abandoned`,
 *      finalVerdict `failed`.
 *   5. Already-`failed`/`abandoned` items preserved unchanged.
 *   6. `pending` items (agent left work undone) → canonicalized as
 *      `failed` with a synthesized note.
 *   7. `mcpVerifiedDuringExploration` flag survives canonicalization.
 *
 * Plus the contract-violation case: no Playwright result for
 * `testName` → throws `PlanVerifierError`. And the canonical-schema
 * trip: a malformed transformation throws (no silent corruption).
 */
import { describe, it, expect } from 'vitest'
import {
  materializeCanonicalPlan,
  PlanVerifierError,
} from '@server/application/pipeline/planVerifier.js'
import type { AgentEmittedPlan } from '@server/application/agents/plan.js'
import type { TestResult } from '@server/types/index.js'

function passedResult(name: string): TestResult {
  return {
    id: `tr-${name}`,
    runId: 'run-x',
    category: 'crud',
    name,
    status: 'passed',
    steps: [],
    duration: 100,
  } as TestResult
}

function failedResult(name: string, error = 'boom'): TestResult {
  return {
    id: `tr-${name}`,
    runId: 'run-x',
    category: 'crud',
    name,
    status: 'failed',
    steps: [],
    duration: 100,
    error,
  } as TestResult
}

function triedItem(id: string, extras: { mcp?: boolean } = {}): AgentEmittedPlan['items'][number] {
  return {
    id,
    category: 'selector',
    hypothesis: `hypothesis for ${id}`,
    approach: `approach for ${id}`,
    status: 'tried',
    ...(extras.mcp !== undefined ? { mcpVerifiedDuringExploration: extras.mcp } : {}),
  }
}

describe('materializeCanonicalPlan — canonical status mapping', () => {
  it('case 1: all-tried + test passed → all verified, complete', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [triedItem('a'), triedItem('b')],
      finalVerdict: 'complete',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items.map(i => i.status)).toEqual(['verified', 'verified'])
    expect(out.finalVerdict).toBe('complete')
    // outcomeNotes synthesized since the agent emitted none for tried items
    expect(out.items.every(i => Boolean(i.outcomeNotes?.trim()))).toBe(true)
  })

  it('case 2: all-tried + test failed → all failed, failed verdict', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [triedItem('a'), triedItem('b')],
      finalVerdict: 'complete',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [failedResult('t', 'X failed')])
    expect(out.items.map(i => i.status)).toEqual(['failed', 'failed'])
    expect(out.finalVerdict).toBe('failed')
    expect(out.items[0]!.outcomeNotes).toContain('failed in the post-loop verify run')
    expect(out.items[0]!.outcomeNotes).toContain('X failed')
  })

  it('case 3: mix of tried + abandoned + test passed → verified + abandoned, partial', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [
        triedItem('a'),
        {
          id: 'b',
          category: 'selector',
          hypothesis: 'h',
          approach: 'p',
          status: 'abandoned',
          outcomeNotes: 'out of scope for this heal',
        },
      ],
      finalVerdict: 'partial',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items.map(i => i.status)).toEqual(['verified', 'abandoned'])
    expect(out.finalVerdict).toBe('partial')
  })

  it('case 4: mix + test failed → failed + abandoned, failed verdict', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [
        triedItem('a'),
        {
          id: 'b',
          category: 'selector',
          hypothesis: 'h',
          approach: 'p',
          status: 'abandoned',
          outcomeNotes: 'out of scope',
        },
      ],
      finalVerdict: 'partial',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [failedResult('t')])
    expect(out.items.map(i => i.status)).toEqual(['failed', 'abandoned'])
    expect(out.finalVerdict).toBe('failed')
  })

  it('case 5: already-failed/abandoned items preserved unchanged', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [
        {
          id: 'failed-a',
          category: 'selector',
          hypothesis: 'h',
          approach: 'a',
          status: 'failed',
          outcomeNotes: 'agent saw .tr resolve to zero elements',
        },
        {
          id: 'aban-b',
          category: 'selector',
          hypothesis: 'h',
          approach: 'a',
          status: 'abandoned',
          outcomeNotes: 'requires human input',
        },
      ],
      finalVerdict: 'failed',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items.map(i => i.status)).toEqual(['failed', 'abandoned'])
    // Notes pass through verbatim — no synthesis on items the agent already settled.
    expect(out.items[0]!.outcomeNotes).toBe('agent saw .tr resolve to zero elements')
    expect(out.items[1]!.outcomeNotes).toBe('requires human input')
    // No `verified` items → verdict is `failed`.
    expect(out.finalVerdict).toBe('failed')
  })

  it('case 6: pending item canonicalizes to failed with synthesized note', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [
        {
          id: 'p',
          category: 'selector',
          hypothesis: 'h',
          approach: 'a',
          status: 'pending',
        },
      ],
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items[0]!.status).toBe('failed')
    expect(out.items[0]!.outcomeNotes).toMatch(/finalVerdict without acting/)
  })

  it('case 7: mcpVerifiedDuringExploration flag survives canonicalization', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [
        triedItem('a', { mcp: true }),
        triedItem('b', { mcp: false }),
        triedItem('c'),
      ],
      finalVerdict: 'complete',
    }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items[0]!.mcpVerifiedDuringExploration).toBe(true)
    expect(out.items[1]!.mcpVerifiedDuringExploration).toBe(false)
    expect(out.items[2]!.mcpVerifiedDuringExploration).toBeUndefined()
  })
})

describe('materializeCanonicalPlan — contract violations throw', () => {
  it('throws when no Playwright result matches testName', () => {
    const plan: AgentEmittedPlan = {
      summary: 's',
      items: [triedItem('a')],
      finalVerdict: 'complete',
    }
    expect(() =>
      materializeCanonicalPlan({ testName: 'missing', plan }, [passedResult('other')]),
    ).toThrow(PlanVerifierError)
  })

  it('handles an empty-items plan without a verdict', () => {
    const plan: AgentEmittedPlan = { summary: 's', items: [] }
    const out = materializeCanonicalPlan({ testName: 't', plan }, [passedResult('t')])
    expect(out.items).toEqual([])
    expect(out.finalVerdict).toBeUndefined()
  })
})
