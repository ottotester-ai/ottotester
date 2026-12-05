import { describe, it, expect } from 'vitest'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { snapshotTokens, deltaTokens } from '../artifactTokens.js'
import { computeArtifactCostCents } from '@server/infrastructure/bi/pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import mongoose, { Schema } from 'mongoose'
import { ArtifactTokenUsageSchema } from '@server/db/biModels/tokenUsage.js'

describe('artifactTokens', () => {
  describe('snapshotTokens', () => {
    it('returns the tracker cumulative totals, cache counts included', () => {
      const tracker = new TokenTracker()
      tracker.record(1, { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 })
      expect(snapshotTokens(tracker)).toEqual({
        promptTokens: 100,
        completionTokens: 40,
        totalTokens: 140,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })

    it('is all zeros for a fresh tracker', () => {
      expect(snapshotTokens(new TokenTracker())).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })

    it('accumulates across multiple recorded calls', () => {
      const tracker = new TokenTracker()
      tracker.record(1, { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 })
      tracker.record(2, { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 })
      expect(snapshotTokens(tracker)).toEqual({
        promptTokens: 160,
        completionTokens: 60,
        totalTokens: 220,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })
  })

  describe('deltaTokens', () => {
    it('computes after minus before per field', () => {
      const before = { promptTokens: 100, completionTokens: 40, totalTokens: 140 }
      const after = { promptTokens: 250, completionTokens: 90, totalTokens: 340 }
      expect(deltaTokens(before, after)).toEqual({
        promptTokens: 150,
        completionTokens: 50,
        totalTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })

    it('clamps a negative delta to 0 (defensive against snapshot mis-ordering)', () => {
      const before = { promptTokens: 500, completionTokens: 200, totalTokens: 700 }
      const after = { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
      expect(deltaTokens(before, after)).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })

    it('is zero when nothing was consumed between snapshots', () => {
      const snap = { promptTokens: 300, completionTokens: 120, totalTokens: 420 }
      expect(deltaTokens(snap, snap)).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
    })
  })

  it('snapshot+delta attributes exactly the spend recorded between the two snapshots', () => {
    const tracker = new TokenTracker()
    // Spend that predates the artifact (e.g. an earlier agent).
    tracker.record(1, { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 })
    const before = snapshotTokens(tracker)
    // The artifact's own firing — two iterations.
    tracker.record(2, { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 })
    tracker.record(3, { prompt_tokens: 250, completion_tokens: 100, total_tokens: 350 })
    const after = snapshotTokens(tracker)
    expect(deltaTokens(before, after)).toEqual({
      promptTokens: 750,
      completionTokens: 300,
      totalTokens: 1050,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
  })

  it('carries cache reads and writes, so an artifact costs what the run says it cost', () => {
    // One Anthropic call: whole input 2,000,000, of which 1,500,000 cache
    // reads and 300,000 cache writes. Priced from prompt and completion
    // alone, every cached token would count as fresh input.
    const rateCard = {
      _id: 'anthropic:claude-sonnet-4-5', namePattern: 'anthropic:claude-sonnet-4-5', provider: 'anthropic',
      inputCentsPer1M: 300, outputCentsPer1M: 1500, cacheReadCentsPer1M: 30, cacheWriteCentsPer1M: 375,
    } as unknown as IModelPricing
    const tracker = new TokenTracker()
    const before = snapshotTokens(tracker)
    tracker.record(1, {
      prompt_tokens: 2_000_000, completion_tokens: 120_000, total_tokens: 2_120_000,
      cache_read_input_tokens: 1_500_000, cache_creation_input_tokens: 300_000,
    }, { agent: 'generator', model: 'anthropic:claude-sonnet-4-5' })
    const tokens = deltaTokens(before, snapshotTokens(tracker))

    expect(tokens).toMatchObject({ cacheReadTokens: 1_500_000, cacheWriteTokens: 300_000 })
    const runCents = tracker.summarize([rateCard]).totalCostCents
    expect(computeArtifactCostCents('anthropic:claude-sonnet-4-5', tokens, [rateCard])).toBe(runCents)
    expect(runCents).toBe(398)
  })

  it('keeps the cache counts in a saved record, and reads an older record without them', () => {
    // Real Mongoose, no database: a field the sub-schema does not list is
    // dropped when the document is built, which is how a count would go
    // missing without any error.
    const db = new mongoose.Mongoose()
    const Score = db.model('ArtifactTokensProbe', new Schema({ tokens: { type: ArtifactTokenUsageSchema } }))
    const saved = new Score({ tokens: { promptTokens: 10, completionTokens: 2, totalTokens: 12, cacheReadTokens: 6, cacheWriteTokens: 3 } })
    expect(saved.validateSync()).toBeUndefined()
    expect(saved.toObject().tokens).toEqual({ promptTokens: 10, completionTokens: 2, totalTokens: 12, cacheReadTokens: 6, cacheWriteTokens: 3 })
    const older = new Score({ tokens: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } })
    expect(older.validateSync()).toBeUndefined()
  })
})
