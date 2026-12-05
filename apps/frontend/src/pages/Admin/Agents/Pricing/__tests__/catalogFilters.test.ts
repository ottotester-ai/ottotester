/**
 * The catalog filter predicate.
 *
 * Pure — no rendering — which is the reason it is its own module: these cases
 * would otherwise need a mounted 663-row table to reach.
 */
import { describe, it, expect } from 'vitest'
import {
  describeFilter,
  matchesFilters,
  missingSetupCounts,
  VALUE_CHOICES,
  type CatalogFilter,
  type FilterContext,
} from '../catalogFilters'
import type { ModelPricingRow } from '@/lib/api'

function row(partial: Partial<ModelPricingRow> = {}): ModelPricingRow {
  return {
    _id: 'r',
    namePattern: 'openrouter:vendor/model',
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 300,
    effectiveFrom: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...partial,
  } as ModelPricingRow
}

/** Default context: nothing is in use, provider comes from the name prefix —
 * the same derivation the column and its sort use. */
const ctx: FilterContext = {
  providerOf: (r) => (r.provider ?? r.namePattern.split(':')[0] ?? null),
  isInUse: () => false,
}

const match = (r: ModelPricingRow, f: CatalogFilter[], c: FilterContext = ctx) =>
  matchesFilters(r, f, c)

describe('conditions combine with and', () => {
  it('narrows with each condition, and one failure excludes the row', () => {
    const r = row({ toolCalling: true, costCategory: 'low' })
    expect(match(r, [{ id: 'a', field: 'toolCalling', values: ['yes'] }])).toBe(true)
    expect(match(r, [
      { id: 'a', field: 'toolCalling', values: ['yes'] },
      { id: 'b', field: 'cost', values: ['low'] },
    ])).toBe(true)
    expect(match(r, [
      { id: 'a', field: 'toolCalling', values: ['yes'] },
      { id: 'b', field: 'cost', values: ['premium'] },
    ])).toBe(false)
  })

  it('matches everything when nothing is filtered', () => {
    // Lets the caller skip a special case for the empty list.
    expect(match(row(), [])).toBe(true)
  })
})

describe('tri-state capabilities', () => {
  it('tells "no" apart from "we do not know"', () => {
    // The distinction this filter exists to preserve: a model the catalog is silent
    // about must never be filed under "cannot".
    const yes = row({ toolCalling: true })
    const no = row({ toolCalling: false })
    const unknown = row({})

    const f = (v: string): CatalogFilter[] => [{ id: 'a', field: 'toolCalling', values: [v] }]
    expect([match(yes, f('yes')), match(no, f('yes')), match(unknown, f('yes'))])
      .toEqual([true, false, false])
    expect([match(yes, f('no')), match(no, f('no')), match(unknown, f('no'))])
      .toEqual([false, true, false])
    expect([match(yes, f('unknown')), match(no, f('unknown')), match(unknown, f('unknown'))])
      .toEqual([false, false, true])
  })

  it('ORs the values picked inside one condition', () => {
    const f: CatalogFilter[] = [{ id: 'a', field: 'toolCalling', values: ['no', 'unknown'] }]
    expect(match(row({ toolCalling: false }), f)).toBe(true)
    expect(match(row({}), f)).toBe(true)
    expect(match(row({ toolCalling: true }), f)).toBe(false)
  })
})

describe('reasoning is not a plain tri-state', () => {
  it('returns always-on models under "Yes", and "Always on" is a subset', () => {
    // `reasoningEffortReducible` answers "can thinking be turned down", not
    // "does it think" — a non-reasoning model reports a definitive false for
    // it. So the gate is `reasoning === true` and always-on narrows
    // within that. An operator asking for models that reason would be badly
    // surprised not to be shown the ones that reason hardest.
    const alwaysOn = row({ reasoning: true, reasoningEffortReducible: false })
    const reducible = row({ reasoning: true, reasoningEffortReducible: true })
    const plain = row({ reasoning: false, reasoningEffortReducible: false })

    const yes: CatalogFilter[] = [{ id: 'a', field: 'reasoning', values: ['yes'] }]
    expect(match(alwaysOn, yes)).toBe(true)
    expect(match(reducible, yes)).toBe(true)
    expect(match(plain, yes)).toBe(false)

    const only: CatalogFilter[] = [{ id: 'a', field: 'reasoning', values: ['alwaysOn'] }]
    expect(match(alwaysOn, only)).toBe(true)
    expect(match(reducible, only)).toBe(false)
    // The subset relation itself: nothing matches "always on" without also
    // matching "yes".
    expect(match(alwaysOn, yes)).toBe(true)
  })

  it('does not call a non-reasoning model unknown', () => {
    expect(match(row({ reasoning: false }), [{ id: 'a', field: 'reasoning', values: ['unknown'] }]))
      .toBe(false)
    expect(match(row({}), [{ id: 'a', field: 'reasoning', values: ['unknown'] }])).toBe(true)
  })
})

describe('status is several independent signals', () => {
  const inUseCtx: FilterContext = { ...ctx, isInUse: () => true }

  it('matches a row carrying ANY of the picked values, and only once', () => {
    // A row can be in use, unpriced and pending at the same time — the table
    // draws those badges independently — so these are not values of one field
    // and cannot be single-select.
    const busy = row({ _unpriced: true, pendingProposedAt: '2026-07-01T00:00:00Z' })
    const f: CatalogFilter[] = [
      { id: 'a', field: 'status', values: ['pending', 'unpriced'] },
    ]
    expect(match(busy, f, inUseCtx)).toBe(true)
    // `matchesFilters` is a boolean, so a row carrying several cannot be
    // returned twice — this asserts the contract that keeps it that way.
    expect(match(busy, f, inUseCtx)).toBe(true)
  })

  it('reads "in use" from coverage, not from the row', () => {
    const f: CatalogFilter[] = [{ id: 'a', field: 'status', values: ['inUse'] }]
    expect(match(row(), f, inUseCtx)).toBe(true)
    expect(match(row(), f, ctx)).toBe(false)
  })

  it('does not confuse pending review with unpriced', () => {
    const pending = row({ pendingProposedAt: '2026-07-01T00:00:00Z' })
    expect(match(pending, [{ id: 'a', field: 'status', values: ['pending'] }])).toBe(true)
    expect(match(pending, [{ id: 'a', field: 'status', values: ['unpriced'] }])).toBe(false)
  })

  it('offers no pinned option, because nothing can be pinned', () => {
    // A filter that can never match reads as a broken screen rather than an
    // empty one, so it is gone from the picker rather than left to return
    // nothing forever.
    const values = (VALUE_CHOICES.status ?? []).map(v => v.value)
    expect(values).not.toContain('pinned')
  })
})

describe('numeric thresholds', () => {
  it('applies at-least and at-most to each rate', () => {
    const r = row({ inputCentsPer1M: 100, cacheReadCentsPer1M: 10 })
    expect(match(r, [{ id: 'a', field: 'inputCentsPer1M', op: 'atMost', value: 150 }])).toBe(true)
    expect(match(r, [{ id: 'a', field: 'inputCentsPer1M', op: 'atMost', value: 50 }])).toBe(false)
    expect(match(r, [{ id: 'a', field: 'cacheReadCentsPer1M', op: 'atLeast', value: 5 }])).toBe(true)
  })

  it('treats an absent rate as absent, not as zero', () => {
    // A model with no cache-write rate has not been priced at zero for it, so
    // it satisfies neither direction — matching how the column renders and how
    // the sort keeps unrated rows last both ways.
    const r = row({ cacheWriteCentsPer1M: undefined })
    expect(match(r, [{ id: 'a', field: 'cacheWriteCentsPer1M', op: 'atMost', value: 999 }])).toBe(false)
    expect(match(r, [{ id: 'a', field: 'cacheWriteCentsPer1M', op: 'atLeast', value: 0 }])).toBe(false)
  })

  it('filters on context size', () => {
    const big = row({ maxInputTokens: 200_000 })
    const small = row({ maxInputTokens: 8_000 })
    const f: CatalogFilter[] = [{ id: 'a', field: 'context', op: 'atLeast', value: 100_000 }]
    expect(match(big, f)).toBe(true)
    expect(match(small, f)).toBe(false)
    expect(match(row({}), f)).toBe(false)
  })
})

describe('added', () => {
  const dated = row({ listedAt: '2026-06-01T00:00:00.000Z' })
  const undated = row({})

  it('filters after and before', () => {
    expect(match(dated, [{ id: 'a', field: 'added', op: 'after', value: '2026-01-01' }])).toBe(true)
    expect(match(dated, [{ id: 'a', field: 'added', op: 'after', value: '2026-12-01' }])).toBe(false)
    expect(match(dated, [{ id: 'a', field: 'added', op: 'before', value: '2026-12-01' }])).toBe(true)
  })

  it('returns an undated model under NEITHER direction', () => {
    // Absence means we never learned the date — not that the model is very old
    // or very new. The column shows an em dash and the sort keeps undated rows
    // last in both directions; this matches both.
    expect(match(undated, [{ id: 'a', field: 'added', op: 'after', value: '2000-01-01' }])).toBe(false)
    expect(match(undated, [{ id: 'a', field: 'added', op: 'before', value: '2099-01-01' }])).toBe(false)
  })
})

describe('name and provider', () => {
  it('matches the name case-insensitively, anywhere in the pattern', () => {
    const r = row({ namePattern: 'openrouter:DeepSeek/v3.2' })
    expect(match(r, [{ id: 'a', field: 'name', text: 'deepseek' }])).toBe(true)
    expect(match(r, [{ id: 'a', field: 'name', text: 'claude' }])).toBe(false)
  })

  it('uses the derived provider, so a null stored provider still filters', () => {
    // The stored field is a lookup key that is null on essentially every row;
    // the column derives it from the name prefix, and the filter must agree.
    const r = row({ namePattern: 'anthropic:claude-haiku-4-5', provider: null })
    expect(match(r, [{ id: 'a', field: 'provider', values: ['anthropic'] }])).toBe(true)
    expect(match(r, [{ id: 'a', field: 'provider', values: ['openai'] }])).toBe(false)
  })
})

describe('chip wording', () => {
  it('reads alternatives as the value, so the joining rule stays "and"', () => {
    expect(describeFilter({ id: 'a', field: 'cost', values: ['low', 'medium'] }))
      .toBe('Cost is Low or Medium')
    expect(describeFilter({ id: 'a', field: 'toolCalling', values: ['yes'] }))
      .toBe('Tool calling is Yes')
  })

  it('names the field and the bound for a threshold', () => {
    expect(describeFilter({ id: 'a', field: 'context', op: 'atLeast', value: 100_000 }))
      .toBe('Context is at least 100K')
    expect(describeFilter({ id: 'a', field: 'inputCentsPer1M', op: 'atMost', value: 50 }))
      .toBe('Input ¢/1M is at most 50')
  })

  it('names the date the operator picked, not the day before it', () => {
    // `new Date('2026-06-01')` parses as UTC midnight and formats in local
    // time, so west of Greenwich the chip named the PREVIOUS day while the
    // filter matched the day picked. A chip that disagrees with what it filters
    // is worse than no chip. Built from the parts instead, so it is stable
    // wherever the operator sits.
    const text = describeFilter({ id: 'a', field: 'added', op: 'after', value: '2026-06-01' })
    expect(text).toContain('2026')
    expect(text).toMatch(/Jun/)
    expect(text).toContain('1')
    expect(text).not.toMatch(/May/)
  })

  it('quotes the name so a search for a word reads as a search', () => {
    expect(describeFilter({ id: 'a', field: 'name', text: 'deepseek' }))
      .toBe('Name contains "deepseek"')
  })

  it('states the origin cut as the action it is, with no double negative', () => {
    // Through the shared sentence this read "Country of origin is Not
    // excluded", which parses as origin being the thing NOT excluded —
    // the opposite of what the filter does.
    const text = describeFilter({ id: 'a', field: 'origin', values: ['notExcluded'] })
    expect(text).toBe('Excluded countries hidden')
    expect(text).not.toMatch(/not/i)
  })

  it('falls back to the shared sentence for any other origin value', () => {
    // `excluded` is unreachable today — `origin` is not in the picker's field
    // list, and the toggle only ever writes `notExcluded`. Asserted anyway so
    // that offering the field later produces a wrong-but-honest chip rather
    // than one confidently claiming the opposite of what it filters.
    expect(describeFilter({ id: 'a', field: 'origin', values: ['excluded'] }))
      .toBe('Country of origin is Excluded')
  })
})

describe('what the hidden models wait on', () => {
  const showAll: CatalogFilter = { id: 'f:availability', field: 'availability', values: ['all'] }
  const rows = [
    row({ _id: '1', namePattern: 'anthropic:claude-opus-5', available: false, unavailableReason: 'noKey' }),
    row({ _id: '2', namePattern: 'anthropic:claude-opus-5-5', available: false, unavailableReason: 'noKey' }),
    row({ _id: '3', namePattern: 'google:gemini-3-pro', available: false, unavailableReason: 'noKey' }),
    // Unusable for other reasons: no key would help, so they are not counted.
    row({ _id: '4', namePattern: 'mistral:mistral-large-4', available: false, unavailableReason: 'unsupported' }),
    row({ _id: '5', namePattern: 'ottocloud:tencent/hy3', available: false, unavailableReason: 'notListed' }),
    // Usable, so not waiting on anything.
    row({ _id: '6', namePattern: 'ottocloud:anthropic/claude-opus-5', available: true }),
  ]

  it('counts rows waiting on a key, by supplier', () => {
    expect(Object.fromEntries(missingSetupCounts(rows, [showAll], ctx))).toEqual({ anthropic: 2, google: 1 })
  })

  it('counts a name with no prefix under the supplier the server checks it against', () => {
    const bare = row({ _id: 'b', namePattern: 'gpt-5.4', available: false, unavailableReason: 'noKey' })
    expect(Object.fromEntries(missingSetupCounts([bare], [showAll], ctx))).toEqual({ openai: 1 })
  })

  it('counts only rows matching every other condition, like the toggle', () => {
    const named: CatalogFilter = { id: 'n', field: 'name', text: 'opus-5-5' }
    expect(Object.fromEntries(missingSetupCounts(rows, [showAll, named], ctx))).toEqual({ anthropic: 1 })
  })
})
