/**
 * Failure grounding loader — pulls Playwright's per-failure artifacts
 * (page accessibility snapshot + offending test source) off disk for
 * the hint extractor.
 *
 * Background. The failure-side analyzer historically saw only the
 * Playwright error string and a test name. That's brittle ground
 * truth — the LLM tends to invent slightly different "rules" each
 * run because the input is ambiguous, and the corpus accumulates
 * paraphrases of the same insight. Playwright already produces the
 * grounding on every failure (`error-context.md` next to the run's
 * trace + the script source in the run's tree). This loader makes it
 * available to the extractor.
 *
 * Sits in `infrastructure/playwright/` because it knows the Playwright
 * artifact format (the `error-context.md` shape, the `test-results/`
 * directory convention). Domain code (`hints/`) consumes the result
 * without touching disk.
 *
 * Best-effort: every failure mode (missing file, parse error, I/O
 * hiccup) returns an empty result rather than throwing. Grounding is a
 * signal-quality lift, not a load-bearing dependency.
 */
import { runOutputDir } from './runFolderNames.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '../pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import {
  loadTraceNeighborhood,
  resolveTraceNeighborhoodEnabled,
  resolveTraceNeighborhoodCount,
  type TraceAction,
} from './traceNeighborhood.js'
import {
  loadNetworkLog,
  resolveNetworkLogEnabled,
  resolveNetworkLogRecentCount,
  resolveNetworkLogGapWindowSeconds,
  resolveNetworkLogMaxLines,
  type NetworkLog,
} from './networkLog.js'
import {
  loadConsoleLog,
  resolveConsoleLogEnabled,
  resolveConsoleLogRecentCount,
  resolveConsoleLogGapWindowSeconds,
  resolveConsoleLogMaxLines,
  type ConsoleLog,
} from './consoleLog.js'

/** Caps chosen to keep total token weight on the extractor's user
 * prompt bounded. A search-results page snapshot can easily be 30K+
 * tokens unchunked; the head usually carries the structural context
 * the analyzer needs (page shell, the active filter/control region,
 * first few result rows). Sources are typically well under the cap,
 * so the script will rarely be truncated in practice. */
const MAX_SNAPSHOT_CHARS = 4000
const MAX_SOURCE_CHARS = 6000
const TRUNCATION_MARKER = '\n…[truncated]'

/** Cap on the inflated screenshot bytes the loader will surface to
 * the analyzer. Playwright failure screenshots are typically
 * 100–300 KB but can spike on large viewports / dense pages. The cap
 * rejects pathological inputs that would inflate the multimodal
 * request payload without proportionate analytical value — at 2 MB
 * the analyzer model has more than enough pixel coverage to see the
 * failure context, and request-size limits on most providers leave
 * comfortable headroom under that bound. Oversized files cause the
 * loader to drop the screenshot field (returning `undefined`), same
 * fall-through pattern as the snapshot truncation. */
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024

export interface FailureGrounding {
  pageSnapshot?: string
  testSource?: string
  /** Failure screenshot loaded from the matching `test-results/<slug>/`
   * directory. Populated when the kill switch is on AND a
   * `test-failed-*.png` file is present alongside `error-context.md`
   * in the slugged directory the loader matched. Absent when the kill
   * switch is off, when no screenshot was captured (e.g. fixture-
   * setup failure before the page rendered), when the file exceeds
   * {@link MAX_SCREENSHOT_BYTES}, or on any I/O error. The analyzer
   * prompt threads this into a multimodal user-message content block
   * when present; absence falls back to text-only rendering. */
  screenshot?: FailureScreenshot
  /** Last N actions before the failure. Loaded from the
   * Playwright trace zip in the matched `test-results/<slug>/`
   * directory via {@link import('./traceNeighborhood').loadTraceNeighborhood}.
   * Absent when the kill switch is off, when the trace artifact is
   * missing, or when the trace had no recoverable pre-failure
   * actions. Each entry is one action's verb + selector + arg +
   * timestamp relative to the failure. The analyzer prompt renders
   * a numbered list when present; absence falls back to no
   * trace-neighborhood block. */
  traceNeighborhood?: TraceAction[]
  /** Compact DevTools-style network-log slice. Loaded from
   * the SAME trace zip the neighborhood loader walks — `trace.network`
   * (JSONL of `resource-snapshot` HAR entries) anchored against the
   * failure point detected in `trace.trace`. Carries the structured
   * row data (method, url, status, duration, relative-ms, pending)
   * plus an `isGap` flag for the "no requests in the W-second window
   * before failure" case. The analyzer prompt renders a DevTools-
   * style block when present; absence falls back to no network
   * block. Kill-switch + tunables resolve in
   * {@link loadFailureGrounding}. */
  networkLog?: NetworkLog
  /** Compact slice of `console.error` + `console.warn` + uncaught
   * `pageError` events around the failure point. Loaded from the
   * SAME trace.trace stream as the action
   * neighborhood — the events live on the main JSONL alongside
   * `before`/`after` records. Carries the structured row data
   * (`kind`, `message`, optional `errorName` for pageErrors,
   * optional `source` for stack-frame file:line, `relativeMs`) plus
   * the `isGap` flag with the same semantic the network log uses:
   * `true` when zero recordable events fired within the W-second
   * window before failure (`console.log` / `console.info` /
   * `console.debug` don't count — they're dev noise and dropped on
   * the floor before the gap predicate is evaluated). The analyzer
   * prompt renders a `## Console errors` block when present;
   * absence falls back to no console block. Kill-switch + tunables
   * resolve in {@link loadFailureGrounding}. */
  consoleLog?: ConsoleLog
}

/** Inlined failure screenshot bytes + media type. The shape matches
 * what the AI SDK `ImagePart` expects on a multimodal user prompt:
 * `image` is the raw bytes, `mediaType` is the IANA media type. Kept
 * as `Buffer` (not base64) so the AI SDK can hand the bytes straight
 * to the provider without an extra encode/decode round trip — for a
 * 300 KB image that round trip is a measurable allocation. */
export interface FailureScreenshot {
  /** Inlined PNG (or other image-format) bytes. Capped at
   * {@link MAX_SCREENSHOT_BYTES}; oversized files cause the loader
   * to drop the whole screenshot field rather than truncate (a
   * partial image is worse than no image — providers usually reject
   * malformed inputs and the analyzer would error). */
  bytes: Buffer
  /** IANA media type — `image/png` for Playwright's standard failure
   * captures. Inferred from the file extension; unrecognized
   * extensions return `application/octet-stream` so the operator can
   * tell from a provider-side rejection that an unusual format
   * slipped through. */
  mediaType: string
}

/** One failing execution's own evidence, from its result in results.json
 * (ADR 0041): the `test-results/<slug>/` folder Playwright wrote its error
 * context and screenshot into, and its trace. Set for a test that ran in
 * more than one copy of a chain, whose copies share a title, so a name
 * match could find another copy's folder. */
export interface FailureArtifacts {
  /** The run's output folder, the only place these are read from
   * (`readFileUnder`): the paths come from results test code wrote. */
  root: string
  dir?: string
  tracePath?: string
}

export interface FailureGroundingInput {
  /** Run directory — the root of the per-run Playwright workspace
   * where `tests/`, `test-results/`, and the rest live. */
  runDir: string
  /** The failing execution's own evidence. When set, every piece is read
   * from it alone: a piece it lacks is left out, never found by name in
   * another execution's folder. When absent, pieces are found by name. */
  artifacts?: FailureArtifacts
  /** Script-relative file path as recorded on the failure
   * (e.g. `tests/search/foo.spec.ts`). When absent the source can't
   * be located; the loader returns `{}` for that piece. */
  file?: string
  /** Test name as it appears in `test('<name>', ...)`. Used to match
   * the right `error-context.md` under `test-results/` when more than
   * one test failed. When absent the loader returns no snapshot. */
  testName?: string
}

/** Resolve the screenshot kill switch at call time from
 * `ANALYZER_SCREENSHOT_ENABLED`. Default ON.
 *
 * Same truthy-set + read-at-call-time discipline as the other
 * `ANALYZER_*_ENABLED` knobs (`ANALYZER_CONTEXT_ENABLED`,
 * `ANALYZER_TRACE_NEIGHBORHOOD_ENABLED`, `ANALYZER_SIBLINGS_ENABLED`).
 * When disabled, {@link loadFailureGrounding} returns no `screenshot`
 * field and the analyzer prompt renders text-only — same shape it had
 * before screenshots were added. The other grounding fields
 * (`pageSnapshot`, `testSource`) are unaffected; the kill switch is
 * per-piece by design. */
export function resolveScreenshotEnabled(): boolean {
  const raw = process.env.ANALYZER_SCREENSHOT_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/**
 * Load grounding artifacts for one failure. Returns `{}` when nothing
 * resolves — caller treats the absence as "no grounding available"
 * and falls back to the bare error-string prompt.
 */
export function loadFailureGrounding(input: FailureGroundingInput): FailureGrounding {
  const out: FailureGrounding = {}
  const source = tryLoadSource(input)
  if (source) out.testSource = source
  const snapshot = tryLoadSnapshot(input)
  if (snapshot) out.pageSnapshot = snapshot
  // Screenshot lookup walks the same `test-results/<slug>/` resolution
  // path as the snapshot loader, so failures in `tryLoadSnapshot`
  // (missing results dir, unmatched testName, swallowed I/O) and
  // failures here are independent — one can succeed where the other
  // doesn't (snapshot present, screenshot rejected for size; or
  // vice-versa on a fixture-setup failure where only the screenshot
  // captured). The kill switch is consulted INSIDE `tryLoadScreenshot`
  // so unit tests can flip it without intercepting at this seam.
  // Screenshot lookup walks the same `test-results/<slug>/` resolution
  // path as the snapshot loader, but its failure modes are independent
  // — one can succeed where the other doesn't (snapshot present,
  // screenshot rejected for size; or vice-versa on a fixture-setup
  // failure where only the screenshot captured). The kill-switch
  // resolution happens INSIDE `tryLoadScreenshot` (same shape as
  // `loadTraceNeighborhood` consults its own env knob internally),
  // so this seam stays free of env coupling and unit tests of the
  // loader exercise the kill switch by mutating env rather than by
  // intercepting at the wrapper.
  const screenshot = tryLoadScreenshot(input)
  if (screenshot) out.screenshot = screenshot
  // Trace neighborhood. Independent kill switch + count knob; the
  // loader applies its own resolution + parse-best-effort fall-through.
  // We pass `count` through (resolved here) because the loader's input
  // shape requires it — keeps the loader itself a pure (input) →
  // (output) function with no env reads on the count axis. The
  // enabled-check stays here too so we can skip the entire walk when
  // the operator has disabled the feature, avoiding even the
  // directory-listing cost.
  // With the execution's own evidence, its trace or none (`tracedHere`).
  const own = input.artifacts
  const tracedHere = own ? own.tracePath !== undefined : Boolean(input.testName)
  const tracePath = own?.tracePath
  if (resolveTraceNeighborhoodEnabled() && tracedHere) {
    const traceNeighborhood = loadTraceNeighborhood({
      runDir: input.runDir,
      testName: input.testName,
      ...(tracePath ? { tracePath } : {}),
      count: resolveTraceNeighborhoodCount(),
    })
    if (traceNeighborhood && traceNeighborhood.length > 0) {
      out.traceNeighborhood = traceNeighborhood
    }
  }
  // Network log. Independent kill switch + three tunables
  // (recent-count, gap-window-seconds, max-lines); same enabled-check-
  // here-then-resolve-in-loader pattern as the trace neighborhood
  // above. The loader returns the full `NetworkLog` shape (entries +
  // isGap) — we surface it as-is rather than collapsing because the
  // prompt renderer needs both pieces to handle the four output
  // variants (standard list / gap one-liner / gap + errors-outside-
  // window / nothing).
  if (resolveNetworkLogEnabled() && tracedHere) {
    const networkLog = loadNetworkLog({
      runDir: input.runDir,
      testName: input.testName,
      ...(tracePath ? { tracePath } : {}),
      recentCount: resolveNetworkLogRecentCount(),
      recentWindowSeconds: resolveNetworkLogGapWindowSeconds(),
      maxLines: resolveNetworkLogMaxLines(),
    })
    // Surface even an empty-entries result when `isGap` is true — the
    // gap one-liner is a meaningful signal on its own ("the page went
    // quiet right before the failure"). Drop only when the loader
    // returned undefined (trace missing / unreadable / no anchor) AND
    // we'd have nothing useful to render.
    if (networkLog && (networkLog.entries.length > 0 || networkLog.isGap)) {
      out.networkLog = networkLog
    }
  }
  // Console-log slice. Same enabled-check-here-
  // then-resolve-in-loader pattern as the trace neighborhood and the
  // network log. The loader returns the full ConsoleLog shape
  // (entries + isGap) — surface as-is rather than collapsing because
  // the prompt renderer needs both pieces (the gap one-liner reads
  // as signal on its own, "no console activity in the W seconds
  // before failure," just like the network gap).
  if (resolveConsoleLogEnabled() && tracedHere) {
    const consoleLog = loadConsoleLog({
      runDir: input.runDir,
      testName: input.testName,
      ...(tracePath ? { tracePath } : {}),
      recentCount: resolveConsoleLogRecentCount(),
      recentWindowSeconds: resolveConsoleLogGapWindowSeconds(),
      maxLines: resolveConsoleLogMaxLines(),
    })
    if (consoleLog && (consoleLog.entries.length > 0 || consoleLog.isGap)) {
      out.consoleLog = consoleLog
    }
  }
  return out
}

function tryLoadSource(input: FailureGroundingInput): string | undefined {
  if (!input.file) return undefined
  try {
    const abs = path.join(input.runDir, input.file)
    if (!fs.existsSync(abs)) return undefined
    const content = fs.readFileSync(abs, 'utf-8')
    return truncate(content, MAX_SOURCE_CHARS)
  } catch {
    return undefined
  }
}

/**
 * Walk each subdirectory under `<runDir>/test-results/` looking for
 * the `error-context.md` produced by the failing test. Playwright
 * slugifies test names into the subdirectory name, but the slugging
 * is lossy (truncations + char substitutions) so matching by
 * directory name is unreliable. We open each `error-context.md` and
 * check whether the test name appears inside — the file emits the
 * test name and file in its `# Test info` header. First match wins.
 *
 * Extracts only the `# Page snapshot` section to keep the payload
 * focused on the DOM at failure time. The instructions header at the
 * top and the error-details block aren't useful for grounding (we
 * already pass the error verbatim) so they're stripped.
 */
/** The `error-context.md` Playwright wrote into one execution's own result
 * folder, or undefined when it has no folder or none was written. The one
 * reader of a copy's own error context (ADR 0041), for the snapshot here
 * and the healer's prompt. */
export function readOwnErrorContext(artifacts: FailureArtifacts): string | undefined {
  if (!artifacts.dir) return undefined
  try {
    return readFileUnder(artifacts.root, path.join(artifacts.dir, 'error-context.md'), PARSED_FILE_LIMIT_BYTES, 'utf-8')
  } catch {
    return undefined
  }
}

function tryLoadSnapshot(input: FailureGroundingInput): string | undefined {
  if (input.artifacts) {
    // The execution's own folder, or nothing.
    const context = readOwnErrorContext(input.artifacts)
    const snapshot = context ? extractPageSnapshotSection(context) : undefined
    return snapshot ? truncate(snapshot, MAX_SNAPSHOT_CHARS) : undefined
  }
  if (!input.testName) return undefined
  try {
    const resultsDir = path.join(runOutputDir(input.runDir), 'test-results')
    if (!fs.existsSync(resultsDir)) return undefined
    for (const entry of fs.readdirSync(resultsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const ctxPath = path.join(resultsDir, entry.name, 'error-context.md')
      if (!fs.existsSync(ctxPath)) continue
      let content: string
      try {
        content = readFileUnder(runOutputDir(input.runDir), ctxPath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
      } catch {
        continue
      }
      if (!content.includes(input.testName)) continue
      const snapshot = extractPageSnapshotSection(content)
      if (snapshot) return truncate(snapshot, MAX_SNAPSHOT_CHARS)
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Pull the `# Page snapshot` section out of `error-context.md`.
 * Playwright's format is markdown headings with one fenced YAML block
 * per section. We slice from the heading to the next top-level
 * heading (or end of file) and return the body without the surrounding
 * fence so the analyzer sees the accessibility tree directly.
 *
 * Returns undefined when the section isn't present (e.g. older
 * Playwright versions, or failures that didn't capture a snapshot).
 */
export function extractPageSnapshotSection(content: string): string | undefined {
  const headingIdx = content.indexOf('# Page snapshot')
  if (headingIdx === -1) return undefined
  const rest = content.slice(headingIdx + '# Page snapshot'.length)
  // Find the next top-level heading (a `# ` at the start of a line) —
  // anything before that is our section body.
  const nextHeadingMatch = rest.match(/\n# /)
  const body = nextHeadingMatch ? rest.slice(0, nextHeadingMatch.index!) : rest
  // Strip the leading newline + opening fence and the trailing fence.
  // Be tolerant of missing fences (return whatever body we have).
  const trimmed = body.trim()
  const fenced = trimmed.match(/^```(?:yaml)?\n([\s\S]*?)\n```\s*$/)
  return (fenced ? fenced[1] : trimmed) || undefined
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - TRUNCATION_MARKER.length) + TRUNCATION_MARKER
}

/**
 * Walk each `test-results/<slug>/` subdirectory looking for the failure
 * screenshot belonging to the failing test. Match discipline
 * mirrors {@link tryLoadSnapshot}: read each `error-context.md` and
 * check whether the test name appears inside, because Playwright's
 * slugging is lossy.
 *
 * Playwright names failure screenshots `test-failed-<N>.png` (where N
 * increments per attached image — typically `1` for a single retry,
 * with later numbers when multiple browser contexts captured separately
 * or retries piled up). We prefer `test-failed-1.png` when present —
 * Playwright's first attempt is the most representative — and fall
 * back to the first matching `test-failed-*.png` in the slug dir.
 *
 * Returns `undefined` on:
 *   - missing `test-results/`
 *   - no slug dir whose `error-context.md` contains the test name
 *   - no `test-failed-*.png` in the matched dir
 *   - file size exceeds {@link MAX_SCREENSHOT_BYTES}
 *   - any I/O / read error
 */
function tryLoadScreenshot(input: FailureGroundingInput): FailureScreenshot | undefined {
  // Kill-switch resolution lives here (not at the caller) so the
  // loader is the single source of truth for "is this piece enabled?"
  // — same shape as `loadTraceNeighborhood`. Caller can rely on a
  // bare `tryLoadScreenshot(input)` always doing the right thing
  // without an env-coupled guard around it.
  if (!resolveScreenshotEnabled()) return undefined
  if (input.artifacts) {
    // The execution's own folder, or nothing.
    const screenshotPath = input.artifacts.dir ? pickFailureScreenshot(input.artifacts.dir) : undefined
    return screenshotPath ? readScreenshot(screenshotPath, input.artifacts.root) : undefined
  }
  if (!input.testName) return undefined
  try {
    const resultsDir = path.join(runOutputDir(input.runDir), 'test-results')
    if (!fs.existsSync(resultsDir)) return undefined
    for (const entry of fs.readdirSync(resultsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const slugDir = path.join(resultsDir, entry.name)
      const ctxPath = path.join(slugDir, 'error-context.md')
      if (!fs.existsSync(ctxPath)) continue
      let ctxContent: string
      try {
        ctxContent = readFileUnder(runOutputDir(input.runDir), ctxPath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
      } catch {
        continue
      }
      if (!ctxContent.includes(input.testName)) continue

      const screenshotPath = pickFailureScreenshot(slugDir)
      if (!screenshotPath) continue
      return readScreenshot(screenshotPath, runOutputDir(input.runDir))
    }
    return undefined
  } catch {
    return undefined
  }
}

/** A failure screenshot's bytes, or undefined when it is over
 * {@link MAX_SCREENSHOT_BYTES} or can't be read. */
function readScreenshot(screenshotPath: string, root: string): FailureScreenshot | undefined {
  try {
    const stat = fs.statSync(screenshotPath)
    if (stat.size > MAX_SCREENSHOT_BYTES) return undefined
    const bytes = readFileUnder(root, screenshotPath, PARSED_FILE_LIMIT_BYTES)
    return { bytes, mediaType: mediaTypeFromExtension(screenshotPath) }
  } catch {
    return undefined
  }
}

/** Find a `test-failed-*.png` (or other recognized image extension) in
 * the slug dir. Prefers the lowest-numeric ordinal — Playwright's
 * first attempt is the most representative of the failure (later
 * indices come from additional pages or retries that the analyzer
 * doesn't need a second view of).
 *
 * Sort is numeric-aware (extracts the ordinal and compares as a
 * number) so `test-failed-2.png` comes before `test-failed-10.png`.
 * A lexicographic sort would order `10` before `2`, which is wrong
 * for the rare-but-real multi-digit case (a flaky test retried 10+
 * times).
 *
 * Exported only as an internal helper — file-level scope keeps the
 * surface area of the module unchanged. */
function pickFailureScreenshot(slugDir: string): string | undefined {
  let candidates: string[]
  try {
    candidates = fs.readdirSync(slugDir)
  } catch {
    return undefined
  }
  const ORDINAL_RE = /^test-failed-(\d+)\.(png|jpg|jpeg|webp)$/i
  const matched: Array<{ name: string; ordinal: number }> = []
  for (const name of candidates) {
    const m = ORDINAL_RE.exec(name)
    if (!m) continue
    matched.push({ name, ordinal: Number(m[1]) })
  }
  if (matched.length === 0) return undefined
  matched.sort((a, b) => a.ordinal - b.ordinal)
  return path.join(slugDir, matched[0]!.name)
}

/** Infer the IANA media type from a file extension. Only the formats
 * Playwright actually produces are recognized; anything else gets the
 * generic `application/octet-stream` so a provider-side rejection
 * carries the diagnostic signal upstream rather than silently passing
 * a wrong type. */
function mediaTypeFromExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}
