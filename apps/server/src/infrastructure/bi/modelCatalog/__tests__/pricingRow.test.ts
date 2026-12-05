/**
 * Every converted field survives into the row we save.
 *
 * **This regression once shipped.** A change added three capability
 * fields. The converter derived them and the repository saved them, but the
 * persist input was hand-listed in two places and only one copy was
 * updated. Nothing failed: every unit test passed, because each end was
 * tested against its own fixture and nothing tested the join. It surfaced
 * only against real data.
 *
 * So this test walks a row carrying EVERY optional field and asserts each
 * one arrives. A field added to `ConvertedPricingRow` and to the repository
 * but forgotten here now fails, which is the only moment anyone would
 * notice.
 */
import { describe, it, expect } from 'vitest'
import { toPricingRow } from '../pricingRow.js'
import type { ConvertedPricingRow } from '../rateCardConverter.js'

/** A row with every optional field populated, and every value distinct so a
 * transposition shows up as a wrong value rather than a passing test. */
const FULL_ROW: ConvertedPricingRow = {
  namePattern: 'openai:gpt-5.4-mini',
  provider: null,
  inputCentsPer1M: 100,
  outputCentsPer1M: 500,
  cacheWriteCentsPer1M: 125,
  cacheReadCentsPer1M: 10,
  imageInput: true,
  reasoning: true,
  deprecationDate: '2027-01-01',
  maxInputTokens: 400_000,
  listedAt: new Date('2026-01-15T00:00:00Z'),
  toolCallingUpstream: true,
  structuredOutputUpstream: false,
  reasoningEffortReducibleUpstream: true,
}

/** The minimum a converter can produce: the four required fields. */
const BARE_ROW: ConvertedPricingRow = {
  namePattern: 'anthropic:claude-haiku-4-5',
  provider: null,
  inputCentsPer1M: 80,
  outputCentsPer1M: 400,
}

const RATE_CARD = { source: 'litellm', authoritativeCapabilities: true } as const
const AGGREGATOR = { source: 'openrouter', authoritativeCapabilities: false } as const

describe('shaping a converted row for saving', () => {
  it('carries every optional field through, for the rate card', () => {
    const entry = toPricingRow(FULL_ROW, RATE_CARD)

    expect(entry).toMatchObject({
      namePattern: 'openai:gpt-5.4-mini',
      provider: null,
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
      cacheWriteCentsPer1M: 125,
      cacheReadCentsPer1M: 10,
      imageInput: true,
      reasoning: true,
      deprecationDate: '2027-01-01',
      maxInputTokens: 400_000,
      listedAt: FULL_ROW.listedAt,
      toolCallingUpstream: true,
      structuredOutputUpstream: false,
      reasoningEffortReducibleUpstream: true,
    })
  })

  it('carries every optional field through for the aggregator too', () => {
    // The point of the shared builder. Before it, the two sources listed
    // these fields separately and one copy fell behind the other.
    const rateCard = toPricingRow(FULL_ROW, RATE_CARD)
    const aggregator = toPricingRow(FULL_ROW, AGGREGATOR)

    const fieldsOf = (o: object) => Object.keys(o).filter(k => k !== '_authoritativeCapabilities').sort()
    expect(fieldsOf(aggregator)).toEqual(fieldsOf(rateCard))
  })

  it('leaves a field the upstream was silent about ABSENT, not undefined', () => {
    // Tri-state. A fabricated `false` reads as "known unsupported", and
    // the agent capability gate blocks a run on exactly that, so "we were
    // not told" must not arrive looking like "no".
    const entry = toPricingRow(BARE_ROW, RATE_CARD)

    expect('toolCallingUpstream' in entry).toBe(false)
    expect('structuredOutputUpstream' in entry).toBe(false)
    expect('reasoningEffortReducibleUpstream' in entry).toBe(false)
    expect('imageInput' in entry).toBe(false)
    expect('reasoning' in entry).toBe(false)
    expect('listedAt' in entry).toBe(false)
    expect('deprecationDate' in entry).toBe(false)
    expect('maxInputTokens' in entry).toBe(false)
    expect('cacheReadCentsPer1M' in entry).toBe(false)
    expect('cacheWriteCentsPer1M' in entry).toBe(false)
  })

  it('keeps a reported false, which is not the same as silence', () => {
    const entry = toPricingRow(
      { ...BARE_ROW, toolCallingUpstream: false },
      RATE_CARD,
    )

    expect(entry.toolCallingUpstream).toBe(false)
  })

  it('stamps the provenance the source owns', () => {
    expect(toPricingRow(BARE_ROW, RATE_CARD)._source).toBe('litellm')
    expect(toPricingRow(BARE_ROW, AGGREGATOR)._source).toBe('openrouter')
  })

  it('sets the authoritative flag only where the source claims it', () => {
    // True lets the repository UNSET a capability the upstream dropped. A
    // source that does not publish the full set must never wipe one, and
    // the boot seeder never sets it at all.
    expect(toPricingRow(FULL_ROW, RATE_CARD)._authoritativeCapabilities).toBe(true)
    expect('_authoritativeCapabilities' in toPricingRow(FULL_ROW, AGGREGATOR)).toBe(false)
  })

  it('turns an absent provider into an explicit null', () => {
    // The repository's field is `string | null`, where null means "match
    // any adapter". Leaving it undefined would omit the field instead.
    const entry = toPricingRow({ ...BARE_ROW, provider: null }, RATE_CARD)

    expect(entry.provider).toBeNull()
  })
})
