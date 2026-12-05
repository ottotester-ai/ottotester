/**
 * runCandidateEmbedBackfill — shared retry logic for candidate-test
 * embeddings.
 *
 * **Why this file exists.** The candidate write path persists rows with
 * `pendingEmbed: true` and `vector: null` when the live embed call
 * fails (revoked key, quota, network blip). Periodically, we scan for
 * those rows and retry. Before this file, the retry lived inline in
 * `scripts/backfillCandidateEmbeddings.ts` — a CLI-only entry point.
 * The scheduled-jobs surface needs the same logic to run on a
 * cadence, so the body moves here and BOTH the script AND the new
 * `candidateEmbedBackfillJob` call this single function. No drift
 * between "what the script does" and "what the job does."
 *
 * **Layer.** Domain. The function reads + writes the CandidateTest
 * collection and the embed retrieval surface; both of those live in
 * the candidateTests domain. The script and the job wrapper both
 * compose this — they are higher-layer entry points.
 *
 * **Idempotent + stateless.** Each invocation finds the current set of
 * pending candidates and tries them once. A failed embed re-flags the
 * row as `pendingEmbed: true` so the next invocation picks it up.
 * Safe to run on overlapping schedules (the lower layer's
 * `embedCandidatesMany` is batched and re-runs are wasteful but
 * harmless).
 */
import { CandidateTest, type ICandidateTest } from '@server/db/models/CandidateTest.js'
import {
  embedCandidatesMany,
  resolveEmbeddingModel,
  setCandidateEmbedding,
  markCandidatePendingEmbed,
  type CandidateEmbedInput,
} from './index.js'

/** Options accepted by `runCandidateEmbedBackfill`. */
export interface CandidateEmbedBackfillOpts {
  /** Actually write updates. When false, scan + report only. The CLI
   * script defaults this to false ("dry-run by default"); the
   * scheduled-job wrapper passes true. */
  apply: boolean
  /** Scope the scan to a single workspace. Both call sites accept
   * this; the scheduled job runs unscoped (no `workspace` set). */
  workspace?: string
  /** Cap the per-invocation batch size. The scheduled job caps to a
   * conservative value to avoid hammering the embed provider; the CLI
   * may want a higher cap during a manual catch-up. */
  limit?: number
  /** When true, skip candidates whose stored `embeddingModel` differs
   * from the current env-configured model. Useful when a corpus
   * mismatch is intentional (rare). The scheduled-job path leaves
   * this false. */
  skipStaleModel: boolean
}

/** Outcome of one invocation. Used as the `metrics` block on the
 * resulting ScheduledJobRun row and printed by the CLI. */
export interface CandidateEmbedBackfillReport {
  /** Total candidates the scan found that need attention. */
  candidates: number
  /** Successfully embedded this invocation. */
  embedded: number
  /** Embed call failed; re-flagged pendingEmbed for the next pass. */
  failed: number
}

/** Per-row reason classifier — surfaced by the CLI's dry-run report
 * and by the scheduled-job log excerpt for spot-check forensics. */
export type LogLevel = 'info' | 'warn' | 'error'
export type LogFn = (level: LogLevel, msg: string) => void

/** Flatten a candidate's steps into the single text block the embed
 * input expects. Same shape as
 * `application/candidateProposer/transport.ts`'s private
 * `flattenStepsForEmbedding`. Replicated here (rather than imported)
 * to keep the candidate domain free of application-layer dependencies
 * — the candidate domain is the LOWER layer; application/ composes it,
 * not the other way around. */
function flattenStepsForEmbedding(steps: ICandidateTest['steps']): string | undefined {
  if (!steps || steps.length === 0) return undefined
  return steps
    .map((s) => {
      const lines: string[] = []
      if (s.perform) lines.push(s.perform)
      for (const e of s.expect ?? []) lines.push(e.description)
      return lines.join('\n')
    })
    .join('\n')
}

function buildEmbedInput(c: ICandidateTest): CandidateEmbedInput {
  return {
    name: c.name,
    description: c.description,
    stepsText: flattenStepsForEmbedding(c.steps),
  }
}

/** Find candidates needing a backfill. Same `$or` shape the hint
 * sweeper uses (`runHintEmbedBackfill`). Active candidates only. */
async function findCandidatesNeedingEmbed(
  opts: CandidateEmbedBackfillOpts,
  currentModel: string,
): Promise<ICandidateTest[]> {
  const baseFilter: Record<string, unknown> = { deletedAt: { $exists: false } }
  if (opts.workspace) baseFilter.workspaceId = opts.workspace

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
  const query = CandidateTest.find(filter).sort({ createdAt: 1 })
  if (opts.limit) query.limit(opts.limit)
  return query.lean<ICandidateTest[]>().exec()
}

/** Run one pass of the candidate-embedding backfill.
 *
 * **Invariant.** Every candidate matched by the scan is either embedded
 * (counter goes up on `embedded`) or re-flagged as `pendingEmbed: true`
 * (counter goes up on `failed`). The return shape's three counters MUST
 * satisfy `embedded + failed === candidates` after a successful APPLY
 * pass — the scheduled-job auditor relies on this to detect partial
 * failures.
 *
 * **APPLY vs scan mode.** When `opts.apply` is false, this function
 * returns the same `candidates` count but `embedded` and `failed` stay
 * at 0 — the dry-run path that the CLI uses for "tell me what would
 * change without writing." The scheduled-job wrapper always passes
 * `apply: true`. */
export async function runCandidateEmbedBackfill(
  opts: CandidateEmbedBackfillOpts,
  log: LogFn,
): Promise<CandidateEmbedBackfillReport> {
  const currentModel = resolveEmbeddingModel()
  const report: CandidateEmbedBackfillReport = { candidates: 0, embedded: 0, failed: 0 }

  const candidates = await findCandidatesNeedingEmbed(opts, currentModel)
  report.candidates = candidates.length

  if (candidates.length === 0) {
    log('info', 'No candidates need backfill.')
    return report
  }

  log('info', `Found ${candidates.length} candidate(s) needing backfill.`)

  if (!opts.apply) {
    // Scan-only — emit a sample for the CLI's dry-run report and
    // return. The job never takes this path.
    const sample = candidates.slice(0, 5)
    for (const c of sample) {
      const reason = c.pendingEmbed
        ? 'pendingEmbed=true'
        : !c.vector
          ? 'no vector'
          : c.embeddingModel !== currentModel
            ? `model-stale (${c.embeddingModel ?? 'unset'} → ${currentModel})`
            : 'unknown'
      log('info', `  - ${c._id} "${c.name}": ${reason}`)
    }
    if (candidates.length > sample.length) {
      log('info', `  ...and ${candidates.length - sample.length} more`)
    }
    return report
  }

  const inputs = candidates.map(buildEmbedInput)
  // Forward the log down into the embed batch so per-batch failures
  // (rate-limit, malformed payload) surface in the same stream.
  const results = await embedCandidatesMany(inputs, { log })

  for (let i = 0; i < candidates.length; i++) {
    const result = results[i]
    const cand = candidates[i]
    if (result) {
      await setCandidateEmbedding(cand._id, result)
      report.embedded++
    } else {
      await markCandidatePendingEmbed(cand._id)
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
