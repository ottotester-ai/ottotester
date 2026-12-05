/**
 * Unit tests for the OpenRouter pricing converter.
 *
 * Pure functions only — no I/O. Covers the per-token-string → cents/1M
 * math and the full-payload conversion + filtering, including the
 * decisions locked for this feature: ingest the full catalog INCLUDING
 * $0/free models, and emit `openrouter:<id>` namePatterns that align
 * with the rows LiteLLM previously produced for the same models.
 */
import { describe, it, expect } from 'vitest'
import {
  convertAggregatorToRows,
  priceToCentsPer1M,
  type AggregatorCatalogResponse,
} from '@server/infrastructure/bi/modelCatalog/aggregatorConverter.js'

describe('priceToCentsPer1M', () => {
  it('converts a per-token USD string to integer cents per 1M', () => {
    // $0.00001/token → $10/M → 1000 cents/M.
    expect(priceToCentsPer1M('0.00001')).toBe(1000)
    // $0.000003/token → $3/M → 300 cents/M.
    expect(priceToCentsPer1M('0.000003')).toBe(300)
  })

  it('preserves "0" (free models are accurately priced at zero)', () => {
    expect(priceToCentsPer1M('0')).toBe(0)
  })

  it('returns null for missing / non-string / blank / negative / non-numeric', () => {
    expect(priceToCentsPer1M(undefined)).toBeNull()
    expect(priceToCentsPer1M(null)).toBeNull()
    expect(priceToCentsPer1M(0.00001)).toBeNull() // number, not string
    expect(priceToCentsPer1M('')).toBeNull()
    expect(priceToCentsPer1M('  ')).toBeNull()
    expect(priceToCentsPer1M('-0.001')).toBeNull()
    expect(priceToCentsPer1M('abc')).toBeNull()
  })
})

describe('convertAggregatorToRows', () => {
  it('converts a representative payload, including a free ($0) model', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        {
          id: 'anthropic/claude-3.5-sonnet',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: '0.0000003',
            input_cache_write: '0.00000375',
          },
        },
        {
          // Free model — INCLUDED (ingest the full set).
          id: 'meta-llama/llama-3.1-8b-instruct:free',
          pricing: { prompt: '0', completion: '0' },
        },
        {
          id: 'openai/gpt-4o-mini',
          pricing: { prompt: '0.00000015', completion: '0.0000006' },
        },
      ],
    }

    const rows = convertAggregatorToRows(payload, 'openrouter').rows
    expect(rows).toHaveLength(3)

    // Sorted by namePattern; every namePattern is the openrouter:<id> shape.
    expect(rows.map(r => r.namePattern)).toEqual([
      'openrouter:anthropic/claude-3.5-sonnet',
      'openrouter:meta-llama/llama-3.1-8b-instruct:free',
      'openrouter:openai/gpt-4o-mini',
    ])

    const sonnet = rows.find(r => r.namePattern === 'openrouter:anthropic/claude-3.5-sonnet')!
    expect(sonnet.inputCentsPer1M).toBe(300)
    expect(sonnet.outputCentsPer1M).toBe(1500)
    expect(sonnet.cacheReadCentsPer1M).toBe(30)
    expect(sonnet.cacheWriteCentsPer1M).toBe(375)
    expect(sonnet.provider).toBeNull()

    const free = rows.find(r => r.namePattern.endsWith(':free'))!
    expect(free.inputCentsPer1M).toBe(0)
    expect(free.outputCentsPer1M).toBe(0)
    // No cache fields on the free model — omitted, not zero-filled.
    expect(free.cacheReadCentsPer1M).toBeUndefined()
    expect(free.cacheWriteCentsPer1M).toBeUndefined()
  })

  it('drops entries with no id, no pricing block, or missing prompt/completion', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        { pricing: { prompt: '0.000001', completion: '0.000002' } }, // no id
        { id: 'x/no-pricing' }, // no pricing block
        { id: 'x/prompt-only', pricing: { prompt: '0.000001' } }, // missing completion
        { id: 'x/completion-only', pricing: { completion: '0.000001' } }, // missing prompt
        { id: 'x/ok', pricing: { prompt: '0.000001', completion: '0.000002' } },
      ],
    }
    const rows = convertAggregatorToRows(payload, 'openrouter').rows
    expect(rows.map(r => r.namePattern)).toEqual(['openrouter:x/ok'])
  })

  it('dedups repeated ids (first write wins)', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        { id: 'a/dup', pricing: { prompt: '0.000001', completion: '0.000002' } },
        { id: 'a/dup', pricing: { prompt: '0.000009', completion: '0.000009' } },
      ],
    }
    const rows = convertAggregatorToRows(payload, 'openrouter').rows
    expect(rows).toHaveLength(1)
    expect(rows[0].inputCentsPer1M).toBe(100) // first entry's rate
  })

  it('returns [] for a missing or non-array data field (schema drift → fail-safe skip upstream)', () => {
    // Every arm of the result, not just the rows: the reconcile
    // reads `listedIds` to decide what is delisted, and a schema-drift payload
    // that reported an empty listing would look like upstream dropping its
    // entire catalog.
    const empty = { rows: [], listedIds: [], noFixedPrice: [] }
    expect(convertAggregatorToRows({}, 'openrouter')).toEqual(empty)
    expect(convertAggregatorToRows({ data: null } as unknown as AggregatorCatalogResponse, 'openrouter')).toEqual(empty)
    expect(convertAggregatorToRows({ data: 'nope' } as unknown as AggregatorCatalogResponse, 'openrouter')).toEqual(empty)
  })
})

describe('imageInput capability', () => {
  it('derives imageInput from architecture.input_modalities and omits it when absent', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        {
          id: 'openai/gpt-4o',
          pricing: { prompt: '0.000001', completion: '0.000002' },
          architecture: { input_modalities: ['text', 'image'] },
        },
        {
          id: 'meta/llama-text-only',
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'] },
        },
        {
          // No architecture block — capability stays unknown (undefined).
          id: 'x/no-arch',
          pricing: { prompt: '0.000001', completion: '0.000002' },
        },
      ],
    }
    const byPattern = Object.fromEntries(convertAggregatorToRows(payload, 'openrouter').rows.map(r => [r.namePattern, r]))
    expect(byPattern['openrouter:openai/gpt-4o'].imageInput).toBe(true)
    expect(byPattern['openrouter:meta/llama-text-only'].imageInput).toBe(false)
    expect(byPattern['openrouter:x/no-arch'].imageInput).toBeUndefined()
  })
})

describe('capabilities from supported_parameters + context_length', () => {
  const price = { prompt: '0.000001', completion: '0.000002' }

  it('applies the three-state absence rule: present-and-contains, present-and-omits, absent', () => {
    // This is the rule that must match the LiteLLM side exactly. OpenRouter
    // documents `supported_parameters` as exhaustive for the model, which is
    // what makes an omitted item a positive "no" rather than unknown — but
    // an ABSENT array says nothing at all. Two refresh implementations
    // disagreeing about absence is a silent correctness bug, so all three
    // cases are pinned here.
    const payload: AggregatorCatalogResponse = {
      data: [
        {
          id: 'a/has-tools',
          pricing: price,
          supported_parameters: ['tools', 'tool_choice', 'temperature'],
        },
        {
          // Array present but no `tools` entry → known unsupported.
          id: 'a/no-tools',
          pricing: price,
          supported_parameters: ['temperature', 'max_tokens'],
        },
        {
          // No array at all → unknown. Must NOT read as false.
          id: 'a/silent',
          pricing: price,
        },
      ],
    }
    const by = Object.fromEntries(convertAggregatorToRows(payload, 'openrouter').rows.map(r => [r.namePattern, r]))
    expect(by['openrouter:a/has-tools'].toolCallingUpstream).toBe(true)
    expect(by['openrouter:a/no-tools'].toolCallingUpstream).toBe(false)
    expect(by['openrouter:a/silent'].toolCallingUpstream).toBeUndefined()
  })

  it('reads structured_outputs and reasoning_effort from the same array', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        {
          id: 'a/full',
          pricing: price,
          supported_parameters: ['tools', 'structured_outputs', 'reasoning', 'reasoning_effort'],
        },
        {
          // Reasons, but effort cannot be turned down — the risky shape for a
          // token-capped agent loop, and the majority of OpenRouter's
          // reasoning models. Must read `false`, not undefined: the array is
          // present, so its omission is informative.
          id: 'a/always-on-reasoning',
          pricing: price,
          supported_parameters: ['tools', 'reasoning'],
        },
      ],
    }
    const by = Object.fromEntries(convertAggregatorToRows(payload, 'openrouter').rows.map(r => [r.namePattern, r]))
    expect(by['openrouter:a/full'].structuredOutputUpstream).toBe(true)
    expect(by['openrouter:a/full'].reasoningEffortReducibleUpstream).toBe(true)
    expect(by['openrouter:a/always-on-reasoning'].reasoningEffortReducibleUpstream).toBe(false)
  })

  /**
   * Whether a model reasons AT ALL, recorded separately from whether that
   * thinking can be turned down.
   *
   * Only the LiteLLM converter used to write `reasoning`, and it does not
   * cover these models, so 148 that OpenRouter explicitly described were
   * stored as unknown. The gap fell hardest on the shape the file's own
   * comment calls risky: reasons, but cannot be asked to stop.
   */
  it('records that a model reasons, not only that its effort can be reduced', () => {
    const payload: AggregatorCatalogResponse = {
      data: [
        {
          id: 'a/thinks-and-can-be-quieted',
          pricing: price,
          supported_parameters: ['tools', 'reasoning', 'reasoning_effort'],
        },
        {
          // The risky shape. Both facts are now recorded, and they differ.
          id: 'a/thinks-without-limit',
          pricing: price,
          supported_parameters: ['tools', 'reasoning'],
        },
        {
          // Array present and silent on reasoning: a positive no, matching
          // the tri-state rule the file already applies to tool calling.
          id: 'a/plain',
          pricing: price,
          supported_parameters: ['tools'],
        },
        {
          // No array at all: upstream said nothing, so neither do we.
          id: 'a/unknown',
          pricing: price,
        },
      ],
    }
    const by = Object.fromEntries(convertAggregatorToRows(payload, 'openrouter').rows.map(r => [r.namePattern, r]))

    expect(by['openrouter:a/thinks-and-can-be-quieted'].reasoning).toBe(true)
    expect(by['openrouter:a/thinks-and-can-be-quieted'].reasoningEffortReducibleUpstream).toBe(true)

    expect(by['openrouter:a/thinks-without-limit'].reasoning).toBe(true)
    expect(by['openrouter:a/thinks-without-limit'].reasoningEffortReducibleUpstream).toBe(false)

    expect(by['openrouter:a/plain'].reasoning).toBe(false)
    expect(by['openrouter:a/unknown'].reasoning).toBeUndefined()
  })

  it('maps context_length onto maxInputTokens and leaves it undefined when absent', () => {
    // Closes a half-ingestion gap: LiteLLM already populates `maxInputTokens`
    // for its own namespaces, so `openrouter:*` rows were blank for a field
    // that already existed.
    const payload: AggregatorCatalogResponse = {
      data: [
        { id: 'a/big', pricing: price, context_length: 1048576 },
        { id: 'a/none', pricing: price },
      ],
    }
    const by = Object.fromEntries(convertAggregatorToRows(payload, 'openrouter').rows.map(r => [r.namePattern, r]))
    expect(by['openrouter:a/big'].maxInputTokens).toBe(1048576)
    expect(by['openrouter:a/none'].maxInputTokens).toBeUndefined()
  })

  it('reads `created` as a listing date, in seconds', () => {
    // Seconds, not milliseconds. Getting that backwards would not throw — it
    // would quietly date every model to 1970 and sort the column into
    // nonsense, which only an assertion on the value catches.
    const payload: AggregatorCatalogResponse = {
      data: [{ id: 'a/dated', pricing: price, created: 1_753_920_000 }],
    }
    const rows = convertAggregatorToRows(payload, 'openrouter').rows
    expect(rows[0]!.listedAt?.toISOString()).toBe('2025-07-31T00:00:00.000Z')
  })

  it('leaves the listing date undefined when upstream omits or fumbles it', () => {
    // Absent stays unknown, the same rule every optional field here follows.
    // The bounds reject values that would otherwise sort to an extreme: a zero
    // or negative epoch, and a far-future date that would sit atop a
    // newest-first sort forever.
    const payload: AggregatorCatalogResponse = {
      data: [
        { id: 'a/none', pricing: price },
        { id: 'a/zero', pricing: price, created: 0 },
        { id: 'a/negative', pricing: price, created: -1 },
        { id: 'a/absurd', pricing: price, created: 99_999_999_999 },
      ],
    }
    for (const r of convertAggregatorToRows(payload, 'openrouter').rows) {
      expect(r.listedAt, r.namePattern).toBeUndefined()
    }
  })
})
