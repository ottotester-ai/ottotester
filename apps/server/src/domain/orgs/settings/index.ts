/**
 * `domain/orgs/settings/` — owns the OrganizationSettings entity
 * end-to-end.
 *
 * Public surface:
 *
 *   • `orgSettingsRepository` — the centralized access point for the
 *     `OrganizationSettings` Mongoose model. Callers should
 *     `import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'`
 *     (mirrors the `domain/variants/variantRepository.js` and
 *     `domain/systemFixtures/fixtureRepository.js` conventions) so
 *     `vi.mock` can intercept on the exact module path.
 *
 * Layering rule: the three call sites that previously
 * reached into `db/models/OrganizationSettings.js` for the model —
 * `routes/orgs.ts`, `application/budgets/resolver.ts`, and the
 * resolver's unit-test mock target — go through this module instead.
 * Type consumers (`IRunBudgets`, `DEFAULT_RUN_BUDGETS`) re-export from
 * here so type-only callers don't need to reach into the model file
 * either.
 *
 * Documented exception: `domain/orgs/orgRepository.ts`'s
 * `hardDeleteOrgCascade` does a dynamic `import('@server/db/models/
 * OrganizationSettings.js')` to drop the sidecar at the bottom of the
 * cascade. That's intra-`domain/` cascade plumbing (the same shape as
 * the `db/scoped.ts` workspace-scoped-models cascade) — not a
 * top-level static consumer.
 *
 * OrganizationSettings is the per-org sidecar that holds product-side
 * tunables Better Auth's `organization` doc has no opinion about.
 * Run-budget surface: `runBudgets` — the three
 * agent-iteration caps the pipeline resolves per phase (`planner`,
 * `generator`, `healer`). Resolution is org > env > default, with env
 * as a ceiling, in `application/budgets/resolver.ts`.
 *
 * Billing surface: `tier` — the org's
 * assigned subscription tier (`OrgTier`) — and `limitOverride` — the
 * superadmin per-org override of the tier's `TIER_LIMITS` row. The
 * tier enum (`ORG_TIERS` / `OrgTier` / `DEFAULT_ORG_TIER`) is owned
 * by this module's model so the schema can type its `tier` field
 * without `domain/` importing from `application/`; the billing
 * module's `TIER_LIMITS` table imports the enum from here.
 */

export {
  DEFAULT_RUN_BUDGETS,
  ORG_TIERS,
  DEFAULT_ORG_TIER,
} from './orgSettingsRepository.js'

export type {
  IOrganizationSettings,
  IRunBudgets,
  IOrgLimitOverride,
  OrgTier,
} from './orgSettingsRepository.js'
