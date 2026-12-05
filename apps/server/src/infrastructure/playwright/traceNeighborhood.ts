/**
 * Trace event neighborhood loader — pulls the last N action events
 * before the failure out of Playwright's `.trace` artifact and returns
 * them as a structured list for the analyzer prompt.
 *
 * Background. Playwright captures a full action trace whenever the
 * trace option is on (the orchestrator's generated config sets
 * `trace: 'retain-on-failure'` by default, so every failed test has
 * one). The trace is the strongest available "what just happened"
 * signal — the analyzer historically saw only the error string and a
 * page snapshot, both of which describe the END state. The actions
 * leading up to the failure describe the PATH that produced it.
 *
 * Sits in `infrastructure/playwright/` because it knows the Playwright
 * trace artifact format (the `trace.zip` container, the `trace.trace`
 * inner JSONL stream, the before/after event shape). Domain code
 * (`hints/`) consumes the returned action list without touching disk
 * or unzipping anything.
 *
 * Best-effort. Every failure mode (missing zip, malformed JSONL,
 * inflate error) returns `undefined` rather than throwing — same
 * discipline as `loadFailureGrounding`. The neighborhood is a signal-
 * quality lift, not a load-bearing dependency.
 *
 * Zip parsing is in-process via Node's built-in `zlib.inflateRawSync`
 * — no external dep. Playwright trace zips are tiny by zip standards
 * (one entry, deflate or store), so a minimal central-directory parser
 * suffices. See {@link readTraceTraceFromZip} for the format details.
 */
import { runOutputDir } from './runFolderNames.js'
import { ARTIFACT_FILE_LIMIT_BYTES, PARSED_FILE_LIMIT_BYTES, readFileUnder } from '../pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import * as zlib from 'zlib'
import { originAndPath } from './redactUrl.js'

/** One parsed action event ready to render in the analyzer prompt.
 * Captures the four fields that carry the most signal per token:
 * the action verb (e.g. `click`, `fill`, `expect`), the selector it
 * targeted (when there is one), the first param value (when there is
 * one — text content, URL, expected text), and the timestamp relative
 * to the failure event in milliseconds (always ≤ 0 for actions BEFORE
 * the failure, with a few-ms tolerance when the failure event's
 * timestamp comes from `endTime` rather than `startTime`). */
export interface TraceAction {
  /** Action verb — `<class>.<method>` collapsed where useful (e.g.
   * `locator.click`, `expect.toHaveText`). The raw value Playwright
   * recorded; the prompt renderer truncates / decorates as needed. */
  action: string
  /** Element selector or locator string when the action carries one.
   * Pulled from `params.selector` (locator actions) with a fallback
   * to `params.expression` (deprecated path) for older traces. */
  selector?: string
  /** First user-supplied argument as a single short string.
   * `fill(<value>)` → the value. `goto(<url>)` → the url. `expect(...).
   * toHaveText(<expected>)` → the expected text. The prompt builder
   * truncates this further if needed. */
  arg?: string
  /** Milliseconds between this action's `startTime` and the failure
   * event's start time. Negative for actions before the failure (which
   * is every action this loader returns). The failure event itself
   * is NOT included in the returned list — it would have `timestampMs:
   * 0` and the analyzer already knows about the failure from the error
   * string and the test source. */
  timestampMs: number
  /** Where a `goto` actually landed: the origin and path of the page it
   * opened, after redirects. `goto('/')` shows `'/'` as its `arg`; this
   * shows the address that loaded. Set only for a `goto` whose landing
   * is proven by the trace (see {@link findGotoLanding}); absent for
   * every other action and whenever the match is missing or unclear.
   * The query, fragment and user-info are never kept. */
  landedUrl?: string
  /** HTTP status of the landed page, set only alongside `landedUrl` and
   * only when it was an error (400 to 599). */
  landedStatus?: number
}

/** One network request from a trace's `trace.network` stream, with the
 * fields every reader needs. The single parser for these lines is
 * {@link parseNetworkEvent}; the network-log loader uses it too. */
export interface NetworkRequest {
  /** When the request started, on the same clock as action times. */
  monotonicTime: number
  url: string
  method: string
  /** Response status, or a value of 0 or less when there was none. */
  statusRaw: number
  /** Duration in ms, or a negative value when it never finished. */
  durationRaw: number
  /** The page that made the request (the page's id). */
  pageRef?: string
  /** The frame that made the request (the frame's id). */
  frameRef?: string
  /** Playwright's resource type: `document` for a page load. */
  resourceType?: string
}

/** A `goto` action's own page, main frame and time span, as proven by
 * the trace. */
export interface GotoSpan {
  startTime: number
  endTime: number
  pageId: string
  frameId: string
}

export interface TraceNeighborhoodInput {
  /** Run directory — the root of the per-run Playwright workspace
   * where `tests/`, `test-results/`, and the rest live. */
  runDir: string
  /** Test name as it appears in `test('<name>', ...)`. Used to match
   * the right `test-results/<slug>` subdirectory the same way
   * {@link import('./failureGrounding').loadFailureGrounding} matches
   * by reading `error-context.md` content. When absent the loader
   * returns `undefined`. */
  testName?: string
  /** The failing execution's own trace (ADR 0041). When set it is read
   * instead of a trace found by `testName`, as the network and console
   * loaders already allow: a test that ran in more than one copy of a
   * chain shares its title with its other copies. */
  tracePath?: string
  /** Maximum number of pre-failure actions to return. Caller clamps
   * to a sane range (see {@link resolveTraceNeighborhoodCount} below);
   * the loader applies the resolved value as a hard cap. */
  count: number
}

/** Default neighborhood size — the last 5 actions before the failure.
 * Empirically large enough to cover the relevant flow (open page →
 * navigate → focus a control → interact → assert) without bloating
 * the analyzer prompt. The cap at 10 (see {@link MAX_TRACE_NEIGHBORHOOD_COUNT})
 * is the highest value we'd accept from operator config. */
export const DEFAULT_TRACE_NEIGHBORHOOD_COUNT = 5

/** Healer default. Higher than the analyzer's 5 because a heal
 * needs deeper causal context than a per-failure hint extraction: the
 * step that CAUSED the failure is often several actions upstream of the
 * recorded failing line (in run 34e443c3 the autocomplete cause sat ~7
 * actions before the `toHaveURL` failure). 8 stays under the shared cap. */
export const DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT = 8

/** Sanity cap on operator-tunable count. Beyond 10 the prompt grows
 * faster than the additional signal warrants — early actions in a
 * flow rarely correlate with a late-flow failure, so the marginal
 * action contributes mostly noise. */
export const MAX_TRACE_NEIGHBORHOOD_COUNT = 10

/** Resolve the trace-neighborhood kill switch at call time from
 * `ANALYZER_TRACE_NEIGHBORHOOD_ENABLED`. Default ON. Same truthy-set
 * + read-at-call-time discipline as the other `ANALYZER_*_ENABLED`
 * knobs. When disabled, callers should short-circuit before invoking
 * {@link loadTraceNeighborhood} — the function itself does NOT consult
 * the env var, so unit tests can exercise loader behavior directly
 * without env-state coupling. */
export function resolveTraceNeighborhoodEnabled(): boolean {
  return parseNeighborhoodEnabled(process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED)
}

/** Resolve the count knob from `ANALYZER_TRACE_NEIGHBORHOOD_COUNT`.
 * Default {@link DEFAULT_TRACE_NEIGHBORHOOD_COUNT}. Clamps to
 * `[1, MAX_TRACE_NEIGHBORHOOD_COUNT]`. Falls back to the default on
 * unset / non-integer / non-positive values. */
export function resolveTraceNeighborhoodCount(): number {
  return parseNeighborhoodCount(
    process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT,
    DEFAULT_TRACE_NEIGHBORHOOD_COUNT,
  )
}

/** Healer-scoped kill switch, `HEALER_TRACE_NEIGHBORHOOD_ENABLED`.
 * Separate knob from the analyzer's so operators can tune the two stages
 * independently (the healer runs far more often, so its token cost
 * compounds faster). Default ON. */
export function resolveHealerTraceNeighborhoodEnabled(): boolean {
  return parseNeighborhoodEnabled(process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED)
}

/** Healer-scoped count, `HEALER_TRACE_NEIGHBORHOOD_COUNT`.
 * Default {@link DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT} (8), same
 * `[1, MAX_TRACE_NEIGHBORHOOD_COUNT]` clamp. */
export function resolveHealerTraceNeighborhoodCount(): number {
  return parseNeighborhoodCount(
    process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT,
    DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT,
  )
}

/** Heal-auditor-scoped kill switch, `HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED`.
 * The heal-quality auditor gets the SAME loader + renderer the healer
 * uses, but a SEPARATE enable/count knob: the auditor and the
 * healer have different purposes and different token budgets, so an
 * operator must be able to dial the auditor's copy of the block down (or
 * off) without touching the healer's — sharing the config would couple
 * two independent cost centers. The shared surface is the loader, not
 * the knob. Default ON. */
export function resolveHealAuditTraceNeighborhoodEnabled(): boolean {
  return parseNeighborhoodEnabled(process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED)
}

/** Heal-auditor-scoped count, `HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT`.
 * Defaults to the same value as the healer (8, via
 * {@link DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT}) — the auditor judges
 * the same "did the heal reach the upstream cause" question over the
 * same causal window, so the default window matches. The knob is
 * independent though (see {@link resolveHealAuditTraceNeighborhoodEnabled}):
 * referencing the healer's default constant documents the shared
 * starting point without coupling the runtime config. Same
 * `[1, MAX_TRACE_NEIGHBORHOOD_COUNT]` clamp. */
export function resolveHealAuditTraceNeighborhoodCount(): number {
  return parseNeighborhoodCount(
    process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT,
    DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT,
  )
}

/** Shared parse for the `*_TRACE_NEIGHBORHOOD_ENABLED` kill switches —
 * default ON, same truthy set. Read at call time by the stage-specific
 * resolvers above so no env state is baked in at import. */
function parseNeighborhoodEnabled(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === undefined || v === '') return true
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/** Shared parse for the `*_TRACE_NEIGHBORHOOD_COUNT` knobs — clamps to
 * `[1, MAX_TRACE_NEIGHBORHOOD_COUNT]`, falls back to `fallback` on
 * unset / non-integer / non-positive. */
function parseNeighborhoodCount(raw: string | undefined, fallback: number): number {
  const t = raw?.trim()
  if (!t) return fallback
  const parsed = Number(t)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return fallback
  }
  if (parsed > MAX_TRACE_NEIGHBORHOOD_COUNT) return MAX_TRACE_NEIGHBORHOOD_COUNT
  return parsed
}

/**
 * Load and parse the trace-event neighborhood for one failure.
 *
 * The flow:
 *   1. Locate the matching `test-results/<slug>/` directory by reading
 *      each `error-context.md`'s `# Test info` block (same match
 *      discipline as `loadFailureGrounding` — Playwright slugs the dir
 *      name lossily so we match by content, not name).
 *   2. Find a `trace.zip` (the canonical name when
 *      `trace: 'retain-on-failure'` retains a single chunk) or fall
 *      back to any `trace-*.zip` (multi-chunk traces).
 *   3. Inflate the `trace.trace` entry from the zip — Playwright stores
 *      it under that exact name in every artifact.
 *   4. Parse the JSONL into events; pair `before` → `after` by
 *      `callId`; locate the failure event as the `after` whose `error`
 *      is non-empty (Playwright's trace format).
 *   5. Walk the action list backwards from the failure-paired `before`
 *      and return up to `count` preceding actions in chronological
 *      order.
 *
 * Returns `undefined` when:
 *   - No matching test-results dir is found (testName unmatched).
 *   - No trace zip is present in the matched dir.
 *   - The zip can't be parsed, or the `trace.trace` entry is missing /
 *     malformed.
 *   - No `after` event carries an error (test passed, or the trace
 *     was captured before the failure point).
 *   - No `before` events precede the failure (degenerate one-action
 *     trace where the failing action is the only thing recorded).
 */
export function loadTraceNeighborhood(input: TraceNeighborhoodInput): TraceAction[] | undefined {
  if (!input.tracePath && !input.testName) return undefined
  try {
    const tracePath = input.tracePath ?? findTraceZipForTest(input.runDir, input.testName!)
    if (!tracePath) return undefined
    const traceJsonl = readTraceTraceFromZip(tracePath, runOutputDir(input.runDir))
    if (!traceJsonl) return undefined
    // The network stream says where each `goto` landed. Optional: a
    // trace without it renders every line as before.
    const networkJsonl = readTraceStream(tracePath, 'trace.network', runOutputDir(input.runDir))
    return computeNeighborhoodFromTrace(traceJsonl, input.count, networkJsonl)
  } catch {
    return undefined
  }
}

/**
 * Walk each subdirectory under `<runDir>/test-results/` looking for
 * the slug that matches the failing test, then look inside for a
 * trace zip. Match discipline mirrors `loadFailureGrounding`: open
 * `error-context.md` and check whether the test name appears inside,
 * because Playwright's slugging is lossy.
 *
 * When matched, prefer the canonical `trace.zip` (single-chunk
 * `retain-on-failure` output); fall back to the first `trace-*.zip`
 * in the directory (multi-chunk traces, rare in our config but
 * possible if the test calls `tracing.startChunk` explicitly).
 * Returns the first matched test-results directory's zip — same
 * "first match wins" rule as the snapshot loader.
 *
 * Exported so the network-log loader can reuse the same
 * matching discipline against the same trace zip — the alternative
 * (each new loader walks its own `test-results/<slug>/` resolution)
 * would drift as filename conventions evolve and would do redundant
 * disk work on every failure with multiple grounding pieces enabled.
 */
export function findTraceZipForTest(runDir: string, testName: string): string | undefined {
  const resultsDir = path.join(runOutputDir(runDir), 'test-results')
  if (!fs.existsSync(resultsDir)) return undefined

  for (const entry of fs.readdirSync(resultsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const slugDir = path.join(resultsDir, entry.name)

    // Match by `error-context.md` content. Without an error context
    // we can't be confident the slug belongs to the right test, so
    // skip rather than guess.
    const ctxPath = path.join(slugDir, 'error-context.md')
    if (!fs.existsSync(ctxPath)) continue
    let ctxContent: string
    try {
      ctxContent = readFileUnder(runOutputDir(runDir), ctxPath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
    } catch {
      continue
    }
    if (!ctxContent.includes(testName)) continue

    const canonical = path.join(slugDir, 'trace.zip')
    if (fs.existsSync(canonical)) return canonical

    // Multi-chunk fallback. `trace-1.zip`, `trace-2.zip`, etc. We
    // return the first one — the loader is best-effort and the
    // analyzer rarely needs the cross-chunk merged view.
    for (const child of fs.readdirSync(slugDir)) {
      if (/^trace.*\.zip$/.test(child)) {
        return path.join(slugDir, child)
      }
    }
    return undefined
  }
  return undefined
}

/**
 * Inflate a named entry from a Playwright trace zip.
 *
 * Playwright zips are simple by zip standards: standard PK signature,
 * one or a few entries (`trace.trace`, `trace.network`, resource
 * blobs), deflate (method 8) or store (method 0) compression, no
 * encryption, no ZIP64 (the trace files we produce don't exceed 4 GB).
 * We parse the central directory by walking backwards from the End-of-
 * Central-Directory marker, find the entry whose name matches
 * `entryName`, decompress its local-file-header body with
 * `zlib.inflateRawSync`, and return the UTF-8 text. Anything outside
 * this canonical shape returns `undefined` and the caller falls
 * through to no-neighborhood / no-network-log.
 *
 * Generalized from the original `readTraceTraceFromZip` when
 * the network-log loader needed `trace.network` from the same
 * zip — one zip parser, two entries.
 *
 * Exported so unit tests can feed in a synthetic zip without spinning
 * a real Playwright run, and so the network-log loader can compose
 * the same primitive.
 */
/** `root` is the run's output folder the zip must lie in (`readFileUnder`). */
export function readEntryFromZip(zipPath: string, entryName: string, root: string): string | undefined {
  let buf: Buffer
  try {
    buf = readFileUnder(root, zipPath, ARTIFACT_FILE_LIMIT_BYTES)
  } catch {
    return undefined
  }
  const entries = walkCentralDirectory(buf)
  if (!entries) return undefined
  const entry = entries.find(e => e.name === entryName)
  return entry ? inflateLocalEntry(buf, entry.localHeaderOffset, entry.compressionMethod, entry.compressedSize) : undefined
}

/** One central-directory record, enough to locate + inflate its body. */
interface ZipEntry {
  name: string
  compressionMethod: number
  compressedSize: number
  localHeaderOffset: number
}

/** Walk the zip central directory once and return every entry. Returns
 * `undefined` when the buffer isn't a parseable classic (non-ZIP64) zip —
 * the same best-effort silence the readers rely on. Factored out of
 * {@link readEntryFromZip} so {@link readTraceStream} can resolve
 * chunk-prefixed entry names off a single read + CD walk. */
function walkCentralDirectory(buf: Buffer): ZipEntry[] | undefined {
  // End-of-Central-Directory record. Signature 0x06054b50, located in the
  // last 22+comment bytes. Scan backwards up to 64 KB (max zip comment
  // length) — Playwright zips put the EOCD in the last 22 bytes, but the
  // scan tolerates a trailing comment.
  const eocdSig = 0x06054b50
  const searchStart = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) return undefined

  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (cdOffset + cdSize > buf.length) return undefined

  const cdSig = 0x02014b50
  const entries: ZipEntry[] = []
  let pos = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length) return undefined
    if (buf.readUInt32LE(pos) !== cdSig) return undefined
    const compressionMethod = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf-8')
    entries.push({ name, compressionMethod, compressedSize, localHeaderOffset })
    pos += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/**
 * Read a Playwright trace INNER STREAM by its logical name — `trace.trace`,
 * `trace.network`, or `trace.stacks` — resolving the test-runner's chunk
 * ordinal prefix.
 *
 * The **test runner** records a per-test trace CHUNK and names the inner
 * streams `<n>-trace.trace` / `<n>-trace.network` / `<n>-trace.stacks`
 * (`n` = chunk ordinal). The **library API** (`tracing.stop({ path })`)
 * writes the unprefixed `trace.trace`. Every loader historically asked for
 * the unprefixed name via {@link readEntryFromZip}, so real runner traces
 * read back empty and no console/network signal was ever captured. Small
 * synthetic zips in the unit tests used the unprefixed names, which is
 * exactly why this was invisible until a real trace was inspected.
 *
 * Resolution + concatenation contract (LOAD-BEARING — every consumer
 * `.split('\n')`s the returned JSONL, so the newline boundary is part of the
 * contract, not an implementation detail):
 *   - If any `<n>-<streamName>` chunks exist, prefer them, sort by numeric
 *     `n`, and concatenate the non-empty inflated chunks joined by a single
 *     `\n`.
 *   - Otherwise fall back to the unprefixed `<streamName>` (library-API
 *     traces + the existing synthetic-zip unit fixtures).
 *   - Nothing matches / unparseable zip → `undefined`, the same best-effort
 *     silence {@link readEntryFromZip} returns.
 */
/** `root` is the run's output folder the zip must lie in (`readFileUnder`). */
export function readTraceStream(zipPath: string, streamName: string, root: string): string | undefined {
  let buf: Buffer
  try {
    buf = readFileUnder(root, zipPath, ARTIFACT_FILE_LIMIT_BYTES)
  } catch {
    return undefined
  }
  const entries = walkCentralDirectory(buf)
  if (!entries) return undefined

  // Escape the dots in e.g. 'trace.trace' so the ordinal-prefix match is exact.
  const escaped = streamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const chunkRe = new RegExp(`^(\\d+)-${escaped}$`)
  const prefixed = entries
    .map(e => {
      const m = chunkRe.exec(e.name)
      return m ? { ord: Number(m[1]), entry: e } : undefined
    })
    .filter((x): x is { ord: number; entry: ZipEntry } => x !== undefined)
    .sort((a, b) => a.ord - b.ord)

  const chosen = prefixed.length > 0
    ? prefixed.map(p => p.entry)
    : entries.filter(e => e.name === streamName)
  if (chosen.length === 0) return undefined

  const parts = chosen
    .map(e => inflateLocalEntry(buf, e.localHeaderOffset, e.compressionMethod, e.compressedSize))
    .filter((s): s is string => s != null && s.length > 0)
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** Back-compat wrapper for the original `trace.trace`-specific entry point.
 * Now routes through {@link readTraceStream} so it resolves the
 * runner's `<n>-trace.trace` chunk names too. */
export function readTraceTraceFromZip(zipPath: string, root: string): string | undefined {
  return readTraceStream(zipPath, 'trace.trace', root)
}

/** Inflate one local-file-header entry. The local header (signature
 * 0x04034b50) is 30 bytes plus name + extra; the compressed body
 * follows immediately. Method 8 = deflate (inflate via zlib raw),
 * method 0 = store (return slice verbatim). Anything else (bzip2,
 * lzma, …) returns undefined — Playwright doesn't use them, and we
 * don't want to ship a multi-format inflater for code that already
 * has a documented "no neighborhood" fallback. */
function inflateLocalEntry(
  buf: Buffer,
  localOffset: number,
  compressionMethod: number,
  compressedSize: number,
): string | undefined {
  if (localOffset + 30 > buf.length) return undefined
  if (buf.readUInt32LE(localOffset) !== 0x04034b50) return undefined
  const nameLen = buf.readUInt16LE(localOffset + 26)
  const extraLen = buf.readUInt16LE(localOffset + 28)
  const bodyStart = localOffset + 30 + nameLen + extraLen
  const bodyEnd = bodyStart + compressedSize
  if (bodyEnd > buf.length) return undefined
  const body = buf.slice(bodyStart, bodyEnd)
  if (compressionMethod === 0) {
    return body.length <= PARSED_FILE_LIMIT_BYTES ? body.toString('utf-8') : undefined
  }
  if (compressionMethod === 8) {
    try {
      // Never more than the parse budget once unpacked: a small zip from
      // test code could otherwise unpack into gigabytes.
      return zlib.inflateRawSync(body, { maxOutputLength: PARSED_FILE_LIMIT_BYTES }).toString('utf-8')
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Parse a JSONL trace event stream and return the last `count`
 * pre-failure actions as `TraceAction[]`.
 *
 * Algorithm:
 *   1. Parse each non-empty line as JSON. Skip parse failures.
 *   2. Collect `before` events keyed by `callId`. They carry the
 *      action shape (class, method, params, startTime).
 *   3. Find the failure anchor — the first `after` event with a
 *      non-empty `error` field. Failure-anchor priority: the `error`
 *      field on an `after` event is Playwright's settled signal that
 *      the corresponding action failed. We pair its `callId` back to
 *      the originating `before` to recover the action's `startTime`,
 *      which then defines the t=0 for relative timestamps.
 *   4. Walk the `before` events in order, take those that strictly
 *      precede the failure anchor (lower or equal `startTime`),
 *      skip the failing action itself (caller already has it in the
 *      error string), and return the last `count` as `TraceAction[]`
 *      in chronological order.
 *   5. When `networkJsonl` is given, add where each returned `goto`
 *      landed ({@link findGotoLanding}).
 *
 * Exported so unit tests can feed in a small JSONL fixture without
 * constructing a real zip.
 */
export function computeNeighborhoodFromTrace(
  jsonl: string,
  count: number,
  networkJsonl?: string,
): TraceAction[] | undefined {
  if (count <= 0) return undefined

  const parsed = parseTraceEvents(jsonl)
  if (!parsed) return undefined
  const { beforeByCallId, failureCallId, failureStartTime, mainFrameByCallId } = parsed

  // Collect all `before` events that started at or before the failure
  // anchor, excluding the failing call itself. Sort by startTime so
  // the trailing slice is true chronological order.
  const candidates: BeforeEvent[] = []
  for (const be of beforeByCallId.values()) {
    if (be.callId === failureCallId) continue
    if (be.startTime > failureStartTime) continue
    candidates.push(be)
  }
  candidates.sort((a, b) => a.startTime - b.startTime)

  if (candidates.length === 0) return undefined

  const tail = candidates.slice(-count)
  const actions = tail.map(be => beforeEventToAction(be, failureStartTime!))

  // Only parse the network stream when a `goto` is in the tail.
  if (networkJsonl && tail.some(be => be.method === 'goto')) {
    const requests = parseNetworkRequests(networkJsonl)
    tail.forEach((be, i) => {
      if (be.method !== 'goto' || be.endTime === undefined) return
      const frame = mainFrameByCallId.get(be.callId)
      if (!frame) return
      const landing = findGotoLanding(
        { startTime: be.startTime, endTime: be.endTime, pageId: frame.pageId, frameId: frame.frameId },
        requests,
      )
      if (!landing) return
      actions[i].landedUrl = landing.url
      if (landing.status !== undefined && landing.status >= 400 && landing.status <= 599) {
        actions[i].landedStatus = landing.status
      }
    })
  }
  return actions
}

/**
 * Where one `goto` landed, or `undefined` when the trace doesn't prove it.
 *
 * The page load is the main frame's document request on the goto's own
 * page, started inside the goto's time span. The page and main frame come
 * from the goto's own page snapshot (the trace's action records carry no
 * page id), and network requests carry the same page and frame ids, so
 * the match is exact rather than by timing alone. A second page or an
 * iframe loading at the same moment is never taken for the goto's page.
 *
 * Redirects: each hop is its own request. One page load is a run of
 * document requests where every hop but the last answered with a redirect
 * (3xx other than 304). The last hop is where the goto landed.
 *
 * Anything else returns `undefined`, because a wrong address would
 * mislead more than none: no request, two separate loads in one span, a
 * run that ends on an unrecorded redirect, a last hop with no response,
 * or an address that isn't a web page. The address is reduced to its origin and path, so sign-in
 * codes and other parameters never reach a prompt.
 */
export function findGotoLanding(
  goto: GotoSpan,
  requests: readonly NetworkRequest[],
): { url: string; status?: number } | undefined {
  const hops = requests
    .filter(r =>
      r.pageRef === goto.pageId
      && r.frameRef === goto.frameId
      && r.resourceType === 'document'
      && r.monotonicTime >= goto.startTime
      && r.monotonicTime <= goto.endTime)
    .sort((a, b) => a.monotonicTime - b.monotonicTime)
  if (hops.length === 0) return undefined
  for (let i = 0; i < hops.length - 1; i++) {
    if (!isRedirectStatus(hops[i].statusRaw)) return undefined
  }
  const last = hops[hops.length - 1]
  if (isRedirectStatus(last.statusRaw)) return undefined
  // No response (still pending, aborted or a network error): nothing
  // proves the page loaded, so say nothing rather than "loaded".
  if (last.statusRaw <= 0) return undefined
  const url = originAndPath(last.url)
  if (!url) return undefined
  return { url, status: last.statusRaw }
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status <= 399 && status !== 304
}

/** Parse every request line in a `trace.network` stream. Lines that
 * aren't requests, or don't parse, are skipped. */
export function parseNetworkRequests(networkJsonl: string): NetworkRequest[] {
  const out: NetworkRequest[] = []
  for (const line of networkJsonl.split('\n')) {
    if (!line) continue
    let evt: unknown
    try {
      evt = JSON.parse(line)
    } catch {
      continue
    }
    const req = parseNetworkEvent(evt)
    if (req) out.push(req)
  }
  return out
}

/** Pull the request fields out of one `trace.network` event line.
 * Returns `undefined` for anything we can't make sense of (wrong type,
 * missing snapshot, missing url/method). Tolerant by design — a single
 * malformed line drops one entry, not the whole block.
 *
 * Lives here, beside the other trace readers, so both this file and the
 * network-log loader parse requests one way; the network-log loader
 * already imports its zip and anchor helpers from here. */
export function parseNetworkEvent(evt: unknown): NetworkRequest | undefined {
  if (typeof evt !== 'object' || evt === null) return undefined
  const e = evt as Record<string, unknown>
  if (e.type !== 'resource-snapshot') return undefined
  const snap = e.snapshot
  if (typeof snap !== 'object' || snap === null) return undefined
  const s = snap as Record<string, unknown>

  // _monotonicTime is the post-modernization field name (set by
  // `_modernize_2_to_3` in playwright-core). Older trace versions
  // shouldn't reach us in practice — Playwright modernizes before
  // emitting — but absence falls through to undefined.
  const monotonicTime = typeof s._monotonicTime === 'number' ? s._monotonicTime : undefined
  if (monotonicTime === undefined) return undefined

  const req = s.request
  if (typeof req !== 'object' || req === null) return undefined
  const r = req as Record<string, unknown>
  const url = typeof r.url === 'string' ? r.url : undefined
  const method = typeof r.method === 'string' ? r.method : undefined
  if (!url || !method) return undefined

  // `response` is always present in the modernized shape; status and
  // body size live under it. Pending entries (flushed via
  // `flushHarEntries` at trace stop) carry sentinel status `<= 0`
  // per Playwright's convention (`traceRequests.js` shows the same
  // "> 0 ? status : ERR" branch).
  const res = s.response
  let statusRaw = -1
  let durationRaw = -1
  if (typeof res === 'object' && res !== null) {
    const rs = res as Record<string, unknown>
    if (typeof rs.status === 'number') statusRaw = rs.status
  }
  // HAR `time` field is duration in ms. Lives at the top-level of
  // the entry (not nested under response) per HAR 1.2 spec.
  if (typeof s.time === 'number') durationRaw = s.time

  const out: NetworkRequest = { monotonicTime, url, method, statusRaw, durationRaw }
  // The page and frame ids and the resource type Playwright stamps on
  // every request a page makes.
  if (typeof s.pageref === 'string') out.pageRef = s.pageref
  if (typeof s._frameref === 'string') out.frameRef = s._frameref
  if (typeof s._resourceType === 'string') out.resourceType = s._resourceType
  return out
}

/**
 * Find the failure anchor's `startTime` (in trace monotonic ms) by
 * walking the `trace.trace` JSONL stream. The anchor is the `before`
 * event paired by `callId` with the first `after` event carrying a
 * non-empty error.
 *
 * Returns `undefined` when no failure can be located — passing tests
 * never have an `after.error`, and a malformed trace (no recoverable
 * before/after pairs) also short-circuits here.
 *
 * Extracted so the network-log loader can anchor its
 * relative timestamps against the SAME failure point the trace-
 * neighborhood loader uses. Two separate anchor scans would drift if
 * one parser added tolerance the other didn't. The trace-neighborhood
 * extraction delegates to {@link parseTraceEvents} (which returns this
 * value alongside the before-event map), so a behavior change here
 * propagates to both call sites at once.
 */
export function findFailureStartTimeInTrace(jsonl: string): number | undefined {
  return parseTraceEvents(jsonl)?.failureStartTime
}

/** Internal parsed-event bag: the before-event map (keyed by callId)
 * plus the failure anchor (callId + startTime). Both
 * `computeNeighborhoodFromTrace` and `findFailureStartTimeInTrace`
 * consume this; centralizing the walk avoids two near-identical
 * loops drifting apart. Returns `undefined` when the trace had no
 * recoverable anchor. */
function parseTraceEvents(jsonl: string): {
  beforeByCallId: Map<string, BeforeEvent>
  failureCallId: string
  failureStartTime: number
  /** The page and main frame each action ran on, from that action's own
   * main-frame page snapshot. Actions without a snapshot have no entry. */
  mainFrameByCallId: Map<string, { pageId: string; frameId: string }>
} | undefined {
  const beforeByCallId = new Map<string, BeforeEvent>()
  const mainFrameByCallId = new Map<string, { pageId: string; frameId: string }>()
  let failureCallId: string | undefined
  let failureStartTime: number | undefined

  for (const line of jsonl.split('\n')) {
    if (!line) continue
    let evt: unknown
    try {
      evt = JSON.parse(line)
    } catch {
      continue
    }
    if (!isEventLike(evt)) continue

    if (evt.type === 'before' && typeof evt.callId === 'string') {
      const be: BeforeEvent = {
        callId: evt.callId,
        startTime: typeof evt.startTime === 'number' ? evt.startTime : 0,
        klass: typeof evt.class === 'string' ? evt.class : '',
        method: typeof evt.method === 'string' ? evt.method : '',
        params: isPlainObject(evt.params) ? evt.params : undefined,
      }
      beforeByCallId.set(evt.callId, be)
      continue
    }

    if (evt.type === 'frame-snapshot' && isPlainObject(evt.snapshot)) {
      // A page snapshot taken around an action names the action, its
      // page and the frame. The main frame's snapshot is how a `goto` is
      // tied to its own page and frame, since the action record itself
      // carries neither.
      const snap = evt.snapshot
      if (
        snap.isMainFrame === true
        && typeof snap.callId === 'string'
        && typeof snap.pageId === 'string'
        && typeof snap.frameId === 'string'
      ) {
        mainFrameByCallId.set(snap.callId, { pageId: snap.pageId, frameId: snap.frameId })
      }
      continue
    }

    if (evt.type === 'after' && typeof evt.callId === 'string') {
      const before = beforeByCallId.get(evt.callId)
      if (before && typeof evt.endTime === 'number') before.endTime = evt.endTime
      // Failure anchor: first `after` event with a non-empty error.
      // Playwright sets `error` to `metadata.error?.error`, so a
      // truthy non-empty object signals a real failure.
      if (failureCallId === undefined && hasNonEmptyError(evt.error)) {
        const matchingBefore = beforeByCallId.get(evt.callId)
        if (matchingBefore) {
          failureCallId = evt.callId
          failureStartTime = matchingBefore.startTime
        }
      }
      continue
    }
  }

  if (failureCallId === undefined || failureStartTime === undefined) return undefined
  return { beforeByCallId, failureCallId, failureStartTime, mainFrameByCallId }
}

/** Internal in-memory representation of a parsed `before` event. We
 * carry only the fields the renderer and the goto landing need;
 * everything else (parentId, stepId, stack frames, snapshot ids) is
 * dropped at parse time so the rest of the pipeline doesn't need to
 * reason about Playwright internals. */
interface BeforeEvent {
  callId: string
  startTime: number
  /** From the paired `after` event; absent when the action never
   * finished in the trace. */
  endTime?: number
  klass: string
  method: string
  params?: Record<string, unknown>
}

/** Convert one `BeforeEvent` to the renderer-friendly `TraceAction`
 * shape. `action` is `<class>.<method>` (e.g. `Locator.click`), kept
 * canonical so prompt-side rendering doesn't need to know Playwright's
 * type system. `selector` and `arg` extract the most-useful fields
 * from `params` when present; the renderer applies the per-line
 * truncation cap on top. */
function beforeEventToAction(be: BeforeEvent, t0: number): TraceAction {
  const action = be.klass && be.method
    ? `${be.klass}.${be.method}`
    : be.method || be.klass || 'unknown'

  const out: TraceAction = {
    action,
    // Playwright emits monotonicTime in ms; subtract the failure
    // anchor so the result is "ms before failure" (negative).
    timestampMs: Math.round(be.startTime - t0),
  }

  if (be.params) {
    const selector = pickStringParam(be.params, 'selector')
      ?? pickStringParam(be.params, 'expression')
    if (selector !== undefined) out.selector = selector

    const arg = pickStringParam(be.params, 'value')
      ?? pickStringParam(be.params, 'url')
      ?? pickStringParam(be.params, 'expected')
      ?? pickStringParam(be.params, 'text')
    if (arg !== undefined) out.arg = arg
  }

  return out
}

function pickStringParam(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key]
  if (typeof v === 'string' && v.length > 0) return v
  return undefined
}

function hasNonEmptyError(err: unknown): boolean {
  if (err === undefined || err === null) return false
  if (typeof err === 'string') return err.length > 0
  if (typeof err === 'object') {
    const e = err as Record<string, unknown>
    // Playwright shapes errors as `{ name, message, stack }` — any
    // non-empty message is signal enough that this `after` event
    // marks the failing action.
    return typeof e.message === 'string' && e.message.length > 0
  }
  return false
}

function isEventLike(x: unknown): x is { type?: unknown; callId?: unknown; startTime?: unknown; endTime?: unknown; class?: unknown; method?: unknown; params?: unknown; error?: unknown; snapshot?: unknown } {
  return typeof x === 'object' && x !== null
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}
