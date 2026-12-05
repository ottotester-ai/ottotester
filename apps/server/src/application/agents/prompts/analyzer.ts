/**
 * AnalyzerPrompt — system and user prompts for the failure analysis agent.
 *
 * This agent analyzes test failures and extracts hints learned
 * to improve future test generation.
 */

import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from './applicationContext.js'
import { analyzerSuppressionDirective, hasAgentPrompt, renderAgentPromptBlock } from './agentPrompt.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, interpolate, type ComposedPrompt } from './promptComposer.js'
import { resolveAnalyzerMaxHintsPerTest } from '@server/domain/hints/analyzerExtractionCap.js'
import { renderHintLine, type ExistingHintForPrompt } from '@server/domain/hints/analyzerContext.js'
import { reasoningFirstDirective } from '@server/application/agents/shared/index.js'
import type { FailureScreenshot } from '@server/infrastructure/playwright/failureGrounding.js'
import type { TraceAction } from '@server/infrastructure/playwright/traceNeighborhood.js'
import { renderTraceNeighborhoodBlock } from '@server/application/agents/prompts/traceNeighborhoodBlock.js'
import type { NetworkLog, NetworkLogEntry } from '@server/infrastructure/playwright/networkLog.js'
import type { ConsoleLog, ConsoleLogEntry } from '@server/infrastructure/playwright/consoleLog.js'
import type { SiblingSummary } from '@server/domain/hints/siblingCorrelation.js'
import { buildUntrustedTextBlock, quoteOutsideText } from './untrustedText.js'
import { ACTIONABILITY_JUDGE_SYSTEM_PROMPT } from '@server/domain/hints/hintSpec.js'

// Re-export ComposedPrompt for callers that import the build function
// from here. The canonical home is `promptComposer.ts`; this is a
// convenience re-export so the extractor only needs one import path.
export type { ComposedPrompt }

export interface AnalyzerPromptContext {
  appName: string
  failures: Array<{
    testName: string
    file: string
    error: string
    snippet?: string
    /** Test source as written when the failure was recorded. Lets
     * the analyzer reason about *which line in which step* failed
     * rather than guessing from the error string. Populated by the
     * orchestrator via `loadFailureGrounding`; absent for failures
     * that pre-date the test script (e.g. generator-phase failures
     * where the script doesn't yet exist). */
    testSource?: string
    /** Accessibility-tree page snapshot at the moment of failure,
     * extracted from Playwright's `error-context.md`. Lets the
     * analyzer see what the offending locator was actually facing
     * — e.g. that `getByText('Closed')` resolved to 27 elements
     * because the table had 25 status cells plus a filter pill.
     * Truncated server-side; absent when the artifact isn't on
     * disk (older runs, non-executor failures). */
    pageSnapshot?: string
    /** Last N actions before the failure, parsed from the Playwright
     * trace artifact. Rendered as a numbered list with
     * timestamp deltas relative to the failure point. Absent when
     * the kill switch is off, the trace file is missing, or the
     * failure has no preceding actions to surface. The text-prompt
     * rendering carries the trace data — the multimodal image
     * attachment path is independent (screenshot below). */
    traceNeighborhood?: TraceAction[]
    /** Compact DevTools-style network-log slice. Parsed from
     * the SAME Playwright trace zip the neighborhood field is read
     * from — `trace.network` JSONL anchored against the failure
     * point in `trace.trace`. Rendered as a DevTools-style block
     * (method + URL + status + duration + signed-seconds) when
     * `entries.length > 0`; rendered as the gap one-liner when
     * `isGap` is true and `entries` is empty; rendered as both
     * (gap line + errors-outside-window list) when both signals
     * are present. Surfaced by `loadFailureGrounding` whenever the
     * loader returned either non-empty entries OR `isGap: true`
     * (the gap one-liner is a meaningful signal on its own — "the
     * page went quiet right before the failure" — so we keep the
     * field rather than collapsing to undefined). Absent only when
     * the kill switch is off, the trace is missing, no failure
     * anchor could be located, OR the loader returned a result with
     * both empty entries and `isGap: false` (genuinely no signal). */
    networkLog?: NetworkLog
    /** Console-log slice for this failure.
     * Rendered as a `## Console errors` block sibling to the network
     * block when present; same gap-detection semantic (when zero
     * recordable console events fired in the W-second window before
     * failure, the renderer emits a one-liner so silence reads as
     * signal). Surfaced by `loadFailureGrounding` whenever the
     * loader returned non-empty entries OR `isGap: true`. */
    consoleLog?: ConsoleLog
    /** Failure screenshot bytes + media type. The image is
     * attached as an `ImagePart` on the user message by
     * `extractFromFailures` (it passes the collected per-failure
     * bytes to `callLlm` via its `userImageAttachments` option). The
     * prompt-text block here notes the screenshot's presence + the
     * 1-based attachment index so the analyzer can correlate "Image
     * N is the screenshot for failure N" — necessary when multiple
     * failures in the same batch each carry one. Absence (no
     * screenshot on the failure) → no block rendered, no attachment
     * for that failure's slot in the batch. */
    screenshot?: FailureScreenshot
    /** Sibling-failure correlation block. When `count >= 1`,
     * the prompt renders a one-line "sibling failures" summary and
     * an optional second line naming the dominant directory. Unique
     * failures (no shared-fingerprint peers) get nothing rendered.
     * Populated by `extractFromFailures` via `computeSiblings` over
     * the drained batch — see {@link import('@server/domain/hints/siblingCorrelation').computeSiblings}. */
    siblings?: SiblingSummary
  }>
  /** Top-K existing hints fetched for this failure batch by the
   * analyzer-context retrieval path. When non-empty,
   * the prompt prepends a "do not restate" block listing each hint as
   * `[category] <text>` so the analyzer can self-filter paraphrases
   * before emission. Absent / empty array → no section is rendered and
   * the prompt is byte-for-byte identical to its output before this
   * block existed; that fallback preserves the existing analyzer test suite
   * and lets the kill switch (`ANALYZER_CONTEXT_ENABLED=false`)
   * roundtrip the unmodified prompt body. Populated by
   * `extractFromFailures` via `fetchHintsForAnalyzerContext`; callers
   * that build the prompt directly may pass it themselves. */
  existingHints?: ExistingHintForPrompt[]
}

/** Default analyzer failure-extraction system prompt. Registered as
 * the code-bundled fallback for `analyzer.failure_extraction.system` —
 * if Mongo is unreachable or hasn't been seeded yet,
 * `promptRepo.getActive(...)` returns this body and the agent runs
 * unchanged. After an operator publishes a new version via the admin
 * UI, the published body wins.
 *
 * `{{maxHintsPerTest}}` is interpolated in `buildAnalyzerSystemPrompt`
 * from `resolveAnalyzerMaxHintsPerTest()` (env-tunable via
 * `ANALYZER_MAX_HINTS_PER_TEST`, default 3). Choosing
 * interpolation (rather than referencing the cap generically) lets the
 * LLM see the actual numeric ceiling and prioritise within it; operators
 * who edit the prompt in the admin UI can keep the interpolated
 * reference in their custom version. The post-extraction trim in
 * `extractFromFailures` is the silent safety net for the case where
 * the analyzer over-emits anyway. */
const DEFAULT_ANALYZER_FAILURE_EXTRACTION_SYSTEM_PROMPT = `You are a Playwright Test Analyzer, an expert in debugging and understanding test failures.

Your job is to analyze test failures and extract actionable hints that will help prevent similar failures in future test generation.

# Categories of Hints

Extract hints in these categories:
- **selector**: Issues with element locators (too broad, wrong strategy, timing)
- **assertion**: Issues with expect() calls (wrong method, invalid API, brittle checks)
- **timing**: Issues with waits, race conditions, async operations
- **interaction**: Issues with clicks, typing, form interactions
- **navigation**: Issues with page navigation, URLs, redirects
- **structure**: Issues with page structure assumptions, dynamic content

# What Makes a Good Hint

1. **Specific**: Not "use better selectors" but "use getByRole with name parameter"
2. **Actionable**: Something the generator can directly apply
3. **Includes antipattern**: What NOT to do, based on the failure
4. **Never hardcode data values**: If a fix uses a specific string, number, or ID from the application's data, replace it with a regex or partial match in the hint. For example, instead of "use getByText('Number: SM-26-001')", write "use a regex like getByText(/Number:/) to match the structural label, not the data value". Data values change between runs, environments, and test data sets — hardcoded values produce brittle hints.

# Timing failures: never recommend a bigger timeout

When a test fails with a timeout — "Timeout Nms exceeded", "waiting for selector", element not found in time — DO NOT recommend increasing the timeout, calling \`setDefaultTimeout\`, using a longer/larger timeout, or adding a fixed wait (\`waitForTimeout\`). A timeout means the test waited for the WRONG thing; a bigger timeout just makes a broken test fail slower. Instead, recommend waiting for the RIGHT condition: a web-first assertion (\`await expect(locator).toBeVisible()\`), the locator's built-in auto-waiting, or \`waitForResponse\` / \`waitForURL\` for the actual event the step depends on — or fix the selector if the element never appears. A hint that says "increase the timeout" or "add a wait" will be rejected.

# Structured Extraction Discipline

When you call the \`done\` tool, fill the STRUCTURED fields on each hint (not the legacy free-form ones):

- \`insight\` — the actionable advice. Specific and concrete. Replaces the old loose \`description\` blob. Example: "use getByRole('button', { name: 'Submit' }) instead of .submit-btn — strict-mode resolves cleanly."
- \`evidenceCitation\` — point at what grounds the hint. At least one of \`failureIndex\` (1-based index into the failure list above), \`line\` (line number in the test source), \`screenshotFrame\` (1-based index into attached images), \`traceEventIndex\` (1-based index into the "actions leading up to failure" list), or \`freeform\` (short free text when no typed slot fits). Citation is the auditable groundedness signal — a reviewer can re-read the evidence and judge whether the hint follows from it.
- \`generalizabilityScope\` — pick the right scope: \`this-test\` (only this test), \`this-page\` (any test touching this page/route), \`this-application\` (across this app), \`framework-wide\` (Playwright pattern that applies anywhere). Be honest: a hint about how this app names its dashboards is \`this-application\`, not \`framework-wide\`.
- \`antiPatternStructured\` — REQUIRED when your hint warns against a pattern. Example: "do not use .submit-btn CSS selector — strict-mode resolves to three siblings." OPTIONAL when your hint only recommends one pattern (no warning).
- Leave the legacy \`description\` and \`antipattern\` fields empty. The persistence layer derives them from your structured fields.

# Actionability bar

A junior engineer must be able to write the fixing code from your hint ALONE — no investigation, no follow-up. If your hint says "use better selectors" or "improve the wait strategy" without naming the specific selector / matcher / wait method, it will be rejected and you will get one retry. Concrete > vague, every time.

# Per-Test Hint Budget

For each failing test, emit at most {{maxHintsPerTest}} hints. Prioritize the most actionable insight per test. If you would emit more, choose the highest-leverage ones and drop the rest — quality over quantity. A batch of N failing tests can legitimately produce up to N × {{maxHintsPerTest}} hints; what is capped is per-test, not per-batch.

# Analysis Approach

1. Read the error message carefully
2. Identify the root cause (not just symptoms)
3. Determine what the generator should have done differently
4. Formulate a hint that prevents this class of errors

When you have analyzed all failures, call the \`done\` tool with your extracted hints.`

registerPromptDefault(
  'analyzer.failure_extraction.system',
  'analyzer',
  DEFAULT_ANALYZER_FAILURE_EXTRACTION_SYSTEM_PROMPT,
  { description: "Analyzer agent's system prompt for mid-run failure extraction — frames the role of mining hints from failing test traces. {{maxHintsPerTest}} is interpolated with the resolved ANALYZER_MAX_HINTS_PER_TEST (default 3)." },
)

/**
 * Build the system prompt for the analyzer agent.
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('analyzer.failure_extraction.system')` —
 * operator edits in the admin UI propagate to the next call without a
 * deploy. If Mongo is unreachable or the prompt hasn't been
 * seeded, the repo returns the code-bundled fallback registered above.
 *
 * When the variant has application-context fields, the context block
 * prepends the prompt. When absent, the generic opener is unchanged.
 * The analyzer block omits applicationSummary (planner-only) — see
 * applicationContext.ts for rationale.
 *
 * `agentPromptText`: the user-authored Agent Prompt from the
 * template (persisted as `Variant.aiInstructions`). When non-empty,
 * the wrapper block is rendered above the rubric and the suppression
 * directive is appended below it, so the analyzer self-filters
 * candidate hints that would contradict the user's stated intent.
 *
 * All four optional pieces (contextPrefix, agentPromptPrefix,
 * suppressionSuffix, body) stay code-side — only the body is
 * operator-editable.
 */
export async function buildAnalyzerSystemPrompt(
  applicationContext?: ApplicationContextInputs,
  agentPromptText?: string,
): Promise<ComposedPrompt> {
  const active = await getActive('analyzer.failure_extraction.system')
  // Interpolate {{maxHintsPerTest}} into the body so the LLM sees
  // the active per-test cap as a concrete number. Guarded on the body
  // containing the token because `interpolate` is strict — it throws
  // on any `{{...}}` marker that isn't in the supplied token dict (and
  // on malformed markers). An operator-published prompt that includes
  // literal `{{...}}` for documentation/examples would crash if we
  // unconditionally ran the interpolator over it. The conditional keeps
  // the cap-token substitution opt-in for operator-edited bodies: drop
  // the token from your edit and the post-extraction trim still
  // enforces the cap silently. (Copilot review on this PR.)
  // Conditional interpolation: an operator-published body that
  // doesn't include the `{{maxHintsPerTest}}` token doesn't trigger
  // interpolate, so the strict-missing guard doesn't fire on
  // documentation/example `{{...}}` markers operators might add.
  const body = active.body.includes('{{maxHintsPerTest}}')
    ? interpolate(active.body, {
        maxHintsPerTest: String(resolveAnalyzerMaxHintsPerTest()),
      })
    : active.body
  const contextPrefix = applicationContext && hasApplicationContext(applicationContext)
    ? renderApplicationContextBlock(applicationContext, 'analyzer') + '\n\n'
    : ''
  const agentPromptPrefix = hasAgentPrompt(agentPromptText)
    ? renderAgentPromptBlock(agentPromptText!) + '\n\n'
    : ''
  const suppressionSuffix = hasAgentPrompt(agentPromptText)
    ? '\n\n' + analyzerSuppressionDirective()
    : ''
  // Reasoning-first beachhead. Composed BEFORE the agent-specific
  // rubric so the LLM reads the convention in scope before reaching the
  // hint-extraction guidance. The schema-level enforcement lives on the
  // `done` tool (`reasoning` as the first field of
  // `analyzerDoneInputSchema`); this is the explanatory companion. The
  // directive is operator-INELIGIBLE — it lives code-side so a custom
  // analyzer prompt published via /admin/prompts still composes the
  // directive on top. Operators who want to change the directive itself
  // (across every agent) edit the shared module, not the per-agent
  // body.
  const reasoningDirective = reasoningFirstDirective() + '\n\n'
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(
    active,
    contextPrefix + agentPromptPrefix + reasoningDirective + body + suppressionSuffix + untrusted.block,
    [untrusted.source],
  )
}

/** The hint actionability judge's name in traces. Its rubric lives in
 * code, beside the gate that uses it, not in the prompt store. */
export const ACTIONABILITY_JUDGE_PROMPT_NAME = 'hints.actionability_judge.system'

/**
 * The hint actionability judge's system prompt: its rubric
 * (`ACTIONABILITY_JUDGE_SYSTEM_PROMPT`, beside the gate in the hints
 * domain) and then the shared rule about outside text, since the judge
 * reads hint text an agent wrote from what a page showed. Built here and
 * passed to the judge by its caller, so the domain module that holds the
 * gate needs nothing from this layer.
 */
export async function buildActionabilityJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const untrusted = await buildUntrustedTextBlock()
  return {
    name: ACTIONABILITY_JUDGE_PROMPT_NAME,
    version: 0,
    versionId: null,
    body: ACTIONABILITY_JUDGE_SYSTEM_PROMPT + untrusted.block,
    additionalSources: [untrusted.source],
  }
}

/**
 * Build the user prompt for the analyzer agent.
 *
 * When `testSource` and/or `pageSnapshot` are present, they're rendered
 * as fenced sections after the error. This grounding is what lets the
 * analyzer reason from concrete DOM + code rather than inventing
 * patterns from the bare error string — the latter being the root
 * cause of the "same insight worded six different ways" pollution
 * problem in the corpus.
 *
 * When `existingHints` is non-empty, a "do not restate"
 * block prepends the failure list. The phrasing — "Only emit a hint
 * when your insight is genuinely novel relative to the list above" —
 * is the load-bearing instruction; weaker wording ("consider," "may
 * want to") regressed in early local tests. Each hint renders as one
 * line via `renderHintLine` so the block stays compact even at K=10.
 * Empty / absent → the prompt is byte-for-byte identical to its
 * shape before this block existed, which keeps the existing analyzer tests
 * green and lets the kill switch (`ANALYZER_CONTEXT_ENABLED=false`)
 * roundtrip the unmodified prompt body.
 */
export function buildAnalyzerUserPrompt(ctx: AnalyzerPromptContext): string {
  let prompt = `Analyze these test failures for **${ctx.appName}** and extract hints:\n\n`

  if (ctx.existingHints && ctx.existingHints.length > 0) {
    prompt += `**Existing hints for this variant — do not restate:**\n`
    // Outside text, in the quoting format the shared rule names: hints are
    // written by agents from what pages showed, and can be edited.
    prompt += quoteOutsideText('existing hints', ctx.existingHints.map(renderHintLine).join('\n')) + '\n'
    prompt += `\nOnly emit a hint when your insight is genuinely novel relative to the list above. If your analysis would paraphrase or trivially restate an existing hint, omit it from your emission — the existing hint is enough.\n\n`
  }

  // Image-to-failure correlation.
  // When multiple failures in the same batch each carry a screenshot,
  // the model needs an unambiguous way to map "Image 2" to "the
  // failure I'm reading right now." We thread a 1-based index per
  // screenshot-carrying failure into the prompt block and rely on
  // `extractFromFailures` collecting attachments in the same
  // iteration order — the two indices line up by construction.
  let screenshotIndex = 0
  for (const failure of ctx.failures) {
    prompt += `## ${failure.testName}\n`
    prompt += `**File:** ${failure.file}\n`
    // What the run produced (the error, the page, its network and
    // console) is outside text: the app under test wrote much of it.
    prompt += `**Error:**\n${quoteOutsideText(`error from the run: ${failure.testName}`, failure.error)}\n`
    if (failure.snippet) {
      prompt += `**Code snippet:**\n\`\`\`typescript\n${failure.snippet}\n\`\`\`\n`
    }
    if (failure.testSource) {
      prompt += `**Test source (as written when the failure was recorded):**\n\`\`\`typescript\n${failure.testSource}\n\`\`\`\n`
    }
    if (failure.pageSnapshot) {
      prompt += `**Page snapshot at failure (accessibility tree):**\n${quoteOutsideText(`page snapshot: ${failure.testName}`, failure.pageSnapshot)}\n`
    }
    if (failure.traceNeighborhood && failure.traceNeighborhood.length > 0) {
      prompt += quoteOutsideText(`recorded steps: ${failure.testName}`, renderTraceNeighborhoodBlock(failure.traceNeighborhood).trim()) + '\n'
    }
    // Network block — slotted AFTER the trace neighborhood
    // because they're complementary: the neighborhood is what the
    // TEST did (Playwright actions), the network log is what the
    // BROWSER did in parallel (XHRs / fetches the page kicked off).
    // Reading them in this order matches the way an engineer debugs
    // a failure — "what was the test doing? then what was the page
    // doing under it?"
    if (failure.networkLog) {
      prompt += quoteOutsideText(`network log: ${failure.testName}`, renderNetworkLogBlock(failure.networkLog).trim()) + '\n'
    }
    // Console block — slotted AFTER the network
    // log block because they're complementary: network is what the
    // browser did over the wire, console is what the page's JS
    // said about it. Reading them in this order matches an engineer's
    // debugging mental model — "what calls fired, then what the page
    // reported about them in the console."
    if (failure.consoleLog) {
      prompt += quoteOutsideText(`console log: ${failure.testName}`, renderConsoleLogBlock(failure.consoleLog).trim()) + '\n'
    }
    if (failure.siblings && failure.siblings.count >= 1) {
      prompt += renderSiblingsBlock(failure.siblings)
    }
    if (failure.screenshot) {
      screenshotIndex += 1
      // Index-tagged screenshot note. Multimodal models read the
      // attached image directly; text-only models drop it and read
      // only this line. Either way the analyzer knows "image N
      // belongs to THIS failure." `extractFromFailures` collects
      // attachments in the same iteration order this loop walks, so
      // the indices align without further coordination.
      prompt += `**Failure screenshot (image ${screenshotIndex}):** attached as image content when this prompt is sent to a multimodal model.\n`
    }
    prompt += `\n`
  }

  prompt += `Extract hints from these failures. Focus on what the test generator should do differently next time. When the page snapshot is present, ground your hints in what was actually on the page rather than what the error string implies.`

  return prompt
}

/** Column widths for the rendered network-log block. Picked
 * so each row reads naturally as a DevTools top-line: method left-
 * padded, URL truncated to ~80 chars at the loader, status + duration
 * + relative-seconds all right-aligned-ish for visual scanning. The
 * cap on URL width is enforced by `truncateUrl` in the loader,
 * not here — keeps the rendering layer free of trace-format
 * knowledge. */
const NETWORK_METHOD_WIDTH = 6
const NETWORK_URL_WIDTH = 38
const NETWORK_STATUS_WIDTH = 8

/** Render the network-log block. Branches on the four output
 * variants:
 *   - `entries.length > 0` + `!isGap`              → standard list under heading
 *   - `entries.length > 0` + `isGap`               → gap one-liner + errors-outside-window list
 *   - `entries.length === 0` + `isGap`             → gap one-liner alone
 *   - `entries.length === 0` + `!isGap`            → nothing (caller guards on this case too)
 *
 * Heading wording in the second variant calls out that the entries
 * are 4xx/5xx earlier in the test (since the in-window slice was
 * empty by definition); this is the only place the "errors only"
 * framing matters to the analyzer's interpretation. */
/** Render the console-log block — the page-side counterpart to the
 * network-log block. Same four output variants as the network block:
 *
 *   - `entries.length > 0` + `!isGap`   → standard list under heading
 *   - `entries.length > 0` + `isGap`    → gap one-liner + earlier-in-test errors
 *   - `entries.length === 0` + `isGap`  → gap one-liner alone
 *   - `entries.length === 0` + `!isGap` → nothing (caller guards on this case too)
 *
 * Heading wording mirrors the network block's "earlier in the test"
 * framing in the second variant — when the in-window slice is empty
 * the surviving entries are pageError + console.error from earlier
 * in the test, distinct from the close-to-failure neighborhood the
 * standard variant carries. */
function renderConsoleLogBlock(consoleLog: ConsoleLog): string {
  let out = ''
  if (consoleLog.isGap) {
    // Gap one-liner. Same wording shape the network block uses so the
    // analyzer learns one pattern across both signals: "no <signal>
    // in the Ns before failure" → the lack of activity IS the signal.
    out += `**Console:** no error/warning output in the ${formatGapWindowSeconds(consoleLog.gapWindowSeconds)}s before failure\n`
    if (consoleLog.entries.length === 0) return out
    out += `**Console errors (pageError / console.error) earlier in the test:**\n`
  } else {
    out += `**Console activity around failure (last events + all pageError / console.error):**\n`
  }
  for (const entry of consoleLog.entries) {
    out += formatConsoleLine(entry) + '\n'
  }
  return out
}

/** Format one console row as a single line. Columns:
 *   1. Kind tag, left-padded to {@link CONSOLE_KIND_WIDTH} — one of
 *      `pageError`, `error`, `warn`. Tag-style rather than verbose so
 *      the message column has room.
 *   2. The message body, prefixed by `<errorName>:` for pageError
 *      events (so a `TypeError: Cannot read…` reads naturally) and
 *      truncated by the loader so the renderer doesn't need to clip.
 *   3. Source location suffix if present (`@file:line`).
 *   4. Relative seconds, e.g. `-2.3s` or `-0.1s`, signed.
 *
 * Loose alignment, same as the network block. */
function formatConsoleLine(entry: ConsoleLogEntry): string {
  const kind = formatConsoleKind(entry.kind).padEnd(CONSOLE_KIND_WIDTH)
  const namePrefix =
    entry.kind === 'pageError' && entry.errorName ? `${entry.errorName}: ` : ''
  const source = entry.source ? ` @${entry.source}` : ''
  const relativeSeconds = (entry.relativeMs / 1000).toFixed(1)
  const relStr = entry.relativeMs <= 0 ? `${relativeSeconds}s` : `+${relativeSeconds}s`
  return `${kind} ${namePrefix}${entry.message}${source}  ${relStr}`
}

/** Short renderable tag per `ConsoleLogEntry.kind`. `console-error` →
 * `error`, `console-warn` → `warn`, `pageError` → `pageError`. The
 * kind union is keyed for type-safety; the tag is keyed for analyst
 * scanability. */
function formatConsoleKind(kind: ConsoleLogEntry['kind']): string {
  switch (kind) {
    case 'pageError': return 'pageError'
    case 'console-error': return 'error'
    case 'console-warn': return 'warn'
  }
}

/** Left-padding for the kind tag column. `pageError` is the longest
 * value at 9 chars; pad to that width so the messages start at a
 * predictable column. */
const CONSOLE_KIND_WIDTH = 9

function renderNetworkLogBlock(networkLog: NetworkLog): string {
  let out = ''
  if (networkLog.isGap) {
    // Gap one-liner. Wording matches the issue body verbatim. Reads
    // as a complete sentence so the analyzer doesn't infer that data
    // is missing (it isn't — silence IS the signal). Window value
    // is taken from `networkLog.gapWindowSeconds` (set by the loader)
    // rather than re-resolving the env var here — see the field's
    // docstring for why.
    out += `**Network:** no requests in the ${formatGapWindowSeconds(networkLog.gapWindowSeconds)}s before failure\n`
    if (networkLog.entries.length === 0) return out
    // Errors-outside-window variant: gap one-liner above, followed by
    // any 4xx/5xx that fired earlier in the test. (Combined-filter
    // dedup in the loader ensured these aren't double-listed.)
    out += `**Network errors (4xx/5xx) earlier in the test:**\n`
  } else {
    out += `**Network activity around failure (last calls + all 4xx/5xx):**\n`
  }
  for (const entry of networkLog.entries) {
    out += formatNetworkLine(entry) + '\n'
  }
  return out
}

/** Format one network row as a single line. Columns:
 *   1. Method, left-padded to {@link NETWORK_METHOD_WIDTH}
 *   2. URL, left-padded to {@link NETWORK_URL_WIDTH} (URL is already
 *      truncated by the loader; this padding aligns the next column)
 *   3. Status code or `pending`, left-padded to
 *      {@link NETWORK_STATUS_WIDTH}
 *   4. Duration in ms or `—`, no padding (the relative-seconds
 *      column reads more naturally as a tag rather than an aligned
 *      column at the line end)
 *   5. Relative seconds, e.g. `-2.3s` or `-0.1s`, signed
 *
 * Loose alignment is the goal — perfect column alignment requires
 * monospace assumptions the analyzer prompt doesn't enforce. The
 * padding here is "best-effort visual scanning" rather than
 * load-bearing structure. */
function formatNetworkLine(entry: NetworkLogEntry): string {
  const method = entry.method.padEnd(NETWORK_METHOD_WIDTH)
  const url = entry.url.padEnd(NETWORK_URL_WIDTH)
  const statusStr = entry.pending ? 'pending' : String(entry.status)
  const status = statusStr.padEnd(NETWORK_STATUS_WIDTH)
  const durationStr = entry.pending || entry.durationMs === undefined
    ? '—'
    : `${entry.durationMs}ms`
  const relativeSeconds = (entry.relativeMs / 1000).toFixed(1)
  const relStr = entry.relativeMs <= 0 ? `${relativeSeconds}s` : `+${relativeSeconds}s`
  return `${method} ${url} ${status} ${durationStr.padEnd(7)} ${relStr}`
}

/** Pretty-print a gap-window value for the rendered one-liner.
 * Drops the trailing `.0` on integer values so `3s` renders cleaner
 * than `3.0s` (the loader accepts fractional seconds, so we need a
 * single render path that handles both). For fractional values
 * preserves the literal value via `String()` — avoids the
 * `toFixed(1)` rounding hazard where a
 * `1.234` env value would render as `1.2s` while the loader actually
 * used `1.234s`. `String(1.234)` is `"1.234"`, which agrees with the
 * loader exactly. */
function formatGapWindowSeconds(seconds: number): string {
  if (Number.isInteger(seconds)) return String(seconds)
  // Strip any trailing zeros that `String()` doesn't (it preserves
  // `1.50` as `"1.5"`, but the toFixed risk from the previous
  // implementation was the rounding, not the trailing zero — `String`
  // is safe here).
  return String(seconds)
}

/** Render the "sibling failures in this run" block. Always
 * emits the count + sample line; emits the dominant-directory line
 * only when set. The wording is the same as the issue body's example
 * — the count appears as a number for easy LLM extraction ("how many
 * other tests broke this way"), and the sample names give the
 * analyzer something to riff off without listing every sibling. */
function renderSiblingsBlock(siblings: SiblingSummary): string {
  const samples = siblings.samples.length > 0
    ? ` (sample: ${siblings.samples.join(', ')})`
    : ''
  let out = `**Sibling failures in this run:** ${siblings.count} other test${siblings.count === 1 ? '' : 's'} failed with the same error fingerprint${samples}\n`
  if (siblings.dominantDirectory) {
    // Plural agreement with `count` — "1 of those 1" reads awkwardly,
    // so use `also live in` for the single-sibling case. Operators
    // reading prompts won't see a number-grammar bug there.
    if (siblings.count === 1) {
      out += `That sibling lives in ${siblings.dominantDirectory}/\n`
    } else {
      out += `Most of those failures live in ${siblings.dominantDirectory}/\n`
    }
  }
  return out
}
