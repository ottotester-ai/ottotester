/**
 * triggerRuleRepository — centralized access point for the unified
 * `TriggerRule` discriminator model.
 *
 * Layer placement: `domain/` — owns the `TriggerRule` collection.
 * Application and route layers import from here; they do NOT import
 * directly from `db/models/TriggerRule.ts` (CLAUDE.md "domain objects
 * belong to one module").
 *
 * Architecture constraints (ADR 0018):
 *
 *   - The `findMatches` function takes a DISCRIMINATED input shape
 *     (`FindMatchesInput`), NOT a raw GitHub payload. This is the
 *     provider-agnostic seam between per-provider webhook receivers
 *     and the shared rule matcher. GitLab's future webhook handler
 *     will call `findMatches` with `provider: 'gitlab'` — no changes
 *     here.
 *
 * Event vocabulary:
 *
 *   The `eventType` field carried `'push' | 'pull_request'` in v1.
 *   Both were dropped — they tested against the variant's static
 *   targetUrl, producing misleading green Check Runs. `'deployment_status'`
 *   replaces them; the rule fires when the deploy platform reports a
 *   successful deploy and the dispatcher overrides `targetUrl` with
 *   the deployment's `environment_url`. See the TriggerRule schema
 *   header for the seam-preservation rationale.
 *
 * Cascade hooks (called by the route/application layer):
 *
 *   `cascadeTemplateDelete(templateId)`
 *     Hard-delete ALL rules pointing at the deleted template.
 *     A rule without a template is meaningless — no soft-orphan
 *     (contrast with variant-delete on RunTemplates, where the
 *     template itself is meaningful as an orphan).
 *
 *   `cascadeIntegrationDelete(integrationId)`
 *     Hard-delete all rules bound to the deleted integration.
 *     Same semantics: no integration → rule can never fire.
 */

import {
  TriggerRule,
  GitHubTriggerRule,
  type ITriggerRule,
  type IGitHubTriggerRule,
  type AnyTriggerRule,
  type TriggerRuleProvider,
  type GitHubEventType,
} from '@server/db/models/TriggerRule.js'

export type {
  ITriggerRule,
  IGitHubTriggerRule,
  AnyTriggerRule,
  TriggerRuleProvider,
  GitHubEventType,
}

// ── Environment filter ─────────────────────────────────────────

/**
 * Test whether a deployment environment label matches an optional
 * rule filter.
 *
 * Match rules:
 *   - Empty / absent rule filter → match any incoming environment
 *   - Otherwise → exact case-sensitive equality
 *
 * No glob support: GitHub Environments names are operator-chosen
 * literals (`Preview`, `Production`, custom names) and the canonical
 * PaaS workflow uses a small fixed set; a glob engine would be
 * over-engineering. If customer demand surfaces wildcard environments
 * (e.g. `preview-*`), revisit then.
 */
export function matchesEnvironmentFilter(
  eventEnvironment: string | undefined,
  ruleEnvironment: string | undefined,
): boolean {
  if (!ruleEnvironment) return true // no filter → universal match
  return eventEnvironment === ruleEnvironment
}

// ── FindMatches input ──────────────────────────────────────────

/**
 * Provider-agnostic input for the rule matcher.
 *
 * This is the SEAM between per-provider webhook receivers and the
 * shared matcher. Each webhook receiver parses its payload into this
 * shape; the receiver's provider-specific logic ends here. The matcher
 * below is provider-agnostic: it queries the collection filtered by
 * `provider` (which selects the sub-schema automatically) and applies
 * the universal environment filter.
 *
 * GitLab's future webhook handler will populate `provider: 'gitlab'`
 * and an appropriate `eventType` literal, and call `findMatches` with
 * zero changes to this function.
 *
 * Field semantics:
 *   `provider`        — matches the discriminator key
 *   `repoIdentifier`  — provider-canonical repo string
 *   `eventType`       — the provider's event-type label (sub-schema enum)
 *   `environment?`    — the incoming event's deployment environment label.
 *                        Absent for events that don't carry an environment
 *                        (none today; reserved for future event types).
 */
export interface FindMatchesInput {
  provider: TriggerRuleProvider
  repoIdentifier: string
  eventType: string // sub-schema validates the allowed values per provider
  environment?: string
}

// ── Reads ──────────────────────────────────────────────────────

/** Lean fetch by id. Returns the discriminated union shape — callers
 * branch on `rule.provider`. Returns `null` when not found. */
export async function findById(id: string): Promise<AnyTriggerRule | null> {
  return TriggerRule.findById(id).lean<AnyTriggerRule | null>()
}

/** Provider-narrowed lean fetch for GitHub rules. Returns `null`
 * when the row exists but has a different `provider`. Does NOT throw
 * on provider mismatch — mirrors `findReplayById` from runTemplates. */
export async function findGitHubById(id: string): Promise<IGitHubTriggerRule | null> {
  const doc = await TriggerRule.findById(id).lean<AnyTriggerRule | null>()
  if (!doc || doc.provider !== 'github') return null
  return doc as IGitHubTriggerRule
}

export interface ListForWorkspaceOpts {
  provider?: TriggerRuleProvider
  repoIdentifier?: string
  templateId?: string
}

/** List rules for a workspace, with optional filters. Sorted by
 * `updatedAt` desc. Returns lean documents. */
export async function listForWorkspace(
  workspaceId: string,
  opts?: ListForWorkspaceOpts,
): Promise<AnyTriggerRule[]> {
  const filter: Record<string, unknown> = { workspaceId }
  if (opts?.provider) filter.provider = opts.provider
  if (opts?.repoIdentifier) filter.repoIdentifier = opts.repoIdentifier
  if (opts?.templateId) filter.templateId = opts.templateId
  return TriggerRule.find(filter).sort({ updatedAt: -1 }).lean<AnyTriggerRule[]>()
}

/** Repo-centric view: list rules for a specific (workspace, provider,
 * repoIdentifier) triple. Used by the repo-centric UI surface. */
export async function listForRepo(
  workspaceId: string,
  provider: TriggerRuleProvider,
  repoIdentifier: string,
): Promise<AnyTriggerRule[]> {
  return TriggerRule.find({ workspaceId, provider, repoIdentifier })
    .sort({ updatedAt: -1 })
    .lean<AnyTriggerRule[]>()
}

/** Template-centric view: list rules that point at a given templateId.
 * Used by the Triggers section in ReplayTemplateDialog. Cross-provider:
 * a template could theoretically have both a GitHub and a GitLab rule
 * (different repos, same template). */
export async function listForTemplate(
  templateId: string,
): Promise<AnyTriggerRule[]> {
  return TriggerRule.find({ templateId })
    .sort({ updatedAt: -1 })
    .lean<AnyTriggerRule[]>()
}

/**
 * Matcher — find rules that match an incoming webhook event.
 *
 * Architecture guarantee (ADR 0018): this function takes a
 * discriminated `FindMatchesInput` shape, NOT a raw provider payload.
 * GitLab's future webhook handler calls this with `provider: 'gitlab'`
 * — no changes here.
 *
 * Algorithm:
 *   1. Query candidates filtered by workspace + provider + repo + eventType.
 *   2. For each candidate, apply the in-process environment-equality
 *      check.
 *
 * Returns only rules that fully match all criteria.
 *
 * @param workspaceId — resolved from the integration record at webhook
 *   receipt time; the caller's responsibility.
 * @param input — the normalized event fields from the webhook receiver.
 */
export async function findMatches(
  workspaceId: string,
  input: FindMatchesInput,
): Promise<AnyTriggerRule[]> {
  // DB query: filter by workspace + provider + repo + event type.
  // Environment matching happens in-process — equality but small
  // candidate set means index pressure isn't worth it.
  const candidates = await TriggerRule.find({
    workspaceId,
    provider: input.provider,
    repoIdentifier: input.repoIdentifier,
    // The `eventType` field is on the sub-schema. Mongoose discriminator
    // queries work fine with sub-schema fields — the discriminator key
    // (`provider`) narrows the schema automatically.
    eventType: input.eventType,
  }).lean<AnyTriggerRule[]>()

  return candidates.filter((rule) => {
    // Environment filter. Rule with empty/absent environment
    // matches any incoming environment; otherwise exact equality.
    return matchesEnvironmentFilter(input.environment, rule.environment)
  })
}

// ── Create ─────────────────────────────────────────────────────

/** Input for creating a GitHub trigger rule. `provider` is locked to
 * 'github' — the discriminator picks `GitHubTriggerRule`. Other
 * providers will add their own create-input shapes. */
export interface CreateGitHubTriggerRuleInput {
  provider: 'github'
  workspaceId: string
  integrationId: string
  repoIdentifier: string
  /** Optional environment filter. Empty / absent = match any. */
  environment?: string
  templateId: string
  isDefault?: boolean
  eventType: GitHubEventType
}

/** Union of all provider-specific create inputs. v1: GitHub only. */
export type CreateTriggerRuleInput = CreateGitHubTriggerRuleInput

/** Create a TriggerRule. Returns the live Mongoose document.
 * The discriminator picks the correct sub-schema from `input.provider`. */
export async function create(input: CreateTriggerRuleInput): Promise<AnyTriggerRule> {
  if (input.provider === 'github') {
    return GitHubTriggerRule.create(input) as unknown as Promise<AnyTriggerRule>
  }
  throw new Error(`[triggerRuleRepo] unsupported provider: ${(input as { provider: string }).provider}`)
}

// ── Update ─────────────────────────────────────────────────────

/** Update a TriggerRule by id, scoped to a workspace. Returns the
 * updated lean document (or `null` when not found). Stamps `updatedAt`.
 * The discriminator `provider` is immutable — patches that include
 * `provider` are rejected at the route layer. */
export async function update(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<AnyTriggerRule | null> {
  const { provider: _discarded, ...safePatch } = patch
  return TriggerRule.findOneAndUpdate(
    { _id: id, workspaceId },
    { ...safePatch, updatedAt: new Date() },
    { returnDocument: 'after' },
  ).lean<AnyTriggerRule | null>()
}

// ── Delete ─────────────────────────────────────────────────────

/** Delete a TriggerRule scoped to a workspace. Returns the deleted
 * lean document or `null` when not found. */
export async function deleteById(
  id: string,
  workspaceId: string,
): Promise<AnyTriggerRule | null> {
  return TriggerRule.findOneAndDelete({ _id: id, workspaceId }).lean<AnyTriggerRule | null>()
}

// ── Cascade hooks ──────────────────────────────────────────────

/**
 * Hard-delete ALL trigger rules pointing at a deleted RunTemplate.
 *
 * Called by the `runTemplates` delete path. A rule without a template
 * is meaningless — the rule can never fire, and the UI would show a
 * dangling reference. Hard-delete rather than soft-orphan (contrast
 * with variant→runTemplate cascade which does soft-orphan). The rule
 * entity has no independent value once its template is gone.
 *
 * Returns the number of deleted rows.
 */
export async function cascadeTemplateDelete(templateId: string): Promise<number> {
  const result = await TriggerRule.deleteMany({ templateId })
  return result.deletedCount ?? 0
}

/**
 * Hard-delete ALL trigger rules bound to a deleted CiIntegration.
 *
 * Called by the `ci/integrations` delete path. A rule without a live
 * integration cannot resolve a workspace (workspace resolution goes
 * through the integration record at webhook time). Hard-delete — same
 * reasoning as template cascade.
 *
 * Returns the number of deleted rows.
 */
export async function cascadeIntegrationDelete(integrationId: string): Promise<number> {
  const result = await TriggerRule.deleteMany({ integrationId })
  return result.deletedCount ?? 0
}
