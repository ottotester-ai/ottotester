/**
 * Unit tests for the OpenRouter in-app pricing refresh.
 *
 * Surface under test: `refreshOpenRouterPricingSource` — the fetch →
 * convert → swing-guard → upsert orchestration. `fetch` is stubbed; the
 * metrics repository is an in-memory double whose upsert gate mirrors the
 * real `_source`-parameterized behavior. The focus is (a) the fail-safe
 * warn-and-skip posture shared with the LiteLLM source, and (b) that rows
 * are stamped with `_source: 'openrouter'` so the two sources stay
 * non-overlapping.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { refreshCatalogSource } from '@server/infrastructure/bi/modelCatalog/refresh.js'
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


/** In-memory repo whose `refreshModelPricingFromUpstream` gate honors
 * `entry._source` — mirroring the real parameterized impl, so an
 * OpenRouter refresh (source 'openrouter') updates only 'openrouter'
 * rows. Only the pricing methods the refresh touches are implemented. */
class FakeRepo implements Partial<MetricsRepository> {
  public rows = new Map<string, IModelPricing>()

  private key(namePattern: string, provider: string | null): string {
    return `${namePattern}|${provider ?? ''}`
  }

  seed(namePattern: string, inputCentsPer1M: number, outputCentsPer1M: number, source: IModelPricing['_source'] = 'openrouter'): void {
    this.rows.set(this.key(namePattern, null), {
      _id: `id-${this.rows.size}`,
      namePattern,
      provider: null,
      inputCentsPer1M,
      outputCentsPer1M,
      _source: source,
      _unpriced: false,
    } as IModelPricing)
  }

  /** The refresh also reconciles retirement after upserting prices, so
   * this double has to answer those calls. Inert on purpose: what retires is
   * pinned in `openrouterRetirement.test.ts`; these tests are about the price
   * upsert and would only be made noisier by asserting on it here. */
  retirements: unknown[] = []
  async recordModelPricingSightings(): Promise<void> {}

  /** What the pass told the repository it had checked. Recorded
   * rather than applied — the field write is Mongo's job and is pinned in
   * `pricingChecked.integration.test.ts`. */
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

  async applyModelPricingRetirement(input: unknown): Promise<{ retired: number; restored: number }> {
    this.retirements.push(input)
    return { retired: 0, restored: 0 }
  }

  async listModelPricing(): Promise<IModelPricing[]> {
    return [...this.rows.values()]
  }

  async aggregateInUseModels(): Promise<Awaited<ReturnType<MetricsRepository['aggregateInUseModels']>>> {
    return []
  }

  /** Every payload handed to the repo, so a test can assert what the sync
   * ACTUALLY sends rather than what this fake bothers to store.
   *
   * That distinction is the point: the fake copies only the rate fields, so a
   * field dropped between the converter and the repo would be invisible in the
   * stored row. That exact bug once shipped on the LiteLLM path — the
   * converter derived three capability fields, the repository persisted them,
   * and the hand-listed payload in between omitted them. Nothing failed. */
  seen: ModelPricingUpsert[] = []

  async refreshModelPricingFromUpstream(
    entry: ModelPricingUpsert,
  ): Promise<'inserted' | 'updated' | 'skipped'> {
    this.seen.push(entry)
    const source = entry._source ?? 'litellm'
    const k = this.key(entry.namePattern, entry.provider)
    const existing = this.rows.get(k)
    if (!existing) {
      this.rows.set(k, {
        _id: `id-${this.rows.size}`,
        namePattern: entry.namePattern,
        provider: entry.provider,
        inputCentsPer1M: entry.inputCentsPer1M,
        outputCentsPer1M: entry.outputCentsPer1M,
        _source: source,
          _unpriced: false,
      } as IModelPricing)
      return 'inserted'
    }
    // Source-gated update — only this source's own, non-overridden rows.
    if (existing._source !== source) return 'skipped'
    existing.inputCentsPer1M = entry.inputCentsPer1M
    existing.outputCentsPer1M = entry.outputCentsPer1M
    return 'updated'
  }
}

/** Build an OpenRouter `/models`-shaped payload from id → [promptUsd,
 * completionUsd] per-token string pairs. */
function orPayload(entries: Record<string, [string, string]>) {
  return {
    data: Object.entries(entries).map(([id, [prompt, completion]]) => ({
      id,
      pricing: { prompt, completion },
    })),
  }
}

const originalFetch = globalThis.fetch

/**
 * Answer the two catalogs differently.
 *
 * The general listing and the embedding listing are separate endpoints,
 * and `stubFetchJson` answers both with the same body, which cannot show
 * that either is read. This routes on the URL so a test can give each one
 * its own payload, or make one of them fail.
 */
function stubFetchByUrl(bodies: {
  general?: unknown
  embeddings?: unknown
  embeddingsStatus?: number
}): void {
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.includes('/embeddings/models')) {
      if (bodies.embeddingsStatus && bodies.embeddingsStatus !== 200) {
        return new Response('nope', { status: bodies.embeddingsStatus })
      }
      return new Response(JSON.stringify(bodies.embeddings ?? { data: [] }), { status: 200 })
    }
    return new Response(JSON.stringify(bodies.general ?? { data: [] }), { status: 200 })
  }) as typeof globalThis.fetch
}

function stubFetchJson(body: unknown): void {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch
}

describe('refreshOpenRouterPricingSource', () => {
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

  it('applies the refresh and stamps _source: openrouter', async () => {
    // $3/M input, $15/M output → 300 / 1500 cents per 1M.
    stubFetchJson(orPayload({ 'anthropic/claude-3.5-sonnet': ['0.000003', '0.000015'] }))
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.inserted).toBe(1)
    const row = repo.rows.get('openrouter:anthropic/claude-3.5-sonnet|')
    expect(row?.inputCentsPer1M).toBe(300)
    expect(row?.outputCentsPer1M).toBe(1500)
    expect(row?._source).toBe('openrouter')
  })

  it('includes free ($0) models', async () => {
    stubFetchJson(orPayload({ 'meta/free-model:free': ['0', '0'] }))
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.inserted).toBe(1)
    expect(repo.rows.get('openrouter:meta/free-model:free|')?.inputCentsPer1M).toBe(0)
  })

  it('updates an existing openrouter-sourced row', async () => {
    repo.seed('openrouter:openai/gpt-4o-mini', 10, 40, 'openrouter')
    stubFetchJson(orPayload({ 'openai/gpt-4o-mini': ['0.00000015', '0.0000006'] }))
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.updated).toBe(1)
    expect(repo.rows.get('openrouter:openai/gpt-4o-mini|')?.inputCentsPer1M).toBe(15)
  })

  it('fails — keeping existing rates — when the fetch fails', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('network unreachable') }) as typeof fetch
    repo.seed('openrouter:openai/gpt-4o-mini', 10, 40, 'openrouter')
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('OpenRouter fetch failed')
    expect(repo.rows.get('openrouter:openai/gpt-4o-mini|')?.inputCentsPer1M).toBe(10)
  })

  it('fails on an HTTP non-2xx response', async () => {
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 503 })) as typeof fetch
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('HTTP 503')
  })

  it('carries the listing date through to the repository payload', async () => {
    // Asserts the PAYLOAD, not the stored row. The fake above copies only the
    // rate fields, so a field dropped between the converter and the repository
    // would leave no trace in what it stores — which is exactly how three
    // capability fields once shipped without ever reaching Mongo on the
    // LiteLLM path. The seam is the hand-listed object in openrouterPricing.ts, so the
    // seam is what this checks.
    stubFetchJson({
      data: [{ id: 'a/dated', pricing: { prompt: '0.000003', completion: '0.000015' }, created: 1_753_920_000 }],
    })
    await refreshCatalogSource('openrouter', log)
    const sent = repo.seen.find((e) => e.namePattern === 'openrouter:a/dated')
    expect(sent, 'the row should have been sent to the repo').toBeDefined()
    expect(sent!.listedAt?.toISOString()).toBe('2025-07-31T00:00:00.000Z')
  })

  it('omits the listing date entirely when upstream has none', async () => {
    // Omitted from the payload rather than sent as undefined, matching how
    // every other optional field here is spread — so "unknown" never lands in
    // Mongo as a written null.
    stubFetchJson(orPayload({ 'a/undated': ['0.000003', '0.000015'] }))
    await refreshCatalogSource('openrouter', log)
    const sent = repo.seen.find((e) => e.namePattern === 'openrouter:a/undated')
    expect(sent).toBeDefined()
    expect('listedAt' in sent!).toBe(false)
  })

  it('carries the reasoning flag through to the repository payload', async () => {
    // The seam a review caught: the converter can set the field
    // correctly and the repository can store it, while the hand-listed
    // object in between omits it — computed, then dropped, with nothing
    // failing. Exactly the bug that once shipped on the LiteLLM path, which
    // is why this fake records the payload at all.
    stubFetchJson({
      data: [
        {
          id: 'a/thinker',
          pricing: { prompt: '0.000003', completion: '0.000015' },
          supported_parameters: ['tools', 'reasoning'],
        },
        {
          id: 'a/plain',
          pricing: { prompt: '0.000003', completion: '0.000015' },
          supported_parameters: ['tools'],
        },
        {
          id: 'a/silent',
          pricing: { prompt: '0.000003', completion: '0.000015' },
        },
      ],
    })
    await refreshCatalogSource('openrouter', log)

    const thinker = repo.seen.find((e) => e.namePattern === 'openrouter:a/thinker')
    expect(thinker, 'the row should have been sent to the repo').toBeDefined()
    expect(thinker!.reasoning).toBe(true)

    // A positive no travels too — the array was present and silent on it.
    const plain = repo.seen.find((e) => e.namePattern === 'openrouter:a/plain')
    expect(plain!.reasoning).toBe(false)

    // Unknown is omitted rather than sent, so it never lands as a written
    // null, matching every other optional field on this payload.
    const silent = repo.seen.find((e) => e.namePattern === 'openrouter:a/silent')
    expect('reasoning' in silent!).toBe(false)
  })

  it('warns and skips when the converter produces zero rows (schema drift)', async () => {
    stubFetchJson({ notData: [] })
    repo.seed('openrouter:openai/gpt-4o-mini', 10, 40, 'openrouter')
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toContain('zero rows')
    expect(repo.rows.get('openrouter:openai/gpt-4o-mini|')?.inputCentsPer1M).toBe(10)
  })

  it('applies a row whose price swung sharply against the previous snapshot (OpenRouter is authoritative for its own catalog)', async () => {
    // The OpenRouter refresh once ran the LiteLLM-source swing
    // guard and any row whose new rate diverged more than 10x from the
    // previous snapshot blocked the whole batch — in the case that
    // prompted the change, a real 31x price cut on `gryphe/mythomax-l2-13b`
    // skipped all 333 rows. OpenRouter is the authoritative source for
    // its own catalog, so a sharp swing is the new price, not a
    // regression to be filtered out. This test pins that behavior so a
    // future refactor doesn't quietly reintroduce the guard.
    repo.seed('openrouter:openai/gpt-4o-mini', 15, 60, 'openrouter')
    repo.seed('openrouter:openai/gpt-sound', 100, 100, 'openrouter')
    // Rates BEYOND 10x in either direction. detectExtremeSwings uses
    // strict `>` / `<` bounds, so exactly-10x cuts would have passed
    // the old guard as well — use 60→4 and 100→6 so the old
    // guard would have aborted on both rows. (Copilot review.)
    stubFetchJson(orPayload({
      'openai/gpt-4o-mini': ['0.00000015', '0.00000004'], // input 15 unchanged, output 60 → 4 (15x cut)
      'openai/gpt-sound': ['0.00000006', '0.00000006'], // 100 → 6 (~17x cut)
    }))
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.updated).toBe(2)
    expect(repo.rows.get('openrouter:openai/gpt-4o-mini|')?.outputCentsPer1M).toBe(4)
    expect(repo.rows.get('openrouter:openai/gpt-sound|')?.inputCentsPer1M).toBe(6)
  })

  it('does NOT update a litellm-sourced row (source gate keeps the two non-overlapping)', async () => {
    // A leftover litellm-sourced row must be skipped by the OpenRouter
    // refresh — only the boot re-stamp migrates ownership. Seed at the
    // SAME rate the payload proposes so the swing guard stays clear and
    // the source gate is what's actually under test.
    repo.seed('openrouter:legacy/model', 900, 900, 'litellm')
    stubFetchJson(orPayload({ 'legacy/model': ['0.000009', '0.000009'] })) // → 900/900, no swing
    const outcome = await refreshCatalogSource('openrouter', log)
    expect(outcome.status).toBe('applied')
    expect(outcome.preserved).toBe(1) // gate skipped it (existing _source is litellm)
    expect(repo.rows.get('openrouter:legacy/model|')?._source).toBe('litellm') // untouched
  })
})

/**
 * Embedding models are only in the second catalog.
 *
 * The general listing carries just under 400 models and not one of them
 * embeds, so before this the engine could not price a single embedding it
 * bought through the aggregator: every one landed as an unknown model
 * contributing zero cost.
 */
describe('the embedding catalog', () => {
  let repo: FakeRepo
  const logs: Array<{ level: string; msg: string }> = []
  const log = (level: 'info' | 'warn', msg: string) => logs.push({ level, msg })

  beforeEach(() => {
    repo = new FakeRepo()
    __setMetricsRepositoryForTests(repo as unknown as MetricsRepository)
    logs.length = 0
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('prices a model that only the embedding listing carries', async () => {
    stubFetchByUrl({
      general: orPayload({ 'anthropic/claude-3.5-sonnet': ['0.000003', '0.000015'] }),
      embeddings: orPayload({ 'openai/text-embedding-3-small': ['0.00000002', '0'] }),
    })

    const outcome = await refreshCatalogSource('openrouter', log)

    expect(outcome.status).not.toBe('skipped')
    const row = repo.seen.find(
      (e) => e.namePattern === 'openrouter:openai/text-embedding-3-small',
    )
    expect(row).toBeDefined()
    expect(row!.inputCentsPer1M).toBe(2)
  })

  it('keeps a zero completion price rather than dropping the row', async () => {
    // Embedding rows quote a prompt price and a completion price of "0".
    // A zero converts to 0, not null, so it survives the check that
    // requires both rates. If it were dropped, no embedding model could
    // ever be priced.
    stubFetchByUrl({
      general: orPayload({ 'a/chat': ['0.000001', '0.000002'] }),
      embeddings: orPayload({ 'openai/text-embedding-3-small': ['0.00000002', '0'] }),
    })

    await refreshCatalogSource('openrouter', log)

    const row = repo.seen.find(
      (e) => e.namePattern === 'openrouter:openai/text-embedding-3-small',
    )
    expect(row!.outputCentsPer1M).toBe(0)
  })

  it('treats an empty embedding list as missing, not as a delisting', async () => {
    // The likelier failure than a 500: a well-formed 200 carrying nothing.
    // It passes an array check, merges into a catalog with no embedding
    // models, and retirement then delists every stored one.
    repo.seed('openrouter:openai/text-embedding-3-small', 2, 0, 'openrouter')
    stubFetchByUrl({
      general: orPayload({ 'a/chat': ['0.000001', '0.000002'] }),
      embeddings: { data: [] },
    })

    const outcome = await refreshCatalogSource('openrouter', log)

    // Assert the REASON, not just the status. Without the guard this is
    // still not 'ok' for unrelated reasons, so status alone cannot tell
    // whether the refusal actually fired.
    expect(outcome.status).toBe('failed')
    expect(String(outcome.reason)).toContain('embedding catalog')
    expect(repo.rows.get('openrouter:openai/text-embedding-3-small|')?.inputCentsPer1M).toBe(2)
  })

  it('refuses a partial payload rather than retiring every embedding model', async () => {
    // The general listing arriving alone looks exactly like upstream
    // delisting the whole embedding catalog, because retirement treats
    // absence from the payload as a delisting. Existing rates must
    // survive that.
    repo.seed('openrouter:openai/text-embedding-3-small', 2, 0, 'openrouter')
    stubFetchByUrl({
      general: orPayload({ 'a/chat': ['0.000001', '0.000002'] }),
      embeddingsStatus: 500,
    })

    const outcome = await refreshCatalogSource('openrouter', log)

    expect(outcome.status).toBe('failed')
    expect(repo.rows.get('openrouter:openai/text-embedding-3-small|')?.inputCentsPer1M).toBe(2)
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

  it('names every model the payload listed, priceable or not', async () => {
    // `listedIds` is what upstream showed us, before any price gate. A model
    // it lists without a quotable rate was still checked.
    // Both catalogs answered. An empty embeddings payload is refused
    // wholesale, which would skip the pass and prove nothing here.
    stubFetchByUrl({
      general: orPayload({ 'anthropic/claude-haiku-4-5': ['0.000001', '0.000005'] }),
      embeddings: orPayload({ 'openai/text-embedding-3-small': ['0.00000002', '0'] }),
    })

    await refreshCatalogSource('openrouter', log)

    expect(repo.checked).toHaveLength(1)
    expect(repo.checked[0]!.namePatterns).toContain('openrouter:anthropic/claude-haiku-4-5')
    expect(repo.checked[0]!.source).toBe('openrouter')
  })
})
