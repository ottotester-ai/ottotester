/**
 * /api/admin/pricing — GET/PUT round-trip + audit wiring + validation.
 *
 * Pattern matches `adminAppSettings.test.ts`: the auth middleware is
 * stubbed at module level (no Better Auth needed), and the metrics
 * repository is swapped via `__setMetricsRepositoryForTests` so no
 * live Mongo is needed for these unit tests. The route's job under test is
 * request validation, audit, and which writes exist at all: no
 * route here sets a price, and the one that corrects a capability leaves the
 * row's source alone so it keeps refreshing.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))

// ── Audit stub ─────────────────────────────────────────────────────────

const auditState = vi.hoisted(() => ({
  record: vi.fn().mockResolvedValue({}),
}))

vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: { record: auditState.record, query: vi.fn() },
  }
})

// ── Metrics repo seam ──────────────────────────────────────────────────

import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'

const adminPricingRouter = (await import('@server/routes/admin/pricing.js')).default
const { loadAvailability, __resetAvailability } = await import('@server/application/modelVerification/availability.js')

/** Minimal in-memory `MetricsRepository` for the route tests. We only
 * care about the three pricing methods the route touches; the rest
 * throw to make accidental cross-test wiring loud. */
class InMemoryRepo implements MetricsRepository {
  public rows = new Map<string, IModelPricing>()

  // The catalog route reads live rows only, so this double has to
  // answer that call. Retired rows are filtered here rather than mirrored, so
  // a route test can prove the catalog actually excludes them.
  async listLiveModelPricing(): Promise<IModelPricing[]> {
    const all = await this.listModelPricing()
    return all.filter(r => r._retiredAt === undefined)
  }
  async listRetiredModelPricing(): Promise<Array<{ namePattern: string; reason: 'delisted' | 'noFixedPrice'; retiredAt: Date }>> {
    const all = await this.listModelPricing()
    return all
      .filter(r => r._retiredAt !== undefined)
      .map(r => ({
        namePattern: r.namePattern,
        reason: r._retiredReason ?? 'delisted',
        retiredAt: r._retiredAt as Date,
      }))
  }
  async applyModelPricingRetirement(): Promise<{ retired: number; restored: number }> {
    return { retired: 0, restored: 0 }
  }
  async recordModelPricingChecked(): Promise<number> {
    return 0
  }

  async writeModelPricingCommunityDetails(): Promise<number> {
    return 0
  }

  async recordModelPricingListed(): Promise<number> {
    return 0
  }

  async recordSupplierListing(): Promise<void> {}

  /** Saved supplier listings, for the offline picker test. */
  public listings: unknown[] = []

  async listSupplierListings(): Promise<never[]> {
    return this.listings as never[]
  }

  async backfillSupplierListingsFromDates(): Promise<number> {
    return 0
  }

  async recordModelPricingSightings(): Promise<void> {}

  async listModelPricing(): Promise<IModelPricing[]> {
    return [...this.rows.values()]
  }

  async aggregateInUseModels(): Promise<Awaited<ReturnType<MetricsRepository['aggregateInUseModels']>>> {
    // Stub — the admin pricing route tests don't exercise the
    // coverage aggregation; the dedicated pricingCoverage tests do.
    return []
  }


  /** Field-level capability override. Mirrors the real repo's
   * contract in the one way these tests care about: it writes ONE field and
   * leaves `_source` alone, so a corrected capability never stops the row
   * refreshing. */
  async setModelPricingCapabilityOverride(
    id: string,
    capability: 'toolCalling' | 'imageInput',
    value: boolean | null,
  ): Promise<IModelPricing | null> {
    const row = this.rows.get(id)
    if (!row) return null
    const field = `${capability}Override` as 'toolCallingOverride' | 'imageInputOverride'
    if (value === null) delete row[field]
    else row[field] = value
    return row
  }

  async countModelPricing(): Promise<number> { return this.rows.size }
  async getModelPricing(): Promise<IModelPricing | null> { throw new Error('not used in route tests') }
  async upsertModelPricing(): Promise<void> { throw new Error('not used in route tests') }
  async refreshModelPricingFromUpstream(): Promise<never> { throw new Error('not used in route tests') }
  async setModelPricingPendingSwing(): Promise<never> { throw new Error('not used in route tests') }
  async approveModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    const existing = this.rows.get(id)
    if (!existing || existing.pendingProposedAt === undefined) return null
    const updated: IModelPricing = {
      ...existing,
      inputCentsPer1M: existing.pendingInputCentsPer1M ?? existing.inputCentsPer1M,
      outputCentsPer1M: existing.pendingOutputCentsPer1M ?? existing.outputCentsPer1M,
      cacheReadCentsPer1M: existing.pendingCacheReadCentsPer1M ?? existing.cacheReadCentsPer1M,
      cacheWriteCentsPer1M: existing.pendingCacheWriteCentsPer1M ?? existing.cacheWriteCentsPer1M,
      pendingInputCentsPer1M: undefined,
      pendingOutputCentsPer1M: undefined,
      pendingCacheReadCentsPer1M: undefined,
      pendingCacheWriteCentsPer1M: undefined,
      pendingProposedAt: undefined,
      updatedAt: new Date(),
    } as IModelPricing
    this.rows.set(id, updated)
    return updated
  }
  async rejectModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    const existing = this.rows.get(id)
    if (!existing) return null
    const updated: IModelPricing = {
      ...existing,
      pendingInputCentsPer1M: undefined,
      pendingOutputCentsPer1M: undefined,
      pendingCacheReadCentsPer1M: undefined,
      pendingCacheWriteCentsPer1M: undefined,
      pendingProposedAt: undefined,
      updatedAt: new Date(),
    } as IModelPricing
    this.rows.set(id, updated)
    return updated
  }
  async restampLegacyCatalogProvenance(): Promise<number> { throw new Error('not used in route tests') }
  async purgeExcludedOriginModelPricing(): Promise<{ removedExcludedCountry: number; removedUnknownOrigin: number; sample: string[] }> {
    return { removedExcludedCountry: 0, removedUnknownOrigin: 0, sample: [] }
  }

  async ensureModelPricingDiscovered(): Promise<never> { throw new Error('not used in route tests') }
  async writeRunMetrics(): Promise<void> { throw new Error('not used in route tests') }
  async addRunMetricsLateCharge(): Promise<'added'> { throw new Error('not used in route tests') }
  async findRunMetricsByRunId(): Promise<never> { throw new Error('not used in route tests') }
  async findRunMetrics(): Promise<never> { throw new Error('not used in route tests') }
  async findRunOutcomes(): Promise<never> { throw new Error('not used in route tests') }
  async distinctModelSpecs(): Promise<string[]> { return [] }
  async distinctRunIdsForModel(): Promise<string[]> { return [] }
  async writeRunScore(): Promise<void> { throw new Error('not used in route tests') }
  async writeRunScores(): Promise<void> { throw new Error('not used in route tests') }
  async findRunScoresByRunId(): Promise<never> { throw new Error('not used in route tests') }
  async findRunScores(): Promise<never> { throw new Error('not used in route tests') }
  async writeRunPlanScore(): Promise<void> { throw new Error('not used in route tests') }
  async findRunPlanScoreByRunId(): Promise<never> { throw new Error('not used in route tests') }
  async findRunPlanScores(): Promise<never> { throw new Error('not used in route tests') }
  async writeRunHealScore(): Promise<void> { throw new Error('not used in route tests') }
  async writeCandidateScores(): Promise<void> { throw new Error('not used in route tests') }
  async findCandidateScores(): Promise<any[]> { return [] }
  async aggregateCandidatePassStats(): Promise<any[]> { return [] }
  async findRunHealScoresByRunId(): Promise<never> { throw new Error('not used in route tests') }
  async findRunHealScores(): Promise<never> { throw new Error('not used in route tests') }
  async findReviewsForTests(): Promise<never> { throw new Error('not used in route tests') }
  async writeAgentExecution(): Promise<never> { throw new Error('not used in route tests') }
  async findAgentExecutionsByRunId(): Promise<never> { throw new Error('not used in route tests') }
  async findAgentExecutionsByRunIds(): Promise<never> { throw new Error('not used in route tests') }
}

function row(partial: Partial<IModelPricing> & { _id: string; namePattern: string }): IModelPricing {
  return {
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 200,
    effectiveFrom: new Date('2026-05-01'),
    createdAt: new Date('2026-05-01'),
    updatedAt: new Date('2026-05-01'),
    ...partial,
  } as IModelPricing
}

let repo: InMemoryRepo

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/pricing', adminPricingRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/pricing`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  repo = new InMemoryRepo()
  __setMetricsRepositoryForTests(repo)
  auditState.record.mockClear()
})

afterEach(() => {
  __resetMetricsRepositoryForTests()
  vi.restoreAllMocks()
})

// ── GET ────────────────────────────────────────────────────────────────

describe('GET /api/admin/pricing', () => {
  it('returns every row sorted by namePattern with the new provenance fields', async () => {
    repo.rows.set('id-c', row({
      _id: 'id-c',
      namePattern: 'openai:gpt-5',
      _source: 'litellm',
    }))
    repo.rows.set('id-a', row({
      _id: 'id-a',
      namePattern: 'anthropic:claude-3-5-sonnet',
      _source: 'override',
    }))
    repo.rows.set('id-b', row({
      _id: 'id-b',
      namePattern: 'discovered:unknown-model',
      _unpriced: true,
      _source: 'discovery',
      discoveredSource: 'boot-scan:PLANNER_MODEL',
      inputCentsPer1M: 0,
      outputCentsPer1M: 0,
    }))

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { rows: IModelPricing[] }
      expect(body.rows.map((r) => r._id)).toEqual(['id-a', 'id-b', 'id-c'])
      // The third row carries every provenance field unchanged.
      const discovered = body.rows.find((r) => r._id === 'id-b')!
      expect(discovered._unpriced).toBe(true)
      expect(discovered._source).toBe('discovery')
      expect(discovered.discoveredSource).toBe('boot-scan:PLANNER_MODEL')
    } finally {
      await close()
    }
  })

  it('leaves retired models out of the catalog, and explains them separately', async () => {
    // The catalog is what an operator PICKS from, so a model OpenRouter no
    // longer lists must not appear in it. But an agent may already be assigned
    // one, so the response still has to carry enough to say what happened —
    // identity and reason, not a pickable row.
    repo.rows.set('id-live', row({ _id: 'id-live', namePattern: 'openrouter:alive', _source: 'openrouter' }))
    repo.rows.set('id-gone', row({
      _id: 'id-gone',
      namePattern: 'openrouter:gone',
      _source: 'openrouter',
      _retiredAt: new Date('2026-08-01'),
      _retiredReason: 'delisted',
    }))
    repo.rows.set('id-auto', row({
      _id: 'id-auto',
      namePattern: 'openrouter:auto',
      _source: 'openrouter',
      _retiredAt: new Date('2026-08-02'),
      _retiredReason: 'noFixedPrice',
    }))

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as {
        rows: IModelPricing[]
        retired: Array<{ namePattern: string; reason: string }>
      }
      expect(body.rows.map((r) => r._id)).toEqual(['id-live'])
      expect(body.retired.map((r) => `${r.namePattern}:${r.reason}`).sort()).toEqual([
        'openrouter:auto:noFixedPrice',
        'openrouter:gone:delisted',
      ])
    } finally {
      await close()
    }
  })

  it('keeps a retired model out of the cost bands', async () => {
    // Bands are quartile-ish over the priced catalog. A retired model left in
    // the ranking would shift every live model's band for no reason.
    repo.rows.set('id-cheap', row({ _id: 'id-cheap', namePattern: 'openrouter:cheap', inputCentsPer1M: 1, outputCentsPer1M: 1 }))
    repo.rows.set('id-dear', row({
      _id: 'id-dear',
      namePattern: 'openrouter:dear',
      inputCentsPer1M: 100000,
      outputCentsPer1M: 100000,
      _retiredAt: new Date('2026-08-01'),
      _retiredReason: 'delisted',
    }))

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { rows: Array<IModelPricing & { costCategory?: string }> }
      expect(body.rows).toHaveLength(1)
      // Sole live model — with the retired outlier excluded it is the whole
      // ranking, so it takes the cheapest band rather than being dragged up.
      expect(body.rows[0]!.costCategory).toBe('low')
    } finally {
      await close()
    }
  })

  it('sorts rows sharing a namePattern by provider (null-last)', async () => {
    repo.rows.set('a', row({ _id: 'a', namePattern: 'claude-haiku-4-5', provider: 'openrouter' }))
    repo.rows.set('b', row({ _id: 'b', namePattern: 'claude-haiku-4-5', provider: 'anthropic' }))
    repo.rows.set('c', row({ _id: 'c', namePattern: 'claude-haiku-4-5', provider: null }))

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { rows: IModelPricing[] }
      // anthropic < openrouter < (null-last)
      expect(body.rows.map((r) => r._id)).toEqual(['b', 'a', 'c'])
    } finally {
      await close()
    }
  })
})

// ── PUT ────────────────────────────────────────────────────────────────

describe('GET /api/admin/pricing with no network', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    __resetAvailability()
  })

  it('offers models from the saved listings and makes no outgoing request', async () => {
    vi.stubEnv('MODEL_API_KEY_OPENAI', 'sk-test')
    repo.rows.set('id-listed', row({ _id: 'id-listed', namePattern: 'openai:gpt-5', _source: 'litellm' }))
    repo.rows.set('id-gone', row({ _id: 'id-gone', namePattern: 'openai:gpt-4', _source: 'litellm' }))
    repo.listings = [{
      _id: 'openai', outcome: 'listed', ids: ['openai:gpt-5'], listedCount: 1,
      listedAt: new Date('2026-10-25'), at: new Date('2026-10-25'),
    }]
    const { url, close } = await startServer()
    // Every request leaving this machine is refused and counted. The test's
    // own call to the local server is the only one let through.
    const realFetch = globalThis.fetch
    const outgoing: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      if (target.hostname === '127.0.0.1') return realFetch(input, init)
      outgoing.push(target.host)
      throw new TypeError('network blocked by the test')
    })
    try {
      await loadAvailability()
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { rows: Array<{ namePattern: string; available: boolean }> }
      const byName = Object.fromEntries(body.rows.map(r => [r.namePattern, r.available]))
      expect(byName).toEqual({ 'openai:gpt-4': false, 'openai:gpt-5': true })
      expect(outgoing).toEqual([])
    } finally {
      await close()
    }
  })
})

describe('GET /api/admin/pricing fills gaps from the same model at other suppliers', () => {
  async function getRows(): Promise<Array<Record<string, unknown>>> {
    const { url, close } = await startServer()
    try {
      return ((await (await fetch(url)).json()) as { rows: Array<Record<string, unknown>> }).rows
    } finally {
      await close()
    }
  }
  const byName = (rows: Array<Record<string, unknown>>, n: string) => rows.find(r => r.namePattern === n)

  it("fills a blank from a live sibling, and keeps the row's own value and price", async () => {
    repo.rows.set('d', row({ _id: 'd', namePattern: 'anthropic:claude-sonnet-4-5', inputCentsPer1M: 300, toolCallingUpstream: false }))
    repo.rows.set('r', row({
      _id: 'r', namePattern: 'openrouter:anthropic/claude-sonnet-4.5', _source: 'openrouter', inputCentsPer1M: 330,
      toolCallingUpstream: true, imageInput: true, reasoning: true, maxInputTokens: 200000,
    }))
    const rows = await getRows()
    const direct = byName(rows, 'anthropic:claude-sonnet-4-5')!
    expect(direct).toMatchObject({ toolCalling: false, imageInput: true, reasoning: true, maxInputTokens: 200000, inputCentsPer1M: 300 })
  })

  it("ignores a retired sibling and a sibling's admin override", async () => {
    repo.rows.set('d', row({ _id: 'd', namePattern: 'openai:gpt-4o' }))
    repo.rows.set('gone', row({ _id: 'gone', namePattern: 'openrouter:openai/gpt-4o', _source: 'openrouter', toolCallingUpstream: true, _retiredAt: new Date() }))
    repo.rows.set('ov', row({ _id: 'ov', namePattern: 'ottocloud:openai/gpt-4o', _source: 'ottocloud', imageInputOverride: true }))
    const direct = byName(await getRows(), 'openai:gpt-4o')!
    expect(direct.toolCalling).toBeUndefined()
    expect(direct.imageInput).toBeUndefined()
  })

  it('leaves a value unknown when live siblings disagree', async () => {
    repo.rows.set('d', row({ _id: 'd', namePattern: 'openai:gpt-4o' }))
    repo.rows.set('a', row({ _id: 'a', namePattern: 'openrouter:openai/gpt-4o', _source: 'openrouter', maxInputTokens: 128000 }))
    repo.rows.set('b', row({ _id: 'b', namePattern: 'ottocloud:openai/gpt-4o', _source: 'ottocloud', maxInputTokens: 64000 }))
    expect(byName(await getRows(), 'openai:gpt-4o')!.maxInputTokens).toBeUndefined()
  })
})

describe('PUT /api/admin/pricing/:id (removed)', () => {
  it('is gone, so a price cannot be set by hand', async () => {
    // The route pinned the row as it wrote, so no refresh would ever
    // correct it again. Four rows sat that way for three months. A price
    // now comes from upstream or the row reads as unpriced.
    repo.rows.set('p1', row({ _id: 'p1', namePattern: 'openai:gpt-4o-mini' }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputCentsPer1M: 999 }),
      })
      expect(res.status).toBe(404)
      expect(repo.rows.get('p1')?.inputCentsPer1M).not.toBe(999)
    } finally {
      await close()
    }
  })
})

describe('POST /api/admin/pricing/:id/approve-swing', () => {
  it('writes pending values onto the live fields and clears pending', async () => {
    repo.rows.set('p1', row({
      _id: 'p1',
      namePattern: 'openai:gpt-mythomax',
      inputCentsPer1M: 188,
      outputCentsPer1M: 188,
      pendingInputCentsPer1M: 6,
      pendingOutputCentsPer1M: 6,
      pendingProposedAt: new Date(),
    }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/approve-swing`, { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { row: IModelPricing }
      expect(body.row.inputCentsPer1M).toBe(6)
      expect(body.row.outputCentsPer1M).toBe(6)
      expect(body.row.pendingInputCentsPer1M).toBeUndefined()
      expect(body.row.pendingProposedAt).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('404s when there is no pending swing on the row', async () => {
    repo.rows.set('p1', row({
      _id: 'p1',
      namePattern: 'openai:gpt-x',
      inputCentsPer1M: 100,
      outputCentsPer1M: 200,
      // no pending fields set
    }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/approve-swing`, { method: 'POST' })
      expect(res.status).toBe(404)
    } finally {
      await close()
    }
  })
})

describe('POST /api/admin/pricing/:id/reject-swing', () => {
  it('clears pending fields and leaves live rates untouched', async () => {
    repo.rows.set('p1', row({
      _id: 'p1',
      namePattern: 'openai:gpt-mythomax',
      inputCentsPer1M: 188,
      outputCentsPer1M: 188,
      pendingInputCentsPer1M: 6,
      pendingOutputCentsPer1M: 6,
      pendingProposedAt: new Date(),
    }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/reject-swing`, { method: 'POST' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { row: IModelPricing }
      // Live rates unchanged; pending cleared.
      expect(body.row.inputCentsPer1M).toBe(188)
      expect(body.row.outputCentsPer1M).toBe(188)
      expect(body.row.pendingInputCentsPer1M).toBeUndefined()
      expect(body.row.pendingProposedAt).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('404s when the row id does not exist', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/no-such-id/reject-swing`, { method: 'POST' })
      expect(res.status).toBe(404)
    } finally {
      await close()
    }
  })
})


describe('PUT /api/admin/pricing/:id/capability', () => {
  it('records a vision correction, which arrived here when the price edit left', async () => {
    // The removed price edit carried the vision flag as a passenger. Without
    // this there would be no way left to correct a model the catalog
    // describes wrongly.
    repo.rows.set('p1', row({
      _id: 'p1', namePattern: 'openai:gpt-4o-mini', imageInput: false, _source: 'litellm',
    }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/capability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: 'imageInput', value: true }),
      })
      expect(res.status).toBe(200)
      const saved = repo.rows.get('p1')!
      expect(saved.imageInputOverride).toBe(true)
      // Upstream's own answer is untouched, and so is the row's source: the
      // correction must not stop the refresh.
      expect(saved.imageInput).toBe(false)
      expect(saved._source).toBe('litellm')
    } finally {
      await close()
    }
  })

  it('returns the effective value, so the screen never has to resolve the pair', async () => {
    repo.rows.set('p1', row({ _id: 'p1', namePattern: 'openai:gpt-4o-mini', imageInput: false }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/capability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: 'imageInput', value: true }),
      })
      const body = (await res.json()) as { row: { imageInput?: boolean } }
      expect(body.row.imageInput).toBe(true)
    } finally {
      await close()
    }
  })

  it('still records a tool-calling correction', async () => {
    repo.rows.set('p1', row({ _id: 'p1', namePattern: 'openai:gpt-4o-mini' }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/capability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: 'toolCalling', value: true }),
      })
      expect(res.status).toBe(200)
      expect(repo.rows.get('p1')?.toolCallingOverride).toBe(true)
    } finally {
      await close()
    }
  })

  it('refuses a capability outside the allowlist', async () => {
    // The value feeds a `$set` path. The allowlist is the first of two seams
    // that stop an arbitrary key reaching Mongo; the repo's narrow type is
    // the second.
    repo.rows.set('p1', row({ _id: 'p1', namePattern: 'openai:gpt-4o-mini' }))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/p1/capability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: 'inputCentsPer1M', value: true }),
      })
      expect(res.status).toBe(400)
      expect(repo.rows.get('p1')?.inputCentsPer1M).not.toBe(true)
    } finally {
      await close()
    }
  })

  it('clears a correction on null, rather than storing a no', async () => {
    // Absent means "upstream decides". Storing `false` would mean "the
    // operator says no", which is a different claim.
    repo.rows.set('p1', row({ _id: 'p1', namePattern: 'openai:gpt-4o-mini', imageInputOverride: true }))
    const { url, close } = await startServer()
    try {
      await fetch(`${url}/p1/capability`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: 'imageInput', value: null }),
      })
      expect(repo.rows.get('p1')?.imageInputOverride).toBeUndefined()
    } finally {
      await close()
    }
  })
})
