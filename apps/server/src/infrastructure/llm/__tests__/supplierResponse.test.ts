/**
 * What a supplier tells us about its own response.
 *
 * Two things used to be written into the code as one supplier's name:
 * where a reported cost sits, and where cache counts sit. Both fail
 * QUIETLY under a different supplier. A missing cost silently becomes a
 * rate-card estimate, which undoes the work of recording real costs; a
 * missing cache count reads as a cache that never hit. So the
 * tests here are about absence being handled as well as presence.
 *
 * Nothing is mocked. The adapter table is data, and these read it.
 */
import { describe, it, expect } from 'vitest'
import {
  supplierOfMetadata,
  reportedCostOf,
  reportedCostCentsFromHeaders,
  resellsOtherMakers,
  wireModelId,
  knownSuppliers,
} from '../modelClients.js'
import {
  extractReportedCostCents,
  normalizeUsage,
  providerSupportsCacheWriteMetric,
} from '../usage.js'

describe('finding whose response this is', () => {
  it('recognizes a namespace from the answering supplier', () => {
    expect(supplierOfMetadata({ anthropic: { cacheReadInputTokens: 5 } })?.supplier)
      .toBe('anthropic')
    expect(supplierOfMetadata({ openrouter: { usage: { cost: 1 } } })?.supplier)
      .toBe('openrouter')
  })

  it('finds nothing in a blob from nobody we know', () => {
    // Every test double, and any supplier this build does not route to.
    expect(supplierOfMetadata({ mistral: { usage: { cost: 1 } } })).toBeUndefined()
    expect(supplierOfMetadata({})).toBeUndefined()
    expect(supplierOfMetadata(undefined)).toBeUndefined()
  })

  it('is not fooled by a namespace holding something that is not an object', () => {
    expect(supplierOfMetadata({ anthropic: 'nope' })).toBeUndefined()
  })
})

describe('the cost a supplier reports', () => {
  it('reads it from the seller that bills us', () => {
    // Denominated in credits, one credit being one US dollar, so the
    // caller multiplies. The adapter returns the raw figure.
    expect(reportedCostOf({ openrouter: { usage: { cost: 0.0125 } } })).toBe(0.0125)
    expect(extractReportedCostCents({ openrouter: { usage: { cost: 0.0125 } } })).toBe(1.25)
  })

  it('keeps a reported zero, which is a price and not a silence', () => {
    // A free model reports 0. Collapsing that to undefined would send the
    // caller to the rate card and invent a cost for something free.
    expect(extractReportedCostCents({ openrouter: { usage: { cost: 0 } } })).toBe(0)
  })

  it('reports nothing for a supplier that does not report a cost', () => {
    // A direct provider bills an account, not a response. The caller reads
    // undefined as "work it out from the rate card and mark it an
    // estimate".
    expect(extractReportedCostCents({ anthropic: { cacheReadInputTokens: 5 } }))
      .toBeUndefined()
    expect(extractReportedCostCents({ openai: {} })).toBeUndefined()
  })

  it('treats a nonsense figure as no figure', () => {
    for (const cost of [null, 'free', -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(extractReportedCostCents({ openrouter: { usage: { cost } } })).toBeUndefined()
    }
  })
})

describe('the cost a supplier reports on a header', () => {
  // OttoCloud's gateway speaks the OpenAI wire, and @ai-sdk/openai strips the
  // non-standard charge from the body, so the real charge arrives on a
  // response header instead — in integer cents, with no dollar conversion.
  it('reads the charge from the declared header, in cents', () => {
    expect(reportedCostCentsFromHeaders({ 'x-ottocloud-charge-cents': '3' })).toBe(3)
  })

  it('matches the charge header case-insensitively', () => {
    // HTTP header names are case-insensitive; a mixed-case key must still hit.
    expect(reportedCostCentsFromHeaders({ 'X-OttoCloud-Charge-Cents': '5' })).toBe(5)
  })

  it('keeps a header-reported zero, which is a real charge and not a silence', () => {
    expect(reportedCostCentsFromHeaders({ 'x-ottocloud-charge-cents': '0' })).toBe(0)
  })

  it('finds nothing when no declared cost header is present', () => {
    expect(reportedCostCentsFromHeaders({ 'x-other': '5' })).toBeUndefined()
    expect(reportedCostCentsFromHeaders(undefined)).toBeUndefined()
  })

  it('treats a nonsense header value as no figure', () => {
    for (const v of ['free', '-1', '']) {
      expect(reportedCostCentsFromHeaders({ 'x-ottocloud-charge-cents': v })).toBeUndefined()
    }
  })

  it('falls back to the header when the namespace reports no cost', () => {
    // An OttoCloud response looks like an OpenAI one to the SDK: its
    // providerMetadata is namespaced 'openai' and empty, and the charge was
    // stripped from the body. So the cost comes from the header.
    expect(extractReportedCostCents({ openai: {} }, { 'x-ottocloud-charge-cents': '7' })).toBe(7)
  })

  it('prefers the namespace figure over a header when both somehow appear', () => {
    // No supplier declares both today; the precedence is namespace-first.
    expect(
      extractReportedCostCents(
        { openrouter: { usage: { cost: 0.0125 } } },
        { 'x-ottocloud-charge-cents': '999' },
      ),
    ).toBe(1.25)
  })

  it('records the header charge as the real reported cost through normalizeUsage', () => {
    const usage = normalizeUsage(
      { inputTokens: 10, outputTokens: 5 },
      { openai: {} },
      { 'x-ottocloud-charge-cents': '4' },
    )
    expect(usage.reportedCostCents).toBe(4)
  })
})

describe('telling an unmeasured zero from a measured one', () => {
  it('says the direct supplier reports the metric', () => {
    expect(providerSupportsCacheWriteMetric('anthropic:claude-haiku-4-5')).toBe(true)
  })

  it('says a model routed through the aggregator does not', () => {
    // The case that exposed this: cache reads came back in the hundreds
    // of thousands while cache writes read 0, on every aggregator-routed
    // model. The installed provider package does not surface the field, so
    // the 0 was never a measurement.
    expect(providerSupportsCacheWriteMetric('openrouter:anthropic/claude-opus-4.6')).toBe(false)
  })

  it('says no for suppliers that do not bill a separate cache write', () => {
    expect(providerSupportsCacheWriteMetric('openai:gpt-5.4-mini')).toBe(false)
    expect(providerSupportsCacheWriteMetric('google:gemini-2.0-flash')).toBe(false)
  })

  it('claims nothing for a spec it cannot read', () => {
    // Safe direction: assert a measurement only where there is one.
    expect(providerSupportsCacheWriteMetric('')).toBe(false)
    expect(providerSupportsCacheWriteMetric('mistral:large')).toBe(false)
  })
})

describe('how a supplier names its models', () => {
  it('knows which suppliers sell other makers models', () => {
    expect(resellsOtherMakers('openrouter')).toBe(true)
    expect(resellsOtherMakers('ottocloud')).toBe(true)
    expect(resellsOtherMakers('openai')).toBe(false)
    expect(resellsOtherMakers('anthropic')).toBe(false)
    expect(resellsOtherMakers('google')).toBe(false)
  })

  it('gives a reseller a maker prefix when the label has none', () => {
    expect(wireModelId('openrouter', 'text-embedding-3-small'))
      .toBe('openai/text-embedding-3-small')
  })

  it('leaves a label that already names its maker alone', () => {
    expect(wireModelId('openrouter', 'anthropic/claude-haiku-4-5'))
      .toBe('anthropic/claude-haiku-4-5')
  })

  it('passes the label straight through for a supplier that does not resell', () => {
    // The property that makes this safe to call on either lane rather than
    // branching at the call site.
    for (const supplier of knownSuppliers().filter(s => !resellsOtherMakers(s))) {
      expect(wireModelId(supplier, 'text-embedding-3-small'))
        .toBe('text-embedding-3-small')
    }
  })
})
