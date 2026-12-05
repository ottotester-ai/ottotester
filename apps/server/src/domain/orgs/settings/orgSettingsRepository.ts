/**
 * orgSettingsRepository — centralized access point for the
 * `OrganizationSettings` Mongoose model.
 *
 * `OrganizationSettings` is the per-org sidecar doc keyed 1:1 by
 * `orgId`. Better Auth owns the canonical `organization` row (id, name,
 * slug, members); this sidecar holds the product's own per-org tunables
 * (today: `runBudgets`). The row is upserted lazily on first read so a
 * fresh org needs no migration to start working with built-in defaults.
 *
 * Consumers consolidated here:
 *   - `routes/orgs.ts` — `PATCH /api/orgs/:orgId/settings/run-budgets`
 *     (validated upsert via `upsertRunBudgetsByOrgId`).
 *   - `application/budgets/resolver.ts` — `getOrCreateOrgSettings`
 *     wrapper used by the planner/generator/healer budget resolvers
 *     (request-time per-phase iteration caps).
 *   - `application/budgets/__tests__/resolver.test.ts` — unit-test
 *     mock target.
 *
 * One documented exception: `domain/orgs/orgRepository.ts` hard-cascade
 * (`hardDeleteOrgCascade`) does a dynamic `import('@server/db/models/
 * OrganizationSettings.js')` to drop the sidecar at the bottom of the
 * cascade. That's intra-`domain/` cascade plumbing — not a top-level
 * static consumer — and is bracketed alongside `db/scoped.ts` as
 * documented internal `db/` infrastructure rather than a domain-API
 * consumer.
 *
 * Mirrors the shape of `domain/variants/variantRepository.ts` and
 * `domain/systemFixtures/fixtureRepository.ts`: module-level functions,
 * no class wrapper. The two writes preserve verbatim the semantics of
 * the pre-consolidation call sites — `$setOnInsert: { orgId }` + lazy
 * upsert for `getOrCreate`, the same plus `$set: { runBudgets }` for
 * the explicit run-budgets write.
 */

import {
  OrganizationSettings,
  DEFAULT_RUN_BUDGETS,
  ORG_TIERS,
  DEFAULT_ORG_TIER,
  type IOrganizationSettings,
  type IRunBudgets,
  type IOrgLimitOverride,
  type OrgTier,
} from '@server/db/models/OrganizationSettings.js'
import { decryptSecret, encryptSecret } from '@server/infrastructure/crypto/secretField.js'

export {
  DEFAULT_RUN_BUDGETS,
  ORG_TIERS,
  DEFAULT_ORG_TIER,
}

export type {
  IOrganizationSettings,
  IRunBudgets,
  IOrgLimitOverride,
  OrgTier,
}

// ── Reads / upserts ────────────────────────────────────────────────────

/** Atomic upsert returning the live document for `orgId`. Two
 * concurrent first-time readers both observe the same row instead of
 * racing into duplicate-key errors. New rows materialize with NO
 * `runBudgets` populated; the budgets resolver falls through to
 * env/built-in when the field is absent (so "user chose 5" is
 * distinguishable from "user chose nothing"). Preserves the verbatim
 * semantics of the previous `OrganizationSettings.findOneAndUpdate`
 * call in `application/budgets/resolver.ts`. */
export async function getOrCreateByOrgId(orgId: string): Promise<IOrganizationSettings> {
  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    { $setOnInsert: { orgId } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Validated upsert of an org's `runBudgets`. Same upsert semantics as
 * `getOrCreateByOrgId` (preserves `$setOnInsert: { orgId }` + `upsert:
 * true` so the row materializes on first write), plus an explicit
 * `$set: { runBudgets }`. Caller (`routes/orgs.ts`) validates each
 * field is a positive integer before reaching here — the repo trusts
 * the caller and just persists the payload. Returns the updated live
 * document so the route can render `createdAt` / `updatedAt` in the
 * response. */
/** Read-only lookup by orgId (no upsert side-effect). Used by the
 * hot-path concurrency gate where writing to settings just to check
 * a value would be wasted I/O. Returns null when the org has no
 * settings doc yet (typical for fresh orgs that haven't opted into
 * any per-org tunable). */
export async function findByOrgId(orgId: string): Promise<IOrganizationSettings | null> {
  return OrganizationSettings.findOne({ orgId }).lean<IOrganizationSettings | null>()
}

/** Batch lean fetch for the worktree sweeper. Returns
 * the subset of orgs that have a settings row — missing orgs are
 * silently absent from the result (caller falls back to env-defaults
 * per knob). Single Mongo round-trip via `$in`. */
export async function findByOrgIds(
  orgIds: readonly string[],
): Promise<IOrganizationSettings[]> {
  if (orgIds.length === 0) return []
  return OrganizationSettings.find({ orgId: { $in: orgIds } })
    .lean<IOrganizationSettings[]>()
}

/** CI-settings patch. Either field can be supplied
 * independently; both can be cleared back to "unset" by passing
 * `null`. Same upsert semantics as `upsertRunBudgetsByOrgId` so a
 * first write materializes the settings row idempotently.
 *
 * Validation lives at the route layer — the repo accepts whatever
 * the caller hands over. Both fields are typed as `number | null |
 * undefined` so `null` round-trips to a Mongo `$unset` (the field
 * disappears from the doc — distinguishable from `0` which means
 * "set to zero, retention=0=remove-at-run-end"). */
export async function upsertCiSettingsByOrgId(
  orgId: string,
  patch: {
    maxConcurrentRuns?: number | null
    artifactRetentionDays?: number | null
  },
): Promise<IOrganizationSettings> {
  const $set: Record<string, number> = {}
  const $unset: Record<string, 1> = {}
  if (patch.maxConcurrentRuns === null) $unset.maxConcurrentRuns = 1
  else if (typeof patch.maxConcurrentRuns === 'number') $set.maxConcurrentRuns = patch.maxConcurrentRuns
  if (patch.artifactRetentionDays === null) $unset.artifactRetentionDays = 1
  else if (typeof patch.artifactRetentionDays === 'number') $set.artifactRetentionDays = patch.artifactRetentionDays

  const update: Record<string, unknown> = { $setOnInsert: { orgId } }
  if (Object.keys($set).length > 0) update.$set = $set
  if (Object.keys($unset).length > 0) update.$unset = $unset

  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    update,
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}

/** Set which workspaces a first-time single-sign-on user can read.
 * Owner + admin write it from the org's Single sign-on tab.
 *
 * **An explicit branch, on purpose.** This file's other writers build
 * `$set` / `$unset` a field at a time, and a field left out of that
 * enumeration is never written and nothing errors. Adding the id list
 * here rather than folding it into a generic settings patch keeps that
 * failure impossible for this field.
 *
 * An empty array clears the choice via `$unset` rather than storing
 * `[]`, so "the admin picked nothing" and "the admin never opened this
 * screen" read the same downstream — they mean the same thing, and
 * keeping one representation means the provisioning hook has one case
 * to handle. */
export async function upsertSsoWorkspacesByOrgId(
  orgId: string,
  workspaceIds: readonly string[],
): Promise<IOrganizationSettings> {
  const update: Record<string, unknown> =
    workspaceIds.length > 0
      ? { $setOnInsert: { orgId }, $set: { ssoDefaultWorkspaceIds: [...workspaceIds] } }
      : { $setOnInsert: { orgId }, $unset: { ssoDefaultWorkspaceIds: 1 } }

  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    update,
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}

/** Superadmin internal-classification write. Marks an org
 * "OttoTester staff" (`internal` — runs unbounded, not billed) or clears the
 * flag. Absence of the field means "not internal" (the model has no default),
 * so `false` `$unset`s rather than storing `internal: false`, keeping the doc
 * clean. Setting the flag ALSO clears any `planId`: a staff org has no
 * customer plan — the flag is the single lever, and every billing gate exempts
 * on it directly. Clearing the flag leaves `planId` untouched (the picker
 * requires choosing a plan next, written via `setOrgPlan`). Same idempotent
 * upsert as the writers above so a first write materializes the settings row.
 * Validation lives at the route layer. */
export async function upsertInternalByOrgId(
  orgId: string,
  internal: boolean,
): Promise<IOrganizationSettings> {
  const update: Record<string, unknown> = internal
    ? { $set: { internal: true }, $unset: { planId: 1 }, $setOnInsert: { orgId } }
    : { $unset: { internal: 1 }, $setOnInsert: { orgId } }

  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    update,
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}

export async function upsertRunBudgetsByOrgId(
  orgId: string,
  runBudgets: IRunBudgets,
): Promise<IOrganizationSettings> {
  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    {
      $set: { runBudgets },
      $setOnInsert: { orgId },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}

/**
 * The key for the OttoCloud account an organization bills to, decrypted.
 * The account service works out the account from it.
 *
 * Returns null when none is saved, so the port answers "not ours to say"
 * and runs proceed.
 *
 * Decryption happens here rather than on the model, on purpose. The model
 * stores `enc:v1:…` and never hands back plaintext, so a route response or
 * an audit row that serializes the document cannot leak the secret. The one
 * place that needs the real value asks for it.
 */
export async function findAccountKeyByOrgId(
  orgId: string,
): Promise<{ credential: string } | null> {
  const settings = await OrganizationSettings.findOne({ orgId })
    .select('accountCredential')
    .lean()
  if (!settings?.accountCredential) return null
  const credential = decryptSecret(settings.accountCredential)
  if (!credential) return null
  return { credential }
}

/**
 * Point an organization at an OttoCloud account by its key, or clear it.
 *
 * The credential is encrypted before it is written. Passing null removes
 * it, which returns the organization to "not ours to say".
 */
export async function upsertAccountKeyByOrgId(
  orgId: string,
  key: { credential: string } | null,
): Promise<IOrganizationSettings> {
  const update: Record<string, unknown> = key
    ? {
        $set: { accountCredential: encryptSecret(key.credential) },
        $setOnInsert: { orgId },
      }
    : { $unset: { accountCredential: 1 }, $setOnInsert: { orgId } }

  return OrganizationSettings.findOneAndUpdate(
    { orgId },
    update,
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ) as unknown as Promise<IOrganizationSettings>
}
