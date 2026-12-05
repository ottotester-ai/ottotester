/**
 * Shared "is this test a fixture?" predicate for ResultsReporter + the
 * reporting aggregation queries.
 *
 * ottotester's generated `playwright.config.ts` (see configGenerator.ts)
 * runs each setup step (typically auth/login) in a Playwright project of
 * its own, from its file under `tests/_fixtures/`. PW's `dependencies`
 * config makes one run before the tests that need it, so those see
 * authenticated state.
 *
 * They appear in PW's HTML report alongside the user's actual tests,
 * which is the right behavior for *debugging* fixture failures — but
 * for ottotester's own reporting surfaces (dashboard health, trends,
 * triage), they're noise. A fixture failing isn't something the
 * customer can act on, and an "Attention needed" badge fired by a
 * one-off fixture flake is misleading.
 *
 * The filter is a regex on the absolute file path, matching the
 * `_fixtures` directory segment with either separator, the folder every
 * setup step's spec is written to.
 *
 * Layer rationale: lives in `infrastructure/playwright/` because the
 * convention ("fixtures live under `_fixtures/`") is a Playwright-
 * config-generator decision. application/testReporting/ may import it —
 * higher-layer-importing-from-lower respects the project's
 * layering rule.
 */
import * as path from 'path'
import { SEED_SPEC_FILE } from '@server/db/models/reservedSpecFile.js'

/** Regex matching any test file under a `_fixtures/` directory.
 * Matches both `/` (Linux, the runtime container) and `\` (Windows,
 * dev host) path separators. Anchored to a separator on both sides so
 * a directory named `foo_fixtures` doesn't accidentally match. */
export const FIXTURE_PATH_REGEX = /[\\/]_fixtures[\\/]/

/** Predicate form for use in JS code (not Mongo queries). */
export function isFixtureTestFile(testFile: string | undefined | null): boolean {
  if (!testFile) return false
  return FIXTURE_PATH_REGEX.test(testFile)
}

/**
 * Whether a result comes from a setup step rather than a test: a sign-in
 * helper or state fixture under `_fixtures/`, or the run's own seed file,
 * `<runDir>/tests/_ottotester-seed.spec.ts`. The seed is deleted before the
 * run step, so it normally has no result; its path is one no test can have
 * (`reservedSpecFile.ts`), so a leftover one is left out without hiding a
 * person's test. Decided by the spec file's path, never by its title, since
 * a person's own test could be called "seed" or "Login as …". A result with
 * no file counts as a test: hiding a real test is worse than counting a
 * setup step.
 */
export function isSetupTestFile(testFile: string | undefined | null, runDir: string): boolean {
  if (!testFile) return false
  return isFixtureTestFile(testFile) || path.relative(runDir, testFile) === path.join('tests', SEED_SPEC_FILE)
}
