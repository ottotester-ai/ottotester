import { tool } from 'ai'
import { z } from 'zod'
import type { HintCandidate } from './hintMatchers.js'
import { callLlm, type CallBilling } from '@server/infrastructure/llm/index.js'

// ── Hardcoded data patterns ───────────────────────────────────────────
//
// Single source of truth for "what looks like test-run-specific data"
// in a selector or pattern string. Used by both sanitizeHintCandidate
// (strip) and the validation rule (reject if sanitization missed it).

/** Patterns that match hardcoded data values inside `{ name: ... }` args. */
const HARDCODED_NAME_PATTERNS = [
  /,\s*\{\s*name:\s*['"`]\d{3,}['"`]\s*\}/g,              // numeric IDs: { name: '12456' }
  /,\s*\{\s*name:\s*['"`]\d{4}-\d{2}-\d{2}['"`]\s*\}/g,   // dates: { name: '2026-04-17' }
  /,\s*\{\s*name:\s*['"`]\$[\d,.]+['"`]\s*\}/g,            // dollar amounts: { name: '$100.00' }
  /,\s*\{\s*name:\s*['"`][a-f0-9]{8}-[a-f0-9]{4}-['"`]\s*\}/g, // UUID prefix: { name: 'abc12345-...' }
]

/** Patterns that match hardcoded data as standalone locator arguments. */
const HARDCODED_ARG_PATTERNS = [
  /getByText\s*\(\s*['"`]\d{3,}['"`]\s*\)/g,               // getByText('12456')
  /filter\s*\(\s*\{\s*hasText:\s*['"`]\d{3,}['"`]\s*\}\s*\)/g, // .filter({ hasText: '12456' })
]

/** Check whether a string contains ANY hardcoded data pattern. */
function containsHardcodedData(s: string): boolean {
  return [...HARDCODED_NAME_PATTERNS, ...HARDCODED_ARG_PATTERNS]
    .some(re => { re.lastIndex = 0; return re.test(s) })
}

/** Strip hardcoded data values from a string, preserving the generic
 * locator pattern. e.g. `getByRole('link', { name: '12456' })` becomes
 * `getByRole('link')`. Returns the cleaned string. */
function stripHardcodedData(s: string): string {
  let result = s
  for (const re of HARDCODED_NAME_PATTERNS) {
    re.lastIndex = 0
    result = result.replace(re, '')
  }
  for (const re of HARDCODED_ARG_PATTERNS) {
    re.lastIndex = 0
    result = result.replace(re, '')
  }
  return result.trim()
}

/**
 * Sanitize a hint candidate by stripping hardcoded test data from
 * selector and pattern fields. Returns a NEW object — does not mutate
 * the input. Called by hintUpsert before validateHint so hints
 * with data values are saved in generic form rather than rejected.
 */
export function sanitizeHintCandidate(candidate: HintCandidate): HintCandidate {
  return {
    ...candidate,
    selector: candidate.selector ? stripHardcodedData(candidate.selector) : candidate.selector,
    pattern: candidate.pattern ? stripHardcodedData(candidate.pattern) : candidate.pattern,
  }
}

/**
 * Hint quality specification — the single source of truth for "what
 * counts as a valid, actionable hint."
 *
 * Rules are data, consumed by:
 *   - `hintUpsert.validateHint` — mechanical enforcement before
 *     insert/reinforce. Hints failing an `error`-severity rule are
 *     skipped; hints failing a `warning`-severity rule still land
 *     but log a warning.
 *   - `mcp/tools/done.generator.ts` / `mcp/tools/done.analyzer.ts` —
 *     the `description` fields in each agent's done tool include
 *     `hintQualityGatesAsPromptText()` so the LLM sees the same constraints
 *     before emitting.
 *
 * Add a new rule → edit this array → both enforcement paths AND both
 * agent prompts pick it up automatically. No duplication.
 */

export type RuleSeverity = 'error' | 'warning'

export interface HintRule {
  id: string
  severity: RuleSeverity
  /** Returns true if this rule applies to the given candidate. */
  appliesTo: (hint: HintCandidate) => boolean
  /** Returns true if the candidate satisfies the rule. */
  check: (hint: HintCandidate) => boolean
  /** Human-readable constraint text. Embedded into agent prompts verbatim. */
  description: string
}

export interface HintValidationResult {
  valid: boolean
  errors: HintRule[]
  warnings: HintRule[]
}

/**
 * Detect advice that recommends bumping a timeout or adding a fixed wait
 * — the naive "I didn't see what I wanted, so wait longer" reaction.
 * Increasing a timeout masks the real problem (waiting for the
 * wrong condition) and just makes a broken test fail slower.
 *
 * Caller passes the POSITIVE advice only (insight / pattern), never the
 * antipattern — a good hint legitimately names "increase the timeout" as
 * the thing to avoid. A steer-away cue ("instead of", "rather than",
 * "avoid", "without", or a negated bump like "do not increase the
 * timeout") flips the meaning, so we pass it.
 *
 * Biased toward NOT flagging: the proactive prevention is the
 * patternMatcher rewrite + the analyzer prompt; this gate is the
 * backstop, and false-rejecting a good hint is worse than missing one.
 */
export function advisesTimeoutBump(text: string): boolean {
  const t = text.toLowerCase()
  if (!t.trim()) return false
  // Steering AWAY from a timeout bump (a good hint) — don't flag. A
  // steer-away cue counts ONLY when a bump term FOLLOWS it within a short
  // window, i.e. the cue is rejecting the bump ("instead of increasing
  // the timeout"). A cue with no bump after it ("increase the timeout to
  // avoid flakiness") is NOT a redirect, so the bump is still flagged.
  // (Matching `avoid`/`without` anywhere was too broad.)
  const redirect =
    /\b(instead of|rather than|avoid|without|not|never|don'?t|do not|no need (to|for))\b[^.]{0,30}(increas|rais|bump|extend|lengthen|longer|larger|bigger|higher|more generous|setdefaulttimeout|waitfortimeout|fixed (wait|delay|sleep))/.test(
      t,
    )
  if (redirect) return false
  return (
    // verb → timeout ("increase the timeout")
    /\b(increas|rais|bump|extend|lengthen|grow|widen)\w*\s+(the\s+)?(default\s+)?timeout/.test(t) ||
    // timeout → verb ("the timeout should be increased", "timeout … raised")
    /\btimeout\b[^.]{0,25}\b(increas|rais|bump|extend|lengthen|longer|larger|bigger|higher)/.test(t) ||
    /\b(longer|larger|bigger|higher|more generous)\s+timeout/.test(t) ||
    /\btimeout\s*(to|=|:)\s*\d{3,}/.test(t) ||
    /setdefaulttimeout/.test(t) ||
    /waitfortimeout/.test(t) ||
    /\b(add|insert|use|put)\w*\s+(an?\s+)?(fixed|hard-?coded|arbitrary|static|manual)\s+(wait|delay|sleep)/.test(t)
  )
}

/**
 * The rules. Keep this list small and concrete — each rule should catch
 * a real class of bad hints we've seen in production, not speculative
 * future problems. See issue history for motivating examples.
 */
export const HINT_QUALITY_GATES: HintRule[] = [
  {
    id: 'selector-hint-needs-concrete-reference',
    severity: 'error',
    appliesTo: (l) => l.category === 'selector',
    check: (l) => !!(l.element?.trim() || l.selector?.trim()),
    description:
      'Selector hints MUST name a concrete element (the `element` field) ' +
      'and/or the exact selector string (the `selector` field). ' +
      'Generic advice like "prefer role-based selectors" with no element ' +
      'reference will be rejected.',
  },
  {
    id: 'assertion-hint-needs-concrete-target',
    severity: 'warning',
    appliesTo: (l) => l.category === 'assertion',
    check: (l) => {
      const p = l.pattern || ''
      // Heuristic: a concrete assertion hint references a specific
      // matcher, method call, or quoted expected value.
      return /`[^`]+`|'[^']+'|"[^"]+"|\btoBe\w*|\btoHave\w*|\btoContain\w*|\bexpect\(/.test(p)
    },
    description:
      'Assertion hints should reference a specific matcher or quoted ' +
      'expected value (e.g. `toHaveValue("ALL")`, `expect(...).toBeVisible()` ' +
      'on a named element). Avoid vague guidance like "update the assertion" ' +
      'or "verify more carefully".',
  },
  {
    id: 'no-structure-lessons',
    severity: 'error',
    appliesTo: () => true,
    // Second layer, per the defense-in-depth rule. The emission
    // vocabulary in `_shared/schemas.ts` already withholds `structure`
    // from the model, so this fires only when something reaches
    // persistence another way: an operator-edited prompt, a legacy
    // caller, a hand-built candidate. Rows stored before this rule
    // keep the value and stay readable; this governs writes.
    check: (l) => (l.category as string) !== 'structure',
    description:
      'Lessons cannot use the `structure` category. It had no definition, so it ' +
      'became the bucket for anything that did not fit the others and filled with ' +
      'generic Playwright advice. Pick the category that says what the lesson is ' +
      'about; use `syntax` for rules about how the test framework itself behaves.',
  },
  {
    id: 'no-hardcoded-data-in-selector',
    severity: 'error',
    appliesTo: (l) => l.category === 'selector' || l.category === 'assertion',
    check: (l) => {
      // After sanitization, the selector should be clean. This catches
      // anything sanitizeHintCandidate missed (new pattern variants).
      const s = (l.selector || '') + ' ' + (l.pattern || '')
      return !containsHardcodedData(s)
    },
    description:
      'Selectors and patterns MUST NOT contain hardcoded data values (numeric IDs, ' +
      'account numbers, dates, dollar amounts, UUIDs) as locator arguments. These ' +
      'are test-run-specific data that will not exist in a different session or ' +
      'environment. Use the generic role-based locator without the data value: ' +
      '`getByRole(\'link\')` not `getByRole(\'link\', { name: \'12456\' })`. ' +
      'Also avoid `getByText(\'12456\')` or `.filter({ hasText: \'12456\' })`.',
  },
  {
    id: 'no-timeout-bump-advice',
    severity: 'error',
    // Applies to every category — a "wait longer" reaction can hide in a
    // timing, selector, or structure hint alike.
    appliesTo: () => true,
    // Scan the POSITIVE advice only (insight + pattern). Never the
    // antipattern: a good hint legitimately names "increasing the
    // timeout" as the thing to AVOID, and flagging that would reject the
    // very guidance we want.
    check: (l) => !advisesTimeoutBump(`${l.insight ?? ''} ${l.pattern ?? ''}`),
    description:
      'Hints MUST NOT recommend increasing a timeout, calling ' +
      'setDefaultTimeout, using a longer/larger timeout, or adding a fixed ' +
      'wait (waitForTimeout). A timeout means the test waited for the WRONG ' +
      'thing — a bigger timeout just makes a broken test fail slower. ' +
      'Recommend waiting for the right condition instead: a web-first ' +
      'assertion (expect(locator).toBeVisible()), built-in auto-waiting, or ' +
      'waitForResponse / waitForURL for the actual event.',
  },
]

/**
 * Validate a candidate hint against all applicable rules.
 * Rules whose `appliesTo` returns false are skipped.
 */
export function validateHint(candidate: HintCandidate): HintValidationResult {
  const errors: HintRule[] = []
  const warnings: HintRule[] = []
  for (const rule of HINT_QUALITY_GATES) {
    if (!rule.appliesTo(candidate)) continue
    if (rule.check(candidate)) continue
    if (rule.severity === 'error') errors.push(rule)
    else warnings.push(rule)
  }
  return { valid: errors.length === 0, errors, warnings }
}

/**
 * Human-readable rule list for injection into agent prompts.
 * Output is a markdown-style bulleted list ordered by severity (errors first).
 */
export function hintQualityGatesAsPromptText(): string {
  const ordered = [...HINT_QUALITY_GATES].sort((a, b) => {
    if (a.severity === b.severity) return 0
    return a.severity === 'error' ? -1 : 1
  })
  return ordered
    .map((r) => `- (${r.severity.toUpperCase()}) ${r.description}`)
    .join('\n')
}

// ── LLM-judged actionability gate ────────────────────────────────────
//
// The regex / heuristic rules in `HINT_QUALITY_GATES` catch a fixed
// class of bad hints — hardcoded data values, missing element references,
// vague assertions. They cannot catch a hint that is grammatically
// concrete but operationally vague ("improve the test's wait strategy",
// "ensure the page is fully loaded before clicking", "use better
// selectors here"). The actionability gate adds a small-model LLM call
// asking the inverse of the rubric: could a junior engineer write
// fixing code from this hint alone? If the judge says no, the hint is
// rejected and (in the extractor's retry loop) the analyzer gets ONE
// retry with the rejection reason fed back.
//
// Gating is opt-in via `HINT_ACTIONABILITY_GATE_ENABLED` (default ON).
// One small-model call per candidate; hint inputs are small so token
// spend is bounded. The judge schema is a forced-tool zod object so the
// AI SDK validates the response shape without us having to JSON-parse
// text content.

const ACTIONABILITY_JUDGE_SCHEMA = z.object({
  actionable: z
    .boolean()
    .describe(
      'true when a junior engineer could write fixing code from this hint alone; false when the hint is vague, hand-wavy, or under-specified.',
    ),
  surprising: z
    .boolean()
    .describe(
      'true when a competent agent looking at this page could NOT have guessed this; false when it restates what any agent would find on its own.',
    ),
  rejectionReason: z
    .string()
    .max(240)
    .optional()
    .describe(
      'When actionable=false OR surprising=false, a short explanation (under 240 chars) of WHY the hint fails. ' +
        'For actionable=false, name the missing specificity — e.g. "no concrete selector given," "advice describes a goal not a method." ' +
        'For surprising=false, say what made it guessable — e.g. "the field name is visible on the page," "generic Playwright advice." ' +
        'Will be fed back to the producing agent on its retry.',
    ),
})

export type ActionabilityVerdict = z.infer<typeof ACTIONABILITY_JUDGE_SCHEMA>

/** Resolve the actionability-gate kill switch at call time from
 * `HINT_ACTIONABILITY_GATE_ENABLED`. Default ON — opt-out.
 *
 * Truthy values: `1`, `true`, `yes`, `on` (case-insensitive,
 * whitespace-trimmed). Anything else — including the literal
 * `false` / `0` / `off` — disables the layer entirely.
 *
 * Read at call time so flipping the flag via env / SSM takes effect
 * without a rebuild. Same convention as the rest of the hint-related
 * resolvers (`resolveSemanticDedupEnabled`, etc.). */
export function resolveActionabilityGateEnabled(): boolean {
  const raw = process.env.HINT_ACTIONABILITY_GATE_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Render a hint candidate as a compact prompt block for the
 * actionability judge. Trims to the fields a junior reviewer would
 * read: category, element/selector if present, the descriptive text
 * (insight if structured; pattern otherwise), and the antipattern
 * (structured if set; legacy otherwise). Keeps the prompt small —
 * the gate's per-candidate cost is bounded by this rendering. */
function renderCandidateForJudge(candidate: HintCandidate): string {
  const lines: string[] = [`category: ${candidate.category}`]
  if (candidate.element) lines.push(`element: ${candidate.element}`)
  if (candidate.selector) lines.push(`selector: ${candidate.selector}`)
  const insight = candidate.insight || candidate.pattern
  if (insight) lines.push(`insight: ${insight}`)
  const antipattern = candidate.antiPatternStructured || candidate.antipattern
  if (antipattern) lines.push(`antipattern: ${antipattern}`)
  if (candidate.generalizabilityScope) {
    lines.push(`scope: ${candidate.generalizabilityScope}`)
  }
  return lines.join('\n')
}

/** The judge's own rubric. Its full system prompt adds the shared rule
 * about outside text, since it reads hint text: the caller builds that
 * (`buildActionabilityJudgeSystemPrompt`) and passes it in, so this domain
 * module needn't reach into the application layer for the shared block. */
export const ACTIONABILITY_JUDGE_SYSTEM_PROMPT = `You are a strict reviewer of Playwright test hints.

A hint is "actionable" when a junior engineer could write the fixing code from the hint alone — no extra investigation, no follow-up questions. A hint is "not actionable" when it states a goal without naming the method, mentions a fix without specifying which selector / matcher / wait / page to apply it to, or otherwise leaves the reader to figure out what to do.

Examples of NOT actionable:
- "use better selectors" (no specific selector given)
- "improve the assertion" (no matcher / expected value named)
- "wait for the page to be fully loaded" (no specific wait condition)
- "handle the dialog properly" (no specific handler described)

Examples of actionable:
- "use getByRole('button', { name: 'Submit' }) instead of .submit-btn — strict-mode resolves cleanly"
- "assert toHaveText('Closed') on the status cell .status-cell:nth(0) rather than the page body"
- "wait for the network to be idle via page.waitForLoadState('networkidle') before reading transaction count"

A hint is "surprising" when a competent agent, looking at the page, could NOT have guessed it. This is a SEPARATE test from actionable, and a hint must pass both. A hint fails it when it restates what any agent would find on its own, or when it is generic advice about the test framework rather than a fact about this application.

Examples of NOT surprising:
- "Username field can be located with css=input[name='username']" (an agent reading the page finds this immediately)
- "Navigate to the login page using the URL path /web/index.php/auth/login" (visible from the page itself)
- "Each planned step should be wrapped in await test.step()" (generic framework advice, teaches nothing about this app)

Examples of surprising:
- "The Username search field is the second textbox (nth(1)), NOT the first" (contradicts the obvious guess)
- "The User Role dropdown is a custom component — click the wrapper, not the select" (an agent would try select first and fail)
- "The Add button has a special character prefix in its accessible name" (invisible until it breaks)
- "The upload page stays at the same URL after submission — it does not navigate" (contradicts the reasonable expectation)

The distinction matters most where a hint is perfectly actionable and still worthless: "the username field is input[name='username']" tells a junior engineer exactly what to write, and is still not worth storing, because the agent had the page in front of it.

Call the \`judge\` tool with your verdict.`

/**
 * Ask a small-model LLM whether the candidate hint is actionable. On
 * the rejection path, returns the judge's rejection reason so the
 * caller (in the extractor's retry loop) can feed it back to the
 * producing agent as a retry hint.
 *
 * Best-effort: any LLM-call failure (timeout, provider down, parse
 * error) returns a passing verdict on both questions — the regex gate
 * still runs, and a transient LLM outage shouldn't reject every hint
 * the analyzer emits. This matches the rest of the hint-pipeline
 * "infra failure ≠ hint failure" posture.
 *
 * Honors `HINT_ACTIONABILITY_GATE_ENABLED`. When the kill switch is
 * off, returns a passing verdict without making the call.
 *
 * Caller decides what `model` to use — typically the extractor's
 * resolved config or `undefined` to fall back to `DEFAULT_MODEL`. A
 * small model is fine; the judge task is constrained.
 */
export async function judgeHintActionability(
  candidate: HintCandidate,
  opts: {
    model?: string
    /** The judge's full system prompt: its rubric with the shared rule
     * about outside text (`buildActionabilityJudgeSystemPrompt`). */
    systemPrompt: string
    /** Who pays for the judge's call: the run's organization. */
    billing: CallBilling
    log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
    /** The run's usage sink — forwarded to `callLlm` so the
     * actionability judge's spend is accounted in `RunMetrics`. */
    usageSink?: import('@server/infrastructure/llm/usageSink.js').LlmUsageSink
  },
): Promise<ActionabilityVerdict> {
  if (!resolveActionabilityGateEnabled()) {
    return { actionable: true, surprising: true }
  }
  try {
    // Forced-tool LLM call — `judge` tool with the actionability schema.
    // No telemetry traceId here; the call piggybacks on whatever active
    // OTel context the caller opened (the extractor's
    // `agent:extractor` span).
    const judgeTool = tool({
      description: 'Submit your actionability verdict.',
      inputSchema: ACTIONABILITY_JUDGE_SCHEMA,
    })
    const result = await callLlm<{ judge: typeof judgeTool }>({
      billing: opts.billing,
      ...(opts.model ? { model: opts.model } : {}),
      systemPrompt: opts.systemPrompt,
      userPrompt: `Hint candidate:\n${renderCandidateForJudge(candidate)}\n\nIs this hint actionable for a junior engineer? Call the \`judge\` tool.`,
      tools: { judge: judgeTool },
      toolChoice: { toolName: 'judge' },
      agent: 'agent:hint-actionability-judge',
      usageSink: opts.usageSink,
    })
    const toolCall = result.toolCalls[0]
    if (!toolCall || toolCall.toolName !== 'judge') {
      // No tool call returned — degrade open (treat as actionable).
      // Same posture as the extractor's "LLM returned no done tool
      // call" fallback.
      return { actionable: true, surprising: true }
    }
    return toolCall.args as ActionabilityVerdict
  } catch (err) {
    opts.log?.(
      'debug',
      'Actionability gate: judge LLM call failed; accepting hint',
      err instanceof Error ? err.message : String(err),
    )
    return { actionable: true, surprising: true }
  }
}
