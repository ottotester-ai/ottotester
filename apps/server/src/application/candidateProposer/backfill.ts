/**
 * Boot-time backfill for reference documents uploaded before the
 * proposer existed.
 *
 * Reference docs first shipped without any candidate-extraction
 * pipeline. The proposer came later; any ref docs uploaded before
 * this code deploys lack an
 * `extractionStatus === 'done'` marker and won't auto-extract
 * unless we enqueue them.
 *
 * This module's `backfillProposerForPreSliceDocs` is called once
 * on server boot, after the Mongo connection is ready and the
 * dispatcher is started. It streams every ref doc whose
 * `extractionStatus` is missing OR non-terminal (`'pending'` /
 * `'extracting'`) and enqueues a proposer job for each. Idempotent
 * end-to-end:
 *
 *   - The application-layer enqueue skips when an outbox row
 *     already exists for the doc.
 *   - The outbox collection's partial dedup index is the
 *     storage-layer last word against duplicates.
 *   - `extractionStatus === 'done'` / `'failed'` docs are filtered
 *     out at the cursor (they explicitly opted out / had their
 *     terminal outcome).
 *
 * Runs async — the boot path does NOT await it (the migration could
 * be slow on a large install, and the dispatcher is already running
 * by then so each enqueue starts processing immediately). Errors
 * are logged but don't crash boot.
 */
import { iterateReferenceDocsNeedingExtraction } from '@server/domain/applications/applicationRepository.js'
import { enqueueProposerForReferenceDoc } from './enqueue.js'

export interface BackfillResult {
  scanned: number
  enqueued: number
  alreadyQueued: number
  enqueueFailed: number
}

/** Stream every pre-3A / non-terminal reference doc and enqueue the
 * proposer for each. Returns counts for observability — operators
 * see `scanned: 42, enqueued: 38, alreadyQueued: 4, enqueueFailed: 0`
 * in the boot log so a misconfigured install (alreadyQueued >>
 * scanned would suggest stuck inFlight rows; enqueueFailed > 0
 * suggests Mongo errors) is visible.
 *
 * Safe to call repeatedly — process restarts re-invoke this and the
 * idempotence guarantees ensure no duplicate work. */
export async function backfillProposerForPreSliceDocs(): Promise<BackfillResult> {
  const result: BackfillResult = {
    scanned: 0,
    enqueued: 0,
    alreadyQueued: 0,
    enqueueFailed: 0,
  }
  try {
    for await (const tuple of iterateReferenceDocsNeedingExtraction()) {
      result.scanned++
      const r = await enqueueProposerForReferenceDoc(tuple)
      switch (r.kind) {
        case 'enqueued':
          result.enqueued++
          break
        case 'already-queued':
          result.alreadyQueued++
          break
        case 'enqueue-failed':
          result.enqueueFailed++
          break
      }
    }
  } catch (e) {
    // A cursor-level failure (e.g. Mongo dropped the connection
    // mid-iteration) — log + return partial counts. A future boot
    // will retry.
    console.warn('[candidateProposer] backfill iteration failed mid-stream:', e)
  }
  return result
}

/** Boot helper: fires the backfill, logs the summary line. Safe to
 * fire-and-forget from the server's `server.listen` callback. */
export function startProposerBackfillOnBoot(): void {
  // Defer to the next tick so server.listen's other work (interval
  // dispatchers, scheduled-run polling) starts before we begin
  // pumping outbox rows in. Cosmetic ordering — has no correctness
  // impact since the dispatcher would pick up newly-enqueued rows
  // either way once it ticks.
  setImmediate(() => {
    void backfillProposerForPreSliceDocs()
      .then(r => {
        if (r.scanned > 0) {
          console.log(
            `[candidateProposer] backfill complete: scanned=${r.scanned} ` +
              `enqueued=${r.enqueued} alreadyQueued=${r.alreadyQueued} ` +
              `enqueueFailed=${r.enqueueFailed}`,
          )
        }
      })
      .catch(e => {
        console.warn('[candidateProposer] backfill bootstrap failed:', e)
      })
  })
}
