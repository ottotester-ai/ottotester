/**
 * AgentRunner — executes an LLM agent loop with MCP tool calls.
 *
 * This is a generic runner that works with any agent prompt. It:
 * - Sends system + user prompts to the LLM
 * - Handles tool calls via PlaywrightMcpClient
 * - Tracks token usage
 * - Reports progress
 * - Handles rate limiting with exponential backoff
 * - Limits iterations to prevent runaway loops
 *
 * The per-iteration LLM call routes
 * through Vercel AI SDK v5's `generateText` instead of OpenAI's native
 * `chat.completions.create`. It reaches `generateText`
 * via the single LLM gate (`callLlm`, `infrastructure/llm/index.ts`) —
 * the one chokepoint every text-LLM call goes through, so the runner's
 * iterations are normalized + accounted like every other call. The gate
 * was extended to accept the agent loop's call shape
 * (`messages` / `abortSignal` / `maxOutputTokens` / `stopWhen`) while
 * staying SINGLE-SHOT: the runner keeps its explicit `while (iter < cap)`
 * loop with `stopWhen: isStepCount(1)` per call, rather than letting the
 * gate or the AI SDK manage the loop via `stopWhen + prepareStep`.
 *
 * Why the runner — not the gate, not the AI SDK — still owns the loop:
 *   1. The runner mutates per-iteration state (snapshot trimming via
 *      `compactContextIfNeeded`, near-budget nudges, cancellation
 *      checks, rate-limit backoff) BEFORE every model call. AI SDK's
 *      managed loop fires those hooks via `prepareStep`, which would
 *      force inverting all of them through callbacks.
 *   2. Per-iteration tool-span emission needs the runner to
 *      observe each tool call before the next model step is built; the
 *      AI SDK's managed loop runs tool execution internally and only
 *      emits at step boundaries.
 *   3. The gate stays single-shot per its locked contract: it owns the
 *      CALL (model resolution, telemetry, cross-provider usage
 *      normalization + accounting), not the LOOP. The loop concerns
 *      (cancellation, tool dispatch, span emission) stay here in the
 *      runner rather than leaking into a layer meant to hide them.
 *
 * Tools today come in two shapes:
 *   - MCP tools from `PlaywrightMcpClient.getSdkToolSchemas()` — OpenAI
 *     `ChatCompletionTool` shape; the runner converts them to AI SDK
 *     `dynamicTool` instances on the fly so the SDK can list/validate
 *     them. Execution still flows through `mcpClient.callTool` — the
 *     runner skips the AI SDK's `execute` path because we need to emit
 *     the tool span around the call, surface MCP timeouts as a hard
 *     fail, and keep the existing handler/dispatch shape.
 *   - `additionalTools` (planner/generator/healer `done`, edit_test_file,
 *     auth tools) — same OpenAI shape, same conversion. Execution flows
 *     through `additionalToolHandler` for the same reasons.
 *
 * Token usage: the gate returns `result.usage` as a `NormalizedUsage`
 * (cross-provider cache already folded in). The runner records it
 * via `TokenTracker.recordCall(this.iteration + 1, usage, …)`, preserving
 * the per-iteration label in the usage log; it does NOT use the gate's
 * `usageSink` (that path hardcodes iteration 0 for one-shot callers).
 */
import { writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import {
  isStepCount,
  dynamicTool,
  jsonSchema,
  type ToolSet,
  type ModelMessage,
  type AssistantModelMessage,
  type ToolModelMessage,
} from 'ai'
import { trace, SpanStatusCode } from '@opentelemetry/api'
import { callLlm, resolveMaxOutputTokens, ModelSpendingRefusedError, supplierErrorText } from '@server/infrastructure/llm/index.js'
import { spendingRefusal } from '@server/application/entitlement/refusal.js'
import {
  isPromptCacheEnabled,
  promptCacheBreakpointFor,
} from '@server/infrastructure/llm/promptCache.js'
import { resolveSnapshotWindow, resolveContextSoftTrimChars, resolveAgentLlmCallSeconds, resolveMaxToolResponse } from './resolveAgentConfig.js'
import { secondsInWords } from '@ottotester/shared-types'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'
import type { TokenTracker } from './tokenTracker.js'
import type { LogFn } from './types.js'
import { isFunctionTool } from './openaiToolCall.js'
import type { Agent } from '@server/infrastructure/observability/index.js'
import { readSetting, DEFAULT_MODEL_NAMES } from '@server/infrastructure/llm/supplierSettings.js'
import { sanitizeBearers } from '@server/infrastructure/crypto/sanitizeBearers.js'
import { agentSaidParts, agentStepParts, errorText, logRunLine, supplierSaid, type RunLogParts, type RunLogResult, type RunLogStage } from '@server/application/pipeline/runLogLines.js'

/** Hidden values shorter than this are left in what the model sees, the
 * same floor the trace redaction uses (`registerActiveBearers`). A two- or
 * three-character value matches unrelated text, such as the element refs
 * (`e123`) a page snapshot is built on, and scrubbing it would break them. */
const MIN_HIDDEN_VALUE_LENGTH = 4

/** The limit for an agent that passes none of its own. The planner,
 * generator and healer each pass theirs from the budget resolver, so
 * this reads no setting: the shared one it used to read is retired. */
const DEFAULT_MAX_ITERATIONS = 50
/** Hard backstop ceiling for context size — old non-snapshot tool
 * results are trimmed no later than this. The earlier, tunable soft
 * trigger lives in `resolveContextSoftTrimChars()`. */
const MAX_CONTEXT_CHARS = parseInt(process.env.MAX_CONTEXT_CHARS || '100000')
// How many recent replies with a page snapshot stay in full (older ones
// have their snapshot stubbed) is an operator cap — read per call via
// `resolveSnapshotWindow()` (AppSettings doc → SNAPSHOT_WINDOW env →
// built-in 3) so a Global-Admin change takes effect on the next run. The
// per-reply cut is `resolveMaxToolResponse()`.
const API_CALL_DELAY_MS = parseInt(process.env.API_CALL_DELAY_MS || '3000')
const RATE_LIMIT_BACKOFF_MS = parseInt(process.env.RATE_LIMIT_BACKOFF_MS || '30000')
/** Cap for tool input/output payloads attached as span attributes. Keeps
 * exported spans bounded so a single large MCP result doesn't bloat the
 * OTel envelope; the runner still threads the full content back to the LLM
 * (subject to `truncateToolResult`). */
const TOOL_SPAN_ATTR_MAX = 1024

/** Module-level OTel tracer. The name is the conventional
 * `instrumentation library` identifier and shows up in exported spans;
 * `ottotester` matches the application identity used elsewhere in
 * observability (env tag, Langfuse release, etc.). */
const tracer = trace.getTracer('ottotester')

/** Truncate a string to `max` characters, appending a marker when
 * truncation occurred. Used to bound span attributes (`tool.args`,
 * `tool.result`) so a single large payload doesn't blow up the
 * exported OTel envelope. */
function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + '...truncated'
}

/** Log level for activity log verbosity */
export type LogLevel = 'info' | 'debug' | 'trace'

const DEFAULT_LOG_LEVEL: LogLevel = (process.env.LOG_LEVEL as LogLevel) || 'info'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Thrown when a `generateText` call exceeds the time limit in effect
 * (`resolveAgentLlmCallSeconds`). `makeLlmCallWithTransientRetry`
 * tries the step again from the shared retry allowance, using a step each
 * time. When the tries run out, the agent loop surfaces a plain-language
 * error to the operator, with how many tries the step had, and returns a
 * `stopReason: 'error'` result.
 *
 * Carries facts, not a diagnosis. The aborted call returned nothing, so it
 * can't say why it ran long; the agent loop words the message from these
 * fields and from the agent's earlier finished calls (`timeoutMessage`). */
export class LlmCallTimeoutError extends Error {
  /** How many times the step was tried before giving up. Set by the retry
   * when it rethrows; 1 when the step was not retried. */
  attempts = 1
  constructor(
    readonly timeoutMs: number,
    readonly agentName: string,
    readonly iteration: number,
  ) {
    super(`The ${agentName} agent's AI call ran past its ${Math.round(timeoutMs / 1000)}s time limit on step ${iteration + 1}.`)
    this.name = 'LlmCallTimeoutError'
  }
}

/** The agent's most recent finished calls in a row that were cut off at
 * the output limit, and the completion tokens they returned in all. A call
 * that finished any other way starts it over at zero. */
export interface CutOffStreak {
  calls: number
  tokens: number
}

/**
 * What the run says when an agent's AI call runs out of time.
 *
 * The timed-out call itself records nothing, so the only evidence is the
 * agent's own earlier finished calls. When the latest of them were cut off
 * at the output limit, the model is writing or thinking more than the
 * limit allows, and a longer time limit only lets it spend longer doing
 * that: the message says so and points at the model. Otherwise nothing
 * came back from the supplier, and a stall is the likely cause, so the
 * message points at the supplier and the time limit. Both name the setting
 * by its label on the screen, not its variable. Exported for its test.
 */
export function timeoutMessage(err: LlmCallTimeoutError, streak: CutOffStreak, outputLimit: number): string {
  const fact = err.message
  if (streak.calls > 0) {
    const calls = streak.calls === 1 ? 'Its last finished call was' : `Its last ${streak.calls} finished calls were each`
    return `${fact} ${calls} cut off at the output limit of ${outputLimit.toLocaleString('en-US')} tokens `
      + `(${streak.tokens.toLocaleString('en-US')} tokens in all), so the model is most likely writing or thinking `
      + 'more than the limit allows, not the AI supplier stalling. A longer time limit won\'t help. '
      + 'Try a different model for this agent on Global Admin, AI Models, Assignments.'
  }
  return `${fact} Nothing came back, so the AI supplier may have stalled. If this keeps happening, check the `
    + 'supplier\'s status, or raise "Time limit for one AI answer" on Global Admin, AI Models, Budgets & caps.'
}

/**
 * A browser action ran past the run's "Time limit per browser action", so
 * the run stops. The runner reports the action as `failure:
 * 'browserTimeout'`; the planner and the writer turn that into this.
 *
 * Stopping, not skipping to the next test: an action that slow usually
 * means the site is slow for every test in the run, so going on would
 * spend the same wait and the same AI calls again. The message is the
 * plain reason the run saves and the run page shows (`runFailureReason`),
 * and it names the setting to change.
 */
export class BrowserStepTooSlowError extends Error {
  constructor(limitMs: number, where: { testName: string } | 'planning') {
    const during = where === 'planning' ? 'while planning' : `while writing "${where.testName}"`
    super(
      `A browser action took longer than ${secondsInWords(limitMs / 1000)} ${during}, so the run stopped. ` +
      'If the site is slow, raise the time limit per browser action in the run settings and run again.',
    )
    this.name = 'BrowserStepTooSlowError'
  }
}

/** Sent when an iteration produced no tool call for an ordinary reason —
 * the model wrote prose, or returned nothing. Unchanged from the original nudge. */
export const GENERIC_NO_TOOL_CALL_NUDGE =
  'Continue with your task. Use the available tools to make progress.'

/** Sent when an iteration produced no tool call because it was CUT OFF at the
 * output ceiling.
 *
 * Distinct from the generic nudge on purpose. A truncated turn carries the
 * model's complete reasoning and zero work — reasoning is emitted before the
 * tool call — and the model cannot tell it was cut off. Told only to
 * "continue", it has every reason to keep deliberating and be cut off again,
 * which is how one prod healer spent four iterations and produced no repair.
 * So this names the cause and asks for the action instead. */
export const TRUNCATED_RESPONSE_NUDGE =
  'Your previous response was cut off because it reached the output token limit '
  + 'before you emitted a tool call. Do not continue reasoning — act on the thinking '
  + 'you have already done and call the appropriate tool now.'

/** Whether an iteration ended by hitting the output ceiling rather than by
 * finishing. `'length'` is the SDK's cross-provider signal for it. */
export function isTruncatedResponse(finishReason: string | undefined): boolean {
  return finishReason === 'length'
}

/**
 * Whether a tool call's arguments are one JSON object, the only shape a
 * tool can run with and a supplier accepts back in the history.
 *
 * A model now and then writes arguments that don't parse. The AI SDK then
 * keeps the raw text as the call's input rather than failing the reply.
 * Run, the tool would get that text. Sent back in the history, the
 * OpenRouter client writes it as a quoted string, and the model's maker
 * refuses the whole next request, which used to end the run. So a call
 * like that is never run and never sent back as it came (see
 * `withObjectToolArgs`). Exported for its test.
 */
export function isJsonObjectArgs(args: unknown): args is Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
}

/** The result a malformed tool call gets in place of running, so the model
 * knows its call did nothing and why. Fixed words: nothing of the call's
 * own text is copied. */
export function malformedToolCallNote(toolName: string): string {
  return `Your call to ${toolName} was not run: its arguments were not valid JSON. `
    + 'Call it again with its arguments as one JSON object.'
}

/** The result a call cut short by the output limit gets in place of
 * running. Asking for valid JSON here, as for an ordinary malformed call,
 * gets the same oversized call back and the same cut-off, so this asks
 * the model to write less in one reply instead. Fixed words. */
export function cutOffToolCallNote(toolName: string, outputLimit: number): string {
  return `Your call to ${toolName} was not run: your reply reached the output limit of `
    + `${outputLimit.toLocaleString('en-US')} tokens before the call was complete. Write less in one reply: `
    + 'think more briefly before you call a tool, and send less in one call.'
}

/** Why an agent stopped when the model kept sending malformed tool calls,
 * past the retry allowance. */
export const MALFORMED_TOOL_CALLS_STOP = "The model kept sending tool calls whose arguments weren't valid JSON."

/** The same stop when the reply that ended it was cut off at the output
 * limit. It names only that reply's cut-off: the count behind the stop
 * doesn't tell cut-off replies from ordinary malformed ones. */
export function cutOffToolCallsStop(outputLimit: number): string {
  return 'The model kept sending incomplete or invalid tool calls. '
    + `Its last reply reached the output limit of ${outputLimit.toLocaleString('en-US')} tokens.`
}

/** The run log's warning for a reply cut off at the output limit: which
 * step, the limit, what the cut cost, and how much of it was thinking,
 * which tells a model that thought for the whole budget from one
 * that wrote an enormous reply. Metadata only, never model text. */
export function cutOffWarning(iteration: number, outputLimit: number, thinkingTokens: number, whatWasCut: string): string {
  return `Iteration ${iteration + 1} was cut off at the output limit (${outputLimit} tokens) ${whatWasCut}`
    + (thinkingTokens > 0
      ? `. ${thinkingTokens.toLocaleString()} of them were spent thinking.`
      : '. None of them were spent thinking, so the model was writing.')
}

/** Why an agent stopped when the supplier refused a request over a
 * malformed tool call in its history. */
export const MALFORMED_TOOL_CALL_REFUSED =
  "The model sent a tool call whose arguments weren't valid JSON, and the AI supplier refused it."

/**
 * True for a supplier's refusal of a request whose history holds a tool
 * call with arguments that aren't JSON: status 400, and a message naming
 * `function.arguments` and JSON, read with `supplierErrorText` so a
 * refusal an aggregator forwards in its body is read too. Narrow on
 * purpose: any other 400 is a request we built wrong and keeps the
 * supplier's own words. Not retried: a resend carries the same history.
 * Exported for its test.
 */
export function isMalformedToolCallRefusal(err: unknown): boolean {
  const e = err as { statusCode?: number; status?: number } | null
  if ((e?.statusCode ?? e?.status) !== 400) return false
  const text = supplierErrorText(err)
  return /function\.arguments/i.test(text) && /json/i.test(text)
}

/** `message` with every tool call's input as one JSON object: a malformed
 * call's raw text becomes `{}`. The call is kept, not dropped, so the
 * result that tells the model about it still answers a call. */
function withObjectToolArgs(message: AssistantModelMessage): AssistantModelMessage {
  if (typeof message.content === 'string') return message
  if (!message.content.some(p => p.type === 'tool-call' && !isJsonObjectArgs(p.input))) return message
  return {
    ...message,
    content: message.content.map(p => (p.type === 'tool-call' && !isJsonObjectArgs(p.input) ? { ...p, input: {} } : p)),
  }
}

/** Thrown when the operator's cancel fires DURING an in-flight `generateText`
 * call. Without an AbortSignal propagated into the SDK, cancellation
 * could previously only take effect AFTER the call completed — observed
 * adding 3+ minutes of lag on a hung run. */
export class LlmCallCancelledError extends Error {
  constructor(agentName: string, iteration: number) {
    super(
      `The ${agentName} agent's LLM call on iteration ${iteration + 1} was canceled by the operator.`,
    )
    this.name = 'LlmCallCancelledError'
  }
}

/** Bounded re-asks for a TRANSIENT LLM response error the AI SDK does
 * not retry — a malformed/empty provider response body (the "Invalid
 * JSON response" a provider returns when its HTTP body isn't valid
 * JSON), a dropped connection, or a 5xx. Read at call time so a deploy
 * can tune it without a rebuild; default 2. The motivating failure:
 * one bad response on iteration 28 of a generation discarded the whole
 * 28-iteration run. Also how many replies with only malformed
 * tool calls the model may send before the agent stops (`isJsonObjectArgs`). */
function resolveMaxLlmRetries(): number {
  const n = parseInt(process.env.MAX_AGENT_LLM_RETRIES || '2', 10)
  return Number.isFinite(n) && n >= 0 ? n : 2
}
const TRANSIENT_RETRY_BACKOFF_MS = 1500
/** How often the wait before a retry checks for a cancel, so a cancel
 * during the wait stops the agent within a second. */
const RETRY_WAIT_CANCEL_CHECK_MS = 250

/**
 * True when `err` is a TRANSIENT LLM-response failure worth re-asking:
 * a response that arrived but could not be read (a malformed or empty
 * body), a dropped connection, or a 5xx. Deliberately NARROW and
 * POSITIVE — it returns false (fatal, no retry) for cancellation and
 * wall-clock timeout (handled separately), for 4xx including 429 (auth
 * and bad request are fatal; 429 has its own backoff path in the loop's
 * catch), and for anything it does not recognize.
 *
 * The subtle case is a SUCCESS status that still threw. When a provider
 * returns a 2xx but a body the SDK cannot parse or validate, the AI SDK
 * raises an error carrying that SUCCESS status code and wraps the real
 * parse/validation error in `cause`. Treating a numeric status as
 * transient only when it is 5xx calls that 200 fatal before the message
 * is ever read, which is how one unreadable reply used to discard a whole
 * multi-iteration run. So a 2xx that surfaced as an error IS transient,
 * and the matchable description is looked for on both the top-level
 * message and `cause`.
 *
 * Exported for unit testing.
 */
export function isTransientLlmResponseError(err: unknown): boolean {
  if (err instanceof LlmCallCancelledError || err instanceof LlmCallTimeoutError) return false
  const e = err as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } }
  const status = e?.statusCode ?? e?.status
  if (typeof status === 'number') {
    if (status >= 500 && status < 600) return true
    // A success status that still threw means the HTTP call succeeded but
    // the body could not be read — a malformed response, which is transient.
    if (status >= 200 && status < 300) return true
    // 4xx (auth, bad request, 429) is fatal or handled on its own path.
    if (status >= 400 && status < 500) return false
    // Any other numeric status falls through to the message check below.
  }
  const msg = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`.toLowerCase()
  return /invalid json|json[ -]?parse|could not parse|unexpected (token|end)|no object generated|empty (model )?response|malformed response|response body|fetch failed|terminated|socket hang ?up|econnreset|etimedout|network error/.test(msg)
}

/**
 * A safe, content-free description of an LLM-call error for the run log.
 * Names WHAT failed and its shape, never the response itself: these
 * bodies routinely carry the tested page's content and the login
 * identifier, so logging the body or any parsed value would leak exactly
 * what the rest of the system keeps out of the prompt. What it does emit:
 * the HTTP status, the wrapped cause's type, the response content-type,
 * and a shape hint — a parse failure's body length and whether the body
 * starts like JSON or HTML, or a schema-validation failure's field paths
 * (field names only, never their values).
 *
 * Exported for unit testing that it never echoes body content.
 */
export function describeLlmResponseError(err: unknown): string {
  const e = err as {
    statusCode?: number; status?: number; name?: string; responseHeaders?: unknown
    cause?: { name?: string; text?: unknown; cause?: { issues?: Array<{ path?: unknown }> } }
  }
  const parts: string[] = []
  const status = e?.statusCode ?? e?.status
  if (typeof status === 'number') parts.push(`status=${status}`)
  parts.push(`cause=${e?.cause?.name ?? e?.name ?? 'unknown'}`)

  const contentType = readContentType(e?.responseHeaders)
  if (contentType) parts.push(`contentType=${contentType}`)

  const text = e?.cause?.text
  if (typeof text === 'string') {
    // Body LENGTH and the first non-space char are structure, not content:
    // enough to tell a truncated JSON body from an HTML error page.
    parts.push(`bodyLen=${text.length}`)
    const first = text.trimStart().charAt(0)
    parts.push(`bodyShape=${first === '{' || first === '[' ? 'json' : first === '<' ? 'html' : 'other'}`)
  } else {
    // Schema-validation failure: the field PATHS say what was wrong without
    // the values that failed. Capped so a deeply-broken body stays one line.
    const issues = e?.cause?.cause?.issues
    if (Array.isArray(issues) && issues.length > 0) {
      const fields = issues
        .map(i => (Array.isArray(i?.path) ? i.path.join('.') : ''))
        .filter(Boolean)
        .slice(0, 5)
        .join(',')
      if (fields) parts.push(`fields=${fields}`)
    }
  }
  return parts.join(' ')
}

/** Read `content-type` off whatever shape the SDK attached response
 * headers as, a `Headers` instance or a plain record. A header name and a
 * content-type are not sensitive; the body they described is, and is never
 * read here. */
function readContentType(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const asHeaders = headers as { get?: (name: string) => string | null }
  if (typeof asHeaders.get === 'function') return asHeaders.get('content-type') ?? undefined
  const rec = headers as Record<string, string>
  return rec['content-type'] ?? rec['Content-Type'] ?? undefined
}

export interface AgentRunnerOptions {
  /** PlaywrightMcpClient for tool execution. Optional: agents that
   * only use `additionalTools` (e.g. the healer)
   * can omit this entirely so we don't spawn an unused browser. */
  mcpClient?: PlaywrightMcpClient
  /** Token tracker for usage metrics */
  tokenTracker: TokenTracker
  /** System prompt defining the agent's role */
  systemPrompt: string
  /** Agent identifier — must be a valid `Agent` since it's used as
   * the agent tag on tool spans and as the
   * generationName prefix on LLM-call observations. */
  agentName: Agent
  /** Run directory for debug logs */
  runDir: string
  /** Optional: additional tools to include (merged with MCP tools).
   * OpenAI-shaped (`ChatCompletionTool`) for back-compat — the runner
   * converts to AI SDK shape internally. Existing factories
   * (`getPlannerDoneTool`, `getEditTestFileTool`, etc.) keep producing
   * OpenAI shape until Stage 1 Agent A migrates them. */
  additionalTools?: ChatCompletionTool[]
  /** Optional: handler for additional tools (returns tool result string) */
  additionalToolHandler?: (name: string, args: Record<string, unknown>) => Promise<string>
  /** Tools whose answers reach the model but are left out of this agent's
   * debug file and run log, such as `read_test_mailbox`, whose answer is an
   * email's text, links and code, and the planner's `done`, whose refusal
   * quotes the plan's checks. The logs say only how long the answer was.
   * A tool's arguments are `unloggedToolArgs`; given words anywhere are
   * `doNotLog`. */
  unloggedToolResults?: readonly string[]
  /** Tools whose arguments are left out of this agent's debug file and run
   * log, such as `report_app_unavailable`, whose description of the page
   * may hold a value nobody listed as hidden, and the planner's `done`,
   * whose arguments are the plan in the customer's words. Covers the tool
   * summary, the trace, the debug file's iteration entry and its final
   * `done` dump. Its handler logs a cleaned copy itself where it needs one. */
  unloggedToolArgs?: readonly string[]
  /** The test this agent works on, when it works on one (the writer and
   * the repairer each run once per test). Its run log lines name it. */
  testName?: string
  /** Values this agent must never see, read again for every tool result:
   * the run's sign-in passwords and tokens, and the secret values of the
   * Test Data Sets it reads, including any `fill_from_test_data` typed
   * (`AgentContext.hiddenValues`). Each is replaced with `***` in the prompt
   * and in every tool result before the model, the debug file, the run log
   * or the tool's trace span gets it. Needed because a page snapshot shows
   * what was typed into a plain text field, so a secret OttoTester typed
   * would otherwise come back to the model on the next snapshot. */
  hiddenValues?: () => ReadonlyArray<string>
  /**
   * Optional: per-tool precondition guards. Keyed by tool name. The
   * runner consults this map BEFORE dispatching a tool call (whether MCP
   * or additional). When a precondition returns a non-null string, that
   * string is used as the tool result and the actual tool call is
   * skipped — the LLM sees the precondition's message and can retry on
   * the next iteration. Returning `null` lets the call proceed
   * normally.
   *
   * Used by the generator to enforce the
   * `await test.step(...)` convention and the assertion-ratio cap on
   * `generator_write_test` before the Playwright MCP server actually
   * writes the spec to disk.
   */
  toolPreconditions?: Record<
    string,
    (args: Record<string, unknown>) => string | null
  >
  /** Optional: callback when agent produces a result (for progress updates) */
  onResult?: (result: AgentResult) => void
  /** Optional: logging function. The third `details` argument
   * carries an expand-on-demand "thinking" payload — see `LogFn`. */
  log?: LogFn
  /** Ask this agent's model to think less.
   *
   * Opt-in, and set at the three construction sites that loop against a
   * browser or across iterations: the generator, the healer and the
   * planner. Their loop already deliberates, so per-call thinking
   * largely repeats it and is paid for on every one of twenty-plus
   * iterations. Left unset for the judges, which grade once with no
   * loop to recover from a worse call.
   *
   * Separate from the answer reserve, which the gate applies to every
   * call whether or not this is set. */
  reduceThinking?: boolean
  /** Optional: cancellation check */
  isCancelled?: () => boolean
  /** Optional: model override */
  model?: string
  /** Optional: temperature override */
  temperature?: number
  /** Optional: log level for iteration details (info, debug, trace). Default from env or 'info' */
  logLevel?: LogLevel
  /**
   * Optional: per-agent iteration cap. Falls back to a fixed 50. Use this to give planning-style agents a tighter budget
   * than generation/healing agents so a runaway planner can't burn the full
   * generation budget on exploration.
   */
  maxIterations?: number
  /**
   * Optional: the run id to tag the per-iteration LLM generation spans
   * with. The runner threads this through the gate, which records it on
   * every call's spans (see `buildTelemetryOptions`), so each
   * generation can be found under the run alongside the phase + tool spans
   * the Langfuse SDK path already produces. The run trace's id
   * equals the `runId` on `AgentContext` by convention (see
   * `startRunTrace` in `infrastructure/observability/langfuse.ts`).
   * Callers inside an `AgentContext` pass `traceId: ctx.runId`;
   * generations land orphaned otherwise.
   *
   * No `parentObservationId` companion: parentage WITHIN a trace is
   * derived by langfuse-vercel from the OTel `parentSpanId` on the
   * AI SDK telemetry span, which inherits from the active OTel
   * context at `generateText` time. Callers control nesting by
   * opening the right `agent:*` span and running the runner inside
   * its context — `runGeneratorPhase`, `runPlannerPhase`, and
   * `runHealerPhase` all do this via `otelContext.with(agentSpanCtx,
   * ...)`.
   */
  traceId?: string
  /**
   * Optional: notification context for `agent.budget_tripped`
   * fan-out. When set, the runner fires a workspace-
   * scoped notification on the `max_iterations` exit path so
   * operators can see which agent halted and where.
   *
   * Optional because not every AgentRunner consumer is workspace-
   * scoped (e.g. tests construct runners without a workspace).
   * Without it, the existing warn log stays the only signal.
   */
  notifyContext?: {
    workspaceId: string
    runId: string
    applicationId?: string
    variantId?: string
  }
  /**
   * Optional: the organization whose account pays for this agent's model
   * calls.
   *
   * Only a deployment that hosts customers and holds a signing key uses it:
   * the note on each gateway request names this organization, and the
   * account service resolves it to the account it charges. Everywhere else
   * it is carried and ignored.
   *
   * Separate from `notifyContext` rather than added to it. That one exists
   * to address a notification, and a field deciding who gets billed has no
   * business riding inside it: the two are set by different callers for
   * different reasons and will drift apart the first time one is optional
   * and the other is not.
   *
   * Required: every runner works for an organization, and a runner that
   * forgot which one would charge its calls to nobody, or to us.
   */
  orgId: string
}

export interface AgentResult {
  success: boolean
  message: string | null
  iterations: number
  stopReason: 'completed' | 'max_iterations' | 'cancelled' | 'error' | 'done_called'
  error?: string
  /** On an `error` stop, what failed: the AI supplier refused the call,
   * it did not answer in time, the browser tools timed out, or the model
   * kept sending tool calls whose arguments weren't JSON. A caller that
   * has to explain the failure to a person words each differently. */
  failure?: 'supplierRefused' | 'supplierTimeout' | 'browserTimeout' | 'malformedToolCall'
}

/** Convert an OpenAI `ChatCompletionTool` to an AI SDK `dynamicTool`.
 * The runner needs the SDK to LIST tools to the model and VALIDATE
 * incoming tool-call args, but the SDK's `execute` callback is
 * intentionally bypassed — execution flows through the existing
 * MCP/handler dispatch so tool spans, MCP timeouts, and `done`
 * detection stay in the runner's hands.
 *
 * `dynamicTool` accepts a JSON Schema directly (no zod conversion)
 * and is designed for tools whose shape is unknown at compile time,
 * which matches the MCP catalog perfectly. `execute` returns a benign
 * placeholder string — AI SDK v5 invokes it once per tool call within
 * step 1 (stopWhen is evaluated AFTER the step completes), and the
 * runner's message-merge step filters tool-role messages out of
 * history, so the placeholder is dropped before it ever lands in the
 * conversation. See the inline comment on `execute` below for the
 * full reasoning. */
function toAiSdkTool(t: ChatCompletionTool): ReturnType<typeof dynamicTool> {
  if (!isFunctionTool(t)) {
    // OpenAI v6 added a custom-tool variant; we never emit one,
    // but if a future tool registers as `type: 'custom'` we'd skip it
    // silently. Throw loudly so the regression is caught.
    throw new Error(`AgentRunner: non-function tool not supported (got type=${(t as { type: string }).type})`)
  }
  const fn = t.function
  // Wrap the OpenAI-shaped JSON Schema parameters in AI SDK's
  // `jsonSchema()` helper. This produces a `Schema<unknown>` value
  // assignable to `FlexibleSchema<unknown>` — `dynamicTool` accepts
  // either a zod schema or a `Schema<>`, and we don't have a zod
  // shape for legacy MCP/auth tools so the JSON Schema path is the
  // load-bearing one.
  const params =
    fn.parameters && typeof fn.parameters === 'object'
      ? (fn.parameters as Record<string, unknown>)
      : { type: 'object', properties: {} }
  return dynamicTool({
    description: fn.description ?? '',
    // Cast to JSONSchema7 — the OpenAI tool's `parameters` field
    // already conforms structurally (type, properties, required),
    // but its declared type in the OpenAI SDK is the looser
    // `FunctionParameters = Record<string, unknown>`.
    inputSchema: jsonSchema(params as unknown as Parameters<typeof jsonSchema>[0]),
    // `execute` is required by `dynamicTool`'s type, but the runner
    // dispatches every tool call itself via the MCP path (see
    // `processToolCalls` below) — not via the SDK's tool-execution
    // pipeline. The SDK still calls this body once per tool call
    // because `stopWhen: isStepCount(1)` is evaluated AFTER the step
    // completes, not before tool execution within the step. The
    // placeholder return is harmless: `result.response.messages` is
    // filtered to `role === 'assistant'` (line ~660) when merging into
    // history, so the SDK's tool-result message carrying this string
    // is dropped, and the runner's own `appendToolResultMessage` adds
    // the real result. Returning a string (vs throwing) avoids a
    // spurious `exception` event on every tool span in Phoenix.
    execute: async () => `[dispatched by AgentRunner: ${fn.name}]`,
  })
}

interface ToolCallInvocation {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  /** The model's arguments weren't one JSON object, so `args` is empty
   * and the call is not run (`isJsonObjectArgs`). */
  malformed?: true
  /** Set with `malformed` when the reply was cut off at the output limit,
   * which is why the arguments are incomplete. */
  cutOff?: true
}

/** The run log's line when an AI call fails. Fixed: the supplier's own
 * text goes to a debug line, since it can quote the request. */
/** The stage each agent that a tester's run uses works in. */
const AGENT_STAGE: Partial<Record<string, RunLogStage>> = { planner: 'plan', generator: 'write', healer: 'repair' }

export const LLM_CALL_FAILED = "The AI model's call failed, so this step stopped. If it keeps failing, check the model under Global Admin > AI Models."

export class AgentRunner {
  private options: AgentRunnerOptions
  /** Conversation history in AI SDK shape. The first entry is
   * always the system message; subsequent entries are user, assistant
   * (tool calls), and tool messages added per iteration. */
  private messages: ModelMessage[] = []
  /** OpenAI-shaped tools as advertised to the runner — kept for the
   * `done`-tool-presence check (`isFunctionTool(t) && t.function.name`).
   * The AI SDK passes a parallel `ToolSet` derived from this list. */
  private allTools: ChatCompletionTool[] = []
  /** AI SDK `ToolSet` derived once per run from `allTools`. */
  private toolSet: ToolSet = {}
  private debugPath: string
  /** Whether this run has already reported what the gate did about
   * thinking. One line per run, not per iteration: the fact does
   * not change between calls, and a line each time would bury the
   * truncation warning it exists to explain. */
  private loggedThinking = false
  private iteration = 0
  private logLevel: LogLevel
  /** The names of the tools this turn called, for its run log line. */
  private iterationToolCalls: string[] = []
  private maxIterations: number
  private nudgedNearBudget = false
  /** Replies whose every tool call was malformed, since the model last
   * sent a call with object arguments. */
  private malformedRepliesInARow = 0
  /** This agent's latest finished calls in a row that were cut off at the
   * output limit: the evidence a later timeout's message reads. */
  private cutOffStreak: CutOffStreak = { calls: 0, tokens: 0 }

  constructor(options: AgentRunnerOptions) {
    this.options = options
    this.debugPath = path.join(options.runDir, `${options.agentName}-agent.log`)
    this.logLevel = options.logLevel || DEFAULT_LOG_LEVEL
    this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS

    // Combine MCP tools with any additional tools
    this.allTools = options.mcpClient ? [...options.mcpClient.getSdkToolSchemas()] : []
    if (options.additionalTools) {
      this.allTools.push(...options.additionalTools)
    }
    this.toolSet = this.buildToolSet(this.allTools)
  }

  private buildToolSet(tools: ChatCompletionTool[]): ToolSet {
    const set: ToolSet = {}
    for (const t of tools) {
      if (!isFunctionTool(t)) continue
      set[t.function.name] = toAiSdkTool(t) as unknown as ToolSet[string]
    }
    return set
  }

  /** How many characters a call sends beside its user message, with what
   * later turns may add before old results are cut. */
  charsBeside(): number {
    return this.options.systemPrompt.length + JSON.stringify(this.allTools).length + MAX_CONTEXT_CHARS
  }

  /** `text` as the debug file may hold it: hidden values as `***`, and
   * `doNotLog` texts as their length. Applied to the original text, before
   * it's cut short or JSON-encoded: encoding escapes a value's quotes so an
   * exact match misses it, and a cut can leave part of a value behind. */
  private forDebug(text: string): string {
    return this.hide(this.forLog(text))
  }

  /** `value` with every string in it passed through `forDebug`. */
  private forDebugDeep(value: unknown): unknown {
    if (typeof value === 'string') return this.forDebug(value)
    if (Array.isArray(value)) return value.map((v) => this.forDebugDeep(v))
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.forDebugDeep(v)]))
    }
    return value
  }

  /**
   * Keep `text` in this agent's debug file only, masked as every entry is.
   * For the AI's own words that a tester must not read: a page it
   * described, a reason it gave. The debug file stays on the server's disk.
   * A debug line of the run log doesn't: the log routes return it.
   */
  diagnose(label: string, text: string): void {
    this.debugLog(label, text)
  }

  /** Write to the debug file. A caller that cuts or encodes text masks it
   * with `forDebug` first; whatever arrives is masked again here. */
  private debugLog(label: string, data: unknown): void {
    const ts = new Date().toISOString()
    const line = typeof data === 'string' ? data : JSON.stringify(this.forDebugDeep(data), null, 2)
    writeFileInFolder(path.dirname(this.debugPath), path.basename(this.debugPath), `\n${'='.repeat(60)}\n[${ts}] ${label}\n${'='.repeat(60)}\n${this.forDebug(line)}\n`, { append: true })
  }

  private log(
    level: 'info' | 'warn' | 'error' | 'debug',
    message: string,
    details?: string,
  ): void {
    if (this.options.log) {
      this.options.log(level, `[${this.options.agentName}] ${this.forLog(message)}`, details === undefined ? undefined : this.forLog(details))
    }
  }

  /** A line a tester reads, in the stage of the agent that says it (the
   * planner plans, the generator writes, the healer repairs). An agent no
   * stage runs, such as a background one, says it at debug. */
  private sayLine(level: 'info' | 'warn' | 'error', result: RunLogResult, said: string[], text?: string): void {
    const stage = AGENT_STAGE[this.options.agentName]
    if (!stage) {
      this.log('debug', said.join(' · '))
      return
    }
    const shown = text ? this.forLog(text) : undefined
    if (this.options.log) logRunLine(this.options.log, level, { stage, result, said: said.map(t => this.forLog(t).trim().replace(/\.$/, '')), ...(shown ? { text: shown } : {}) })
  }

  /**
   * The run log line for one browser step, as it finishes: what it did,
   * the agent's own reason, and whether it failed (`agentStepParts`). A
   * step that only looks (a snapshot, the console) has none. One line per
   * step, never joined with another: the run's step limits bound how many
   * there are, and the live view is sent at most twice a second.
   */
  private sayStep(toolName: string, args: Record<string, unknown>, failed: boolean): void {
    const stage = AGENT_STAGE[this.options.agentName]
    if (!stage || !this.options.log) return
    // Its values masked before any is cut to fit the line.
    const parts = agentStepParts(stage, this.options.testName, toolName, this.forLogArgs(args), failed)
    if (parts) logRunLine(this.options.log, failed ? 'warn' : 'info', this.forLogParts(parts))
  }

  /** The line for a step that never got to `logToolCall`: it ran out of
   * time or threw. Not for a tool whose arguments are kept out of logs. */
  private sayFailedStep(toolName: string, args: Record<string, unknown>): void {
    if (this.options.unloggedToolArgs?.includes(toolName)) return
    this.sayStep(toolName, args, true)
  }

  /** The run log line for what the AI wrote in one turn, as written
   * (`agentSaidParts`). Nothing for a turn with no text. */
  private sayWords(text: string): void {
    const stage = AGENT_STAGE[this.options.agentName]
    if (!stage || !this.options.log) return
    // Masked before it is cut to fit the line.
    const parts = agentSaidParts(stage, this.options.testName, this.hide(this.forLog(text)))
    if (parts) logRunLine(this.options.log, 'info', this.forLogParts(parts))
  }

  /** A line's parts with the texts this agent keeps out of every log taken
   * out (`forLog`) and its hidden values masked (`hide`). The run masks its
   * secrets again when it logs the line (`maskForRunLog`). */
  private forLogParts(parts: RunLogParts): RunLogParts {
    const clean = (t: string) => this.hide(this.forLog(t))
    return {
      ...parts,
      ...(parts.test ? { test: clean(parts.test) } : {}),
      ...(parts.said ? { said: parts.said.map(clean) } : {}),
      ...(parts.text ? { text: clean(parts.text) } : {}),
    }
  }

  /** A tool's arguments with every text in them cleaned as a line is
   * (`forLog`, then `hide`), before a step's line quotes and cuts them. */
  private forLogArgs(args: Record<string, unknown>): Record<string, unknown> {
    const clean = (v: unknown): unknown =>
      typeof v === 'string' ? this.hide(this.forLog(v))
        : Array.isArray(v) ? v.map(clean)
          : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
            : v
    return clean(args) as Record<string, unknown>
  }

  /** Texts that reach the model but must not reach a log (`doNotLog`). */
  private readonly notLogged: string[] = []

  /**
   * Keep a text out of every log this agent writes, from now on: the run
   * log, the debug file and the thinking details, wherever it turns up,
   * in a user message, a tool's arguments or answer, or the model's own
   * text. The model still reads it.
   *
   * For a refusal that quotes the customer's words: a finish step that
   * sends work back tells the model what to fix in those words, and the
   * logs leave this server. Its lines and the quoted parts are kept out
   * too, so a model that repeats one check in its reply doesn't log it.
   * Each place shows only how long the text was. A part in backticks counts
   * as quoted too: a refusal of a script quotes its lines that way, and a
   * model that repeats one line must not log it.
   */
  doNotLog(text: string): void {
    const quoted = [...text.matchAll(/"([^"\n]+)"|`([^`\n]+)`/g)].map(m => (m[1] ?? m[2])!)
    for (const part of [text, ...text.split('\n'), ...quoted]) {
      const trimmed = part.trim()
      // Short pieces would blank out common words, and say little.
      if (trimmed.length >= 8 && !this.notLogged.includes(trimmed)) this.notLogged.push(trimmed)
    }
    // Longest first, so a whole message is replaced before its lines.
    this.notLogged.sort((x, y) => y.length - x.length)
  }

  /** `text` with every `doNotLog` text replaced by its length. */
  private forLog(text: string): string {
    let out = text
    for (const part of this.notLogged) {
      if (out.includes(part)) out = out.split(part).join(`[${part.length} characters, not logged]`)
    }
    return out
  }

  /**
   * Keep one AI turn in this agent's debug file: its text, and a debug line
   * with the turn number and the names of the tools it called. A tester
   * reads the turn in the run log already: its text as soon as the call
   * returns (`sayWords`) and each step as it finishes (`sayStep`). The run
   * log shows the text as the AI wrote it, with the run's secrets and key
   * shapes masked. A secret the AI rewords can't be caught by masking: the
   * maintainer chose to show the AI's words as written anyway (ADR 0048).
   *
   * Text an agent hands back (a `done` summary, a repair's description) is
   * logged by the agent that reads it.
   */
  private logTurn(reasoning: string): void {
    const text = reasoning.trim()
    if (text) this.debugLog(`REASONING (iteration ${this.iteration + 1})`, text)
    const names = this.iterationToolCalls
    if (!text && names.length === 0) return
    // Bound the payload: `details` is saved per line and sent to the page.
    const MAX_ACTIONS = 50
    const lines = names.slice(0, MAX_ACTIONS).map((n) => `→ ${n}`)
    if (names.length > MAX_ACTIONS) lines.push(`→ … ${names.length - MAX_ACTIONS} more`)
    this.log(
      'debug',
      `Iteration ${this.iteration + 1}${names.length > 0 ? ` — ${names.length} action${names.length === 1 ? '' : 's'}` : ''}`,
      lines.length > 0 ? `Actions:\n${lines.join('\n')}` : undefined,
    )
  }

  /**
   * Check if the given log level should be shown based on current log level setting.
   * info: only info, warn, error
   * debug: + debug messages (iteration summaries)
   * trace: + trace messages (full tool args, reasoning)
   */
  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['info', 'debug', 'trace']
    const currentIndex = levels.indexOf(this.logLevel)
    const targetIndex = levels.indexOf(level)
    return targetIndex <= currentIndex
  }

  /**
   * Log iteration start with current progress.
   */
  private logIterationStart(): void {
    if (this.shouldLog('debug')) {
      this.log('debug', `Iteration ${this.iteration + 1}/${this.maxIterations}`)
    }
    this.iterationToolCalls = []
  }

  /** `text` with every hidden value replaced by `***`. A no-op when the
   * agent has none. Public so a tool's handler can clean text it keeps
   * (`report_app_unavailable`) with the same list and rule. */
  hide(text: string): string {
    const values = (this.options.hiddenValues?.() ?? []).filter((v) => v.length >= MIN_HIDDEN_VALUE_LENGTH)
    return values.length > 0 ? sanitizeBearers(text, values) : text
  }

  /**
   * Log a tool call during iteration.
   */
  private logToolCall(toolName: string, args: Record<string, unknown>, result: string, isError: boolean): void {
    // Build concise tool summary
    const argsUnlogged = this.options.unloggedToolArgs?.includes(toolName) === true
    // The step's own line, as it finishes. A tool whose arguments are kept
    // out of the logs never gets one.
    if (!argsUnlogged) this.sayStep(toolName, args, isError)
    const argSummary = argsUnlogged ? '' : summarizeToolArgs(toolName, args)
    const toolSummary = `${toolName}${argSummary}`
    this.iterationToolCalls.push(toolName)

    if (this.shouldLog('debug')) {
      // At debug level, show tool name and brief args
      const status = isError ? ' ✗' : ''
      this.log('debug', `  → ${toolSummary}${status}`)
    }

    if (this.shouldLog('trace')) {
      // At trace level, show full args and result preview
      this.log('debug', `    args: ${argsUnlogged ? '[not logged]' : JSON.stringify(args).slice(0, 200)}`)
      this.log('debug', `    result: ${this.loggableResult(toolName, result, 150)}`)
    }
  }

  /** A tool's answer as the logs may show it: a preview of up to `max`
   * characters, or, for a tool named in `unloggedToolResults`, only its
   * length. */
  private loggableResult(toolName: string, result: string, max: number): string {
    if (this.options.unloggedToolResults?.includes(toolName)) return `[${result.length} characters, not logged]`
    return result.length > max ? `${result.slice(0, max)}...` : result
  }



  /**
   * Run the agent with the given user message.
   * Returns when the agent completes (finish_reason: stop) or hits limits.
   * `unlogged` is a text in the message that reaches the model and not the
   * debug file, which says only how long it was.
   */
  async run(userMessageIn: string, { unlogged }: { unlogged?: string } = {}): Promise<AgentResult> {
    // A failure's output in a healer's prompt can carry a value the test
    // typed, so the prompt is scrubbed like a tool result.
    const userMessage = this.hide(userMessageIn)
    // Initialize message history. We carry the system prompt as the
    // first message instead of passing `system` on each `generateText`
    // call so the message log stays a single source of truth — and
    // existing context-compaction logic (`trimOldSnapshots`,
    // `compactContextIfNeeded`) walks `this.messages` directly.
    this.messages = [
      { role: 'system', content: this.options.systemPrompt },
      { role: 'user', content: userMessage },
    ]

    // Prompt caching (provider-agnostic). Two cache breakpoints, when the
    // model's provider needs them:
    //
    //   - `messages[0]`, the system prompt. Caches tools + system, which is
    //     the same for every run of this agent. Without it a second run
    //     (the next failing test a healer takes on, say) could never reuse
    //     the first run's cache, because the only breakpoint came after
    //     that run's own task. Every run wrote the whole prompt again.
    //   - `messages[1]`, the initial user message. Caches tools + system +
    //     task, which this run's later turns resend unchanged. The rotating
    //     tail (tool results trimmed by snapshot window, nudges, assistant
    //     turns) lands AFTER it and never invalidates the cache.
    //
    // Two breakpoints cost nothing over one: the supplier writes each
    // token once, at the first breakpoint that covers it.
    //
    // The loop owns these boundaries (it's the one caller that knows its
    // system + initial-task span is stable); the seam owns WHICH providers
    // need a breakpoint and the option shape — the loop names no provider.
    // `undefined` (auto-cache providers / unusable spec) is the no-op.
    // One-shot and idempotent: neither message is mutated afterward, and
    // the `providerOptions` flows through `callLlm`.
    if (isPromptCacheEnabled()) {
      const breakpoint = promptCacheBreakpointFor(this.resolveModelSpec())
      if (breakpoint) {
        this.messages[0].providerOptions = breakpoint
        this.messages[1].providerOptions = breakpoint
      }
    }

    this.debugLog('SYSTEM PROMPT', this.options.systemPrompt)
    this.debugLog('USER MESSAGE', unlogged ? userMessage.split(this.hide(unlogged)).join(`[${unlogged.length.toLocaleString('en-US')} characters, not logged]`) : userMessage)
    this.log('debug', `Starting with ${this.allTools.length} tools available`)

    // Agent loop
    for (this.iteration = 0; this.iteration < this.maxIterations; this.iteration++) {
      // Log iteration start at debug level
      this.logIterationStart()

      // Check cancellation
      if (this.options.isCancelled?.()) {
        this.log('debug', 'Agent canceled')
        return {
          success: false,
          message: null,
          iterations: this.iteration,
          stopReason: 'cancelled',
        }
      }

      this.nudgeIfNearBudget()

      // Context compaction if needed
      this.compactContextIfNeeded()

      // Delay between calls (except first)
      if (this.iteration > 0) {
        await sleep(API_CALL_DELAY_MS)
      }

      // Make LLM call (with a bounded inline retry for transient
      // response errors the SDK doesn't retry).
      let stepOutcome: { toolInvocations: ToolCallInvocation[]; finishReason: string; text: string; reasoningTokens: number }
      try {
        stepOutcome = await this.makeLlmCallWithTransientRetry()
      } catch (err: any) {
        // Cancellation during a long-running LLM call. The
        // existing between-iteration cancellation check returns the
        // same shape; this branch covers cancel mid-call so the
        // operator's stop signal takes effect within ~1s instead of
        // waiting for the in-flight call to complete.
        if (err instanceof LlmCallCancelledError) {
          this.log('debug', err.message)
          return {
            success: false,
            message: null,
            iterations: this.iteration,
            stopReason: 'cancelled',
          }
        }
        // Wall-clock timeout, on every try the retry allowance and
        // the step limit gave it. Why it ran long is read from the agent's
        // earlier finished calls, since the aborted one returned nothing
        // (`timeoutMessage`). The try count goes after the message.
        if (err instanceof LlmCallTimeoutError) {
          const reason = timeoutMessage(err, this.cutOffStreak, resolveMaxOutputTokens())
          const message = err.attempts > 1
            ? `${reason} The step was tried ${err.attempts} times.`
            : reason
          this.sayLine('error', 'error', [message])
          return {
            success: false,
            message: null,
            // The steps used, the timed-out one included: each timed-out
            // try ran for the full time limit and counts as a step, which
            // is what the step limit and the run's records should see.
            iterations: this.iteration + 1,
            stopReason: 'error',
            error: message,
            failure: 'supplierTimeout',
          }
        }
        // Our own account refused to spend. Every later call in this run, and
        // in every other agent of it, would get the same answer, so this is the
        // one model failure that stops the RUN, not just this agent. Thrown
        // rather than returned: the phases treat a returned failure as one
        // item failing and move on to the next, which is the loop of refused
        // calls this exists to end. The refusal carries the same words the
        // check before a run gives for the same reason.
        if (err instanceof ModelSpendingRefusedError) {
          this.log('debug', `Model call refused: the account may not spend`, String(err.reason ?? 'no reason given'))
          this.sayLine('error', 'limit', ['the account may not spend, so the run stops'])
          throw spendingRefusal(err.reason)
        }
        // AI SDK surfaces 429 either as an APICallError with .statusCode,
        // or by passing through err.status from the underlying provider.
        // Cover both shapes so the rate-limit retry survives the SDK swap.
        const status = err?.statusCode ?? err?.status
        if (status === 429) {
          this.log('debug', `Rate limited — waiting ${RATE_LIMIT_BACKOFF_MS / 1000}s`)
          await sleep(RATE_LIMIT_BACKOFF_MS)
          continue
        }
        // The supplier's own message, as it sent it (see `supplierErrorText`),
        // beside our description of the reply's shape.
        const supplierMessage = supplierErrorText(err)
        // A fixed line, with what the supplier said under it: keys masked
        // (`supplierSaid`), texts kept out of logs left out (`forLog`), and
        // the run's secrets masked as the run log takes every line.
        this.sayLine('error', 'error', [LLM_CALL_FAILED], errorText(supplierSaid(err), false))
        this.debugLog('LLM ERROR', `${supplierMessage} [${describeLlmResponseError(err)}]`)
        // Capture explicitly — this catch block is exactly the
        // "Failed to process successful response" / planner-LLM-error
        // path that surfaces in the activity log but goes unfiled
        // when nobody is watching. The SDK's unhandled-exception
        // catcher will not see it because we swallow the throw and
        // return a structured error result instead. Lazy-import to
        // keep this file free of an error-reporter hard dep that the
        // runner itself doesn't otherwise need. Routes through the
        // adapter (`errorReporter`) per the swappability rails — no
        // direct `@sentry/*` import lives here.
        try {
          const { getErrorReporter } = await import(
            '@server/infrastructure/errorReporter/index.js'
          )
          getErrorReporter().captureException(err, {
            tags: {
              component: `agent:${this.options.agentName ?? 'unknown'}`,
            },
            extra: {
              iteration: this.iteration,
              status: status ?? null,
            },
          })
        } catch {
          // Best-effort — never let observability failures cascade
          // into the runner's recovery path.
        }
        // Refused over a malformed tool call in the history. Malformed
        // calls are kept out of the history as they come, so this means
        // one got past that; the reason says what happened in plain words,
        // and the supplier's own are in the log line above.
        if (isMalformedToolCallRefusal(err)) {
          return {
            success: false,
            message: null,
            iterations: this.iteration,
            stopReason: 'error',
            error: MALFORMED_TOOL_CALL_REFUSED,
            failure: 'malformedToolCall',
          }
        }
        return {
          success: false,
          message: null,
          iterations: this.iteration,
          stopReason: 'error',
          // Fixed: this reaches the run's saved reason and log lines. The
          // supplier's own text is in the debug line above.
          error: LLM_CALL_FAILED,
          failure: 'supplierRefused',
        }
      }

      // What the AI wrote this turn, shown as soon as its call returns,
      // before any of its steps run, so the log keeps up with the agent.
      this.sayWords(stepOutcome.text)

      // A reply whose every tool call was malformed did nothing. The model
      // is told and tries again on its next step, up to the same allowance
      // as a garbled or timed-out reply (`MAX_AGENT_LLM_RETRIES`). A model
      // that keeps doing it would otherwise spend every step it has. Only
      // a call with object arguments resets the count, even one a
      // precondition then rejects: a reply with no tool call leaves it as
      // it was, so text between malformed replies can't dodge the limit.
      //
      // A malformed call in a reply cut off at the output limit was cut
      // short, not written wrong. Its warning goes here, before the stop
      // below, so the reply that ends the run is logged too.
      const cutOffTools = [...new Set(stepOutcome.toolInvocations.filter(inv => inv.cutOff).map(inv => inv.toolName))]
      if (cutOffTools.length > 0) {
        const calls = cutOffTools.length === 1 ? `a call to ${cutOffTools[0]}, which was` : `calls to ${cutOffTools.join(', ')}, which were`
        this.log(
          'debug',
          cutOffWarning(this.iteration, resolveMaxOutputTokens(), stepOutcome.reasoningTokens, `in the middle of ${calls} not run`),
        )
      }
      if (stepOutcome.toolInvocations.length > 0) {
        const allMalformed = stepOutcome.toolInvocations.every(inv => inv.malformed)
        this.malformedRepliesInARow = allMalformed ? this.malformedRepliesInARow + 1 : 0
      }
      if (this.malformedRepliesInARow > resolveMaxLlmRetries()) {
        const stop = cutOffTools.length > 0 ? cutOffToolCallsStop(resolveMaxOutputTokens()) : MALFORMED_TOOL_CALLS_STOP
        this.sayLine('error', 'error', [stop, `stopped after ${this.malformedRepliesInARow} such replies`])
        return {
          success: false,
          message: null,
          iterations: this.iteration + 1,
          stopReason: 'error',
          error: stop,
          failure: 'malformedToolCall',
        }
      }

      // Log response
      this.debugLog(`ITERATION ${this.iteration + 1}`, {
        finishReason: stepOutcome.finishReason,
        toolCalls: stepOutcome.toolInvocations.map(tc => ({
          name: tc.toolName,
          args: this.options.unloggedToolArgs?.includes(tc.toolName) ? '[not logged]' : JSON.stringify(this.forDebugDeep(tc.args)).slice(0, 200),
        })),
        text: stepOutcome.text ? this.forDebug(stepOutcome.text).slice(0, 200) : '',
      })

      // Check for completion
      if (stepOutcome.toolInvocations.length === 0) {
        if (stepOutcome.finishReason === 'stop') {
          // Check if this agent has a 'done' tool - if so, the model should have called it
          const hasDoneTool = this.allTools.some(t => isFunctionTool(t) && t.function.name === 'done')
          this.log('debug', `Stop check: hasDoneTool=${hasDoneTool}, iteration=${this.iteration}, maxIter=${this.maxIterations}`)
          if (hasDoneTool && this.iteration < this.maxIterations - 1) {
            // Model wrote text instead of calling done - nudge it
            this.log('debug', `Model returned text without calling 'done' tool - nudging`)
            this.messages.push({
              role: 'user',
              content: 'You must call the `done` tool to submit your results. Do not write your response as text - use the tool.',
            })
            continue
          }

          this.log('debug', `Completed after ${this.iteration + 1} iterations`)
          return {
            success: true,
            message: stepOutcome.text || null,
            iterations: this.iteration + 1,
            stopReason: 'completed',
          }
        }

        // No tool calls but not stopped. WHY matters: a response cut
        // off at the output ceiling looks identical here to one where the
        // model simply said nothing, and the generic nudge below tells it
        // neither. Reasoning is emitted BEFORE the tool call, so a truncated
        // turn carries complete thinking and zero work — and the model, told
        // only "continue", has no reason to act rather than keep deliberating
        // and be cut off again the same way.
        if (isTruncatedResponse(stepOutcome.finishReason)) {
          // Metadata only — deliberately no model text, reasoning, prompt or
          // page content. The adjacent debug payload already echoes the first
          // 200 chars of model text; this line is for an operator asking "why
          // did that iteration produce nothing", not a second copy of it.
          // Naming the thinking share is the difference between
          // two failures that look identical here and need opposite
          // fixes: a model that thought for the whole budget wants a
          // lower thinking level, one that wrote an enormous reply does
          // not. Reported as a share of the ceiling so it reads without
          // arithmetic.
          this.log(
            'debug',
            cutOffWarning(this.iteration, resolveMaxOutputTokens(), stepOutcome.reasoningTokens, 'before a tool call was emitted'),
          )
          this.messages.push({ role: 'user', content: TRUNCATED_RESPONSE_NUDGE })
          continue
        }

        // No tool calls but not stopped — nudge the agent
        this.messages.push({ role: 'user', content: GENERIC_NO_TOOL_CALL_NUDGE })
        continue
      }

      // Process tool calls — this also populates `iterationToolCalls`
      // (via `logToolCall`) for the turn's line below.
      const doneResult = await this.processToolCalls(stepOutcome.toolInvocations)

      // Log the turn after `processToolCalls`, so its tool list is complete,
      // and before the `doneResult` return, so the last turn is logged too.
      this.logTurn(stepOutcome.text)

      if (doneResult) {
        return doneResult
      }
    }

    // Hit max iterations
    this.sayLine('warn', 'limit', [`used all ${this.maxIterations} of its AI steps`])

    // Fire agent.budget_tripped to workspace members so the cap
    // isn't a silent degradation. Wrapped — notification
    // failure must NEVER bubble up; the runner's stopReason is the
    // contract its caller depends on.
    if (this.options.notifyContext) {
      const { workspaceId, runId, applicationId, variantId } = this.options.notifyContext
      try {
        const notifications = await import('@server/application/notifications/index.js')
        await notifications.notifyEvent({
          // agent.budget_tripped is superadmin-scoped —
          // workspaceId is still surfaced on the outbox row for
          // deep-link rendering but doesn't drive recipient
          // resolution.
          workspaceId,
          applicationId,
          variantId,
          runId,
          eventType: 'agent.budget_tripped',
          severity: 'warning',
          payload: {
            agentName: this.options.agentName,
            budgetType: 'iterations',
            limit: this.maxIterations,
            observed: this.maxIterations,
          },
        })
      } catch (notifyErr) {
        this.log('debug', `[notifications] agent.budget_tripped notify failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
      }
    }

    return {
      success: false,
      message: null,
      iterations: this.maxIterations,
      stopReason: 'max_iterations',
    }
  }

  /**
   * Resolve the effective model spec for this run. Per-agent model
   * resolution lives in `resolveAgentConfig`; callers (planner /
   * generator / healer) pre-resolve and pass `model` in via options — the
   * runner trusts that and doesn't second-guess the chain. We keep the
   * env-var fallback here as defense-in-depth for direct AgentRunner
   * consumers that bypass resolveAgentConfig (none in the codebase today,
   * but tests sometimes construct an AgentRunner directly).
   *
   * Extracted so both `makeLlmCall` (per-iteration dispatch) and `run`
   * (the prompt-cache breakpoint decision) resolve the SAME spec
   * without duplicating the chain.
   */
  private resolveModelSpec(): string {
    // Through the shared helper so the legacy name warns from one place
    // rather than from each module that consults it.
    return this.options.model || readSetting(DEFAULT_MODEL_NAMES) || 'gpt-5.4-mini'
  }

  /**
   * `makeLlmCall` with a bounded retry for an answer that failed in a way
   * worth asking again: a TRANSIENT response error the AI SDK doesn't
   * retry (see `isTransientLlmResponseError`), or a timed-out call.
   * Without this, one bad or slow answer mid-run discards the whole
   * multi-iteration effort.
   *
   * Both share one allowance per step, `MAX_AGENT_LLM_RETRIES`; the next
   * step starts with it full again. They differ in what a retry costs the
   * step limit. A re-ask after a garbled reply retries INLINE and uses no
   * step. A timed-out try ran for the whole time limit, so trying again
   * uses a step, and on the agent's last step there is none to use: the
   * timeout is rethrown, with its try count. Every other error (cancel /
   * 429 / auth / fatal) re-throws to the loop's catch, which owns its
   * handling unchanged.
   */
  private async makeLlmCallWithTransientRetry(): Promise<{ toolInvocations: ToolCallInvocation[]; finishReason: string; text: string; reasoningTokens: number }> {
    const maxRetries = resolveMaxLlmRetries()
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.makeLlmCall()
      } catch (err) {
        const backoffMs = TRANSIENT_RETRY_BACKOFF_MS * (attempt + 1)
        if (err instanceof LlmCallTimeoutError) {
          if (attempt < maxRetries && this.iteration + 1 < this.maxIterations) {
            this.iteration++
            this.log(
              'debug',
              `LLM call timed out — trying the step again ${attempt + 1}/${maxRetries} after ${backoffMs}ms, as step ${this.iteration + 1} of ${this.maxIterations}`,
            )
            await this.waitBeforeRetry(backoffMs)
            this.nudgeIfNearBudget()
            continue
          }
          err.attempts = attempt + 1
          throw err
        }
        if (attempt < maxRetries && isTransientLlmResponseError(err)) {
          this.debugLog('LLM ERROR, ASKING AGAIN', `${supplierErrorText(err)} [${describeLlmResponseError(err)}]`)
          this.log('debug', `The AI's reply couldn't be read — re-asking ${attempt + 1}/${maxRetries} after ${backoffMs}ms`)
          await this.waitBeforeRetry(backoffMs)
          continue
        }
        throw err
      }
    }
  }

  /**
   * Budget nudge: when we're two iterations away from the cap, inject a
   * one-time user message telling the agent to commit. Fires once per run.
   * Matters most for the planner — an agent that never tracks its own
   * budget will otherwise walk off the cliff with no output.
   *
   * Called at the top of each loop iteration, and again whenever a
   * timed-out step is tried again, since that retry moves `this.iteration`
   * on inside one loop iteration. Every step is reached one way or the
   * other, so the window is never skipped.
   */
  private nudgeIfNearBudget(): void {
    if (
      !this.nudgedNearBudget &&
      this.iteration >= this.maxIterations - 2 &&
      this.iteration < this.maxIterations - 1
    ) {
      this.nudgedNearBudget = true
      this.log('debug', `Near iteration budget (${this.iteration + 1}/${this.maxIterations}) — nudging agent to commit`)
      this.messages.push({
        role: 'user',
        content:
          `You have ${this.maxIterations - this.iteration} iteration(s) remaining before the ` +
          `iteration budget is exhausted. Commit to your current best plan now by calling ` +
          `\`done\` with what you have. Do not take more snapshots or navigate further.`,
      })
    }
  }

  /** Wait before a retry, checking for a cancel every 250ms. A cancel during
   * the wait throws the cancellation error, which the loop's catch turns
   * into stopReason: 'canceled', so no tokens are spent asking again after
   * the operator stopped the run, and the stop
   * lands within a second rather than at the end of the wait. */
  private async waitBeforeRetry(ms: number): Promise<void> {
    for (let waited = 0; waited < ms; waited += RETRY_WAIT_CANCEL_CHECK_MS) {
      if (this.options.isCancelled?.()) {
        throw new LlmCallCancelledError(this.options.agentName ?? 'agent', this.iteration)
      }
      await sleep(Math.min(RETRY_WAIT_CANCEL_CHECK_MS, ms - waited))
    }
    if (this.options.isCancelled?.()) {
      throw new LlmCallCancelledError(this.options.agentName ?? 'agent', this.iteration)
    }
  }

  private async makeLlmCall(): Promise<{ toolInvocations: ToolCallInvocation[]; finishReason: string; text: string; reasoningTokens: number }> {
    const modelId = this.resolveModelSpec()
    // Trim + finite-check the env fallback so a non-numeric
    // `LLM_TEMPERATURE` (e.g. `'foo'`) doesn't propagate NaN into
    // `generateText`. Matches `resolveAgentConfig`'s `parseTemperatureEnv`
    // behavior: invalid → treat as unset → fall back to literal `0`.
    let temperature: number | undefined = this.options.temperature
    if (temperature === undefined) {
      const envRaw = process.env.LLM_TEMPERATURE?.trim()
      if (envRaw) {
        const parsed = parseFloat(envRaw)
        temperature = Number.isFinite(parsed) ? parsed : 0
      } else {
        temperature = 0
      }
    }

    // `stopWhen: isStepCount(1)` keeps `generateText` single-step —
    // the SDK calls the model once, returns any tool calls + their
    // args, and gives us back control. The runner then executes the
    // tools and decides whether to call again. This is the explicit
    // multi-step shape, by design.
    //
    // The call is wrapped with `runLlmCallWithGuards` so a
    // hung provider can't stall the agent for arbitrarily long. Two
    // guards combine into one AbortSignal:
    //   1. Wall-clock timeout (`resolveAgentLlmCallSeconds()`, default
    //      180s) — a stuck call is killed and the loop fails loud.
    //   2. Cancellation polling — `isCancelled` is checked every 1s,
    //      so an operator-issued cancel during a long-running call
    //      interrupts mid-flight instead of waiting for completion.
    const result = await this.runLlmCallWithGuards((abortSignal) => callLlm({
      // Names who pays. Ignored on every install that does not sign.
      billing: { orgId: this.options.orgId },
      // Only notes a call given up on, so its charge can be asked for
      // after the run. Successful calls are recorded below, with their
      // iteration label, which is why this is not the full sink.
      usageSink: this.options.tokenTracker.asAbandonedCallSink(),
      // The single LLM gate. The runner once called
      // `generateText` directly; the gate now owns every text-LLM call.
      // It resolves `provider:model` specs through the same hardened
      // `resolveModel` (forces `/chat/completions`, treats a blank
      // `OPENAI_BASE_URL` as unset — see `infrastructure/llm/index.ts`),
      // builds the identical `telemetry` from `agent` +
      // `traceId` (`functionId: agent:<name>`, `runId: traceId`), passes
      // `messages` / `temperature` / `maxOutputTokens` / `stopWhen` /
      // `abortSignal` straight through, and normalizes usage
      // cross-provider — byte-for-byte the request the runner sent before.
      //
      // `messages` mode carries the system prompt as the first message;
      // `stopWhen: isStepCount(1)` keeps each gate call single-step so the
      // runner's own `while` loop owns multi-turn control (the gate stays
      // single-shot — see this file's header).
      model: modelId,
      tools: Object.keys(this.toolSet).length > 0 ? this.toolSet : undefined,
      messages: this.messages,
      temperature,
      stopWhen: isStepCount(1),
      agent: `agent:${this.options.agentName}`,
      traceId: this.options.traceId,
      // Opt in to reduced thinking, and hand the gate this run's
      // log so what it applied reaches the operator rather than only
      // telemetry. Logged once per run, not per iteration: the fact does
      // not change between calls and a line per iteration would bury the
      // truncation warning it exists to explain.
      ...(this.options.reduceThinking ? { thinkingLevel: 'low' as const } : {}),
      ...(this.loggedThinking
        ? {}
        : { log: (message: string) => { this.loggedThinking = true; this.log('debug', message) } }),
      abortSignal,
    }))

    // Record the gate's already-normalized usage under this
    // iteration's label. The gate normalizes cache cross-provider and does
    // NOT expose `providerMetadata`, so we read its `NormalizedUsage`
    // directly — no re-extraction (the prior inline `extractCacheTokens`
    // is now the gate's job). We record here, not via the gate's
    // `usageSink`, so the per-iteration breakdown in the usage log is
    // preserved (the sink path hardcodes iteration 0 for one-shot callers).
    this.options.tokenTracker.recordCall(
      this.iteration + 1,
      result.usage,
      // Thread the resolved model spec so the tracker attributes
      // tokens per (provider, model) for the run-end cost rollup. `modelId`
      // is the same spec the gate resolves; a bare model id defaults to the
      // `openai:` provider, same as `parseModelSpec`. The call's ids go
      // with it, since this path, not the gate's sink, records the loop's
      // calls, and the token count check asks suppliers by them.
      {
        agent: this.options.agentName,
        model: modelId,
        ...(result.callId ? { callId: result.callId } : {}),
        ...(result.supplierCallId ? { supplierCallId: result.supplierCallId } : {}),
      },
    )
    // Kept for a later timeout's message: a call cut off at the output
    // limit adds to the streak, and any other finish starts it over.
    this.cutOffStreak = isTruncatedResponse(result.finishReason)
      ? { calls: this.cutOffStreak.calls + 1, tokens: this.cutOffStreak.tokens + result.usage.completionTokens }
      : { calls: 0, tokens: 0 }

    // AI SDK already parsed JSON args against each tool's schema (or
    // the JSON Schema we passed for dynamic tools). Convert the
    // SDK's tool-call shape into the runner's internal `ToolCallInvocation`.
    const cutOff = isTruncatedResponse(result.finishReason)
    const toolInvocations: ToolCallInvocation[] = result.toolCalls.map(tc => {
      // The gate already applied the lenient `input ?? args` extraction
      // (`infrastructure/llm/index.ts`) — AI SDK v5 uses `input` for parsed
      // args but some adapter paths (the OpenAI Chat Completions route)
      // surface `args`, and the gate coalesces both — so `tc.args` is the
      // parsed args regardless of provider/adapter path. Arguments that
      // didn't parse arrive as the model's raw text: that call is marked
      // and never run (`isJsonObjectArgs`). Null or no arguments mean none,
      // and run with `{}` as they always have: a tool that takes no
      // arguments is called that way by some models.
      const args = tc.args ?? {}
      if (isJsonObjectArgs(args)) return { toolCallId: tc.toolCallId, toolName: tc.toolName, args }
      // In a reply cut off at the output limit, a malformed call is one
      // the limit cut short, not one the model wrote wrong.
      return {
        toolCallId: tc.toolCallId, toolName: tc.toolName, args: {}, malformed: true as const,
        ...(cutOff ? { cutOff: true as const } : {}),
      }
    })

    // Append the assistant's response messages (the SDK produced them
    // with both the assistant-tool-call message and any inline text)
    // and accumulate them into the running history. The gate surfaces
    // these as `responseMessages`, already in `ModelMessage` shape — each
    // tool call carries `toolCallId` matching what we'll emit in our
    // tool-result messages below.
    const assistantMessages = result.responseMessages.filter(
      (m): m is AssistantModelMessage => m.role === 'assistant',
    )
    // A malformed call goes into the history with `{}` for its arguments,
    // never its raw text, or the supplier refuses the next request.
    for (const m of assistantMessages) {
      this.messages.push(withObjectToolArgs(m))
    }

    return {
      toolInvocations,
      // The gate types `finishReason` optionally; `generateText` always
      // sets it in practice, so the `?? 'stop'` only guards the
      // never-in-practice undefined (and 'stop' safely ends the loop
      // rather than risk spinning on an unknown finish state).
      finishReason: result.finishReason ?? 'stop',
      // Carried out of the call so the truncation branch can say
      // how much of the ceiling went on thinking. Without this hop the
      // number exists on `result.usage` and is unreachable by the one
      // log line that needs it.
      reasoningTokens: result.usage.reasoningTokens,
      text: result.text ?? '',
    }
  }

  /**
   * Wrap an LLM call (`generateText`) with two guards:
   *
   *   1. **Wall-clock timeout** — when the time limit from
   *      `resolveAgentLlmCallSeconds()` elapses (Global Admin value, then
   *      `MAX_AGENT_LLM_CALL_SECONDS`, then 180s; read per call, so a
   *      saved value applies without a restart), the AbortController
   *      fires and the call throws a `LlmCallTimeoutError` that the agent loop surfaces as
   *      a clean failure. Without this, a stuck provider response can
   *      block the agent indefinitely (the verified production hang
   *      sat on a single iteration for ~7 minutes).
   *   2. **Cancellation polling** — when the operator cancels, the
   *      existing `options.isCancelled` polled callback flips to true.
   *      Without an AbortSignal pumped INTO the LLM call, the cancel
   *      can only take effect AFTER the in-flight call completes
   *      (which is why the same verified hang took an additional ~3
   *      minutes to wind down after cancel). Polling `isCancelled`
   *      every 1s and aborting the signal closes that gap.
   *
   * The two conditions share one `AbortController`; whichever fires
   * first aborts the call. The thunk receives `signal` and is expected
   * to pass it to `generateText({ abortSignal: signal })` so the SDK
   * actually honors it.
   */
  private async runLlmCallWithGuards<T>(
    runWithSignal: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = resolveAgentLlmCallSeconds().value * 1000

    const controller = new AbortController()

    let timedOut = false
    let cancelled = false

    const timeoutHandle = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    // Poll `isCancelled` once per second so an in-flight call sees
    // cancellation within ~1s rather than only between iterations.
    let cancelPoll: NodeJS.Timeout | null = null
    if (this.options.isCancelled) {
      cancelPoll = setInterval(() => {
        if (this.options.isCancelled?.()) {
          cancelled = true
          controller.abort()
        }
      }, 1000)
    }

    try {
      return await runWithSignal(controller.signal)
    } catch (err) {
      // The AI SDK surfaces aborts as either a DOMException with
      // `name === 'AbortError'` or, in some provider paths, an Error
      // whose message contains "abort". Treat any abort as one of our
      // two intentional triggers — never a provider error.
      if (this.isAbortError(err)) {
        if (timedOut) throw new LlmCallTimeoutError(timeoutMs, this.options.agentName, this.iteration)
        if (cancelled) throw new LlmCallCancelledError(this.options.agentName, this.iteration)
        // Belt-and-braces: an abort with neither trigger flagged is
        // probably a race during cleanup — treat as cancellation.
        throw new LlmCallCancelledError(this.options.agentName, this.iteration)
      }
      throw err
    } finally {
      clearTimeout(timeoutHandle)
      if (cancelPoll) clearInterval(cancelPoll)
    }
  }

  /** True when an error came from an `AbortSignal` firing. The AI SDK
   * + node fetch surface aborts in two shapes (DOMException AbortError
   * and Error-with-"abort"-in-message), so we accept either. */
  private isAbortError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false
    const e = err as { name?: string; message?: string; cause?: unknown }
    if (e.name === 'AbortError') return true
    if (typeof e.message === 'string' && /aborted?/i.test(e.message)) return true
    if (e.cause) return this.isAbortError(e.cause)
    return false
  }

  private async processToolCalls(
    toolInvocations: ToolCallInvocation[],
  ): Promise<AgentResult | null> {
    for (const inv of toolInvocations) {
      if (this.options.isCancelled?.()) {
        return {
          success: false,
          message: null,
          iterations: this.iteration,
          stopReason: 'cancelled',
        }
      }

      const name = inv.toolName
      const args = inv.args
      let result: string
      let isError = false

      // BI rollup: record every dispatched tool call
      // regardless of outcome, tagged with the agent that issued it.
      // The materialization reads this at run-end to populate
      // `runMetrics.byAgent[<agent>].tools` (per-agent breakdown) and
      // `runMetrics.byTool` (flat aggregation). Done before
      // precondition / dispatch so rejected calls still count toward
      // "how often did the agent try X" — that signal matters for
      // dashboards even when the call didn't reach the MCP server.
      this.options.tokenTracker.recordToolCall(name, this.options.agentName)

      // A call whose arguments didn't parse is not run. The model is told,
      // in the call's own result, and tries again on its next step.
      if (inv.malformed) {
        result = inv.cutOff ? cutOffToolCallNote(name, resolveMaxOutputTokens()) : malformedToolCallNote(name)
        this.logToolCall(name, args, result, true)
        this.appendToolResultMessage(inv.toolCallId, name, result)
        continue
      }

      // Tool precondition. Run BEFORE the actual MCP /
      // handler dispatch so a rejected call never reaches the
      // Playwright MCP server (avoids spec being written to disk just
      // to be deleted) and still gets a structured rejection string
      // back to the LLM as the tool result. A precondition returning
      // a non-null string short-circuits the rest of this iteration's
      // dispatch path; null falls through to the normal flow.
      const precondition = this.options.toolPreconditions?.[name]
      if (precondition) {
        const rejection = precondition(args)
        if (rejection !== null) {
          result = rejection
          isError = true
          this.logToolCall(name, args, result, true)
          result = truncateToolResult(result)
          this.debugLog(`TOOL PRECONDITION REJECTION (${name})`, this.forDebug(result).slice(0, 2000))
          this.appendToolResultMessage(inv.toolCallId, name, result)
          continue
        }
      }

      // Check if it's an MCP tool
      const mcpClient = this.options.mcpClient
      if (mcpClient && mcpClient.isOwnTool(name)) {
        // Tool-call execution observability: emit a vendor-neutral OTel
        // span via `@opentelemetry/api` around `mcpClient.callTool` so the
        // trace captures real execution latency, result, and timeout state.
        // The AI SDK's tool span (auto-emitted through its registered
        // telemetry) only annotates the model's tool-call
        // request — it doesn't wrap the MCP-side execution because we
        // intentionally invoke tools ourselves (not via the SDK's
        // `tool.execute()` path). The OTel span nests under whatever's the
        // active OTel context (the AI SDK's surrounding generation span),
        // so `langfuse-vercel` translates it into a Langfuse observation
        // at the right place. Vendor-neutral: any GenAI-aware OTel exporter
        // would render this span without ottotester needing to change.
        // `gen_ai.tool.name` is set in addition to our domain-local
        // `tool.name` because `LangfuseExporter`'s default filter only
        // exports spans created by the Langfuse SDK, spans with
        // `gen_ai.*` attributes, or spans from known LLM instrumentation
        // scopes (https://langfuse.com/faq/all/existing-otel-setup).
        // Without at least one `gen_ai.*` attribute, our custom span
        // would be silently dropped at the exporter boundary. The OTel
        // GenAI semantic conventions also reserve `gen_ai.tool.name`
        // for this purpose, so the dual-attribute approach is both
        // filter-bypass and forward-compatible with any other
        // GenAI-aware OTel exporter.
        const span = tracer.startSpan(`tool:${name}`, {
          attributes: {
            'gen_ai.tool.name': name,
            'tool.name': name,
            'tool.args': truncate(JSON.stringify(args), TOOL_SPAN_ATTR_MAX),
            'agent.name': this.options.agentName,
          },
        })
        const toolStartedAt = Date.now()
        try {
          const toolResult = await mcpClient.callTool(name, args)
          const durationMs = Date.now() - toolStartedAt
          // Scrubbed before anything reads it, the trace span included.
          const content = this.hide(toolResult.content)
          span.setAttributes({
            'tool.duration_ms': durationMs,
            'tool.result': truncate(JSON.stringify(content), TOOL_SPAN_ATTR_MAX),
            'tool.is_timeout': Boolean(toolResult.isTimeout),
            'tool.is_error': Boolean(toolResult.isError),
          })
          // A failed tool call (MCP-side `isError`) is still a successful
          // span emission — the work happened and we captured its outcome.
          // Only an exception thrown out of `callTool` flips the span to
          // ERROR status. A hard MCP timeout aborts the agent below; the
          // span has already been ended at that point via `finally`.
          span.setStatus({ code: SpanStatusCode.OK })
          result = content
          isError = toolResult.isError
          if (toolResult.isTimeout) {
            mcpClient.takeTimedOutCall?.()
            // The step's own line, before the agent stops on the time-out.
            this.sayFailedStep(name, args)
            return this.browserTimeoutResult(name, result)
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          span.recordException(error)
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
          // The step's own line, before the error goes up.
          this.sayFailedStep(name, args)
          throw err
        } finally {
          span.end()
        }
      }
      // Check if it's an additional tool
      else if (this.options.additionalToolHandler) {
        try {
          result = await this.options.additionalToolHandler(name, args)

          // A tool that wraps the browser (signing in, logging out) turns a
          // call that ran past its limit into its own result, so ask the
          // client: a slow action stops the agent whichever tool made it.
          const timedOut = mcpClient?.takeTimedOutCall?.()
          if (timedOut) {
            // The tool's own failed line, before the agent stops.
            this.sayFailedStep(name, args)
            return this.browserTimeoutResult(`${name} (${timedOut})`, `MCP tool timed out: ${timedOut}`)
          }

          // Check for special 'done' result
          if (name === 'done' || name === 'submit_plan') {
            this.logToolCall(name, args, result, false)
            this.debugLog(`AGENT DONE (${name})`, this.options.unloggedToolArgs?.includes(name) ? '[not logged]' : args)
            this.appendToolResultMessage(inv.toolCallId, name, result)

            return {
              success: true,
              message: result,
              iterations: this.iteration + 1,
              stopReason: 'done_called',
            }
          }
        } catch (err: any) {
          // Same check when the wrapper threw rather than returned.
          const timedOut = mcpClient?.takeTimedOutCall?.()
          if (timedOut) {
            // The tool's own failed line, before the agent stops.
            this.sayFailedStep(name, args)
            return this.browserTimeoutResult(`${name} (${timedOut})`, `MCP tool timed out: ${timedOut}`)
          }
          result = `Error: ${err.message}`
          isError = true
        }
      } else {
        result = `Unknown tool: ${name}`
        isError = true
        this.debugLog('UNKNOWN TOOL', result)
      }

      // Every tool's answer, ours included, before it is logged or sent.
      result = this.hide(result)

      // Log the tool call at appropriate level
      this.logToolCall(name, args, result, isError)

      // Cut long results, keeping any page snapshot whole.
      result = truncateToolResult(result)

      this.debugLog(`TOOL RESULT (${name}) [${result.length} chars]`, this.options.unloggedToolResults?.includes(name) ? '[not logged]' : this.forDebug(result).slice(0, 2000))

      this.appendToolResultMessage(inv.toolCallId, name, result)
    }

    return null
  }

  /** The result that ends the agent when a browser action ran past its
   * limit, whether the agent called the browser tool itself or a tool
   * that wraps it. Not retried: the browser tool keeps running a call we
   * gave up on, so the next one would wait behind it. The caller turns
   * `browserTimeout` into the run's stop (`BrowserStepTooSlowError`). */
  private browserTimeoutResult(toolName: string, error: string): AgentResult {
    this.log('debug', `MCP infrastructure timeout on ${toolName} — aborting agent`)
    this.sayLine('error', 'error', ['the browser stopped answering, so this AI step stopped'])
    return {
      success: false,
      message: null,
      iterations: this.iteration + 1,
      stopReason: 'error',
      error,
      failure: 'browserTimeout',
    }
  }

  /** Append an AI-SDK-shaped `tool` role message to the running
   * history. The SDK requires tool messages to carry an explicit
   * `tool-result` content part with the original `toolCallId` so the
   * provider can pair the result with the right tool invocation. */
  private appendToolResultMessage(toolCallId: string, toolName: string, content: string): void {
    const msg: ToolModelMessage = {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId,
          toolName,
          // `output` carries a structured `LanguageModelV2ToolResultOutput`
          // — `text` is the explicit string variant. Existing call sites
          // produce string-shaped tool results so this is a clean lift.
          output: { type: 'text', value: content },
        },
      ],
    }
    this.messages.push(msg)
  }

  /**
   * Sliding-window retention for `browser_snapshot` tool results. Each snapshot
   * is ~16KB of YAML and they otherwise accumulate in message history for the
   * whole agent loop, driving per-iteration prompt growth from ~8K to ~30K+
   * tokens. Keep the N most recent snapshots in full; rewrite older ones to a
   * short stub so the tool_call linkage survives but the payload shrinks.
   * (URL+hash and URL-only rules were rejected.)
   *
   * AI SDK shape: assistant tool-call messages carry their tool calls in the
   * `content` array as `tool-call` parts; tool-result messages carry
   * `tool-result` parts. Walk both to map toolCallId → toolName, then trim.
   */
  private trimOldSnapshots(): void {
    // Operator-tunable cap, read per call so a Global-Admin
    // change takes effect on the next run without a restart.
    const snapshotWindow = resolveSnapshotWindow()
    // Collect, in order, every tool result that holds a page snapshot,
    // whichever tool sent it: `browser_snapshot`, a setup page, or an action
    // whose snapshot the client put inline. Found by the snapshot section
    // itself, so a stubbed one no longer counts.
    interface SnapshotRef { msgIndex: number; partIndex: number; rawText: string }
    const snapshotRefs: SnapshotRef[] = []
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i]
      if (msg.role !== 'tool') continue
      const content = msg.content
      if (!Array.isArray(content)) continue
      for (let p = 0; p < content.length; p++) {
        const part = content[p] as { type?: string; output?: unknown }
        if (part?.type !== 'tool-result') continue
        const out = part.output as { type?: string; value?: unknown } | undefined
        if (!out || out.type !== 'text' || typeof out.value !== 'string') continue
        if (snapshotSections(out.value).length === 0) continue
        snapshotRefs.push({ msgIndex: i, partIndex: p, rawText: out.value })
      }
    }

    if (snapshotRefs.length <= snapshotWindow) return

    // Trim everything except the last `snapshotWindow` entries.
    const toTrim = snapshotRefs.slice(0, snapshotRefs.length - snapshotWindow)
    let bytesSaved = 0
    for (const ref of toTrim) {
      const original = ref.rawText
      // Only the snapshot sections become a stub; the rest of the reply
      // (what ran, the page address, an error) stays.
      let trimmed = ''
      let from = 0
      for (const section of snapshotSections(original)) {
        // The address of the page this snapshot is of: the nearest one
        // before it, since a setup page's reply shows several pages.
        const url = [...original.slice(0, section.start).matchAll(/Page URL:\s*(\S+)/g)].at(-1)?.[1] ?? 'unknown'
        const sizeKB = Math.round((section.end - section.start) / 1024)
        trimmed += original.slice(from, section.start) + `[snapshot trimmed — URL=${url}, was ~${sizeKB}KB, iter ${this.iteration + 1}]`
        from = section.end
      }
      trimmed += original.slice(from)
      const msg = this.messages[ref.msgIndex] as ToolModelMessage
      const part = (msg.content as Array<{ type: string; output?: { type: string; value: string } }>)[ref.partIndex]
      if (part.output) {
        part.output.value = trimmed
      }
      bytesSaved += original.length - trimmed.length
    }

    if (bytesSaved > 0 && this.shouldLog('debug')) {
      this.log(
        'debug',
        `Trimmed ${toTrim.length} old snapshot(s), saved ~${Math.round(bytesSaved / 1024)}KB`
      )
    }
  }

  private compactContextIfNeeded(): void {
    // Targeted snapshot trim runs every iteration — it's the dominant source
    // of context bloat and benefits from early, predictable pruning.
    this.trimOldSnapshots()

    // Approximate total context size — sum of string content lengths
    // and tool-result text lengths. Tool-call args are usually small;
    // we ignore them here because the snapshot trim already handles
    // the dominant bloat path.
    const totalChars = this.messages.reduce((sum, m) => {
      const c = m.content
      if (typeof c === 'string') return sum + c.length
      if (Array.isArray(c)) {
        let local = 0
        for (const part of c) {
          if (!part || typeof part !== 'object') continue
          const p = part as { type?: string; text?: string; output?: { type?: string; value?: unknown } }
          if (p.type === 'text' && typeof p.text === 'string') local += p.text.length
          if (p.type === 'tool-result' && p.output?.type === 'text' && typeof p.output.value === 'string') {
            local += p.output.value.length
          }
        }
        return sum + local
      }
      return sum
    }, 0)

    // Trim the old non-snapshot tool results once context passes the
    // tunable SOFT threshold — earlier than the 100K hard cap
    // it used to wait for. `min(...)` keeps the hard cap a real backstop
    // even if an operator sets the soft value above it (misconfiguration).
    const softTrimChars = resolveContextSoftTrimChars()
    const trimTrigger = Math.min(softTrimChars, MAX_CONTEXT_CHARS)
    if (totalChars > trimTrigger) {
      // Keep first 2 messages (system + initial user) and last 10
      const keepStart = 2
      const keepEnd = 10
      const trimStart = keepStart
      const trimEnd = Math.max(trimStart, this.messages.length - keepEnd)

      for (let i = trimStart; i < trimEnd; i++) {
        const msg = this.messages[i]
        if (msg.role !== 'tool') continue
        if (!Array.isArray(msg.content)) continue
        for (const part of msg.content) {
          const p = part as { type?: string; output?: { type?: string; value?: unknown } }
          // A snapshot still in the window stays whole; only the text
          // around it is cut (`cutOutsideSnapshots`).
          if (p.type === 'tool-result' && p.output?.type === 'text' && typeof p.output.value === 'string') {
            p.output.value = cutOutsideSnapshots(p.output.value, 200, '\n[trimmed for context limits]')
          }
        }
      }

      this.log('debug', `Compacted context from ${totalChars} chars`)
    }
  }

  /**
   * Get the current message history (for debugging or continuation).
   */
  getMessages(): ModelMessage[] {
    return [...this.messages]
  }

  /**
   * Get the current iteration count.
   */
  getIteration(): number {
    return this.iteration
  }
}

/**
 * A short label for a tool call in the run log, from its arguments.
 *
 * Reads the argument names the tools really take: `target` for the browser
 * tools, `fileName` for `generator_write_test`. A typing call shows only its
 * target, never what was typed: a typed value can be a password, and a cut-off
 * piece of one would get past the log's redaction, which matches whole values
 * only. Exported for its test, which checks the names against the browser
 * server's own tool list.
 */
export function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'browser_navigate' && args.url) {
    return `(${String(args.url).slice(0, 50)})`
  }
  if ((toolName === 'browser_click' || toolName === 'browser_type') && args.target) {
    return `(${String(args.target).slice(0, 40)})`
  }
  if (toolName === 'browser_type') return ''
  if (toolName === 'browser_snapshot') {
    return ''
  }
  if (toolName === 'generator_write_test' && args.fileName) {
    return `(${String(args.fileName)})`
  }
  if (toolName === 'done') {
    return ''
  }

  // Default: show first string arg truncated
  const firstArg = Object.values(args).find(v => typeof v === 'string')
  if (firstArg) {
    return `(${String(firstArg).slice(0, 30)}...)`
  }
  return ''
}

/** Where each page snapshot sits in a tool result: a `### Snapshot` heading
 * (a `browser_snapshot` reply, or an action reply with its snapshot put
 * inline) or a `- Page Snapshot:` line (each page of a setup-page reply),
 * then its fenced yaml block. The one finder the snapshot window, the
 * per-reply cut and the soft trim all use, so they agree on what a
 * snapshot is. */
export function snapshotSections(text: string): Array<{ start: number; end: number }> {
  return [...text.matchAll(/^(?:### Snapshot|- Page Snapshot:)[ \t]*\r?\n```yaml\r?\n(?:[\s\S]*?\r?\n)?```[ \t]*$/gm)]
    .map((m) => ({ start: m.index!, end: m.index! + m[0].length }))
}

/**
 * `text` with what lies outside its snapshot sections cut to `limit`
 * characters, `marker` after the cut, and every snapshot section kept
 * whole. Text past the cut is dropped, the sections after it stay, each on
 * a line of its own. A text whose non-snapshot part fits is returned as it
 * is. Running it again on its own result changes nothing, so repeated
 * compaction doesn't pile up markers.
 *
 * A cut through a snapshot would drop the refs at the end of a long page,
 * which are what the agent acts on; the window, not this, limits how many
 * snapshots history holds.
 */
export function cutOutsideSnapshots(text: string, limit: number, marker: string): string {
  const sections = snapshotSections(text)
  const outside = text.length - sections.reduce((n, s) => n + (s.end - s.start), 0)
  if (outside <= limit) return text
  let out = ''
  let budget = limit
  let cut = false
  let from = 0
  for (const piece of [...sections, { start: text.length, end: text.length }]) {
    const between = text.slice(from, piece.start)
    if (!cut && between.length <= budget) {
      out += between
      budget -= between.length
    } else {
      if (!cut) out += between.slice(0, budget) + marker
      cut = true
      // Past the cut, each snapshot starts on a line of its own.
      if (piece.start < text.length) out += '\n'
    }
    out += text.slice(piece.start, piece.end)
    from = piece.end
  }
  return out
}

/** A tool result cut to `resolveMaxToolResponse()` characters, keeping
 * every snapshot section whole. Used for every result the model is sent,
 * a refused call's included. */
export function truncateToolResult(result: string): string {
  return cutOutsideSnapshots(result, resolveMaxToolResponse(), '\n[truncated]')
}
