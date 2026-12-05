/**
 * Timeout defaults for run templates.
 *
 * ## Why this re-exports instead of declaring
 *
 * The frontend's three template dialogs always send `playwrightTimeout`
 * on save, so the number those dialogs pick IS the default for anything
 * an operator creates — the schema default never applies to a
 * UI-created template. A copy here and a copy there is two numbers that
 * agree until someone changes one, which is the exact failure to avoid.
 * The single declaration lives in the shared package
 * both apps already depend on; this module is the server's name for it.
 *
 * Server code should keep importing from here rather than reaching for
 * the shared package directly: this is the domain module that owns the
 * concept, and the indirection is what lets the storage location move
 * again without touching call sites.
 *
 * This file deliberately has exactly one import. `db/models/RunTemplate.ts`
 * needs the default for its schema and the repository in this same module
 * imports that model, so anything heavier risks a cycle.
 *
 * ## What went wrong before it existed
 *
 * The effective timeout came from four places that disagreed: the schema
 * defaulted replay to 10000 and generation/resume to 5000, six call sites
 * in `buildRunRequest` and `dispatcher` fell back to a literal 5000,
 * `generatePlaywrightConfig` declared 30000 — never reached, because a
 * template always supplies a value — and the template dialogs defaulted
 * to 10000. Reading the code's stated default gave the wrong answer about
 * what actually ran.
 */
export {
  ACTION_TIMEOUT_FLOOR_MS,
  browserStepLimitProblem,
  DEFAULT_BROWSER_STEP_TIMEOUT_MS,
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  DEFAULT_SLOW_MOTION_MS,
  effectiveBrowserStepTimeoutMs,
  FIXTURE_TIMEOUT_FLOOR_MS,
  MIN_BROWSER_STEP_TIMEOUT_MS,
  resolveFixturesTimeoutMs,
  SHIPPED_DEFAULT_TIMEOUTS_MS,
} from '@ottotester/shared-types'
