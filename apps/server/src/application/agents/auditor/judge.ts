/**
 * Shared judge plumbing for stage auditors.
 *
 * Two helpers:
 *   - `runJudge<T>(req)` — composes `callLlm` + structured-output
 *     parsing. Build an AI SDK tool from the supplied Zod schema, force
 *     the model to call it, return the parsed args. Errors degrade
 *     gracefully to `null` so callers never have to wrap in try/catch
 *     themselves (defense in depth — the stage runner still does, but
 *     this layer is the primary one).
 *   - `postScores(ctx, scores)` — fans out a list of per-dimension
 *     scores to `langfuse.score({ traceId, name, value, comment })`.
 *     Best-effort: a failed flush logs warn and continues with the
 *     next score so one bad dimension doesn't black-hole the rest.
 *
 * Every stage auditor under `stages/` (and the dedup judge) reuses
 * these helpers unchanged — the generic `T` + schema arg is what makes
 * that reuse cheap. */
import { tool, ToolChoiceViolationError, type ToolSet } from 'ai'
import type { ZodType } from 'zod'
import { trace as otelTrace } from '@opentelemetry/api'
import { callLlm, type CallBilling } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import { getProvider } from '@server/infrastructure/observability/index.js'
import { logRunLineOnce, reviewSkippedParts, skippedWhyOf } from '@server/application/pipeline/runLogLines.js'

/** The forced tool's name. Surfacing the constant prevents drift
 * between the registration site (build the tool with this name) and
 * the result-reading site (look up the args under this name). */
export const AUDITOR_TOOL_NAME = 'submitAudit'

/** Default bounded retries for a transient missing-tool-call from the judge.
 * `runJudge` serves the auditor AND the dedup judge, so this is a generic,
 * judge-level knob (`JUDGE_TOOL_CALL_RETRIES`) — not an auditor-specific
 * one. `total attempts = retries + 1`; default 2 → 3 attempts. Setting it to
 * 0 restores the older single-attempt behavior exactly. */
const DEFAULT_JUDGE_TOOL_CALL_RETRIES = 2

/** Resolve `JUDGE_TOOL_CALL_RETRIES`. Read per-call (not at module load) to
 * match this codebase's "tests override `process.env` per suite" convention.
 * A non-integer, negative, or unparseable value falls back to the default. */
function resolveJudgeToolCallRetries(): number {
  const raw = process.env.JUDGE_TOOL_CALL_RETRIES?.trim()
  if (!raw) return DEFAULT_JUDGE_TOOL_CALL_RETRIES
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_JUDGE_TOOL_CALL_RETRIES
}

export interface RunJudgeRequest<T> {
  systemPrompt: string
  userPrompt: string
  /** Zod schema describing the structured output. Used twice: as
   * AI SDK's `inputSchema` for the forced `submitAudit` tool (the
   * model receives a JSON Schema derived from it and AI SDK validates
   * the model's tool args against it), and again at call-site type
   * narrowing as the `T` parameter so the parsed args land typed. */
  schema: ZodType<T>
  ctx: {
    /** The pipeline run id — used as the Langfuse `traceId` for both
     * `postScores` (emits `langfuse.score(...)` calls) and the
     * `callLlm` invocation below, where it threads into
     * the gate's telemetry options, so the tracing tool shows the judge
     * generation under the run
     * trace. The run trace's id equals the run id by
     * convention; see `startRunTrace` in
     * `infrastructure/observability/langfuse.ts`.
     *
     * No `parentObservationId` companion: parentage WITHIN a trace is
     * derived by langfuse-vercel from the OTel `parentSpanId` on the
     * AI SDK telemetry span, which inherits from the active OTel
     * context. The orchestrator wraps the auditor call in an
     * `agent:auditor` OTel span and runs it inside
     * `otelContext.with(auditorCtx, ...)`, so the judge generation
     * nests under that span automatically — no metadata threading
     * needed. */
    runId: string
    /** Names the audited dimension — combined with `agent:auditor:`
     * to form the AI SDK telemetry label (`agent:auditor:<kind>`) per
     * the shared telemetry naming standard. Required — no default,
     * because every auditor stage knows which dimension it audits.
     * Today callers pass `'gen-quality'`, `'plan-quality'`,
     * `'heal-quality'`, `'hint-adoption'`, and similar. */
    kind: string
  }
  /** Who pays for the judge's calls: the organization whose work is being
   * judged. Required, so a new judge cannot leave it out and be charged to
   * the server instead. */
  billing: CallBilling
  /** `provider:model` spec passed straight to `callLlm`. The wrapper
   * owns parsing — see `infrastructure/llm/index.ts`. */
  model: string
  /** Sampling temperature. Auditors should be deterministic; callers
   * default to 0.0. */
  temperature: number
  /** Usage sink. The auditor runs in-run, so the run's
   * `TokenTracker` (as a sink, via `asUsageSink()`) is threaded in here
   * and `runJudge` passes it to `callLlm` so the judge's LLM spend lands
   * in `RunMetrics`. Optional — a caller that omits it still runs, just
   * with the judge's spend unaccounted. */
  usageSink?: LlmUsageSink
  /** Forced-tool name. Defaults to `AUDITOR_TOOL_NAME` (`submitAudit`) so
   * the auditor callers are unchanged; a different one-shot judge (the
   * dedup judge — the third such judge, the rule-of-three extraction)
   * passes its own (`submitDedupVerdict`). Parameterized here
   * rather than forking `runJudge` per CLAUDE.md's rule-of-three. */
  toolName?: string
  /** AI-SDK telemetry + log label. Defaults to `agent:auditor:<kind>`.
   * The dedup judge passes `agent:dedupJudge` so its spend attributes to a
   * distinct agent in `RunMetrics` (`canonicalAgentName` keeps the first
   * segment after `agent:`). */
  agentLabel?: string
}

/** A single score about to be posted under `ctx.runId`. */
export interface AuditorScore {
  name: string
  value: number
  /** Optional rationale. Stored alongside the score in the debug UI —
   * the load-bearing "tell me why this test got a 1" affordance for
   * the auditor. */
  comment?: string
}

/**
 * Issue a single judge call: build the forced tool from the schema,
 * call `callLlm`, return the parsed args. Returns `null` on:
 *   - any thrown error from `callLlm` (network, rate limit after the
 *     wrapper exhausted its backoff, parsing failure inside AI SDK)
 *   - the model didn't emit a `submitAudit` tool call (extremely rare
 *     because we force it, but the type-narrowing branch matters)
 *   - the answer has nothing usable in it (see `checkJudgeAnswer`)
 *
 * Callers handle `null` by logging warn + skipping the score post.
 * Never throws — the stage runner's try/catch is defense in depth,
 * not the primary error path.
 */
export async function runJudge<T>(
  req: RunJudgeRequest<T>,
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): Promise<T | null> {
  // Tool name + label default to the auditor's; a non-auditor judge
  // (dedup) overrides both. The tool object is keyed by this name
  // and the result is read back under it, so they must match — the local
  // const keeps registration and lookup in lock-step.
  const toolName = req.toolName ?? AUDITOR_TOOL_NAME
  const auditTool = tool({
    description:
      'Submit the structured result. Call this once with the full structured output; do not respond with prose.',
    inputSchema: req.schema,
  })
  // `agent:auditor:<kind>` per the shared telemetry naming standard —
  // composed once so the call-site label and the log-line prefix stay
  // in lock-step. Overridable for non-auditor judges.
  const agentLabel = req.agentLabel ?? `agent:auditor:${req.ctx.kind}`
  const totalAttempts = resolveJudgeToolCallRetries() + 1
  try {
    // A MISSING forced-tool call (the model answered with prose) is a
    // transient provider miss — distinct from a schema-INVALID result, which is
    // deterministic at temperature 0 and so is NOT re-asked.
    // Retry a bounded number of times before giving up. A thrown `callLlm`
    // error is NOT retried here — it propagates to the `catch` below.
    let toolCall: { toolName: string; args: unknown } | undefined
    let attemptsMade = 0
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      attemptsMade = attempt
      // A prose reply to a forced call makes the SDK throw rather than
      // return an empty list. That is the same miss as no tool call, so it
      // gets the same retries; any other throw still ends the judge below.
      const result = await callLlm<ToolSet>({
        billing: req.billing,
        model: req.model,
        systemPrompt: req.systemPrompt,
        userPrompt: req.userPrompt,
        tools: { [toolName]: auditTool },
        toolChoice: { toolName },
        temperature: req.temperature,
        agent: agentLabel,
        // Attach the judge's generation to the run trace so the
        // auditor's LLM call nests alongside the run's phase + tool
        // spans rather than landing as an orphan. The run trace's id
        // equals the run id by convention. Parentage WITHIN the trace
        // (nesting under the surrounding `agent:auditor` span the
        // orchestrator opens) is derived automatically from the OTel
        // `parentSpanId` propagated from the active OTel context —
        // no metadata threading needed.
        traceId: req.ctx.runId,
        // Persist the judge's usage to the run's tracker so the
        // auditor's spend is accounted in RunMetrics like the agent loop's.
        usageSink: req.usageSink,
        // So a supplier fix that acts on this call says so in the run log.
        ...(log ? { log: (message: string) => log('debug', message) } : {}),
      }).catch((err: unknown) => {
        if (ToolChoiceViolationError.isInstance(err)) return { toolCalls: [] }
        throw err
      })
      // Match the forced tool by NAME across ALL returned tool calls —
      // not `toolCalls[0]` — so an auxiliary tool call emitted before
      // `submitAudit` can't make an index-0 read miss a valid call at index 1.
      toolCall = result.toolCalls.find(tc => tc.toolName === toolName)
      if (toolCall) break
      const isLast = attempt === totalAttempts
      // A retry is routine; only giving up is worth a warning.
      log?.(
        isLast ? 'warn' : 'info',
        `[${agentLabel}] judge returned no ${toolName} tool call ` +
          `(attempt ${attempt}/${totalAttempts}, model ${req.model})${isLast ? '' : ' — retrying'}`,
      )
    }
    // Record a scorer miss as a span EVENT (not an attribute) so it's
    // queryable in Phoenix without grepping the run log. An attribute would be
    // wrong here: `runJudge` is called multiple times per auditor span (once
    // per script), so a `setAttribute` would be overwritten to the last call's
    // value. Events accumulate — matching `recordCanonicalWriteFailure` below.
    // Only emitted when a retry actually happened (or the call exhausted), to
    // keep the happy path quiet. No-op when there is no active span.
    if (attemptsMade > 1 || !toolCall) {
      otelTrace.getActiveSpan()?.addEvent('judge.toolCallMiss', {
        stage: agentLabel,
        model: req.model,
        attempts: attemptsMade,
        recovered: Boolean(toolCall),
      })
    }
    if (!toolCall) {
      // Every try came back without the forced answer: the review didn't
      // run, the same as a failed call, and says so once.
      if (!req.agentLabel && log) logRunLineOnce(log, 'warn', reviewSkippedParts(req.ctx.kind, { kind: 'no-answer' }))
      return null
    }
    // Defensive re-validation. The AI SDK validates the model's
    // tool args against the schema, but it hands over an answer that fails
    // that check anyway, marked invalid. We do NOT re-ask: the auditor runs
    // at temperature 0, so a re-ask returns the same incomplete result and
    // the artifact would then NEVER get an audit. `checkJudgeAnswer` reads
    // values the model sent as text, keeps an answer whose problems are
    // below the top level (the downstream missing-score guards degrade
    // gracefully), and drops one with nothing usable in it.
    const checked = checkJudgeAnswer(req.schema, toolCall.args, { agentLabel, model: req.model }, log)
    // An answer with nothing usable in it: the review didn't run, the same
    // as no answer, and says so once.
    if (checked === null && !req.agentLabel && log) logRunLineOnce(log, 'warn', reviewSkippedParts(req.ctx.kind, { kind: 'no-answer' }))
    return checked
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // The supplier's own words can say anything, so they go on the trace,
    // never in the run log. A review the run makes says, in fixed words,
    // that it was skipped and why; another judge keeps a fixed warning.
    otelTrace.getActiveSpan()?.addEvent('judge.callFailed', { stage: agentLabel, model: req.model, error: msg.slice(0, 2000) })
    // Once per review: its calls share the stage's logger, so a review
    // whose every call fails says it once.
    if (!req.agentLabel && log) logRunLineOnce(log, 'warn', reviewSkippedParts(req.ctx.kind, skippedWhyOf(err)))
    else log?.('debug', `[${agentLabel}] judge call failed, so its answer was skipped`)
    return null
  }
}

/** Longest warning `checkJudgeAnswer` logs. A long list with a bad score in
 * every entry would otherwise flood the run log; the first fields are enough
 * to see what the model did. */
const MAX_JUDGE_WARNING_CHARS = 500

/** How many times to read text values and check again. The first pass reads
 * what the first check flagged; the second catches a number inside a list
 * that was itself sent as text. The third is a margin, not an expected path. */
const MAX_TEXT_READ_PASSES = 3

/** The kind of value a grader sent where the schema wanted something else.
 * Warnings name this, never the value: a grader's answer can quote customer
 * documents. */
function kindOf(value: unknown): string {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'list'
  switch (typeof value) {
    case 'object': return 'group'
    case 'string': return 'text'
    case 'number': return 'number'
    case 'boolean': return 'true/false'
    default: return 'other'
  }
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.length > 0 ? path.map(String).join('.') : '(root)'
}

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = root
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<PropertyKey, unknown>)[key]
  }
  return current
}

/** Write `value` at `path` inside `root`, which is the answer's private copy. */
function setValueAt(root: unknown, path: readonly PropertyKey[], value: unknown): void {
  const parent = valueAt(root, path.slice(0, -1))
  if (path.length > 0 && parent !== null && typeof parent === 'object') {
    ;(parent as Record<PropertyKey, unknown>)[path[path.length - 1]!] = value
  }
}

/** Text holding a plain number, such as " 3 " or "2.5", read as that number.
 * Empty text and words are not read: `Number('')` is 0, which would turn a
 * missing score into a real one. */
function readPlainNumber(text: string): number | undefined {
  const trimmed = text.trim()
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : undefined
}

/** Text holding a JSON list, read as that list. Nothing else is read. */
function readTextList(text: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function clip(message: string): string {
  return message.length > MAX_JUDGE_WARNING_CHARS
    ? `${message.slice(0, MAX_JUDGE_WARNING_CHARS - 1)}…`
    : message
}

/**
 * Check a grader's answer against its schema and decide whether it is usable.
 *
 * Some models send a number or a whole list as text (`"3"`, `"[{...}]"`).
 * Where the schema wanted a number or a list and got text holding one, the
 * text is read and the answer checked again. A read value is kept only when
 * it passes that field's own check; otherwise the text goes back, so "7"
 * for a 0 to 4 score or "2.5" for a whole number stays text rather than
 * becoming a number a stage would trust. Then:
 *   - it passes: returned.
 *   - it fails only below the top level, such as one unreadable score:
 *     returned with a warning, as before. Each stage keeps its own handling.
 *   - it is not a group of fields, or a top-level list or group is missing or
 *     has the wrong type: null, with a warning. A stage that walks that field
 *     would crash on it, and every stage already skips the grade on null.
 *
 * Whatever is returned is the answer as sent with text values read, not the
 * schema's parsed copy, so fields the schema doesn't name are kept as before.
 */
function checkJudgeAnswer<T>(
  schema: ZodType<T>,
  args: unknown,
  label: { agentLabel: string; model: string },
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): T | null {
  // A private copy: values read from text are written back into it, and the
  // tool call it came from belongs to the AI SDK.
  const answer: unknown = args === undefined ? undefined : structuredClone(args)
  const readPaths: string[] = []
  // Paths whose read value failed its own check and went back to text; not
  // read again on a later pass.
  const leftAsText = new Set<string>()
  let parsed = schema.safeParse(answer)
  for (let pass = 0; pass < MAX_TEXT_READ_PASSES && !parsed.success; pass++) {
    const reads: Array<{ path: readonly PropertyKey[]; text: string }> = []
    for (const issue of parsed.error.issues) {
      if (issue.code !== 'invalid_type' || issue.path.length === 0) continue
      if (leftAsText.has(formatPath(issue.path))) continue
      const current = valueAt(answer, issue.path)
      if (typeof current !== 'string') continue
      const read =
        issue.expected === 'array'
          ? readTextList(current)
          : issue.expected === 'number' || issue.expected === 'int'
            ? readPlainNumber(current)
            : undefined
      if (read === undefined) continue
      setValueAt(answer, issue.path, read)
      reads.push({ path: issue.path, text: current })
    }
    if (reads.length === 0) break
    parsed = schema.safeParse(answer)
    const stillFailing = new Set(parsed.success ? [] : parsed.error.issues.map(i => formatPath(i.path)))
    let reverted = false
    for (const { path, text } of reads) {
      const key = formatPath(path)
      if (stillFailing.has(key)) {
        setValueAt(answer, path, text)
        leftAsText.add(key)
        reverted = true
      } else {
        readPaths.push(key)
      }
    }
    if (reverted) parsed = schema.safeParse(answer)
  }

  if (readPaths.length > 0) {
    log?.('debug', clip(`[${label.agentLabel}] read values sent as text (model ${label.model}): ${readPaths.join(', ')}`))
  }
  if (parsed.success) return answer as T

  const issues = parsed.error.issues
  const fields = [...new Set(issues.map(i => `${formatPath(i.path)} (${kindOf(valueAt(answer, i.path))})`))].join(', ')
  const unusable =
    answer === null ||
    typeof answer !== 'object' ||
    Array.isArray(answer) ||
    issues.some(
      i => i.code === 'invalid_type' && i.path.length === 1 && (i.expected === 'array' || i.expected === 'object'),
    )
  if (unusable) {
    log?.('debug', clip(`[${label.agentLabel}] judge output unusable, skipped (model ${label.model}): ${fields}`))
    return null
  }
  log?.(
    'debug',
    clip(
      `[${label.agentLabel}] judge output failed schema validation (returned anyway, degrades downstream) ` +
        `(model ${label.model}): ${fields}`,
    ),
  )
  return answer as T
}

/**
 * Emit a distinct, queryable signal when a stage auditor's canonical
 * (Mongo) score write fails. The stage still logs the failure to
 * the run log and continues — the auditor is best-effort and must never
 * crash the run — but a failed canonical write previously vanished into
 * the run log (one such failure once went unnoticed for weeks). This
 * records an OTel span event on the active auditor span so the failure
 * is visible in the observability dashboards, named by stage + run, not
 * only buried in a run-log line. No-op when there is no active span.
 */
export function recordCanonicalWriteFailure(
  stage: 'planner' | 'generator' | 'healer',
  runId: string,
  err: unknown,
): void {
  otelTrace.getActiveSpan()?.addEvent('auditor.canonicalWriteFailed', {
    stage,
    runId,
    error: writeErrorName(err),
  })
}

/**
 * How a failed score write is named in logs and traces: the error's name,
 * never its message. A write error can quote the document it was writing,
 * and that document holds the review's text, which may hold the
 * customer's words.
 */
export function writeErrorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

/**
 * Post a batch of per-dimension scores against the run trace via the
 * observability provider. Each score becomes a separate
 * `provider.recordScore(...)` call keyed by `ctx.runId` so dashboards
 * group-by-run views light up. Failures are best-effort: a thrown
 * error on one score is logged warn and the loop continues — one
 * malformed dimension shouldn't drop the rest.
 *
 * No-op when scores is empty or the provider is disabled. The provider
 * itself handles the "disabled" short-circuit; this loop only catches
 * unexpected throws.
 */
export async function postScores(
  ctx: { runId: string },
  scores: AuditorScore[],
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): Promise<void> {
  if (scores.length === 0) return
  const provider = getProvider()
  if (!provider.enabled) return
  for (const s of scores) {
    try {
      await provider.recordScore({
        runId: ctx.runId,
        name: s.name,
        value: s.value,
        ...(s.comment ? { comment: s.comment } : {}),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log?.('debug', `[auditor] failed to post score ${s.name}=${s.value}`, String(msg))
    }
  }
}
