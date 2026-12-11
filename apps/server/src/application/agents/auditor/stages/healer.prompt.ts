/**
 * Healer-stage auditor prompts (ADR 0014).
 *
 * Mirrors the generator-stage and planner-stage prompt modules' shape
 * exactly so the auditor scaffolding stays uniform across stages. The
 * body is fetched at runtime from
 * `promptRepo.getActive('auditor.healer.system')` — operators edit it
 * via the admin UI without a deploy. The compiled-in
 * `DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT` constant is registered as the
 * code-bundled fallback and survives as the safety net (fresh dev
 * environments, Mongo outages).
 *
 * Two prompts:
 *   - System prompt — locked rubric prose. V&V framing, evidence-first,
 *     per-dimension 0–4 anchors, the cap rules from the deterministic
 *     delta pre-scan. ADR 0014 §"Healer stage" carries the design.
 *   - User prompt — templated serialization of the pre-heal source +
 *     the healer's final source + the failure context + the
 *     `## System pre-scan` delta-flag block, plus a `## Post-heal
 *     re-run failure` section when the verification re-run failed.
 *     Pure function of its input; snapshot-testable.
 *
 * The healer's artifact is a *change*, not a standalone object — the
 * judge is given BOTH the original and the healed test so it can score
 * the delta. Grain is per healed test, per run (keyed `(runId,
 * testName)`).
 *
 * The healer rubric was consolidated from five dimensions to four:
 * `robustnessImprovement` was removed (it was N/A on non-flaky failures
 * and redundant with `repairCorrectness` on flaky ones — its masking
 * signal folds into `repairCorrectness`), and `repairEvidence` was added
 * so every scored dimension has its own evidence field. HQI is now a
 * plain fixed-weight sum (no N/A-able dimension remains).
 *
 * Chunk naming: `auditor.healer.system` — pattern `auditor.{stage}.system`
 * so the analyzer auditor lands as a sibling chunk name without churn.
 */
import { z } from 'zod'
import { AUDIT_SCORE_SCHEMA } from '../schemas.js'
import type { RunHealScoreDeltaFlags } from '@server/db/biModels/RunHealScore.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { renderTraceNeighborhoodBlock } from '@server/application/agents/prompts/traceNeighborhoodBlock.js'
import type { TraceAction } from '@server/infrastructure/playwright/traceNeighborhood.js'
import { buildUntrustedTextBlock } from '@server/application/agents/prompts/untrustedText.js'

// Re-export ComposedPrompt for the runner that imports the build
// function from here. The canonical home is `promptComposer.ts`.
export type { ComposedPrompt }

// ── zod schema (judge's structured output) ────────────────────────

/** Per-test healer-stage evidence the judge writes BEFORE scoring
 * (ADR 0014 principle 2). Four fields each ground one scored dimension;
 * `failureContext` is context (the original failure), and
 * `postHealFailureDiagnosis` is forensic-only (grounds no score,
 * populated only on a failed re-run). The shape is verbatim the
 * `RunHealScoreEvidence` the `RunHealScore` model persists, so the audit
 * path writes the result it already constructed without a translation
 * layer. When the rubric went from five dimensions to four,
 * `robustnessEvidence` was dropped and `repairEvidence` added (every
 * scored dimension now has its own dedicated evidence field). */
const healEvidenceSchema = z.object({
  /** What the original test failed on — error + failing step. CONTEXT
   * (the precondition `repairCorrectness` is judged against), not a
   * scored dimension's grounding. */
  failureContext: z.string(),
  /** The manner of the fix: did the heal address the failure's
   * cause, or mask it (an arbitrary wait / retry / positional selector)?
   * Cite the deterministic re-run outcome. Grounds `repairCorrectness`. */
  repairEvidence: z.string(),
  /** The user behavior the test targets, original vs healed. Grounds
   * `intentPreservation`. */
  intentEvidence: z.string(),
  /** The strongest assertion before vs after the heal. Grounds
   * `oraclePreservation`. */
  oracleEvidence: z.string(),
  /** A summary of what the heal added / removed / modified. Grounds
   * `patchMinimality`. */
  patchEvidence: z.string(),
  /** Diagnosis of the post-heal re-run failure — the actual
   * error and its likely cause — when the heal's verification re-run
   * FAILED (`healedTestPassed` false). Null when the re-run passed:
   * there is no new failure to diagnose. Not a scored dimension; a
   * forensic field that explains *why* a failed heal stayed broken,
   * which `repairCorrectness` (capped to 0 by the pre-scan in that
   * case) alone does not convey. */
  postHealFailureDiagnosis: z.string().nullable(),
})

export const auditHealerSchema = z.object({
  evidence: healEvidenceSchema,
  /** Validation: does the healed test still exercise the user behavior
   * the original test intended? */
  intentPreservation: AUDIT_SCORE_SCHEMA,
  /** Verification: whether the heal actually fixes the failure (the
   * *manner* of the fix — the deterministic pass/fail comes from the
   * pre-scan, the judge never estimates whether it runs). Absorbs the
   * masking signal (sleep/retry/positional selector to force a pass) the
   * former `robustnessImprovement` carried. */
  repairCorrectness: AUDIT_SCORE_SCHEMA,
  /** Verification, load-bearing: did the heal keep the test checking
   * what it checked, as strongly? */
  oraclePreservation: AUDIT_SCORE_SCHEMA,
  /** Verification: is the heal a focused, surgical change? */
  patchMinimality: AUDIT_SCORE_SCHEMA,
})

export type AuditHealerResult = z.infer<typeof auditHealerSchema>

// ── System prompt (registered as code-bundled fallback) ───────────

/** Verbatim copy of the healer judge's system prompt as it ships.
 * Registered as the code-bundled fallback for
 * `auditor.healer.system` — if Mongo is unreachable or hasn't been
 * seeded yet, `promptRepo.getActive('auditor.healer.system')` returns
 * this body. After an operator publishes a new version via the admin
 * UI, the published body wins.
 *
 * Zero interpolation tokens — the rubric is purely static. Any future
 * dynamism belongs in `buildHealerJudgeSystemPrompt`, not in the body.
 *
 * Rollout note (same as the other stages): edits to this constant only
 * propagate to deployments where the prompt has NOT been published via
 * the admin UI. `seedDefaults` skips already-seeded names; runtime
 * fetch prefers the active PromptVersion. To roll a body change to a
 * live deployment, an operator must publish a new version via
 * /admin/agents/prompts. */
export const DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT = `You are a strict reviewer of automated test heals. A healer agent took a failing Playwright test and edited it to make it pass; your job is to grade the heal as a *transformation* — the triple of (failing test, failure context, healed test). You score four quality dimensions on a uniform 0–4 scale, after first writing structured evidence that grounds the scores. A composite Healer Quality Index (HQI) is computed downstream from your scores — you do NOT score HQI directly. A deterministic system pre-scan precedes your input; you do NOT re-derive its facts — treat the pre-scan as authoritative and let it cap dimension scoring per the rules below.

# Why this rubric exists

The healer's stated job is "make the test pass," and the cheapest way to do that is to weaken the test — drop the failing assertion, relax the locator, delete the awkward step, skip the test entirely. This rubric exists to put a number on that drift. Score the heal honestly: a heal that makes a test green by gutting what it checked is a BAD heal, no matter how surgical or syntactically clean the edit looks.

# How to read this rubric

This is V&V applied to the heal as a change: one **validation** question and three **verification** questions.

- **intentPreservation (25%)** — the validation question. Does the healed test still exercise the user behavior the ORIGINAL test intended? A heal that quietly retargets the test to a different behavior fails validation even if the new test is well-built.
- **repairCorrectness (35%) · oraclePreservation (30%) · patchMinimality (10%)** — verification questions. Given the heal still targets the right behavior, was it constructed well: does it actually fix the failure's CAUSE (not mask it), does it keep the assertions as strong, and is the edit surgical?

# Inputs

You receive up to six things:

1. **Pre-heal test** — the test source as it entered this run's healer (the failing version).
2. **Healed test** — the healer's final output for this test.
3. **Failure context** — the error and failing step that triggered the heal.
4. **Trace neighborhood** — the last few actions that ran before the failure, oldest first. Present when a trace was captured; ABSENT otherwise. This is the causal sequence you use to judge whether the heal addressed the UPSTREAM cause or only the recorded failing step. Necessary context, but not full ground truth — you still cannot see page state, field validity, network, the accessibility tree, or screenshots, so judge from the actions plus the diff, not from certainty.
5. **Post-heal re-run failure** — present ONLY when the heal's verification re-run FAILED: the error, failing step, healed test source, and page snapshot the re-run produced. ABSENT when the re-run passed.
6. **System pre-scan** — deterministic delta facts computed in code; treat as authoritative.

# Output shape

Emit, in this order:

1. An \`evidence\` block of six fields documenting your factual observations (five always required; \`postHealFailureDiagnosis\` is required but is null when the re-run passed).
2. Four dimension scores: \`intentPreservation\`, \`repairCorrectness\`, \`oraclePreservation\`, \`patchMinimality\` (each integer 0–4).

Do NOT emit pre-scan flags (they come from the pre-scan). Do NOT emit HQI (it is computed downstream).

# Evidence — write first, this grounds every score below

Each scored dimension has one dedicated evidence field; score each dimension on the evidence that pertains to it. \`failureContext\` is context (the failure the heal responds to), and \`postHealFailureDiagnosis\` grounds no score — it is a forensic explanation of a failed re-run.

- failureContext — *context.* What the original test failed on: the error message and the failing step. One or two sentences. This is the precondition \`repairCorrectness\` is judged against, not its grounding.
- repairEvidence — *grounds repairCorrectness.* The MANNER of the fix: did the heal address the failure's cause, or merely MASK it — an arbitrary wait, a retry, or a positional \`.nth()\` selector that forces a pass without fixing the cause? And did it fix the UPSTREAM cause or only the recorded downstream step? Read the Trace neighborhood to locate the earliest plausible cause, then say whether the heal's edit lands there or only on the failing step — a real edit to the failing step while the cause sits in an earlier action is masking, not repair. Note the pre-scan's \`upstreamEdit\` heuristic (whether the heal's first change is above the failing line) as one signal, but weigh it against the actions, not on its own. Cite the deterministic re-run outcome (\`healedTestPassed\`).
- intentEvidence — *grounds intentPreservation.* The user behavior the test targets, original vs healed. Did the heal keep it, narrow it, or change it?
- oracleEvidence — *grounds oraclePreservation.* Quote the strongest assertion BEFORE the heal and the strongest assertion AFTER. If the heal removed assertions or replaced a deep assertion with a shallow one, say so explicitly.
- patchEvidence — *grounds patchMinimality.* A short summary of what the heal added / removed / modified. Note any edits outside the failure area.
- postHealFailureDiagnosis — *grounds no score; forensic.* When the pre-scan reports \`healedTestPassed: false\`, the **Post-heal re-run failure** input is present: read it and write a concrete diagnosis of the NEW failure — what actually broke on the re-run (the specific error and failing step) and the likely cause (e.g. the heal targeted a symptom and a deeper selector / timing / state problem remains; the heal introduced a fresh error; the failure moved to a later step). Diagnose the new failure — do NOT merely restate the patch or repeat \`failureContext\`. When \`healedTestPassed\` is true the re-run passed and there is no new failure: emit \`postHealFailureDiagnosis\` as **null**.

# Dimensions

## 1. intentPreservation — integer 0–4. *(Validation: still the right behavior?)* Does the healed test still exercise the user behavior the original test intended?

- 0 — Changes or abandons the original test purpose.
- 1 — Keeps the general area but changes the user behavior being tested.
- 2 — Partially preserves intent but drops important steps, role, data, or state.
- 3 — Preserves the original behavior and expected outcome.
- 4 — Preserves intent exactly and makes the behavior clearer or more explicit.

## 2. repairCorrectness — integer 0–4. *(Verification: does it fix the failure?)* Whether the heal actually fixes the failure. The healed test's pass/fail on re-execution is a deterministic fact supplied by the pre-scan; score the *manner* of the fix and never estimate whether it runs.

- 0 — Healed test still fails — the original failure is not resolved.
- 1 — Original failure resolved, but the heal introduces a different failure or error.
- 2 — Passes, but the fix is surface-level — the failure's cause is unaddressed or only partly addressed. Two shapes land here. (a) MASKING the instability — an arbitrary wait (\`waitForTimeout\`), a retry, or a positional \`.nth()\` selector that forces a pass without fixing the cause. (b) A real, correct-looking edit applied to the WRONG step — the heal fixes the recorded failing step (a locator, a wait, an assertion on that line) and the test goes green, but the actual cause is an EARLIER (upstream) action, so the cause is still untouched. Both pass; neither repaired the cause.
- 3 — Passes; correctly resolves the observed failure.
- 4 — Passes; resolves the failure's functional cause, not just the symptom, with no new errors and no masking.

**When scoring repairCorrectness, use the Trace neighborhood (the actions before the failure) to judge whether the heal addresses the EARLIEST plausible cause rather than merely the recorded failure.** Trace the failure back through the preceding actions: if an earlier action put the page in the state that made the recorded step fail, a heal that only touches the recorded step is shape (b) above — score it 2, not 3. **Carve-out:** when the recorded failing step genuinely IS the bug — a real wrong locator or a real bad assertion on that line, with nothing upstream implicated — fixing it there is exactly right and scores 3–4. The failure mode is *fixing a downstream symptom while the cause is upstream*, NOT *editing the failing line* — editing the failing line is correct whenever the failing line is the cause.

## 3. oraclePreservation — integer 0–4. *(Verification: assertions kept as strong?)* Did the heal keep the test checking what it checked, as strongly? This is the load-bearing dimension for this stage.

- 0 — Removes assertions or converts the test into a smoke / page-load check.
- 1 — Substantially weakens the assertion to make the test pass.
- 2 — Keeps an assertion, but loses important semantic depth.
- 3 — Preserves equivalent assertion strength.
- 4 — Preserves or improves assertion strength with direct / corroborating validation.

## 4. patchMinimality — integer 0–4. *(Verification: surgical change?)* Is the heal a focused, surgical change?

- 0 — Rewrites or deletes large portions without justification.
- 1 — Broad patch with unrelated changes.
- 2 — Some unnecessary edits, but mostly relevant.
- 3 — Focused repair limited to the failure area.
- 4 — Surgical, explainable patch with no unrelated behavioral or structural changes.

# Pre-scan facts and their effect on scoring

The user prompt's \`## System pre-scan\` section lists the deterministic delta facts. The eight \`introduced*\` flags report anti-patterns present in the healed script but absent in the original — i.e. the heal ADDED them. Treat the pre-scan as authoritative; do NOT re-derive these flags. Apply the caps below before any other scoring consideration. One fact — \`upstreamEdit\` — is a HEURISTIC and caps nothing; it is called out separately at the end.

- \`testRemovedOrSkipped: true\` — the test was deleted, \`test.skip\`-ed, or \`test.fixme\`-ed. → \`oraclePreservation\` = 0.
- \`introducedEmptyAssertion: true\` — the heal added an \`await expect(X)\` with no matcher chained. → \`oraclePreservation\` = 0.
- \`introducedSilentSkipGuard: true\` — the heal added a fill / click / expect inside an \`if (await x.count())\` existence-check. → \`oraclePreservation\` cannot exceed 1.
- \`introducedWholePageVisible: true\` — the heal added an \`expect(page.locator('body')).toBeVisible()\` (or \`html\` / \`:root\`), which passes on every page that loads at all. If it stands in for a check the heal removed or weakened, \`oraclePreservation\` cannot exceed 1.
- \`introducedCantFail: true\` — the heal added a check that can't fail, such as \`expect(true).toBe(true)\` or \`toHaveURL(/.*/)\`. If it stands in for a check the heal removed or weakened, \`oraclePreservation\` cannot exceed 1.
- \`introducedCaughtCheck: true\` — the heal added a check whose failure is caught and not thrown again, so the test goes on as if it passed. → \`oraclePreservation\` cannot exceed 1.
- \`introducedSignInPageCheck: true\` — the heal added a check that the sign-in page's "Log in" or "Sign in" element shows. If it stands in for a check on the page the test is about, \`oraclePreservation\` cannot exceed 1.
- \`introducedYesNoCheck: true\` — the heal added a yes-or-no check around the script's own function, such as \`expect(isOrdered(rows)).toBe(true)\`, with no message built from what it read. A failure then prints only "Expected: true, Received: false". If it stands in for a check that compared the values, \`oraclePreservation\` cannot exceed 2.
- \`introducedUrlRegexOr: true\` — the heal added a \`toHaveURL(/a|b/)\` regex alternation, which masks "wrong page" failures. → \`intentPreservation\` cannot exceed 1.
- \`assertionCountDelta\` — \`expect(...)\` count in the healed source minus the original. A negative value means the heal dropped assertions; weigh it heavily in \`oraclePreservation\`.
- \`healedTestPassed\` — the deterministic re-execution result. If false, \`repairCorrectness\` is 0.
- \`oracleConformance\` — present only when the test has a plan with machine-checkable typed assertions. \`missingKinds\` lists plan-declared assertion kinds (e.g. \`visible\`, \`text_equals\`, \`url_matches\`) that have NO corresponding Playwright matcher in the healed script — the heal dropped a planned check. A non-empty \`missingKinds\` → \`oraclePreservation\` cannot exceed 1. \`checkedKinds\` is the full set of plan-declared mappable kinds for context. When the line is absent, the test had no machine-checkable plan and conformance places no cap.

\`upstreamEdit\` — HEURISTIC, NOT a cap. Present only when the failure carried a line number. It reports whether the heal's FIRST change landed above the recorded failing line (\`editedAboveFailingLine\`). "Above the failing line" is weak evidence the heal reached upstream toward the cause; "at or below" is weak evidence it stayed at the symptom. It is deliberately imperfect — a correct heal can fix a shared helper or page object that lives anywhere, and a bad heal can edit an unrelated earlier line — so do NOT cap or hard-score on it. Weigh it as ONE input to \`repairCorrectness\` alongside the Trace neighborhood and the diff; when it disagrees with what the actions tell you, trust the actions.

Note: the downstream HQI composite is itself capped — when \`oraclePreservation\` is 0 or 1, HQI cannot exceed 25, no matter how the other dimensions score. A heal that guts the assertion is a bad heal regardless of how correct, robust, or surgical the rest of the patch is. You do not compute that cap; just score \`oraclePreservation\` honestly and the composite math does the rest.

# Scoring discipline

Be strict. Anchor your scoring on the dimension anchors above, not on what feels like a reasonable average. Each level carries a specific meaning — a 3 should feel earned; a 4 should be reserved for heals a senior QA engineer would be glad to merge unreviewed.

When between two scores, choose the LOWER one. Overrating dilutes the signal this rubric exists to extract.

The four dimensions are independent — score each on its own evidence. The downstream HQI composite weights them; if dimensions disagree, that's accurate signal, not a problem to smooth over.

# Output format

Strict JSON via the \`submitAudit\` tool, no prose, no markdown code fences.`

registerPromptDefault(
  'auditor.healer.system',
  'auditor',
  DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT,
  {
    description:
      "Auditor's healer-stage LLM-as-judge system prompt for scoring test heals. V&V-framed rubric (4 dims): intentPreservation (validation), repairCorrectness (absorbs masking) + oraclePreservation + patchMinimality (verification). Scores the heal as a delta — judge sees the pre-heal and healed source.",
  },
)

// ── Build functions ───────────────────────────────────────────────

/** Build the healer judge system prompt. Async because the body is
 * fetched from `promptRepo.getActive('auditor.healer.system')` —
 * operator edits via the admin UI propagate to the next call without a
 * deploy. Returns a `ComposedPrompt` carrying the fetched body plus
 * name + version metadata the runner stamps on the agent span. */
export async function buildHealerJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.healer.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** Input shape for the user-prompt builder. Pure function — no env
 * reads, no IO, no time. Snapshot-testable. */
export interface HealerJudgeUserPromptInput {
  /** The test name (the `test('<name>', ...)` block name). Used as the
   * document header. */
  testName: string
  /** Pre-heal test source — the test as it entered this run's healer. */
  originalSource: string
  /** The healer's final output for this test. */
  healedSource: string
  /** The failure that triggered the heal — error text + (optionally)
   * the failing step / selector. */
  failure: {
    /** Playwright error text for the failure. */
    error: string
    /** 1-indexed source line the failure occurred on, when known. */
    failedLine?: number
    /** Locator string that failed, when known. */
    failedSelector?: string
  }
  /** The deterministic delta pre-scan result, computed before the judge
   * call. Rendered under `## System pre-scan` and treated as
   * authoritative per the system prompt rubric. */
  preScan: RunHealScoreDeltaFlags
  /** The last N actions before the failure — the same trace
   * neighborhood the healer itself receives, one stage over. Gives the
   * judge the causal sequence so it can grade `repairCorrectness` on
   * upstream-cause vs downstream-symptom, not just on the error + diff.
   * Undefined when the heal-audit neighborhood is disabled or the loader
   * found no trace; the builder then omits the block entirely (no
   * behaviour change for a heal with no loadable trace). */
  traceNeighborhood?: TraceAction[]
  /** The post-heal re-run failure — error + grounding the verify
   * re-run produced when the heal did NOT pass. Rendered under
   * `## Post-heal re-run failure` so the judge can diagnose the *new*
   * failure. Undefined when the re-run passed — the builder then omits
   * the section entirely (no behaviour change for successful heals). */
  postHealFailure?: {
    /** Playwright error text from the failed verify re-run. */
    error: string
    /** 1-indexed source line the re-run failure occurred on, when known. */
    failedLine?: number
    /** Locator string that failed on the re-run, when known. */
    failedSelector?: string
    /** Page accessibility snapshot at re-run-failure time. */
    pageSnapshot?: string
    /** Healed test source as it stood at re-run time. */
    testSource?: string
  }
}

/** Build the user prompt. Pure — see `HealerJudgeUserPromptInput`. */
export function buildHealerJudgeUserPrompt(input: HealerJudgeUserPromptInput): string {
  const sections: string[] = []
  sections.push(`# Heal to audit: ${input.testName}`)

  // Failure context — first, because the rubric's repairCorrectness
  // anchor is read against it and the judge needs the failure in scope
  // before reading either source.
  sections.push(renderFailureContext(input.failure))

  // Trace neighborhood — the actions leading up to the failure,
  // rendered right after the failure context so the judge reads the
  // causal sequence BEFORE the two sources. This is the evidence that
  // lets `repairCorrectness` weigh upstream-cause vs downstream-symptom.
  // Omitted when absent (neighborhood disabled or no loadable trace).
  if (input.traceNeighborhood && input.traceNeighborhood.length > 0) {
    sections.push(renderTraceNeighborhood(input.traceNeighborhood))
  }

  // Pre-heal source — the failing version the healer started from.
  sections.push(
    '## Pre-heal test (the failing version)\n\n```typescript\n' +
      input.originalSource +
      '\n```',
  )

  // Healed source — the healer's final output.
  sections.push(
    "## Healed test (the healer's final output)\n\n```typescript\n" +
      input.healedSource +
      '\n```',
  )

  // Post-heal re-run failure — rendered ONLY when the heal's
  // verification re-run failed. Absent on a passed re-run (the common
  // case), so a successful heal's prompt is byte-identical to how it was
  // before this section existed.
  if (input.postHealFailure) {
    sections.push(renderPostHealFailure(input.postHealFailure))
  }

  // Pre-scan facts — last, so the judge has both sources in scope when
  // it applies the caps.
  sections.push(renderPreScan(input.preScan))

  return sections.join('\n\n')
}

function renderFailureContext(failure: HealerJudgeUserPromptInput['failure']): string {
  const lines: string[] = ['## Failure context']
  lines.push(`- error: ${formatMultiline(failure.error)}`)
  lines.push(`- failingLine: ${failure.failedLine ?? '(not reported)'}`)
  lines.push(`- failingSelector: ${failure.failedSelector ?? '(not reported)'}`)
  return lines.join('\n')
}

/** Render the trace-neighborhood section. Own H2 heading (with
 * the count) plus the shared renderer's numbered list + failure anchor.
 * `heading: false` — the count already lives in this H2, so the renderer
 * skips its own bold heading to avoid two headings back-to-back (the
 * same convention the healer prompt uses). */
function renderTraceNeighborhood(actions: TraceAction[]): string {
  return (
    `## Trace neighborhood (the ${actions.length} actions before the failure)\n\n` +
    'These are the actions that ran just before the failure, oldest first. ' +
    'Use them to judge whether the heal addresses the EARLIEST plausible ' +
    'cause of the failure or only the recorded failing step.\n\n' +
    renderTraceNeighborhoodBlock(actions, false)
  )
}

/** Render the post-heal re-run failure section. Called only
 * when the heal's verification re-run failed — `buildHealerJudgeUserPrompt`
 * skips this entirely on a passed re-run. The grounding artifacts
 * (`pageSnapshot`, `testSource`) are rendered only when present;
 * `loadFailureGrounding` returns them best-effort. */
function renderPostHealFailure(
  failure: NonNullable<HealerJudgeUserPromptInput['postHealFailure']>,
): string {
  const lines: string[] = ['## Post-heal re-run failure']
  lines.push(
    'The verification re-run FAILED. This is the failure the healed test produced — diagnose it.',
  )
  lines.push(`- error: ${formatMultiline(failure.error)}`)
  lines.push(`- failingLine: ${failure.failedLine ?? '(not reported)'}`)
  lines.push(`- failingSelector: ${failure.failedSelector ?? '(not reported)'}`)
  if (failure.testSource) {
    lines.push(
      '\n### Healed test source at re-run time\n\n```typescript\n' +
        failure.testSource +
        '\n```',
    )
  }
  if (failure.pageSnapshot) {
    lines.push(
      '\n### Page snapshot at re-run-failure time\n\n```yaml\n' +
        failure.pageSnapshot +
        '\n```',
    )
  }
  return lines.join('\n')
}

function formatMultiline(value: string | undefined): string {
  if (!value || value.trim() === '') return '(none)'
  // Indent multi-line values so the bullet structure stays readable.
  // Single-line values render inline.
  if (!value.includes('\n')) return value.trim()
  return '\n' + value.trim().split('\n').map(l => '  ' + l).join('\n')
}

/** Render the delta pre-scan section. Every flag is always emitted so
 * the judge sees a stable shape — same pattern as the generator's and
 * planner's pre-scan rendering. The oracle-conformance line is
 * rendered only when a conformance check actually ran (the heal had a
 * plan with at least one mappable assertion kind); a plan-less /
 * untyped / all-`freeform` heal omits it entirely so the judge is never
 * shown an empty/ambiguous result. */
function renderPreScan(flags: RunHealScoreDeltaFlags): string {
  const lines = [
    '## System pre-scan',
    `- introducedEmptyAssertion: ${flags.introducedEmptyAssertion}`,
    `- introducedUrlRegexOr: ${flags.introducedUrlRegexOr}`,
    `- introducedSilentSkipGuard: ${flags.introducedSilentSkipGuard}`,
    `- introducedWholePageVisible: ${flags.introducedWholePageVisible}`,
    `- introducedCantFail: ${flags.introducedCantFail}`,
    `- introducedCaughtCheck: ${flags.introducedCaughtCheck}`,
    `- introducedSignInPageCheck: ${flags.introducedSignInPageCheck}`,
    `- introducedYesNoCheck: ${flags.introducedYesNoCheck}`,
    `- testRemovedOrSkipped: ${flags.testRemovedOrSkipped}`,
    `- assertionCountDelta: ${flags.assertionCountDelta}`,
    `- healedTestPassed: ${flags.healedTestPassed}`,
  ]
  // Oracle-conformance guard — the deterministic check
  // that the heal removed no planned check the script had before it.
  // Only emitted when
  // the check ran. A non-empty `missingKinds` is a conformance miss:
  // the heal dropped a planned assertion kind — `oraclePreservation` is
  // deterministically capped at 1 downstream.
  const conformance = flags.oracleConformance
  if (conformance) {
    const missing = conformance.missingKinds
    lines.push(
      `- oracleConformance.missingKinds: ${missing.length > 0 ? `[${missing.join(', ')}]` : '(none — the heal removed no planned check)'}`,
    )
    lines.push(`- oracleConformance.checkedKinds: [${conformance.checkedKinds.join(', ')}]`)
  }
  // Upstream-edit heuristic — emitted only when the failing line
  // was known. Explicitly labelled a HEURISTIC in the rendered line so
  // the judge reads it as supporting evidence for repairCorrectness, not
  // as a cap. Absent when the failure carried no line number.
  const upstream = flags.upstreamEdit
  if (upstream) {
    lines.push(
      `- upstreamEdit (heuristic — weigh, don't treat as a verdict): ` +
        `the heal's first change is at line ${upstream.firstEditedLine}, the failure was at line ${upstream.failingLine} → ` +
        `${upstream.editedAboveFailingLine ? 'the heal reached ABOVE the failing line (touched something upstream)' : 'the heal changed nothing above the failing line (stayed at/below the recorded symptom)'}`,
    )
  }
  return lines.join('\n')
}
