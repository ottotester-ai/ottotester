/**
 * hintEmbedBackfillJob — registers the hint-embedding backfill as a
 * scheduled job. Sibling of
 * `candidateEmbedBackfillJob`.
 *
 * **Thin wrapper.** The actual scan + embed + write loop lives in
 * `runHintEmbedBackfill` under `domain/hints/`. Both the standalone
 * admin script and this scheduled-job wrapper call the same domain
 * function.
 */
import { registerJob } from '../jobRegistry.js'
import { runHintEmbedBackfill } from '@server/domain/hints/embedBackfill.js'

registerJob({
  jobId: 'hintEmbedBackfill',
  displayName: 'Hint-embedding backfill',
  description: 'Retries hints whose embed call failed.',
  defaultCron: '0 */6 * * *',
  defaultTimezone: 'UTC',
  maxDurationSec: 300,
  editPolicy: 'schedule-editable',
  run: async (ctx) => {
    const report = await runHintEmbedBackfill(
      {
        apply: true,
        limit: 200,
        skipStaleModel: false,
      },
      ctx.log,
    )
    return {
      metrics: {
        hintsScanned: report.candidates,
        embedded: report.embedded,
        failed: report.failed,
      },
      rowsTouched: report.embedded + report.failed,
    }
  },
})
