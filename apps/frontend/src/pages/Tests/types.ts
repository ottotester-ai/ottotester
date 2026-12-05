/**
 * Page-local types for the unified Tests page.
 *
 * Kept inline rather than promoted to `@/types/` — these are
 * presentational state shapes used only by this page's components.
 * If a future page needs the same `Selection` discriminator, lift
 * to `@/types/` then. ("New modules are rare; extending existing
 * ones is the default" — CLAUDE.md architecture rules.)
 */
import type { PlanTestCase, TestCase, TestSuite } from '@/types'

/** Discriminated union for what the sidebar has selected. The shape
 * round-trips through the URL as `?selected=test-<id>` or
 * `?selected=suite-<id>` (or absent → null). The discriminator drives
 * the right-pane swap: test → TestDetail, suite → SuiteDetail. */
export type Selection =
  | { kind: 'test'; id: string }
  | { kind: 'suite'; id: string }
  | null

/** Sidebar grouping dimension. `suite` is the default — suites are the
 * primary mental model. `none` shows a flat list; `status` / `intent`
 * regroup by the test's workflow status / behavioral intent. */
export type GroupBy = 'suite' | 'none' | 'status' | 'intent'

export type SortBy = 'priority' | 'status' | 'name' | 'newest'

/** Result of the data-loading hook. Cases/suites are workspace+app+
 * variant-scoped; `scriptByCaseId` is the merged TestCase rows
 * indexed by the test-case id (for cheap lookup of script code +
 * health from the test list). */
export interface TestsData {
  /** Rich plan-side rows (English content). */
  cases: PlanTestCase[]
  /** Suites with ordered `testCaseIds`. */
  suites: TestSuite[]
  /** Merged-with-script rows, indexed by case id. Missing key = no
   * script yet (status=planned / blocked). */
  scriptByCaseId: Record<string, TestCase>
  /** True until first load completes (initial fetch or variant
   * change). Subsequent reloads (e.g. after save) keep this false. */
  loading: boolean
  /** False when the script list could not be read. The tests still load,
   * but which scripts are failing is then unknown, so a count that needs
   * it (Resume Tests) must not read the missing scripts as passing. */
  scriptHealthKnown: boolean
  /** OttoTester's reviews: each test's Plan and Script badge, by case id.
   * Missing key = no reviews read for it, shown as gray badges. */
  reviewsByCaseId: Record<string, import('@/lib/api').TestReviewBadges>
  error: string | null
}
