/**
 * Repository for the `callchargelookupoutboxes` collection.
 *
 * Thin per-channel binding of the generic outbox primitive, the same shape
 * as the grading channel's. It sits in `domain/spend/` because the work it
 * queues finishes measuring what a run cost, beside `OrgUsage` and the
 * out-of-run spend ledger.
 *
 * Owns only this channel's specifics:
 *   - Binds `createOutboxRepository` to this channel's row type.
 *   - A typed `enqueueCallChargeLookup`, which reads a duplicate call id
 *     as "already queued".
 *   - `claimUsageAddition`, the one-time claim taken before a charge is
 *     added to the organization's spend.
 */
import {
  CallChargeLookupOutbox,
  type CallChargeLookupOutboxRow,
  type CallChargeLookupTransport,
} from '@server/db/models/CallChargeLookupOutbox.js'
import {
  createOutboxRepository,
  isDuplicateKeyError,
  type OutboxRepository,
} from '@server/domain/outbox/index.js'

/** The channel's transport name, shared by the dispatcher and the tests. */
export const CALL_CHARGE_LOOKUP_TRANSPORT_NAME: CallChargeLookupTransport = 'call-charge-lookup'

const repository: OutboxRepository<CallChargeLookupOutboxRow> =
  createOutboxRepository<CallChargeLookupOutboxRow>(CallChargeLookupOutbox)

/** The bound repository, for the dispatcher loop. */
export const callChargeLookupOutboxRepository = repository

/** One lookup to queue, for a run or for the organization alone. */
export type EnqueueCallChargeLookupInput = {
  orgId: string
  callId: string
  agent: string
  modelSpec: string
  triggeredByUserId?: string
} & (
  | { target?: 'run'; workspaceId: string; runId: string; runCompletedAt: Date }
  | { target: 'org'; workspaceId?: string; source: string; calledAt: Date }
)

/** Queue one lookup. `already-queued` when this call id has a row, which
 * only a re-finalized run produces. */
export async function enqueueCallChargeLookup(
  input: EnqueueCallChargeLookupInput,
): Promise<'queued' | 'already-queued'> {
  try {
    const target = input.target === 'org'
      ? { target: 'org' as const, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), source: input.source, calledAt: input.calledAt }
      : { target: 'run' as const, workspaceId: input.workspaceId, runId: input.runId, runCompletedAt: input.runCompletedAt }
    await repository.enqueue({
      transport: CALL_CHARGE_LOOKUP_TRANSPORT_NAME,
      ...target,
      orgId: input.orgId,
      callId: input.callId,
      agent: input.agent,
      modelSpec: input.modelSpec,
      ...(input.triggeredByUserId ? { triggeredByUserId: input.triggeredByUserId } : {}),
      payload: {},
    } as never)
    return 'queued'
  } catch (err) {
    if (isDuplicateKeyError(err)) return 'already-queued'
    throw err
  }
}

/** Remove an organization's out-of-run lookups, when the organization is
 * deleted. A run's lookups go with their workspace. */
export async function deleteOrgLookups(orgId: string): Promise<number> {
  const r = await CallChargeLookupOutbox.deleteMany({ orgId, target: 'org' })
  return r.deletedCount ?? 0
}

/**
 * Claim the right to add this row's charge to the organization's spend.
 *
 * True only for the one call that stamps `usageAddedAt`, in a single
 * `findOneAndUpdate`. Taken BEFORE the increment, the same order
 * `recordRunSpend` uses: a crash between the claim and the increment
 * under-counts, which the recompute action repairs from `RunMetrics`,
 * and nothing can ever count it twice.
 */
export async function claimUsageAddition(rowId: string, chargeCents: number): Promise<boolean> {
  const claimed = await CallChargeLookupOutbox.findOneAndUpdate(
    { _id: rowId, usageAddedAt: { $exists: false } },
    { $set: { usageAddedAt: new Date(), chargeCents } },
  )
  return claimed !== null
}
