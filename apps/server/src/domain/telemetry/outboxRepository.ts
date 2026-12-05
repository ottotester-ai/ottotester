/**
 * The queue of records waiting to reach the pool.
 *
 * A thin binding of the generic outbox repository to this channel's row,
 * plus the one thing this channel adds: an enqueue that refuses when the
 * install has telemetry off.
 *
 * **The setting is checked here as well as at the dispatcher.** That is
 * deliberate duplication, and it is the layered-seam rule in `CLAUDE.md`:
 * a rule that matters is enforced at every layer that can, each assuming
 * the one before it might fail. The strongest promise here is that an
 * install with telemetry off makes no outbound
 * request to any host of ours, and it is verified by capture rather than
 * by reading the code. Refusing at the queue means an install with
 * telemetry off has an empty collection rather than a full one held back
 * by a flag, so somebody who later flips the flag on does not
 * accidentally ship a month of history they never agreed to send.
 *
 * Layer: `domain/`, matching every other outbox repository in the
 * repository. The row is the install's own record of what it owes the
 * pool.
 */
import {
  TelemetryOutbox,
  type TelemetryOutboxRow,
  type TelemetryTransport,
} from '@server/db/models/TelemetryOutbox.js'
import {
  createOutboxRepository,
  isDuplicateKeyError,
  type OutboxRepository,
} from '@server/domain/outbox/index.js'
import { resolveTelemetry } from './enabled.js'
import type { RunRecord } from './runRecord.js'
import type { ProposalRecord } from './proposalRecord.js'

/** The channel's one transport. */
export const TELEMETRY_TRANSPORT_NAME: TelemetryTransport = 'pool'

const repository: OutboxRepository<TelemetryOutboxRow> =
  createOutboxRepository<TelemetryOutboxRow>(TelemetryOutbox)

/** The bound repository, for the dispatcher's boot wiring. */
export const telemetryOutboxRepository = repository

/**
 * What happened to an enqueue.
 *
 * `off` and `already-queued` are ordinary outcomes rather than errors:
 * the first is an install that has opted out, the second is two paths
 * finishing the same run at once, and neither is anything a caller
 * should raise.
 */
export type EnqueueOutcome =
  | { kind: 'queued'; rows: number }
  | { kind: 'off'; reason: string }
  | { kind: 'already-queued' }

/**
 * Queue the records for one agent's part in one run.
 *
 * `ownRunId` is the install's own id for the run. It goes on the row, where
 * the dedup index reads it, and nowhere else: the records hold the random id
 * made for telemetry, so the row's id and the payload's are different.
 *
 * Takes the finished records rather than the raw rows, so what is stored
 * is exactly what will be sent and nothing re-derives the shape later. A
 * record that reached this function has already passed the allowlist in
 * `runRecord.ts`.
 *
 * Enqueued one row at a time rather than in one insert, because the
 * partial unique index is what settles a race and an insert of many
 * would fail as a whole when only one of them collided.
 */
export async function enqueueRunRecords(
  records: readonly RunRecord[],
  ownRunId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnqueueOutcome> {
  return enqueueEach(
    records.map((record, index) => ({
      transport: TELEMETRY_TRANSPORT_NAME,
      recordId: record.recordId,
      kind: 'run' as const,
      runId: ownRunId,
      agentRole: record.agentRole,
      partIndex: index,
      // The record travels as the payload untouched. The repository
      // and the dispatcher never look inside it.
      payload: record as unknown as Record<string, unknown>,
    })),
    env,
  )
}

/**
 * Queue the records for one graded proposal, one per pass.
 *
 * `ownProposalKey` is the install's own key for it (`localProposalKey`). It
 * goes on the row, for the dedup index, and not into a record.
 *
 * The same rules as the run records: refused with telemetry off, stored
 * exactly as built by `proposalRecord.ts`, and a pass already queued does
 * not stop the other.
 */
export async function enqueueProposalRecords(
  records: readonly ProposalRecord[],
  ownProposalKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnqueueOutcome> {
  return enqueueEach(
    records.map((record) => ({
      transport: TELEMETRY_TRANSPORT_NAME,
      recordId: record.recordId,
      kind: 'proposal' as const,
      proposalId: ownProposalKey,
      pass: record.pass,
      payload: record as unknown as Record<string, unknown>,
    })),
    env,
  )
}

/** The enqueue both kinds share: the telemetry switch, then one row at a
 * time. */
async function enqueueEach(
  rows: Parameters<typeof repository.enqueue>[0][],
  env: NodeJS.ProcessEnv,
): Promise<EnqueueOutcome> {
  const telemetry = resolveTelemetry(env)
  if (!telemetry.enabled) return { kind: 'off', reason: telemetry.reason }

  if (rows.length === 0) return { kind: 'queued', rows: 0 }

  let queued = 0
  for (const row of rows) {
    try {
      await repository.enqueue(row)
      queued++
    } catch (err) {
      // Losing the race is the same outcome the check before the insert
      // would have produced, so it is reported rather than raised. Any
      // other failure is a real one and belongs to the caller.
      if (!isDuplicateKeyError(err)) throw err
      // Carry on to the next row rather than returning here. A part
      // already queued says nothing about the ones after it: a worker
      // that inserted part 0 and stopped leaves parts 1 onward missing,
      // and returning on the first collision would mean a retry looked
      // at part 0, saw a duplicate, and left the tail unqueued forever.
      continue
    }
  }

  // `already-queued` only when nothing at all landed. A partial success
  // is a success for the rows that landed, and the caller is told how
  // many rather than being left to assume none.
  return queued > 0 ? { kind: 'queued', rows: queued } : { kind: 'already-queued' }
}
