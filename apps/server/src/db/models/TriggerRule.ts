/**
 * TriggerRule — discriminator-based Mongoose model for CI provider
 * trigger bindings.
 *
 * One collection (`triggerrules`) holds all providers. The `provider`
 * discriminator key selects the per-provider sub-schema that carries
 * each provider's event-vocabulary. GitHub is the only v1 sub-schema;
 * GitLab, Bitbucket, and Azure DevOps are named in ADR 0018 as future
 * additive entries that require zero changes to the base schema,
 * repository, matcher, or dispatcher.
 *
 * Schema hierarchy:
 *
 *   TriggerRule (base collection `triggerrules`)
 *     └── GitHubTriggerRule  (provider: 'github')
 *
 * Event type — `deployment_status` only:
 *   v1 of the trigger schema carried `eventType: 'push' | 'pull_request'`
 *   on the GitHub sub-schema. Both event types tested against the variant's
 *   STATIC `targetUrl` — never the event's actual code — and produced
 *   misleading green Check Runs. With no real customers using the old
 *   events, both were dropped outright (no migration script — existing
 *   TriggerRule rows were deleted from dev/staging Mongo during the
 *   slice 1 cleanup pass).
 *
 *   The seam is preserved: `eventType` is locked to the single literal
 *   `'deployment_status'` on the GitHub sub-schema rather than collapsed
 *   to a non-discriminated shape. Two reasons:
 *     - ADR 0018 names `eventType` as the provider-specific sub-schema
 *       scaffold for future second event types (e.g. `release` if a
 *       customer needs post-deploy release tagging).
 *     - The compound index `{workspaceId, provider, repoIdentifier,
 *       eventType}` references `eventType`; collapsing would force an
 *       index drop + recreate plus a re-add when a second event type
 *       lands. The seam is cheap to keep.
 *
 * Cascade semantics:
 *   - Workspace delete   → handled by workspace-scoping registry
 *                          (`db/scoped.ts`).
 *   - Template delete    → hard-delete ALL rules pointing at the
 *                          template (rule is meaningless without it).
 *                          Hook in `domain/runTemplates/` delete path.
 *   - Integration delete → hard-delete all rules with that
 *                          `integrationId`. Hook in
 *                          `domain/ci/integrations/` delete path.
 *
 * Registration guard: both the base model and every discriminator use
 * `mongoose.models.X ?? mongoose.model(...)` to prevent
 * `OverwriteModelError` in test environments where vitest reloads
 * modules between worker files — same guard as RunTemplate.
 */

import mongoose, { Schema, type Document, type Model } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

// ── Provider discriminator ─────────────────────────────────────

/** The set of providers the discriminator supports. v1 ships 'github'
 * only. Future providers land as additive sub-schema entries. */
export type TriggerRuleProvider = 'github' | 'gitlab' | 'azureDevOps' | 'bitbucket'

// ── GitHub-specific types ──────────────────────────────────────

/** GitHub webhook event type the rule fires on. Locked to the single
 * literal `'deployment_status'`; the surrounding sub-schema
 * scaffold is kept so a future second event type can land additively
 * without rewriting the discriminator. */
export type GitHubEventType = 'deployment_status'

// ── Base interface ─────────────────────────────────────────────

/** Fields shared across every provider's trigger rule.
 * Only universal-across-Git-hosts fields belong here — fields that
 * EVERY future provider's webhook can populate without inventing dummy
 * values. Provider-specific event-vocabulary goes in sub-schemas. */
export interface ITriggerRule extends Document<string> {
  _id: string
  workspaceId: string
  /** The `provider` discriminator key. Stored as a literal that
   * matches the sub-schema name. DO NOT add provider-specific fields
   * here — put them in the sub-schema. */
  provider: TriggerRuleProvider
  /** FK to the provider's connected integration row (CiIntegration).
   * The integration carries the installationId / token for workspace
   * resolution at webhook receipt time. */
  integrationId: string
  /** Provider-canonical repository identifier.
   *   GitHub:      "owner/repo"  (e.g. "acme-corp/checkout")
   *   GitLab:      "group/sub/project"
   *   Bitbucket:   "workspace/repo"
   *   Azure DevOps: "org/project/repo"
   * The discriminator validates the shape matches the provider's
   * canonical form at the application layer (not schema-level — too
   * rigid for future providers). */
  repoIdentifier: string
  /**
   * Optional deployment-environment filter.
   *
   * Matched exactly (case-sensitive) against the incoming event's
   * deployment environment label — typically `"Preview"` (Vercel /
   * Netlify / Cloudflare Pages PR deploys), `"Production"`
   * (post-merge deploys), or a custom GHA Environments name.
   *
   * Absent / empty = match any environment. Universal across providers:
   * every modern PaaS that posts a deployment event also carries an
   * environment label, so the field lives on the base schema (matches
   * the placement rationale for `branchPattern` in ADR 0018).
   */
  environment?: string
  /** FK to the RunTemplate that should be triggered when this rule
   * matches. Schema-level constraint: only Replay templates (kind ===
   * 'replay') may carry trigger rules (Q7 from design conversation,
   * ADR 0018). Validated at the application layer on create — the base
   * schema doesn't know about RunTemplate.kind. */
  templateId: string
  /** Convenience flag: auto-created rules set this so the UI can badge
   * them as "Default" and gate deletion differently. Optional —
   * operator-created rules leave it absent (treated as false). */
  isDefault?: boolean
  createdAt: Date
  updatedAt: Date
}

// ── GitHub sub-schema interface ────────────────────────────────

/** GitHub-specific TriggerRule — adds the GitHub event vocabulary to
 * the base fields. The sub-schema currently carries only a single
 * eventType literal (`'deployment_status'`); the seam is preserved
 * for a future second event type (see file header). A GitLab sub-schema
 * would add `'push'` | `'merge_request'` on a sibling interface without
 * touching this one. */
export interface IGitHubTriggerRule extends ITriggerRule {
  provider: 'github'
  /** The GitHub webhook event type this rule matches on. v1 ships
   * `'deployment_status'` only. */
  eventType: GitHubEventType
}

/** Discriminated union of all provider-specific rule types. Used as
 * the return type of `findById` — callers branch on `provider`. */
export type AnyTriggerRule = IGitHubTriggerRule
// Future: | IGitLabTriggerRule | IAzureDevOpsTriggerRule | IBitbucketTriggerRule

// ── Base schema ────────────────────────────────────────────────

const TriggerRuleBaseSchema = new Schema<ITriggerRule>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    integrationId: { type: String, required: true, index: true },
    repoIdentifier: { type: String, required: true },
    // No DB-level enum on `environment` — operators may use any custom
    // GitHub Environments name (Vercel uses 'Preview' / 'Production' by
    // default but custom workflows can name environments anything). The
    // matcher compares exactly when the rule specifies a value; empty
    // string and absent both mean "match any" (the matcher coalesces).
    environment: { type: String },
    templateId: { type: String, required: true, index: true },
    isDefault: { type: Boolean },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  {
    discriminatorKey: 'provider',
    collection: 'triggerrules',
  },
)

// Compound index for the primary query at webhook receipt time:
// "find rules in this workspace for this provider + repo + event".
// `eventType` is included because `findMatches` always filters on it —
// omitting it would leave the DB to scan all rules for the repo and filter
// eventType post-index, wasting an index seek on large workspaces.
// `environment` is NOT indexed — it's consulted in-process after the DB
// query returns a small candidate set (rare workspaces have > 20 rules per
// repo; an equality scan over that candidate set is negligible).
TriggerRuleBaseSchema.index({ workspaceId: 1, provider: 1, repoIdentifier: 1, eventType: 1 })

// ── Base model ─────────────────────────────────────────────────

/** The base TriggerRule model. Used directly for cross-provider
 * queries (list by workspace, list by template, cascade deletes).
 * Callers that know the expected provider should use the discriminator
 * models below.
 *
 * Registration guard: see module header. */
export const TriggerRule = (mongoose.models.TriggerRule as Model<ITriggerRule> | undefined)
  ?? mongoose.model<ITriggerRule>('TriggerRule', TriggerRuleBaseSchema)

// ── GitHub discriminator schema ────────────────────────────────

const GitHubTriggerRuleSchema = new Schema<IGitHubTriggerRule>({
  eventType: {
    type: String,
    enum: ['deployment_status'] satisfies GitHubEventType[],
    required: true,
  },
})

/** The GitHub discriminator model. Guards against re-registration in
 * test environments — same pattern as ReplayRunTemplate.
 *
 * GitLab's future discriminator will be a sibling of this one. */
export const GitHubTriggerRule = (TriggerRule.discriminators?.github as Model<IGitHubTriggerRule> | undefined)
  ?? TriggerRule.discriminator<IGitHubTriggerRule>('github', GitHubTriggerRuleSchema)
