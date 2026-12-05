/**
 * Slack delivery — compose + threading + post + outcome mapping.
 *
 * One function, `deliverSlackRow(row)`. Called by the Slack transport
 * registered with the generic outbox dispatcher. Split out from the
 * transport file so the compose + threading + post seam can be unit-
 * tested independently without faking the Transport interface.
 *
 * **Outcome mapping** (Slack response → DispatchOutcome):
 *   - 2xx (ts returned)                 → `{ kind: 'sent' }` + cursor refresh
 *   - `channel_not_found` / `invalid_auth` / `account_inactive` /
 *     `not_in_channel`                  → `{ kind: 'dead', ... }` AND
 *     side-effects: mark integration broken + fire admin notification.
 *     These are deauthorization-class errors; retrying won't fix.
 *   - Slack rate-limit error            → `{ kind: 'failed',
 *                                          retryAfterSeconds }`. The
 *                                          dispatcher requeues with
 *                                          the supplied backoff.
 *   - Any other Slack API error         → `{ kind: 'failed', reason }`.
 *                                          Generic transient — dispatcher
 *                                          backoff curve takes over.
 *   - Network error / SDK throw         → `{ kind: 'failed', reason }`.
 *
 * Threading: the cursor lookup runs before posting. If a cursor exists
 * within the 24h window, the post includes `thread_ts`. After a
 * successful post, the cursor is upserted with the new ts.
 */
import type { DispatchOutcome } from '@server/application/outbox/index.js'
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'
import * as slackInstalls from '@server/domain/slack/installs/index.js'
import * as slackIntegrations from '@server/domain/slack/channels/index.js'
import * as slackThreadCursors from '@server/domain/slack/threadCursors/index.js'
import { postChatMessageWithJoinRetry } from '@server/infrastructure/slack/slackClient.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import { getSlackComposer } from './events/slack/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import { notifyEvent } from './notify.js'

/** Slack error codes that mean "stop retrying, this integration is
 * broken until the customer fixes it on Slack's side." When one of
 * these fires, the dispatcher flips the integration to broken AND
 * emits the `slack.integration_broken` admin notification. */
const DEAUTHORIZATION_ERROR_CODES: ReadonlySet<string> = new Set([
  'channel_not_found',
  'invalid_auth',
  'account_inactive',
  'not_in_channel',
])

/** Slack's rate-limit error code. The SDK surfaces this with a
 * `retryAfter` (seconds) field on `data` per Slack's HTTP 429 +
 * `Retry-After` header. */
const RATE_LIMIT_ERROR_CODE = 'ratelimited'

/** Maximum Retry-After backoff we'll honor. Anything past 24h gets
 * clamped (a 24h+ rate-limit is effectively a black hole; the
 * dispatcher's dead-letter threshold would catch it anyway). */
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60

/** Deliver one Slack outbox row. Never throws — every failure mode is
 * mapped to a `DispatchOutcome`. */
export async function deliverSlackRow(
  row: SlackOutboxRow,
): Promise<DispatchOutcome> {
  // Resolve the live integration row. A delete between enqueue and
  // dispatch means the row is moot — drop as dead.
  const integration = await slackIntegrations.findOneByIdInWorkspace(
    row.integrationId,
    row.workspaceId,
  )
  if (!integration) {
    return { kind: 'dead', reason: 'integration deleted between enqueue and dispatch' }
  }

  // Resolve the parent install + decrypt the bot token. A missing
  // install is also "dead" — the customer would need to reconnect
  // before any retry could succeed.
  const install = await slackInstalls.findOneByIdInWorkspace(
    integration.slackInstallId,
    row.workspaceId,
  )
  if (!install) {
    return { kind: 'dead', reason: 'parent Slack install gone — customer must reconnect' }
  }
  let token: string
  try {
    token = slackInstalls.decryptSlackBotToken(install.botToken)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { kind: 'dead', reason: `bot token decrypt failed: ${reason}` }
  }

  // Compose the Block Kit payload.
  const composer = getSlackComposer(row.eventType)
  if (!composer) {
    // Defensive: enqueue-side eligibility check should have prevented
    // this. If it ever happens, dead-letter with a clear reason.
    return { kind: 'dead', reason: `no Slack composer for event ${row.eventType}` }
  }
  const composed = composer(row, { frontendUrl: frontendBaseUrl() })

  // Look up the threading cursor. If one exists within the 24h window,
  // post as a thread reply.
  const suiteKey = slackThreadCursors.composeSuiteKey({
    suiteId: row.suiteId,
    runOrigin: row.runOrigin,
  })
  let threadTs: string | undefined
  if (suiteKey) {
    const cursor = await slackThreadCursors.findActive({
      workspaceId: row.workspaceId,
      integrationId: row.integrationId,
      applicationId: row.applicationId,
      variantId: row.variantId,
      suiteKey,
    })
    if (cursor) threadTs = cursor.lastTs
  }

  // Post — proactive bot-join + reactive retry on `not_in_channel`
  // both live in the client wrapper. Default channels like
  // `#all-<workspace>` and `#general` require the explicit join even
  // with `channels:join` granted, which is the reason this path
  // can't just call `postChatMessage` directly.
  let postResult: { ts: string }
  try {
    postResult = await postChatMessageWithJoinRetry(
      token,
      {
        channelId: integration.channelId,
        text: composed.text,
        blocks: composed.blocks,
        ...(threadTs ? { threadTs } : {}),
      },
      { channelIsPrivate: integration.channelIsPrivate },
    )
  } catch (err) {
    return await handlePostError(err, row, integration, install)
  }

  // Refresh the threading cursor — record the new top-level ts (or,
  // for a thread reply, keep the original thread_ts so subsequent
  // events reply to the same head rather than nesting deeper).
  if (suiteKey) {
    const cursorTs = threadTs ?? postResult.ts
    await slackThreadCursors.recordPost(
      {
        workspaceId: row.workspaceId,
        integrationId: row.integrationId,
        applicationId: row.applicationId,
        variantId: row.variantId,
        suiteKey,
      },
      cursorTs,
    )
  }

  // Stamp the integration's lastDeliveryStatus + audit the success.
  await slackIntegrations.recordDelivery(integration._id, 'success')
  await auditedAction(
    {
      action: AUDIT_ACTIONS.slack.delivery_succeeded,
      actorUserId: 'system',
      actorOrgId: undefined,
      targetType: AUDIT_TARGET_TYPES.slack_integration,
      targetId: integration._id,
      meta: {
        eventType: row.eventType,
        channelId: integration.channelId,
        channelName: integration.channelName,
        applicationId: row.applicationId,
        variantId: row.variantId,
        threaded: Boolean(threadTs),
      },
    },
    async () => undefined,
  )

  return { kind: 'sent' }
}

/** Translate a thrown Slack SDK error into a DispatchOutcome AND
 * fire the deauthorization side-effects (mark broken + admin notify)
 * when the error code calls for them. */
async function handlePostError(
  err: unknown,
  row: SlackOutboxRow,
  integration: { _id: string; channelId: string; channelName: string },
  install: { _id: string; slackTeamName: string },
): Promise<DispatchOutcome> {
  const slackError =
    (err as { data?: { error?: string } } | undefined)?.data?.error
  const message = err instanceof Error ? err.message : String(err)

  // Deauthorization-class errors: flip integration to broken, fire
  // admin notification, dead-letter the row (a retry wouldn't help
  // until the customer fixes the channel-side state).
  if (slackError && DEAUTHORIZATION_ERROR_CODES.has(slackError)) {
    await slackIntegrations.recordDelivery(
      integration._id,
      'broken',
      slackError,
    )
    await auditedAction(
      {
        action: AUDIT_ACTIONS.slack.integration_broken_detected,
        actorUserId: 'system',
        actorOrgId: undefined,
        targetType: AUDIT_TARGET_TYPES.slack_integration,
        targetId: integration._id,
        meta: {
          eventType: row.eventType,
          channelId: integration.channelId,
          channelName: integration.channelName,
          slackError,
        },
      },
      async () => undefined,
    )
    // Fire the workspace-admin notification. Swallow its failure —
    // the broken-state Mongo write IS the durable record; the
    // notification is a courtesy on top.
    try {
      await notifyEvent({
        eventType: 'slack.integration_broken',
        severity: 'warning',
        workspaceId: row.workspaceId,
        payload: {
          channelName: integration.channelName,
          slackTeamName: install.slackTeamName,
          slackError,
        },
      })
    } catch (notifyErr) {
      console.warn(
        '[slackDelivery] failed to fire integration_broken notification:',
        notifyErr instanceof Error ? notifyErr.message : notifyErr,
      )
    }
    return {
      kind: 'dead',
      reason: `slack rejected: ${slackError}`,
    }
  }

  // Rate-limit: surface the SDK's retryAfter so the dispatcher
  // requeues with the supplied backoff.
  if (slackError === RATE_LIMIT_ERROR_CODE) {
    const retryAfterRaw = (err as { retryAfter?: number } | undefined)
      ?.retryAfter
    const retryAfterSeconds =
      typeof retryAfterRaw === 'number' && retryAfterRaw > 0
        ? Math.min(retryAfterRaw, MAX_RETRY_AFTER_SECONDS)
        : undefined
    // Stamp the failure on the integration for UI visibility but do
    // NOT mark broken — a rate-limit is transient.
    await slackIntegrations.recordDelivery(
      integration._id,
      'broken',
      slackError,
    )
    return {
      kind: 'failed',
      reason: 'slack rate-limited',
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    }
  }

  // Other Slack errors — generic transient. Stamp on the integration
  // so the UI surfaces Slack's own message, then let the dispatcher's
  // backoff curve handle retries. After MAX_DELIVERY_ATTEMPTS the
  // dispatcher will dead-letter.
  await slackIntegrations.recordDelivery(
    integration._id,
    'broken',
    slackError ?? message,
  )
  await auditedAction(
    {
      action: AUDIT_ACTIONS.slack.delivery_failed,
      actorUserId: 'system',
      actorOrgId: undefined,
      targetType: AUDIT_TARGET_TYPES.slack_integration,
      targetId: integration._id,
      meta: {
        eventType: row.eventType,
        channelId: integration.channelId,
        channelName: integration.channelName,
        applicationId: row.applicationId,
        variantId: row.variantId,
        slackError,
        attempts: row.attempts + 1,
      },
    },
    async () => undefined,
  )
  return {
    kind: 'failed',
    reason: slackError ?? message,
  }
}
