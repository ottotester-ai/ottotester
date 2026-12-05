/**
 * printSnapshots — the only importer of `PrintSnapshot`.
 *
 * The PDF endpoint creates a snapshot of the assembled view model and
 * returns its id; the print route (loaded by headless Chromium) fetches
 * it by id from the single public `GET /api/print/snapshot/:id`
 * endpoint. The snapshot id is the only cap that endpoint authorizes
 * on — opaque, short-TTL (60s in v1) so a leaked id has minimal
 * value, and not enumerable (UUID v4).
 *
 * `expiresAt` is the only "lifetime" lever — leave it set for ephemeral
 * renders; pass `ttlSeconds: null` for the persisted-snapshot mode
 * (audit evidence, scheduled-delivery archive). Mongo's TTL index
 * (declared on the model) skips docs without the field.
 */
import { randomUUID } from 'node:crypto'
import { PrintSnapshot, type IPrintSnapshot } from '@server/db/models/PrintSnapshot.js'

/** Default TTL for ephemeral renders — 60 seconds. Long enough for
 * headless Chromium to navigate, fetch, and render; short enough that
 * a leaked id has minimal value. */
export const DEFAULT_SNAPSHOT_TTL_SECONDS = 60

export interface CreateSnapshotInput {
  workspaceId: string
  generatedByUserId: string
  definitionId: string
  definitionVersion: number
  viewModel: Record<string, unknown>
  /** TTL in seconds. Defaults to `DEFAULT_SNAPSHOT_TTL_SECONDS`. Pass
   * `null` to skip expiry entirely (persisted-snapshot mode). */
  ttlSeconds?: number | null
}

/** Lean record shape returned by `getSnapshot`. */
export interface SnapshotRecord {
  id: string
  workspaceId: string
  generatedByUserId: string
  definitionId: string
  definitionVersion: number
  viewModel: Record<string, unknown>
  createdAt: Date
  expiresAt?: Date
}

/** Create a snapshot and return its opaque id. */
export async function createSnapshot(input: CreateSnapshotInput): Promise<string> {
  const id = randomUUID()
  const ttlSeconds =
    input.ttlSeconds === null
      ? null
      : input.ttlSeconds ?? DEFAULT_SNAPSHOT_TTL_SECONDS
  const doc = new PrintSnapshot({
    _id: id,
    workspaceId: input.workspaceId,
    generatedByUserId: input.generatedByUserId,
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion,
    viewModel: input.viewModel,
    ...(ttlSeconds !== null
      ? { expiresAt: new Date(Date.now() + ttlSeconds * 1000) }
      : {}),
  })
  await doc.save()
  return id
}

/** Retrieve a snapshot by id. Returns `null` when missing or expired.
 * Mongo's TTL cleanup is eventually consistent (~60s reaper interval)
 * — a doc past its `expiresAt` may still be on disk briefly; this
 * function treats it as gone. */
export async function getSnapshot(id: string): Promise<SnapshotRecord | null> {
  const doc = await PrintSnapshot.findById(id).lean<IPrintSnapshot | null>()
  if (!doc) return null
  if (doc.expiresAt && doc.expiresAt.getTime() < Date.now()) return null
  return {
    id: String(doc._id),
    workspaceId: doc.workspaceId,
    generatedByUserId: doc.generatedByUserId,
    definitionId: doc.definitionId,
    definitionVersion: doc.definitionVersion,
    viewModel: doc.viewModel,
    createdAt: doc.createdAt,
    ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}),
  }
}
