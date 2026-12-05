/**
 * OrganizationSettings — per-org tunables that don't belong on the
 * Better Auth `organization` document.
 *
 * Better Auth owns the org row (id, name, slug, members) and we don't
 * mix our extension fields into its collection. This model is *our*
 * sidecar doc, keyed by `orgId` 1:1, holding settings the product
 * exposes to org owners/admins. Doc is created lazily on first read
 * (see `application/budgets/resolver.ts`) so a fresh org needs no
 * migration to start working with built-in defaults.
 *
 * Run budgets: `runBudgets` — the three agent-iteration caps the
 * pipeline applies per phase.
 *
 * Billing surface: `tier` — the
 * org's assigned subscription tier — and `limitOverride` — a
 * superadmin per-org override of the tier's `TIER_LIMITS` row, for
 * comped / custom-contract accounts. When added, neither was enforced;
 * this lays the data model only.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { AgentModelDefaultsSchema } from '@server/db/models/agentModelSchemas.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'

/** Built-in defaults for the three iteration budgets. Used by the
 * resolver as the **bottom** of the lookup chain (org > env > default)
 * — what an org gets when neither it nor the operator has expressed
 * a preference. Schema fields default to undefined, NOT to these
 * numbers, so the resolver can tell "user explicitly chose 5" from
 * "user chose nothing, fall through." */
export const DEFAULT_RUN_BUDGETS = {
  iterationsPerTestCase: 50,
  iterationsPerScript: 50,
  iterationsPerHeal: 10,
} as const

/** Schema-level shape: every field is optional so the resolver can
 * distinguish "set" from "unset". Code that needs all-numeric values
 * (UI form, GET response) fills missing fields from
 * `DEFAULT_RUN_BUDGETS` at the boundary. */
export interface IRunBudgets {
  iterationsPerTestCase?: number
  iterationsPerScript?: number
  iterationsPerHeal?: number
}

/** The org subscription tiers.
 *
 * `free` / `pro` / `business` are bounded — each maps to a row in
 * the `TIER_LIMITS` table (`application/billing/tierLimits.ts`).
 * `unlimited` carries no bound — it is the tier every pre-existing
 * org migrates into, so no current customer is silently capped.
 *
 * This enum lives on the domain model (not in the billing module)
 * so the `OrganizationSettings` schema can type its `tier` field
 * without `domain/` importing from `application/` — the billing
 * module imports the enum from here, keeping the dependency
 * one-directional (`application/billing` → `db/models`). The
 * `TIER_LIMITS` *table* — the limit values — stays in billing,
 * because those values are a versioned pricing decision the
 * billing module owns. */
export const ORG_TIERS = ['free', 'pro', 'business', 'unlimited'] as const
export type OrgTier = (typeof ORG_TIERS)[number]

/** The tier every org without an explicit assignment resolves to.
 * Absence of the `tier` field on a settings doc (or absence of the
 * settings doc entirely) reads as this — phase 1 caps nothing. */
export const DEFAULT_ORG_TIER: OrgTier = 'unlimited'

/** Superadmin per-org override of the tier's `TIER_LIMITS` row, for
 * comped or custom-contract accounts. Each dimension is independently
 * optional: a set field overrides the tier value; an absent field
 * falls through to the tier's `TIER_LIMITS` row. A field set to
 * `null` means "explicitly unbounded" — distinguishable from absent
 * (fall through) — so a custom contract can lift a single dimension
 * to unlimited without changing the others.
 *
 * Dimension names mirror the `TIER_LIMITS` table and the dimensions
 * the `requirePlanCapacity` stub already names — not a parallel
 * vocabulary. Currency is integer cents, matching the codebase-wide
 * convention (`TokenTracker`, `RunMetrics.totalCostCents`). */
export interface IOrgLimitOverride {
  /** Override for the customer-facing test-script cap. */
  maxTestScripts?: number | null
  /** Override for the monthly agent-cost ceiling, in integer cents. */
  maxMonthlyAgentCostCents?: number | null
  /** Override for the fair-use monthly run allowance. */
  maxMonthlyRuns?: number | null
  /** Override for the per-org application-count cap. Same
   * three-state semantics as the other dimensions: absent → tier
   * value applies; number → that number applies; `null` →
   * explicitly unbounded. Apps are created independently of runs,
   * so this is checked at the application-creation seam, not at
   * `admitRun`. */
  maxApplications?: number | null
}

export interface IOrganizationSettings extends Document<string> {
  _id: string
  orgId: string
  runBudgets?: IRunBudgets

  /** Per-org cap on concurrently-running TestRuns.
   * Enforced by `application/runs/concurrencyGate.ts` on the v1
   * trigger endpoint (and any future trigger surface that opts in).
   *
   * Unset → no enforcement (the v1 gate returns `{ ok: true }`
   * without touching the runs collection). Set to a positive
   * integer → the org's active-run count must be strictly less
   * than this value or the trigger 429s with `Retry-After`.
   *
   * Future: becomes the override slot under a Plan-layer
   * resolver — plan.maxConcurrentRuns is the default, this field
   * remains the per-org escape hatch. */
  maxConcurrentRuns?: number

  /** Per-org override for the worktree-sweeper retention window in
   * days. When set, the sweeper uses this value for
   * the org's apps' repos; when absent, falls through to
   * `OTTOTESTER_WORKTREE_RETENTION_DAYS` env. `0` means
   * "remove at run-end, no retention" (same semantics as the env
   * default). The superadmin UI surfaces a per-org impact preview
   * before persisting a decrease, so lowering the value doesn't
   * silently delete weeks of forensic data.
   *
   * Future: becomes the override slot under a Plan-layer
   * resolver. */
  artifactRetentionDays?: number

  /** Workspaces a first-time single-sign-on user can read.
   *
   * When someone signs in through the org's own company sign-in and
   * has never been seen before, the SSO plugin adds them to the org
   * as `reviewer`. Org membership alone renders the no-workspace-access
   * screen (`App.tsx`), so a fresh rollout would look broken. These ids
   * are the workspaces the org's admin chose to open to those people.
   *
   * Empty or absent is a legitimate choice, not a missing value: it
   * means new people sign in with no workspace access until an admin
   * grants it. That is why there is no default — inventing one would
   * decide, on the customer's behalf, which workspaces a stranger may
   * read. */
  ssoDefaultWorkspaceIds?: string[]

  /** The org's assigned subscription tier.
   * Absent → resolves to `DEFAULT_ORG_TIER` (`unlimited`) —
   * the boot migration stamps every pre-existing org's settings doc
   * explicitly, and a fresh org with no settings doc reads as
   * unlimited too. It was not enforced at first; the `TIER_LIMITS`
   * table + the guard came later.
   *
   * **Deprecated.** Superseded by `planId`, which references
   * a first-class `Plan` Mongo document. Dev orgs are backfilled by
   * `backfillOrgPlanId` on boot. The field is kept for one transitional
   * release so a graceful in-place rollback is possible; it will be
   * removed in a focused follow-up once the entitlements resolver
   * reads exclusively through `planId`. */
  tier?: OrgTier

  /** Legacy FK to a plan id. Billing moved to OttoCloud,
   * so nothing writes this any more; it survives only on orgs stamped
   * before that, and the usage view reads it to show a historical plan
   * name. Absent on every org touched since — treated as "no plan". */
  planId?: string

  /** "OttoTester staff" org marker — the single lever for staff status.
   * Absent / false on every customer org. This flag — NOT a plan — is what
   * makes an org run unbounded and never be billed: the write-gate, the
   * entitlements resolver, and the credit balance all exempt on it directly,
   * with or without a plan. Setting it clears any `planId` (a staff org has
   * no customer plan). Set on the bootstrap "OttoTester Internal" org by the boot
   * migration + the bootstrap script. */
  internal?: boolean

  /** Superadmin per-org override of the tier's `TIER_LIMITS` row,
   * for comped / custom-contract accounts. Absent → the tier's
   * table row applies verbatim. See `IOrgLimitOverride` for the
   * per-dimension fall-through / `null`-means-unbounded semantics.
   *
   * **Deprecated.** Superseded by
   * `entitlementOverride`, which carries both per-dimension limit
   * overrides AND feature force-on / force-off carve-outs. Kept for
   * one transitional release; removal follows after the admin UI
   * moves to the new field. */
  limitOverride?: IOrgLimitOverride

  /** Superadmin per-org override of the plan's limits + feature set
   * for comped / custom-contract accounts. Replaces
   * the deprecated `limitOverride` field with a wider surface:
   *
   *   - `limits.<dim>` absent  → plan value applies
   *   - `limits.<dim>` set     → that value wins (number or `null` for
   *                               explicit-unbounded)
   *   - `features.forceOn[]`   → add these features to the plan's set
   *   - `features.forceOff[]`  → remove these features (force-off
   *                               wins over force-on — restrict-wins
   *                               matches compliance carve-out
   *                               semantics)
   *
   * Edited via the admin Billing UI's per-org plan dialog.
   * Survives plan-version changes — overrides are orthogonal to
   * which Plan version the org is on. */
  entitlementOverride?: IEntitlementOverride

  /**
   * The key for the OttoCloud account this organization bills to.
   * The account service works out the account from it, so no account id is
   * stored beside it.
   *
   * Read only when `ACCOUNT_SCOPE=organization`, which is the multi-tenant
   * shape where one install serves many organizations and each has its own
   * account. A self-hosted install leaves this unset and carries one key in
   * its environment instead.
   *
   * Absent means we are not the authority for this organization: the port
   * answers "not ours to say" and the run proceeds under local rules. That
   * is deliberate. Billing somebody to an account that is not theirs is a
   * worse failure than a bounded amount of unbilled usage.
   *
   * Encrypted at rest through `infrastructure/crypto/secretField`, the same
   * path `SlackInstall` and `IssueTrackerConnection` use for third-party
   * secrets. Stored as `enc:v1:…` and decrypted only where it is about to
   * be sent.
   *
   * Deliberately NOT auto-decrypted on read. A model that hands back
   * plaintext puts the secret into any route response or audit row that
   * happens to serialize the document, which is the reason those two other
   * models do the same thing. */
  accountCredential?: string

  createdAt: Date
  updatedAt: Date
}

/** Per-org entitlement override. See the field-level
 * JSDoc above for the cascade + restrict-wins semantics. */
export interface IEntitlementOverride {
  limits?: {
    maxTestScripts?: number | null
    maxMonthlyAgentCostCents?: number | null
    maxMonthlyRuns?: number | null
    maxApplications?: number | null
    maxWorkspaces?: number | null
    maxUserAccounts?: number | null
    /** Per-org AI-credit allowance override, in integer cents.
     * A number here WINS over the fraction-derived allowance (the comped
     * / custom-contract escape hatch). Absent → the allowance is derived
     * from `fraction × plan.priceMonthlyCents`. NOTE: unlike the other
     * dimensions here, `null` does NOT mean "unbounded" for this field —
     * it reads the same as absent (derive). See `IPlanLimits`. */
    aiCreditAllowanceCents?: number | null
  }
  features?: {
    /** Feature keys to add on top of the plan's set. Strings (not
     * `FeatureKey`) at the schema layer because importing the typed
     * enum from `application/billing/` would invert the layering;
     * the resolver validates against the catalog at read time. */
    forceOn?: string[]
    /** Feature keys to remove from the plan's set. Wins over `forceOn`
     * on conflict. */
    forceOff?: string[]
  }
  /** Per-org override of agent model selection. Sparse — any
   * subset of agents, each `{ provider?, model?, temperature? }`. Wins
   * over the plan's `agentModels` at resolve time (per-agent, per-field
   * first-defined-wins in `resolveEffectiveEntitlements`). Same shape as
   * `Plan.agentModels` / `AppSettings.agentModels`. */
  agentModels?: IAgentModelDefaults
}

const RunBudgetsSchema = new Schema<IRunBudgets>({
  iterationsPerTestCase: { type: Number },
  iterationsPerScript: { type: Number },
  iterationsPerHeal: { type: Number },
}, { _id: false })

// Each dimension defaults to undefined so the limit resolver can
// distinguish "superadmin set this override" from "no override —
// fall through to the tier's TIER_LIMITS row". A field persisted as
// `null` means "explicitly unbounded" (a third, distinct state).
const OrgLimitOverrideSchema = new Schema<IOrgLimitOverride>({
  maxTestScripts: { type: Number },
  maxMonthlyAgentCostCents: { type: Number },
  maxMonthlyRuns: { type: Number },
  maxApplications: { type: Number },
}, { _id: false })

const OrganizationSettingsSchema = new Schema<IOrganizationSettings>({
  orgId: { type: String, required: true, unique: true, index: true },
  runBudgets: { type: RunBudgetsSchema },
  // Both default to undefined so the resolver can distinguish
  // "operator chose this value" from "operator chose nothing".
  // The concurrency gate and sweeper interpret absence as
  // env-fallback / no enforcement (see field-level JSDoc above).
  maxConcurrentRuns: { type: Number },
  artifactRetentionDays: { type: Number },
  // Billing. `tier` has no schema default —
  // absence resolves to `DEFAULT_ORG_TIER` (`unlimited`) at the
  // read boundary, so a fresh org needs no migration to behave as
  // unlimited. The boot migration stamps existing docs explicitly.
  // Deprecated (superseded by `planId`); kept for one
  // transitional release.
  tier: { type: String, enum: ORG_TIERS },
  // Workspaces a first-time single-sign-on user may read.
  // No schema default: absence and `[]` both mean "no access yet",
  // and the distinction carries no meaning here.
  ssoDefaultWorkspaceIds: { type: [String], required: false },
  // UUID FK to `Plan._id`. Indexed so the per-org
  // entitlements resolver and the admin Billing UI's "orgs on
  // this plan" view avoid collection scans. Sparse because
  // older docs (until the boot backfill stamps them) and freshly-
  // signed-up orgs prior to plan assignment lack the field.
  planId: { type: String, required: false, index: true, sparse: true },
  // Internal (OttoTester-owned) org marker. Absent → not internal; only
  // an internal org may hold an `internal` plan. No default so absence
  // reads as false at the boundary without a backfill on every org.
  internal: { type: Boolean, required: false },
  limitOverride: { type: OrgLimitOverrideSchema },
  // The key for the OttoCloud account this org bills to, used only
  // under `ACCOUNT_SCOPE=organization`. Optional, so no migration: absence
  // reads as "not ours to say" rather than as a refusal.
  // Encrypted at rest (`enc:v1:…`). Never auto-decrypted on read, for the
  // same reason as SlackInstall's tokens: a serialized document must not
  // be able to leak a bearer secret into a response or an audit row.
  accountCredential: { type: String, required: false },
  // Per-org entitlement override. Replaces the
  // deprecated `limitOverride` (limits-only) with a wider surface
  // carrying both per-dimension limit overrides AND feature
  // force-on / force-off lists. `Mixed`-style via sub-schemas so
  // absent inner fields stay absent (the three-state fall-through
  // semantics depend on it).
  entitlementOverride: {
    type: new Schema({
      limits: {
        type: new Schema({
          maxTestScripts: { type: Number },
          maxMonthlyAgentCostCents: { type: Number },
          maxMonthlyRuns: { type: Number },
          maxApplications: { type: Number },
          maxWorkspaces: { type: Number },
          maxUserAccounts: { type: Number },
          // Per-org AI-credit allowance override in cents. A number
          // wins over the fraction-derived allowance; absent → derive.
          aiCreditAllowanceCents: { type: Number },
        }, { _id: false }),
        required: false,
      },
      features: {
        type: new Schema({
          forceOn: { type: [String], default: undefined },
          forceOff: { type: [String], default: undefined },
        }, { _id: false }),
        required: false,
      },
      // Per-org agent-model override. Reuses the shared
      // AppSettings sub-schema; absent inner agents stay absent so the
      // per-agent fall-through to the plan/global tier is preserved.
      agentModels: { type: AgentModelDefaultsSchema, required: false },
    }, { _id: false }),
    required: false,
  },
}, { timestamps: true })

export const OrganizationSettings = mongoose.model<IOrganizationSettings>(
  'OrganizationSettings',
  OrganizationSettingsSchema,
)
