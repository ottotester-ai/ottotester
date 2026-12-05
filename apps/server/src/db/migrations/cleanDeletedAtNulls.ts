/**
 * Drop literal `deletedAt: null` from active rows.
 *
 * Phase 5c-2's first cut declared `Workspace.deletedAt` with
 * `default: null` in the Mongoose schema, which wrote `deletedAt:
 * null` to every active workspace. That sentinel collides with
 * BSON's `null < Date` ordering — `{ deletedAt: { $lte: cutoff } }`
 * matched every active workspace and would have hard-deleted live
 * data on the first 03:00 UTC sweep tick. The structural fix
 * removes the schema default so active rows have NO `deletedAt`
 * field at all; this migration cleans up rows that already got the
 * `null` written.
 *
 * Org docs are managed by Better Auth and never had a literal
 * `null` written to them by the adapter — but `recoverOrg` used to
 * `$set: { deletedAt: null }` (a previous fix), so any org that was
 * ever recovered carries the same sentinel. Same `$unset` cleanup.
 *
 * Idempotent: targets only docs where `deletedAt` is literally null
 * (not missing, not a Date). Safe to re-run.
 */
import mongoose from 'mongoose'

interface Result {
  workspacesCleaned: number
  orgsCleaned: number
}

export async function cleanDeletedAtNulls(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<Result> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[cleanDeletedAtNulls] mongoose.connection.db is undefined')

  // Match docs where `deletedAt` is literally null. `$type: 'null'`
  // distinguishes from "field missing" (which is the desired state).
  const wsResult = await db.collection('workspaces').updateMany(
    { deletedAt: { $type: 'null' } },
    { $unset: { deletedAt: '' } },
  )
  if ((wsResult.modifiedCount ?? 0) > 0) {
    log('info', `cleared deletedAt:null on ${wsResult.modifiedCount} workspace(s)`)
  }

  const orgResult = await db.collection('organizations').updateMany(
    { deletedAt: { $type: 'null' } },
    { $unset: { deletedAt: '' } },
  )
  if ((orgResult.modifiedCount ?? 0) > 0) {
    log('info', `cleared deletedAt:null on ${orgResult.modifiedCount} org(s)`)
  }

  return {
    workspacesCleaned: wsResult.modifiedCount ?? 0,
    orgsCleaned: orgResult.modifiedCount ?? 0,
  }
}
