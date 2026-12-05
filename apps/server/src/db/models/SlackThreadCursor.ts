/**
 * SlackThreadCursor — last delivered Slack message per threading key.
 *
 * Threading semantics are per-channel, per-(applicationId, variantId,
 * suiteId or runOrigin). When a related event (e.g. `run.regressed`
 * shortly after `run.failed` for the same suite on the same channel)
 * lands within a 24-hour window of the prior top-level post, the
 * dispatcher posts it as a thread reply (`thread_ts` set to the prior
 * post's ts) rather than starting a new top-level message. After 24h
 * a new top-level message is posted and this cursor is updated.
 *
 * Why a separate collection (vs denormalizing the cursor onto the
 * routing rule row):
 *   - The cursor's lifecycle is tied to message delivery, not to the
 *     routing rule's configuration intent. Mixing them would mean the
 *     routing rule row is rewritten on every successful Slack post,
 *     which is operationally noisy on the more stable rule shape.
 *   - The threading key includes `suiteId` (or `runOrigin`), which is
 *     not part of the routing rule key — different suites on the same
 *     (app, variant) thread independently.
 *   - A TTL on `lastEventAt` automatically purges stale cursors after
 *     the re-thread window elapses, keeping the collection bounded.
 *
 * Layering: imported only by
 * `domain/slack/threadCursors/slackThreadCursorRepository.ts` per
 * ADR 0008. The Slack delivery transport reads + writes via the
 * repository.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export interface ISlackThreadCursor extends Document<string> {
  _id: string
  workspaceId: string
  /** FK to `SlackIntegration._id` — the channel the thread belongs to. */
  integrationId: string
  /** First half of the threading key — the application the run belongs
   * to. Required for every cursor. */
  applicationId: string
  /** Second half — the variant the run belongs to. */
  variantId: string
  /** Third half — the suite the run belongs to (preferred) or the
   * scheduled-run origin (fallback when no suite is available). At
   * least one is required at write time; the repository constructs
   * the composite key. */
  suiteKey: string
  /** Slack message timestamp returned by `chat.postMessage`. Used as
   * `thread_ts` when posting a reply to thread the next related event
   * under this one. */
  lastTs: string
  /** When the last message was posted. Drives the 24-hour re-thread
   * window AND the TTL purge below. */
  lastEventAt: Date
  createdAt: Date
  updatedAt: Date
}

const SlackThreadCursorSchema = new Schema<ISlackThreadCursor>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    integrationId: { type: String, required: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    suiteKey: { type: String, required: true },
    lastTs: { type: String, required: true },
    lastEventAt: { type: Date, required: true },
  },
  { timestamps: true },
)

// One cursor per (integration, app, variant, suiteKey). Upserts on
// this compound make "post + thread cursor refresh" a single round-trip.
SlackThreadCursorSchema.index(
  { integrationId: 1, applicationId: 1, variantId: 1, suiteKey: 1 },
  { unique: true },
)

// TTL on lastEventAt — auto-purge cursors after the 24-hour re-thread
// window plus a generous buffer (48h total). Beyond that, any new
// event lands as a fresh top-level message regardless of cursor state.
// Mongo TTL has minute-level granularity so a few extra hours of slack
// is fine.
SlackThreadCursorSchema.index(
  { lastEventAt: 1 },
  { expireAfterSeconds: 48 * 60 * 60 },
)

export const SlackThreadCursor = mongoose.model<ISlackThreadCursor>(
  'SlackThreadCursor',
  SlackThreadCursorSchema,
)

/** The re-thread window in milliseconds. After this many ms since the
 * cursor's `lastEventAt`, a new event posts as a top-level message
 * (and replaces the cursor). The TTL purge is set generously above so
 * the cursor still exists during the window. */
export const SLACK_THREAD_WINDOW_MS = 24 * 60 * 60 * 1_000
