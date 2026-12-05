/**
 * The allowed-kinds filter on the proposer.
 *
 * Two halves, tested separately because they fail differently. The
 * PROMPT asks the model to stay inside the picked kinds; the DISCARD
 * enforces it, because a model does not reliably obey "do not produce
 * X" and a control that silently fails to hold reads as broken.
 *
 * `intent` is REQUIRED in the schema, so the model always
 * classifies. The discard nonetheless keeps a candidate that states no
 * kind — a defensive no-op that can no longer fire from the proposer, but
 * keeps a narrowing filter from becoming a blanket refusal if one ever
 * slips through.
 */
import { describe, it, expect } from 'vitest'
import { buildIntentRestriction } from '@server/application/candidateProposer/proposerPrompt.js'
import { applyIntentFilter } from '@server/application/candidateProposer/proposeCandidates.js'
import { TEST_INTENTS } from '@server/db/models/TestPlan.js'

describe('every kind allowed, the default', () => {
  it('sends no restriction line and keeps every suggestion', () => {
    // What a reference with no kinds of its own is read with: the prompt
    // gets no "ONLY propose" line, and nothing is thrown away.
    expect(buildIntentRestriction(['happy-path', 'negative', 'edge-case'])).toBeNull()
    const all = [
      { name: 'a', description: 'd', intent: 'happy-path' },
      { name: 'b', description: 'd', intent: 'negative' },
      { name: 'c', description: 'd', intent: 'edge-case' },
    ] as Parameters<typeof applyIntentFilter>[0]
    expect(applyIntentFilter(all, ['happy-path', 'negative', 'edge-case'])).toEqual({ kept: all, skipped: 0 })
  })
})

type Candidate = Parameters<typeof applyIntentFilter>[0][number]

function candidate(name: string, intent?: string): Candidate {
  return {
    name,
    description: 'seeded',
    ...(intent ? { intent } : {}),
  } as unknown as Candidate
}

describe('buildIntentRestriction — the prompt half', () => {
  it('says nothing when there is no restriction', () => {
    expect(buildIntentRestriction(undefined)).toBeNull()
    expect(buildIntentRestriction([])).toBeNull()
  })

  it('says nothing when every kind is allowed', () => {
    // A paragraph solemnly permitting everything is noise the model has
    // to read past, and it would make the "all three" case differ from
    // the "never touched the control" case for no reason.
    expect(buildIntentRestriction([...TEST_INTENTS])).toBeNull()
  })

  it('names exactly the picked kinds', () => {
    const out = buildIntentRestriction(['happy-path', 'negative'])
    expect(out).toContain('happy-path')
    expect(out).toContain('negative')
    expect(out).not.toContain('edge-case')
  })

  it('states the discard consequence', () => {
    // The schema already requires an intent, so the paragraph
    // no longer has to demand one — it only names the allowed kinds and
    // that the rest are discarded.
    const out = buildIntentRestriction(['happy-path'])
    expect(out).toMatch(/discarded/)
  })
})

describe('applyIntentFilter — the half that actually holds', () => {
  const three = [
    candidate('happy one', 'happy-path'),
    candidate('negative one', 'negative'),
    candidate('edge one', 'edge-case'),
  ]

  it('keeps everything when there is no restriction', () => {
    expect(applyIntentFilter(three, undefined)).toEqual({ kept: three, skipped: 0 })
    expect(applyIntentFilter(three, [])).toEqual({ kept: three, skipped: 0 })
  })

  it('keeps everything when every kind is allowed', () => {
    expect(applyIntentFilter(three, [...TEST_INTENTS])).toEqual({ kept: three, skipped: 0 })
  })

  it('drops the kinds that were not picked, and counts them', () => {
    const { kept, skipped } = applyIntentFilter(three, ['happy-path'])
    expect(kept.map(c => c.name)).toEqual(['happy one'])
    expect(skipped).toBe(2)
  })

  it('keeps a candidate that states no kind at all (defensive)', () => {
    // The schema requires an intent, so the proposer no longer
    // emits unstated candidates — but the filter stays lenient rather than
    // dropping one if it ever slips through, so a stray never empties a
    // restricted read.
    const withUnstated = [...three, candidate('unstated')]
    const { kept, skipped } = applyIntentFilter(withUnstated, ['happy-path'])
    expect(kept.map(c => c.name)).toEqual(['happy one', 'unstated'])
    expect(skipped).toBe(2)
  })

  it('reports zero rather than dropping when the filter allows what came back', () => {
    const { kept, skipped } = applyIntentFilter(
      [candidate('a', 'happy-path')],
      ['happy-path', 'negative'],
    )
    expect(kept).toHaveLength(1)
    expect(skipped).toBe(0)
  })

  it('handles an empty batch without inventing a count', () => {
    expect(applyIntentFilter([], ['happy-path'])).toEqual({ kept: [], skipped: 0 })
  })
})
