/**
 * Unit tests for `ensureModelPriced` + the seed/refresh upsert path.
 *
 * Uses an in-memory `MetricsRepository` mock instead of a live Mongo
 * connection — the rate-card semantics under test (insert vs update
 * vs skip, override preservation, race-safe upsert) are testable
 * against a plain Map. The on-the-wire Mongo behavior is covered by
 * the `MongoMetricsRepository` impl + the unique index defined on
 * the `ModelPricing` schema.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

import {
  ensureModelPriced,
  __resetEnsureModelPricedCacheForTests,
} from '@server/infrastructure/bi/pricing.js'
import {
  __resetMetricsRepositoryForTests,
  __setMetricsRepositoryForTests,
  type MetricsRepository,
  type ModelPricingUpsert,
  type ModelPricingDiscoveryInput,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

/** In-memory `MetricsRepository` for unit tests. Implements only the
 * pricing-related methods — the run-metrics / run-score methods
 * throw if accidentally called from a test that should be using the
 * real repo. The pricing impl mirrors the Mongo behavior: unique on
 * `(namePattern, provider)`, race-safe insert via duplicate-key
 * fall-through. */
class InMemoryMetricsRepo implements MetricsRepository {
  public rows = new Map<string, IModelPricing>()

  private key(namePattern: string, provider: string | null): string {
    return `${namePattern}|${provider ?? ''}`
  }

  async upsertModelPricing(entry: ModelPricingUpsert): Promise<void> {
    const k = this.key(entry.namePattern, entry.provider)
    const existing = this.rows.get(k)
    const now = new Date()
    const merged: Partial<IModelPricing> = {
      ...(existing ?? {}),
      _id: existing?._id ?? `id-${this.rows.size}`,
      namePattern: entry.namePattern,
      provider: entry.provider,
      inputCentsPer1M: entry.inputCentsPer1M,
      outputCentsPer1M: entry.outputCentsPer1M,
      effectiveFrom: entry.effectiveFrom ?? now,
      updatedAt: now,
      createdAt: existing?.createdAt ?? now,
    }
    if (entry.cacheWriteCentsPer1M !== undefined) merged.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) merged.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
    if (entry._source !== undefined) merged._source = entry._source
    if (entry._unpriced !== undefined) merged._unpriced = entry._unpriced
    if (entry.discoveredAt !== undefined) merged.discoveredAt = entry.discoveredAt
    if (entry.discoveredSource !== undefined) merged.discoveredSource = entry.discoveredSource
    this.rows.set(k, merged as IModelPricing)
  }

  async restampLegacyCatalogProvenance(): Promise<number> {
    let n = 0
    for (const row of this.rows.values()) {
      if (row.namePattern.startsWith('openrouter:') && row._source === 'litellm') {
        row._source = 'openrouter'
        n++
      }
    }
    return n
  }

  async setModelPricingPendingSwing(entry: ModelPricingUpsert): Promise<'stashed' | 'skipped'> {
    const k = this.key(entry.namePattern, entry.provider)
    const existing = this.rows.get(k)
    if (!existing) return 'skipped'
    if (existing._source !== (entry._source ?? 'litellm')) return 'skipped'
    existing.pendingInputCentsPer1M = entry.inputCentsPer1M
    existing.pendingOutputCentsPer1M = entry.outputCentsPer1M
    if (entry.cacheWriteCentsPer1M !== undefined) existing.pendingCacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) existing.pendingCacheReadCentsPer1M = entry.cacheReadCentsPer1M
    existing.pendingProposedAt = new Date()
    existing.updatedAt = new Date()
    return 'stashed'
  }

  async approveModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    for (const row of this.rows.values()) {
      if (row._id === id) {
        if (row.pendingProposedAt === undefined) return null
        row.inputCentsPer1M = row.pendingInputCentsPer1M ?? row.inputCentsPer1M
        row.outputCentsPer1M = row.pendingOutputCentsPer1M ?? row.outputCentsPer1M
        if (row.pendingCacheReadCentsPer1M !== undefined) row.cacheReadCentsPer1M = row.pendingCacheReadCentsPer1M
        if (row.pendingCacheWriteCentsPer1M !== undefined) row.cacheWriteCentsPer1M = row.pendingCacheWriteCentsPer1M
        row.pendingInputCentsPer1M = undefined
        row.pendingOutputCentsPer1M = undefined
        row.pendingCacheReadCentsPer1M = undefined
        row.pendingCacheWriteCentsPer1M = undefined
        row.pendingProposedAt = undefined
        row.effectiveFrom = new Date()
        row.updatedAt = new Date()
        return row
      }
    }
    return null
  }

  async rejectModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    for (const row of this.rows.values()) {
      if (row._id === id) {
        row.pendingInputCentsPer1M = undefined
        row.pendingOutputCentsPer1M = undefined
        row.pendingCacheReadCentsPer1M = undefined
        row.pendingCacheWriteCentsPer1M = undefined
        row.pendingProposedAt = undefined
        row.updatedAt = new Date()
        return row
      }
    }
    return null
  }

  async refreshModelPricingFromUpstream(entry: ModelPricingUpsert): Promise<'inserted' | 'updated' | 'skipped'> {
    const k = this.key(entry.namePattern, entry.provider)
    const existing = this.rows.get(k)
    const now = new Date()
    if (!existing) {
      // Insert path — record provenance as litellm.
      const row: Partial<IModelPricing> = {
        _id: `id-${this.rows.size}`,
        namePattern: entry.namePattern,
        provider: entry.provider,
        inputCentsPer1M: entry.inputCentsPer1M,
        outputCentsPer1M: entry.outputCentsPer1M,
        effectiveFrom: entry.effectiveFrom ?? now,
        _source: entry._source ?? 'litellm',
        _unpriced: false,
        createdAt: now,
        updatedAt: now,
      }
      if (entry.cacheWriteCentsPer1M !== undefined) row.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
      if (entry.cacheReadCentsPer1M !== undefined) row.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
      this.rows.set(k, row as IModelPricing)
      return 'inserted'
    }
    // Update path — only if existing row originated from upstream
    // AND wasn't pinned by an operator.
    if (existing._source !== 'litellm') return 'skipped'
    existing.inputCentsPer1M = entry.inputCentsPer1M
    existing.outputCentsPer1M = entry.outputCentsPer1M
    existing.effectiveFrom = entry.effectiveFrom ?? now
    existing._unpriced = false
    if (entry.cacheWriteCentsPer1M !== undefined) existing.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) existing.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
    existing.updatedAt = now
    return 'updated'
  }

  async purgeExcludedOriginModelPricing(): Promise<{ removedExcludedCountry: number; removedUnknownOrigin: number; sample: string[] }> {
    return { removedExcludedCountry: 0, removedUnknownOrigin: 0, sample: [] }
  }

  async ensureModelPricingDiscovered(entry: ModelPricingDiscoveryInput): Promise<'inserted' | 'exists'> {
    const k = this.key(entry.namePattern, entry.provider)
    if (this.rows.has(k)) return 'exists'
    const now = new Date()
    this.rows.set(k, {
      _id: `id-${this.rows.size}`,
      namePattern: entry.namePattern,
      provider: entry.provider,
      inputCentsPer1M: 0,
      outputCentsPer1M: 0,
      effectiveFrom: now,
      _unpriced: true,
      _source: 'discovery',
      discoveredAt: now,
      discoveredSource: entry.discoveredSource,
      createdAt: now,
      updatedAt: now,
    } as IModelPricing)
    return 'inserted'
  }

  async getModelPricing(namePattern: string, provider: string | null): Promise<IModelPricing | null> {
    return this.rows.get(this.key(namePattern, provider)) ?? null
  }

  // The retirement surface. This double is about discovery, so the
  // live read just mirrors the full one and the write arms are inert; a test
  // that cared would assert on them directly.
  async listLiveModelPricing(): Promise<IModelPricing[]> {
    return this.listModelPricing()
  }
  async listRetiredModelPricing(): Promise<never[]> { return [] }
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

  async listSupplierListings(): Promise<never[]> {
    return []
  }

  async backfillSupplierListingsFromDates(): Promise<number> {
    return 0
  }

  async recordModelPricingSightings(): Promise<void> {}

  async listModelPricing(): Promise<IModelPricing[]> {
    return [...this.rows.values()]
  }

  async countModelPricing(): Promise<number> {
    return this.rows.size
  }

  async aggregateInUseModels(): Promise<Awaited<ReturnType<MetricsRepository['aggregateInUseModels']>>> {
    // Stub — this in-memory repo doesn't materialize runMetrics; the
    // tests in this file don't exercise the coverage aggregation.
    return []
  }

  async updateModelPricingById(): Promise<IModelPricing | null> {
    throw new Error('not implemented in test')
  }

  async setModelPricingCapabilityOverride(): Promise<IModelPricing | null> {
    throw new Error('not implemented in test')
  }

  // The methods below aren't exercised by the pricing tests; throwing
  // makes accidental cross-test wiring loud.
  async writeRunMetrics(): Promise<void> { throw new Error('not implemented in test') }
  async addRunMetricsLateCharge(): Promise<'added'> { throw new Error('not implemented in test') }
  async findRunMetricsByRunId(): Promise<never> { throw new Error('not implemented in test') }
  async findRunMetrics(): Promise<never> { throw new Error('not implemented in test') }
  async findRunOutcomes(): Promise<never> { throw new Error('not implemented in test') }
  async distinctModelSpecs(): Promise<string[]> { return [] }
  async distinctRunIdsForModel(): Promise<string[]> { return [] }
  async writeRunScore(): Promise<void> { throw new Error('not implemented in test') }
  async writeRunScores(): Promise<void> { throw new Error('not implemented in test') }
  async findRunScoresByRunId(): Promise<never> { throw new Error('not implemented in test') }
  async findRunScores(): Promise<never> { throw new Error('not implemented in test') }
  async writeRunPlanScore(): Promise<void> { throw new Error('not implemented in test') }
  async findRunPlanScoreByRunId(): Promise<never> { throw new Error('not implemented in test') }
  async findRunPlanScores(): Promise<never> { throw new Error('not implemented in test') }
  async writeRunHealScore(): Promise<void> { throw new Error('not implemented in test') }
  async writeCandidateScores(): Promise<void> { throw new Error('not implemented in test') }
  async findCandidateScores(): Promise<any[]> { return [] }
  async aggregateCandidatePassStats(): Promise<any[]> { return [] }
  async findRunHealScoresByRunId(): Promise<never> { throw new Error('not implemented in test') }
  async findRunHealScores(): Promise<never> { throw new Error('not implemented in test') }
  async findReviewsForTests(): Promise<never> { throw new Error('not implemented in test') }
  async writeAgentExecution(): Promise<never> { throw new Error('not implemented in test') }
  async findAgentExecutionsByRunId(): Promise<never> { throw new Error('not implemented in test') }
  async findAgentExecutionsByRunIds(): Promise<never> { throw new Error('not implemented in test') }
}

let mock: InMemoryMetricsRepo

beforeEach(() => {
  mock = new InMemoryMetricsRepo()
  __setMetricsRepositoryForTests(mock)
  __resetEnsureModelPricedCacheForTests()
})

describe('ensureModelPriced', () => {
  it('inserts a placeholder row on first call for a new model', async () => {
    const outcome = await ensureModelPriced('openai:gpt-99-new', 'test-source', () => {})
    expect(outcome).toBe('discovered')
    expect(mock.rows.size).toBe(1)
    const row = await mock.getModelPricing('openai:gpt-99-new', null)
    expect(row).not.toBeNull()
    expect(row?._unpriced).toBe(true)
    expect(row?._source).toBe('discovery')
    expect(row?.inputCentsPer1M).toBe(0)
    expect(row?.outputCentsPer1M).toBe(0)
    expect(row?.discoveredSource).toBe('test-source')
  })

  it('is idempotent under in-process cache (second call returns cached without hitting repo)', async () => {
    const spy = vi.spyOn(mock, 'ensureModelPricingDiscovered')
    const first = await ensureModelPriced('openai:gpt-99-cached', 'src', () => {})
    const second = await ensureModelPriced('openai:gpt-99-cached', 'src', () => {})
    expect(first).toBe('discovered')
    expect(second).toBe('cached')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('is race-safe across concurrent callers (single insert, others see exists)', async () => {
    // Two callers from different "processes" — simulate by resetting
    // the in-process cache between calls. Both calls hit the repo,
    // and the repo's unique-key contract means the second is a no-op
    // ('exists') rather than a duplicate insert.
    const a = await ensureModelPriced('openai:gpt-99-race', 'src-A', () => {})
    __resetEnsureModelPricedCacheForTests()
    const b = await ensureModelPriced('openai:gpt-99-race', 'src-B', () => {})
    expect(a).toBe('discovered')
    expect(b).toBe('exists')
    // Only one row landed in the repo despite two callers.
    expect(mock.rows.size).toBe(1)
  })

  it('does not overwrite an existing row (priced OR unpriced)', async () => {
    // Seed an existing row with real rates from upstream.
    await mock.refreshModelPricingFromUpstream({
      namePattern: 'anthropic:claude-haiku-4-5',
      provider: null,
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
      _source: 'litellm',
    })
    const outcome = await ensureModelPriced('anthropic:claude-haiku-4-5', 'src', () => {})
    expect(outcome).toBe('exists')
    const row = await mock.getModelPricing('anthropic:claude-haiku-4-5', null)
    // Rates preserved — discovery is a no-op when a row already exists.
    expect(row?.inputCentsPer1M).toBe(100)
    expect(row?.outputCentsPer1M).toBe(500)
    expect(row?._source).toBe('litellm')
    expect(row?._unpriced).toBe(false)
  })

  it('logs a warn for an unparseable model spec but does not throw', async () => {
    const logs: Array<{ level: string; msg: string }> = []
    const log = (level: 'info' | 'warn', msg: string): void => {
      logs.push({ level, msg })
    }
    const outcome = await ensureModelPriced('opnai:gpt-4o', 'src', log)
    expect(outcome).toBe('parse-error')
    expect(logs.some(l => l.level === 'warn' && l.msg.includes('cannot parse'))).toBe(true)
    // No row was written.
    expect(mock.rows.size).toBe(0)
  })

  it('treats empty / whitespace spec as a no-op', async () => {
    const outcome = await ensureModelPriced('   ', 'src', () => {})
    expect(outcome).toBe('cached')
    expect(mock.rows.size).toBe(0)
  })

  it('does NOT latch failed writes — a subsequent call retries', async () => {
    // Earlier shape latched the spec BEFORE the write, so a transient
    // failure (BI not yet initialized during early boot, e.g. when
    // resolveAgentConfig fires before connectBiDB) would permanently
    // cache the failure for the process lifetime — the discovery row
    // would never appear. Fixed by moving the latch to AFTER a
    // successful outcome.
    let attempt = 0
    const spy = vi
      .spyOn(mock, 'ensureModelPricingDiscovered')
      .mockImplementation(async (entry) => {
        attempt++
        if (attempt === 1) {
          throw new Error('BI connection not initialized')
        }
        return InMemoryMetricsRepo.prototype.ensureModelPricingDiscovered.call(mock, entry)
      })

    const first = await ensureModelPriced('openai:gpt-99-retry', 'src', () => {})
    expect(first).toBe('error') // first call hit the failure branch
    const second = await ensureModelPriced('openai:gpt-99-retry', 'src', () => {})
    expect(second).toBe('discovered') // second call succeeded — proves no latch on failure
    expect(spy).toHaveBeenCalledTimes(2)
    // The successful call landed the row.
    expect(mock.rows.size).toBe(1)
  })

  it('DOES latch parse-errors — they would never resolve within a process lifetime', async () => {
    // Counterpart to the retry test above: a typo'd env var won't
    // fix itself, so the parse-error path latches to avoid spamming
    // warnings on every call. This is the only failure mode we DO
    // permanently cache.
    const logs: Array<{ level: string; msg: string }> = []
    const log = (level: 'info' | 'warn', msg: string): void => {
      logs.push({ level, msg })
    }
    const first = await ensureModelPriced('opnai:gpt-4o', 'src', log)
    const second = await ensureModelPriced('opnai:gpt-4o', 'src', log)
    expect(first).toBe('parse-error')
    expect(second).toBe('parse-error')
    // Only ONE warn — the second call was suppressed by the parse-error latch.
    expect(logs.filter(l => l.level === 'warn').length).toBe(1)
  })
})

describe('refreshModelPricingFromUpstream', () => {
  it('inserts a new row with _source: litellm', async () => {
    const outcome = await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 15,
      outputCentsPer1M: 60,
      _source: 'litellm',
    })
    expect(outcome).toBe('inserted')
    const row = await mock.getModelPricing('openai:gpt-4o-mini', null)
    expect(row?._source).toBe('litellm')
    expect(row?._unpriced).toBe(false)
  })

  it('updates rates on an existing litellm row', async () => {
    // Seed initial.
    await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 15,
      outputCentsPer1M: 60,
      _source: 'litellm',
    })
    // Simulate upstream price bump.
    const outcome = await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 20,
      outputCentsPer1M: 80,
      _source: 'litellm',
    })
    expect(outcome).toBe('updated')
    const row = await mock.getModelPricing('openai:gpt-4o-mini', null)
    expect(row?.inputCentsPer1M).toBe(20)
    expect(row?.outputCentsPer1M).toBe(80)
  })

  it('no longer shields any row from the refresh', async () => {
    // This once asserted the opposite: a pinned row survived
    // every refresh, which is how four hand-typed rates went three
    // months without review. A rate now comes from upstream, so upstream
    // gets to correct it.
    await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 10,
      outputCentsPer1M: 40,
      _source: 'litellm',
    })
    const outcome = await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 22,
      outputCentsPer1M: 88,
      _source: 'litellm',
    })
    expect(outcome).toBe('updated')
    const row = await mock.getModelPricing('openai:gpt-4o-mini', null)
    expect(row?.inputCentsPer1M).toBe(22)
    expect(row?.outputCentsPer1M).toBe(88)
  })

  it('SKIPS a discovery placeholder (does not promote to litellm without an explicit re-discovery)', async () => {
    // Seed a discovery row (e.g. model configured via env, no
    // upstream rate yet).
    await mock.ensureModelPricingDiscovered({
      namePattern: 'openai:gpt-experimental',
      provider: null,
      discoveredSource: 'boot-scan:CUSTOM_MODEL',
    })
    // Refresh tries to write rates for the SAME spec. The boot-seed
    // path is "for each row in seed file" — a discovery placeholder
    // for a model NOT in the seed file would never be visited;
    // however if the model later appears upstream the seed would
    // call refresh against it. In this test we exercise the
    // "discovery row, refresh runs" path:
    const outcome = await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-experimental',
      provider: null,
      inputCentsPer1M: 30,
      outputCentsPer1M: 120,
      _source: 'litellm',
    })
    expect(outcome).toBe('skipped')
    // Discovery row stays as-is (still _unpriced + zero rates).
    const row = await mock.getModelPricing('openai:gpt-experimental', null)
    expect(row?._source).toBe('discovery')
    expect(row?._unpriced).toBe(true)
    expect(row?.inputCentsPer1M).toBe(0)
  })

  it('boot-seed scenario: refresh adds new models and updates every existing one', async () => {
    // A pinned row once sat this out and kept a hand-typed rate.
    // Nothing is pinned any more, so the refresh reaches every row it
    // owns and this scenario is simply "new rows inserted, old rows
    // updated".
    await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 10,
      outputCentsPer1M: 40,
      _source: 'litellm',
    })
    const outcome = await mock.refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-mini',
      provider: null,
      inputCentsPer1M: 15,
      outputCentsPer1M: 60,
      _source: 'litellm',
    })
    expect(outcome).toBe('updated')
    const row = await mock.getModelPricing('openai:gpt-4o-mini', null)
    expect(row?.inputCentsPer1M).toBe(15)
  })
})

// Reset after the file so other test suites don't see our mock.
afterAll(() => {
  __resetMetricsRepositoryForTests()
})
