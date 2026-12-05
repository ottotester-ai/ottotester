/**
 * Slack channel resolver — variant override → app default → silent.
 *
 * Single source of truth for "given an event firing for variant V,
 * which Slack channel (if any) receives it?". Consumed by:
 *
 *   - The Slack fan-out at dispatch time (`slackFanout.ts`) — to
 *     decide which channel to enqueue an outbox row for when the
 *     parent App has migrated to the per-app Slack binding
 *     (`app.slack.defaultChannelId`).
 *   - The variant Automation page's Notifications section —
 *     specifically the inheritance hint at the top ("App default:
 *     #webapp-qa for run.failed and run.errored") and the override
 *     rows.
 *
 * Keeping both surfaces on ONE helper means the customer-facing hint
 * cannot drift from the runtime behavior. If the resolver says the
 * app default fires `run.failed` to `#webapp-qa`, that's the post
 * that happens when `run.failed` is emitted.
 *
 * **Resolution order (per the issue spec):**
 *   1. Variant override row whose `event === firingEvent` → use that
 *      row's `channelId`. The override wins outright; it is NOT
 *      gated by the app's event-subscription set (a variant can opt
 *      INTO an event the app default doesn't subscribe to by adding
 *      an override for it).
 *   2. Else, if the app's `slack.defaultEventSubscriptions` includes
 *      the firing event AND `slack.defaultChannelId` is set → use
 *      the app's default channel.
 *   3. Else → silent drop. No row enqueued.
 *
 * **Lookup behavior.** Both the variant and application are read once
 * per call via the repository layer (so the same caching / scope
 * checks that protect the rest of the codebase apply). The function
 * is pure aside from those two reads — no enqueueing, no I/O against
 * Slack. The fan-out is responsible for translating a resolved
 * channelId into an outbox row.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import {
  type AppSlackEventSubscription,
  APP_SLACK_EVENT_SUBSCRIPTIONS,
} from '@server/db/models/Application.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'

/** The source attribute on a resolved row tells the caller which tier
 * decided this dispatch. The fan-out uses it for an audit log; the
 * frontend hint uses it to render "(from app default)" vs an
 * override pill. */
export type ResolvedSlackChannelSource = 'variant-override' | 'app-default'

export interface ResolvedSlackChannel {
  channelId: string
  source: ResolvedSlackChannelSource
}

/** Check whether the inbound event matches one of the four
 * `AppSlackEventSubscription` values the App binding's
 * `defaultEventSubscriptions` set can hold. Resolver inputs that
 * aren't in this set are silent-dropped at the call site — the
 * variant override + app default vocabulary is intentionally the
 * four terminal run.* events.
 *
 * The fan-out's `NotificationEventType` union is a superset of the
 * App-binding vocabulary (it also carries org-tier events like
 * `member.invited` that have no Slack-routing analog). Conversely,
 * the App-binding vocabulary includes
 * `run.errored` / `run.cancelled` which aren't currently emitted
 * via `notifyEvent` but ARE valid subscription targets the customer
 * can set up on the app's binding for when those events DO get
 * wired. The two unions overlap on `run.completed` + `run.failed`
 * today; this predicate widens to the common shape via `string`
 * comparison so the resolver does the right thing for events
 * present in EITHER union. */
export function isSlackBindingEvent(
  ev: NotificationEventType,
): ev is NotificationEventType & AppSlackEventSubscription {
  return (APP_SLACK_EVENT_SUBSCRIPTIONS as readonly string[]).includes(ev)
}

/** Resolve the channel for ONE event firing on ONE variant. Returns
 * `null` when the resolution falls through every tier (silent drop —
 * no Slack post fires). Never throws — callers treat `null` as "no
 * post" and any error inside the fetch path propagates up so the
 * fan-out can log + degrade gracefully.
 *
 * The variant + app are read independently rather than via a join —
 * each repository owns its own scope check, and a missing variant
 * (deleted between enqueue intent and resolution) silently drops via
 * the early return. */
export async function resolveSlackChannelForEvent(input: {
  workspaceId: string
  applicationId: string
  variantId: string
  eventType: AppSlackEventSubscription
}): Promise<ResolvedSlackChannel | null> {
  // ── Tier 1: variant override ────────────────────────────────────
  // The variant fetch is workspace-scoped (defense-in-depth: a stale
  // variantId from a different tenant shouldn't surface an override
  // for the wrong workspace's app). `findOneByIdInWorkspace` returns
  // the live Mongoose doc; we only read it.
  const variant = await variantRepo.findOneByIdInWorkspace(
    input.variantId,
    input.workspaceId,
  )
  if (!variant) return null
  const overrides = variant.notificationOverrides ?? []
  // Linear scan — at most 4 entries (one per event), so a Map index
  // would be over-engineering. First-match wins; the route layer
  // dedups on save so a duplicate shouldn't reach here.
  for (const o of overrides) {
    if (o.event === input.eventType) {
      return { channelId: o.channelId, source: 'variant-override' }
    }
  }

  // ── Tier 2: app default ─────────────────────────────────────────
  // Use the VARIANT's canonical `applicationId` rather than the
  // caller-supplied `input.applicationId`.
  // The two should always agree, but if they ever drift (stale FK
  // in the caller, future refactor that passes the wrong app id,
  // bad client-supplied payload), trusting the variant's stored FK
  // is the load-bearing choice — it's the FK the variant's own
  // routes/deletion cascade use. Silent-drop on mismatch keeps the
  // contract safe.
  const variantAppId = variant.applicationId
  if (input.applicationId !== variantAppId) {
    console.warn(
      `[resolveSlackChannel] applicationId mismatch — variant=${input.variantId} ` +
        `claims app=${variantAppId} but caller passed app=${input.applicationId}; ` +
        `silent-dropping to avoid resolving against the wrong app's Slack binding`,
    )
    return null
  }
  const app = await applicationRepo.findById(variantAppId)
  if (!app) return null
  const channelId = app.slack?.defaultChannelId
  const subs = app.slack?.defaultEventSubscriptions ?? []
  if (channelId && subs.includes(input.eventType)) {
    return { channelId, source: 'app-default' }
  }

  // ── Tier 3: silent drop ─────────────────────────────────────────
  return null
}

/** Full resolution for the Notifications section's inheritance hint.
 * Returns the app-level default (channel + subscribed events) and the
 * variant's overrides verbatim — the frontend renders both. Distinct
 * from `resolveSlackChannelForEvent` because the UI needs the full
 * "what would fire for each event" view, not a per-event answer.
 *
 * Returned `appDefault` is `null` when the parent app has no Slack
 * binding (the empty-state branch of the section). `overrides` is
 * the variant's array as stored (empty array when none, never
 * `undefined` — the frontend doesn't have to guard the absent case
 * separately). */
export async function resolveVariantSlackChannels(input: {
  workspaceId: string
  variantId: string
}): Promise<{
  appHasSlackBinding: boolean
  appDefault: {
    channelId: string
    events: AppSlackEventSubscription[]
  } | null
  overrides: Array<{ event: AppSlackEventSubscription; channelId: string }>
  /** The parent application's id — useful for the frontend so it can
   * deep-link "Set the Slack default on the app's Integrations tab"
   * when the app has no binding. */
  applicationId: string | null
} | null> {
  const variant = await variantRepo.findOneByIdInWorkspace(
    input.variantId,
    input.workspaceId,
  )
  if (!variant) return null
  const overrides = (variant.notificationOverrides ?? []).map((o) => ({
    event: o.event,
    channelId: o.channelId,
  }))
  const app = await applicationRepo.findById(variant.applicationId)
  const channelId = app?.slack?.defaultChannelId
  const events = app?.slack?.defaultEventSubscriptions ?? []
  // `appHasSlackBinding` is the broader "the app has SOMETHING set on
  // its slack subdoc" signal — if `slack` is the absent default we
  // surface the empty-state frontend branch. `appDefault` itself is
  // null when the binding is partial (channel set but no events, or
  // events selected but no channel) — neither state alone produces a
  // working app-default post.
  const appHasSlackBinding = Boolean(app?.slack)
  const appDefault =
    channelId && events.length > 0
      ? { channelId, events: [...events] }
      : null
  return {
    appHasSlackBinding,
    appDefault,
    overrides,
    applicationId: variant.applicationId ?? null,
  }
}
