/**
 * candidateEmbedBackfillJob — registers the candidate-embedding
 * backfill as a scheduled job.
 *
 * **Thin wrapper.** The actual scan + embed + write loop lives in
 * `runCandidateEmbedBackfill` under `domain/candidateTests/`. Both
 * the standalone admin script and this scheduled-job wrapper call
 * the same domain function — no drift between "what the script
 * does" and "what the job does."
 *
 * **Cadence default.** Every 6 hours, in UTC by default. The first
 * registered-row gets a `timezone` of `UTC` (operator may change via
 * the admin UI; `editPolicy` is `schedule-editable`).
 *
 * **`maxDurationSec` default.** 300s (5 min). Embedding 200 candidates
 * typically completes in under a minute, but the OpenAI batch API
 * has occasional minute-long stalls; 5 min gives headroom without
 * tolerating a stuck job.
 */
import { registerJob } from '../jobRegistry.js'
import { runCandidateEmbedBackfill } from '@server/domain/candidateTests/embedBackfill.js'

registerJob({
  jobId: 'candidateEmbedBackfill',
  displayName: 'Candidate-embedding backfill',
  description: 'Retries candidate tests whose embed call failed.',
  defaultCron: '0 */6 * * *',
  defaultTimezone: 'UTC',
  maxDurationSec: 300,
  editPolicy: 'schedule-editable',
  run: async (ctx) => {
    const report = await runCandidateEmbedBackfill(
      {
        apply: true,
        // Limit per-invocation to a conservative batch so a stuck
        // embed provider can't blow the run-window. Operators can
        // tighten further via the admin UI's "If a run takes longer
        // than X" guardrail (not implemented in slice 1).
        limit: 200,
        skipStaleModel: false,
      },
      ctx.log,
    )
    return {
      metrics: {
        candidatesScanned: report.candidates,
        embedded: report.embedded,
        failed: report.failed,
      },
      rowsTouched: report.embedded + report.failed,
    }
  },
})
