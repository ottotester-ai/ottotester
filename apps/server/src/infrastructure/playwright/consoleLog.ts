/**
 * Console-log loader — pulls a slice of the
 * browser's console output and uncaught page errors around a
 * Playwright test failure out of the `trace.zip` artifact and returns
 * them as structured rows for the analyzer prompt.
 *
 * Background. Playwright captures `console.error` / `console.warn`
 * messages and uncaught `pageError` events on the same `trace.trace`
 * JSONL stream that already carries the action events
 * `traceNeighborhood.ts` walks for the action neighborhood and the
 * `findFailureStartTimeInTrace` anchor that {@link import('./networkLog').loadNetworkLog}
 * uses for its filter window. The data is sitting in the same zip
 * files OttoTester already reads — this loader just extracts it.
 *
 * Without it, a test that fails with a vague selector-timeout can
 * be hiding a JS exception three actions earlier (the click handler
 * threw, the page stopped responding) or a console.error explaining
 * exactly why a fetch failed. The analyzer's failure-grounding
 * prompt sees the network log + the action neighborhood + the
 * AX-tree snapshot today; this loader adds the console layer to
 * the same prompt.
 *
 * Sits in `infrastructure/playwright/` because it knows the Playwright
 * trace artifact format (the `trace.zip` container, the `trace.trace`
 * inner JSONL stream, the event-method shape). Domain code consumes
 * the returned structured rows without touching disk or unzipping.
 * Mirrors the {@link import('./networkLog').loadNetworkLog} shape —
 * same best-effort discipline, same anchor-against-failure-time
 * filter window, same gap-detection semantic.
 *
 * Best-effort. Every failure mode (missing zip, malformed JSONL,
 * inflate error, anchor not found) returns `undefined` rather than
 * throwing. The console log is a signal-quality lift on the
 * analyzer prompt, not a load-bearing dependency — the prompt renders
 * bare when this returns nothing.
 *
 * Filter. Matches the network-log shape:
 *   1. All `pageError` events and `console.error` records for the
 *      full test duration (high-severity always surfaces).
 *   2. Plus the last N (default 5) events within W (default 3)
 *      seconds of failure regardless of severity (catches the
 *      `console.warn` neighborhood that often explains the page
 *      exception that fired right after).
 *   3. Hard cap at {@link DEFAULT_MAX_LINES} lines total per failure;
 *      if filters exceed the cap, prefer most-recent by
 *      `_monotonicTime`.
 *   4. Gap-detection: when zero recordable events fired within W
 *      seconds before failure, return `isGap: true`. "Recordable"
 *      here = the events this loader tracks (`pageError`,
 *      `console.error`, `console.warn`) — NOT every console output,
 *      since `console.log`/`info`/`debug` are dropped before the
 *      gap predicate is evaluated. A page that called `console.log`
 *      ten times in the second before failure with no errors or
 *      warnings still reads as a gap, which matches the analyzer's
 *      framing ("nothing notable was happening") rather than the
 *      strict "the page was silent on every channel."
 *
 * What we filter OUT. `console.log` and `console.info` are dev noise
 * that would balloon the prompt and bury the signal — captured by
 * Playwright but not surfaced here. `console.debug` likewise.
 *
 * Trace event shapes consumed (Playwright trace v6+ post-modernize):
 *   - Console: `{ type: 'console', messageType: 'error'|'warning'|...,
 *                 text: string, location?: { url, lineNumber, columnNumber },
 *                 _monotonicTime: number }`
 *   - Page error: `{ type: 'event', method: 'pageError',
 *                    params: { error: { name, message, stack? } },
 *                    _monotonicTime: number }`
 *
 * Both carry `_monotonicTime` in the same ms-monotonic units the
 * action events and `resource-snapshot` events use, so the anchor
 * arithmetic is the same across all three loaders.
 */
import { runOutputDir } from './runFolderNames.js'
import {
  findTraceZipForTest as findZipShared,
  readTraceStream,
  findFailureStartTimeInTrace,
} from './traceNeighborhood.js'
import { redactUrlSecrets } from './redactUrl.js'

/** One parsed console / pageError row ready to render in the analyzer
 * prompt. `kind` disambiguates the three sources the renderer needs
 * different framing for. */
export interface ConsoleLogEntry {
  /** The source. `'pageError'` is an uncaught exception (the highest-
   * value signal here — something threw and nothing caught it).
   * `'console-error'` and `'console-warn'` are programmatic log
   * calls; the former always surfaces, the latter only when in the
   * recent-window per the filter. */
  kind: 'pageError' | 'console-error' | 'console-warn'
  /** The message body. Already truncated to {@link MESSAGE_BUDGET}
   * chars by {@link truncateMessage}. For `console.*` records this
   * is the `text` field verbatim; for `pageError` it's `error.message`
   * (the `error.name` prefix is rendered separately by the prompt
   * formatter to keep both columns readable). */
  message: string
  /** For `pageError`: the exception class name (`TypeError`,
   * `ReferenceError`, etc.). Undefined for console records — they
   * carry no equivalent. The renderer uses this to format
   * `TypeError: Cannot read…` rather than just the message text. */
  errorName?: string
  /** Source location when available — `<file>:<line>` formatted.
   * Playwright populates this from the v8 stack on the message;
   * not all messages have it (errors usually do, warnings often
   * don't). Capped at {@link SOURCE_BUDGET} chars. */
  source?: string
  /** Ms between this event's `_monotonicTime` and the failure anchor.
   * Negative for events BEFORE the failure (which is every event
   * this loader returns — post-failure events are teardown
   * artifacts). */
  relativeMs: number
}

/** Structured result the renderer consumes. `entries` carries the
 * selected rows in chronological order (oldest first by
 * `relativeMs`); `isGap` signals the gap-detection one-liner should
 * render. Both fields are always present; the renderer branches on
 * them. */
export interface ConsoleLog {
  /** Selected console / pageError rows, sorted chronologically
   * (most-negative `relativeMs` first). Combined output of "all
   * pageError + console.error for the whole test" + "last N within
   * W seconds of failure" after dedup and the {@link DEFAULT_MAX_LINES}
   * cap. Empty when no entries pass the filter. */
  entries: ConsoleLogEntry[]
  /** `true` when zero recordable events fired within the
   * `recentWindowSeconds`-second window preceding the failure
   * anchor. "Recordable" here means the events this loader tracks
   * (`pageError`, `console.error`, `console.warn`) — `console.log` /
   * `console.info` / `console.debug` are dropped on the floor before
   * the gap predicate is evaluated, so a page that called
   * `console.log` ten times in the second before failure with no
   * errors or warnings still reads as a gap.
   *
   * The renderer emits a gap-detection line in this case.
   * Independent of `entries.length` — gap can be true while entries
   * carries pageError / console.error that fired earlier in the
   * test. */
  isGap: boolean
  /** The window size (in seconds) the loader actually used to compute
   * `isGap`. Threaded to the renderer for the same reason
   * {@link import('./networkLog').NetworkLog} does — env-var drift
   * between load and render would otherwise mismatch the one-liner
   * copy ("no activity in the Ns before failure") with the value
   * the loader applied. */
  gapWindowSeconds: number
}

export interface ConsoleLogInput {
  /** Run directory — same shape and discipline as
   * {@link import('./networkLog').NetworkLogInput.runDir}. */
  runDir: string
  /** Test name as it appears in `test('<name>', ...)`. Used to match
   * the right `test-results/<slug>` subdirectory. When absent the
   * loader returns `undefined`. */
  testName?: string
  /** Explicit trace.zip path (capture on all tests). Bypasses the
   * `error-context.md` directory match (failure-only) so a passing test's
   * trace can be read. Falls back to the `testName` match when omitted. */
  tracePath?: string
  /** Whole-test mode. When true, proceed even with no failure
   * anchor (a passing test) and capture every pageError / console.error
   * for the full test. Default (false) keeps the failure-only behavior. */
  wholeTest?: boolean
  /** Number of most-recent-within-window events to include
   * regardless of severity. Caller clamps via
   * {@link resolveConsoleLogRecentCount}. */
  recentCount: number
  /** Window in seconds preceding the failure within which an event
   * counts as "recent." Caller clamps via
   * {@link resolveConsoleLogGapWindowSeconds}. */
  recentWindowSeconds: number
  /** Hard cap on total returned rows per failure. Combined output
   * never exceeds this; oldest entries are trimmed when filters
   * would exceed. Caller clamps via
   * {@link resolveConsoleLogMaxLines}. */
  maxLines: number
}

/** Default recent-event count — the last 5 events within the window.
 * Matches the network-log default for consistency: an operator who
 * tuned one would likely tune the other to the same value. */
export const DEFAULT_RECENT_COUNT = 5

/** Sanity cap on operator-tunable recent count. Same ceiling as the
 * network log. */
export const MAX_RECENT_COUNT = 20

/** Default gap-detection window — 3 seconds before failure. Matches
 * the network log's default — a window that fits Playwright's
 * default action-timeout granularity. */
export const DEFAULT_GAP_WINDOW_SECONDS = 3

/** Sanity cap on operator-tunable gap window. */
export const MAX_GAP_WINDOW_SECONDS = 30

/** Default hard cap on output rows per failure. 10 lines fits the
 * DevTools-style framing the analyzer reads easily; matches the
 * network log's cap for the same reason. */
export const DEFAULT_MAX_LINES = 10

/** Sanity cap on operator-tunable max-lines. */
export const MAX_MAX_LINES = 50

/** Per-message body budget — the renderer's per-line layout reserves
 * ~30 chars for the type column + a separator, so messages over this
 * length get truncated. Picked to leave roughly an 80-char rendered
 * line including the source-location suffix. */
const MESSAGE_BUDGET = 200

/** Safety cap for a source location. For a "Failed to load resource" console
 * error the source IS the failing resource URL, and operators want it in full
 * (a 404 is useless without the URL), so this is generous — it only clips a
 * pathological inline `data:` URI. Ordinary `file:line` stack sources are far
 * shorter and unaffected. */
const SOURCE_BUDGET = 2048

/** Resolve the console-log kill switch at call time from
 * `ANALYZER_CONSOLE_ENABLED`. Default ON. Same truthy-set + read-at-
 * call-time discipline as the other `ANALYZER_*_ENABLED` knobs. When
 * disabled, callers should short-circuit before invoking
 * {@link loadConsoleLog} — the function itself does NOT consult the
 * env var, so unit tests can exercise loader behavior directly
 * without env-state coupling. */
export function resolveConsoleLogEnabled(): boolean {
  const raw = process.env.ANALYZER_CONSOLE_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Resolve `ANALYZER_CONSOLE_RECENT_COUNT`. Default
 * {@link DEFAULT_RECENT_COUNT}, clamped to `[1, MAX_RECENT_COUNT]`,
 * falls back to default on unset / non-integer / non-positive. */
export function resolveConsoleLogRecentCount(): number {
  const raw = process.env.ANALYZER_CONSOLE_RECENT_COUNT?.trim()
  if (!raw) return DEFAULT_RECENT_COUNT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_RECENT_COUNT
  }
  if (parsed > MAX_RECENT_COUNT) return MAX_RECENT_COUNT
  return parsed
}

/** Resolve `ANALYZER_CONSOLE_GAP_WINDOW_SECONDS`. Default
 * {@link DEFAULT_GAP_WINDOW_SECONDS}, clamped to
 * `(0, MAX_GAP_WINDOW_SECONDS]`. Accepts fractional seconds. */
export function resolveConsoleLogGapWindowSeconds(): number {
  const raw = process.env.ANALYZER_CONSOLE_GAP_WINDOW_SECONDS?.trim()
  if (!raw) return DEFAULT_GAP_WINDOW_SECONDS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_GAP_WINDOW_SECONDS
  if (parsed > MAX_GAP_WINDOW_SECONDS) return MAX_GAP_WINDOW_SECONDS
  return parsed
}

/** Resolve `ANALYZER_CONSOLE_MAX_LINES`. Default
 * {@link DEFAULT_MAX_LINES}, clamped to `[1, MAX_MAX_LINES]`. */
export function resolveConsoleLogMaxLines(): number {
  const raw = process.env.ANALYZER_CONSOLE_MAX_LINES?.trim()
  if (!raw) return DEFAULT_MAX_LINES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_LINES
  }
  if (parsed > MAX_MAX_LINES) return MAX_MAX_LINES
  return parsed
}

/** Load and parse the console-log slice for one failure.
 *
 * Flow mirrors {@link import('./networkLog').loadNetworkLog} step-
 * for-step except the event-extraction reads `trace.trace` directly
 * (no separate `trace.network` inflation — the console events live
 * on the main JSONL stream, not in a sibling artifact).
 *
 * Returns `undefined` when:
 *   - No matching test-results dir is found (testName unmatched).
 *   - No trace zip is present in the matched dir.
 *   - The zip can't be parsed.
 *   - No failure anchor can be located in `trace.trace`.
 *   - The trace has no console / pageError entries — we don't
 *     synthesize a gap-detection in this case because the test may
 *     genuinely have produced zero console output (a clean page),
 *     which is distinct from "the page had silence in the W-second
 *     window leading up to failure but talked plenty earlier." The
 *     latter triggers `isGap` via {@link computeConsoleLogFromTrace};
 *     the former returns `undefined` and the prompt block omits.
 */
export function loadConsoleLog(input: ConsoleLogInput): ConsoleLog | undefined {
  if (!input.tracePath && !input.testName) return undefined
  try {
    const tracePath = input.tracePath ?? findZipShared(input.runDir, input.testName!)
    if (!tracePath) return undefined
    const traceJsonl = readTraceStream(tracePath, 'trace.trace', runOutputDir(input.runDir))
    if (!traceJsonl) return undefined
    const failureStartTime = findFailureStartTimeInTrace(traceJsonl)
    // Whole-test (passing) mode proceeds without a failure anchor; the
    // failure path still requires one (analyzer behavior unchanged).
    if (failureStartTime === undefined && !input.wholeTest) return undefined
    return computeConsoleLogFromTrace(traceJsonl, failureStartTime, input)
  } catch {
    return undefined
  }
}

/** Parse a JSONL stream of trace events and apply the filter. Pure
 * function — no I/O, no env reads — so unit tests can drive it with
 * small fixtures.
 *
 * Note: this walks the SAME `trace.trace` stream
 * {@link findFailureStartTimeInTrace} walks. Callers in production
 * read the file once and pass it here; this function doesn't redo
 * the I/O.
 *
 * `failureStartTime` is the anchor (in the same ms-monotonic units as
 * the events' `_monotonicTime`) the relative timestamps are computed
 * against. Caller is responsible for sourcing it; this function trusts
 * the value and doesn't validate.
 */
export function computeConsoleLogFromTrace(
  traceJsonl: string,
  /** Failure anchor in ms-monotonic units. `undefined` is the
   * whole-test (passing) path (capture on all tests): no failure,
   * so we anchor on the last event and keep every pageError /
   * console.error for the full test. The failure path passes a concrete
   * value and is unchanged. */
  failureStartTime: number | undefined,
  options: Pick<ConsoleLogInput, 'recentCount' | 'recentWindowSeconds' | 'maxLines'>,
): ConsoleLog | undefined {
  // Defensive clamp — matches the network log's behavior. Negative
  // or zero caps short-circuit; the prompt block omits.
  if (options.maxLines <= 0 || options.recentCount <= 0) return undefined

  type Raw = {
    monotonicTime: number
    entry: ConsoleLogEntry
  }
  // Parse ALL events first (no teardown drop): the whole-test anchor is
  // the max event time, unknown until parsing completes. `relativeMs` is
  // re-anchored below once the anchor is resolved, so the provisional 0
  // passed here doesn't leak.
  const parsed: Raw[] = []
  for (const line of traceJsonl.split('\n')) {
    if (!line) continue
    let evt: unknown
    try {
      evt = JSON.parse(line)
    } catch {
      continue
    }
    const raw = extractRawFromEvent(evt, failureStartTime ?? 0)
    if (!raw) continue
    parsed.push(raw)
  }

  if (parsed.length === 0) return undefined

  // Resolve the anchor: the failure time, else the last event (end of
  // test) for the passing/whole-test path.
  // Linear reduce (not Math.max(...spread)) — trace JSONL can be large and
  // spreading the whole array onto the call stack risks a RangeError
  // (Copilot review).
  const anchor = failureStartTime ?? parsed.reduce((m, r) => (r.monotonicTime > m ? r.monotonicTime : m), -Infinity)
  const windowStartMs = anchor - options.recentWindowSeconds * 1000

  // Drop teardown after the anchor (no-op when anchor is the max time),
  // and re-anchor each entry's relativeMs now that the anchor is known.
  const raws = parsed.filter(r => r.monotonicTime <= anchor)
  if (raws.length === 0) return undefined
  for (const r of raws) r.entry.relativeMs = r.monotonicTime - anchor

  // Sort by monotonic time ascending — canonical chronological order.
  raws.sort((a, b) => a.monotonicTime - b.monotonicTime)

  // Filter 1: every pageError + console.error for the test duration.
  // High-severity always surfaces regardless of when it fired —
  // an exception 30 seconds before the failure can still be the
  // proximate cause if the page never recovered.
  const errorsAndPageErrors = raws.filter(
    (r) =>
      r.entry.kind === 'pageError' || r.entry.kind === 'console-error',
  )

  // Filter 2: last N events within W seconds of the failure anchor,
  // regardless of severity. This is where `console.warn` enters —
  // a deprecation warning right before the failure is the kind of
  // breadcrumb that explains a flaky selector-timeout. Sort by
  // monotonic time DESC, take N — those are the most-recent-in-window.
  const inWindow = raws.filter((r) => r.monotonicTime >= windowStartMs)
  const recent = [...inWindow]
    .sort((a, b) => b.monotonicTime - a.monotonicTime)
    .slice(0, options.recentCount)

  // Dedup — a pageError that also falls in the recent window appears
  // once. Use the underlying `Raw` reference for identity.
  const seen = new Set<Raw>()
  const combined: Raw[] = []
  for (const r of [...errorsAndPageErrors, ...recent]) {
    if (seen.has(r)) continue
    seen.add(r)
    combined.push(r)
  }

  // Hard cap. When combined exceeds maxLines, prefer most-recent —
  // sort by monotonic time DESC, take the first maxLines, then
  // re-sort chronologically below. Matches the network-log discipline.
  combined.sort((a, b) => b.monotonicTime - a.monotonicTime)
  const capped = combined.slice(0, options.maxLines)

  // Render order: chronological (oldest first).
  capped.sort((a, b) => a.monotonicTime - b.monotonicTime)

  const entries = capped.map((c) => c.entry)
  const isGap = inWindow.length === 0

  return { entries, isGap, gapWindowSeconds: options.recentWindowSeconds }
}

/** Pull the console-record or pageError fields out of one trace event.
 * Returns `undefined` for anything we can't make sense of (wrong type,
 * missing fields, severity below the floor). Tolerant by design — a
 * single malformed line drops one entry, not the whole block. */
function extractRawFromEvent(
  evt: unknown,
  failureStartTime: number,
): { monotonicTime: number; entry: ConsoleLogEntry } | undefined {
  if (typeof evt !== 'object' || evt === null) return undefined
  const e = evt as Record<string, unknown>

  // Console messages.
  if (e.type === 'console') {
    const messageType = typeof e.messageType === 'string' ? e.messageType : undefined
    let kind: ConsoleLogEntry['kind'] | undefined
    if (messageType === 'error') kind = 'console-error'
    else if (messageType === 'warning' || messageType === 'warn') kind = 'console-warn'
    else return undefined // log / info / debug / others — dropped on the floor

    const monotonicTime = readMonotonicTime(e)
    if (monotonicTime === undefined) return undefined

    const text = typeof e.text === 'string' ? e.text : undefined
    if (!text) return undefined

    const source = readSourceLocation(e.location)
    return {
      monotonicTime,
      entry: {
        kind,
        message: truncateMessage(text),
        source,
        relativeMs: monotonicTime - failureStartTime,
      },
    }
  }

  // Page errors — uncaught exceptions in the page.
  if (e.type === 'event' && e.method === 'pageError') {
    const monotonicTime = readMonotonicTime(e)
    if (monotonicTime === undefined) return undefined

    const params = e.params
    if (typeof params !== 'object' || params === null) return undefined
    const error = (params as Record<string, unknown>).error
    if (typeof error !== 'object' || error === null) return undefined

    const errObj = error as Record<string, unknown>
    const message = typeof errObj.message === 'string' ? errObj.message : undefined
    if (!message) return undefined
    const errorName =
      typeof errObj.name === 'string' && errObj.name.length > 0 ? errObj.name : undefined

    // Pull source from the first stack frame if present. Playwright
    // serializes the stack as a string; we'd parse it for v8-style
    // frames, but the network-log loader avoids any kind of multi-
    // line parse for robustness, and a pageError without a clean
    // single-line source is still meaningful — degrade gracefully.
    const source = readPageErrorSource(errObj.stack)

    return {
      monotonicTime,
      entry: {
        kind: 'pageError',
        message: truncateMessage(message),
        errorName,
        source,
        relativeMs: monotonicTime - failureStartTime,
      },
    }
  }

  return undefined
}

/** Tolerant read of a trace event's monotonic timestamp. Playwright's test
 * runner writes console + pageError events with a **`time`** field;
 * older/library shapes used `_monotonicTime`; a rare legacy form used
 * `monotonicTime`. Accept all three, `time` first (it's what real runner
 * traces carry). Either missing or non-numeric → undefined and the row is
 * dropped. All three come from the same `monotonicTime()` clock as the
 * network log's `resource-snapshot._monotonicTime`, so anchor arithmetic
 * stays consistent across the two loaders. */
function readMonotonicTime(e: Record<string, unknown>): number | undefined {
  const t = e.time
  if (typeof t === 'number' && Number.isFinite(t)) return t
  const mt = e._monotonicTime
  if (typeof mt === 'number' && Number.isFinite(mt)) return mt
  const fallback = e.monotonicTime
  if (typeof fallback === 'number' && Number.isFinite(fallback)) return fallback
  return undefined
}

/** Format `location.url:lineNumber` from a console message location
 * object. Many records don't have one (the v8 stack of a `console.*`
 * call may not survive the message-channel marshalling), so absence
 * is normal and returns `undefined`. */
function readSourceLocation(loc: unknown): string | undefined {
  if (typeof loc !== 'object' || loc === null) return undefined
  const l = loc as Record<string, unknown>
  const rawUrl = typeof l.url === 'string' ? l.url : undefined
  if (!rawUrl) return undefined
  // Scrub secret-looking query values — a resource-load console error's
  // source IS the full failing URL, which lands in the report/PDF/email.
  const url = redactUrlSecrets(rawUrl)
  // Append `:<line>` only for a real line. Resource-load console errors carry
  // `lineNumber: 0` (there's no meaningful line), and `<url>:0` reads as noise
  // next to the URL the operator actually wants.
  const line = typeof l.lineNumber === 'number' && l.lineNumber > 0 ? l.lineNumber : undefined
  const formatted = line === undefined ? url : `${url}:${line}`
  return truncateSource(formatted)
}

/** Best-effort first-frame source extraction from a pageError stack
 * string. Returns the first `at <fn> (<file>:<line>)` segment we can
 * recognize, capped at the source budget. */
function readPageErrorSource(stack: unknown): string | undefined {
  if (typeof stack !== 'string' || stack.length === 0) return undefined
  // v8 stack lines look like `    at functionName (file:line:col)` or
  // `    at file:line:col` for anonymous frames. We take the first
  // non-header line and pull out the parenthesized file:line:col.
  const lines = stack.split('\n')
  for (const line of lines) {
    const m = line.match(/at\s+(?:.*?\s+\()?([^()]+):(\d+):\d+/)
    if (m) {
      return truncateSource(`${m[1]}:${m[2]}`)
    }
  }
  return undefined
}

/** Truncate a message body to the rendering budget. Splits on the cap
 * with a 1-char ellipsis tail so the truncation is visible to the
 * analyzer. */
function truncateMessage(s: string): string {
  if (s.length <= MESSAGE_BUDGET) return s
  return s.slice(0, MESSAGE_BUDGET - 1) + '…'
}

/** Truncate a source location to the rendering budget. */
function truncateSource(s: string): string {
  if (s.length <= SOURCE_BUDGET) return s
  return s.slice(0, SOURCE_BUDGET - 1) + '…'
}
