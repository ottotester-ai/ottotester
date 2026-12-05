/**
 * Usage-capture tests for the embed chokepoint.
 *
 * Pins the optional-sink contract that the whole slice rests on:
 *   - No sink → no-op; the embed is byte-identical to one without capture
 *     (returns a vector, records nothing, logs nothing).
 *   - Sink present → exactly one entry with the FULL eight-field
 *     `NormalizedUsage` (input-only: prompt = input = total = tokens,
 *     every output/cache/reasoning field 0) keyed by the model
 *     ACTUALLY used for the call.
 *   - A sink that THROWS never affects the returned vector, and the
 *     failure is logged — but throttled, so a burst can't flood.
 *   - `embedTextsMany` SUMS `usage.tokens` across its 64-item chunks
 *     and records the batch total once.
 *   - End-to-end through the real `TokenTracker`: embedding tokens land
 *     in `byModel[embeddingModel]`, and stay counted even when the
 *     model is unpriced (`costCents: 0`) — usage ⊇ pricing.
 *
 * `ai`'s exports are an ESM namespace, so `vi.mock` (hoisted) with a
 * passthrough is the only way to control `embed` / `embedMany` — same
 * idiom as `domain/hints/retrieval/__tests__/embed.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, embed: vi.fn(), embedMany: vi.fn() }
})

import { embed, embedMany } from 'ai'
import {
  embedText,
  embedTextsMany,
  EMBEDDING_AGENT,
  __resetEmbeddingUsageWarnThrottle,
} from '@server/infrastructure/embed/index.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import type { LlmUsageSink, LlmUsageEntry } from '@server/infrastructure/llm/usageSink.js'

/** A sink that records every entry into an inspectable array. */
function capturingSink(): { sink: LlmUsageSink; entries: LlmUsageEntry[] } {
  const entries: LlmUsageEntry[] = []
  return { sink: { record: (e) => void entries.push(e) }, entries }
}

let warnSpy: ReturnType<typeof vi.spyOn>
let savedModel: string | undefined

beforeEach(() => {
  vi.mocked(embed).mockReset()
  vi.mocked(embedMany).mockReset()
  __resetEmbeddingUsageWarnThrottle()
  savedModel = process.env.EMBEDDING_MODEL
  // Pinned rather than deleted. These cases are about usage capture,
  // not about which model is default, and reading through to the
  // default made them fail when it changed.
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  if (savedModel === undefined) delete process.env.EMBEDDING_MODEL
  else process.env.EMBEDDING_MODEL = savedModel
  warnSpy.mockRestore()
})

describe('embedText — usage capture', () => {
  it('is a no-op with no sink (byte-identical to an embed without capture)', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2, 0.3], usage: { tokens: 42 } } as never)

    const result = await embedText('hello')

    expect(result.vector).toEqual([0.1, 0.2, 0.3])
    expect(result.embeddingModel).toBe('text-embedding-3-small')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('records one input-only NormalizedUsage keyed by the model used', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 42 } } as never)
    const { sink, entries } = capturingSink()

    const result = await embedText('hello', { usageSink: sink })

    expect(result.vector).toEqual([0.1])
    expect(entries).toHaveLength(1)
    expect(entries[0]!.modelSpec).toBe('text-embedding-3-small')
    expect(entries[0]!.usage).toEqual({
      promptTokens: 42,
      completionTokens: 0,
      totalTokens: 42,
      inputTokens: 42,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    })
  })

  it('attributes to the model actually used, not a hardcoded default', async () => {
    // A config that swaps the embedding model mid-run must attribute to
    // the model that really ran — the chokepoint captures its own
    // `resolveEmbeddingModel()` result.
    process.env.EMBEDDING_MODEL = 'text-embedding-3-large'
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 7 } } as never)
    const { sink, entries } = capturingSink()

    await embedText('hi', { usageSink: sink })

    expect(entries[0]!.modelSpec).toBe('text-embedding-3-large')
  })

  it('returns the vector even when the sink throws, and logs (rate-limited)', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.9], usage: { tokens: 5 } } as never)
    const throwing: LlmUsageSink = { record: () => { throw new Error('sink boom') } }

    // First call: the throw is swallowed, the vector still returns.
    const r1 = await embedText('a', { usageSink: throwing })
    expect(r1.vector).toEqual([0.9])
    // Second call in the same window: also returns, failure suppressed.
    const r2 = await embedText('b', { usageSink: throwing })
    expect(r2.vector).toEqual([0.9])

    // Logged-not-swallowed AND rate-limited: two failures → one line.
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0]![0])).toContain('sink boom')
  })
})

describe('embedTextsMany — usage capture', () => {
  it('sums usage.tokens across chunks and records the batch total once', async () => {
    // Three single-item chunks (chunkSize 1), each reporting 10 tokens.
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1]], usage: { tokens: 10 } } as never)
    const { sink, entries } = capturingSink()

    const results = await embedTextsMany(['a', 'b', 'c'], { chunkSize: 1, usageSink: sink })

    expect(results).toHaveLength(3)
    expect(vi.mocked(embedMany)).toHaveBeenCalledTimes(3)
    // One record for the whole batch, carrying the SUM (10 × 3).
    expect(entries).toHaveLength(1)
    expect(entries[0]!.usage.totalTokens).toBe(30)
    expect(entries[0]!.usage.inputTokens).toBe(30)
    expect(entries[0]!.usage.completionTokens).toBe(0)
  })

  it('records nothing when no sink is passed', async () => {
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1], [0.2]], usage: { tokens: 4 } } as never)

    const results = await embedTextsMany(['a', 'b'])

    expect(results).toHaveLength(2)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

describe('embed usage → TokenTracker (end-to-end)', () => {
  it('lands in byModel[embeddingModel]; unpriced → tokens counted, costCents 0', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2], usage: { tokens: 55 } } as never)
    const tracker = new TokenTracker()

    await embedText('query text', { usageSink: tracker.asUsageSink() })

    const byModel = tracker.getByModel()
    expect(byModel['text-embedding-3-small']).toBeDefined()
    expect(byModel['text-embedding-3-small']!.promptTokens).toBe(55)
    expect(byModel['text-embedding-3-small']!.totalTokens).toBe(55)

    // No pricing rows → the model is unpriced. Usage ⊇ pricing: tokens
    // stay counted, cost is 0 (this is the state until Slice A seeds
    // the embedding price). `summarize` warns once about the missing
    // price — swallowed by the console.warn spy.
    const summary = tracker.summarize([])
    const row = summary.perModel.find(r => r.model === 'text-embedding-3-small')!
    expect(row.promptTokens).toBe(55)
    expect(row.price).toBeNull()
    expect(row.costCents).toBe(0)
    expect(summary.totalCostCents).toBe(0)
  })
})

/**
 * The built-in local model. Its name carries a colon (`:F16`), which the
 * spec parser used to read as a provider separator, and no price list
 * carries a model that runs locally. Either one alone made every run warn.
 */
describe('the built-in local model reaches the tracker as free, without a warning', () => {
  const BUILT_IN = 'second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16'

  async function summarizeAfter(run: (tracker: TokenTracker) => Promise<unknown>) {
    process.env.EMBEDDING_MODEL = BUILT_IN
    const tracker = new TokenTracker()
    await run(tracker)
    const warnings: string[] = []
    const summary = tracker.summarize([], (_level, msg) => void warnings.push(msg))
    return { summary, warnings }
  }

  it('single embed: named, zero cost, reported, and no warning', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 12 } } as never)
    const { summary, warnings } = await summarizeAfter(t => embedText('x', { usageSink: t.asUsageSink() }))

    expect(warnings).toEqual([])
    expect(summary.perModel).toHaveLength(1)
    expect(summary.perModel[0]).toMatchObject({
      provider: 'openai',
      model: BUILT_IN,
      promptTokens: 12,
      costCents: 0,
      costSource: 'reported',
    })
  })

  it('batch embed: same', async () => {
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1]], usage: { tokens: 3 } } as never)
    const { summary, warnings } = await summarizeAfter(t =>
      embedTextsMany(['a', 'b'], { chunkSize: 1, usageSink: t.asUsageSink() }))

    expect(warnings).toEqual([])
    expect(summary.perModel[0]).toMatchObject({ model: BUILT_IN, promptTokens: 6, costCents: 0, costSource: 'reported' })
  })

  it('batch embed with one failed chunk: still zero and reported, counting the chunk that ran', async () => {
    vi.mocked(embedMany)
      .mockRejectedValueOnce(new Error('chunk down'))
      .mockResolvedValueOnce({ embeddings: [[0.1]], usage: { tokens: 3 } } as never)
    const { summary, warnings } = await summarizeAfter(t =>
      embedTextsMany(['a', 'b'], { chunkSize: 1, usageSink: t.asUsageSink() }))

    expect(warnings).toEqual([])
    expect(summary.perModel[0]).toMatchObject({ promptTokens: 3, costCents: 0, costSource: 'reported' })
  })

  it('batch embed where every chunk failed records nothing', async () => {
    vi.mocked(embedMany).mockRejectedValue(new Error('down'))
    const { summary } = await summarizeAfter(t =>
      embedTextsMany(['a', 'b'], { chunkSize: 1, usageSink: t.asUsageSink() }))

    expect(summary.perModel).toEqual([])
  })

  it('a bought model is still left to the price list', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 12 } } as never)
    const { sink, entries } = capturingSink()

    await embedText('x', { usageSink: sink })

    expect(entries[0]!.usage.reportedCostCents).toBeUndefined()
  })

  describe('the same model name served from somewhere else is not assumed free', () => {
    const saved = { url: process.env.DEFAULT_EMBEDDING_BASE_URL, provider: process.env.EMBEDDING_PROVIDER }
    afterEach(() => {
      if (saved.url === undefined) delete process.env.DEFAULT_EMBEDDING_BASE_URL
      else process.env.DEFAULT_EMBEDDING_BASE_URL = saved.url
      if (saved.provider === undefined) delete process.env.EMBEDDING_PROVIDER
      else process.env.EMBEDDING_PROVIDER = saved.provider
    })

    async function costRecordedWith(env: Record<string, string>) {
      process.env.EMBEDDING_MODEL = BUILT_IN
      delete process.env.DEFAULT_EMBEDDING_BASE_URL
      delete process.env.EMBEDDING_PROVIDER
      Object.assign(process.env, env)
      vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 12 } } as never)
      vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1]], usage: { tokens: 3 } } as never)
      const one = capturingSink()
      const many = capturingSink()
      await embedText('x', { usageSink: one.sink })
      await embedTextsMany(['a'], { usageSink: many.sink })
      return [one.entries[0]!.usage.reportedCostCents, many.entries[0]!.usage.reportedCostCents]
    }

    it('an address of its own keeps the ordinary accounting', async () => {
      expect(await costRecordedWith({ DEFAULT_EMBEDDING_BASE_URL: 'https://embed.example.com/v1' }))
        .toEqual([undefined, undefined])
    })

    it('a supplier setting does not move the call off the built-in container, so it stays free', async () => {
      // EMBEDDING_PROVIDER is ignored under the built-in model, so it
      // changes neither the client nor the address.
      expect(await costRecordedWith({ EMBEDDING_PROVIDER: 'openrouter' })).toEqual([0, 0])
      expect(await costRecordedWith({ EMBEDDING_PROVIDER: 'openai' })).toEqual([0, 0])
    })

    it('a seller-reported charge from an address of its own is kept, whatever the supplier setting says', async () => {
      process.env.EMBEDDING_MODEL = BUILT_IN
      process.env.EMBEDDING_PROVIDER = 'openai'
      process.env.DEFAULT_EMBEDDING_BASE_URL = 'https://embed.example.com/v1'
      const charged = { usage: { tokens: 12 }, providerMetadata: { openrouter: { usage: { cost: 0.02 } } } }
      vi.mocked(embed).mockResolvedValue({ embedding: [0.1], ...charged } as never)
      vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1]], ...charged } as never)
      const one = capturingSink()
      const many = capturingSink()
      await embedText('x', { usageSink: one.sink })
      await embedTextsMany(['a'], { usageSink: many.sink })
      expect(one.entries[0]!.usage.reportedCostCents).toBe(2)
      expect(many.entries[0]!.usage.reportedCostCents).toBe(2)
    })

    it('the container address written out in full is still the built-in server', async () => {
      expect(await costRecordedWith({ DEFAULT_EMBEDDING_BASE_URL: 'http://embeddings:80/v1' })).toEqual([0, 0])
    })
  })
})

/**
 * Naming and timing embedding spend.
 *
 * The tokens above were always counted correctly — they were just
 * anonymous. With no `agent`, the tracker's `agent || 'unknown'`
 * fallback filed them in the per-agent table under the name `unknown`:
 * real spend an operator had no way to identify, and no way to tell
 * apart from an accounting bug.
 *
 * Naming it is only half the fix, which is why the duration is pinned
 * here too. A named row with no duration materializes as
 * `durationMs: 0`, which the drill-down renders as `0.0s` — trading a
 * mislabeled row for a row that claims it took no time.
 */
describe('embedding spend is named and timed', () => {
  it('is attributed to the embedding agent, not left anonymous', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 42 } } as never)
    const { sink, entries } = capturingSink()

    await embedText('hello', { usageSink: sink })

    expect(entries[0]!.agent).toBe(EMBEDDING_AGENT)
  })

  it('reports its own wall time, having no agent span to be timed by', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 42 } } as never)
    const { sink, entries } = capturingSink()

    await embedText('hello', { usageSink: sink })

    // A real number, not merely present — `undefined` and `0` both
    // render as a dash, so either would leave the column blank.
    expect(typeof entries[0]!.durationMs).toBe('number')
    expect(entries[0]!.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('reaches the tracker as a named, timed agent — not "unknown"', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2], usage: { tokens: 55 } } as never)
    const tracker = new TokenTracker()

    await embedText('query text', { usageSink: tracker.asUsageSink() })

    expect(Object.keys(tracker.getAgentDurations())).toContain(EMBEDDING_AGENT)
    expect(Object.keys(tracker.getAgentDurations())).not.toContain('unknown')
    // Still counted in the run's totals — naming it must not move the
    // money anywhere.
    expect(tracker.getTotals().totalTokens).toBe(55)
  })

  it('times the batch once, matching the single usage record it emits', async () => {
    // `embedTextsMany` makes one provider call per chunk but records ONE
    // aggregate. The duration has to follow the same rule or the two
    // halves of the row describe different things.
    vi.mocked(embedMany).mockResolvedValue({ embeddings: [[0.1], [0.2]], usage: { tokens: 4 } } as never)
    const { sink, entries } = capturingSink()

    await embedTextsMany(['a', 'b'], { usageSink: sink })

    expect(entries).toHaveLength(1)
    expect(entries[0]!.agent).toBe(EMBEDDING_AGENT)
    expect(typeof entries[0]!.durationMs).toBe('number')
  })
})
