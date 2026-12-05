/**
 * slackChannelRoutingRuleRepository — single import site for the
 * `SlackChannelRoutingRule` Mongoose model.
 *
 * Per ADR 0008's "Domain object isolation" rule, the model is primarily
 * imported here. Two documented exceptions also import the model
 * directly: `domain/slack/installs/slackInstallRepository.deleteWithCascade`
 * (the install cascade fans out across child collections; co-locating
 * the fan-out reads naturally next to the parent's lifecycle hook) and
 * `db/migrations/backfillSlackChannelRoutingRules.ts` (boot-time
 * idempotent backfill — the schema-change discipline pattern in the
 * project CLAUDE.md). Routes and the dispatcher go through this
 * module's public API.
 *
 * The repository enforces the no-defaults principle at the schema +
 * write seam: every write path requires non-empty `applicationId`,
 * `variantId`, AND a non-empty `runTypes` array whose entries are all
 * valid catalog values. Same rule is enforced at the route layer
 * (400 on missing fields) and the schema layer (NOT NULL + enum +
 * non-empty validator). Three layers of defense because a missed seam
 * at any tier would let a meaningless row slip into the data set the
 * dispatcher reads from.
 *
 * **The runType collapse.** An earlier shape made `runType` a third
 * unique-index dimension (one row per (channel, app, variant, runType)
 * quadruple). It was dropped in favor of `runTypes` as an array on
 * one row per pair after dogfood; the dispatcher does the filter at
 * post-match time. `findExactRoute` returns to a 3-tuple match shape;
 * the caller then checks the matched row's `runTypes` against the
 * incoming event's run type.
 *
 * The cascade helpers (`cascadeApplicationDelete`,
 * `cascadeVariantArchive`, `cascadeIntegrationDelete`) live next to
 * the routing-rule model rather than under the parent entity's repo —
 * mirrors how `domain/candidateTests/candidateTestRepository.ts` owns
 * its own `cascadeApplicationDelete`. The parent's
 * delete handler calls into this module; the cascade rule lives next
 * to the table it shapes. `runTypes` does NOT introduce a new cascade
 * source — run-type values are static catalog entries that cannot be
 * deleted, so there is no analog of the application/variant cascades.
 */
import {
  SlackChannelRoutingRule,
  type ISlackChannelRoutingRule,
} from '@server/db/models/SlackChannelRoutingRule.js'
import {
  VALID_RUN_TYPES,
} from '@server/infrastructure/playwright/resultsReporter.js'
import type { RunType } from '@server/db/models/TestExecution.js'

export type { ISlackChannelRoutingRule }

// ── Reads ──────────────────────────────────────────────────────────────

/** List routing rule rows for one channel destination, sorted by
 * creation time so the matrix UI renders in a stable order. Workspace-
 * scoped — defense-in-depth seam against a stale integrationId from
 * one tenant accidentally exposing another tenant's rules. */
export async function listForIntegration(
  workspaceId: string,
  integrationId: string,
): Promise<ISlackChannelRoutingRule[]> {
  return SlackChannelRoutingRule.find({ workspaceId, integrationId }).sort({
    createdAt: 1,
  })
}

/** List every routing rule referencing the given application — used by
 * the per-app Integrations tab to render the "Variants with
 * channel overrides" oversight section. Workspace-scoped so a stale
 * applicationId from one tenant cannot surface another tenant's rules.
 * Sorted by variantId for stable per-variant grouping in the UI. */
export async function listForApplication(
  workspaceId: string,
  applicationId: string,
): Promise<ISlackChannelRoutingRule[]> {
  return SlackChannelRoutingRule.find({ workspaceId, applicationId }).sort({
    variantId: 1,
    createdAt: 1,
  })
}

/** Find a single rule row by id, scoped to a workspace + integration.
 * The integration seam is the route layer's "is this rule actually
 * attached to the channel the URL names" check; the workspace seam is
 * the defense-in-depth tenant filter. */
export async function findOneByIdInIntegration(
  workspaceId: string,
  integrationId: string,
  ruleId: string,
): Promise<ISlackChannelRoutingRule | null> {
  return SlackChannelRoutingRule.findOne({
    _id: ruleId,
    integrationId,
    workspaceId,
  })
}

/** Dispatcher helper — return the at-most-one row matching the
 * incoming event's exact (channel, app, variant). The unique index on
 * `(integrationId, applicationId, variantId)` makes "at most one"
 * structural. The caller (dispatcher / fan-out) then consults the
 * returned row's `runTypes` array to decide whether the event's run
 * type is covered. Exported here so the dispatcher's wiring doesn't
 * have to reach into the model file. */
export async function findExactRoute(
  workspaceId: string,
  integrationId: string,
  applicationId: string,
  variantId: string,
): Promise<ISlackChannelRoutingRule | null> {
  return SlackChannelRoutingRule.findOne({
    workspaceId,
    integrationId,
    applicationId,
    variantId,
  })
}

// ── Writes ─────────────────────────────────────────────────────────────

export interface CreateRoutingRuleInput {
  workspaceId: string
  integrationId: string
  applicationId: string
  variantId: string
  runTypes: RunType[]
  events: Record<string, boolean>
}

/** Create a single routing row. The unique index 11000s a duplicate
 * `(integrationId, applicationId, variantId)`; callers handle the
 * conflict (the route returns 409, the bulk helper skips). The
 * empty-string + invalid-runTypes guards are the no-defaults seam at
 * the write boundary — even if a stale caller bypassed the route
 * validation, an empty application/variant id or an empty / invalid
 * runTypes array can't land in the collection. */
export async function createRow(
  input: CreateRoutingRuleInput,
): Promise<ISlackChannelRoutingRule> {
  if (!input.applicationId || !input.variantId) {
    throw new Error(
      '[slackChannelRoutingRule] applicationId and variantId are both required — the no-defaults principle has no "any" sentinel',
    )
  }
  if (!isValidRunTypesArray(input.runTypes)) {
    throw new Error(
      `[slackChannelRoutingRule] runTypes must be a non-empty array of ${[...VALID_RUN_TYPES].join('|')} — the no-defaults principle has no "any" sentinel`,
    )
  }
  return SlackChannelRoutingRule.create({
    workspaceId: input.workspaceId,
    integrationId: input.integrationId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    runTypes: dedupeRunTypes(input.runTypes),
    events: input.events,
  })
}

export interface BulkCreateRoutingRulesInput {
  workspaceId: string
  integrationId: string
  /** Each pair is one routing row to create. The customer ticked
   * each (app, variant) individually in the picker AND ticked at
   * least one run type per pair — no "select all" master toggle
   * (per the no-defaults principle). */
  pairs: ReadonlyArray<{
    applicationId: string
    variantId: string
    runTypes: RunType[]
  }>
  /** Default events Map seeded on every freshly-created row. The
   * bulk-picker UI uses the three default-on event types from the
   * Slack-eligibility catalog. */
  defaultEvents: Record<string, boolean>
}

export interface BulkCreateResult {
  /** Rows that were freshly created. */
  created: ISlackChannelRoutingRule[]
  /** Pairs that already had a row on this channel — silently
   * skipped (the picker dims them as "already added," so a re-tick
   * would be a UI bug we don't want to surface as an error). */
  skipped: ReadonlyArray<{
    applicationId: string
    variantId: string
  }>
}

/** Bulk-create rows from the add-rows picker. Each pair becomes one
 * row carrying its picked `runTypes` array and `defaultEvents` (the
 * three default-on event types). Pre-existing pairs on the same
 * channel are skipped (the picker dims them client-side; the
 * server-side check is defense-in-depth against a stale picker that
 * ticked a freshly-added pair).
 *
 * Intra-request dedupe: if the same (app, variant) pair appears twice
 * in the payload, the second occurrence is folded into `skipped`
 * rather than colliding on the unique index (which would surface a
 * 500 from a user-error). The dedupe key is `applicationId::variantId`
 * — `runTypes` is a per-row array, not an index dimension, so two
 * payload entries with the same pair are the same row. */
export async function bulkCreate(
  input: BulkCreateRoutingRulesInput,
): Promise<BulkCreateResult> {
  if (input.pairs.length === 0) {
    return { created: [], skipped: [] }
  }
  for (const p of input.pairs) {
    if (!p.applicationId || !p.variantId) {
      throw new Error(
        '[slackChannelRoutingRule] every pair must carry non-empty applicationId AND variantId — no "any" sentinel',
      )
    }
    if (!isValidRunTypesArray(p.runTypes)) {
      throw new Error(
        `[slackChannelRoutingRule] every pair must carry a non-empty runTypes array of ${[...VALID_RUN_TYPES].join('|')} — no "any" sentinel`,
      )
    }
  }
  const existing = await SlackChannelRoutingRule.find(
    {
      workspaceId: input.workspaceId,
      integrationId: input.integrationId,
      $or: input.pairs.map((p) => ({
        applicationId: p.applicationId,
        variantId: p.variantId,
      })),
    },
    { applicationId: 1, variantId: 1 },
  ).lean<
    Array<{ applicationId: string; variantId: string }>
  >()
  const taken = new Set(
    existing.map((r) => `${r.applicationId}::${r.variantId}`),
  )
  const created: ISlackChannelRoutingRule[] = []
  const skipped: Array<{
    applicationId: string
    variantId: string
  }> = []
  for (const p of input.pairs) {
    const key = `${p.applicationId}::${p.variantId}`
    if (taken.has(key)) {
      skipped.push({
        applicationId: p.applicationId,
        variantId: p.variantId,
      })
      continue
    }
    const row = await SlackChannelRoutingRule.create({
      workspaceId: input.workspaceId,
      integrationId: input.integrationId,
      applicationId: p.applicationId,
      variantId: p.variantId,
      runTypes: dedupeRunTypes(p.runTypes),
      events: input.defaultEvents,
    })
    created.push(row)
    // Within-request dedupe: if the same pair appears twice in the
    // payload, the second occurrence is now in `taken` and takes the
    // skip path rather than colliding on the unique index (which
    // would surface a 500 from a user-error).
    taken.add(key)
  }
  return { created, skipped }
}

/** Replace a row's events Map wholesale. The editor commits the row's
 * full intent on save — the dispatcher reads the Map verbatim, so a
 * patch shape would risk a half-applied update if an in-flight event
 * lands between two PATCH writes. Returns true when a row matched (the
 * route 404s otherwise). */
export async function updateEvents(
  workspaceId: string,
  integrationId: string,
  ruleId: string,
  events: Record<string, boolean>,
): Promise<boolean> {
  const r = await SlackChannelRoutingRule.updateOne(
    { _id: ruleId, integrationId, workspaceId },
    { $set: { events } },
  )
  return (r.matchedCount ?? 0) > 0
}

/** Replace a row's `runTypes` array wholesale. The inline checkboxes
 * on the matrix row commit the row's run-type intent on each click;
 * a partial-array shape would let a stale frontend leave a row with
 * the wrong run types after a fast double-toggle. Returns true when
 * a row matched. The non-empty array invariant is enforced by the
 * Mongoose validator — an attempt to write `[]` throws at write time
 * and the route surfaces as 400. */
export async function updateRunTypes(
  workspaceId: string,
  integrationId: string,
  ruleId: string,
  runTypes: RunType[],
): Promise<boolean> {
  if (!isValidRunTypesArray(runTypes)) {
    throw new Error(
      `[slackChannelRoutingRule] runTypes must be a non-empty array of ${[...VALID_RUN_TYPES].join('|')} — the no-defaults principle has no "any" sentinel`,
    )
  }
  const r = await SlackChannelRoutingRule.updateOne(
    { _id: ruleId, integrationId, workspaceId },
    { $set: { runTypes: dedupeRunTypes(runTypes) } },
    // `runValidators: true` makes the Mongoose validator fire on
    // update — without it, `$set` bypasses the non-empty validator
    // declared on the schema and a stale caller could land `[]`.
    { runValidators: true },
  )
  return (r.matchedCount ?? 0) > 0
}

/** Delete a single routing row, scoped to (channel, workspace).
 * Returns true when a row was removed. */
export async function deleteRow(
  workspaceId: string,
  integrationId: string,
  ruleId: string,
): Promise<boolean> {
  const r = await SlackChannelRoutingRule.deleteOne({
    _id: ruleId,
    integrationId,
    workspaceId,
  })
  return (r.deletedCount ?? 0) > 0
}

// ── Helpers ────────────────────────────────────────────────────────────

/** Guard the no-defaults write-boundary: a `runTypes` payload is valid
 * when it's a non-empty array of catalog values. The schema validator
 * + route 400 + picker UI each enforce the same invariant; this is
 * the repo-layer seam (defense-in-depth). */
function isValidRunTypesArray(v: unknown): v is RunType[] {
  if (!Array.isArray(v) || v.length === 0) return false
  for (const x of v) {
    if (typeof x !== 'string' || !VALID_RUN_TYPES.has(x as RunType)) {
      return false
    }
  }
  return true
}

/** A caller could legally pass `['discovery', 'discovery']` from a
 * stale UI; we collapse to unique values so the persisted row matches
 * the customer's intent and the dispatcher's `.includes()` works
 * predictably. */
function dedupeRunTypes(v: RunType[]): RunType[] {
  return Array.from(new Set(v))
}

// ── Cascades ───────────────────────────────────────────────────────────

/** Hard-delete every routing rule referencing the given application.
 * Called from the Application delete route (`routes/applications.ts`)
 * after the application row is removed — mirrors the
 * `cascadeApplicationDelete` pattern in `domain/candidateTests`. */
export async function cascadeApplicationDelete(
  applicationId: string,
): Promise<{ deleted: number }> {
  const r = await SlackChannelRoutingRule.deleteMany({ applicationId })
  return { deleted: r.deletedCount ?? 0 }
}

/** Hard-delete every routing rule referencing the given variant. Called
 * from the Variant archive route (and from the sweep's hard-delete path
 * as defense-in-depth). An archived variant cannot receive events, so
 * keeping its routing rule rows around would point at a no-op route —
 * cleaner to remove. If the customer later restores the variant, they
 * re-add the routing row explicitly (matching the no-defaults rule:
 * routing decisions are always conscious user actions). */
export async function cascadeVariantArchive(
  variantId: string,
): Promise<{ deleted: number }> {
  const r = await SlackChannelRoutingRule.deleteMany({ variantId })
  return { deleted: r.deletedCount ?? 0 }
}

/** Bulk-cascade for the sweep's hard-delete path. Returns the total
 * deleted count across every variant id passed in. No-op for an empty
 * input list. */
export async function cascadeVariantsHardDelete(
  variantIds: readonly string[],
): Promise<{ deleted: number }> {
  if (variantIds.length === 0) return { deleted: 0 }
  const r = await SlackChannelRoutingRule.deleteMany({
    variantId: { $in: [...variantIds] },
  })
  return { deleted: r.deletedCount ?? 0 }
}

/** Hard-delete every routing rule referencing the given channel
 * destination. Called from the channel-remove route AND from the
 * install-disconnect cascade (`domain/slack/installs`) so a disconnect
 * fans out to its routing rules transitively. */
export async function cascadeIntegrationDelete(
  integrationId: string,
): Promise<{ deleted: number }> {
  const r = await SlackChannelRoutingRule.deleteMany({ integrationId })
  return { deleted: r.deletedCount ?? 0 }
}

/** Bulk-cascade for the install-disconnect path. The
 * `deleteWithCascade` helper in `domain/slack/installs` fans out across
 * every integration row under the install — same pattern applied
 * transitively here. */
export async function cascadeIntegrationsHardDelete(
  integrationIds: readonly string[],
): Promise<{ deleted: number }> {
  if (integrationIds.length === 0) return { deleted: 0 }
  const r = await SlackChannelRoutingRule.deleteMany({
    integrationId: { $in: [...integrationIds] },
  })
  return { deleted: r.deletedCount ?? 0 }
}
