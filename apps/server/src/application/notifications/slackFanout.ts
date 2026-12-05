/**
 * Slack fan-out — for one workspace event, find every channel that
 * routes (applicationId, variantId, runType, eventType) and enqueue
 * one Slack outbox row per match.
 *
 * Called from `notifyEvent` AFTER the per-user notification fan-out.
 * Failures here log and return (Slack delivery problems must NEVER
 * block email + in-app delivery, per the brief).
 *
 * **Resolution rules:**
 *
 *   **App-binding fast path.** When the parent App has
 *   `slack.defaultChannelId` set (i.e. the app has migrated to the
 *   per-app Slack binding), the
 *   new resolver runs: variant override → app default → silent. This
 *   path short-circuits the legacy loop below; ONE outbox row is
 *   enqueued (when a tier matches) and the function returns.
 *
 *   **Legacy path.** Apps still using the workspace-tier routing
 *   matrix fall through:
 *   - For each `SlackIntegration` row in the workspace, look up the
 *     `SlackChannelRoutingRule` row with the exact (applicationId,
 *     variantId) match. At most one matches (unique index enforces).
 *   - If no row matches → drop (no enqueue). The no-defaults
 *     principle is load-bearing — never synthesize a default routing,
 *     never widen the match.
 *   - If the matched row's `runTypes` array does NOT include the
 *     event's run type → drop. The `runType` axis is folded into the
 *     row as an array (not as a separate routing-key dimension); the
 *     dispatcher checks `row.runTypes.includes(event.runType)` after
 *     the (app, variant) match. The `runType` comes from the
 *     originating `TestExecution.runType` already stamped by the
 *     Playwright reporter — never synthesized or defaulted here.
 *   - If the matched row's events Map has `eventType !== true` → drop.
 *   - Otherwise enqueue one outbox row + let the dispatcher post.
 *
 * Events without `applicationId`, `variantId`, or `runType` (org-tier
 * events, `slack.integration_broken` itself, `schedule.dispatch_failed`
 * which lacks the execution-row context) are filtered upstream by the
 * Slack-eligibility catalog OR by the FK-required guard below — this
 * helper assumes the caller supplied the routing dimensions when
 * present and the upstream filter dropped events that lack them.
 */
import type {
  NotificationEventType,
  NotificationSeverity,
} from '@server/db/models/Notification.js'
import type { RunType } from '@server/db/models/TestExecution.js'
import { EVENT_METADATA } from './events/metadata.js'
import { isSlackEligible } from './events/slackEligibility.js'
import * as slackIntegrations from '@server/domain/slack/channels/index.js'
import * as slackInstalls from '@server/domain/slack/installs/index.js'
import * as slackRoutingRules from '@server/domain/slack/routingRules/index.js'
import * as slackOutboxRepo from '@server/domain/slack/outbox/index.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import {
  resolveSlackChannelForEvent,
  isSlackBindingEvent,
} from './resolveSlackChannel.js'

export interface SlackFanoutInput {
  workspaceId: string
  eventType: NotificationEventType
  severity: NotificationSeverity
  payload: Record<string, unknown>
  /** Required for routing — the (app, variant, runType) triple this
   * event belongs to. When ANY is absent, no Slack post fires (the
   * no-defaults principle: there is no "any" sentinel that would
   * widen the match). `runType` carries the codebase canonical enum
   * (`'discovery' | 'replay'`) sourced from the originating
   * `TestExecution.runType` stamped by the Playwright reporter. */
  applicationId?: string
  variantId?: string
  runType?: RunType
  /** Run id, when the event is a run terminal event. Composers read
   * this through the outbox row to build the deep link back into
   * the OttoTester run-detail page. */
  runId?: string
  /** Threading inputs. `suiteId` wins when present; `runOrigin` is
   * the fallback (`schedule.dispatch_failed` carries this instead of
   * a suite). Both optional; if neither is set the post is top-level. */
  suiteId?: string
  runOrigin?: string
}

export interface SlackFanoutResult {
  /** Number of channels evaluated (every SlackIntegration row in the
   * workspace). */
  channelsEvaluated: number
  /** Number of channels that produced a Slack outbox row. Bounded
   * above by `channelsEvaluated`. */
  rowsEnqueued: number
  /** Number of channels that dropped because no routing rule matched
   * the (app, variant). The no-defaults principle in action. */
  channelsDroppedNoRoute: number
  /** Number of channels that matched the (app, variant) but whose
   * row's `runTypes` array didn't include the incoming event's run
   * type. Distinct from `channelsDroppedNoRoute` so the dispatcher
   * traces can tell "no row at all" from "row exists but doesn't
   * cover this run type" — useful when debugging "why didn't this
   * Replay event post to a channel the customer set up for
   * Generation." */
  channelsDroppedRunTypeOff: number
  /** Number of channels that matched a rule but the event was off. */
  channelsDroppedEventOff: number
  /** True when the App-binding path handled this event:
   * either it enqueued one outbox row (variant override or app
   * default) OR it explicitly silent-dropped because no override
   * matched AND the app default's event subscriptions didn't cover
   * the firing event. Mutually exclusive with the legacy routing-
   * rule path running below — when the app has migrated to the new
   * binding, the legacy path is short-circuited entirely to avoid
   * double-delivery. */
  resolvedViaAppBinding: boolean
  /** When the App-binding path handled the event, this names which
   * tier the resolver picked: `'variant-override'`, `'app-default'`,
   * or `'silent'`. Useful for fan-out trace logging. `null` when
   * the legacy routing-rule path ran instead. */
  appBindingTier: 'variant-override' | 'app-default' | 'silent' | null
}

/** Resolve Slack channels for an event and enqueue outbox rows. Per
 * brief: this NEVER throws. Caller is `notifyEvent`; a Slack-side
 * failure must not block email + in-app dispatch. */
export async function enqueueSlackForEvent(
  input: SlackFanoutInput,
): Promise<SlackFanoutResult> {
  const result: SlackFanoutResult = {
    channelsEvaluated: 0,
    rowsEnqueued: 0,
    channelsDroppedNoRoute: 0,
    channelsDroppedRunTypeOff: 0,
    channelsDroppedEventOff: 0,
    resolvedViaAppBinding: false,
    appBindingTier: null,
  }
  try {
    // Eligibility guard: events without a Slack-eligible scope
    // shouldn't reach here. Cheap to re-check at the fan-out seam
    // (defense-in-depth: the slackEligibility filter is the upstream
    // gate; this catches a future caller that forgets to consult it).
    const metadata = EVENT_METADATA[input.eventType]
    if (!metadata || !isSlackEligible(metadata)) return result

    // All three routing dimensions are required — no-defaults
    // principle. Events without them simply don't fan out to Slack.
    // `runType` is folded into the row's `runTypes` array (not into
    // the row key); an event that lacks `runType` (e.g.
    // `schedule.dispatch_failed`, which doesn't tie to a TestExecution
    // row) drops here rather than matching some implicit fallback row.
    if (!input.applicationId || !input.variantId || !input.runType) {
      return result
    }

    // ── App-binding fast path ─────────────────────────────────────
    // When the parent App has migrated to the per-app Slack binding
    // (`app.slack.defaultChannelId` is set), the new resolver is
    // authoritative: variant override → app default → silent. The
    // legacy `SlackChannelRoutingRule` loop below is short-circuited
    // entirely to avoid double-delivery for apps that have BOTH a
    // routing-rule row AND an app default during the Slice 2 → Slice
    // 4 migration window.
    //
    // The check is "does the app have ANY part of the binding set"
    // — `slack.defaultChannelId` only. An app with just the events
    // array but no default channel can't actually deliver anything;
    // we let those fall through to the legacy loop so a partial
    // binding doesn't accidentally swallow events. An app with a
    // default channel and ZERO events selected is still a valid
    // "silent by default" state — the App-binding path handles it
    // and short-circuits (`appBindingTier: 'silent'`).
    if (isSlackBindingEvent(input.eventType)) {
      const app = await applicationRepo.findById(input.applicationId)
      if (app?.slack?.defaultChannelId) {
        const resolved = await resolveSlackChannelForEvent({
          workspaceId: input.workspaceId,
          applicationId: input.applicationId,
          variantId: input.variantId,
          eventType: input.eventType,
        })
        result.resolvedViaAppBinding = true
        if (!resolved) {
          // Tier 3 silent drop. The override didn't match AND the
          // app default's event subscriptions didn't cover the
          // firing event. Return early — the legacy loop must NOT
          // fire when the new binding owns the routing decision.
          result.appBindingTier = 'silent'
          return result
        }
        // Materialize a SlackIntegration row for the resolved channel
        // so the dispatcher can read its install + bot token at
        // delivery time. `ensureForChannel` is idempotent on the
        // unique `(install, channelId)` index — safe to call on every
        // dispatch.
        const installs = await slackInstalls.listByWorkspace(
          input.workspaceId,
        )
        const install = installs[0]
        if (!install) {
          // The app picked a channel but the workspace's Slack
          // install was disconnected after the pick. Treat as silent
          // — there's nowhere to post, and the operator's next
          // re-install will surface the channel selection again.
          result.appBindingTier = 'silent'
          return result
        }
        const integration = await slackIntegrations.ensureForChannel({
          workspaceId: input.workspaceId,
          slackInstallId: install._id,
          channelId: resolved.channelId,
          // We don't have the live channel-name metadata here; the
          // steady-state UI label refreshes on the next channel-list
          // fetch. The dispatcher only needs `channelId` for posting.
          channelName: '',
          channelIsPrivate: false,
          addedBy: 'system-app-binding',
        })
        try {
          await slackOutboxRepo.enqueue({
            workspaceId: input.workspaceId,
            integrationId: integration._id,
            eventType: input.eventType,
            applicationId: input.applicationId,
            variantId: input.variantId,
            runId: input.runId,
            suiteId: input.suiteId,
            runOrigin: input.runOrigin,
            severity: input.severity,
            payload: input.payload,
          })
          result.rowsEnqueued = 1
          result.appBindingTier =
            resolved.source === 'variant-override'
              ? 'variant-override'
              : 'app-default'
        } catch (err) {
          console.warn(
            `[slack-fanout] app-binding enqueue failed for channel=${resolved.channelId} ` +
              `event=${input.eventType}:`,
            err instanceof Error ? err.message : err,
          )
          // Failed enqueue on the resolver path is logged but does
          // NOT fall through to the legacy loop — the customer's
          // intent (the new binding) is the authoritative signal.
          result.appBindingTier = 'silent'
        }
        return result
      }
    }

    // ── Legacy path: per-channel routing rules ────────────────────
    // Apps that haven't migrated to `app.slack.defaultChannelId` fall
    // back here. A later change will retire the routing-rule
    // editor UI; until then, customers with existing routing rules
    // continue to get their posts via this loop.
    const integrations = await slackIntegrations.listByWorkspace(
      input.workspaceId,
    )
    result.channelsEvaluated = integrations.length
    if (integrations.length === 0) return result

    for (const integration of integrations) {
      const rule = await slackRoutingRules.findExactRoute(
        input.workspaceId,
        integration._id,
        input.applicationId,
        input.variantId,
      )
      if (!rule) {
        result.channelsDroppedNoRoute++
        continue
      }
      // The (app, variant) matched — now consult the row's `runTypes`
      // array to decide whether the incoming event's run type is
      // covered. The customer's matrix-row checkboxes (Generation /
      // Replay) shape this array; an unchecked box means events of
      // that run type drop for this channel. The no-defaults principle
      // survives: an empty array isn't writable (schema validator),
      // so `runTypes` is always non-empty and the `.includes` check
      // is a literal yes/no.
      if (!rule.runTypes?.includes(input.runType)) {
        result.channelsDroppedRunTypeOff++
        continue
      }
      // `events` is a `Mixed` sub-document keyed by event type.
      // Plain object access (NOT `.get()`) — see the model header for
      // why we moved off `Map<string, boolean>` (dot-key crash).
      const eventOn = rule.events?.[input.eventType] === true
      if (!eventOn) {
        result.channelsDroppedEventOff++
        continue
      }
      try {
        await slackOutboxRepo.enqueue({
          workspaceId: input.workspaceId,
          integrationId: integration._id,
          eventType: input.eventType,
          applicationId: input.applicationId,
          variantId: input.variantId,
          runId: input.runId,
          suiteId: input.suiteId,
          runOrigin: input.runOrigin,
          severity: input.severity,
          payload: input.payload,
        })
        result.rowsEnqueued++
      } catch (err) {
        // A single channel's enqueue failure (Mongo race, index miss)
        // shouldn't kill the rest of the fan-out. Log and continue.
        console.warn(
          `[slack-fanout] enqueue failed for integration=${integration._id} ` +
            `event=${input.eventType}:`,
          err instanceof Error ? err.message : err,
        )
      }
    }
  } catch (err) {
    // Top-level failure (e.g. the channel list query throws). Log
    // and return — the per-user fan-out path in `notifyEvent` MUST
    // still deliver.
    console.warn(
      `[slack-fanout] top-level failure for event=${input.eventType} ` +
        `workspace=${input.workspaceId}:`,
      err instanceof Error ? err.message : err,
    )
  }
  return result
}
