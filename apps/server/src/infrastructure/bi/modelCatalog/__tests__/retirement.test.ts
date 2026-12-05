import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { refreshCatalogSource } from '@server/infrastructure/bi/modelCatalog/refresh.js'
import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
  type ModelPricingRetirementInput,
  type ModelPricingSightingInput,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

// The public catalogs skip themselves on an install with no key for any
// supplier they price, so these tests run as an install that has both kinds.
beforeEach(() => {
  vi.stubEnv('MODEL_API_KEY_OPENAI', 'test-key')
  vi.stubEnv('MODEL_API_KEY_OPENROUTER', 'test-key')
})
afterEach(() => {
  vi.unstubAllEnvs()
})


/** In-memory repo recording what the reconcile asked for. Uses the same
 * injection seam as `openrouterPricing.test.ts` rather than mocking the
 * module, so the code under test resolves its repository exactly as it does
 * in production. */
class FakeRepo implements Partial<MetricsRepository> {
  public rows: IModelPricing[] = []
  public sightings: ModelPricingSightingInput[] = []
  public retirements: ModelPricingRetirementInput[] = []

  async listModelPricing(): Promise<IModelPricing[]> {
    return this.rows
  }

  async refreshModelPricingFromUpstream(): Promise<'inserted' | 'updated' | 'skipped'> {
    return 'updated'
  }

  async recordModelPricingSightings(input: ModelPricingSightingInput): Promise<void> {
    this.sightings.push(input)
  }

  /** The freshness stamp, recorded so the aborted-pass test can
   * assert it happened anyway. It is deliberately NOT part of the sighting
   * bookkeeping the breaker abandons: a pass that updated prices and then
   * declined to retire anything still checked every row it read. */
  public checked: Array<{ namePatterns: readonly string[]; source: string; when: Date }> = []
  async recordModelPricingChecked(
    input: { namePatterns: readonly string[]; source: 'litellm' | 'openrouter'; when: Date },
  ): Promise<number> {
    this.checked.push(input)
    return input.namePatterns.length
  }

  listings: Array<{ prefix: string; namePatterns: readonly string[]; when: Date }> = []
  async recordModelPricingListed(
    input: { prefix: string; namePatterns: readonly string[]; when: Date },
  ): Promise<number> {
    this.listings.push(input)
    return input.namePatterns.length
  }

  supplierListings: unknown[] = []
  async recordSupplierListing(input: unknown): Promise<void> {
    this.supplierListings.push(input)
  }

  async applyModelPricingRetirement(
    input: ModelPricingRetirementInput,
  ): Promise<{ retired: number; restored: number }> {
    this.retirements.push(input)
    return { retired: input.retire.length, restored: input.restore.length }
  }
}

let repo: FakeRepo

/** One upstream entry. `prompt`/`completion` are the strings OpenRouter sends;
 * `'-1'` is its marker for a router with no fixed rate. */
function entry(id: string, prompt = '0.000001', completion = '0.000002') {
  return { id, pricing: { prompt, completion } }
}

/** A stored row for a model named `openrouter:<id>`. */
function stored(id: string, over: Record<string, unknown> = {}): IModelPricing {
  return {
    namePattern: `openrouter:${id}`,
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 200,
    ...over,
  } as unknown as IModelPricing
}

function mockUpstream(ids: Array<ReturnType<typeof entry>>): void {
  // `text()`, not `json()` — the fetcher reads the body as text so it can
  // report a parse failure with the raw payload in hand.
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: ids }),
  })))
}

/** The single retire/restore call the pass made, or undefined if it made none. */
function retirement(): ModelPricingRetirementInput | undefined {
  return repo.retirements[0]
}

const silent = () => {}

beforeEach(() => {
  repo = new FakeRepo()
  __setMetricsRepositoryForTests(repo as unknown as MetricsRepository)
  vi.unstubAllGlobals()
})

afterEach(() => {
  __resetMetricsRepositoryForTests()
  vi.unstubAllGlobals()
})

describe('a model that stops being listed', () => {
  it('is not retired the first time it goes missing', async () => {
    // One bad page must not empty the catalog, so absence has to repeat.
    repo.rows = [stored('a'), stored('gone')]
    mockUpstream([entry('a')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire ?? []).toEqual([])
    expect(repo.sightings[0]!.missed).toEqual([
      { namePattern: 'openrouter:gone', missedRefreshes: 1 },
    ])
  })

  it('is retired the second time, as delisted', async () => {
    repo.rows = [stored('a'), stored('gone', { _missedRefreshes: 1 })]
    mockUpstream([entry('a')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire).toEqual([
      { namePattern: 'openrouter:gone', reason: 'delisted' },
    ])
  })

  it('has its counter cleared the moment it reappears', async () => {
    repo.rows = [stored('back', { _missedRefreshes: 1 })]
    mockUpstream([entry('back')])

    await refreshCatalogSource('openrouter', silent)

    expect(repo.sightings[0]!.present).toContain('openrouter:back')
    expect(repo.sightings[0]!.missed).toEqual([])
    expect(retirement()?.retire ?? []).toEqual([])
  })

  it('is restored if it comes back after retiring', async () => {
    repo.rows = [
      stored('revenant', { _retiredAt: new Date('2026-01-01'), _retiredReason: 'delisted' }),
    ]
    mockUpstream([entry('revenant')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.restore).toEqual(['openrouter:revenant'])
  })
})

describe('a model upstream can no longer price', () => {
  it('is retired on sight, without waiting two passes', async () => {
    // Unlike a delisting, there is nothing to wait for: the price is gone now,
    // and the stored one is a stale number costing real calls at $0.
    // A priced companion, because a payload yielding ZERO priced rows is
    // treated as schema drift and skipped wholesale — correctly. In life
    // `openrouter/auto` sits among hundreds of priceable models.
    repo.rows = [stored('auto', { inputCentsPer1M: 0, outputCentsPer1M: 0 }), stored('ok')]
    mockUpstream([entry('auto', '-1', '-1'), entry('ok')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire).toEqual([
      { namePattern: 'openrouter:auto', reason: 'noFixedPrice' },
    ])
  })

  it('counts as SEEN, so it never also retires as delisted', async () => {
    // It is still listed; only its price is unquotable. Treating it as absent
    // would advance the miss counter and label it wrongly.
    repo.rows = [stored('auto'), stored('ok')]
    mockUpstream([entry('auto', '-1', '-1'), entry('ok')])

    await refreshCatalogSource('openrouter', silent)

    expect(repo.sightings[0]!.present).toContain('openrouter:auto')
    expect(repo.sightings[0]!.missed).toEqual([])
  })

  it('leaves a genuinely FREE model alone', async () => {
    // The distinction the whole sweep turns on. 17 rows are priced at zero
    // because upstream really does say "0"; keying on the stored zero rather
    // than the negative sentinel would delete every one of them.
    repo.rows = [stored('free', { inputCentsPer1M: 0, outputCentsPer1M: 0 })]
    mockUpstream([entry('free', '0', '0')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire ?? []).toEqual([])
  })
})

describe('the circuit breaker', () => {
  /** 20 stored models, all already at one miss, and an upstream page that
   * dropped half of them — the shape of a truncated response. */
  function truncatedPage() {
    repo.rows = Array.from({ length: 20 }, (_, i) =>
      stored(`m${i}`, { _missedRefreshes: 1 }))
    mockUpstream(Array.from({ length: 10 }, (_, i) => entry(`m${i}`)))
  }

  it('retires nothing when a pass would take more than a tenth of the catalog', async () => {
    truncatedPage()
    await refreshCatalogSource('openrouter', silent)
    expect(repo.retirements).toEqual([])
  })

  it('leaves every miss counter untouched on the aborted pass', async () => {
    // The load-bearing half. If the counters still advanced, the bad page
    // would be remembered and the NEXT pass would retire on it — the breaker
    // would delay the damage rather than prevent it.
    truncatedPage()
    await refreshCatalogSource('openrouter', silent)
    expect(repo.sightings).toEqual([])
  })

  it('still applies the prices from that pass', async () => {
    // Only retirement is abandoned. The rates that did arrive are good.
    truncatedPage()
    const outcome = await refreshCatalogSource('openrouter', silent)
    expect(outcome.status).toBe('applied')
    expect(outcome.updated).toBeGreaterThan(0)
  })

  it('still records that it checked the rows it read', async () => {
    // Why the freshness stamp is its own call rather than part of the
    // sighting bookkeeping above. Prices were updated and every listed row
    // was read, so folding the stamp into the abandoned call would make a
    // working refresh report a catalog nothing had looked at.
    truncatedPage()
    await refreshCatalogSource('openrouter', silent)
    expect(repo.sightings).toEqual([])
    expect(repo.checked).toHaveLength(1)
    expect(repo.checked[0]!.namePatterns.length).toBeGreaterThan(0)
  })

  it('reports what it would have done, and says the pass aborted', async () => {
    truncatedPage()
    const outcome = await refreshCatalogSource('openrouter', silent)
    expect(outcome.retirement?.status).toBe('aborted')
    expect(outcome.retirement?.wouldRetire).toBe(10)
    expect(outcome.retirement?.retired).toBe(0)
  })

  it('names only a bounded sample in the log, not every id', async () => {
    truncatedPage()
    const lines: string[] = []
    await refreshCatalogSource('openrouter', (_l, m) => { lines.push(m) })
    const abort = lines.find(l => l.includes('retirement aborted'))!
    expect(abort).toContain('would have retired 10 of 20 live')
    // Ten would-be retirements, but the message must not grow with the set.
    expect(abort.match(/openrouter:m\d+/g)?.length).toBeLessThanOrEqual(10)
  })

  it('measures the limit against live rows, not rows already retired', async () => {
    // Retired rows cannot retire again, so counting them in the denominator
    // would inflate the allowance as they accumulate — the breaker would guard
    // the live catalog less and less over time.
    //
    // The numbers have to discriminate between the two formulas or this proves
    // nothing: 60 live and 440 retired. Against the 500 total the limit would
    // be 50 and 20 retirements would sail through; against the 60 live ones it
    // is 6, and the pass aborts.
    repo.rows = [
      ...Array.from({ length: 60 }, (_, i) => stored(`live${i}`, { _missedRefreshes: 1 })),
      ...Array.from({ length: 440 }, (_, i) =>
        stored(`old${i}`, { _retiredAt: new Date('2026-01-01'), _retiredReason: 'delisted' })),
    ]
    // 40 of the 60 survive the page; 20 vanish.
    mockUpstream(Array.from({ length: 40 }, (_, i) => entry(`live${i}`)))

    const outcome = await refreshCatalogSource('openrouter', silent)

    expect(outcome.retirement?.status).toBe('aborted')
    expect(outcome.retirement?.wouldRetire).toBe(20)
    expect(repo.retirements).toEqual([])
  })
})

describe('both halves of the breaker limit', () => {
  // The limit is `max(5, floor(live * 0.10))`. Each half was checked against
  // the suite by deleting it and re-running, which is the only way to know
  // what a test actually holds:
  //
  //   • Delete the FLOOR and four existing tests fail — not by design, but
  //     because they use two- and three-row catalogs where a tenth rounds to
  //     zero. That coverage is incidental, so the cases below state it
  //     outright: a small catalog retiring a handful is intended, not a
  //     rounding artifact someone should "fix".
  //
  //   • Delete the PERCENTAGE, hardcoding the limit to 5, and the whole
  //     existing suite passes. That was the real gap. On a 500-model catalog
  //     the limit silently drops from 50 to 5, so any ordinary pass dropping
  //     six models stops retiring anything at all — quietly, forever, with a
  //     green suite. The last case below is the one that catches it.
  //
  // The numbers are chosen to fail against the wrong formula, not merely to
  // pass against the right one.

  it('retires a handful from a catalog too small for the percentage to allow any', async () => {
    // Eight live rows: `floor(8 * 0.10)` is 0, so a percentage-only breaker
    // would abort on a single retirement. The floor permits up to five.
    repo.rows = Array.from({ length: 8 }, (_, i) =>
      stored(`m${i}`, { _missedRefreshes: 1 }))
    mockUpstream(Array.from({ length: 5 }, (_, i) => entry(`m${i}`)))

    const outcome = await refreshCatalogSource('openrouter', silent)

    expect(outcome.retirement?.status).not.toBe('aborted')
    expect(retirement()?.retire).toEqual([
      { namePattern: 'openrouter:m5', reason: 'delisted' },
      { namePattern: 'openrouter:m6', reason: 'delisted' },
      { namePattern: 'openrouter:m7', reason: 'delisted' },
    ])
  })

  it('is a floor, not a blank check — a small catalog losing more than five still aborts', async () => {
    // Six of eight vanish. The floor allows five, so this is still the mass
    // delisting the breaker exists to refuse.
    repo.rows = Array.from({ length: 8 }, (_, i) =>
      stored(`m${i}`, { _missedRefreshes: 1 }))
    mockUpstream(Array.from({ length: 2 }, (_, i) => entry(`m${i}`)))

    const outcome = await refreshCatalogSource('openrouter', silent)

    expect(outcome.retirement?.status).toBe('aborted')
    expect(outcome.retirement?.wouldRetire).toBe(6)
    expect(repo.retirements).toEqual([])
  })

  it('lets the percentage govern once the catalog is big enough to exceed the floor', async () => {
    // A hundred live rows and eight retirements: over the floor of five, under
    // the percentage's ten. A floor-only breaker would abort here, so this
    // pins the other side of the `max` — the two tests together allow only
    // the real formula.
    repo.rows = Array.from({ length: 100 }, (_, i) =>
      stored(`m${i}`, { _missedRefreshes: 1 }))
    mockUpstream(Array.from({ length: 92 }, (_, i) => entry(`m${i}`)))

    const outcome = await refreshCatalogSource('openrouter', silent)

    expect(outcome.retirement?.status).not.toBe('aborted')
    expect(retirement()?.retire).toHaveLength(8)
  })
})

describe('what the pass owns', () => {
  it('retires an operator-pinned row like any other', async () => {
    // Deliberately overturns the source-gated preservation the price upsert
    // uses. Safe only because retirement hides rather than deletes: the pinned
    // rate stays in Mongo and returns with the model.
    repo.rows = [
      stored('pinned', { _missedRefreshes: 1, _source: 'openrouter' }),
    ]
    mockUpstream([entry('other')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire).toEqual([
      { namePattern: 'openrouter:pinned', reason: 'delisted' },
    ])
  })

  it('ignores rows belonging to another source entirely', async () => {
    // Scoped by the `openrouter:` name prefix. A LiteLLM row is absent from
    // every OpenRouter payload by definition and must never retire because of
    // one.
    repo.rows = [
      {
        namePattern: 'anthropic:claude-opus-4-7',
        provider: null,
        inputCentsPer1M: 1500,
        outputCentsPer1M: 7500,
        _missedRefreshes: 1,
      } as unknown as IModelPricing,
    ]
    mockUpstream([entry('a')])

    await refreshCatalogSource('openrouter', silent)

    expect(retirement()?.retire ?? []).toEqual([])
    expect(repo.sightings[0]!.missed).toEqual([])
  })
})
