/**
 * The random id the pool knows a run or proposal by, found or made.
 *
 * The one place an install's own id is exchanged for the one that is sent.
 * `PoolId` can only be made here, so a record builder that takes one cannot
 * be handed the install's own id by accident: a plain string does not fit.
 *
 * Layer: `domain/`. It reads and writes one collection and knows nothing of
 * the record or the network.
 */
import { TelemetryId, type ITelemetryId } from '@server/db/models/TelemetryId.js'
import type { TelemetryRecordKind } from '@server/db/models/TelemetryOutbox.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import { randomUUID } from 'node:crypto'

/** An id made for the pool, and nothing else. */
export type PoolId = string & { readonly __madeForThePool: unique symbol }

/**
 * The random id for a run or proposal: the one it already has, or a new one.
 *
 * `ownId` is the install's own key, and stays on the install. Two callers at
 * once agree: the unique index lets one insert win, and the other reads it.
 */
export async function telemetryIdFor(kind: TelemetryRecordKind, ownId: string): Promise<PoolId> {
  const found = await TelemetryId.findOne({ kind, ownId }).lean<ITelemetryId>()
  if (found) return found._id as PoolId
  try {
    const made = await TelemetryId.create({ _id: randomUUID(), kind, ownId })
    return made._id as PoolId
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err
    const winner = await TelemetryId.findOne({ kind, ownId }).lean<ITelemetryId>()
    if (!winner) throw err
    return winner._id as PoolId
  }
}
