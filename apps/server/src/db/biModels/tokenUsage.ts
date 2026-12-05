/**
 * ArtifactTokenUsage — token consumption for producing one audited
 * artifact: a generated test script (generator) or a test plan
 * (planner).
 *
 * Captured at generation time by snapshotting the run's `TokenTracker`
 * before and after the producing agent's firing (see
 * `application/bi/artifactTokens.ts`). This is the per-artifact figure
 * the quality detail reports surface — distinct from `RunMetrics`,
 * which only rolls tokens up per `(run, agent)`.
 *
 * `totalTokens` is the headline figure the report tables show;
 * `promptTokens` / `completionTokens` give the breakdown for the CSV
 * export and the quality-per-token efficiency metric.
 *
 * `cacheReadTokens` / `cacheWriteTokens` are the part of `promptTokens`
 * a cache served or filled. The artifact's cost is priced from them as the
 * run's is, so cached input is not charged as fresh. Optional: records
 * saved before they were captured have neither.
 *
 * Embedded as a sub-document on `RunScore` (`generationTokens`) and
 * `RunPlanScore` (`planningTokens`). Both reference the single
 * `ArtifactTokenUsageSchema` below so the two collections cannot drift.
 */
import { Schema } from 'mongoose'

export interface ArtifactTokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Embedded sub-schema for `ArtifactTokenUsage`. `_id: false` — it is
 * a value object, not an entity. Every field is required-with-min-0:
 * the snapshot helper always supplies all three, and a negative count
 * would be a bug worth surfacing rather than silently storing. */
export const ArtifactTokenUsageSchema = new Schema<ArtifactTokenUsage>(
  {
    promptTokens: { type: Number, required: true, min: 0 },
    completionTokens: { type: Number, required: true, min: 0 },
    totalTokens: { type: Number, required: true, min: 0 },
    cacheReadTokens: { type: Number, min: 0 },
    cacheWriteTokens: { type: Number, min: 0 },
  },
  { _id: false },
)
