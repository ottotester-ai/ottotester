/**
 * runHintEmbedBackfill — shared retry logic for hint embeddings.
 *
 * **Why this file exists.** The hint write path persists rows with
 * `pendingEmbed: true` and `vector: null` when the live embed call
 * fails. A periodic sweep retries those rows. Before this file, the
 * sweep lived inline in `scripts/backfillHintEmbeddings.ts`. The
 * scheduled-jobs surface needs the same logic on a cadence,
 * so the body moves here and BOTH the script AND the new
 * `hintEmbedBackfillJob` call this one function. No drift between
 * "what the script does" and "what the job does."
 *
 * Mirrors the sibling `runCandidateEmbedBackfill` in
 * `domain/candidateTests/`.
 */
import { Hint, type IHint } from '@server/db/models/Hint.js'
import * as hintRepo from './hintRepository.js'
import {
  embedHintsMany,
  resolveEmbeddingModel,
  type HintEmbedInput,
} from './retrieval/embed.js'

/** Options accepted by `runHintEmbedBackfill`. */
export interface HintEmbedBackfillOpts {
  /** Actually write updates. When false, scan + report only. The CLI
   * script defaults this to false ("dry-run by default"); the
   * scheduled-job wrapper passes true. */
  apply: boolean
  /** Scope the scan to a single variant. Both call sites accept this;
   * the scheduled job runs unscoped. */
  variant?: string
  /** Cap the per-invocation batch size. */
  limit?: number
  /** When true, skip hints whose stored `embeddingModel` differs from
   * the current env-configured model. */
  skipStaleModel: boolean
}

/** Outcome of one invocation. Used as the `metrics` block on the
 * resulting ScheduledJobRun row. */
export interface HintEmbedBackfillReport {
  candidates: number
  embedded: number
  failed: number
}

export type LogLevel = 'info' | 'warn' | 'error'
export type LogFn = (level: LogLevel, msg: string) => void

function buildEmbedInput(h: IHint): HintEmbedInput {
  return {
    category: h.category,
    element: h.element,
    pattern: h.pattern,
    antipattern: h.antipattern,
    selector: h.selector,
  }
}

async function findHintsNeedingEmbed(
  opts: HintEmbedBackfillOpts,
  currentModel: string,
): Promise<IHint[]> {
  const baseFilter: Record<string, unknown> = { active: true }
  if (opts.variant) baseFilter.variantId = opts.variant

  const orConditions: Record<string, unknown>[] = [
    { pendingEmbed: true },
    { vector: { $exists: false } },
    { vector: null },
  ]
  if (!opts.skipStaleModel) {
    orConditions.push({ embeddingModel: { $exists: true, $ne: currentModel } })
    orConditions.push({ embeddingModel: { $exists: false }, vector: { $exists: true } })
  }

  const filter = { ...baseFilter, $or: orConditions }
  const query = Hint.find(filter).sort({ createdAt: 1 })
  if (opts.limit) query.limit(opts.limit)
  return query.lean<IHint[]>().exec()
}

/** Run one pass of the hint-embedding backfill. See sibling
 * `runCandidateEmbedBackfill` for the invariant + dry-run-mode
 * contract — same shape applies here. */
export async function runHintEmbedBackfill(
  opts: HintEmbedBackfillOpts,
  log: LogFn,
): Promise<HintEmbedBackfillReport> {
  const currentModel = resolveEmbeddingModel()
  const report: HintEmbedBackfillReport = { candidates: 0, embedded: 0, failed: 0 }

  const hints = await findHintsNeedingEmbed(opts, currentModel)
  report.candidates = hints.length

  if (hints.length === 0) {
    log('info', 'No hints need backfill.')
    return report
  }

  log('info', `Found ${hints.length} hint(s) needing backfill.`)

  if (!opts.apply) {
    const sample = hints.slice(0, 5)
    for (const h of sample) {
      const reason = h.pendingEmbed
        ? 'pendingEmbed=true'
        : !h.vector
          ? 'no vector'
          : h.embeddingModel !== currentModel
            ? `model-stale (${h.embeddingModel ?? 'unset'} → ${currentModel})`
            : 'unknown'
      log('info', `  - ${h._id}: ${reason}`)
    }
    if (hints.length > sample.length) {
      log('info', `  ...and ${hints.length - sample.length} more`)
    }
    return report
  }

  const inputs = hints.map(buildEmbedInput)
  const results = await embedHintsMany(inputs, { log })

  for (let i = 0; i < hints.length; i++) {
    const result = results[i]
    const hint = hints[i]
    if (result) {
      await hintRepo.setHintEmbedding(hint._id, result)
      report.embedded++
    } else {
      await hintRepo.markHintPendingEmbed(hint._id)
      report.failed++
    }
  }

  log(
    'info',
    `Done. embedded=${report.embedded} failed=${report.failed} of ${report.candidates}`,
  )
  if (report.failed > 0) {
    log('warn', 'Failed entries flagged pendingEmbed=true; next pass will retry.')
  }
  return report
}
