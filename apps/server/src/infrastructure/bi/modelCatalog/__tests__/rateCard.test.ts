/**
 * Unit tests for the in-app model-pricing refresh.
 *
 * Two surfaces under test:
 *   - `detectExtremeSwings` — the pure >10x sanity guard. Exercised
 *     directly against in-memory row arrays; no I/O.
 *   - `refreshModelPricingFromUpstreamSource` — the fetch → convert →
 *     guard → upsert orchestration. `fetch` is stubbed; the metrics
 *     repository is the in-memory test double. The focus is the
 *     fail-safe warn-and-skip behavior: a bad fetch, zero rows, and a
 *     tripped swing guard must all leave the existing rates untouched.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  detectExtremeSwings,
  EXTREME_SWING_MULTIPLIER,
  type CurrentRate,
} from '@server/infrastructure/bi/modelCatalog/rateCard.js'
import { refreshCatalogSource } from '@server/infrastructure/bi/modelCatalog/refresh.js'
import type { ConvertedPricingRow } from '@server/infrastructure/bi/modelCatalog/rateCardConverter.js'
import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
  type ModelPricingUpsert,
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


// ───────────────────────── detectExtremeSwings ─────────────────────

describe('detectExtremeSwings', () => {
  const row = (
    namePattern: string,
    inputCentsPer1M: number,
    outputCentsPer1M: number,
  ): ConvertedPricingRow => ({ namePattern, provider: null, inputCentsPer1M, outputCentsPer1M })

  const current = (
    namePattern: string,
    inputCentsPer1M: number,
    outputCentsPer1M: number,
    provider: string | null = null,
  ): CurrentRate => ({ namePattern, provider, inputCentsPer1M, outputCentsPer1M })

  it('flags an input rate that jumped more than 10x', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 1500, 30)],
      [current('openai:gpt-x', 100, 30)],
    )
    expect(swings).toHaveLength(1)
    expect(swings[0]).toMatchObject({ namePattern: 'openai:gpt-x', field: 'input', current: 100, proposed: 1500, ratio: 15 })
  })

  it('flags an output rate that collapsed more than 10x downward', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 100, 5)],
      [current('openai:gpt-x', 100, 600)],
    )
    expect(swings).toHaveLength(1)
    expect(swings[0]).toMatchObject({ field: 'output', current: 600, proposed: 5 })
  })

  it('does NOT flag a normal provider price change (3x — well within the guard)', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 300, 90)],
      [current('openai:gpt-x', 100, 30)],
    )
    expect(swings).toEqual([])
  })

  it('does NOT flag exactly 10x (boundary is strictly greater-than)', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 1000, 300)],
      [current('openai:gpt-x', 100, 30)],
    )
    expect(swings).toEqual([])
  })

  it('does NOT flag a brand-new model with no current row', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-brand-new', 99999, 99999)],
      [current('openai:gpt-x', 100, 30)],
    )
    expect(swings).toEqual([])
  })

  it('does NOT flag against a zero current baseline (discovery placeholder being priced)', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 100, 30)],
      [current('openai:gpt-x', 0, 0)],
    )
    expect(swings).toEqual([])
  })

  it('flags a non-zero rate dropping to free (proposed 0 vs non-zero current)', () => {
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 0, 30)],
      [current('openai:gpt-x', 100, 30)],
    )
    expect(swings).toHaveLength(1)
    expect(swings[0]).toMatchObject({ field: 'input', current: 100, proposed: 0 })
  })

  it('ignores current rows scoped to a non-null provider (converter only emits any-provider rows)', () => {
    // A provider-scoped override row must not be the comparison
    // baseline — the upstream refresh only touches provider:null rows.
    const swings = detectExtremeSwings(
      [row('openai:gpt-x', 5000, 5000)],
      [current('openai:gpt-x', 1, 1, 'openai')],
    )
    expect(swings).toEqual([])
  })

  it('reports multiple swings across both fields', () => {
    const swings = detectExtremeSwings(
      [row('a', 5000, 1), row('b', 100, 30)],
      [current('a', 1, 1000), current('b', 100, 30)],
    )
    expect(swings).toHaveLength(2)
    expect(swings.map(s => s.field).sort()).toEqual(['input', 'output'])
  })

  it('honors a custom multiplier', () => {
    // 3x swing — tripped under a multiplier of 2, clean under 10.
    expect(detectExtremeSwings([row('a', 300, 30)], [current('a', 100, 30)], 2)).toHaveLength(1)
    expect(detectExtremeSwings([row('a', 300, 30)], [current('a', 100, 30)], 10)).toEqual([])
  })
})

// ───────────────── refreshModelPricingFromUpstreamSource ────────────

/** Minimal in-memory `MetricsRepository` — only the pricing methods
 * the refresh path touches are implemented; everything else throws so
 * accidental cross-wiring is loud. */
/** Every non-rate field the upstream sync can carry onto a row.
 *
 * ONE list, used by both the insert and the update branch of the fake below.
 * It used to be two hand-written lists, which is the same shape of mistake this
 * file now exists to catch: a change added three capability fields, the real
 * converter derived them and the real repository stored them, but the entry
 * assembled in `upstreamPricing.ts` in between never listed them — so they were
 * dropped in transit and every test still passed, because the fake did not list
 * them either. A fixture that mirrors the code it is checking cannot fail
 * against it. Add a field here when the sync learns to carry one. */
const CAPABILITY_FIELDS = [
  'imageInput',
  'reasoning',
  'deprecationDate',
  'maxInputTokens',
  'toolCallingUpstream',
  'structuredOutputUpstream',
  'reasoningEffortReducibleUpstream',
] as const

/** The capability fields actually present on this entry, so absent stays
 * absent — the "unknown is not false" rule the whole feature rests on. */
function capabilitiesOf(entry: ModelPricingUpsert): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of CAPABILITY_FIELDS) {
    const v = (entry as unknown as Record<string, unknown>)[f]
    if (v !== undefined) out[f] = v
  }
  return out
}

class FakeRepo implements Partial<MetricsRepository> {
  public rows = new Map<string, IModelPricing>()
  /** When set, `refreshModelPricingFromUpstream` throws for this
   * namePattern — used to exercise the per-row failure counter. */
  public throwOnPattern: string | null = null

  private key(namePattern: string, provider: string | null): string {
    return `${namePattern}|${provider ?? ''}`
  }

  seed(namePattern: string, inputCentsPer1M: number, outputCentsPer1M: number): void {
    this.rows.set(this.key(namePattern, null), {
      _id: `id-${this.rows.size}`,
      namePattern,
      provider: null,
      inputCentsPer1M,
      outputCentsPer1M,
      _source: 'litellm',
      _unpriced: false,
    } as IModelPricing)
  }

  async listModelPricing(): Promise<IModelPricing[]> {
    return [...this.rows.values()]
  }

  /** What the pass told the repository it had checked. Recorded
   * rather than applied: the field write is Mongo's job and is pinned in
   * `pricingChecked.integration.test.ts`. What matters here is that the
   * runner calls it with the right names and the right source. */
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

  async aggregateInUseModels(): Promise<Awaited<ReturnType<MetricsRepository['aggregateInUseModels']>>> {
    // Stub — upstream-refresh tests don't exercise the coverage
    // aggregation; the dedicated pricingCoverage tests do.
    return []
  }

  async refreshModelPricingFromUpstream(
    entry: ModelPricingUpsert,
  ): Promise<'inserted' | 'updated' | 'skipped'> {
    if (this.throwOnPattern && entry.namePattern === this.throwOnPattern) {
      throw new Error('simulated upsert failure')
    }
    const k = this.key(entry.namePattern, entry.provider)
    const existing = this.rows.get(k)
    if (!existing) {
      this.rows.set(k, {
        _id: `id-${this.rows.size}`,
        namePattern: entry.namePattern,
        provider: entry.provider,
        inputCentsPer1M: entry.inputCentsPer1M,
        outputCentsPer1M: entry.outputCentsPer1M,
        _source: 'litellm',
          _unpriced: false,
        ...capabilitiesOf(entry),
      } as IModelPricing)
      return 'inserted'
    }
    if (existing._source !== 'litellm') return 'skipped'
    existing.inputCentsPer1M = entry.inputCentsPer1M
    existing.outputCentsPer1M = entry.outputCentsPer1M
    // Mirror the real repo's capability handling: set a present
    // capability, and — when the authoritative sync omits one — unset it.
    const caps = existing as unknown as Record<string, unknown>
    const present = capabilitiesOf(entry)
    for (const f of CAPABILITY_FIELDS) {
      if (f in present) caps[f] = present[f]
      else if (entry._authoritativeCapabilities) delete caps[f]
    }
    return 'updated'
  }

  async setModelPricingPendingSwing(entry: ModelPricingUpsert): Promise<'stashed' | 'skipped'> {
    const existing = this.rows.get(this.key(entry.namePattern, entry.provider))
    if (!existing) return 'skipped'
    if (existing._source !== (entry._source ?? 'litellm')) return 'skipped'
    existing.pendingInputCentsPer1M = entry.inputCentsPer1M
    existing.pendingOutputCentsPer1M = entry.outputCentsPer1M
    existing.pendingProposedAt = new Date()
    return 'stashed'
  }
}

/** Build an upstream-shaped JSON map. Rates are in USD-per-token; the
 * converter multiplies by 1e8 to reach cents-per-1M. */
function upstreamEntry(inputUsd: number, outputUsd: number) {
  return {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: inputUsd,
    output_cost_per_token: outputUsd,
  }
}

const originalFetch = globalThis.fetch

/** Stub `fetch` to return `body` as JSON with HTTP 200. */
function stubFetchJson(body: unknown): void {
  globalThis.fetch = vi.fn(async () =>
    new Response(JSON.stringify(body), { status: 200 }),
  ) as typeof fetch
}

describe('refreshModelPricingFromUpstreamSource', () => {
  let repo: FakeRepo
  let logs: Array<{ level: string; msg: string }>
  const log = (level: 'info' | 'warn', msg: string) => logs.push({ level, msg })

  beforeEach(() => {
    repo = new FakeRepo()
    __setMetricsRepositoryForTests(repo as unknown as MetricsRepository)
    logs = []
  })

  afterEach(() => {
    __resetMetricsRepositoryForTests()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('applies the refresh when upstream data is sound', async () => {
    // $0.15/M input, $0.60/M output → 15 / 60 cents per 1M.
    stubFetchJson({ 'gpt-4o-mini': upstreamEntry(1.5e-7, 6e-7) })
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.inserted).toBe(1)
    const row = repo.rows.get('openai:gpt-4o-mini|')
    expect(row?.inputCentsPer1M).toBe(15)
    expect(row?.outputCentsPer1M).toBe(60)
  })

  it('threads the imageInput capability from upstream through to the stored row', async () => {
    stubFetchJson({
      'gpt-4o': { ...upstreamEntry(1.5e-7, 6e-7), supports_vision: true },
    })
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('applied')
    expect(repo.rows.get('openai:gpt-4o|')?.imageInput).toBe(true)
  })

  it('threads tool calling / structured output / reasoning effort through to the stored row', async () => {
    // The regression this pins: the converter derived these and the repository
    // stored them, but the entry assembled between the two omitted them, so
    // every `litellm` row reached Mongo with its capabilities missing. Caught
    // against real data, not by the suite — which is why the assertion lives
    // here, on the seam that dropped them.
    stubFetchJson({
      'gpt-5.7': {
        ...upstreamEntry(5e-6, 3e-5),
        supports_function_calling: true,
        supports_response_schema: true,
        supports_minimal_reasoning_effort: true,
      },
    })
    await refreshCatalogSource('litellm', log)
    const row = repo.rows.get('openai:gpt-5.7|') as unknown as Record<string, unknown>
    expect(row?.toolCallingUpstream).toBe(true)
    expect(row?.structuredOutputUpstream).toBe(true)
    expect(row?.reasoningEffortReducibleUpstream).toBe(true)
  })

  it('leaves a capability upstream never mentioned as UNKNOWN, not false', async () => {
    // The distinction the picker's three-state badge is built on: a model we
    // have no information about must not be presented as one that cannot.
    stubFetchJson({ 'quiet-model': upstreamEntry(1e-6, 2e-6) })
    await refreshCatalogSource('litellm', log)
    const row = repo.rows.get('openai:quiet-model|') as unknown as Record<string, unknown>
    expect(row).toBeDefined()
    expect(row.toolCallingUpstream).toBeUndefined()
  })

  it('threads reasoning / deprecation / context through to the stored row', async () => {
    stubFetchJson({
      'gpt-5.6': {
        ...upstreamEntry(5e-6, 3e-5),
        supports_reasoning: true,
        deprecation_date: '2027-01-01',
        max_input_tokens: 1_050_000,
      },
    })
    await refreshCatalogSource('litellm', log)
    const row = repo.rows.get('openai:gpt-5.6|')
    expect(row?.reasoning).toBe(true)
    expect(row?.deprecationDate).toBe('2027-01-01')
    expect(row?.maxInputTokens).toBe(1_050_000)
  })

  it('unsets a capability the authoritative sync stops sending, so no stale Frontier input lingers', async () => {
    // Existing row carried a high context window + reasoning from a prior
    // refresh; the current upstream returns the model WITHOUT them.
    repo.seed('openai:gpt-x', 500, 3000)
    const before = repo.rows.get('openai:gpt-x|')! as unknown as Record<string, unknown>
    before.maxInputTokens = 1_000_000
    before.reasoning = true
    stubFetchJson({ 'gpt-x': upstreamEntry(5e-6, 3e-5) })
    await refreshCatalogSource('litellm', log)
    const after = repo.rows.get('openai:gpt-x|')!
    expect(after.maxInputTokens).toBeUndefined()
    expect(after.reasoning).toBeUndefined()
  })

  it('updates an existing row and reports the count', async () => {
    repo.seed('openai:gpt-4o-mini', 10, 40)
    stubFetchJson({ 'gpt-4o-mini': upstreamEntry(1.5e-7, 6e-7) })
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.updated).toBe(1)
    expect(repo.rows.get('openai:gpt-4o-mini|')?.inputCentsPer1M).toBe(15)
  })

  it('fails — keeping existing rates — when the fetch fails', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('network unreachable') }) as typeof fetch
    repo.seed('openai:gpt-4o-mini', 10, 40)
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('upstream fetch failed')
    // Existing rate untouched.
    expect(repo.rows.get('openai:gpt-4o-mini|')?.inputCentsPer1M).toBe(10)
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('keeping existing rates'))).toBe(true)
  })

  it('fails on an HTTP non-2xx response', async () => {
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 503 })) as typeof fetch
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('HTTP 503')
  })

  it('warns and skips when the converter produces zero rows (upstream schema drift)', async () => {
    // An upstream payload with no recognized providers → zero rows.
    stubFetchJson({ 'some-bedrock-model': { litellm_provider: 'bedrock', mode: 'chat', input_cost_per_token: 1e-7, output_cost_per_token: 1e-7 } })
    repo.seed('openai:gpt-4o-mini', 10, 40)
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toContain('zero rows')
    expect(repo.rows.get('openai:gpt-4o-mini|')?.inputCentsPer1M).toBe(10)
  })

  it('stashes the swing row as pending for admin review and applies the rest', async () => {
    // Existing rate 15 cents/1M; upstream proposes 1500 (100x jump) —
    // exactly the unit-of-measurement regression the guard catches.
    // The whole batch used to abort; now the suspect row is
    // stashed in the pending* fields and the second sound row applies
    // normally on the same tick.
    repo.seed('openai:gpt-4o-mini', 15, 60)
    repo.seed('openai:gpt-sound', 100, 100)
    stubFetchJson({
      'gpt-4o-mini': upstreamEntry(1.5e-5, 6e-7), // input 1500 cents/1M → 100x
      'gpt-sound': upstreamEntry(1e-6, 1e-6), // 100 cents/1M → unchanged
    })
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.pending).toBe(1)
    expect(outcome.swings).toHaveLength(1)
    expect(outcome.swings[0].namePattern).toBe('openai:gpt-4o-mini')

    // The swing row's LIVE rates are unchanged; the pending field
    // carries the proposed value so the admin can review.
    const swingRow = repo.rows.get('openai:gpt-4o-mini|')
    expect(swingRow?.inputCentsPer1M).toBe(15)
    expect(swingRow?.pendingInputCentsPer1M).toBe(1500)
    expect(swingRow?.pendingProposedAt).toBeInstanceOf(Date)

    // The non-swing row is unchanged because the upstream price was
    // unchanged — the test's point is just that it stays priced.
    expect(repo.rows.get('openai:gpt-sound|')?.inputCentsPer1M).toBe(100)

    // Per-row warning is logged for the swing, and a one-line summary
    // names the pending count so the operator sees it in the log.
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('stashed for admin review'))).toBe(true)
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('await admin review'))).toBe(true)
    // Multiplier constant stays referenced so the test fails loudly if
    // someone renames it.
    expect(EXTREME_SWING_MULTIPLIER).toBeGreaterThan(0)
  })

  it('counts per-row upsert failures without aborting the rest of the batch', async () => {
    repo.throwOnPattern = 'openai:gpt-bad'
    stubFetchJson({
      'gpt-good': upstreamEntry(1.5e-7, 6e-7),
      'gpt-bad': upstreamEntry(1.5e-7, 6e-7),
    })
    const outcome = await refreshCatalogSource('litellm', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.inserted).toBe(1)
    expect(outcome.failed).toBe(1)
  })
})

describe('recording what the pass checked', () => {
  let repo: FakeRepo
  const log = () => {}

  beforeEach(() => {
    repo = new FakeRepo()
    __setMetricsRepositoryForTests(repo as unknown as MetricsRepository)
  })
  afterEach(() => {
    __resetMetricsRepositoryForTests()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('names every model upstream listed, including one it could not price', async () => {
    // The rate-less entry yields no row to write, so the per-write stamp
    // never reaches it. It was still checked, and this is the call that says
    // so — which is the whole reason the stamp is a separate pass.
    stubFetchJson({
      'gpt-4o-mini': upstreamEntry(1.5e-7, 6e-7),
      'no-rates': { litellm_provider: 'openai', mode: 'chat' },
    })

    await refreshCatalogSource('litellm', log)

    expect(repo.checked).toHaveLength(1)
    expect(repo.checked[0]!.namePatterns).toEqual(['openai:gpt-4o-mini', 'openai:no-rates'])
  })

  it('claims the pass only for its own source', async () => {
    // A LiteLLM pass says nothing about an OpenRouter row. Stamping one would
    // report the catalog fresh while nothing had looked at it.
    stubFetchJson({ 'gpt-4o-mini': upstreamEntry(1.5e-7, 6e-7) })

    await refreshCatalogSource('litellm', log)

    expect(repo.checked[0]!.source).toBe('litellm')
  })

  it('records nothing when the fetch failed', async () => {
    // Nothing was checked, so nothing may claim to have been. A stamp here
    // would make an outage look like a healthy catalog.
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch

    const outcome = await refreshCatalogSource('litellm', log)

    expect(outcome.status).toBe('failed')
    expect(repo.checked).toHaveLength(0)
  })
})
