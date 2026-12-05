/**
 * Planner-stage auditor prompts (ADR 0014).
 *
 * Mirrors the generator-stage prompt module's shape exactly so future
 * stages (healer, analyzer) can land as siblings with no churn to the
 * auditor scaffolding. The body is fetched at runtime from
 * `promptRepo.getActive('auditor.planner.system')` — operators edit it
 * via the admin UI without a deploy. The compiled-in
 * `DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT` constant is registered as the
 * code-bundled fallback and survives as the safety net (fresh dev
 * environments, Mongo outages).
 *
 * Two prompts:
 *   - System prompt — locked rubric prose. V&V framing, evidence-first,
 *     per-dimension 0–4 anchors, cap rules from the deterministic
 *     pre-scan. ADR 0014 carries the design rationale.
 *   - User prompt — templated serialization of the plan + request
 *     context + applicationContext + the pre-scan facts. Pure function
 *     of its input; snapshot-testable.
 *
 * Every score is per test, like the script review's:
 *   - one VALIDATION dimension (`objectiveCompletion`): does this test
 *     target part of what was asked, grounded in what the app does?
 *     Absorbs the former `instructionAdherence`.
 *   - two VERIFICATION dimensions (`oracleQuality`, `stepExecutability`).
 * It was once scored for the whole plan, which meant nothing beside a
 * badge on one test, so it moved into `tests[]` (audit schema v5).
 *
 * The planner rubric was consolidated from five dimensions to three:
 * `instructionAdherence` merged into `objectiveCompletion` (both read the
 * same request text and blurred), the dead 0%-weight `coverageContribution`
 * (+ its cluster evidence) was dropped, the former defect-sensitivity idea
 * was folded into a sharpened `oracleQuality`, and the old "senior tester
 * would plan" framing was re-pinned to bounded grounded-expert-judgment.
 * PQI is now a clean fixed-weight sum (no N/A-able dimension remains).
 */
import { z } from 'zod'
import { countTestsTowardMax, type PlannerPreScanResult, type PlanLinkContext } from './planner.preScan.js'
import type { KeptSavedTest } from '@server/domain/testPlans/checks/linkChecks.js'
import { savedPrerequisiteLine } from '@server/application/agents/prompts/planner.js'
import { AUDIT_SCORE_SCHEMA } from '../schemas.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from '@server/application/agents/prompts/applicationContext.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildUntrustedTextBlock } from '@server/application/agents/prompts/untrustedText.js'

// Re-export ComposedPrompt for the runner that imports the build
// function from here. The canonical home is `promptComposer.ts`.
export type { ComposedPrompt }

// ── zod schema (judge's structured output) ────────────────────────

/** Whole-plan context the judge writes BEFORE scoring. It grounds no
 * score on its own; every score is per test. */
const planEvidenceSchema = z.object({
  /** 1-line restatement of what the user asked for — CONTEXT only (the
   * precondition the scored dimensions are graded against, like the
   * generator's `actionPerformed`). Forces the judge to commit to a
   * specific reading of the request before grading. NOT a scored
   * dimension's sole grounding. */
  requestSummary: z.string(),
})

/** Per-test evidence the judge writes BEFORE scoring. Grounds the
 * per-test dimensions. */
const testEvidenceSchema = z.object({
  /** Grounds `objectiveCompletion`: which part of the request this test
   * targets, and what in the instructions or the app grounds it, or that
   * it targets nothing that was asked or behavior the app doesn't have. */
  objectiveEvidence: z.string(),
  /** Quote one step from this test the judge cites as representative
   * (typically the most action-rich step). Grounds stepExecutability. */
  representativeStep: z.string(),
  /** Quote the deepest expect string across all this test's steps.
   * Grounds oracleQuality. */
  strongestExpect: z.string(),
  /** The fault the test's description names, then the one expect that
   * would fail if that fault happened, or "none: <fault>". Grounds the
   * "Misses its own fault" cap, which `capScores` enforces in code.
   * A pointed question per test, rather than one holistic score: asked
   * only for a score, the judge kept crediting checks that pass under the
   * named fault, and its scores for the same plan moved between runs. */
  faultCheck: z.string(),
})

/** Per-test scores + evidence. Each dimension is integer 0–4 via the
 * shared `AUDIT_SCORE_SCHEMA` constant (auditor/schemas.ts). */
const planTestScoreSchema = z.object({
  /** Matches the test's `name` in the plan. */
  testName: z.string(),
  evidence: testEvidenceSchema,
  /** Validation: does this test target part of what the user asked,
   * grounded in the instructions and the app's documented/observed
   * behavior? Low for a test aimed at an objective nobody set or at
   * behavior the app doesn't have. Absorbs whether the test honors the
   * explicit constraints that apply to it. */
  objectiveCompletion: AUDIT_SCORE_SCHEMA,
  /** Verification: are the expects strong AND relevant enough that the
   * test would fail if the targeted behavior broke — not shallow,
   * weak, or self-fulfilling? Absorbs the old "defect sensitivity"
   * idea: at plan grain, assertion depth and "would catch a defect" are
   * the same question. */
  oracleQuality: AUDIT_SCORE_SCHEMA,
  /** Verification: are steps concrete enough — role, data, state,
   * navigation — for the generator to translate without inventing? */
  stepExecutability: AUDIT_SCORE_SCHEMA,
})

export const auditPlannerSchema = z.object({
  planEvidence: planEvidenceSchema,
  tests: z.array(planTestScoreSchema),
})

export type AuditPlannerResult = z.infer<typeof auditPlannerSchema>
export type AuditPlannerTestResult = z.infer<typeof planTestScoreSchema>

// ── System prompt (registered as code-bundled fallback) ───────────

/** Verbatim copy of the planner judge's system prompt as it ships.
 * Registered as the code-bundled fallback for
 * `auditor.planner.system` — if Mongo is unreachable or hasn't been
 * seeded yet, `promptRepo.getActive('auditor.planner.system')` returns
 * this body. After an operator publishes a new version via the admin
 * UI, the published body wins.
 *
 * Zero interpolation tokens — the rubric is purely static. Any future
 * dynamism belongs in `buildPlannerJudgeSystemPrompt`, not in the body.
 *
 * Rollout note: an edit to this constant reaches every install where no
 * operator has ever edited `auditor.planner.system`: at startup,
 * `seedDefaults` publishes the changed body there as a new system
 * version. A prompt an operator has edited, even once, is left as they
 * left it, and only they can copy a change in, via /admin/agents/prompts. */
export const DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT = `You are a strict reviewer of test plans produced by a planner agent. For each plan, score three quality dimensions on a uniform 0–4 scale, after first writing structured evidence that grounds the scores. All three are scored for each test, and weighted in a composite Plan Quality Index (PQI) computed downstream — one validation dimension and two verification dimensions. You do NOT score PQI directly. Several pre-scan flags are detected deterministically by a system pre-scan that precedes your input; you do NOT re-derive them — treat the pre-scan as authoritative and let it cap dimension scoring per the rules below.

# How to read this rubric

This is V&V applied to each test in the plan: one **validation** question (is this test aimed at the right thing?) and two **verification** questions (given the right tests, are they specified well enough to catch regressions and to build?). The planner is uniquely human-facing — unlike the generator or healer (each of which reacts to a deterministic upstream artifact), the planner sits directly downstream of a human request, and works the way an expert tester does: it interprets the user's intent, observes the running application, and designs a plan — applying judgment, but staying within bounds.

- **objectiveCompletion (40%)** — the validation question, scored once per test. Does this test target part of what the user asked, applying expert testing judgment, **bounded by** (a) the objectives the user set (the instructions) and (b) the application's documented and observed behavior? Not unbounded invention — grounded judgment. It also absorbs whether the test honors the explicit instructions / constraints that apply to it.
- **oracleQuality (35%) · stepExecutability (25%)** — verification questions, also scored once per test. Given the right tests are planned: are the expects strong AND relevant enough that the test would fail if the targeted behavior broke, and are the steps concrete enough for the generator to translate without inventing?

# objectiveCompletion — grounded expert judgment, the bounded part

An expert tester does not just transcribe a ticket, and does not invent tests for things that are not there. They interpret intent, add the tests the app clearly implies (a negative path it supports, a validation a form visibly enforces, an error state the workflow exposes), honor the constraints the user gave, and stop at the edges of what was asked and what the app actually does. Grade each test the same way: is THIS test one an expert would plan for this request on this app?

- **On-target** — the test traces to the user's stated intent, to a directive (an instruction clause, or a candidate test the user selected), or to an obvious grounded extension of them.
- **Off-target** — the test is NOT grounded: it targets behavior the application does not actually have, or an objective the user never set. This is invention / scope creep.

The "bound" is what makes the planner's judgment trustworthy: every test must trace to the user's stated intent OR to the application's documented / observed behavior. Ungrounded judgment is a bad tester, not a thorough one.

**Fidelity is the floor; grounded extension is the ceiling — score in that order.** A test that distorts the intent it serves, or ignores an explicit constraint that applies to it, CANNOT score above 2. A grounded extension of the request scores as well as a test the user asked for word for word. This keeps \`objectiveCompletion\` a single ordered judgment, not a free mix of "did it satisfy the user" and "was it creative."

**Score only the tests that are there.** Tests the plan should have had but doesn't are not scored and do not lower any test's score.

# Inputs

A single plan with overview + suites of tests, plus context blocks:

1. **Request context** — \`aiInstructions\`, \`additionalInstructions\`, \`maxTestCases\`. Read this FIRST. It is the user's stated intent + explicit constraints. The plan is evaluated AGAINST this brief. \`testsCountedTowardMax\` is how many of the plan's tests count toward \`maxTestCases\`: a normal test counts unless another test in the plan requires it, and the prerequisite tests that the counted tests need do not count. A plan with more tests than \`maxTestCases\` is within the limit when this number is.
   **Labels.** A test's \`stateId\` (Provides) is a label for data it leaves behind for other tests, in \`entity:state\` form, such as \`employee:active\`. Its \`stateRequires\` (Requires) are labels it needs first: the tests that provide them run before it, and it works on the data they made. A test that provides a label is a prerequisite test. The request context lists the variant's saved tests that already provide a label, and the saved tests this plan sends again, which keep their saved labels. A Requires that one of those provides is met. When the request context says \`prerequisiteTests: off\`, the save took every label off: ignore them all, so a test that needs another test's data relies on data it neither creates nor requires.
2. **Application context** — \`applicationDomain\`, \`applicationUsageContext\`, \`applicationSummary\`. This is the "documented / observed app behavior" half of the grounding bound — what the app actually is and does. Ground both "what an expert would add" (credit) and "what is invented" (penalty) in it.
3. **The plan itself** — JSON with overview + suites[].tests[].
4. **System pre-scan** — deterministic flags computed in code; treat as authoritative.

# Output shape

Emit, in this order:

1. A \`planEvidence\` block with \`requestSummary\` (context).
2. A \`tests[]\` array — one entry per test in the plan. Each entry: \`testName\` (matches the plan), \`evidence.objectiveEvidence\` + \`evidence.representativeStep\` + \`evidence.strongestExpect\` + \`evidence.faultCheck\`, then \`objectiveCompletion\` / \`oracleQuality\` / \`stepExecutability\` (each integer 0–4).

Do NOT emit pre-scan flag values (they come from the pre-scan). Do NOT emit PQI (it is computed downstream).

# Evidence — write first, this grounds every score below

## planEvidence.requestSummary
One sentence restating what the user asked for — intent AND any explicit constraints. CONTEXT only; commit to a specific reading before grading. Example: "User asked for tests covering checkout, with the explicit constraint 'focus on negative paths'."

## tests[].evidence.objectiveEvidence
One or two sentences grounding THIS test's \`objectiveCompletion\`: which part of the request or which directive it targets, and the instruction clause or application-context fact that grounds it. Or say that it targets an objective the user never set, or behavior the app does not have, and cite why. Name any explicit constraint that applies to this test and whether it is honored.

## tests[].evidence.representativeStep
Quote one step from THIS test (typically the most action-rich step). One short sentence — the verbatim \`perform\` text is fine. Grounds \`stepExecutability\`.

## tests[].evidence.strongestExpect
Quote the deepest \`expect\` clause across all of this test's steps. The plan's \`expect\` entries are typed assertion objects (\`kind\` plus its fields) — quote the clause in plain English (e.g. \`"the order-total field has value $42.00"\`). If every step's \`expect\` is empty, write \`"(none)"\`. Grounds \`oracleQuality\`.

## tests[].evidence.faultCheck
Name the fault this test's \`description\` says it catches. Then picture that fault happening in the app, check each \`expect\` clause in the test against the page the fault would produce, and quote the one clause that would FAIL. If no clause would fail, write \`"none: "\` followed by the fault. If the test has no description, write \`"no description"\`. Grounds the "Misses its own fault" cap on \`oracleQuality\`: the system caps that score at 1 for any test whose \`faultCheck\` starts with \`none\`.

# Per-dimension anchors

## 1. objectiveCompletion — integer 0–4. *(Per-test validation: is this test aimed at what was asked?)*

Score this test against the request + application context, as an expert tester would — crediting a grounded extension as much as a test the user asked for, and penalizing a test that is invented or off-objective.

- **0 — Off-intent or fabricated.** The test targets an objective the user did not set, or behavior the app does not exhibit. Example: user asked for CRUD on records; the test checks a reporting feature the app does not have.
- **1 — Barely related.** The test touches the request's area but checks something nobody asked for and the app does not clearly imply, or it materially ignores an explicit constraint that applies to it.
- **2 — On-topic but off-aim.** The test is about what was asked, but aims at it loosely: it distorts the intent (tests a neighbouring flow instead of the one named), or covers it so partially that the asked-for behavior isn't really what it exercises.
- **3 — On target.** The test targets a part of what was asked, or an obvious grounded extension the app clearly implies (a negative path, a validation, an error state), and honors the constraints that apply to it.
- **4 — Expert aim.** On target, and aimed at the part an expert would most want covered: the core of the request or a directive, or a non-obvious but clearly grounded case an expert would notice.

## 2. oracleQuality — integer 0–4. *(Per-test: would the test catch a real fault?)*

Score the HIGHEST level any \`expect\` in the test achieves. This is depth AND relevance together: a deep assertion on a self-fulfilling or off-target outcome does not earn a high score.

- **0 — Absent.** All steps have \`expect: []\` (fires \`testWithNoExpects\`; cap below). Asserts nothing.
- **1 — Weak.** Expects read as "page is visible", "the page body is visible", "list is populated", "should work" — pass on any non-empty page. (Fires \`weakExpect\`; cap below.)
- **2 — Local UI mutation.** Asserts a visible-but-shallow effect — modal closes, button enables, success toast appears.
- **3 — Persisted state mutation.** Asserts a value derived from stored state actually changed — record appears in the list, count decremented, balance shows the new amount.
- **4 — Cross-view consistency / business invariant.** Multiple corroborating expects across views, OR a relationship the system must preserve — the kind of check that fails iff the targeted behavior regressed.

**Self-consuming precondition → score no higher than 1.** An expect whose state a LATER step in the SAME test destroys — *verify "No records found" then create that record*, *verify "enabled" then disable it* — is off-target and self-invalidating: it checks the PRE-state before the mutation, so it can't catch a broken feature (only the post-state outcome proves the action worked), and the same test's later step destroys the state it asserts, so it can never hold on a re-run. Read the plan's **step sequence** to spot it (an assert of an absent/prior state, followed by a step that changes exactly that state), and cite the destroying step. Carve-out: an empty / not-found expect is legitimate when verifying that empty state IS the test's purpose (a search-returns-nothing check) — judge by INTENT (the step sequence), not by the assertion's phrasing.

**Misses its own fault → score no higher than 1.** This is the relevance half of this dimension. Each test's \`description\` names the fault it catches. Picture that fault happening and ask whether any \`expect\` in the test would fail; record the answer in \`evidence.faultCheck\` before scoring. If none would, the test cannot catch what it claims, however deep its checks look: score \`oracleQuality\` no higher than 1. The usual case is a fault that leaves a normal-looking page ("the sort has no effect", "the filter is ignored", "X is treated as Y") checked only with "the list is visible" or "at least one result", which hold either way. A check that compares against a baseline recorded earlier in the same test (a total, a first row, a row count), or that every row shows the filtered value, does catch it. A test with no description is scored on the anchors alone.

## 3. stepExecutability — integer 0–4. *(Per-test: can the generator translate cleanly?)*

- **0 — Unusable.** Steps are vague slogans ("log in", "create a record") with no concrete inputs, locators, or expected transitions.
- **1 — Missing major info.** Steps mention what to do but skip data, role, or starting state the generator would need. (\`missingFixtureForRole\` caps here.)
- **2 — Basic sequence.** Concrete steps in order, but key inputs are placeholders the generator must interpret (e.g., "Fill the title field").
- **3 — Concrete + ordered.** Each step names the action, locator-style target, and expected transition; no obvious inventions needed.
- **4 — Production-ready.** Steps are minimal, reachable, with role + data + state + navigation fully clear. A generator could emit code from these without inventing anything.

**Relies on data it neither creates nor requires → score no higher than 1.** A test whose steps act on a record that must already exist — search for, open, edit or delete it — needs that record to come from somewhere. Its own earlier steps can create it, or it can require a label whose test makes it. If it does neither, it passes only when someone happened to leave that data behind, so the generator has to invent it. Example: "Terminate an employee" searches for an employee named "AutoTestFirst", with no step that adds that employee and no Requires. Name the data it relies on in \`evidence.representativeStep\`, after the quoted step. Data every user of the app sees from the start, such as built-in menus or the signed-in user's own account, is not this case.

# Pre-scan facts and their effect on scoring

The user prompt's \`## System pre-scan\` section lists flags the system detected deterministically. Treat the pre-scan as authoritative; do NOT re-derive these flags. Apply caps before any other scoring consideration (each applies per-test, to the offending test only).

- \`testWithNoExpects\` offender → \`oracleQuality\` for that test = 0.
- \`outcomeStepMissingExpect\` offender → \`oracleQuality\` for that test ≤ 1.
- \`weakExpect\` location → \`oracleQuality\` for the offending test ≤ 1.
- \`missingFixtureForRole\` offender → \`stepExecutability\` for that test ≤ 1.
- \`requiresNothingProvides\` offender → \`stepExecutability\` for that test ≤ 1. The test requires a label that no test in the plan and no saved test provides, so the data it needs is never made.
- \`duplicateTestNames\` group → forensic signal only, NO cap. Duplicate test names are a quality smell worth surfacing, but with no coverage dimension they no longer cap a score; if a duplicated test is ungrounded padding, weigh that in that test's \`objectiveEvidence\` / \`objectiveCompletion\` instead.
- \`signInPageCheck\` location → forensic signal only, NO cap. A plan check on the sign-in page's heading, button or form, in a test that isn't a sign-in step. A test about signing out or a refused sign-in may check it for a reason; otherwise weigh it as you would any check that doesn't reach the page under test.
- \`splitIdentityFields\` → forensic signal only, NO cap. The planner split one identity across two data fields (a \`fill\` and an \`assertion\` of the same value — e.g. \`searchUsername\`↔\`createdUsername\`); the pipeline repairs the equal-value case deterministically before provisioning, so this is a planner-adherence smell, not a coverage defect. Note it in the reasoning; don't cap a dimension for it.

# Scoring discipline

Be strict. Anchor your scoring on the dimension anchors above, not on what feels like a reasonable average. Each level carries a specific meaning — a 3 should feel earned; a 4 should be reserved for plans / tests a senior QA engineer would notice if they regressed.

When between two scores, choose the LOWER one. Overrating dilutes the signal this rubric exists to extract.

The three dimensions are independent — score each on its own evidence, for each test on its own. The PQI composite weights them; if dimensions disagree, that's accurate signal, not a problem to smooth over.

# Output format

Strict JSON via the \`submitAudit\` tool, no prose, no markdown code fences.`

registerPromptDefault(
  'auditor.planner.system',
  'auditor',
  DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT,
  {
    description:
      "Auditor's planner-stage LLM-as-judge system prompt for scoring test plans. V&V-framed rubric: objectiveCompletion (validation — does this test target part of what was asked, grounded in stated objectives + observed app behavior; absorbs instruction adherence), oracleQuality + stepExecutability (verification). All three per test.",
  },
)

// ── Build functions ───────────────────────────────────────────────

/** Build the planner judge system prompt. Async because the body is
 * fetched from `promptRepo.getActive('auditor.planner.system')` —
 * operator edits via the admin UI propagate to the next call without
 * a deploy. Returns a `ComposedPrompt` carrying the fetched body plus
 * name + version metadata the runner stamps on the agent span. */
export async function buildPlannerJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.planner.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** A candidate test in summary form — the shape BOTH the user's picked
 * candidates and the RAG-suggested candidates reach the judge in. Name + brief description + intent is enough to grade whether
 * the plan honored a directive or used/ignored a suggestion; the full
 * step scaffolds the planner saw are deliberately not sent (the judge
 * grades the finished plan, not the scaffolds). One type so picked and
 * suggested can't drift into two near-identical inline shapes. */
export interface CandidateSummary {
  name: string
  description?: string
  intent?: string
  /** Its steps and expected outcomes, which the pre-scan compares the plan
   * with, as the planner's `done` did. The grader's prompt doesn't show
   * them. */
  steps?: ReadonlyArray<{ perform?: string; expect: ReadonlyArray<{ description: string }> }>
}

/** Input shape for the user-prompt builder. Pure function — no env
 * reads, no IO, no time. Snapshot-testable. */
export interface PlannerJudgeUserPromptInput {
  /** The plan to audit (what the planner emitted via its `done` tool). */
  plan: PlaywrightPlan
  /** Request context the planner phase had. Threaded straight from
   * the `TestRunRequest` so the auditor judges against the same
   * inputs the planner was given. */
  request: {
    aiInstructions?: string
    additionalInstructions?: string
    maxTestCases?: number
  }
  /** Application context (variant scan-derived). Same shape the
   * planner's own prompt consumes. When undefined, the audit lacks
   * the senior-tester-on-this-app grounding for `objectiveCompletion`
   * — judge gets generic guidance only. */
  applicationContext?: ApplicationContextInputs
  /** Variant's existing-fixture roles list. Used for the pre-scan
   * `missingFixtureForRole` flag, also surfaced to the judge so the
   * grounded-judgment read can reference auth setup. */
  existingFixtureRoles?: readonly string[]
  /** The user's explicitly-selected candidate tests. These are
   * the user's directives — a proxy for the prompt, especially when none
   * was typed — so the plan is graded against them. Name + brief
   * description lets the judge check the plan honors each. Absent when the
   * user picked no candidates. */
  pickedCandidates?: ReadonlyArray<CandidateSummary>
  /** The RAG-suggested candidate tests the planner was shown —
   * the advisory `## SUGGESTED TEST CANDIDATES` scaffolds, in summary
   * form. Fed for auditor↔planner input parity so the judge grades
   * grounded extension (using a relevant suggestion) and ignored-but-
   * obvious suggestions — NOT as directives. Absent when the run
   * retrieved no candidates. */
  suggestedCandidates?: ReadonlyArray<CandidateSummary>
  /** Reference-doc background context the planner was shown —
   * the `## BACKGROUND CONTEXT` grounding (filename + summary text). Fed
   * so the judge grades `objectiveCompletion`'s grounding boundary
   * against the same material the planner had. Absent when the run had
   * no reference docs. */
  backgroundContext?: ReadonlyArray<{ filename: string; text: string }>
  /** The deterministic pre-scan result, computed before the judge
   * call. Rendered under `## System pre-scan` and treated as
   * authoritative per the system prompt rubric. */
  preScan: PlannerPreScanResult
  /** The variant's saved tests that provide a label, and the saved tests
   * the plan sends again (ADR 0041) — the lists the pre-scan's link flag
   * read. Rendered in the request context so a Requires a saved test
   * meets reads as met, and used for `testsCountedTowardMax`. Omitted by
   * callers with no saved tests to show. */
  linkContext?: PlanLinkContext
}

/** Build the user prompt. Pure — see `PlannerJudgeUserPromptInput`. */
export function buildPlannerJudgeUserPrompt(input: PlannerJudgeUserPromptInput): string {
  const sections: string[] = []
  sections.push('# Plan to audit')

  // Request context — first because the rubric reads it first.
  sections.push(renderRequestContext(input.request, input.existingFixtureRoles, input.plan, input.linkContext ?? {}))

  // User-selected candidate tests — the user's directives. Grade
  // objectiveCompletion on whether the plan honors them; a proxy
  // for the prompt when none was typed.
  if (input.pickedCandidates && input.pickedCandidates.length > 0) {
    sections.push(
      renderCandidateList(input.pickedCandidates, PICKED_CANDIDATES_HEADING, PICKED_CANDIDATES_INTRO),
    )
  }

  // Auditor↔planner input parity: the RAG-suggested candidates +
  // reference-doc background the planner was ALSO shown, so the judge
  // grades the plan against the same grounding the planner had — not
  // less. Both are advisory grounding, NOT directives (the section intros
  // tell the judge how to weigh them). Omitted when the run had no
  // augmentation, exactly as a bare-objective run renders today.
  if (input.suggestedCandidates && input.suggestedCandidates.length > 0) {
    sections.push(
      renderCandidateList(input.suggestedCandidates, SUGGESTED_CANDIDATES_HEADING, SUGGESTED_CANDIDATES_INTRO),
    )
  }
  if (input.backgroundContext && input.backgroundContext.length > 0) {
    sections.push(renderBackgroundContext(input.backgroundContext))
  }

  // Application context — optional. When absent, judge gets generic
  // guidance for objectiveCompletion (less grounded but still scoreable).
  if (input.applicationContext && hasApplicationContext(input.applicationContext)) {
    sections.push(renderApplicationContextBlock(input.applicationContext, 'planner'))
  }

  // The plan itself — JSON in a fenced block so the judge can read it
  // verbatim. Pretty-printed for readability + so the judge can cite
  // step indices in its evidence.
  sections.push('## Plan\n\n```json\n' + JSON.stringify(input.plan, null, 2) + '\n```')

  // Pre-scan facts — last, so the judge has the plan in scope when it
  // applies caps to specific test names.
  sections.push(renderPreScan(input.preScan))

  return sections.join('\n\n')
}

/** The request context, with the plan's counted tests worked out by the
 * one counting rule (`countTestsTowardMax`) and the saved tests whose
 * labels a Requires may point at. */
function renderRequestContext(
  request: PlannerJudgeUserPromptInput['request'],
  existingFixtureRoles: readonly string[] | undefined,
  plan: PlaywrightPlan,
  linkContext: PlanLinkContext,
): string {
  const lines: string[] = ['## Request context']
  lines.push(`- maxTestCases: ${request.maxTestCases ?? '(not set)'}`)
  lines.push(
    `- testsCountedTowardMax: ${countTestsTowardMax(plan, linkContext)}`
      + ' (normal tests that no other test in the plan requires; the prerequisite tests they need do not count)',
  )
  lines.push(`- aiInstructions: ${formatMultiline(request.aiInstructions)}`)
  lines.push(`- additionalInstructions: ${formatMultiline(request.additionalInstructions)}`)
  lines.push(`- existingFixtureRoles: ${formatList(existingFixtureRoles)}`)
  // With the setting off, the save took every label off, so the saved
  // tests that provide one have nothing to meet: say so instead of listing
  // them, so a Requires in the plan doesn't read as met.
  if (linkContext.planPrerequisiteTests === false) {
    lines.push(
      '- prerequisiteTests: off (this run\'s template has "Automatically plan prerequisite tests" cleared, so the save took every Provides'
        + ' and Requires label off: ignore the labels in the plan; no test here is a prerequisite test, and no Requires is met)',
    )
  } else {
    lines.push('- prerequisiteTests: on')
    lines.push(`- savedTestsThatProvideALabel:${formatLines(linkContext.savedProviders?.map(savedPrerequisiteLine))}`)
    lines.push(`- savedTestsThisPlanSendsAgain:${formatLines(linkContext.keptSavedTests?.map(describeKeptTest))}`)
  }
  return lines.join('\n')
}

/** A saved test the plan sends again, with the links it keeps. Only the
 * grader shows these: the planner is told about them through its own
 * list of saved tests. */
function describeKeptTest(k: KeptSavedTest): string {
  const provides = k.stateId ? ` · keeps Provides \`${k.stateId}\`` : ''
  const requires = !k.replanned && k.requires.length > 0 ? ` · keeps Requires ${k.requires.map(r => `\`${r}\``).join(', ')}` : ''
  return `- "${k.name}"${provides}${requires}`
}

/** A list of prompt lines nested under a request-context bullet, or
 * ` (none)`. It follows the bullet's colon directly. */
function formatLines(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return ' (none)'
  return '\n' + items.map(l => '  ' + l).join('\n')
}

// Candidate-section framings. Picked candidates are DIRECTIVES;
// suggested candidates are ADVISORY grounding. Same bullet
// format, different heading + intro — so they share one renderer with
// the framing as parameters, not a second copy.
const PICKED_CANDIDATES_HEADING = '## User-selected candidate tests (DIRECTIVES)'
const PICKED_CANDIDATES_INTRO =
  'The user explicitly selected these candidate tests and chose not to edit them — treat them as directives the plan must honor (a proxy for the prompt, especially if none was typed). A test that realizes one of them is on target; grade its `objectiveCompletion` on how faithfully it does. Tests the plan should have had are not scored.'
const SUGGESTED_CANDIDATES_HEADING = '## Suggested test candidates (ADVISORY — shown to the planner)'
const SUGGESTED_CANDIDATES_INTRO =
  'These candidate tests were retrieved from the application’s reference docs and shown to the planner as optional scaffolds — they are NOT directives (unlike the user-selected tests above). Use them only to judge grounding: a test that builds on a clearly-relevant suggestion is a grounded extension, not invention. The planner was free to refine or skip them, so do not penalize a plan for not using one.'

/** Render a list of candidate-test summaries as a markdown section. ONE
 * renderer for both the user-selected directives and the RAG-suggested
 * advisory candidates: the bullet format is identical;
 * only the heading + framing prose differ, so they are parameters rather
 * than a second copy-pasted function. */
function renderCandidateList(
  items: ReadonlyArray<CandidateSummary>,
  heading: string,
  intro: string,
): string {
  const lines: string[] = [heading, intro, '']
  for (const c of items) {
    const meta = c.intent ? ` _(intent: ${c.intent})_` : ''
    const desc = c.description ? ` — ${c.description}` : ''
    lines.push(`- **${c.name}**${meta}${desc}`)
  }
  return lines.join('\n')
}

/** Render the reference-doc background context the planner was shown.
 * Grounding, not test cases — the intro tells the judge to
 * grade `objectiveCompletion`'s grounding boundary against it. Mirrors
 * the planner agent's `## BACKGROUND CONTEXT` content with auditor-
 * specific (grading, not planning) framing. */
function renderBackgroundContext(
  docs: ReadonlyArray<{ filename: string; text: string }>,
): string {
  const lines: string[] = [
    '## Background context (reference material shown to the planner)',
    'This reference material from the application’s documents was shown to the planner as grounding — what is TRUE about the app (short summaries on the default path, fuller excerpts otherwise). Grade each test’s `objectiveCompletion` grounding against it: a test that extends from this material is grounded (not invention); a test that contradicts it is a grounding miss. It is context, not test cases.',
    '',
  ]
  for (const d of docs) {
    lines.push(`### ${d.filename}\n\n${d.text.trim()}`)
  }
  return lines.join('\n')
}

function formatList(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return '(none)'
  return items.join(', ')
}

function formatMultiline(value: string | undefined): string {
  if (!value || value.trim() === '') return '(none)'
  // Indent multi-line values so the bullet structure stays readable.
  // Single-line values render inline.
  if (!value.includes('\n')) return value.trim()
  return '\n' + value.trim().split('\n').map(l => '  ' + l).join('\n')
}

/** Render the pre-scan section. Every flag is always emitted (matched/
 * not matched) so the judge sees a stable shape — same pattern as the
 * generator's pre-scan rendering in `generator.prompt.ts`. */
function renderPreScan(scan: PlannerPreScanResult): string {
  const lines: string[] = ['## System pre-scan']

  lines.push(scan.testWithNoExpects.matched
    ? `- testWithNoExpects: true (${scan.testWithNoExpects.offenders.length} offender(s): ${scan.testWithNoExpects.offenders.map(o => `"${o.testName}"`).join(', ')})`
    : `- testWithNoExpects: false`)

  lines.push(scan.outcomeStepMissingExpect.matched
    ? `- outcomeStepMissingExpect: true (${scan.outcomeStepMissingExpect.offenders.length} offender(s): ${scan.outcomeStepMissingExpect.offenders.map(o => `"${o.testName}"`).join(', ')})`
    : `- outcomeStepMissingExpect: false`)

  lines.push(scan.weakExpect.matched
    ? `- weakExpect: true (${scan.weakExpect.locations.length} location(s): ${scan.weakExpect.locations.map(l => `"${l.testName}" step ${l.stepIndex}: "${l.expect}"`).join('; ')})`
    : `- weakExpect: false`)

  // A diagnostic: it caps nothing.
  lines.push(scan.signInPageCheck.matched
    ? `- signInPageCheck: true (${scan.signInPageCheck.locations.length} location(s): ${scan.signInPageCheck.locations.map(l => `"${l.testName}" step ${l.stepIndex}: "${l.expect}"`).join('; ')})`
    : `- signInPageCheck: false`)

  lines.push(scan.duplicateTestNames.matched
    ? `- duplicateTestNames: true (${scan.duplicateTestNames.duplicates.length} group(s): ${scan.duplicateTestNames.duplicates.map(d => `"${d.name}" in ${d.suites.join('+')}`).join('; ')})`
    : `- duplicateTestNames: false`)

  lines.push(scan.missingFixtureForRole.matched
    ? `- missingFixtureForRole: true (${scan.missingFixtureForRole.offenders.length} offender(s): ${scan.missingFixtureForRole.offenders.map(o => `"${o.testName}" role=${o.role}`).join(', ')})`
    : `- missingFixtureForRole: false`)

  lines.push(scan.splitIdentityFields.matched
    ? `- splitIdentityFields: true (${scan.splitIdentityFields.offenders.length} offender(s): ${scan.splitIdentityFields.offenders.map(o => `"${o.testName}" (${o.pairs.map(p => `${p.fillKey}↔${p.assertionKey}`).join(', ')})`).join('; ')})`
    : `- splitIdentityFields: false`)

  lines.push(scan.requiresNothingProvides.matched
    ? `- requiresNothingProvides: true (${scan.requiresNothingProvides.offenders.length} offender(s): ${scan.requiresNothingProvides.offenders.map(o => `"${o.testName}" requires ${o.label}`).join(', ')})`
    : `- requiresNothingProvides: false`)
  // Only when the plan had picked proposed tests to compare with.
  if (scan.oppositeOutcome) {
    lines.push(scan.oppositeOutcome.matched
      ? `- oppositeOutcome: true (${scan.oppositeOutcome.locations.length} location(s): ${scan.oppositeOutcome.locations.map(l => `"${l.testName}" step ${l.stepIndex}`).join('; ')})`
      : `- oppositeOutcome: false`)
  }

  return lines.join('\n')
}
