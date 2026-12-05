/**
 * Step-structure analysis for generated Playwright specs.
 *
 * Counts `await test.step(` blocks and `await expect(` assertions in a
 * spec source so the generator's tool-level precondition on
 * `generator_write_test` can reject specs that:
 *   - omit `await test.step(...)` entirely (forces the convention), OR
 *   - exceed a configurable `expects/steps` ratio cap (default 2.5).
 *
 * Counting strategy mirrors the regex approach used by the sibling
 * `countExpects` / `countActionVerbs` helpers in this module — same
 * scope (file-wide totals), same tolerance for trivia in source. We
 * deliberately exclude `await expect.poll(...)` and
 * `await expect.soft(...)`: only "primary" assertions
 * (`await expect(<value>).<matcher>(...)`) count toward the ratio. Sync
 * `expect(...)` (no `await`) is also excluded — Playwright's idiom is
 * always-await, and a sync expect is almost always an in-callback
 * helper, not a test-level assertion.
 *
 * Edge cases covered:
 *   - Nested `test.step()` (one inside another) — both count.
 *   - `test.describe(...)` blocks containing multiple `test()` blocks —
 *     totals sum across all of them (we count file-wide).
 *   - Spec with no `test()` blocks — totalSteps = 0, ratio = Infinity,
 *     missingTestStep = true.
 *   - `await expect.poll(` / `await expect.soft(` — NOT counted toward
 *     totalExpects (only bare `await expect(` is counted).
 *   - Sync `expect(...)` — NOT counted.
 *
 * v1 is intentionally regex-based to match the existing scriptProcessing
 * helpers (`countExpects`, `countActionVerbs`); a future per-test
 * breakdown that needs scope information can revisit with a TS AST
 * walker.
 */

/**
 * Match `await test.step(` — boundary on `\b` so an in-place
 * `someTest.step(` doesn't false-positive. The `await` is mandatory
 * (the locked design requires the full `await test.step(...)` form
 * for parseable structure).
 */
const TEST_STEP_RE = /\bawait\s+test\.step\s*\(/g

/**
 * Match `await expect(` literally — `expect` followed by zero or more
 * whitespace characters then `(`. The exclusions fall out of what the
 * regex allows between `expect` and `(`:
 *   - `await expect.poll(` and `await expect.soft(` don't match
 *     because the regex only allows whitespace between `expect` and
 *     `(`, and `.poll` / `.soft` is neither whitespace nor `(`.
 *   - The leading `\b` word boundary stops identifiers like
 *     `myExpect(` from matching.
 *   - Sync `expect(...)` (no leading `await`) is excluded by the
 *     mandatory `\bawait\s+` prefix.
 */
const AWAIT_EXPECT_RE = /\bawait\s+expect\s*\(/g

export interface StepStructureAnalysis {
  /** Total `await test.step(` calls across the file. */
  totalSteps: number
  /** Total `await expect(` calls across the file. Excludes
   * `expect.poll(`, `expect.soft(`, and sync `expect(...)`. */
  totalExpects: number
  /** `totalExpects / totalSteps`. `Infinity` when `totalSteps === 0`. */
  ratio: number
  /** True when no `await test.step(` calls were found. */
  missingTestStep: boolean
}

/**
 * Analyze a Playwright spec source for step structure and assertion
 * density. Pure — no I/O, no side effects.
 */
export function analyzeStepStructure(code: string): StepStructureAnalysis {
  const totalSteps = (code.match(TEST_STEP_RE) ?? []).length
  const totalExpects = (code.match(AWAIT_EXPECT_RE) ?? []).length
  const ratio = totalSteps === 0 ? Number.POSITIVE_INFINITY : totalExpects / totalSteps
  return {
    totalSteps,
    totalExpects,
    ratio,
    missingTestStep: totalSteps === 0,
  }
}

/** Default cap for `totalExpects / totalSteps`. The original 1.5 was
 * tighter than real-world test design supports — common
 * "toggle state on, verify, toggle off, verify" flows (e.g. filter
 * narrows then clears, modal opens then closes) legitimately need
 * ~2 assertions per step, one for each state, and were getting
 * silently rejected without recovery. 2.5 leaves headroom for those
 * flows while still catching the worst-case "assert after every
 * micro-action" pattern. The cap stays a guardrail, and its rejection
 * message nudges the LLM to consolidate redundant assertions.
 * Override via `MAX_GENERATOR_ASSERTION_RATIO` env var. */
export const DEFAULT_ASSERTION_RATIO_MAX = 2.5

/**
 * Resolve the assertion-ratio cap from the environment, falling back
 * to `DEFAULT_ASSERTION_RATIO_MAX`. Empty / unset / non-finite /
 * non-positive values fall back to the default — same trim-and-truthy
 * pattern as `vitest.setup.ts` and `embed.ts`.
 */
export function resolveAssertionRatioMax(): number {
  const raw = process.env.MAX_GENERATOR_ASSERTION_RATIO?.trim()
  if (!raw) return DEFAULT_ASSERTION_RATIO_MAX
  const parsed = parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ASSERTION_RATIO_MAX
}
