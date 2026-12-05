/**
 * signalExtractionSweepJob — registers the failure-signal extraction
 * sweep as a scheduled job.
 *
 * **Thin wrapper.** The per-variant scan + evidence-attach loop lives
 * in `runSignalExtractionSweep`. This file owns only the registration.
 *
 * **`code-owned-schedule`.** Hourly. The extractor's 14- and 30-day
 * lookback windows make an hour of latency acceptable; the cadence is
 * a product-tuned constant, not an operator preference.
 */
import { registerJob } from '../jobRegistry.js'
import { runSignalExtractionSweep } from '@server/application/analyzer/signalExtractionSweep.js'

registerJob({
  jobId: 'signalExtractionSweep',
  displayName: 'Failure-pattern evidence update',
  description:
    'Looks across recent test failures each hour and attaches supporting evidence to matching hints.',
  defaultCron: '0 * * * *',
  defaultTimezone: 'UTC',
  // Mongo scans across variants; 10 min headroom for a busy tenant.
  maxDurationSec: 600,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runSignalExtractionSweep(ctx.log)
    return {
      metrics: {
        variantsScanned: result.variantsScanned,
        evidenceAttached: result.evidenceAttached,
        signalsObserved: result.signalsObserved,
        suppressionsApplied: result.suppressionsApplied,
      },
      rowsTouched: result.evidenceAttached,
    }
  },
})
