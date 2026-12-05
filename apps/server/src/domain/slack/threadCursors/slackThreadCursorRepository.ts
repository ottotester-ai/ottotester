/**
 * slackThreadCursorRepository — single import site for the
 * `SlackThreadCursor` Mongoose model.
 *
 * Per ADR 0008's "Domain object isolation" rule, the model is
 * imported here and nowhere else. The Slack delivery transport
 * resolves the cursor (read → maybe-thread → post → upsert) via this
 * module's public API.
 *
 * The threading key is (integrationId, applicationId, variantId,
 * suiteKey). `suiteKey` is the suite id when available, falling back
 * to the run-origin (scheduled-run name etc.) so events without a
 * concrete suite still thread sensibly within their channel. Callers
 * compute the composite by calling `composeSuiteKey` rather than
 * concatenating ad-hoc — keeps the encoding in one place.
 */
import {
  SlackThreadCursor,
  type ISlackThreadCursor,
  SLACK_THREAD_WINDOW_MS,
} from '@server/db/models/SlackThreadCursor.js'

export type { ISlackThreadCursor }
export { SLACK_THREAD_WINDOW_MS }

export interface ThreadCursorKey {
  workspaceId: string
  integrationId: string
  applicationId: string
  variantId: string
  /** Pre-composed via `composeSuiteKey`. The encoding tags the source
   * (suite vs run-origin) so a future "run.foo" event using the
   * scheduled-run origin doesn't accidentally collide with a real
   * suite id of the same string. */
  suiteKey: string
}

/** Find an active thread cursor — one whose `lastEventAt` is within
 * the re-thread window. Returns `null` if no cursor exists or the
 * cursor is stale (outside the window). The stale-aging check is
 * client-side here so the dispatcher's "post as top-level" decision
 * is deterministic regardless of TTL purge timing. */
export async function findActive(
  key: ThreadCursorKey,
  now: Date = new Date(),
): Promise<ISlackThreadCursor | null> {
  const cursor = await SlackThreadCursor.findOne({
    workspaceId: key.workspaceId,
    integrationId: key.integrationId,
    applicationId: key.applicationId,
    variantId: key.variantId,
    suiteKey: key.suiteKey,
  })
  if (!cursor) return null
  const age = now.getTime() - cursor.lastEventAt.getTime()
  if (age > SLACK_THREAD_WINDOW_MS) return null
  return cursor
}

/** Upsert the cursor after a successful post — records the new
 * `lastTs` + `lastEventAt`. Idempotent on re-runs (the unique index
 * on the composite key makes upsert race-safe). */
export async function recordPost(
  key: ThreadCursorKey,
  ts: string,
  now: Date = new Date(),
): Promise<void> {
  await SlackThreadCursor.updateOne(
    {
      workspaceId: key.workspaceId,
      integrationId: key.integrationId,
      applicationId: key.applicationId,
      variantId: key.variantId,
      suiteKey: key.suiteKey,
    },
    {
      $set: {
        lastTs: ts,
        lastEventAt: now,
      },
    },
    { upsert: true },
  )
}

/** Compose the suiteKey from the available threading fields. Suite id
 * wins when present; the scheduled-run origin is the fallback for
 * events that don't carry a suite (`schedule.dispatch_failed`).
 *
 * The encoding tags each source with a prefix so a future contributor
 * adding a new fallback can't accidentally collide with an existing
 * one. Returns null when neither key is available — the caller treats
 * that as "this event cannot thread" and posts top-level. */
export function composeSuiteKey(input: {
  suiteId?: string
  runOrigin?: string
}): string | null {
  if (input.suiteId) return `suite:${input.suiteId}`
  if (input.runOrigin) return `origin:${input.runOrigin}`
  return null
}

/** Test/dev helper for deterministic integration test state. */
export async function _deleteAllForIntegrationInTests(
  integrationId: string,
): Promise<void> {
  await SlackThreadCursor.deleteMany({ integrationId })
}
