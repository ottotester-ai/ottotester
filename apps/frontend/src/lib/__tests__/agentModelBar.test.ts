/**
 * The agent bar check behind the "Fits the <Agent>" chip and the assign-time
 * warning. Pure, so the table of cases below is the whole contract: a known
 * miss, an unknown, and a pass must never be confused with each other.
 */
import { describe, it, expect } from 'vitest'
import { barShortfalls, optionFacets, FACET_FITS_AGENT } from '@/lib/agentModelSpec'
import type { AgentModelBar } from '@/lib/api'

const GENERATOR: AgentModelBar = { minContextTokens: 200_000, needs: ['toolCalling', 'reasoning', 'imageInput'] }
const DEDUPER: AgentModelBar = { minContextTokens: 64_000, needs: [] }

const FULL = { toolCalling: true, reasoning: true, imageInput: true, maxInputTokens: 400_000 }

describe('barShortfalls', () => {
  it('finds nothing for a model that meets the whole bar', () => {
    expect(barShortfalls(FULL, GENERATOR)).toEqual([])
  })

  it('reports a context that is too small as a known miss', () => {
    expect(barShortfalls({ ...FULL, maxInputTokens: 128_000 }, GENERATOR)).toEqual([
      { criterion: 'context', known: true },
    ])
  })

  it('counts exactly the bucket size as enough', () => {
    expect(barShortfalls({ ...FULL, maxInputTokens: 200_000 }, GENERATOR)).toEqual([])
  })

  it('tells a known "no" apart from "we do not know"', () => {
    expect(
      barShortfalls({ toolCalling: false, reasoning: undefined, imageInput: true, maxInputTokens: undefined }, GENERATOR),
    ).toEqual([
      { criterion: 'context', known: false },
      { criterion: 'toolCalling', known: true },
      { criterion: 'reasoning', known: false },
    ])
  })

  it('checks only context for an agent whose bar names no capabilities', () => {
    expect(barShortfalls({ toolCalling: false, maxInputTokens: 64_000 }, DEDUPER)).toEqual([])
  })

  it('asks nothing about context when the bar has no context floor', () => {
    expect(barShortfalls({ toolCalling: false }, { minContextTokens: 0, needs: ['toolCalling'] })).toEqual([
      { criterion: 'toolCalling', known: true },
    ])
  })

  it('returns nothing when there is no bar (an older backend)', () => {
    expect(barShortfalls({ toolCalling: false }, undefined)).toEqual([])
  })

  it('reports a capability it cannot check as unknown, never as met', () => {
    expect(barShortfalls(FULL, { minContextTokens: 1, needs: ['somethingNew'] })).toEqual([
      { criterion: 'somethingNew', known: false },
    ])
  })
})

describe('optionFacets — the agent chip', () => {
  it('puts a model in the chip only when it meets the whole bar', () => {
    expect(optionFacets(FULL, GENERATOR)).toContain(FACET_FITS_AGENT)
    expect(optionFacets({ ...FULL, imageInput: undefined }, GENERATOR)).not.toContain(FACET_FITS_AGENT)
  })

  it('never applies the chip without an agent bar', () => {
    expect(optionFacets(FULL)).not.toContain(FACET_FITS_AGENT)
  })
})
