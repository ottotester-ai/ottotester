/**
 * testCopyRecoveryJob — registers the check that puts back copies of tests
 * between variants that were cut off partway.
 *
 * Thin wrapper: the work lives in `recoverUnfinishedCopies`. Startup runs
 * it too, but a copy cut off in the ten minutes before a restart is left
 * then, since it might still be running on another server. Without this
 * job such a copy would wait for the next copy into that variant, or the
 * next restart, leaving the variant half copied in between.
 *
 * `code-owned-schedule`, every 15 minutes. With nothing cut off it reads
 * one index and writes nothing.
 */
import { registerJob } from '../jobRegistry.js'
import { recoverUnfinishedCopies } from '@server/application/testCopy/copyTests.js'

registerJob({
  jobId: 'testCopyRecovery',
  displayName: 'Finish cut-off test copies',
  description:
    'Puts a variant back when a copy of tests into it, or an Undo of one, stopped partway, using the record the copy kept.',
  defaultCron: '*/15 * * * *',
  defaultTimezone: 'UTC',
  // Each cut-off copy puts back at most the tests it replaced.
  maxDurationSec: 300,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const recovered = await recoverUnfinishedCopies()
    if (recovered > 0) ctx.log('info', `put back ${recovered} copy(ies) of tests cut off partway`)
    return { metrics: { recovered }, rowsTouched: recovered }
  },
})
