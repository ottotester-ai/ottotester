/**
 * Console-log loader tests.
 *
 * Exercises the pure {@link computeConsoleLogFromTrace} so each filter
 * branch is reachable from synthetic JSONL — same discipline as the
 * network-log tests in this directory. The on-disk
 * {@link loadConsoleLog} path is integration-shaped (zip reads,
 * findFailureStartTimeInTrace) and is already covered transitively by
 * the network-log fixtures that exercise the same helpers; the value
 * here is pinning the filter algebra.
 */
import { describe, it, expect } from 'vitest'
import {
  computeConsoleLogFromTrace,
  resolveConsoleLogEnabled,
  resolveConsoleLogRecentCount,
  resolveConsoleLogGapWindowSeconds,
  resolveConsoleLogMaxLines,
  DEFAULT_RECENT_COUNT,
  DEFAULT_GAP_WINDOW_SECONDS,
  DEFAULT_MAX_LINES,
  MAX_RECENT_COUNT,
} from '../consoleLog.js'

/** Build one trace.trace line for a console message. Monotonic time
 * is in the same units the real Playwright trace uses (ms since some
 * arbitrary epoch — only deltas matter). */
function consoleEvent(opts: {
  monotonicTime: number
  messageType: 'error' | 'warning' | 'log' | 'info'
  text: string
  location?: { url: string; lineNumber?: number }
}): string {
  return JSON.stringify({
    type: 'console',
    _monotonicTime: opts.monotonicTime,
    messageType: opts.messageType,
    text: opts.text,
    location: opts.location,
  })
}

/** Build one trace.trace line for a pageError event. */
function pageErrorEvent(opts: {
  monotonicTime: number
  name?: string
  message: string
  stack?: string
}): string {
  return JSON.stringify({
    type: 'event',
    method: 'pageError',
    _monotonicTime: opts.monotonicTime,
    params: {
      error: {
        name: opts.name,
        message: opts.message,
        stack: opts.stack,
      },
    },
  })
}

const defaultOpts = {
  recentCount: DEFAULT_RECENT_COUNT,
  recentWindowSeconds: DEFAULT_GAP_WINDOW_SECONDS,
  maxLines: DEFAULT_MAX_LINES,
}

describe('computeConsoleLogFromTrace — real runner `time` field', () => {
  it('extracts console + pageError events written with `time` (the field the runner actually uses)', () => {
    // Playwright's test runner writes console / pageError trace events with a
    // `time` field — NOT `_monotonicTime`. The loader once read only
    // `_monotonicTime`/`monotonicTime`, so every real event was silently
    // dropped. Build the events with `time` directly (the fixture helpers
    // above hard-code `_monotonicTime`, which is exactly what masked this).
    const jsonl = [
      JSON.stringify({ type: 'console', time: 2000, messageType: 'error', text: 'boom' }),
      JSON.stringify({
        type: 'event',
        method: 'pageError',
        time: 2500,
        params: { error: { name: 'Error', message: 'nope' } },
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 3000, defaultOpts)
    expect(result).toBeDefined()
    const kinds = result!.entries.map(e => e.kind)
    expect(kinds).toContain('console-error')
    expect(kinds).toContain('pageError')
  })

  it('still reads the legacy `_monotonicTime` shape (back-compat)', () => {
    const jsonl = consoleEvent({ monotonicTime: 2000, messageType: 'error', text: 'legacy' })
    const result = computeConsoleLogFromTrace(jsonl, 3000, defaultOpts)
    expect(result!.entries.some(e => e.kind === 'console-error')).toBe(true)
  })
})

describe('computeConsoleLogFromTrace — filter algebra', () => {
  it('returns undefined when the trace has no console / pageError records', () => {
    const jsonl = [
      JSON.stringify({ type: 'before', callId: 'c1' }),
      JSON.stringify({ type: 'console', _monotonicTime: 100, messageType: 'log', text: 'noise' }),
    ].join('\n')
    expect(computeConsoleLogFromTrace(jsonl, 1000, defaultOpts)).toBeUndefined()
  })

  it('always surfaces pageError events regardless of when they fired', () => {
    // Anchor at 10_000ms. The pageError at 2_000ms is way before the
    // 3-second recent window (which starts at 7_000ms). It must
    // still be in the output because high-severity events surface
    // for the full test duration.
    const jsonl = [
      pageErrorEvent({
        monotonicTime: 2000,
        name: 'TypeError',
        message: 'Cannot read properties of null (reading "click")',
        stack: '    at applyPromo (checkout.bundle.js:1102:5)',
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.kind).toBe('pageError')
    expect(result.entries[0]!.errorName).toBe('TypeError')
    expect(result.entries[0]!.message).toContain('Cannot read properties of null')
    expect(result.entries[0]!.source).toBe('checkout.bundle.js:1102')
    expect(result.entries[0]!.relativeMs).toBe(-8000)
  })

  it('always surfaces console.error events regardless of when they fired', () => {
    const jsonl = [
      consoleEvent({
        monotonicTime: 1000,
        messageType: 'error',
        text: 'Failed to load resource: 404',
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.kind).toBe('console-error')
  })

  it('drops console.log / console.info / console.debug — dev noise floor', () => {
    const jsonl = [
      consoleEvent({ monotonicTime: 8000, messageType: 'log', text: 'log msg' }),
      consoleEvent({ monotonicTime: 8500, messageType: 'info', text: 'info msg' }),
    ].join('\n')
    expect(computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)).toBeUndefined()
  })

  it('includes console.warn only when in the recent window', () => {
    // Warn at 2_000ms (way before window) — dropped.
    // Warn at 8_500ms (inside the 7_000–10_000ms window) — kept.
    const jsonl = [
      consoleEvent({
        monotonicTime: 2000,
        messageType: 'warning',
        text: 'Old deprecation noise (should drop)',
      }),
      consoleEvent({
        monotonicTime: 8500,
        messageType: 'warning',
        text: 'Recent warn (should keep)',
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.kind).toBe('console-warn')
    expect(result.entries[0]!.message).toContain('Recent warn')
  })

  it('post-failure events are excluded — they are teardown artifacts', () => {
    const jsonl = [
      consoleEvent({ monotonicTime: 9500, messageType: 'error', text: 'pre-failure' }),
      // Anchor at 10_000ms — the next event is AFTER the anchor.
      consoleEvent({ monotonicTime: 10500, messageType: 'error', text: 'post-failure (drop)' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.message).toBe('pre-failure')
  })

  it('returns isGap=true when zero events fell in the recent window even if older errors are present', () => {
    // Errors at 2_000ms — kept (high-severity).
    // No events in the 7_000–10_000ms window — gap.
    const jsonl = [
      consoleEvent({ monotonicTime: 2000, messageType: 'error', text: 'early' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.isGap).toBe(true)
    expect(result.entries).toHaveLength(1)
    expect(result.gapWindowSeconds).toBe(DEFAULT_GAP_WINDOW_SECONDS)
  })

  it('returns isGap=false when at least one event fell in the recent window', () => {
    const jsonl = [
      consoleEvent({ monotonicTime: 8500, messageType: 'warning', text: 'in window' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.isGap).toBe(false)
  })

  it('hard-caps total returned rows at maxLines, preferring most-recent', () => {
    // 8 errors spread across the test duration. maxLines=3 — keep
    // the 3 most-recent ones. (Errors are always candidates by
    // filter 1; without the cap all 8 would surface.)
    const lines: string[] = []
    for (let i = 1; i <= 8; i++) {
      lines.push(
        consoleEvent({
          monotonicTime: i * 1000,
          messageType: 'error',
          text: `error #${i}`,
        }),
      )
    }
    const result = computeConsoleLogFromTrace(
      lines.join('\n'),
      9000,
      { ...defaultOpts, maxLines: 3 },
    )!
    expect(result.entries.map((e) => e.message)).toEqual([
      'error #6',
      'error #7',
      'error #8',
    ])
  })

  it('dedupes events that match both filter branches', () => {
    // One console.error fires inside the window — it's a candidate
    // for both "all errors" (filter 1) AND "last N in window"
    // (filter 2). It must appear once.
    const jsonl = [
      consoleEvent({ monotonicTime: 8500, messageType: 'error', text: 'in both buckets' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
  })

  it('returns entries in chronological order (oldest first), matching the network-log render order', () => {
    const jsonl = [
      consoleEvent({ monotonicTime: 8500, messageType: 'warning', text: 'middle' }),
      consoleEvent({ monotonicTime: 2000, messageType: 'error', text: 'oldest' }),
      pageErrorEvent({ monotonicTime: 9500, message: 'newest' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries.map((e) => e.message)).toEqual(['oldest', 'middle', 'newest'])
  })

  it('tolerates malformed JSONL — drops the bad line, keeps the rest', () => {
    const jsonl = [
      consoleEvent({ monotonicTime: 8500, messageType: 'error', text: 'good' }),
      'this is not json{garbage',
      consoleEvent({ monotonicTime: 9000, messageType: 'error', text: 'also good' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(2)
  })

  it('drops events whose _monotonicTime is missing or non-numeric', () => {
    const lines = [
      JSON.stringify({
        type: 'console',
        messageType: 'error',
        text: 'no time',
      }),
      JSON.stringify({
        type: 'console',
        _monotonicTime: 'not a number',
        messageType: 'error',
        text: 'string time',
      }),
      consoleEvent({ monotonicTime: 8500, messageType: 'error', text: 'good' }),
    ]
    const result = computeConsoleLogFromTrace(lines.join('\n'), 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.message).toBe('good')
  })

  it('truncates very long message bodies with an ellipsis', () => {
    const long = 'x'.repeat(500)
    const jsonl = [
      consoleEvent({ monotonicTime: 8500, messageType: 'error', text: long }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries[0]!.message.length).toBeLessThanOrEqual(200)
    expect(result.entries[0]!.message.endsWith('…')).toBe(true)
  })

  it('returns undefined when maxLines is 0 — short-circuit guard', () => {
    const jsonl = [consoleEvent({ monotonicTime: 8500, messageType: 'error', text: 'x' })].join(
      '\n',
    )
    expect(
      computeConsoleLogFromTrace(jsonl, 10000, { ...defaultOpts, maxLines: 0 }),
    ).toBeUndefined()
  })

  it('extracts a source location from a pageError v8 stack frame', () => {
    const jsonl = [
      pageErrorEvent({
        monotonicTime: 8000,
        message: 'boom',
        stack:
          'Error: boom\n    at applyPromo (checkout.bundle.js:1102:5)\n    at HTMLButtonElement.<anonymous> (checkout.bundle.js:1056:3)',
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries[0]!.source).toBe('checkout.bundle.js:1102')
  })

  it('parses console messageType "warning" — Playwright canonical spelling', () => {
    const jsonl = [
      consoleEvent({
        monotonicTime: 8500,
        messageType: 'warning',
        text: 'canonical playwright spelling',
      }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, 10000, defaultOpts)!
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]!.kind).toBe('console-warn')
  })
})

describe('computeConsoleLogFromTrace — whole-test mode (no failure anchor)', () => {
  it('with failureStartTime undefined, captures pageError + console.error across the whole test and re-anchors relativeMs to end-of-test', () => {
    const jsonl = [
      pageErrorEvent({ monotonicTime: 1000, message: 'early boom' }),
      consoleEvent({ monotonicTime: 5000, messageType: 'error', text: 'mid error', location: { url: 'app.js' } }),
      consoleEvent({ monotonicTime: 9000, messageType: 'log', text: 'noise' }),
    ].join('\n')
    const result = computeConsoleLogFromTrace(jsonl, undefined, defaultOpts)!
    expect(result).toBeDefined()
    const kinds = result.entries.map(e => e.kind)
    // Both high-severity events captured regardless of timing; the
    // console.log is dropped (below the severity floor).
    expect(kinds).toContain('pageError')
    expect(kinds).toContain('console-error')
    // relativeMs is anchored on the last event (9000), so earlier events
    // read as negative offsets, none positive.
    for (const e of result.entries) expect(e.relativeMs).toBeLessThanOrEqual(0)
  })

  it('returns undefined when there are no console / pageError records', () => {
    const jsonl = JSON.stringify({ type: 'console', _monotonicTime: 100, messageType: 'log', text: 'noise' })
    expect(computeConsoleLogFromTrace(jsonl, undefined, defaultOpts)).toBeUndefined()
  })
})

describe('env-var resolvers — same shape as networkLog resolvers', () => {
  const original = { ...process.env }
  afterEach(() => {
    process.env = { ...original }
  })

  it('resolveConsoleLogEnabled — default ON, accepts truthy variants', () => {
    delete process.env.ANALYZER_CONSOLE_ENABLED
    expect(resolveConsoleLogEnabled()).toBe(true)
    process.env.ANALYZER_CONSOLE_ENABLED = 'on'
    expect(resolveConsoleLogEnabled()).toBe(true)
    process.env.ANALYZER_CONSOLE_ENABLED = '0'
    expect(resolveConsoleLogEnabled()).toBe(false)
    process.env.ANALYZER_CONSOLE_ENABLED = 'no'
    expect(resolveConsoleLogEnabled()).toBe(false)
  })

  it('resolveConsoleLogRecentCount — clamps to [1, MAX_RECENT_COUNT]', () => {
    delete process.env.ANALYZER_CONSOLE_RECENT_COUNT
    expect(resolveConsoleLogRecentCount()).toBe(DEFAULT_RECENT_COUNT)
    process.env.ANALYZER_CONSOLE_RECENT_COUNT = '0'
    expect(resolveConsoleLogRecentCount()).toBe(DEFAULT_RECENT_COUNT)
    process.env.ANALYZER_CONSOLE_RECENT_COUNT = '999'
    expect(resolveConsoleLogRecentCount()).toBe(MAX_RECENT_COUNT)
    process.env.ANALYZER_CONSOLE_RECENT_COUNT = '7'
    expect(resolveConsoleLogRecentCount()).toBe(7)
  })

  it('resolveConsoleLogGapWindowSeconds — accepts fractional, clamps upper', () => {
    delete process.env.ANALYZER_CONSOLE_GAP_WINDOW_SECONDS
    expect(resolveConsoleLogGapWindowSeconds()).toBe(DEFAULT_GAP_WINDOW_SECONDS)
    process.env.ANALYZER_CONSOLE_GAP_WINDOW_SECONDS = '1.5'
    expect(resolveConsoleLogGapWindowSeconds()).toBe(1.5)
    process.env.ANALYZER_CONSOLE_GAP_WINDOW_SECONDS = '9999'
    expect(resolveConsoleLogGapWindowSeconds()).toBeLessThanOrEqual(30)
  })

  it('resolveConsoleLogMaxLines — defaults, clamps', () => {
    delete process.env.ANALYZER_CONSOLE_MAX_LINES
    expect(resolveConsoleLogMaxLines()).toBe(DEFAULT_MAX_LINES)
    process.env.ANALYZER_CONSOLE_MAX_LINES = '5'
    expect(resolveConsoleLogMaxLines()).toBe(5)
  })
})

// Vitest test hook for the env-var resolver block above.
import { afterEach } from 'vitest'
