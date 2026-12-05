/**
 * Candidate-priority backfill — stamps `priority` on legacy candidate
 * rows that predate the field.
 *
 * **Idempotent.** It matches only rows where `priority` is missing, computes the
 * band from the SAME shared `inferPriority` the write paths use, and sets it.
 * After the first successful pass nothing matches, so a re-run updates zero
 * rows — safe to run on every boot (the repo's schema-change discipline:
 * additive optional field + boot-time idempotent backfill).
 *
 * **Shape, not body, mirrors `embedBackfill.ts`.** Both are "find-needing →
 * per-row update → report" backfills, but the per-row work here is a pure local
 * inference (no embed provider, no batching/retry) and the filter is just
 * "priority missing", so there is nothing to share with the embed retry without
 * relocating an if-block. Deliberately a focused, parallel implementation.
 *
 * **Layer.** Domain — reads + writes the CandidateTest collection and reuses the
 * testCases priority helper (a pure sibling-domain util). Boot wiring composes
 * this from a higher layer.
 */
import { CandidateTest, type ICandidateTest } from '@server/db/models/CandidateTest.js'
import { inferPriority } from '@server/domain/testCases/priority.js'
import type { TestCasePriority } from '@server/db/models/TestPlan.js'

export type LogFn = (level: 'info' | 'warn', msg: string) => void

const noop: LogFn = () => {}

/** Counters for one pass — surfaced for the boot log. */
export interface CandidatePriorityBackfillReport {
  /** Rows found missing `priority`. */
  scanned: number
  /** Rows actually updated (equals `scanned` on a clean apply). */
  updated: number
}

/** How many updates to flush per `bulkWrite`. */
const BATCH = 500

/**
 * Run one pass. Streams every candidate missing `priority`, computes the band
 * from `inferPriority(name, intent)`, and bulk-updates in batches. Returns the
 * counts. Never throws fatally to the caller's expectation of a value — wrap at
 * the boot site for total safety.
 */
export async function runCandidatePriorityBackfill(
  log: LogFn = noop,
): Promise<CandidatePriorityBackfillReport> {
  const report: CandidatePriorityBackfillReport = { scanned: 0, updated: 0 }

  // Only rows with no priority — this is what makes a re-run a no-op.
  const cursor = CandidateTest.find(
    { priority: { $exists: false } },
    { _id: 1, name: 1, intent: 1 },
  )
    // Single-doc generic — the cursor yields one document at a time, not an array.
    .lean<Pick<ICandidateTest, '_id' | 'name' | 'intent'>>()
    .cursor()

  type PriorityUpdateOp = {
    updateOne: { filter: { _id: string }; update: { $set: { priority: TestCasePriority } } }
  }
  let ops: PriorityUpdateOp[] = []

  const flush = async (): Promise<void> => {
    if (ops.length === 0) return
    const res = await CandidateTest.bulkWrite(ops)
    report.updated += res.modifiedCount ?? 0
    ops = []
  }

  for await (const c of cursor) {
    report.scanned++
    ops.push({
      updateOne: {
        filter: { _id: c._id },
        update: { $set: { priority: inferPriority(c.name, c.intent) } },
      },
    })
    if (ops.length >= BATCH) await flush()
  }
  await flush()

  if (report.scanned > 0) {
    log('info', `candidate priority backfill: scanned=${report.scanned} updated=${report.updated}`)
  }
  return report
}

/**
 * Boot hook — runs the backfill once, off the critical path. Non-blocking
 * (`setImmediate`) and fully guarded so a backfill error can never break boot,
 * mirroring `startProposerBackfillOnBoot`.
 */
export function startCandidatePriorityBackfillOnBoot(
  log: LogFn = (lvl, msg) => console.log(`[candidatePriorityBackfill] ${lvl}: ${msg}`),
): void {
  setImmediate(() => {
    void runCandidatePriorityBackfill(log).catch((e) => {
      console.warn('[candidatePriorityBackfill] bootstrap failed:', e)
    })
  })
}
