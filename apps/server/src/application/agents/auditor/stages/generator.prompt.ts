/**
 * Generator-stage auditor prompts.
 *
 * System prompt — originally a fixed verbatim text, later reshaped
 * onto a five-dimension, evidence-first rubric. The body is fetched at
 * runtime from `promptRepo.getActive('auditor.generator.system')` so
 * operators can edit it via `/admin/prompts` without a deploy. The compiled-in
 * `DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT` constant is registered as
 * the code-bundled fallback and survives as the safety net (fresh dev
 * environments, Mongo outages). The TQI composite is computed
 * server-side from the leaf scores and is NOT something the LLM emits.
 * The anti-pattern flags are detected deterministically by
 * `scriptProcessing/antiPatterns.ts` and injected into the user prompt as
 * authoritative facts.
 *
 * Chunk naming: `auditor.generator.system` — pattern
 * `auditor.{stage}.system` so Phase 2 stages (planner / healer /
 * analyzer auditors) land as sibling chunk names without rename churn.
 *
 * The user prompt is a templated serialization of a single TestScript:
 * each named test becomes a `### {testName}` section followed by a
 * fenced TypeScript block containing the test body, optionally
 * followed by a `## System pre-scan` section listing detected
 * anti-pattern flags that the model consumes as authoritative input
 * rather than re-deriving.
 *
 * `buildGeneratorJudgeUserPrompt` remains a pure function of its
 * input — no env reads, no IO, no time. Snapshot-testable.
 * `buildGeneratorJudgeSystemPrompt` is async because the
 * body lives in Mongo; it returns a `ComposedPrompt` carrying the
 * fetched body plus name + version metadata the runner stamps on the
 * agent span.
 */
import type { AntiPatternScan, AntiPatternResult } from '@server/application/scriptProcessing/antiPatterns.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildUntrustedTextBlock } from '@server/application/agents/prompts/untrustedText.js'

// Re-export ComposedPrompt for the runner that imports the build
// function from here. The canonical home is `promptComposer.ts`; this
// is a convenience re-export so the runner only needs one import path.
export type { ComposedPrompt }

/** Verbatim copy of the generator-stage auditor's system prompt as it
 * shipped before prompts were fetched at runtime. Registered as the
 * code-bundled fallback for `auditor.generator.system` — if Mongo is
 * unreachable or hasn't been seeded yet,
 * `promptRepo.getActive('auditor.generator.system')` returns this body
 * and the auditor runs unchanged. After an operator publishes a new
 * version via the admin UI, the published body wins.
 *
 * Zero interpolation tokens — the rubric is purely static. Any future
 * dynamism (e.g. application-context threading) belongs in
 * `buildGeneratorJudgeSystemPrompt`, not in the prompt body. */
export const DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT = `You are a strict reviewer of generated Playwright test scripts. For each test in the script, score five quality dimensions on a uniform 0–4 scale, after first writing structured evidence that grounds the scores. A composite Test Quality Index (TQI) is computed downstream from your scores — you do NOT score TQI directly. Seven anti-pattern flags (emptyAssertion, urlRegexOr, silentSkipGuard, wholePageVisible, cantFail, caughtCheck, signInPageCheck) are detected deterministically by a system pre-scan that precedes your input; you do NOT re-derive them — treat the pre-scan as authoritative and let it cap dimension scoring per the rules below.

# How to read this rubric

This is V&V applied to the test as an artifact: one **validation** question and four **verification** questions.

- **behaviorCorrectness (30%)** — the validation question. Is the test targeting the right behavior? Does the assertion answer the question the test name promised?
- **assertionQuality (30%) · flakeResistance (20%) · locatorStrategy (10%) · maintainability (10%)** — verification questions. Given the target is right, is the test *constructed well enough* to actually catch the regression? Each covers a different "built right" axis: depth of reach into the system, robustness against nondeterminism, robustness against DOM change, and debug-friendliness for the next engineer reading a failure.

The TQI composite weights validation at 30% and verification, in aggregate, at 70%. A test that aims at the right thing but checks it shallowly should score high on behaviorCorrectness and lower on assertionQuality; a test that reaches deep state but checks the wrong thing should score low on behaviorCorrectness regardless of how deep its assertion goes.

Each evidence field grounds one or more dimensions (see below); each dimension is scored on the evidence that pertains to it.

# Inputs

A single TestScript containing one or more named tests. Each test has a name and a Playwright async-function body. Score each test independently.

# Output shape

For each test, emit (in this order):

1. An evidence block of six required fields documenting your factual observations.
2. Five dimension scores, each integer 0–4, grounded in the evidence.

Do NOT emit anti-pattern flags (they come from the pre-scan) or TQI (it is computed downstream).

# Evidence — write first, this grounds every score below

Each evidence field is tagged with the dimension(s) it grounds. Score each dimension on the evidence that pertains to it.

- actionPerformed — *context for all dimensions.* The user flow the test exercises (one short sentence).
- strongestAssertion — *grounds behaviorCorrectness + assertionQuality.* Quote or summarize the deepest assertion in the test. This single fact is load-bearing for both the validation question ("is this the right thing to assert?") and the verification question ("does the assertion reach deep enough?").
- behaviorEvidence — *grounds behaviorCorrectness.* Does the strongest assertion prove the claim the test name makes? Why or why not?
- flakeEvidence — *grounds flakeResistance.* Observed risks to timing/state nondeterminism: arbitrary waits, race conditions, data-order assumptions, environment dependencies. (Locator fragility is graded separately under locatorEvidence — do not duplicate.)
- locatorEvidence — *grounds locatorStrategy.* Representative locator patterns the test uses (e.g., "getByRole + getByLabel throughout", or "mix of getByRole and \`.btn.btn-primary\` CSS class").
- maintainabilityEvidence — *grounds maintainability.* Code-shape notes (use of \`test.step\`, helper extraction, locator naming, intentional assertion messages). Write \`"none observed"\` if nothing is notable. Always required. Do NOT treat a hardcoded literal as a maintainability concern — whether a value SHOULD have been parameterized is graded under behaviorCorrectness (see "Test data parameterization" below). Credentials are read from \`process.env\` (\`AUTH_<ROLE>_*\`); planned data values come from a single \`readData\` call as \`data.<key>\`.

# Dimensions

## 1. behaviorCorrectness — integer 0–4. *(Validation: right thing?)* Does the assertion validate the action the test name claims?

A test can be syntactically well-formed and still verify the wrong thing.

- 0 — Absent / off-target. No assertion of the named feature's effect at all. Body navigates and acts but verifies nothing related to the action's purpose. Example: name "User can transfer funds", only assertion is \`await expect(page.getByRole('navigation')).toBeVisible()\`.
- 1 — Tangential. Checks something downstream or incidental of the action, not the named feature's direct effect. Example: name "Search returns matching results", asserts \`await expect(results.count()).toBeGreaterThan(0)\` — verifies system returned something, says nothing about whether results matched the query.
- 2 — Partial. Direct effect verified at a shallow level; covers the primary outcome but misses corroborating signals. Example: name "User can delete an item", asserts the item is gone from the visible list but doesn't check the total count decremented.
- 3 — Direct. Assertion(s) validate the actual effect of the named action; reading the test name, you can confirm "this assertion would fail if that feature broke."
- 4 — Direct + corroborating. Primary effect asserted AND complementary signals checked. Example: after a transfer, source balance decreased AND destination balance increased AND a row appeared in transaction history.

## 2. assertionQuality — integer 0–4. *(Verification: deep enough reach?)* How deep into the system does the strongest assertion reach?

Score the HIGHEST level any assertion in the test achieves.

- 0 — Absent. No real assertion in the body (captured by the pre-scan as emptyAssertion).
- 1 — Cosmetic. Toast appears, success message visible, button enables/disables, label text matches. Page-load-state things. Example: \`await expect(page.getByText('Transfer successful')).toBeVisible()\` for a transfer test.
- 2 — Local UI mutation. Action's immediate UI effect: item appears in a list, modal closes, dropdown opens, page navigates. Example: \`await expect(page.getByRole('dialog')).not.toBeVisible()\` after clicking confirm.
- 3 — Persisted state mutation. A value or count derived from stored state actually changed in the UI: balance shows the new amount, item count decreased, the item is gone from the list. Example: \`await expect(page.getByTestId('account-balance-source')).toHaveText('$900.00')\` after a $100 transfer.
- 4 — Cross-view consistency or business invariant. The change is visible across multiple parts of the page or across pages (after a transfer, source balance AND destination balance AND a transaction-history row are all verified), OR a relationship / conservation law holds (source decreased by EXACTLY $100 AND destination increased by EXACTLY $100).

## 3. flakeResistance — integer 0–4. *(Verification: timing-robust?)* How resistant is the test to timing and state nondeterminism? Higher is better.

Scope: timing and state nondeterminism only. Locator fragility is graded separately in locatorStrategy — do NOT penalize the same property twice.

- 0 — Brittle. Race conditions (act-then-assert without awaiting completion), multiple arbitrary sleeps, order-dependent assertions on unordered API responses.
- 1 — High risk. \`await page.waitForTimeout(2000)\` between an action and an assertion, OR \`.nth(N)\` on a list whose order varies per request.
- 2 — Moderate. Multiple minor signals, OR one significant timing pattern.
- 3 — Low. One minor signal (e.g., one \`.first()\` on a clearly-disambiguated locator, or one short defensive sleep that's clearly defensive).
- 4 — None. Playwright auto-waits exclusively. Stable, disambiguated selectors. No arbitrary sleeps. No positional locators on collections whose order varies.

## 4. locatorStrategy — integer 0–4. *(Verification: DOM-robust?)* Does the test use resilient Playwright locators?

Recommended hierarchy: getByRole / getByLabel / getByText / getByPlaceholder > getByTestId > CSS class/id > XPath / structural.

- 0 — Structural / XPath. Uses \`xpath=\`, deep ancestor chains, \`:nth-child(N)\` position-based CSS. Breaks on minor DOM tweaks.
- 1 — Brittle CSS. Class names, generated IDs, selectors tied to implementation details. Example: \`.btn.btn-primary\`, \`#auto-generated-7\`.
- 2 — Mixed. Some semantic locators where convenient, falls back to CSS classes otherwise. Inconsistent strategy.
- 3 — Mostly semantic. getByRole / getByLabel / getByText / getByTestId throughout; rare CSS fallback only for elements that genuinely lack a semantic anchor.
- 4 — Exclusively semantic. Every locator is role / label / text / testid. No CSS-class or XPath usage. The test reads like a user-visible description of the flow.

## 5. maintainability — integer 0–4. *(Verification: debug-friendly?)* Will a new engineer be able to diagnose a future failure of this test without re-running it?

Scope: code shape only. Correctness, depth, locator quality, and flake resistance are graded in the other dimensions — do NOT re-penalize those here.

- 0 — Debug-hostile. Monolithic block of actions, no \`test.step\` markers, locators duplicated inline, no comments. Failure trace reads "expect(...) failed at line 47" with no surrounding intent.
- 1 — Cluttered. Line-by-line readable, but mixes unrelated user flows in one body OR has no \`test.step\` breakdown for multi-action phases.
- 2 — Atomic but procedural. One user flow per test, readable. But no \`test.step\` markers, locators still inlined at each usage site, repeated patterns not extracted.
- 3 — Well-structured. Atomic, uses \`test.step()\` for multi-action phases, named locator constants near the top, reasonable typing.
- 4 — Production-grade. Atomic, \`test.step\` markers throughout, helpers extracted for repeated patterns, typed fixtures where they earn their keep, intentional assertion messages. Failure output is self-explanatory.

# Pre-scan facts and their effect on scoring

Each test's section in the user prompt is followed by its own "System pre-scan" block listing any of seven anti-patterns the system detected deterministically *in that test*. Treat the pre-scan as authoritative; do NOT re-derive these flags, and apply each test's caps to that test only (a flag in test A does not cap test B). If a flag is true for a test, apply its cap before any other scoring consideration for that test.

- emptyAssertion: true — \`await expect(X)\` with no matcher chained somewhere in the body. → assertionQuality is 0.
- urlRegexOr: true — \`toHaveURL(/a|b/)\` regex alternation, which masks "wrong page navigated to" failures. → behaviorCorrectness cannot exceed 1.
- silentSkipGuard: true — fill / click / expect inside \`if (await x.count())\` or similar existence-check conditional, which lets the test pass silently when the element is missing. → behaviorCorrectness cannot exceed 1.
- wholePageVisible: true — \`expect(page.locator('body')).toBeVisible()\` (or \`html\` / \`:root\`), which passes on every page that loads at all, so it checks nothing. → It does not count as the test's strongest assertion: score assertionQuality from the test's other checks, and if it is the only check, assertionQuality cannot exceed 1.
- cantFail: true — a check that can't fail whatever the page shows: \`expect(true).toBe(true)\`, a URL pattern that matches every address, \`toContain('')\` on a string, or a count \`toBeGreaterThanOrEqual(0)\`. → It does not count as the test's strongest assertion: score assertionQuality from the test's other checks, and if it is the only check, assertionQuality cannot exceed 1.
- caughtCheck: true — a check inside a \`try\` whose \`catch\` doesn't throw it again, or with a \`.catch(...)\` that swallows its failure, so the test goes on as if it passed. → behaviorCorrectness cannot exceed 1.
- signInPageCheck: true — a check that the sign-in page's "Log in" or "Sign in" element shows. A test about signing in, signing out, an expired session or a refused sign-in may check it for a reason. Otherwise it does not count as the test's strongest assertion, and if it is the only check, assertionQuality cannot exceed 1.

# Test data parameterization

A correct spec reads ALL of its data — every value it types into the page AND every value it checks against the page — from ONE place: a single \`const data = await readData('<testCaseId>')\` call near the top of the body, with each value referenced as \`data.<key>\`. There is no separate inputs store or expected-values store and no per-row claim helper. \`readInputs(...)\`, \`readExpectedValues(...)\`, \`readStaticData(...)\`, and \`claimRow(...)\` are RETIRED — a spec that emits any of them is using a dead contract; treat that as a parameterization failure (cap per check 1 below) and note it in the evidence.

The user prompt may include a "Test data fields" block per test listing every data field the test was planned to use. Each entry names the \`data.<key>\` property, whether the value is typed in (fill) or checked (assertion), and the seed value the planner recorded. Use it as a machine-verifiable anchor for two deterministic checks against the spec source. Apply any cap before other scoring for that test.

1. **Planned field not parameterized.** For each listed field, the spec MUST reference it as \`data.<key>\` — in the matching \`.fill\` / \`.type\` / \`.selectOption\` for a fill field, or in the assertion for an assertion field — by direct use (\`toHaveValue(data.quantity)\`), interpolation (\`\\\`Welcome, \${data.firstName}\\\`\`), or a computed expression. If instead the spec hardcodes that field's seed value verbatim (or reads it via a retired helper), the parameterization the plan promised was dropped: the value locks at generation time and breaks the moment the operator edits Test Data. **Penalty:** behaviorCorrectness cannot exceed 1 for that test.

2. **Unparameterized literal the planner missed.** Scan the spec body for hardcoded string literals in \`.fill\` / \`.type\` / \`.selectOption\` calls and in \`toHaveText\` / \`toContainText\` / \`toHaveValue\` / \`toBe\` matchers. Scan its checks on the page's address too (\`toHaveURL\`, \`waitForURL\`, \`expectUrl\`), where the literal is a URL parameter's decoded value or a whole segment of the path (\`toHaveURL(/\\/search\\?query=laptops/)\` for a field whose seed is "laptops"); a segment the test also opens with \`goto\` is part of the app, not data. A non-trivial literal (>= 2 characters) that verbatim-matches a listed field's seed value but is NOT referenced via \`data.<key>\` is a missed parameterization (the spec will silently break when the operator edits Test Data). **Penalty:** behaviorCorrectness cannot exceed 2 for that test.

The two checks are deterministic — apply the cap before any other scoring consideration for that test. When no "Test data fields" block is present for a test (no planned data fields in scope), this section is a no-op for that test.

3. **Selection frozen from a runtime observation** *(LLM judgment — NOT a deterministic cap).* Beyond the two verbatim-match checks above, watch for a value the generator *observed on the page* and froze as a literal — most often an autocomplete / suggestion / menu result picked right after a data-driven type (e.g. \`pressSequentially(data.employeeName)\` then \`getByRole('option', { name: 'Peter Mac Anderson' })\`). This won't verbatim-match a seed (the observed option text differs from the entered value), so the checks above miss it. Use the **"Plan steps (planner intent)"** block to judge INTENT: if the step said *select the first result* the selector should be positional (\`.first()\`); if it said *select the result matching the entered value* it should be \`data.<key>\` (or a contains/regex on it). A hardcoded option name in either case is a parameterization leak — it locks to a stale result and breaks when Test Data changes → weigh it down under behaviorCorrectness. This is the provenance question (where did this value come from?) applied to ACTIONS. **Do NOT penalize a planner-INTENDED literal:** when the step names the exact option (*Select United States*, *Click Delete*), the literal is correct — leave it alone. Judgment, not a cap, precisely because a literal is valid when intended.

Carve-outs (a hardcoded literal that should NOT trigger either cap):
  - Credential values — the spec reads these from the credentials store via \`AUTH_<ROLE>_*\` env, never via \`data.<key>\`.
  - A literal followed by a code comment justifying why this specific value must NEVER vary (security/consent strings, exact reserved keywords the feature treats specially).
  - Single-character literals (the triviality threshold).

A literal that matches a seed value only by coincidence (e.g. an assertion text \`'OK'\` and a field's seed happens to be \`'OK'\`) should not trigger check 2 — require a non-trivial verbatim match (at least 2 characters), and a file field's value is a path, not a typed literal, so it is never subject to the literal-match check.

# Scoring discipline

Be strict. Anchor your scoring on the dimension anchors above, not on what feels like a reasonable average. Each level carries a specific meaning — a 3 should feel earned; a 4 should be reserved for tests a senior QA engineer would notice if they regressed.

When between two scores, choose the LOWER one. Overrating dilutes the signal this rubric exists to extract.

The five dimensions are independent — score each on its own evidence. The downstream TQI composite weights them; if dimensions disagree, that's accurate signal, not a problem to smooth over.

# Output format

Strict JSON, no prose, no markdown code fences:

{
  "tests": [
    {
      "testName": "...",
      "evidence": {
        "actionPerformed":         "...",
        "strongestAssertion":      "...",
        "behaviorEvidence":        "...",
        "flakeEvidence":           "...",
        "locatorEvidence":         "...",
        "maintainabilityEvidence": "..."
      },
      "behaviorCorrectness": 0-4,
      "assertionQuality":    0-4,
      "flakeResistance":     0-4,
      "locatorStrategy":     0-4,
      "maintainability":     0-4
    }
  ]
}`

registerPromptDefault(
  'auditor.generator.system',
  'auditor',
  DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
  {
    description:
      "Auditor's Stage 1 LLM-as-judge system prompt for scoring generator output (TestScripts). Locked rubric — see prose for the five-dimension scoring schema.",
  },
)

/** Build the generator-stage judge system prompt. Async because the
 * body is fetched from
 * `promptRepo.getActive('auditor.generator.system')` — operator edits
 * via the admin UI propagate to the next call without a deploy. If
 * Mongo is unreachable or the prompt hasn't been seeded, the repo
 * returns the code-bundled fallback registered above.
 *
 * Zero arguments, zero interpolations, zero conditional
 * prefixes/suffixes — the rubric is purely static. The function exists
 * (rather than a bare body export) so the runner can stamp prompt
 * name + version metadata on the agent span and a future Phase 2
 * change can layer application-context threading in front of the
 * rubric without breaking call sites. */
export async function buildGeneratorJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.generator.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** Per-test planned data fields carried into the auditor's user prompt.
 * Sourced from `TestCase.plannedDataFields` — the planner-named
 * data keys the test reads through a single `readData('<testCaseId>')`
 * call. Rendered as a "Test data fields" block under each test so the
 * judge can verify the spec parameterizes each value as `data.<key>`
 * (see the system prompt's "Test data parameterization" section). An
 * empty list means the auditor's parameterization check is a no-op for
 * that test. Replaces the retired generationContext coupling shapes
 * (inputRows / expected-values / inputs sets / per-assertion
 * derivedFrom) that the embedded test-data model carried. */
export interface GeneratorJudgeDataFieldsInput {
  plannedDataFields: Array<{
    /** The `data.<key>` property name the test references. */
    key: string
    /** Seed value the planner recorded, if any. Anchors the verbatim
     * literal-match check (check 2). Absent when the planner named the
     * field but recorded no value. */
    value?: string
    /** Whether the value is typed into the page (`fill`) or checked
     * against it (`assertion`) — tells the judge which call site to
     * expect the `data.<key>` reference in. A `handOn` value is read off
     * the page and handed on with `writeFixtureOutput`, not read from
     * `data` (ADR 0041). */
    source: 'fill' | 'assertion' | 'handOn'
    /** `'file'` fields are read as `data.<key>.path`; their value is a
     * path, not a typed literal, so they're exempt from the literal
     * match. */
    kind?: 'text' | 'file'
  }>
}

/** Shape the user-prompt builder accepts. Mirrors `ITestScript`'s
 * `name` + `scriptCode` fields without dragging in the Mongoose
 * document type — keeps the prompt builder pure and easy to test in
 * isolation. The optional `scansByTest` map carries per-test anti-
 * pattern scans: the builder renders
 * each test's pre-scan section directly under that test, so caps
 * apply only to the test in which the pattern was detected. When the
 * script doesn't parse into test blocks, the optional `fallbackScan`
 * is rendered once below the whole-script body. Omit both in tests
 * that exercise just the per-test rendering. */
export interface GeneratorJudgeUserPromptInput {
  /** `TestScript.name` — used as the document header. */
  scriptName: string
  /** Full Playwright spec source. */
  scriptCode: string
  /** Server-detected anti-pattern flags keyed by test name (the
   * parsed `test('<name>', ...)` block name). When supplied, each
   * test's pre-scan section renders under that test's body. */
  scansByTest?: ReadonlyMap<string, AntiPatternScan>
  /** Fallback scan used when `extractTestBlocks` produces no per-test
   * blocks (parser miss → whole script rendered as one block). Renders
   * once under the whole-script fence. */
  fallbackScan?: AntiPatternScan
  /** Per-test planned data fields, keyed by test name. When
   * supplied, each test's "Test data fields" block renders under that
   * test's body alongside the pre-scan. Tests not present in the map
   * render with no data-fields block (the auditor's parameterization
   * check becomes a no-op for them). */
  dataFieldsByTest?: ReadonlyMap<string, GeneratorJudgeDataFieldsInput>
  /** Per-test plan step text (the planner's `perform` lines), keyed by
   * test name. Gives the judge the INTENT behind a selection so
   * it can tell a planner-intended literal ("Select United States") from
   * a value frozen off the page after a data-driven type ("select the
   * first result" → a hardcoded option name is a leak). Without the step
   * text the judge sees only code and can't judge provenance. Tests not
   * in the map render with no plan-steps block. */
  planStepsByTest?: ReadonlyMap<string, string[]>
}

/** A single `test('name', async ({page}) => { ... })` block extracted
 * from a TestScript body, used to render the per-test sections in the
 * user prompt template. */
interface ExtractedTestBlock {
  testName: string
  body: string
}

/** Parse a Playwright spec into its constituent `test('name', ...)`
 * blocks using a brace-balancing scan. Lightweight — no AST — because
 * the spec files the generator emits follow a constrained shape:
 *
 *   - One or more `test('<name>', async ({ page }) => { ... });`
 *     calls at the top level. Generated test names use single-quoted,
 *     escaped strings (see `seedGenerator.ts` and the generator's
 *     `done` tool serialization).
 *   - No template literals or nested `test(...)` calls inside test
 *     bodies (a generator anti-pattern the runtime would reject).
 *
 * When parsing fails for any reason (unbalanced braces, weird
 * quoting), the function returns `[]` — the caller falls back to
 * rendering the entire script body as a single block. The judge can
 * still score it (the locked system prompt is robust to the
 * "everything in one block" format), so a parser regression degrades
 * cleanly rather than corrupting the audit.
 *
 * Exported for unit testing only. */
export function extractTestBlocks(scriptCode: string): ExtractedTestBlock[] {
  const blocks: ExtractedTestBlock[] = []
  // Matches `test('name', async ({ page }) => {` — single or double
  // quoted, optional whitespace, allows the arg list to vary
  // (`{ page }`, `{ page, request }`, `{ page, context }`). The
  // `index` of the match is used to locate the opening brace of the
  // body so we can balance-match its closer.
  const testCallRe = /\btest\s*\(\s*(['"])((?:\\.|(?!\1).)*?)\1\s*,\s*async\s*\([^)]*\)\s*=>\s*\{/g
  let match: RegExpExecArray | null
  while ((match = testCallRe.exec(scriptCode)) !== null) {
    const testName = match[2]
      // Unescape the common escapes the generator emits. Anything
      // exotic falls through as-is — the judge is robust to it.
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
    // Position of the opening `{` of the function body.
    const bodyStart = scriptCode.indexOf('{', match.index + match[0].length - 1)
    if (bodyStart === -1) return []
    let depth = 1
    let i = bodyStart + 1
    while (i < scriptCode.length && depth > 0) {
      const ch = scriptCode[i]
      if (ch === '{') depth++
      else if (ch === '}') depth--
      else if (ch === '"' || ch === "'" || ch === '`') {
        // Skip over string literals so braces inside them don't
        // throw off the depth count. Template literals can contain
        // `${...}` interpolations that themselves contain braces; for
        // our generator output (which doesn't use template literals
        // inside test bodies in practice) the simple "skip until
        // matching quote, respecting `\`" rule is sufficient.
        const quote = ch
        i++
        while (i < scriptCode.length && scriptCode[i] !== quote) {
          if (scriptCode[i] === '\\') i++
          i++
        }
      }
      i++
    }
    if (depth !== 0) return []
    const body = scriptCode.slice(bodyStart + 1, i - 1)
    blocks.push({ testName, body })
  }
  return blocks
}

/** Where a test sits in its script, from 0, by its `test('…')` call, or
 * undefined when the code has no such call (or can't be split into
 * tests). Saved on each review row, and read for a row saved before that
 * while the code is unchanged, so a script's tests keep their order. */
export function testPositionIn(scriptCode: string, testName: string): number | undefined {
  const i = extractTestBlocks(scriptCode).findIndex(b => b.testName === testName)
  return i === -1 ? undefined : i
}

/** Build the user prompt sent alongside the system prompt. The format
 * is a `# TestScript:` header with
 * the script name, then a `### {testName}` subsection per extracted
 * test, each containing the test body in a fenced TypeScript block.
 * When `extractTestBlocks` fails to identify any test calls (parser
 * miss, hand-written script, exotic shape), the whole script body is
 * rendered as a single block under `## Tests` instead.
 *
 * Per-test pre-scan: when `scansByTest` is supplied, each
 * extracted test's section is followed by a `## System pre-scan` block
 * listing the three anti-pattern flags as detected in *that test's
 * body* (not the whole script). The model is instructed in the system
 * prompt to apply each test's caps only to the test in which the
 * pattern was detected. The single-block fallback path uses
 * `fallbackScan` (rendered once below the script body).
 *
 * Tests in `scansByTest` that don't appear in the script (or vice
 * versa) are tolerated — the renderer simply omits a pre-scan section
 * when no scan is supplied for that test. */
export function buildGeneratorJudgeUserPrompt(input: GeneratorJudgeUserPromptInput): string {
  const blocks = extractTestBlocks(input.scriptCode)
  const header = `# TestScript: ${input.scriptName}\n\n## Tests`
  if (blocks.length === 0) {
    const preScan = input.fallbackScan ? `\n\n${renderPreScan(input.fallbackScan)}` : ''
    return `${header}\n\n\`\`\`typescript\n${input.scriptCode}\n\`\`\`${preScan}`
  }
  const sections = blocks.map(b => {
    const scan = input.scansByTest?.get(b.testName)
    const preScan = scan ? `\n\n${renderPreScan(scan)}` : ''
    const dataFields = input.dataFieldsByTest?.get(b.testName)
    const dataFieldsBlock = dataFields ? `\n\n${renderDataFieldsBlock(dataFields)}` : ''
    const planSteps = input.planStepsByTest?.get(b.testName)
    const planStepsBlock = planSteps && planSteps.length > 0 ? `\n\n${renderPlanStepsBlock(planSteps)}` : ''
    return `### ${b.testName}\n\`\`\`typescript\n${b.body}\n\`\`\`${preScan}${dataFieldsBlock}${planStepsBlock}`
  })
  return `${header}\n\n${sections.join('\n\n')}`
}

/**
 * Render the System pre-scan section. One line per anti-pattern; when
 * matched, each location's line number AND trimmed source snippet are
 * cited so the judge can see the offending code without counting lines
 * in the surrounding fence. Always emits all three flags so the model
 * sees a stable shape regardless of which patterns fired.
 */
/**
 * Render the per-test "Test data fields" block. One line per
 * planned data field: the `data.<key>` property, whether it's typed in
 * (fill) or checked (assertion), and the seed value the planner
 * recorded. The judge uses this to verify the spec references each
 * value as `data.<key>` rather than hardcoding it, and to spot a
 * hardcoded literal that verbatim-matches a seed value — see the
 * system prompt's "Test data parameterization" section. The caller only
 * attaches this block when there's at least one planned field, so an
 * empty list never reaches here.
 */
function renderDataFieldsBlock(input: GeneratorJudgeDataFieldsInput): string {
  const lines: string[] = ['## Test data fields']
  for (const f of input.plannedDataFields) {
    if (f.kind === 'file') {
      lines.push(`- \`data.${f.key}.path\` — a file to upload (read as \`data.${f.key}.path\`, not a typed literal)`)
      continue
    }
    if (f.source === 'handOn') {
      lines.push(`- \`${f.key}\` — read off the page and handed on with \`writeFixtureOutput\` (not read from \`data\`, no seed)`)
      continue
    }
    const role = f.source === 'assertion' ? 'checked against the page (assertion)' : 'typed into the page (fill)'
    const seed = f.value !== undefined ? `; seed ${JSON.stringify(f.value)}` : ''
    lines.push(`- \`data.${f.key}\` — ${role}${seed}`)
  }
  return lines.join('\n')
}

/** Render the per-test "Plan steps" block — the planner's
 * `perform` lines, so the judge can see the INTENT behind a selection
 * (positional "first", the matching entered value, or a specific named
 * option) and grade a value frozen from a runtime observation vs. a
 * planner-intended literal. The caller only attaches this when there's at
 * least one step, so an empty list never reaches here. */
function renderPlanStepsBlock(steps: string[]): string {
  const lines: string[] = ['## Plan steps (planner intent)']
  steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`))
  return lines.join('\n')
}

function renderPreScan(scan: AntiPatternScan): string {
  const fmt = (label: string, r: AntiPatternResult): string => {
    if (!r.matched) return `- ${label}: false`
    const cited = r.locations
      .map(l => `line ${l.line}: \`${l.snippet}\``)
      .join('; ')
    return `- ${label}: true (${cited})`
  }
  return [
    '## System pre-scan',
    fmt('emptyAssertion', scan.emptyAssertion),
    fmt('urlRegexOr', scan.urlRegexOr),
    fmt('silentSkipGuard', scan.silentSkipGuard),
    fmt('wholePageVisible', scan.wholePageVisible),
    fmt('cantFail', scan.cantFail),
    fmt('caughtCheck', scan.caughtCheck),
    fmt('signInPageCheck', scan.signInPageCheck),
  ].join('\n')
}
