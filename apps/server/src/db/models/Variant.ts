import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import {
  APP_SLACK_EVENT_SUBSCRIPTIONS,
  type AppSlackEventSubscription,
} from '@server/db/models/Application.js'

/**
 * Variant — a deployment of a section/module of an application.
 *
 * A single Application can have multiple Variants, each representing a different
 * deployment (production, staging, dev) and/or different functional section
 * (Search, Admin Portal). Each Variant has its own URL, auth, TestPlan,
 * TestScripts, TestSuites, and page snapshots.
 *
 * Page snapshots are stored here (not in TestPlan) because they describe the
 * deployed application's UI — they're a property of the variant, not the plan.
 * The planner captures them during exploration; the scripter and healer read them.
 */

export type VariantStatus = 'production' | 'staging' | 'testing' | 'training' | 'development' | 'custom'

/** Per-variant Slack notification override. Each entry replaces
 * the parent app's `slack.defaultChannelId` for ONE specific run.*
 * event. The dispatcher resolves: variant override → app default →
 * silent. Adding an override for an event the app default doesn't
 * subscribe to is a valid way for a variant to opt INTO an event
 * channel-by-channel without changing the app default.
 *
 * Vocabulary alignment: `event` reuses the canonical
 * `AppSlackEventSubscription` union from the Application model so
 * the resolver doesn't need a translation table when comparing a
 * variant override against the app's subscription set. */
export interface IVariantNotificationOverride {
  event: AppSlackEventSubscription
  channelId: string
}

/** Per-variant browser-context overrides. Defaults from configGenerator
 * apply when fields are absent. */
export interface IVariantBrowser {
  timezone?: string        // IANA, e.g. 'America/New_York'
  locale?: string          // e.g. 'en-US'
  viewportWidth?: number
  viewportHeight?: number
  /** Milliseconds Playwright pauses between actions.
   * Renders as `launchOptions.slowMo` in the generated playwright.config
   * when > 0; omitted on the fast path. Use a small value (~250–500ms)
   * for variants whose backends rate-limit or anti-bot reject rapid-
   * fire automated traffic. Per-variant because pacing requirements
   * are site-specific (USPTO needs ~500ms, parabank needs 0). */
  slowMotionMs?: number
}

export interface IVariantPage {
  url: string
  purpose: string
  fingerprint: string
  snapshot?: string
  snapshotCapturedAt?: Date
}

/** Auto-scan results from visiting the variant URL. Written by the
 * background scan at variant creation or explicit rescan. */
export interface IScanResult {
  /** LLM-generated description of WHAT features the app exposes, max
   * 256 chars. Empty if scanLimited. Per-scan audit trail only — the
   * canonical, user-overridable copy lives on
   * `IApplication.applicationSummary`, which rescan auto-promotes when
   * the Application's field is empty. Only the planner consumes the
   * canonical Application copy downstream — the other agents over-anchor
   * on "test every feature listed". */
  applicationSummary: string
  /** True if landing page is login-walled — summary/pages are limited.
   * Prompt builders skip injection when true. */
  scanLimited: boolean
  /** Whether a sign-in gates the landing page. `true`: a sign-in form
   * was seen. `false`: a page with real text and no form. `null`: the
   * scan couldn't tell, because the downloaded page may be incomplete (a
   * page drawn by its own scripts). The schema keeps `default: false`,
   * so scans saved before `null` existed read as `false`, and an
   * explicit `null` is stored as is. */
  authRequired: boolean | null
  /** Form field names, e.g. ['username', 'password'] */
  authFields: string[]
  /** Off-origin auth URLs the scanner observed at the landing page —
   * a redirect the page already performed (`source:'redirect'`) or an
   * off-origin "sign in" anchor (`source:'href'`). DETECTION ONLY: the
   * scanner reports what it saw and stays catalog-agnostic; the fixtures
   * resolver (run-start L2) decides whether any candidate matches a
   * curated system sign-in helper (Login.gov, etc.). Plural because one
   * app can expose several IdPs / staging+prod gateways / SSO brokers —
   * L2 picks the first catalog match deterministically. Empty/absent on
   * apps with no off-origin auth entry point. See the deterministic
   * sign-in-helper resolution design (the template is the source of
   * truth; the layers only select it). `source:'planner'` is added later
   * by the write-back seam — a URL a run confirmed maps to a curated
   * helper, memoized so future runs resolve it deterministically at
   * run-start without re-exploring. */
  authCandidates?: { url: string; source: 'redirect' | 'href' | 'planner' }[]
  /** 'server-rendered' | 'spa' — display-only */
  renderingType: string
  /** High-confidence detections, comma-separated if multiple
   * (e.g. 'Next.js, USWDS'). Rule-activation signal, not raw prompt text. */
  framework: string
  /** Short domain label inferred from the landing page (e.g.
   * "trademark search", "patent application portal"). Per-scan audit
   * trail only — the canonical, user-overridable copy lives on
   * `IApplication.applicationDomain`, which rescan auto-promotes when
   * the Application's field is empty. */
  applicationDomain?: string
  /** 200-500 char free-form usage-context prose describing primary
   * users, what they value, high-risk defects, and default test
   * posture. Stays domain-level and abstract — never prescribes
   * specific test modes. Per-scan audit trail only — the canonical,
   * user-overridable copy lives on `IApplication.applicationUsageContext`,
   * which rescan auto-promotes when the Application's field is empty. */
  applicationUsageContext?: string
  /** When the scan ran */
  scannedAt: Date
}

/** The variant's latest scan started through the API, and how it went.
 *
 * A scan runs in the server process after the start route has answered,
 * the way a run does, so its state is saved here rather than held only in
 * memory: a later request, or another server copy, reads it to see how the
 * scan is going. One per variant: starting a scan sets it to `running` in
 * an update that matches only when no scan is running, which is what keeps
 * two scans of one variant from running at once. A scan a server restart
 * interrupted is marked `failed` at startup, as runs are.
 *
 * Set only by the server. The variant create and update routes refuse a
 * request that sends it, and the repository refuses it too, since a caller
 * who could write it could clear another scan's claim. */
export interface IScanJob {
  /** Answered by the start route; a status read names it. */
  id: string
  state: 'running' | 'done' | 'failed'
  startedAt: Date
  finishedAt?: Date
  /** One of a few fixed, plain messages, never a raw error: a variant's GET
   * returns the whole document. */
  error?: string
  /** The user who started it, so its model spend is theirs. */
  startedBy?: string
}

export interface IVariant extends Document<string> {
  _id: string
  workspaceId: string
  applicationId: string
  name: string
  description?: string
  baseUrl: string
  status: VariantStatus
  pathPrefix?: string
  icon?: string    // favicon URL or emoji fallback
  aiInstructions?: string
  /** Discovered pages with their snapshots — captured by the planner, read by scripter/healer */
  pages: IVariantPage[]
  /** Auto-scan results. Null until first scan completes. The scan's
   * applicationSummary/applicationDomain/applicationUsageContext are
   * the per-variant audit trail of what the scanner saw at this URL
   * — the canonical, editable copies of those fields live on the
   * parent Application. Rescans auto-promote the scan's values to
   * the Application doc, but only when the Application's field is
   * empty; manual edits on the Application always win. */
  scan?: IScanResult
  /** The latest scan started through the API (`IScanJob`). Absent until
   * the first one. */
  scanJob?: IScanJob
  /** The scan before it, as it ended. Kept so a request waiting on a scan
   * that ended, and was replaced by a retry before the request looked,
   * still reads how its own scan ended. Server-owned, like `scanJob`. */
  previousScanJob?: IScanJob
  /** Browser context overrides — falls back to configGenerator defaults. */
  browser?: IVariantBrowser
  /** Per-event Slack channel overrides. When a run.* event
   * fires for this variant, the dispatcher checks this array FIRST;
   * a matching entry's `channelId` wins over the parent app's
   * `slack.defaultChannelId`. Absent on variants that haven't added
   * any overrides — the variant inherits the app default end-to-end
   * in that case. At most one entry per event by application-layer
   * invariant; the route-layer validator dedups + the resolver
   * picks the first match defensively. */
  notificationOverrides?: IVariantNotificationOverride[]
  /** Marks this variant as a CI/CD entry point. When true, deletion
   * requires explicit `?force=true` + `X-OttoTester-Confirm-Delete: <name>`
   * header. Defends against an admin accidentally deleting a variant
   * that a customer's CI pipeline references — the deeper failure mode
   * compared to a suite delete, since runs are variant-scoped. See ADR
   * 0015 § referential integrity. */
  ciProtected: boolean
  /** Set by `archiveOneByIdInWorkspace` when the variant enters its
   * 30-day recovery window. Cleared (via `$unset`) by `restoreOneByIdInWorkspace`.
   * Mirrors the Workspace.deletedAt field-presence convention: active rows
   * have NO `archivedAt` at all; archived rows have a Date. Queries use
   * `$exists: false` for "active" and `$type: 'date'` for "archived". */
  archivedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const VariantPageSchema = new Schema<IVariantPage>({
  url: { type: String, required: true },
  purpose: { type: String, default: '' },
  fingerprint: { type: String, default: '' },
  snapshot: String,
  snapshotCapturedAt: Date,
}, { _id: false })

// Note: lessonsLearned was previously an embedded array on this document. It
// was extracted into a standalone `hints` collection to fix a bug (whole-
// document validation silently dropped hints with empty sourceRunId) and
// to follow the pattern that per-row records belong in their own
// collections. The hintRepository is the canonical access path.

const VariantBrowserSchema = new Schema<IVariantBrowser>({
  timezone: String,
  locale: String,
  viewportWidth: Number,
  viewportHeight: Number,
  slowMotionMs: Number,
}, { _id: false })

// Per-variant Slack override row. `event` is enum-validated
// against the same canonical vocabulary the Application's
// `slack.defaultEventSubscriptions` validator uses — keeps the
// dispatcher comparing apples to apples without a translation step.
// `channelId` validity (does the chosen channel actually exist in the
// workspace's Slack install?) is checked at the route layer; the
// schema can't see across collections.
const VariantNotificationOverrideSchema =
  new Schema<IVariantNotificationOverride>({
    event: {
      type: String,
      enum: APP_SLACK_EVENT_SUBSCRIPTIONS as unknown as string[],
      required: true,
    },
    channelId: { type: String, required: true },
  }, { _id: false })

const ScanResultSchema = new Schema<IScanResult>({
  applicationSummary:      { type: String, default: '' },
  scanLimited:             { type: Boolean, default: false },
  authRequired:            { type: Boolean, default: false },
  authFields:              [String],
  authCandidates:          { type: [{ url: { type: String, required: true }, source: { type: String, enum: ['redirect', 'href', 'planner'], required: true }, _id: false }], default: undefined },
  renderingType:           { type: String, default: '' },
  framework:               { type: String, default: '' },
  applicationDomain:       { type: String, default: '' },
  applicationUsageContext: { type: String, default: '' },
  scannedAt:               { type: Date, required: true },
}, { _id: false })

const ScanJobSchema = new Schema<IScanJob>({
  id:         { type: String, required: true },
  state:      { type: String, enum: ['running', 'done', 'failed'], required: true },
  startedAt:  { type: Date, required: true },
  finishedAt: Date,
  error:      String,
  startedBy:  String,
}, { _id: false })

const VariantSchema = new Schema<IVariant>({
  _id: { type: String },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  description: String,
  baseUrl: { type: String, required: true },
  status: {
    type: String,
    enum: ['production', 'staging', 'testing', 'training', 'development', 'custom'],
    default: 'development',
  },
  pathPrefix: String,
  icon: String,
  aiInstructions: String,
  pages: [VariantPageSchema],
  scan: ScanResultSchema,
  scanJob: ScanJobSchema,
  previousScanJob: ScanJobSchema,
  browser: VariantBrowserSchema,
  // Additive-optional. `default: undefined` keeps the field
  // truly absent on freshly-created Variants — Mongoose's default
  // for an array-typed field is `[]`, which would lose the "never
  // touched" signal and silently materialize an empty array on
  // every existing doc. Mirrors the App's `slack` subdoc
  // (`default: undefined`) for the same reason.
  notificationOverrides: {
    type: [VariantNotificationOverrideSchema],
    default: undefined,
  },
  ciProtected: { type: Boolean, default: false },
  // No `default` — field-presence semantics (mirrors Workspace.deletedAt).
  // Sparse index keeps the active majority out of the index.
  archivedAt: { type: Date, index: true, sparse: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

export const Variant = mongoose.model<IVariant>('Variant', VariantSchema)
