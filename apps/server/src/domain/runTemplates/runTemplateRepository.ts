/**
 * runTemplateRepository — centralized access point for the unified
 * `RunTemplate` discriminator model.
 *
 * Replaces two prior access patterns in one repository:
 *
 *   1. `domain/replayTemplates/replayTemplateRepository.ts` — owned the
 *      `ReplayTemplate` model (now the `replay` discriminator).
 *   2. `Application.templates[]` — the embedded `IRunTemplate` sub-docs
 *      for generation-mode runs. Those are first-class RunTemplate
 *      documents now (kind: 'generation').
 *
 * The three-kind discriminator means one `findById` call resolves to
 * the correct sub-type; callers that know the expected kind use the
 * narrowed helpers (`findReplayById`, etc.) which return `null` for
 * cross-kind hits rather than throwing — matching the `findById`-
 * returns-null convention established in `replayTemplateRepository`.
 *
 * Cascade contract (implemented as helpers called by route-layer hooks):
 *
 *   `cascadeVariantDelete`
 *     Soft-orphan ALL RunTemplates bound to a variant:
 *     `wasOrphaned = true`, `variantId = null`.
 *     Mirrors the candidateTests pattern. Never hard-deletes.
 *
 *   `cascadeApplicationDelete`
 *     Hard-delete generation + resume RunTemplates matching an
 *     `applicationId`. (Replay templates may survive as orphans if the
 *     variant was already deleted; application delete doesn't force them.)
 *
 * Workspace cascade is handled generically by `db/scoped.ts` —
 * `RunTemplate` is registered there.
 *
 * Import convention mirrors `domain/replayTemplates/` so existing call
 * sites and `vi.mock` patterns translate directly:
 *
 *   import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
 */

import {
  RunTemplate,
  ReplayRunTemplate,
  GenerationRunTemplate,
  ResumeRunTemplate,
  type IRunTemplate,
  nonBooleanSetting,
  type IReplayRunTemplate,
  type IGenerationRunTemplate,
  type IResumeRunTemplate,
  type AnyRunTemplate,
  type RunTemplateKind,
  type RunTemplatePool,
} from '@server/db/models/RunTemplate.js'
import { assertPlainFields } from '@server/db/scoped.js'
import { browserStepLimitProblem, DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from './timeoutDefaults.js'

export type {
  IRunTemplate,
  IReplayRunTemplate,
  IGenerationRunTemplate,
  IResumeRunTemplate,
  AnyRunTemplate,
  RunTemplateKind,
  RunTemplatePool,
}

// ── Base reads ─────────────────────────────────────────────────

/** Lean fetch by id, ignoring workspace scope. Returns the
 * discriminated union shape — callers branch on `template.kind`. Used
 * by the schedule dispatcher at run setup to collapse the prior
 * dual-lookup into one call: `const template = await findById(id)`.
 * Returns `null` when the template does not exist. */
export async function findById(id: string): Promise<AnyRunTemplate | null> {
  return RunTemplate.findById(id).lean<AnyRunTemplate | null>()
}

/** Batch lean fetch by ids — single Mongo round-trip via `$in` rather
 * than N parallel `findById` calls. Used by the per-app integrations
 * route, which resolves a batch of trigger-rule templateIds to
 * their owning variantId for the oversight breakdown; a workspace with
 * many trigger rules would otherwise pay the N+1 round-trip cost on
 * every Integrations-tab load.
 *
 * Returns rows in whatever order Mongo emits them — callers should
 * index by `_id` (or `templateId` in the calling code) rather than
 * relying on positional order. Empty input → empty output without a
 * round trip. */
export async function findManyByIds(ids: readonly string[]): Promise<AnyRunTemplate[]> {
  if (ids.length === 0) return []
  return RunTemplate.find({ _id: { $in: [...ids] } })
    .lean<AnyRunTemplate[]>()
}

/** Workspace-scoped fetch returning the live Mongoose document. Used
 * by the CRUD GET route which serializes the full document. Returns
 * `null` when the template does not exist or belongs to a different
 * workspace. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<AnyRunTemplate | null> {
  return RunTemplate.findOne({ _id: id, workspaceId }) as Promise<AnyRunTemplate | null>
}

/** Workspace-scoped fetch that ALSO requires the template to be in the
 * given pool. Returns `null` when the row does not exist, belongs to a
 * different workspace, or sits in a different pool — the same
 * returns-null-on-mismatch convention the kind-narrowed reads use.
 *
 * This is the enforcement point for "only that pool's consumers can
 * point at a template". The scheduler and CI write
 * routes resolve their `templateId` through this call and reject with
 * a 400 when it comes back null, so a schedule cannot bind a manual
 * template even if the id is guessed or pasted. Hiding the row from
 * the pool's list is presentation; this is the check that holds. */
export async function findOneByIdInWorkspaceForPool(
  id: string,
  workspaceId: string,
  pool: RunTemplatePool,
): Promise<AnyRunTemplate | null> {
  return RunTemplate.findOne({ _id: id, workspaceId, pool })
    .lean<AnyRunTemplate | null>()
}

// ── Kind-narrowed reads ────────────────────────────────────────

/** Narrowed lean fetch that returns `null` when the row exists but
 * has a different `kind`. Does NOT throw on kind mismatch —
 * matches the `findById`-returns-null convention. Used by the
 * dispatcher's replay-specific config assembly. */
export async function findReplayById(id: string): Promise<IReplayRunTemplate | null> {
  const doc = await RunTemplate.findById(id).lean<AnyRunTemplate | null>()
  if (!doc || doc.kind !== 'replay') return null
  return doc as IReplayRunTemplate
}

/** Narrowed lean fetch for generation templates. Returns `null`
 * when the row exists but has `kind !== 'generation'`. */
export async function findGenerationById(id: string): Promise<IGenerationRunTemplate | null> {
  const doc = await RunTemplate.findById(id).lean<AnyRunTemplate | null>()
  if (!doc || doc.kind !== 'generation') return null
  return doc as IGenerationRunTemplate
}

/** Narrowed lean fetch for resume templates. Returns `null`
 * when the row exists but has `kind !== 'resume'`. */
export async function findResumeById(id: string): Promise<IResumeRunTemplate | null> {
  const doc = await RunTemplate.findById(id).lean<AnyRunTemplate | null>()
  if (!doc || doc.kind !== 'resume') return null
  return doc as IResumeRunTemplate
}

/** Workspace-scoped fetch of a replay template (live Mongoose
 * document). Returns `null` when not found OR when the row has a
 * different kind. Used by the CRUD route when it needs a live doc. */
export async function findReplayByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IReplayRunTemplate | null> {
  const doc = await ReplayRunTemplate.findOne({ _id: id, workspaceId })
  return (doc as IReplayRunTemplate | null)
}

// ── List reads ─────────────────────────────────────────────────

/** List RunTemplates in a workspace, optionally filtered by `kind`.
 * Sorted by `updatedAt` desc (most recently edited first). Returns
 * live Mongoose documents. */
export async function listForWorkspace(
  workspaceId: string,
  kind?: RunTemplateKind,
): Promise<AnyRunTemplate[]> {
  const filter: Record<string, unknown> = { workspaceId }
  if (kind) filter.kind = kind
  return RunTemplate.find(filter).sort({ updatedAt: -1 }) as unknown as Promise<AnyRunTemplate[]>
}

/** List RunTemplates bound to a variant, optionally filtered by `kind`
 * and/or `pool`. Sorted by `updatedAt` desc. Returns live Mongoose
 * documents.
 *
 * `pool` is optional rather than required because the
 * cascade and oversight callers legitimately want every template for a
 * variant regardless of who starts it. The three surfaces a user picks
 * from — the manual dialog, the scheduler's list, a CI rule's list —
 * all pass one. */
export async function listForVariant(
  variantId: string,
  kind?: RunTemplateKind,
  pool?: RunTemplatePool,
): Promise<AnyRunTemplate[]> {
  const filter: Record<string, unknown> = { variantId }
  if (kind) filter.kind = kind
  if (pool) filter.pool = pool
  return RunTemplate.find(filter).sort({ updatedAt: -1 }) as unknown as Promise<AnyRunTemplate[]>
}

/** Workspace-scoped list, optionally narrowed by variantId, kind
 * and/or pool. This is the full replacement for the former
 * `replayTemplateRepository.listByWorkspace`. */
export async function listByWorkspace(opts: {
  workspaceId: string
  variantId?: string
  kind?: RunTemplateKind
  pool?: RunTemplatePool
}): Promise<AnyRunTemplate[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.variantId) filter.variantId = opts.variantId
  if (opts.kind) filter.kind = opts.kind
  if (opts.pool) filter.pool = opts.pool
  return RunTemplate.find(filter).sort({ updatedAt: -1 }) as unknown as Promise<AnyRunTemplate[]>
}

// ── Create ─────────────────────────────────────────────────────

/** Input shape for `create` — `kind` is required so the
 * discriminator picks the correct sub-schema. `workspaceId` and `name`
 * are required by the base schema. All other fields are optional
 * (per-kind validation runs at the Mongoose layer). */
export interface CreateRunTemplateInput {
  kind: RunTemplateKind
  workspaceId: string
  name: string
  variantId?: string | null
  applicationId?: string | null
  /** Which way of starting a run owns the new template.
   * Omitted means 'manual' via the schema default — the manual
   * surfaces are the ones that don't have to think about it. */
  pool?: RunTemplatePool
  [key: string]: unknown
}

/** Create a RunTemplate of the specified kind. Returns the live
 * Mongoose document so callers can serialize it with status 201.
 * The Mongoose schema validates per-kind required fields. */
export async function create(input: CreateRunTemplateInput): Promise<AnyRunTemplate> {
  assertPlainFields(input)
  assertBooleanSettings(input as unknown as Record<string, unknown>)
  if (input.kind !== 'replay') assertTimeLimitsAgree(input, {})
  const model =
    input.kind === 'replay'
      ? ReplayRunTemplate
      : input.kind === 'generation'
        ? GenerationRunTemplate
        : ResumeRunTemplate
  // `model` is a union of the three discriminator models; Mongoose 9.7 can't
  // reconcile `.create()` across the union with the union input, so cast the
  // arg. The discriminator picks the right model at runtime by `input.kind`.
  return (model.create(input as never) as unknown as Promise<AnyRunTemplate>)
}

/** A save refused because a boolean-only setting was sent as something
 * else. The template routes answer it with a 400. */
export class RunTemplateSettingFormError extends Error {
  constructor(readonly field: string) {
    super('One of the settings was sent in the wrong form, so it was not saved.')
    this.name = 'RunTemplateSettingFormError'
  }
}

function assertBooleanSettings(fields: Record<string, unknown>): void {
  const field = nonBooleanSetting(fields)
  if (field) throw new RunTemplateSettingFormError(field)
}

/**
 * A save the time limits refuse: a browser action allowed more time than a
 * whole test. Its message is the sentence the settings dialog shows under
 * the field, so a caller of the API reads the same reason. The template
 * routes answer it with a 400.
 */
export class RunTemplateTimeLimitError extends Error {
  constructor(problem: string) {
    super(`Time limit per browser action: ${problem}`)
    this.name = 'RunTemplateTimeLimitError'
  }
}

/** A stored or sent number, or undefined when there is none to compare. */
function msValue(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Refuse a browser action limit above the time limit per test, for a
 * generation or resume template. `sent` is what this save writes and
 * `saved` what the row already holds, so a save that sends only one of
 * the two is checked against the other's saved value. A missing per-test
 * limit is the schema default, which is what the row will hold.
 *
 * Here and not in a schema validator because a field validator sees only
 * the paths a partial update sends. The dialogs check the same rule, and
 * the run start never uses more than the per-test limit either.
 */
function assertTimeLimitsAgree(
  sent: Record<string, unknown>,
  saved: { playwrightTimeout?: unknown; browserStepTimeout?: unknown },
): void {
  const step = msValue('browserStepTimeout' in sent ? sent.browserStepTimeout : saved.browserStepTimeout)
  if (step === undefined) return
  const perTest = msValue(sent.playwrightTimeout) ?? msValue(saved.playwrightTimeout) ?? DEFAULT_PLAYWRIGHT_TIMEOUT_MS
  const problem = browserStepLimitProblem(step, perTest)
  if (problem) throw new RunTemplateTimeLimitError(problem)
}

// ── Update ─────────────────────────────────────────────────────

/** Resolve the discriminator model for a given kind. The update path
 * MUST go through the discriminator model (not the base `RunTemplate`)
 * — see `updateOneByIdInWorkspace` for why.
 *
 * The three discriminator models have invariant per-kind document
 * generics, so their union isn't callable as one (`findOneAndUpdate`
 * resolves to `never`). Collapse to the base model TYPE — they all
 * share its query surface, and the update is cast back to
 * `AnyRunTemplate` at the call site — so callers get one callable
 * model. The cast is confined here. */
function modelForKind(kind: RunTemplateKind): typeof RunTemplate {
  const model =
    kind === 'replay'
      ? ReplayRunTemplate
      : kind === 'generation'
        ? GenerationRunTemplate
        : ResumeRunTemplate
  return model as unknown as typeof RunTemplate
}

/** Update a RunTemplate by id, scoped to a workspace. Returns the
 * updated live document (or `null` when not found). Always stamps
 * `updatedAt`. The discriminator kind is immutable: this function is
 * the enforcement point — it defensively strips any `kind` from the
 * patch, and the route layer relies on that strip rather than
 * rejecting the field itself.
 *
 * `runValidators` is on so enum / per-kind validators (`captureTrace`,
 * `logLevel`, `phases`, …) fire on update just as they do on `create`
 * — otherwise an invalid value could be persisted via the edit path.
 * Mongoose validates only the paths present in the update, so a
 * partial patch never trips `required` on absent fields, and the
 * `variantId` custom validator stays dormant (edit patches never
 * carry `variantId`).
 *
 * The update MUST run through the discriminator model, NOT the base
 * `RunTemplate` model. Casting a `findOneAndUpdate` against the base
 * schema strips every discriminator-specific path (`aiInstructions`,
 * `maxTestCases`, `phases`, `suiteId`, `healOnFailure`, `captureTrace`,
 * …) under Mongoose's default strict mode — the write returns 200 but
 * silently drops the substance of the edit, so every template edit
 * looked like "Save does nothing" (the base fields name/description/
 * isDefault were the only ones that survived). We resolve the row's
 * kind first, then update through that kind's model, whose schema
 * carries the per-kind paths so nothing is stripped. The extra read is
 * a cheap, indexed `_id` lookup on a once-per-edit operation. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<AnyRunTemplate | null> {
  assertPlainFields(patch)
  assertBooleanSettings(patch)
  // Prevent kind mutations — the discriminator is write-once.
  // `pool` is stripped for a different reason: a schedule or a
  // CI rule already points at this row, and moving it to another pool
  // would leave that reference pointing outside its own pool — the
  // exact cross-pool state to avoid. Nothing needs to move a
  // template between pools; create it where it belongs.
  const { kind: _discarded, pool: _immutablePool, ...safePatch } = patch

  const existing = await RunTemplate.findOne({ _id: id, workspaceId })
    .select('kind playwrightTimeout browserStepTimeout')
    .lean<{ kind: RunTemplateKind; playwrightTimeout?: number; browserStepTimeout?: number } | null>()
  if (!existing) return null
  if (existing.kind !== 'replay') assertTimeLimitsAgree(safePatch, existing)

  return modelForKind(existing.kind).findOneAndUpdate(
    { _id: id, workspaceId },
    { ...safePatch, updatedAt: new Date() },
    { returnDocument: 'after', runValidators: true },
  ) as unknown as Promise<AnyRunTemplate | null>
}

// ── Delete ─────────────────────────────────────────────────────

/** Delete a RunTemplate scoped to a workspace. Returns the deleted
 * document or `null` when not found. Also hard-deletes any TriggerRules
 * pointing at this template — a rule without a template can never fire
 * and is meaningless as an orphan. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<AnyRunTemplate | null> {
  const deleted = await RunTemplate.findOneAndDelete({ _id: id, workspaceId }) as unknown as AnyRunTemplate | null
  if (deleted) {
    // Lazy import to avoid circular dependency at module load time:
    // TriggerRule (domain) → RunTemplate (domain) is not a cycle, but
    // the cascade import chain can be, so we import at call time.
    const { cascadeTemplateDelete } = await import('@server/domain/triggerRules/triggerRuleRepository.js')
    await cascadeTemplateDelete(id).catch((err) => {
      // Non-fatal — log and continue. The template is already gone;
      // orphaned trigger rules are a data-quality concern, not a
      // runtime blocker. A periodic cleanup job can sweep these if
      // the hook keeps failing (transient DB partition, etc.).
      console.warn('[runTemplateRepo] cascadeTemplateDelete(%s) failed:', id, err)
    })
  }
  return deleted
}

// ── Cascade hooks ──────────────────────────────────────────────

/** Soft-orphan all RunTemplates bound to a variant on variant
 * deletion. Stamps `wasOrphaned: true`, nulls `variantId`. Mirrors
 * the candidateTests cascade pattern — the UI can surface
 * "originally from <deleted variant>" via `wasOrphaned`.
 *
 * Returns the number of orphaned rows. */
export async function cascadeVariantDelete(variantId: string): Promise<number> {
  const result = await RunTemplate.updateMany(
    { variantId },
    {
      $set: {
        variantId: null,
        wasOrphaned: true,
        updatedAt: new Date(),
      },
    },
  )
  return result.modifiedCount ?? 0
}

/** Hard-delete generation and resume RunTemplates bound to an
 * application on application deletion. Replay templates are bound via
 * `variantId` and may already be orphaned from a prior variant delete;
 * application delete does not cascade onto replay templates.
 *
 * Returns the number of deleted rows. */
export async function cascadeApplicationDelete(applicationId: string): Promise<number> {
  const result = await RunTemplate.deleteMany({
    applicationId,
    kind: { $in: ['generation', 'resume'] },
  })
  return result.deletedCount ?? 0
}
