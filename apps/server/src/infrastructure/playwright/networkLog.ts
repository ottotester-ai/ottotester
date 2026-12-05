/**
 * Network-log loader — pulls a compact DevTools-style slice of
 * the network activity around a Playwright test failure out of the
 * `trace.zip` artifact and returns it as structured rows for the
 * analyzer prompt.
 *
 * Background. The failure-side analyzer is almost blind to API/data-
 * flow failures today. A test that waits for an XHR that returned long
 * ago, or for one that never happened, or for a 5xx that the page
 * silently swallowed, surfaces only as a generic "selector timeout"
 * or "assertion failed" — the analyzer then defaults to vague timing
 * hints. Surfacing the top line of every relevant call (no bodies)
 * closes that gap.
 *
 * Sits in `infrastructure/playwright/` because it knows the Playwright
 * artifact format (the `trace.zip` container, the `trace.network`
 * inner JSONL stream, the HAR-entry shape). Domain code consumes the
 * returned structured rows without touching disk or unzipping. Mirrors
 * the {@link import('./traceNeighborhood').loadTraceNeighborhood}
 * shape — same best-effort discipline, same zip-reading
 * helpers, different event extraction.
 *
 * Best-effort. Every failure mode (missing zip, malformed JSONL,
 * inflate error, anchor not found) returns `undefined` rather than
 * throwing. The network log is a signal-quality lift on the analyzer
 * prompt, not a load-bearing dependency — the prompt renders bare
 * when this returns nothing.
 *
 * Filter:
 *   1. All 4xx and 5xx for the whole test duration.
 *   2. Plus the last N (default 5) calls within W (default 3) seconds
 *      of failure regardless of status.
 *   3. Hard cap at {@link DEFAULT_MAX_LINES} lines total per failure;
 *      if filters exceed the cap, prefer most-recent by `_monotonicTime`.
 *   4. Gap-detection: when zero requests fired within W seconds before
 *      failure, return `isGap: true`. The prompt renderer then emits
 *      "no requests in the Ns before failure" explicitly so absence
 *      reads as signal, not missing capture.
 *
 * No bodies. Top line per call only. Worst-case token budget at the
 * cap is well under what the AX-tree snapshot already costs.
 */
import { runOutputDir } from './runFolderNames.js'
import {
  findTraceZipForTest as findZipShared,
  readTraceStream,
  findFailureStartTimeInTrace,
  parseNetworkRequests,
  type NetworkRequest,
} from './traceNeighborhood.js'
import { redactUrlSecrets } from './redactUrl.js'

/** One parsed network row ready to render in the analyzer prompt.
 * Fields are the four columns of the per-line shape plus a
 * `pending` flag so the renderer can branch without re-deriving from
 * `status === undefined`. */
export interface NetworkLogEntry {
  /** HTTP method as Playwright recorded it — `GET`, `POST`, etc.
   * Always uppercase by convention; we don't normalize. */
  method: string
  /** Request URL truncated to {@link URL_RENDER_BUDGET} chars by
   * {@link truncateUrl} before the renderer formats the line. Carries
   * the host + path + (maybe) query depending on length. */
  url: string
  /** HTTP status code when the response settled with one. `undefined`
   * when the request was still in flight at trace stop or when
   * Playwright recorded a protocol-level failure (sentinel `<= 0`
   * status). Renderer prints `pending` for `undefined`. */
  status?: number
  /** Response time in ms when the request finished, `undefined`
   * otherwise. Renderer prints `—` for `undefined`. Pulled from
   * Playwright's HAR `time` field (duration in ms). */
  durationMs?: number
  /** Ms between the request's `_monotonicTime` (when it started) and
   * the failure anchor. Negative for requests started BEFORE the
   * failure, which is every request this loader returns — anything
   * after the failure timestamp would be artifacts of teardown and
   * isn't useful signal. */
  relativeMs: number
  /** Convenience flag: `true` when `status` / `durationMs` are
   * undefined. The renderer could derive this from the optional
   * fields, but a single boolean keeps the rendering branch obvious
   * and lets us tighten the "pending" definition in one place
   * (currently "status absent OR duration absent" — both signals
   * agree in practice, but the flag isolates the convention). */
  pending: boolean
}

/** Structured result the renderer consumes. `entries` carries the
 * selected rows in chronological order (oldest first by
 * `relativeMs`); `isGap` signals the gap-detection one-liner should
 * render. Both fields are always present; the renderer branches on
 * them. */
export interface NetworkLog {
  /** Selected network rows, sorted chronologically (most-negative
   * `relativeMs` first). Combined output of "all 4xx/5xx for the
   * whole test" + "last N within W seconds of failure" after dedup
   * and the {@link DEFAULT_MAX_LINES}-row cap. Empty when no entries
   * pass the filter. */
  entries: NetworkLogEntry[]
  /** `true` when zero requests started within the
   * `recentWindowSeconds`-second window preceding the failure
   * anchor. The renderer emits the gap-detection line in this case.
   * Independent of `entries.length` — gap can be true while entries
   * carries 4xx/5xx that fired earlier in the test. */
  isGap: boolean
  /** The window size (in seconds) the loader actually used to
   * compute `isGap`. Carried on the result so the prompt renderer
   * can quote the exact value in the gap one-liner ("no requests in
   * the Ns before failure") without re-reading the env var — a
   * second env read could drift if an operator updates
   * `ANALYZER_NETWORK_GAP_WINDOW_SECONDS` between load and render,
   * AND the loader value can be fractional (`1.5`) which a separate
   * `toFixed`-based render would round inconsistently. Threading
   * the value keeps loader and prompt in lockstep by construction. */
  gapWindowSeconds: number
}

export interface NetworkLogInput {
  /** Run directory — the root of the per-run Playwright workspace
   * where `test-results/` lives. Same shape as
   * {@link import('./traceNeighborhood').TraceNeighborhoodInput}. */
  runDir: string
  /** Test name as it appears in `test('<name>', ...)`. Used to match
   * the right `test-results/<slug>` subdirectory the same way the
   * trace-neighborhood loader matches by reading `error-context.md`
   * content. When absent the loader returns `undefined`. */
  testName?: string
  /** Explicit trace.zip path (capture on all tests). When set, it
   * bypasses the `error-context.md`-based directory match — which only
   * works for FAILED tests — so a passing test's trace (located via the
   * reporter's recorded attachment path) can be read. Falls back to the
   * `testName` match when omitted. */
  tracePath?: string
  /** Whole-test mode. When true, the loader proceeds even with no
   * failure anchor (a passing test) and captures every 4xx/5xx for the
   * full test, anchored on the last event. Default (false) preserves the
   * failure-only analyzer behavior. */
  wholeTest?: boolean
  /** Number of most-recent-within-window calls to include regardless
   * of status. Caller clamps to a sane range
   * ({@link resolveNetworkLogRecentCount}). */
  recentCount: number
  /** Window in seconds preceding the failure within which a call
   * counts as "recent." Caller clamps via
   * {@link resolveNetworkLogGapWindowSeconds}. */
  recentWindowSeconds: number
  /** Hard cap on total returned rows per failure. Combined output
   * never exceeds this; oldest entries are trimmed when filters
   * would exceed. Caller clamps via {@link resolveNetworkLogMaxLines}. */
  maxLines: number
}

/** Default recent-call count — the last 5 calls within the window.
 * Empirically large enough to cover a typical async page-fetch
 * sequence (page chrome request + a poll + the final XHR the test was
 * waiting on) without bloating the prompt. The sanity cap at 20 is
 * the highest value we'd accept from operator config. */
export const DEFAULT_RECENT_COUNT = 5

/** Sanity cap on operator-tunable recent count. Beyond 20 the marginal
 * row contributes mostly noise — older requests in a test are rarely
 * relevant to the failing assertion. */
export const MAX_RECENT_COUNT = 20

/** Default gap-detection window — 3 seconds before failure. Matches
 * Playwright's default action timeout granularity; anything older than
 * this is essentially "background activity" rather than "what the
 * page was doing when it failed." */
export const DEFAULT_GAP_WINDOW_SECONDS = 3

/** Sanity cap on operator-tunable gap window. 30 seconds is already
 * past the typical Playwright default `actionTimeout`; beyond that the
 * "around failure" framing breaks down. */
export const MAX_GAP_WINDOW_SECONDS = 30

/** Default hard cap on output rows per failure. 10 lines fits the
 * DevTools-style framing the analyzer reads easily; beyond this the
 * block competes with the AX-tree snapshot for prompt real estate. */
export const DEFAULT_MAX_LINES = 10

/** Sanity cap on operator-tunable max-lines. 50 is the most we'd
 * accept before the network block alone could blow the per-failure
 * token budget. */
export const MAX_MAX_LINES = 50

/** Safety cap for a stored/rendered URL. Operators asked for the FULL
 * resource URL in the Issues card (host + path + full query), so we keep
 * the URL verbatim and only clip pathological cases (huge `data:` / `blob:`
 * URIs). 2 KB comfortably fits any real request URL while guarding storage +
 * the analyzer prompt against a megabyte-sized inline payload. */
const URL_MAX = 2048

/** Resolve the network-log kill switch at call time from
 * `ANALYZER_NETWORK_ENABLED`. Default ON. Same truthy-set + read-at-
 * call-time discipline as the other `ANALYZER_*_ENABLED` knobs. When
 * disabled, callers should short-circuit before invoking
 * {@link loadNetworkLog} — the function itself does NOT consult the
 * env var, so unit tests can exercise loader behavior directly
 * without env-state coupling. */
export function resolveNetworkLogEnabled(): boolean {
  const raw = process.env.ANALYZER_NETWORK_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Resolve `ANALYZER_NETWORK_RECENT_COUNT`. Default
 * {@link DEFAULT_RECENT_COUNT}, clamped to `[1, MAX_RECENT_COUNT]`,
 * falls back to default on unset / non-integer / non-positive. Same
 * shape as `resolveTraceNeighborhoodCount`. */
export function resolveNetworkLogRecentCount(): number {
  const raw = process.env.ANALYZER_NETWORK_RECENT_COUNT?.trim()
  if (!raw) return DEFAULT_RECENT_COUNT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_RECENT_COUNT
  }
  if (parsed > MAX_RECENT_COUNT) return MAX_RECENT_COUNT
  return parsed
}

/** Resolve `ANALYZER_NETWORK_GAP_WINDOW_SECONDS`. Default
 * {@link DEFAULT_GAP_WINDOW_SECONDS}, clamped to
 * `(0, MAX_GAP_WINDOW_SECONDS]`. Accepts fractional seconds (a 1.5s
 * window is meaningful) but falls back to default on unparseable /
 * non-positive values. */
export function resolveNetworkLogGapWindowSeconds(): number {
  const raw = process.env.ANALYZER_NETWORK_GAP_WINDOW_SECONDS?.trim()
  if (!raw) return DEFAULT_GAP_WINDOW_SECONDS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_GAP_WINDOW_SECONDS
  if (parsed > MAX_GAP_WINDOW_SECONDS) return MAX_GAP_WINDOW_SECONDS
  return parsed
}

/** Resolve `ANALYZER_NETWORK_MAX_LINES`. Default
 * {@link DEFAULT_MAX_LINES}, clamped to `[1, MAX_MAX_LINES]`, falls
 * back to default on unset / non-integer / non-positive. */
export function resolveNetworkLogMaxLines(): number {
  const raw = process.env.ANALYZER_NETWORK_MAX_LINES?.trim()
  if (!raw) return DEFAULT_MAX_LINES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_LINES
  }
  if (parsed > MAX_MAX_LINES) return MAX_MAX_LINES
  return parsed
}

/**
 * Load and parse the network-log slice for one failure.
 *
 * Flow:
 *   1. Locate the matching `test-results/<slug>/trace.zip` (same match
 *      discipline as the trace-neighborhood loader — read each
 *      `error-context.md`, find one whose body contains the test name).
 *   2. Inflate `trace.trace` from the zip and walk it to find the
 *      failure anchor (the `before.startTime` of the action whose
 *      paired `after` carries a non-empty error). This is the same
 *      anchor {@link import('./traceNeighborhood').loadTraceNeighborhood}
 *      uses — kept in lockstep so the two grounding blocks anchor at
 *      the same ms in the run timeline.
 *   3. Inflate `trace.network` (the HAR-entry stream) and walk each
 *      `resource-snapshot` event. Skip entries that started AFTER the
 *      failure anchor — those are teardown artifacts and aren't useful
 *      signal.
 *   4. Apply the combined filter: all 4xx/5xx for the test duration,
 *      plus the last N within W seconds of the anchor. Dedup,
 *      most-recent-by-monotonic-time wins on overlap.
 *   5. Cap at `maxLines` (prefer most-recent on overflow), sort
 *      chronologically for rendering, return `{ entries, isGap }`.
 *
 * Returns `undefined` when:
 *   - No matching test-results dir is found (testName unmatched).
 *   - No trace zip is present in the matched dir.
 *   - The zip can't be parsed.
 *   - No failure anchor can be located in `trace.trace`.
 *   - The trace has no network entries (`trace.network` missing or
 *     empty) — we don't synthesize a gap-detection in this case
 *     because absence of the file means absence of capture, which is
 *     genuinely no signal rather than meaningful silence.
 */
export function loadNetworkLog(input: NetworkLogInput): NetworkLog | undefined {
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
    const networkJsonl = readTraceStream(tracePath, 'trace.network', runOutputDir(input.runDir))
    if (!networkJsonl) return undefined
    return computeNetworkLogFromTrace(networkJsonl, failureStartTime, input)
  } catch {
    return undefined
  }
}

/**
 * Parse a JSONL stream of `resource-snapshot` events and apply the
 * network-log filter. Pure function — no I/O, no env reads — so unit tests
 * can drive it with small fixtures.
 *
 * `failureStartTime` is the anchor (in the same ms-monotonic units as
 * the resources' `_monotonicTime`) the relative timestamps are
 * computed against. Caller is responsible for sourcing it; this
 * function trusts the value and doesn't validate.
 */
export function computeNetworkLogFromTrace(
  networkJsonl: string,
  /** Failure anchor in ms-monotonic units. `undefined` is the
   * whole-test (passing) path (capture on all tests): there is
   * no failure, so we anchor on the last network event (end of test)
   * and keep every 4xx/5xx for the full duration. The failure path
   * passes a concrete value and is unchanged. */
  failureStartTime: number | undefined,
  options: Pick<NetworkLogInput, 'recentCount' | 'recentWindowSeconds' | 'maxLines'>,
): NetworkLog | undefined {
  // Defensive clamp — we trust the caller has resolved valid values
  // (the env resolvers already clamp), but a zero-or-negative cap
  // here would short-circuit everything and that's not a useful
  // signal to caller. Return undefined so the prompt block omits.
  if (options.maxLines <= 0 || options.recentCount <= 0) return undefined

  // Parse every resource-snapshot event. We collect ALL first (no
  // teardown drop yet) because the anchor in whole-test mode is the
  // max event time, which we can't know until parsing completes. One
  // parser for these lines, shared with the trace-neighborhood loader.
  const parsed: NetworkRequest[] = parseNetworkRequests(networkJsonl)

  if (parsed.length === 0) return undefined

  // Resolve the anchor: the failure time when present, else the last
  // event's time (end of test) for the passing/whole-test path.
  // Linear reduce (not Math.max(...spread)) — trace JSONL can be large and
  // spreading the whole array onto the call stack risks a RangeError
  // (Copilot review).
  const anchor = failureStartTime ?? parsed.reduce((m, r) => (r.monotonicTime > m ? r.monotonicTime : m), -Infinity)
  const windowStartMs = anchor - options.recentWindowSeconds * 1000

  // Drop anything after the anchor (teardown noise after a failure;
  // a no-op when anchor is the max event time).
  const raws = parsed.filter(r => r.monotonicTime <= anchor)
  if (raws.length === 0) return undefined

  // Sort by monotonic time ascending — the canonical chronological
  // order. Filter & dedup pipelines below depend on this.
  raws.sort((a, b) => a.monotonicTime - b.monotonicTime)

  // Convert to NetworkLogEntry shape and stash the index for dedup
  // (we filter on the same underlying array twice and need to merge
  // without duplicates).
  const all = raws.map((r, idx) => ({
    idx,
    entry: rawToEntry(r, anchor),
  }))

  // Filter 1: every 4xx / 5xx for the whole test duration. `status`
  // is undefined for pending requests; those don't count as errors
  // here (they're handled by Filter 2 if they happen to fall in
  // the window). A request that ended with a HTTP error is signal
  // regardless of when in the test it fired.
  const errors = all.filter(({ entry }) => {
    const s = entry.status
    return s !== undefined && s >= 400 && s <= 599
  })

  // Filter 2: last N requests within W seconds of the failure
  // anchor, regardless of status. `monotonicTime >= windowStartMs`
  // is the in-window predicate; we already dropped post-anchor
  // entries above, so an upper bound of `<= failureStartTime` is
  // implicit. Sort by monotonic time DESC, take N — those are the
  // most-recent-in-window.
  const inWindow = all.filter(({ idx: _i }) => {
    const r = raws[_i]!
    return r.monotonicTime >= windowStartMs
  })
  const recent = [...inWindow]
    .sort((a, b) => raws[b.idx]!.monotonicTime - raws[a.idx]!.monotonicTime)
    .slice(0, options.recentCount)

  // Dedup by underlying index — a 4xx/5xx that also falls in the
  // recent window appears once. Set membership is O(1) on small N
  // (we're dealing with at most maxLines + a few candidates here).
  const seen = new Set<number>()
  const combined: typeof all = []
  for (const r of [...errors, ...recent]) {
    if (seen.has(r.idx)) continue
    seen.add(r.idx)
    combined.push(r)
  }

  // Hard cap. When combined exceeds maxLines, prefer most-recent —
  // sort by monotonic time DESC, take the first maxLines, then
  // re-sort chronologically below. Most-recent-wins is the
  // explicit tie-break (filter rule 3 above) — older errors yield to
  // newer activity since the analyzer's signal-to-noise on the
  // failure neighborhood is what matters.
  combined.sort((a, b) => raws[b.idx]!.monotonicTime - raws[a.idx]!.monotonicTime)
  const capped = combined.slice(0, options.maxLines)

  // Render order: chronological (oldest first). Matches the way the
  // analyzer reads the page-context narrative — "what was happening
  // through the test" — and matches the DevTools network panel's
  // default sort.
  capped.sort((a, b) => raws[a.idx]!.monotonicTime - raws[b.idx]!.monotonicTime)

  const entries = capped.map(c => c.entry)
  const isGap = inWindow.length === 0

  return { entries, isGap, gapWindowSeconds: options.recentWindowSeconds }
}

/** Convert one raw event to the structured `NetworkLogEntry`.
 * Pending detection: status `<= 0` OR duration `< 0` flags the row
 * as pending (no usable response by trace stop). The status check
 * uses `<= 0` because Playwright's sentinel for unfinished/errored
 * is `-1` and we want both `-1` and `0` to read as "no usable
 * status." The duration check uses `< 0` because a 0-ms duration is
 * a theoretically-valid (cached redirect, instant 304) finished
 * response we don't want to mark pending. Both signals agree in
 * practice for genuinely-in-flight requests (both `-1`); the OR
 * over the two predicates keeps a malformed half-settled row from
 * rendering as "200 with no duration." */
function rawToEntry(
  raw: { monotonicTime: number; url: string; method: string; statusRaw: number; durationRaw: number },
  failureStartTime: number,
): NetworkLogEntry {
  const pending = raw.statusRaw <= 0 || raw.durationRaw < 0
  const entry: NetworkLogEntry = {
    method: raw.method,
    url: truncateUrl(raw.url),
    relativeMs: Math.round(raw.monotonicTime - failureStartTime),
    pending,
  }
  if (!pending) {
    entry.status = raw.statusRaw
    entry.durationMs = Math.round(raw.durationRaw)
  }
  return entry
}

/**
 * Bound a URL for storage + display, keeping it FULL.
 *
 * History: this used to strip the scheme + host and drop the query to fit an
 * 80-char budget. Operators found that unusable in the Issues card — a
 * "Failed to load resource: 404" is worthless without knowing *which*
 * resource — so we now keep the URL verbatim (host + path + full query) and
 * only clip the pathological case: a `data:` / `blob:` URI large enough to
 * bloat storage or the analyzer prompt. The line count is already bounded by
 * `maxLines`, so keeping full URLs costs the analyzer prompt at most a few
 * hundred tokens on a failure.
 */
export function truncateUrl(rawUrl: string): string {
  // Scrub secret-looking query values before storing/rendering — the
  // full URL now surfaces in the report, the PDF, and the run-completed email.
  const url = redactUrlSecrets(rawUrl)
  if (url.length <= URL_MAX) return url
  return url.slice(0, URL_MAX - 1) + '…'
}

// The network-log loader depends on the zip-reading + failure-anchor
// helpers in `traceNeighborhood.ts`. Keeping one zip-parsing
// implementation avoids the dual-maintenance hazard; the network-log
// helper composes those primitives without re-implementing them.
