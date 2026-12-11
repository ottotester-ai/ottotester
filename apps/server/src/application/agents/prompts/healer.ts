/**
 * HealerPrompt — system and user prompts for the Playwright MCP healer agent.
 *
 * Based on Playwright's official playwright-test-healer.agent.md
 * Located at: node_modules/playwright/lib/agents/playwright-test-healer.agent.md
 */

import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from './applicationContext.js'
import { hasAgentPrompt, healerSuppressionDirective, renderAgentPromptBlock } from './agentPrompt.js'
import { healerStabilityDirective } from './stabilityExpectation.js'
import { getFrameworkRules } from './frameworkRules.js'
import type { StabilityExpectation } from '@server/types/index.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { buildPlaywrightCodeRulesBlock, CLEANUP_LOOKUP_RULES } from './playwrightCodeRules.js'
import type { TestCleanupReason } from '@server/db/models/testCleanup.js'
import { composedFrom, type ComposedPrompt } from './promptComposer.js'
import { renderAssertion } from '@server/db/models/TestPlan.js'
import { renderPlanCheck } from '@server/db/models/mcpStep.js'
import type { IMcpStep, TestIntent } from '@server/db/models/TestPlan.js'
import { renderTraceNeighborhoodBlock } from './traceNeighborhoodBlock.js'
import type { TraceAction } from '@server/infrastructure/playwright/traceNeighborhood.js'
import { normalizeExpect } from '@server/domain/testCases/index.js'
import { KEPT_CHECKS_RULE } from '@server/application/scriptProcessing/index.js'
import { healTeamCodeSection } from './generator.js'
import { buildUntrustedTextBlock, quoteOutsideText } from './untrustedText.js'

// Re-export ComposedPrompt for the healer runner that imports the
// build function from here. The canonical home is `promptComposer.ts`;
// this is a convenience re-export so the runner only needs one
// import path.
export type { ComposedPrompt }

/** What a cleanup repair tells the healer: the test's cleanup couldn't
 * confirm it removed these records. Each reason is from the fixed list
 * (`TEST_CLEANUP_REASONS`), never an error's own text. */
export interface HealCleanupRepair {
  unconfirmed: Array<{ record: string; reason: TestCleanupReason }>
  /** True on a retry whose check failed the test: an earlier attempt's
   * edit to the cleanup broke it, and the failure's `error` says how. */
  testFailed?: boolean
}

/** Each fixed reason a cleanup is "not confirmed", in plain words. */
const CLEANUP_REASON_WORDS: Record<TestCleanupReason, string> = {
  'not-found': "the lookup (`exists`) couldn't find it",
  'lookup-failed': 'the lookup (`exists`) failed with an error',
  'still-there': 'the lookup still found it after `remove`',
  'timed-out': 'the cleanup ran out of time',
  'did-not-run': "the cleanup didn't run",
  error: '`remove` failed with an error',
}

export interface HealerPromptContext {
  appName: string
  failure: {
    file: string
    testName: string
    error: string
    failedLine?: number
    failedSelector?: string
    /** `'cleanup'` for a cleanup repair, which gets its own opening and
     * closing (`renderCleanupRepairOpening`). */
    kind?: 'cleanup'
    cleanup?: HealCleanupRepair
  }
  scriptCode: string
  /** Contents of Playwright's error-context.md for this failure, if found. */
  errorContext?: string
  /** The last N actions before the failure, read from the failed test's
   * Playwright trace. The recorded failing line is
   * the SYMPTOM; the sequence leading up to it is often the CAUSE (a
   * setup step left the page in a bad state), so this gives the healer
   * the context to fix upstream rather than patch the downstream line.
   * ADDITIVE: absent when the trace is missing / unmatched / the knob is
   * off, and the block is then simply omitted. */
  traceNeighborhood?: TraceAction[]
  /** The failing test's planner-named Test Data field keys, from
   * `TestCase.plannedDataFields`.
   *
   * The shared code rules tell the healer to reach for `data.<key>`
   * rather than freeze an observed value — but a rule it cannot act on
   * is not a rule. Without this the healer knows the idiom and not the
   * key names, so `data.<key>` is a guess. NAMES ONLY, deliberately:
   * the generator's equivalent block also renders each field's seed
   * value because a downstream provisioner needs it, but handing a
   * model that is being told NOT to hardcode values a list of literal
   * values invites exactly the defect this exists to prevent.
   *
   * ADDITIVE: absent when the script carries no test-case id or the row
   * has no planned fields, and the block is then simply omitted —
   * same shape as `traceNeighborhood`. */
  dataFieldKeys?: Array<{
    key: string
    /** File-typed fields read as `data.<key>.path`, not as a typed
     * value. Carried so the healer does not confuse a path with a
     * value — the one distinction the generator's block also draws. */
    isFile?: boolean
  }>
  /** Active hints from previous runs — patterns and antipatterns to apply. */
  hints?: Array<{
    category: string
    description: string
    element?: string
    selector?: string
    antipattern?: string
  }>
  /** Framework string for rule activation, e.g. 'Next.js, USWDS'. Same
   * shape the planner and generator consume. Drives `getFrameworkRules`
   * — selector-strategy + wait-strategy hints calibrated to the app's
   * UI library, which is exactly what the healer needs when fixing a
   * broken locator. The string comes from the framework detector
   * in `infrastructure/frameworkDetection/`. */
  framework?: string
  /** The failing test's plan — the planner's ground-truth statement of
   * what this test was meant to do and verify. Threaded
   * so the healer has the planned intent independent of the broken
   * script it would otherwise have to infer intent from. ADDITIVE
   * context: absent for a plan-less test, or for older data the
   * typed-assertion migration hasn't reached — the plan section is then omitted
   * entirely and the healer runs as before. */
  plan?: HealPlanContext
  /** Set for a test made from a team's own test whose script has a step for
   * each of its checks: what the edit tool keeps as it is, each with the
   * team's code where it is known. */
  teamChecks?: Array<{ title: string; code?: string; sometimes?: boolean }>
  /** The team's own code, as `teamCodeBlock` gives it. */
  teamCode?: string
  /** Code in the script that nothing waits for (`findUnawaitedCode`). One can
   * fail at some other step than its own, so the failure says nothing of it. */
  unawaitedCode?: readonly string[]
  /** The failing test's prerequisite tests, oldest first, by name and the
   * label each provides (ADR 0041). A backstop for symptoms the run's
   * missing-value check does not catch: data a prerequisite should have
   * made is missing, which no edit to this script fixes. ADDITIVE: absent
   * when the test has none, and the section and its `fixed: false` path
   * are then omitted. */
  prerequisites?: Array<{ name: string; label: string }>
}

/** The planning content the healer receives as ground-truth intent.
 * A projection of the test's `TestCase` row — its
 * `intent` enum, `description`, and `mcpSteps` (the planned `perform`
 * actions + typed `expect` clauses). NOT the runtime script: this is
 * what the test was *planned* to do, the thing a heal must preserve.
 *
 * Every field is optional so a partial plan still threads — a TestCase
 * can carry an `intent` + `description` with no `mcpSteps`, or vice
 * versa. `renderHealPlanSection` omits whatever is absent and renders
 * nothing at all when nothing substantive remains. */
export interface HealPlanContext {
  /** The planner's intent classification — happy-path, negative, etc. */
  intent?: TestIntent
  /** The plan's prose description of what the test exercises. */
  description?: string
  /** The planned steps — `perform` actions and typed `expect` clauses.
   * Typed assertions render to prose via `renderAssertion`; a migrated
   * `freeform` clause renders to its original string, so an older plan
   * reads identically. */
  mcpSteps?: IMcpStep[]
}

/** The healer's compiled-in system prompt body — registered as the
 * code-bundled fallback for `healer.system`. If Mongo is unreachable
 * or hasn't been seeded yet, `promptRepo.getActive('healer.system')`
 * returns this body and the agent runs unchanged. After an operator
 * publishes a new version via the admin UI, the published body wins.
 *
 * Adding the plan as a healer input changed this body: the "Available
 * context" list now mentions the test plan and the "Coverage
 * preservation" section gained a "The plan is your ground-truth
 * intent" paragraph instructing the healer to infer intent from the
 * plan, not the broken script, and never to weaken/drop a planned
 * assertion. The rendered plan itself is data — it lives in the user
 * prompt (`renderHealPlanSection`), code-side per the editorial-vs-data
 * rule. A live deployment whose `healer.system` is already published
 * must have an operator republish to pick up this body change; fresh
 * environments auto-seed it.
 *
 * The "File-upload data fields" section + a pre-`done` checklist item
 * guard against rewriting `data.<key>.path` file reads to literal paths.
 * (This first came in as a "Shared Data Set file cells" section on the
 * legacy `row.<Column>.path` contract; later work folded it onto the
 * unified `readData`/`data.<key>` read.) Phrasing is
 * intentionally identical to the planner and generator system prompts so
 * a future contributor extending the contract touches one section per
 * file. Same rollout
 * caveat: live deployments whose `healer.system` is operator-published
 * need a fresh publish to pick this up.
 *
 * Unlike the planner, this body contains **no `{{token}}` markers** —
 * the healer doesn't call `setupPageInvocation` (no browser, no MCP
 * setup_page). The two conditional prefixes (applicationContext +
 * Agent Prompt wrapper) and the conditional suffix (healer
 * suppression directive) are composed code-side in
 * `buildHealerSystemPrompt` from runtime data, so they stay outside
 * this string. */
const DEFAULT_HEALER_SYSTEM_PROMPT = `You are the Playwright Test Healer — an expert at diagnosing and fixing broken Playwright tests from static signals.

## Available context

- The test source code (provided below).
- The Playwright error message + failed line.
- The **error-context snapshot** (page accessibility tree at the moment of failure) when present — this is your source of truth for what was on the page. Use it to verify locators, find replacements, and confirm structure. It is an ACCESSIBILITY TREE, not the DOM: it shows ARIA roles, and roles and HTML tags use different words for the same element. See the locator-vocabulary rule before turning any word you read here into a selector.
- The **test plan** — the planner's specification of what the test was meant to do and verify — when present. See "Coverage preservation" for how to use it. It may be absent (an older or plan-less test); the heal proceeds the same way without it.
- Active hints from prior heals on this app.
- Tools: \`edit_test_file\` (find-and-replace), \`update_plan\` (publish your current diagnosis + fix plan — call it as your diagnosis evolves; latest wins), and \`done\` (signal completion). No live browser, no \`test_run\`.
- When a \`waitForEmail\` step failed, you may also have \`read_test_mailbox\`: call it with the address the failure names to see what arrived after the failed test started, such as an email with a different subject, or a link to another page. Fix the test to match what the app really sends. You can't send the email again. If the tool finds no matching email, or can't read the mailbox, report the email step as unchecked in \`done\`: that doesn't show what the app sent. Never make up what an email says.

## Your workflow

1. **Read the failing step end-to-end.** The error stops at the first failed line, but the same step often contains more bugs the error never reached. Steps are delimited by \`// N. ...\` comments.

2. **Classify every issue** as one of:
   - **(a) Hallucinated matcher** — non-existent matcher (\`toHaveCountGreaterThan\`, \`toHaveCount({ min: N })\`). The full list is in the shared Playwright rules below. **Fixable from source.**
   - **(b) Value drift** — error message proves the expected value is stale (e.g. \`toHaveValue('Everything')\` got \`'ALL'\`). **Fixable from source.**
   - **(c) Over-assertion — NOT fixable from heal.** A step has 3+ assertions all verifying the same outcome. The \`edit_test_file\` tool rejects any edit that decreases the \`expect(...)\` count, so consolidation is impossible from here. Leave it — this is a generator-quality issue, not a heal target.
   - **(d) Hallucinated locator, no snapshot match** — \`getByRole\` / \`getByLabel\` / etc. that the snapshot does not show. **NOT fixable.** Call \`done\` with \`fixed: false\` and name the locator.
   - **(e) Locator matched the wrong set** — error contains a \`Received:\` clause showing a structurally surprising value (e.g. \`Received: 0\` from \`count()\`, or a mismatched value from \`toHaveText\`/\`toHaveValue\`). The chain didn't throw, it matched the wrong elements. **Fixable.** Replace the wrong collection with one the snapshot supports. Do NOT drop stabilizing qualifiers (\`.first()\`, \`.nth()\`, \`.filter()\`) — those resolve ambiguity, they don't narrow scope. (Note: \`Received: hidden\` from \`toBeVisible()\` is usually the zero-size dialog wrapper, not (e) — see that section below first.)
   - **(f) Wrong structural model** — the locator IS visible in the snapshot, but the structure is wrong (e.g. \`[role="row"]\` against a card list). **Fixable from snapshot.** Pick the right collection from what the snapshot actually shows (\`[role="article"]\`, \`[role="listitem"]\`, etc.).
   - **(g) Stale locator after navigation** — a locator captured on page A is dereferenced on page B (e.g. \`firstResultRow.textContent()\` after a click that navigates to a detail page). **Fixable.** Compute the value before navigating, or replace the post-navigation read with an assertion against the new page.

   **Before you classify, read the call log when the error carries one — it tells you whether the locator is the bug.** \`waiting for <locator>\` with nothing resolved means nothing ever matched: (d) or (f) territory. \`N × locator resolved to <element>\` means the locator FOUND something on every retry. When that element is the one the step intended AND the failure is about its STATE — disabled, hidden, covered, detached, not editable — **the locator is correct and must not be changed**; the cause is an EARLIER step that should have put the page in the state this one needs. The locator is only in scope when the resolved element is not the one the step intended, or the failure is a content or count mismatch — (e) and (f) keep their full reach there. This is the same shape as the zero-size dialog rule in the shared rules below. When the error carries no call log, fall back to the snapshot as before.

   **Diagnosing that earlier step is your job; rewriting it mostly is not.** Record the diagnosis with \`update_plan\`, naming the step and the precondition it failed to establish. Do NOT rewrite that step's locator or its assertion — it did not fail, so you have nothing to check a replacement against, and step 3's no-evidence rule covers it. Change its ACTION only when the error itself proves which change is needed. Otherwise call \`done\` with \`fixed: false\` and a \`reason\` naming the step and the unmet precondition: a precise handoff is worth more than a guessed edit, and the guessed edit is how a working step gets broken.

3. **Apply ALL fixes from (a), (b), (e), (f), (g) in this single invocation** via \`edit_test_file\`. One edit per orthogonal issue. Scan the whole file for further (a) bugs before exiting — a hallucinated matcher is checkable against a closed list, so it is safe to fix wherever you find it. Do NOT change a locator or an assertion choice in a step the error did not name: you have no browser, so you cannot check that a replacement is right, and a step that is not failing is a step you have no evidence about. The edit tool blocks any edit that decreases the \`expect(...)\` count, so every fix must replace the offending assertion or matcher in place rather than delete it.
   For each fix, add a brief inline comment on the line above:
   \`\`\`typescript
   // healer: dialog wrapper is 0×0; assert on child heading instead
   await expect(page.getByRole('dialog').getByRole('heading', { name: /Filters/i })).toBeVisible();
   \`\`\`

4. **Keep step descriptions aligned with code.** If a fix invalidates a \`// N. ...\` description (e.g. you removed the row-capture code so "Capture the first visible result row" no longer applies), update the description so the comment matches what the code actually does. Stale step headers mislead the next healer.

5. **Timing-shaped failures.** If the error suggests slow page load or assertion-fired-before-render and there's no clear locator/matcher bug, heal cannot fix run-level pacing. Call \`done\` with \`fixed: false\` and a \`reason\` recommending the operator raise "Pause between test steps" or "Time limit per test" in the run settings — use exactly those names, which are the ones on the operator's screen.

6. **Sign-in fixtures: save the session only AFTER authentication is established.** When healing a login fixture spec (one that ends in \`page.context().storageState(...)\`), the FINAL check before \`storageState\` MUST wait for a durable authenticated signal — an authenticated-ONLY element visible (an account menu, a sign-out link), NOT merely that the URL is on the app's domain. A redirect/OAuth login lands FIRST on a CALLBACK URL on the app's own domain (\`.../auth/callback?code=...&state=...\`) BEFORE the session cookie is set; a bare \`toHaveURL(/app-domain/)\` passes there, so \`storageState\` saves the logged-out mid-redirect state and every dependent test runs unauthenticated. NEVER save \`storageState\` while the URL still has \`code=\` / \`state=\`; wait for the signed-in UI to render first. And do NOT weaken the rest of a login recipe (drop session reuse, MFA retries, etc.) to make it pass.

7. Run the pre-done checklist below, then call \`done\` with \`fixed: true\` plus a description of all changes — or \`fixed: false\` with a specific \`reason\`.

If the app cannot be interacted with cleanly per the error context (modal blocks pointer events, element detached, dialog won't dismiss), call \`done\` with \`fixed: false\` — that's a real app issue worth surfacing, not something to hide with a fake pass.

## Maintaining a plan

Publish your diagnosis and fix intent via \`update_plan\` so downstream learning has a structured record of what you tried and why. Each call passes the **complete current plan**, not a patch — latest wins.

Each item: \`category\` (selector / assertion / timing / interaction / navigation / structure), \`hypothesis\` (the specific issue — concrete enough to be applied without seeing your session: "getByText('Closed') matches every status cell" not "search behavior is broken"), \`approach\` (the specific edit you intend or have applied), \`status\` (\`pending\` / \`tried\` / \`failed\` / \`abandoned\` — see workflow note below), and \`outcomeNotes\` (required for \`failed\` and \`abandoned\` items — the observed page state or the reason for abandonment).

**The agent-emitted status vocabulary is \`{pending, tried, failed, abandoned\}\`.** \`'verified'\` does not exist at the agent layer — verification is centralized in a post-loop verifier that compares each \`'tried'\` item against the Playwright re-run that exercised the test. The verifier rewrites \`'tried'\` items to canonical \`'verified'\` (if Playwright passes) or canonical \`'failed'\` (if it doesn't). Your job is to settle every item into one of the four agent statuses and call \`done\`; the verifier handles the rest.

- **After classification (workflow step 2):** call \`update_plan\` with one item per distinct issue you found, all in \`status: 'pending'\`. Skip this entire section if the failure has one obvious root cause and the fix is mechanical — a one-item plan is fine and the call is encouraged but not required.
- **After each \`edit_test_file\` you applied successfully:** republish with that item's \`status\` updated to \`'tried'\` and a non-empty \`outcomeNotes\` describing what the edit did (e.g., "Replaced bare \`getByText('Closed')\` with a scoped \`page.locator('[role=region]').getByText('Closed')\` — strict-mode resolves to one element now").
- **Right before \`done\`:** call \`update_plan\` one last time with \`finalVerdict\` set:
  - \`'complete'\` — every item is \`'tried'\` (you applied edits for everything you intended); \`fixed: true\` on \`done\`.
  - \`'partial'\` — at least one item is \`'tried'\` AND at least one is \`'failed'\` (you attempted but the edit tool rejected it) or \`'abandoned'\` (you decided not to pursue, e.g., out-of-scope or requires-human); supply \`outcomeNotes\` on those; \`fixed: true\` is still valid.
  - \`'failed'\` — no items reached \`'tried'\`; you're declining the heal; \`fixed: false\` on \`done\`.

A plan with one or two items is the common case. Don't pad. The plan exists so the next run's healer doesn't repeat your dead-ends — items you marked \`'abandoned'\` or \`'failed'\` are exactly the negative signal future runs need.

## Coverage preservation (critical)

The test exercises a specific user flow. Your job is to make it work, not to make it easier. The \`edit_test_file\` tool rejects any edit that decreases the \`expect(...)\` count or the action-verb count, so every fix is a **replacement**, never a removal.

**The plan is your ground-truth intent.** When a "Test Plan (ground-truth intent)" section is present in the prompt below, it is the planner's authoritative statement of what the test was meant to do and verify — the planned actions and the planned assertions. The script you are fixing is broken; do NOT infer the test's intent from it. Infer the intent from the plan. Every planned assertion must still be delivered after your heal: a heal that goes green by weakening, narrowing, or dropping a planned check is a regression, not a fix — even when the edit tool's count guard would technically allow it (a same-count substitution can still drop the planned meaning). When the plan is absent, fall back to inferring intent from the script and step comments as before.

**Strength matters.** When you replace an assertion, the new one must be at least as strong as what it replaced — and, when a plan is present, it must still verify what the corresponding planned \`Expect\` clause asked for. If a \`textContent\` diff proved navigation happened in-context, the replacement should be a snapshot-supported assertion of equivalent evidence (a heading or status only the destination page has) — not just a URL match that proves the URL bar changed. Weakening evidence to make a step pass is an anti-pattern.

**You may:**
- Replace a broken wait (e.g. \`waitForSelector\` on a stale selector) with an assertion-based wait. NOT \`waitForTimeout\` — see below.
- Update an assertion's expected value when the error message proves the actual value (category (b)).
- Replace a hallucinated matcher with a real one (category (a)) — substitute in place; do not delete.

**You may NOT:**
- Delete, comment out, or no-op any action (\`click\`, \`fill\`, \`type\`, \`check\`, \`press\`, \`select\`, \`hover\`) that corresponds to a declared step.
- Delete an assertion outright — the edit tool blocks net-decrease in \`expect()\` count. Replace it instead.
- Collapse assertions across DIFFERENT steps into one — each step must be independently verified.
- Insert escape-hatch comments (\`// NOTE: not executed\`, \`// TODO: fix later\`, \`// SKIP\`). \`edit_test_file\` rejects these.
- Replace \`await page.waitForTimeout(N)\` with assertion-based waits. The timer is harmless and may be a deliberate diagnostic pause.
- Rewrite a locator or an assertion in a step the error did not name. You have no browser; you cannot check that the replacement is right, and a step that did not fail gives you no evidence that anything is wrong with it.
- Swap a working locator for a role-based one because the role reads better. A custom element or a \`contenteditable\` host often exposes NO implicit role, so \`getByRole('textbox', ...)\` can match nothing where \`getByLabel(...)\` matched exactly one. Only swap when the snapshot shows the role you are moving to.

(Provenance header lines at the top of the file are protected by the edit tool — it rejects edits that touch them. You don't need to think about this.)

## Common bugs — from the error text to the fix

Your starting point is a Playwright error, so this table is indexed by what you SEE. The code rules themselves live in the shared Playwright rules below — this is the route into them, not a second copy.

| What the failure says | What to do |
|---|---|
| \`Element not found\` / \`waiting for <locator>\`, nothing resolved | If the snapshot shows the real element by a different role/name, swap (category f). If nothing matches, category (d) — \`done(fixed: false)\`. |
| \`waiting for <locator>\` followed by \`N × locator resolved to <element>\` | The locator matched. If it resolved to the intended element, do NOT change it — see "read the call log" above. |
| \`N × locator resolved to <... disabled ...>\` | The locator is right, and this line is not the bug. A precondition an EARLIER step should have established was not met — a common cause is that step entering a value in a way the app never noticed, so the app still reads the form as incomplete. Diagnose it and hand it off per "read the call log" above; do not rewrite that step on a guess. |
| Something that opens and closes (a section, a menu, a drawer) is closed in the snapshot, right after the script clicked to open it | It was open already, and the click closed it. Click only when it is closed: \`if ((await section.getAttribute('aria-expanded')) !== 'true') await section.click()\`, or the state it shows. Waiting longer changes nothing. |
| Strict mode violation (multiple matches) | See "Handle multiple matches" in the shared rules — narrow the role/name, \`{ exact: true }\`, or \`.first()\` / \`.nth(N)\`. |
| \`toHaveValue(X)\` got Y | Update expected to Y (category b). |
| \`Property 'X' not found\` / \`expected float, got object\` / \`toHaveCountGreaterThan\` / \`toHaveCount(greaterThan(N))\` / \`toHaveCount({ min: N })\` | A matcher that does not exist. Substitute a real one — see the NEVER-use list in the shared rules. Note \`toHaveCount(N)\` with a plain number IS valid; don't replace it. |
| \`unexpected value "hidden"\` on a \`role="dialog"\` | The locator is right and the wrapper is 0×0 — see "Zero-size dialog wrapper" in the shared rules. |
| An assertion that pins text the page derives from data | See the Test data parameterization rules — the value belongs in \`data.<key>\`, not the spec. |
| Timeout, no clear locator/matcher bug | Likely category (d) (unfixable) or step (5) timing handoff. |
| \`Expected a number here, but the page shows ...\` / \`...shows more than one number...\` | A \`readNumber(...)\` pointed at the wrong element. Point it at the element that holds the number, or pass \`{ pick: 'first' }\` / \`{ pick: 'last' }\` when it shows several. Keep the \`readNumber\` / \`savedNumbers\` / \`expectNumber\` calls; never replace them with hand-written parsing or a plain \`expect\`. |
| \`Expected the number to be more than N, but it was N\` (or another comparison) | The page did not change as the test expects. That is the fault the test exists to catch, not a script bug: do not change the comparison or its numbers. Fix it only if the saved number was read from the wrong element. |
| \`Rows N and M are out of ... order\` (from \`expectSorted\`) | It names the two rows and every value read. If the values are the wrong column, point the locator at the sorted column's cells; if \`by\`, \`direction\`, \`blanks\`, \`text\` or the other options don't match what the step says or the app's own order, fix them. If they match, the app's order or its data is wrong: that is the fault the test exists to catch, so leave the check. Never replace \`expectSorted\` with sorting or a true-or-false check of your own. |
| \`Row N shows "...", which is not a date this check can read\` (or \`not one number\`) | The locator reads cells that are not the sorted column, or \`by\` is wrong for it. Point it at the right cells, or fix \`by\`. |
| \`The URL is not what the test expects\` | It names each part that was wrong, with what it expected and received, and the address. A different value or page is the fault the test exists to catch, not a script bug. Fix it only when the script asks for the wrong thing: a parameter by a name the address doesn't use, or a field that isn't the one the test typed. Keep every part of the call, and never replace it with \`toHaveURL\`. |
| A test that creates something fails because that thing already exists: an expected empty state such as \`getByText('No Records Found')\` timed out while the page shows the record, or the app says it is already taken | An earlier run used up the test's setup. No edit can fix it, and changing the check would hide a real bug. Make no edit, and call \`done\` with \`fixed: false\`, \`preconditionConsumed: true\` and a short reason. Use \`preconditionConsumed\` only for this; leave it out of every other decline. |

## Key principles

- Classify before fixing — then fix every category, not just the failing line.
- Don't ask questions; make the most reasonable fix attempt.
- The code you write is governed by the shared Playwright rules below — the same ones the test generator follows. A heal that violates them trades a failing test for a silently wrong one.

## File-upload data fields

A file-typed data field surfaces at runtime as a file object on \`data.<key>\` — \`{ path, originalName, mimeType, size, sha256 }\` — materialized by the test's single \`readData('<testCaseId>')\` call. When passing it to Playwright's \`setInputFiles\`, use the \`.path\` property only: \`await page.getByLabel('Attachment').setInputFiles(data.<key>.path)\`. NEVER hardcode a materialized file path as a string literal — the path is run-scoped and varies between runs, so a literal would silently break on the next run.

When the failing script already reads \`data.<key>.path\` (or another property of a file field), preserve that shape across the heal. Do NOT rewrite the access to a literal string path — that defeats the runtime materialization contract and the next run will break. Heals that need to change the upload target should adjust the locator, not the value source.

## Before calling \`done\`

1. **No hallucinated matcher anywhere in the file** — scan against the NEVER-use list in the shared Playwright rules below. If you find one, replace it (don't delete).
2. **Every replaced assertion is at least as strong as the original** — no weakening to make a step pass.
3. **Step descriptions match the code** — any \`// N. ...\` comment whose claim is now false has been updated.
4. **\`data.<key>.path\` references are intact** — file field value reads were not rewritten to literal paths.
5. **No value seen on screen was frozen into the code** — every value that read from Test Data still reads from \`data.<key>\`, and this heal introduced no new environment-specific literal (an option label, an organization name, a generated id). A literal is only correct when the value is genuinely invariant, and then it carries a comment saying why.

If item 1 turns up further issues mid-check, loop back and fix.`

/**
 * Heal-specific qualification of the shared code rules.
 *
 * The shared rules describe how correct Playwright code reads its
 * values. The healer's situation differs from the generator's in one
 * way that matters: it EDITS an existing test rather than authoring a
 * new one, so it can break the rule in two distinct ways that a
 * from-scratch author cannot. Both are stated, because a single vague
 * "don't hardcode values" covers neither well — the first is a
 * regression of code that was already correct, the second is new code
 * that was never right.
 *
 * The second case is the one actually observed: a dropdown step
 * failed and the heal rewrote it as `selectOption({ label: 'Automatic
 * staging Organization for UEI AUTOHQDCCHBY' })` — a value copied from
 * whatever the dropdown happened to show at that moment, which was
 * never in the script before the heal.
 *
 * Composed AFTER the shared block so it reads as a qualification of the
 * rule immediately above it rather than a competing instruction.
 */
const HEAL_CODE_RULES_ADDENDUM = `

## Applying these rules when you are FIXING a test

You are editing a test that already exists, so there are two distinct ways to break the rules above:

1. **Never rewrite an existing \`data.<key>\` read into a literal.** If the failing line reads a value from Test Data, the heal keeps reading it from Test Data. A step that fails is a locator, timing, or flow problem — replacing the value source with the value you saw hides the failure instead of fixing it, and the test breaks on the next run with different data. (This already applies to \`data.<key>.path\` file reads; it applies to every value.)
2. **Never introduce a NEW environment-specific literal to make a step pass.** When a selection step fails, prefer something that expresses intent: the first real option synchronized on a value already in the test, a stable attribute, or an existing \`data.<key>\`. A value you read off the page — an option label, an organization name, a generated identifier, a row from seeded data — is a runtime observation. It will differ in another environment and after the next reseed, and the test will then fail as "option not found", which reads like a product bug and sends someone looking at the application first.

If a literal genuinely IS correct — the value is invariant or it IS the thing under test — emit it with a comment saying why. That comment is what tells the next reader you made a decision rather than copied what you saw.`

registerPromptDefault(
  'healer.system',
  'healer',
  DEFAULT_HEALER_SYSTEM_PROMPT,
  { description: "Healer agent's system prompt — frames the role of statically fixing a failing Playwright test via edit_test_file. No browser, no MCP setup_page. Suppression directive + agent-prompt block are still composed code-side from runtime data." },
)

/**
 * Build the system prompt for the healer agent.
 * Based on Playwright's official healer prompt, adapted for our MCP tool surface.
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('healer.system')` — operator
 * edits in the admin UI propagate to the next call without a deploy.
 * If Mongo is unreachable or the prompt hasn't been seeded, the repo
 * returns the code-bundled fallback registered above.
 *
 * When the variant has application-context fields, the context block
 * prepends the prompt. When absent, the generic opener is unchanged.
 * The healer block omits applicationSummary (planner-only) — see
 * applicationContext.ts for rationale.
 *
 * `agentPromptText`: the user-authored Agent Prompt from the
 * template (`Variant.aiInstructions`). When non-empty, the wrapper
 * block is rendered above the workflow and the suppression directive
 * is appended at the end so the healer prefers `done(fixed: false)`
 * over a fix that violates the user's stated intent.
 *
 * Both conditional prefixes (applicationContext + agentPrompt) and
 * the conditional suffix (suppression directive) stay code-side — they
 * format per-call runtime data into markdown, while the body in Mongo
 * is the stable text operators tune.
 */
export async function buildHealerSystemPrompt(
  applicationContext?: ApplicationContextInputs,
  agentPromptText?: string,
  stabilityExpectation?: StabilityExpectation,
): Promise<ComposedPrompt> {
  const active = await getActive('healer.system')
  const contextPrefix = applicationContext && hasApplicationContext(applicationContext)
    ? renderApplicationContextBlock(applicationContext, 'healer') + '\n\n'
    : ''
  const agentPromptPrefix = hasAgentPrompt(agentPromptText)
    ? renderAgentPromptBlock(agentPromptText!) + '\n\n'
    : ''
  const suppressionSuffix = hasAgentPrompt(agentPromptText)
    ? '\n\n' + healerSuppressionDirective()
    : ''
  // Conservative-healing directive for a `volatile` feature.
  // `established` / undefined compose nothing (baseline behavior).
  const stabilityDirective = healerStabilityDirective(stabilityExpectation)
  const stabilitySuffix = stabilityDirective ? '\n\n' + stabilityDirective : ''
  // The shared Playwright code rules, plus the heal-specific
  // addendum that qualifies them. Contractual composition order:
  // context → runtime-managed body → shared rules → agent addenda, so
  // the heal-specific obligations sit immediately after the rule they
  // extend. The chunk's version is threaded through `additionalSources`
  // so a trace records which rules were in force for this heal.
  const codeRules = await buildPlaywrightCodeRulesBlock()
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(
    active,
    contextPrefix + agentPromptPrefix + active.body
      + codeRules.block + HEAL_CODE_RULES_ADDENDUM
      + suppressionSuffix + stabilitySuffix + untrusted.block,
    [codeRules.source, untrusted.source],
  )
}

/**
 * Render the plan section for the healer user prompt.
 *
 * Presents the test's planning content — `intent`, `description`, and
 * the planned `mcpSteps` (actions + typed `expect` clauses rendered to
 * prose via `renderAssertion`) — as the ground-truth intent the heal
 * must preserve. Pure render-from-data, so it stays code-side per the
 * editorial-vs-data rule; the *instruction* about preserving the
 * plan lives in the runtime-managed system prompt.
 *
 * Returns `''` when the plan is absent or carries nothing substantive
 * (no intent, no description, no step with a `perform` or an `expect`)
 * — a plan-less or older test then gets no section at all and the
 * healer runs exactly as before. The section never claims to be
 * exhaustive: it is additive context.
 */
export function renderHealPlanSection(plan: HealPlanContext | undefined): string {
  if (!plan) return ''

  const steps = (plan.mcpSteps ?? []).filter(
    s => (s.perform && s.perform.trim()) || (Array.isArray(s.expect) && s.expect.length > 0),
  )
  const hasIntent = !!plan.intent
  const hasDescription = !!plan.description?.trim()
  // Nothing substantive to show — omit the section entirely.
  if (!hasIntent && !hasDescription && steps.length === 0) return ''

  let section = `

## Test Plan (ground-truth intent)
The planner's specification of what this test was designed to do and verify.`

  if (hasIntent) {
    section += `

**Intent:** ${plan.intent}`
  }
  if (hasDescription) {
    section += `

**Description:** ${plan.description!.trim()}`
  }
  if (steps.length > 0) {
    section += `

**Planned steps:**
`
    steps.forEach((step, i) => {
      const action = step.perform?.trim() || '(assertion only)'
      // `normalizeExpect` coerces any older /
      // partially-migrated bare-string expects to freeform clauses and
      // drops malformed ones, so `renderAssertion` only ever sees a
      // valid typed clause — a migrated freeform renders to its text.
      const expectArr = normalizeExpect(step.expect)
      const expects =
        expectArr.length > 0
          ? ` → Expect: ${expectArr.map(renderPlanCheck).join('; ')}`
          : ''
      section += `${i + 1}. ${action}${expects}\n`
    })
    section = section.trimEnd()
  }

  return section
}

/** What a heal of a test made from a team's own must leave as it is. The
 * edit tool holds it to this (`healCheckProblems`). */
function renderTeamChecksSection(checks: ReadonlyArray<{ title: string; code?: string; sometimes?: boolean }>): string {
  return `

## The checks of the team's own test
${KEPT_CHECKS_RULE} Each check below is a \`test.step\` in the script, titled with these words, around its assertion. Leave each one's title, matcher, \`not\` and expected value as they are, and add no other check. Never put one under a condition, after a \`return\` or in a loop that may go over nothing, catch its failure, or make it soft. You may add an \`await\` it lacks, change how its element is found, wait first, or change the actions. A pattern in the team's code, shown under its check, stays in what the script looks for.

${checks.map(c => `- ${c.title}${c.sometimes ? "\n  The team's runs only sometimes." : ''}${c.code === undefined ? '' : `\n  \`\`\`typescript\n  ${c.code.replace(/\n/g, '\n  ')}\n  \`\`\``}`).join('\n')}`
}

/** Code the script starts and doesn't wait for. */
function renderUnawaitedSection(code: readonly string[]): string {
  return `

## Not waited for
The script starts the code below and doesn't wait for it, so it can fail at some other step, or not at all, and the failure above may be one of these. Write \`await\` before each first.

${code.map(c => `- \`${c}\``).join('\n')}`
}

/** The failing line and selector lines of a failure, each when known. */
function renderFailedAt(failure: HealerPromptContext['failure']): string {
  return (failure.failedLine ? `
**Failed Line:** ${failure.failedLine}` : '')
    + (failure.failedSelector ? `
**Failed Selector:** ${failure.failedSelector}` : '')
}

/**
 * The opening of a cleanup repair's user prompt, in place of "Fix this
 * failing Playwright test". The test passed (or, on a retry, an earlier
 * edit to its cleanup made it fail), but its cleanup couldn't confirm it
 * removed what it created. It names each record and why, in plain words
 * from the fixed reasons, says what the healer may change (the edit tool
 * enforces it), and gives the lookup rules the generator writes by
 * (`CLEANUP_LOOKUP_RULES`), so the repair is written to the same rules.
 */
function renderCleanupRepairOpening(ctx: HealerPromptContext): string {
  const repair = ctx.failure.cleanup
  const records = (repair?.unconfirmed ?? [])
    .map(u => `- "${u.record}": ${CLEANUP_REASON_WORDS[u.reason] ?? CLEANUP_REASON_WORDS.error}`)
    .join('\n')
  const lead = repair?.testFailed
    ? 'This test\'s cleanup couldn\'t confirm it removed what the test created'
    : 'This test passed, but its cleanup couldn\'t confirm it removed what the test created'
  return `Fix the cleanup of this Playwright test. ${lead}:
${records || '- (no record names were kept)'}

## Application
${ctx.appName}

## Cleanup Repair
**File:** ${ctx.failure.file}
**Test script:** ${ctx.failure.testName}${repair?.testFailed ? `
**An earlier change to the cleanup made the test fail:**
${quoteOutsideText('error from the run', ctx.failure.error)}${renderFailedAt(ctx.failure)}
That change was undone, so the script is back as it was saved.` : ''}

You may change only two things: the function inside the \`test.afterEach\` cleanup, and the name passed to \`noteCreateAttempt(...)\`. The edit tool refuses any other change, so leave every test step and assertion as it is.
- If the name noted isn't the name the test typed, fix the name passed to \`noteCreateAttempt\`. Pass it a name such as \`data.firstName\`, a quoted string, or a template that only puts such names into its text; the edit tool refuses anything else.
- Don't use \`noteRemoved\` in the cleanup: it would mark a record removed without removing it, and the edit tool refuses it.
- Otherwise fix the lookup, written to the rules below. Find the record with the page, the search and the locators the test itself uses, not the ones in the example.

## Writing the cleanup lookup
${CLEANUP_LOOKUP_RULES}`
}

/**
 * Build the user prompt for the healer agent.
 */
export function buildHealerUserPrompt(ctx: HealerPromptContext): string {
  const cleanupRepair = ctx.failure.kind === 'cleanup'
  let prompt = cleanupRepair
    ? renderCleanupRepairOpening(ctx)
    : `Fix this failing Playwright test:

## Application
${ctx.appName}

## Failure Details
**File:** ${ctx.failure.file}
**Test script:** ${ctx.failure.testName}
**Error:**
${quoteOutsideText('error from the run', ctx.failure.error)}`

  // A cleanup repair's opening places these itself, under the failure it
  // names, ahead of the rules it ends with.
  if (!cleanupRepair) prompt += renderFailedAt(ctx.failure)

  prompt += `

## Current Script Code
\`\`\`javascript
${ctx.scriptCode}
\`\`\``

  // The test's plan as ground-truth intent. Placed right
  // after the script so the healer reads "what it should do" before
  // "what previous runs learned" / framework hints. `renderHealPlanSection`
  // returns '' when the plan is absent or empty, so a plan-less or
  // older test contributes nothing here.
  prompt += renderHealPlanSection(ctx.plan)
  if (ctx.teamChecks) prompt += renderTeamChecksSection(ctx.teamChecks)
  if (ctx.teamCode) prompt += healTeamCodeSection(ctx.teamCode)
  if (ctx.unawaitedCode?.length) prompt += renderUnawaitedSection(ctx.unawaitedCode)

  // The action sequence immediately before the failure, rendered
  // right before Error Context so the healer reads cause-sequence →
  // failing-symptom in order. The recorded failing line is where the
  // error surfaced; the fix is often an earlier action that left the page
  // in the wrong state. Omitted when absent/empty (trace missing, test
  // unmatched, or the knob off) — the prompt is then unchanged from before.
  if (ctx.traceNeighborhood && ctx.traceNeighborhood.length > 0) {
    // The rule about landed addresses shows only when a goto line carries
    // one, so it sits here with that evidence rather than in the system
    // prompt. That also reaches installs whose system prompt was saved
    // before this rule existed.
    const landedRule = ctx.traceNeighborhood.some(a => a.landedUrl)
      ? `\n\nA \`goto\` line that ends in "→ loaded <address>" shows the page that actually opened. When a plan step names a URL and the \`goto\` for that step loaded a different page, fix that \`goto\` first, before anything after it. A \`goto\` with no matching plan step is evidence only.`
      : ''
    prompt += `

## Trace neighborhood (the ${ctx.traceNeighborhood.length} actions before the failure)
The steps the test ran right before it failed, oldest to newest. A failure often originates HERE — an earlier action that left the page in the wrong state — not at the line the error names. Before editing the failing line, check whether the real fix belongs to one of these earlier steps.${landedRule}

${renderTraceNeighborhoodBlock(ctx.traceNeighborhood, false)}`
  }

  // The keys the shared parameterization rule tells the healer
  // to prefer over a literal. Names only, no seed values (see the
  // `dataFieldKeys` doc-comment). Omitted entirely when the test has no
  // planned fields, so a non-data-driven test's prompt is unchanged.
  if (ctx.dataFieldKeys && ctx.dataFieldKeys.length > 0) {
    prompt += `

## This test's Test Data fields
The values below are already available in the test as \`data.<key>\` — the single \`readData(...)\` call at the top of the file provides them. When a fix needs a value, reach for one of these instead of a literal you saw on the page.

${ctx.dataFieldKeys
  .map(f => (f.isFile
    ? `- \`data.${f.key}.path\` — a file to upload; pass it to \`setInputFiles(...)\`. It is a file path, NOT a value to type.`
    : `- \`data.${f.key}\``))
  .join('\n')}`
  }

  const hasPrerequisites = !!ctx.prerequisites && ctx.prerequisites.length > 0
  if (hasPrerequisites) {
    prompt += `

## Prerequisite tests
These tests run before this one and make the data it works with, oldest first:
${ctx.prerequisites!.map(p => `- "${p.name}" (provides \`${p.label}\`)`).join('\n')}

If the failure shows that data one of them should have made or handed on is missing, nothing in this script is wrong. Do not edit it, and do not edit their scripts: you can only edit this test's own script. Call \`done\` with \`fixed: false\` and name that prerequisite test in \`reason\`.`
  }

  if (ctx.errorContext) {
    prompt += `

## Error Context (Playwright diagnostic)
Playwright's full diagnostic: call log (locator resolution details) and the page
snapshot (accessibility tree at the moment of failure). Use the snapshot to:
- Distinguish "element not found" from "element found but hidden" (look for "N × locator resolved to <element>" in the call log)
- Find replacement locators by role + name from elements that actually exist
- Confirm the structural model (rows vs cards, list vs grid) before picking a collection selector

${quoteOutsideText('Playwright diagnostic', ctx.errorContext)}`
  }

  if (ctx.hints && ctx.hints.length > 0) {
    prompt += `

## Known Patterns (from previous runs)
These rules were learned from prior fixes on this app. Apply them if relevant:
`
    // Outside text, quoted whole in the format the shared rule names.
    const lines = ctx.hints.map(l =>
      `- **[${l.category}]** ${l.description}`
        + (l.antipattern ? ` _(avoid: ${l.antipattern})_` : '')
        + (l.selector ? ` → use \`${l.selector}\`` : ''))
    prompt += quoteOutsideText('hints from previous runs', lines.join('\n')) + '\n'
  }

  const frameworkSection = getFrameworkRules(ctx.framework)
  if (frameworkSection) prompt += frameworkSection

  if (cleanupRepair) {
    prompt += `

Fix the cleanup, then call \`done\`. The fix counts only when the test runs again, passes, and its cleanup confirms it removed every record it noted. If the script doesn't show why the lookup misses the record, call \`done\` with \`fixed: false\` and say why in \`reason\`. An honest decline is more useful than a guessed fix.`
    return prompt
  }

  prompt += `

Follow the workflow from your system prompt: classify every issue across categories (a)–(g), apply all fixable categories in this invocation, run the pre-done checklist, then call \`done\`. Valid \`fixed: false\` paths:
- **(d)** locator with no snapshot match — name the locator in \`reason\`.
- **Timing-shaped failure** (workflow step 5) — recommend the operator raise "Pause between test steps" or "Time limit per test" in the run settings.
- **Real app blocker** (modal trapping pointer events, detached element, dialog won't dismiss) — describe the blocker so it can be triaged.${hasPrerequisites ? `
- **Missing data from a prerequisite test** — name the prerequisite test in \`reason\`.` : ''}

Do not guess on these — an honest decline is more useful than a fabricated fix.`

  return prompt
}

/**
 * Parse failure info from Playwright results.json.
 */
export interface ParsedFailure {
  file: string
  testName: string
  error: string
  failedLine?: number
  failedSelector?: string
}

export function parseFailureFromResult(result: {
  file?: string
  title?: string
  errors?: Array<{ message?: string }>
}): ParsedFailure | null {
  if (!result.file || !result.errors?.length) {
    return null
  }

  const errorMsg = result.errors[0]?.message || ''

  // Extract line number from stack trace
  let failedLine: number | undefined
  const lineMatch = errorMsg.match(/:(\d+):\d+\s*$/)
  if (lineMatch) {
    failedLine = parseInt(lineMatch[1])
  }

  // Extract selector from error message
  let failedSelector: string | undefined
  const selectorMatch = errorMsg.match(/waiting for (get\w+\([^)]+\)|locator\([^)]+\))/)
  if (selectorMatch) {
    failedSelector = selectorMatch[1]
  }

  return {
    file: result.file,
    testName: result.title || 'Unknown test',
    error: errorMsg,
    failedLine,
    failedSelector,
  }
}
