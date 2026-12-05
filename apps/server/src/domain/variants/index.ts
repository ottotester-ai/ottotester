/**
 * `domain/variants/` — owns the Variant entity end-to-end.
 *
 * Public surface:
 *
 *   • `variantRepository` — the only module in the codebase that imports
 *     the `Variant` Mongoose model directly. Callers should
 *     `import * as variantRepo from '@server/domain/variants/variantRepository.js'`
 *     (mirrors the `domain/systemFixtures/fixtureRepository.js` and
 *     `domain/testSuites/suiteRepository.js` conventions) so `vi.mock`
 *     can intercept on the exact module path.
 *
 * Layering rule: nothing else imports `Variant` from `db/models/` —
 * directly or via the model barrel. Type consumers (`IVariant`,
 * `IScanResult`, `VariantStatus`, etc.) re-export from here so
 * type-only callers don't need to reach into the model file either.
 *
 * Variant carries the configured-app-version data: browser, viewport,
 * locale, slowmo, baseUrl, pathPrefix, status, plus the auto-scan audit
 * trail (`scan`) and the user-authored Agent Prompt (`aiInstructions`).
 * It's read on the request hot path (variant-scoped routes), at run
 * setup (orchestrator), in the scheduler dispatcher, and from the
 * planner/scanner agents during pipeline runs.
 */

export type {
  IVariant,
  IVariantPage,
  IVariantBrowser,
  VariantStatus,
  IScanResult,
  VariantWorkspaceIdRow,
  VariantRunSetupRow,
  CreateVariantInput,
} from './variantRepository.js'
