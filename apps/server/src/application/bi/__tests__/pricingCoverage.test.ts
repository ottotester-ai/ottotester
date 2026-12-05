/**
 * Pricing-coverage union semantics.
 *
 * The in-use set once came from `runMetrics.byModel` only — a model
 * assigned to an agent on the Models admin page never appeared on the
 * Pricing page until that agent's first finalized run. The union adds
 * the per-agent modelSpecs pinned in AppSettings to historical usage
 * so newly-assigned models surface immediately and the coverage banner
 * can flag missing rate cards before the first run.
 *
 * The union goes wider still: instead of iterating only the AppSettings-
 * pinned agents, the coverage report enumerates the **effectively
 * resolved** model per runtime agent — walking the same chain
 * `resolveAgentConfig` walks at run time (AppSettings → `<AGENT>_MODEL`
 * → `DEFAULT_MODEL` → `OPENAI_MODEL` → hardcoded fallback). An agent
 * whose model resolves from env (or the hardcoded floor) now appears
 * on Pricing even when nothing is pinned in AppSettings.
 *
 * The repo seam is mocked at module load (same hoist pattern the
 * dashboardService tests use). `resolveAgentModelEffective` is mocked
 * via the `@server/application/agents/resolveAgentConfig.js` module so
 * tests can declare the resolved spec per-agent without populating env
 * vars or the AppSettings cache.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type {
  InUseModelRow,
  MetricsRepository,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

// ── Metrics repo mock ──────────────────────────────────────────────────

const { repoMock } = vi.hoisted(() => ({
  repoMock: {
    aggregateInUseModels: vi.fn(),
    listModelPricing: vi.fn(),
  } as unknown as MetricsRepository & {
    aggregateInUseModels: ReturnType<typeof vi.fn>
    listModelPricing: ReturnType<typeof vi.fn>
  },
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => repoMock,
  }
})

// ── resolveAgentConfig mock ────────────────────────────────────────────
//
// `resolveAgentModelEffective` is normally a sync chain walk reading
// env + the AppSettings cache; for these unit tests we replace it
// directly so callers can declare the resolved spec per-agent without
// fighting env state or cache population.

vi.mock('@server/application/agents/resolveAgentConfig.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/agents/resolveAgentConfig.js')>()
  return {
    ...actual,
    resolveAgentModelEffective: vi.fn(),
  }
})

import {
  resolveAgentModelEffective,
  type AgentName,
} from '@server/application/agents/resolveAgentConfig.js'
import { getPricingCoverage } from '@server/application/bi/pricingCoverage.js'

/** Build a minimal `InUseModelRow` for the aggregator mock. */
function usage(
  modelSpec: string,
  opts: { totalTokens?: number; runCount?: number; lastSeenAt?: Date } = {},
): InUseModelRow {
  return {
    modelSpec,
    totalTokens: opts.totalTokens ?? 1000,
    runCount: opts.runCount ?? 1,
    lastSeenAt: opts.lastSeenAt ?? new Date('2026-05-20T10:00:00Z'),
  }
}

/** Build a minimal `IModelPricing` for the pricing-corpus mock. Only
 * the fields `lookupPricingFromRows` touches need to be sensible. */
function pricing(
  partial: Partial<IModelPricing> & { _id: string; namePattern: string },
): IModelPricing {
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

/** Default the effective-model resolver to a sentinel spec that
 * `normalizeSpec` rejects (unknown provider prefix → parseModelSpec
 * throws → null → skipped). Lets each test opt into the agents whose
 * effective resolution should contribute to the union without inheriting
 * leakage from earlier cases. Tests override per-agent via
 * `vi.mocked(...).mockImplementation(...)`.
 *
 * Why not "null and skip"? The real `resolveAgentModelEffective` always
 * returns a model — the chain has a hardcoded floor — so a null-based
 * sentinel would diverge from the production type. The unparseable-
 * spec sentinel matches the production behavior for "configured row
 * that can't normalize is silently dropped" (also tested explicitly
 * below in the unparseable-provider case). */
function noConfiguredAgents(): void {
  vi.mocked(resolveAgentModelEffective).mockImplementation(() => ({
    model: '__test-sentinel-no-config__:__none__',
    modelSource: 'hardcoded',
  }))
}

/** Build a mock implementation where the listed agents resolve to the
 * given spec and every other agent gets the unparseable sentinel (and
 * is silently skipped by `normalizeSpec`). Replaces the per-test
 * boilerplate of "if (agent === 'X') return ...; return sentinel" — a
 * compact way to declare "this test wires up the auditor; nothing else
 * contributes a configured row."
 *
 * Keyed by `AgentName` so typos surface at compile time and the test
 * key space stays locked to the runtime agent enum. */
function configureAgents(specByAgent: Partial<Record<AgentName, string>>): void {
  vi.mocked(resolveAgentModelEffective).mockImplementation((agent) => {
    const spec = specByAgent[agent]
    if (spec) return { model: spec, modelSource: 'app-settings' }
    return {
      model: '__test-sentinel-no-config__:__none__',
      modelSource: 'hardcoded',
    }
  })
}

beforeEach(() => {
  vi.mocked(resolveAgentModelEffective).mockReset()
  repoMock.aggregateInUseModels.mockReset()
  repoMock.listModelPricing.mockReset()
  noConfiguredAgents()
  repoMock.aggregateInUseModels.mockResolvedValue([])
  repoMock.listModelPricing.mockResolvedValue([])
})

describe('getPricingCoverage — usage-only (back-compat)', () => {
  it('returns a row for every historical-usage model when no agents are configured', async () => {
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('anthropic:claude-3-5-sonnet', {
        totalTokens: 12345,
        runCount: 3,
        lastSeenAt: new Date('2026-05-22T10:00:00Z'),
      }),
    ])
    repoMock.listModelPricing.mockResolvedValue([
      pricing({
        _id: 'p1',
        namePattern: 'anthropic:claude-3-5-sonnet',
        provider: 'anthropic',
      }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('anthropic:claude-3-5-sonnet')
    expect(row.totalTokens).toBe(12345)
    expect(row.runCount).toBe(3)
    expect(row.lastSeenAt).toBe('2026-05-22T10:00:00.000Z')
    expect(row.isPriced).toBe(true)
    expect(result.unpricedInUseCount).toBe(0)
  })
})

describe('getPricingCoverage — configured agent models', () => {
  it('surfaces a configured-only model with zero metrics and undefined lastSeenAt', async () => {
    // No historical usage. Auditor has a model pinned via the Models
    // admin page; it should appear in the report immediately.
    configureAgents({ auditor: 'anthropic:claude-haiku-4-5' })
    repoMock.listModelPricing.mockResolvedValue([
      pricing({
        _id: 'p1',
        namePattern: 'anthropic:claude-haiku-4-5',
        provider: 'anthropic',
      }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('anthropic:claude-haiku-4-5')
    expect(row.provider).toBe('anthropic')
    expect(row.model).toBe('claude-haiku-4-5')
    expect(row.totalTokens).toBe(0)
    expect(row.runCount).toBe(0)
    expect(row.lastSeenAt).toBeUndefined()
    expect(row.isPriced).toBe(true)
    // Priced row — does NOT contribute to the unpriced headline.
    expect(result.unpricedInUseCount).toBe(0)
  })

  it('dedupes when the same modelSpec is configured AND has historical usage; usage metrics win', async () => {
    // Same modelSpec is both pinned for the scanner agent and has
    // already been exercised by past runs. We must end up with ONE
    // row, and the metrics must come from the usage aggregate (not
    // be zeroed-out by the synthetic configured-row layer).
    configureAgents({ scanner: 'openai:gpt-5.4-mini' })
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('openai:gpt-5.4-mini', {
        totalTokens: 99999,
        runCount: 7,
        lastSeenAt: new Date('2026-05-22T10:00:00Z'),
      }),
    ])
    repoMock.listModelPricing.mockResolvedValue([
      pricing({ _id: 'p1', namePattern: 'openai:gpt-5.4-mini', provider: 'openai' }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('openai:gpt-5.4-mini')
    // Usage metrics survive — they would otherwise have been wiped to
    // zero if the configured-row layer overwrote the usage row.
    expect(row.totalTokens).toBe(99999)
    expect(row.runCount).toBe(7)
    expect(row.lastSeenAt).toBe('2026-05-22T10:00:00.000Z')
  })

  it('a configured-only model with no pricing row still counts toward unpricedInUseCount', async () => {
    configureAgents({ planner: 'anthropic:claude-opus-5' })
    // No pricing rows — the spec is unknown to the rate-card corpus.
    repoMock.listModelPricing.mockResolvedValue([])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('anthropic:claude-opus-5')
    expect(row.isPriced).toBe(false)
    expect(row.lastSeenAt).toBeUndefined()
    // The headline gap count includes configured-only unpriced models —
    // that's the entire point of the union.
    expect(result.unpricedInUseCount).toBe(1)
  })

  it('a configured-only model whose only pricing row is _unpriced: true still counts as unpriced', async () => {
    configureAgents({ generator: 'anthropic:claude-opus-5' })
    repoMock.listModelPricing.mockResolvedValue([
      pricing({
        _id: 'p1',
        namePattern: 'anthropic:claude-opus-5',
        provider: 'anthropic',
        _unpriced: true,
        inputCentsPer1M: 0,
        outputCentsPer1M: 0,
      }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    expect(result.models[0].isPriced).toBe(false)
    expect(result.unpricedInUseCount).toBe(1)
  })

  it('normalizes a model-only configured spec to the canonical provider:model form', async () => {
    // `resolveAgentModelEffective` can return the bare model id when
    // the AppSettings doc pins `model` without an explicit provider, or
    // when the chain falls through to the hardcoded fallback (which is
    // the bare id `'gpt-5.4-mini'`). The runtime resolver (and
    // TokenTracker on first run) would default that to `openai`; the
    // union must do the same so the rate-card lookup keyed on
    // `openai:gpt-5.4-mini` finds the row, and so a usage row with the
    // canonical form dedupes against it.
    configureAgents({ scanner: 'gpt-5.4-mini' })
    repoMock.listModelPricing.mockResolvedValue([
      pricing({ _id: 'p1', namePattern: 'openai:gpt-5.4-mini', provider: 'openai' }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    // The emitted modelSpec is the canonical `provider:model` form,
    // not the bare `gpt-5.4-mini` the resolver returned. That makes
    // the frontend's `coverageByPattern.get(row.namePattern)` lookup
    // hit and lets the rate-card lookup succeed.
    expect(result.models[0].modelSpec).toBe('openai:gpt-5.4-mini')
    expect(result.models[0].isPriced).toBe(true)
  })

  it('dedupes a model-only configured spec against a canonical-form usage row', async () => {
    configureAgents({ planner: 'gpt-5.4-mini' })
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('openai:gpt-5.4-mini', { totalTokens: 5000, runCount: 2 }),
    ])

    const result = await getPricingCoverage()
    // ONE row, not two — the model-only configured spec normalized
    // into the same canonical key the usage row already occupies.
    expect(result.models).toHaveLength(1)
    expect(result.models[0].modelSpec).toBe('openai:gpt-5.4-mini')
    // Usage metrics still win.
    expect(result.models[0].totalTokens).toBe(5000)
    expect(result.models[0].runCount).toBe(2)
  })

  it('skips a configured spec when the provider prefix is unparseable', async () => {
    // `parseModelSpec` throws on an unknown provider prefix; the union
    // SKIPS configured rows that can't normalize, since a row keyed on
    // a spec that can never match a `ModelPricing.namePattern` would
    // create permanent unpriced-banner noise the operator can't
    // action. (Usage rows fall back to the verbatim spec instead —
    // historical data deserves visibility.)
    configureAgents({ auditor: 'totally-fake-provider:foo' })

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(0)
  })

  it('preserves an unparseable USAGE spec verbatim (historical-data visibility)', async () => {
    // Usage rows are real consumed-tokens history; even if the spec
    // is malformed (legacy data, manual mongosh insert, etc.) the
    // operator needs to see the row in the report to triage. The
    // normalizer falls back to the verbatim spec for usage; the row
    // surfaces as isPriced=false.
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('totally-fake-provider:foo', { totalTokens: 42, runCount: 1 }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    expect(result.models[0].modelSpec).toBe('totally-fake-provider:foo')
    expect(result.models[0].totalTokens).toBe(42)
    expect(result.models[0].isPriced).toBe(false)
  })

  it('sorts configured-but-never-run rows to the end; usage rows sort newest-first ahead of them', async () => {
    // Two usage rows (different recency) + one configured-only row.
    // Expected order: newer-usage, older-usage, configured-only.
    configureAgents({ healer: 'anthropic:claude-haiku-4-5' })
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('openai:gpt-5.4-mini', {
        lastSeenAt: new Date('2026-05-22T10:00:00Z'),
      }),
      usage('anthropic:claude-3-5-sonnet', {
        lastSeenAt: new Date('2026-05-10T10:00:00Z'),
      }),
    ])

    const result = await getPricingCoverage()
    expect(result.models.map((m) => m.modelSpec)).toEqual([
      'openai:gpt-5.4-mini',
      'anthropic:claude-3-5-sonnet',
      'anthropic:claude-haiku-4-5',
    ])
    expect(result.models[2].lastSeenAt).toBeUndefined()
  })
})

describe('getPricingCoverage — effective per-agent resolution', () => {
  // The union goes wider: instead of iterating only the AppSettings-
  // pinned agents and skipping when the doc tier is unset, the report
  // calls `resolveAgentModelEffective` per runtime agent and always
  // gets back a spec (chain has a hardcoded floor). The tests below
  // pin the behavior the upstream resolver exposes here — env-only
  // configured agents, fallback de-dupe, usage-vs-effective dedupe,
  // and the hardcoded-fallback baseline.

  it('an env-only configured agent (no AppSettings pin) appears in the report with zero metrics', async () => {
    // The upstream resolver walks AppSettings → per-agent env →
    // DEFAULT_MODEL → ... — when the AppSettings tier is empty but
    // `AUDITOR_MODEL` is set, `resolveAgentModelEffective('auditor')`
    // returns the env value. Coverage must surface it as configured-
    // but-never-run.
    vi.mocked(resolveAgentModelEffective).mockImplementation((agent) => {
      if (agent === 'auditor') {
        return { model: 'openai:gpt-4o', modelSource: 'per-agent-env' }
      }
      return {
        model: '__test-sentinel-no-config__:__none__',
        modelSource: 'hardcoded',
      }
    })

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('openai:gpt-4o')
    expect(row.totalTokens).toBe(0)
    expect(row.runCount).toBe(0)
    expect(row.lastSeenAt).toBeUndefined()
  })

  it('when the resolver picks AppSettings over env (per the chain), only the AppSettings spec is exposed to coverage', async () => {
    // The resolver itself is the AppSettings-beats-env arbiter — by
    // the time coverage sees the result, only the winning spec is
    // visible. We pin the resolver's chosen output to assert coverage
    // doesn't synthesize an extra row from the loser-tier env value
    // (it can't — the env value never reaches coverage).
    vi.mocked(resolveAgentModelEffective).mockImplementation((agent) => {
      if (agent === 'auditor') {
        // Simulate "AppSettings auditor = anthropic:claude-3-5-sonnet
        // AND AUDITOR_MODEL=openai:gpt-4o"; resolver returned the
        // AppSettings winner. Coverage only ever sees this value.
        return {
          model: 'anthropic:claude-3-5-sonnet',
          modelSource: 'app-settings',
        }
      }
      return {
        model: '__test-sentinel-no-config__:__none__',
        modelSource: 'hardcoded',
      }
    })

    const result = await getPricingCoverage()
    const specs = result.models.map((m) => m.modelSpec)
    expect(specs).toContain('anthropic:claude-3-5-sonnet')
    // The env-tier spec must NOT appear — coverage only sees the
    // resolver's effective output, not the discarded lower-tier specs.
    expect(specs).not.toContain('openai:gpt-4o')
    expect(result.models).toHaveLength(1)
  })

  it('the same model resolved by multiple agents emits ONE deduped row, not six', async () => {
    // Critical baseline behavior: if every agent resolves to the same
    // model (e.g. DEFAULT_MODEL alone is set), the union must dedupe
    // by canonical modelSpec so the operator sees one rate-card row,
    // not six identical rows. Without dedupe a fresh install would
    // emit a card-table full of redundant entries.
    vi.mocked(resolveAgentModelEffective).mockImplementation(() => ({
      model: 'openai:gpt-4o-mini',
      modelSource: 'default-env',
    }))

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    expect(result.models[0].modelSpec).toBe('openai:gpt-4o-mini')
    expect(result.models[0].totalTokens).toBe(0)
    expect(result.models[0].runCount).toBe(0)
  })

  it('a usage row beats an effective-resolution row on dedupe — non-zero metrics survive', async () => {
    // The same model is both the effective resolution for an agent
    // AND has historical usage. Final row should preserve the usage
    // metrics — the configured-row layer must never overwrite a
    // usage row's `totalTokens`, `runCount`, or `lastSeenAt`.
    vi.mocked(resolveAgentModelEffective).mockImplementation((agent) => {
      if (agent === 'auditor') {
        return { model: 'openai:gpt-4o', modelSource: 'per-agent-env' }
      }
      return {
        model: '__test-sentinel-no-config__:__none__',
        modelSource: 'hardcoded',
      }
    })
    repoMock.aggregateInUseModels.mockResolvedValue([
      usage('openai:gpt-4o', {
        totalTokens: 54321,
        runCount: 9,
        lastSeenAt: new Date('2026-05-21T08:00:00Z'),
      }),
    ])

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    expect(row.modelSpec).toBe('openai:gpt-4o')
    // Usage metrics survive the configured-layer pass — the synthetic
    // zero-metrics row never clobbers the historical aggregate.
    expect(row.totalTokens).toBe(54321)
    expect(row.runCount).toBe(9)
    expect(row.lastSeenAt).toBe('2026-05-21T08:00:00.000Z')
  })

  it('the hardcoded fallback (bare model id) appears as the canonical openai:<id> row on a fresh install', async () => {
    // Fresh install: no AppSettings pins, no env overrides. Every
    // agent resolves to `HARDCODED_FALLBACK_MODEL` (the bare id
    // `'gpt-5.4-mini'`). `parseModelSpec` defaults the missing
    // provider prefix to `openai`, so `normalizeSpec` canonicalizes
    // to `openai:gpt-5.4-mini` — one row, not six (deduped across
    // agents), and the row is the canonical form that the
    // `bi.modelPricing` rate-card lookup expects.
    vi.mocked(resolveAgentModelEffective).mockImplementation(() => ({
      model: 'gpt-5.4-mini', // the bare HARDCODED_FALLBACK_MODEL value
      modelSource: 'hardcoded',
    }))

    const result = await getPricingCoverage()
    expect(result.models).toHaveLength(1)
    const row = result.models[0]
    // Canonical form, NOT the bare `gpt-5.4-mini` — coverage normalizes
    // the bare id through `parseModelSpec` which defaults the missing
    // provider to `openai`. This is the behavior already pinned for the
    // AppSettings-pin path, now also exercised on the hardcoded-fallback
    // path.
    expect(row.modelSpec).toBe('openai:gpt-5.4-mini')
    expect(row.totalTokens).toBe(0)
    expect(row.runCount).toBe(0)
    // No pricing rows registered — counts toward the unpriced banner.
    expect(row.isPriced).toBe(false)
    expect(result.unpricedInUseCount).toBe(1)
  })
})
