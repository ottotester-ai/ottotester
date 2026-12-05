/**
 * SlackChannelRoutingRule — one explicit (channel, application, variant)
 * routing row per pair the customer added consciously. Each row carries
 * a `runTypes` array naming WHICH run types post to this channel for
 * this pair.
 *
 * **The no-defaults principle (load-bearing).** `applicationId`,
 * `variantId`, AND `runTypes` are all required. `runTypes` is a
 * non-empty array — the schema validator rejects `[]`. There is no
 * null sentinel meaning "any application," "any variant," or "any run
 * type"; an empty matrix on a channel = silent channel, and that is
 * the correct default for a freshly-connected destination. Customers
 * add rows individually for each (app, variant) pair they want this
 * channel to receive events from, and tick at least one run type per
 * row.
 *
 * The friction is the feature. A catch-all "fires for everything" row
 * is how customers end up muting the Slack channel and never trusting
 * OttoTester notifications again. Future notification channels (Teams,
 * Discord, PagerDuty, webhooks) inherit this rule.
 *
 * **Schema enum vs customer display label.** `runTypes` carries the
 * codebase canonical enum values `'discovery' | 'replay'` — same
 * values stamped on every `TestExecution.runType` by the Playwright
 * reporter, same `RunType` type re-exported from
 * `infrastructure/playwright/resultsReporter.ts`. The customer-facing
 * UI translates the value: `'discovery' → "Generation"`,
 * `'replay' → "Replay"`. Schema stays `'discovery'` (renaming would
 * force a migration of every existing TestExecution row and break
 * the reporter's wire contract with the orchestrator); UI says
 * "Generation". Same pattern as the OttoTester vs ottotester
 * capitalization rule in `CLAUDE.md`.
 *
 * **Why `runTypes` is an array on a single row, not a third dimension
 * on a third row.** An earlier shape made `runType` a third routing
 * key — one row per (channel, app, variant, runType) quadruple. That
 * shape was visually-rejected during dogfood: customers had to manage
 * two rows for every (app, variant) pair they cared about, doubling
 * the matrix's vertical density for no gain since most customers want
 * both run types routed to the same channel with the same per-event
 * toggles. Folding `runTypes` into an array on one row per pair keeps
 * the same per-event toggle granularity while halving the row count.
 * The fan-out dispatcher then matches the row on (channel, app,
 * variant) and checks `row.runTypes.includes(event.runType)` to
 * decide whether to post. The no-defaults principle survives: the
 * row's `runTypes` is non-empty (schema validator), the customer
 * ticked at least one box explicitly (UI + route 400), and a missing
 * tick means the corresponding run type drops for this channel.
 *
 * **What this record answers:** "For this Slack channel destination,
 * which (application, variant) pair am I routing events from, which
 * run types of that pair, and which events from those runs should
 * post here?"
 *
 * Cascade semantics:
 *   - Deleting the parent `SlackIntegration` (channel destination) → the
 *     channel-remove route calls `cascadeIntegrationDelete` for the
 *     single-channel case; the install repository's `deleteWithCascade`
 *     fans out across every `SlackIntegration` row under the install
 *     AND their routing rule rows transitively.
 *   - Hard-deleting the `Application` → cascade-delete matching rule rows
 *     (the customer's routing intent for that app no longer applies once
 *     the app is gone).
 *   - Archiving the `Variant` → cascade-delete matching rule rows; the
 *     hard-delete sweep also fires the cascade as defense-in-depth.
 *   - `runTypes` does NOT introduce a new cascade source. Run-type
 *     values are static enum members of the catalog (`discovery` and
 *     `replay`); they cannot be "deleted" so there is no cascade
 *     analog.
 *
 * The events object carries per-event-type toggles. An empty object
 * means the row exists but no events are subscribed (the row is
 * effectively silent until the customer toggles at least one event
 * ON). Events that match this row's (app, variant) but whose
 * type isn't in `events` (or is `false`) drop for this channel — the
 * dispatcher reads the object verbatim, no fallback to a per-channel
 * default.
 *
 * **Why `Schema.Types.Mixed` instead of `Map<string, boolean>`.**
 * Event-type keys carry dots (`run.failed`, `run.regressed`,
 * `run.completed`, `schedule.dispatch_failed`). Mongoose 6+ rejects
 * Map keys containing `.` on `$set` operations with
 * `Mongoose maps do not support keys that contain "."` — that's how
 * the matrix editor was breaking for every customer who opened it
 * after Slice 3 shipped. Switching to `Mixed` matches the established
 * codebase pattern for dynamic-key sub-documents (see
 * `NotificationPreference.settings`, `Notification.payload`,
 * `CiIntegration.providerConfig`). Caveat with `Mixed`: Mongoose does
 * NOT auto-track property mutations — callers must either use `$set`
 * with the full object (what `updateEvents` does) OR
 * `doc.markModified('events')` after in-place mutation. Every write
 * path in this module funnels through `$set`, so we're safe by
 * construction.
 *
 * Layering: primarily imported by
 * `domain/slack/routingRules/slackChannelRoutingRuleRepository.ts`
 * per ADR 0008. Two documented exceptions also import the model
 * directly: `domain/slack/installs/slackInstallRepository.deleteWithCascade`
 * (the install cascade) and `db/migrations/backfillSlackChannelRoutingRules.ts`
 * (boot-time backfill). Both are intentional layering exceptions
 * documented in `apps/server/src/CLAUDE.md`. Routes and the dispatcher
 * go through the repository.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type { RunType } from '@server/db/models/TestExecution.js'

export interface ISlackChannelRoutingRule extends Document<string> {
  _id: string
  workspaceId: string
  /** FK to `SlackIntegration._id` — the channel destination the routing
   * row applies to. Indexed for the per-channel list query. */
  integrationId: string
  /** FK to `Application._id`. **Required (NOT NULL)** — no null sentinel
   * meaning "any application." Cascade-delete on Application hard-delete. */
  applicationId: string
  /** FK to `Variant._id`. **Required (NOT NULL)** — no null sentinel
   * meaning "any variant." Cascade-delete on Variant archive. */
  variantId: string
  /** Run-type filter for the row. Non-empty array of canonical enum
   * values (`'discovery' | 'replay'`). The dispatcher matches the row
   * on (channel, app, variant) and then checks
   * `runTypes.includes(event.runType)` before enqueuing. Customer-
   * facing UI translates each value (Generation / Replay); the
   * schema does not.
   *
   * **Non-empty is structural** — an empty array would mean "no run
   * types route through this row," which collapses to "this row is
   * silent," which is the same as the row not existing. The
   * validator below rejects `[]` at the schema layer; the route layer
   * rejects it with 400; the picker UI requires at least one tick.
   * Three layers of defense against a stale caller landing a
   * meaningless row. */
  runTypes: RunType[]
  /** Per-event-type opt-in object keyed by event type. Empty object =
   * no events subscribed (row exists but is silent). Bulk-create seeds
   * the three default-on event types as `true`; the customer refines
   * per-row from there.
   *
   * Stored as a `Mixed` sub-document (not a Mongoose Map) because
   * event-type keys contain dots — Mongoose Maps reject dot-keys at
   * `$set` time. See the file header for the full rationale. */
  events: Record<string, boolean>
  createdAt: Date
  updatedAt: Date
}

const SlackChannelRoutingRuleSchema = new Schema<ISlackChannelRoutingRule>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    integrationId: { type: String, required: true, index: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    // Mirrors `TestExecution.runType`'s enum exactly — same string
    // values stamped on every executed run. The dispatcher matches
    // `runTypes.includes(event.runType)` against the originating
    // execution's `runType`, so any drift here vs the reporter would
    // silently drop events.
    //
    // Array-with-enum-non-empty mirrors the established pattern in
    // `Application.phases` (a `[String]` with `enum`) and adds an
    // explicit `validate` for the non-empty invariant — see
    // `TestCase.stateId` for the `{ validator, message }` shape used
    // for custom validation elsewhere in the codebase.
    runTypes: {
      type: [String],
      enum: ['discovery', 'replay'] as const,
      required: true,
      validate: {
        validator: (v: unknown) => Array.isArray(v) && v.length > 0,
        message:
          'runTypes must be a non-empty array — every routing row covers at least one run type (Generation or Replay)',
      },
    },
    // `Schema.Types.Mixed` (not `Map`) so event-type keys with dots
    // (e.g. `run.failed`) can be persisted — Mongoose Maps reject
    // dot-keys at `$set` time. See file header for the rationale.
    events: {
      type: Schema.Types.Mixed,
      default: () => ({}),
    },
  },
  { timestamps: true },
)

// One row per (channel, app, variant). Enforces the dispatcher's
// exact-match resolution invariant: at most one row matches a given
// incoming (applicationId, variantId) for a channel, so the dispatcher
// reads at most one row per channel per event and consults its
// `runTypes` array to decide whether to enqueue. Also the
// defense-in-depth seam against a stale frontend that double-clicks
// Add and tries to add the same pair twice — the unique index 11000s
// the duplicate write. The runType axis is carried INSIDE the row as
// a `runTypes` array rather than as a fourth index dimension, so the
// matrix UI surfaces one row per pair instead of two.
SlackChannelRoutingRuleSchema.index(
  { integrationId: 1, applicationId: 1, variantId: 1 },
  { unique: true },
)

export const SlackChannelRoutingRule = mongoose.model<ISlackChannelRoutingRule>(
  'SlackChannelRoutingRule',
  SlackChannelRoutingRuleSchema,
)
