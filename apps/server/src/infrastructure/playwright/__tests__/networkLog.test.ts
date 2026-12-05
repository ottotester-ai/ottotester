/**
 * Network-log loader — tests for the Playwright network log.
 *
 * Split into layers mirroring `traceNeighborhood.test.ts`:
 *   1. `computeNetworkLogFromTrace` — pure parser, no I/O. Locks the
 *      filter logic (4xx/5xx + last-N-within-W), the cap behavior,
 *      the gap-detection branch, and pending-request rendering.
 *   2. `truncateUrl` — pure URL helper.
 *   3. `loadNetworkLog` — disk-walking entry point. Uses a real OS
 *      temp dir + a synthetic Playwright run-dir layout containing
 *      both `trace.trace` (for the failure anchor) AND `trace.network`
 *      (for the resource-snapshot stream) inside one zip.
 *   4. Env knobs (`ANALYZER_NETWORK_*`) — kill switch + cap clamping.
 *
 * Zip construction reuses the same minimal store/deflate builders
 * from `traceNeighborhood.test.ts` — copied here rather than
 * re-exported because the helpers are test-only and copying keeps the
 * networkLog suite self-contained. If the zip format changes (it
 * won't — it's ZIP 1989, the youngest stable format alive) a single-
 * file update brings both suites back in sync.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { runOutputDir } from '../runFolderNames.js'
import {
  computeNetworkLogFromTrace,
  truncateUrl,
  loadNetworkLog,
  resolveNetworkLogEnabled,
  resolveNetworkLogRecentCount,
  resolveNetworkLogGapWindowSeconds,
  resolveNetworkLogMaxLines,
  DEFAULT_RECENT_COUNT,
  DEFAULT_GAP_WINDOW_SECONDS,
  DEFAULT_MAX_LINES,
  MAX_RECENT_COUNT,
  MAX_GAP_WINDOW_SECONDS,
  MAX_MAX_LINES,
} from '@server/infrastructure/playwright/networkLog.js'

/** Build a multi-entry zip containing `trace.trace` + `trace.network`
 * (and any additional entries) using deflate (method 8). Returns the
 * zip bytes. The real Playwright zip uses deflate exclusively, so
 * this is the codepath actually exercised in production. */
function buildMultiEntryZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  let localBlocks: Buffer[] = []
  let cdBlocks: Buffer[] = []
  let cumulativeOffset = 0

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf-8')
    const body = zlib.deflateRawSync(data)
    const compressedSize = body.length
    const uncompressedSize = data.length
    const compressionMethod = 8

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(compressionMethod, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(compressedSize, 18)
    local.writeUInt32LE(uncompressedSize, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    const localBlock = Buffer.concat([local, nameBuf, body])

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(compressionMethod, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(0, 16)
    cd.writeUInt32LE(compressedSize, 20)
    cd.writeUInt32LE(uncompressedSize, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(cumulativeOffset, 42)

    cdBlocks.push(Buffer.concat([cd, nameBuf]))
    localBlocks.push(localBlock)
    cumulativeOffset += localBlock.length
  }

  const localConcat = Buffer.concat(localBlocks)
  const cdConcat = Buffer.concat(cdBlocks)
  const cdOffset = localConcat.length
  const cdSize = cdConcat.length

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([localConcat, cdConcat, eocd])
}

/** Build a Playwright `resource-snapshot` event matching what
 * `onEntryFinished` emits (post-modernization shape). The default
 * status `200` / duration `50` matches a clean finished request;
 * pass `status: -1` / `time: -1` to simulate pending requests at
 * trace stop. */
function resourceSnapshot(opts: {
  url: string
  method?: string
  status?: number
  time?: number
  monotonicTime: number
}): Record<string, unknown> {
  return {
    type: 'resource-snapshot',
    snapshot: {
      _frameref: 'frame-x',
      _monotonicTime: opts.monotonicTime,
      time: opts.time ?? 50,
      request: {
        url: opts.url,
        method: opts.method ?? 'GET',
        headers: [],
      },
      response: {
        status: opts.status ?? 200,
        statusText: 'OK',
        headers: [],
        content: { mimeType: 'application/json' },
      },
    },
  }
}

/** Serialize a list of events as JSONL — one event per line. */
function jsonl(events: Array<Record<string, unknown>>): string {
  return events.map(e => JSON.stringify(e)).join('\n')
}

describe('computeNetworkLogFromTrace', () => {
  it('returns the last-N within window when all calls succeed', () => {
    // Failure anchor at t=10000. Calls at 7000, 8000, 9000, 9500 —
    // all within the 3s window. recentCount=5, no 4xx/5xx → output is
    // all 4 calls in chronological order.
    const events = [
      resourceSnapshot({ url: 'https://x/api/a', monotonicTime: 7000 }),
      resourceSnapshot({ url: 'https://x/api/b', monotonicTime: 8000 }),
      resourceSnapshot({ url: 'https://x/api/c', monotonicTime: 9000 }),
      resourceSnapshot({ url: 'https://x/api/d', monotonicTime: 9500 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.isGap).toBe(false)
    // Window value threaded into the result so the prompt renderer
    // can quote it without re-reading the env var.
    expect(out!.gapWindowSeconds).toBe(3)
    expect(out!.entries).toHaveLength(4)
    expect(out!.entries.map(e => e.url)).toEqual(['https://x/api/a', 'https://x/api/b', 'https://x/api/c', 'https://x/api/d'])
    expect(out!.entries.map(e => e.relativeMs)).toEqual([-3000, -2000, -1000, -500])
  })

  it('includes a 500 from mid-test even when recent calls dominate the window', () => {
    // Failure anchor at t=10000. 500 at t=2000 (way before window).
    // Clean calls at 8000, 9000, 9500 (within window).
    const events = [
      resourceSnapshot({ url: 'https://x/api/old-fail', monotonicTime: 2000, status: 500 }),
      resourceSnapshot({ url: 'https://x/api/recent-1', monotonicTime: 8000 }),
      resourceSnapshot({ url: 'https://x/api/recent-2', monotonicTime: 9000 }),
      resourceSnapshot({ url: 'https://x/api/recent-3', monotonicTime: 9500 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.isGap).toBe(false)
    expect(out!.entries).toHaveLength(4)
    // 500 first (oldest), then chronologically recent calls.
    expect(out!.entries[0]!.status).toBe(500)
    expect(out!.entries[0]!.relativeMs).toBe(-8000)
    expect(out!.entries.slice(1).map(e => e.url)).toEqual(['https://x/api/recent-1', 'https://x/api/recent-2', 'https://x/api/recent-3'])
  })

  it('caps at maxLines, preferring most-recent on overflow', () => {
    // 12 calls all 4xx, evenly spaced before the failure. With
    // maxLines=10 and no recent calls in the window, we keep the
    // 10 most-recent 4xx (older ones drop).
    const events: Array<Record<string, unknown>> = []
    for (let i = 0; i < 12; i++) {
      events.push(resourceSnapshot({
        url: `https://x/api/${i}`,
        monotonicTime: 1000 + i * 100, // 1000, 1100, ..., 2100
        status: 404,
      }))
    }
    const out = computeNetworkLogFromTrace(jsonl(events), 5000, {
      recentCount: 5,
      recentWindowSeconds: 1, // 1s window → none of these are "recent"
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(10)
    // Trimmed two oldest (i=0,1); kept i=2..11.
    expect(out!.entries[0]!.url).toBe('https://x/api/2')
    expect(out!.entries[9]!.url).toBe('https://x/api/11')
  })

  it('flags isGap when no requests fired in the window', () => {
    // Only calls fired well before the window. The combined filter
    // still returns the 4xx (whole-test), but isGap is true.
    const events = [
      resourceSnapshot({ url: 'https://x/api/x', monotonicTime: 1000, status: 500 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3, // window is t=7000..10000; the 500 is at 1000
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.isGap).toBe(true)
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0]!.status).toBe(500)
  })

  it('flags isGap with empty entries when no requests at all in scope', () => {
    // Single call at 1000, no 4xx/5xx, outside the window. The 200
    // doesn't qualify for either filter (it's a 2xx and outside the
    // window) so combined entries is empty.
    const events = [
      resourceSnapshot({ url: 'https://x/api/x', monotonicTime: 1000, status: 200 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.isGap).toBe(true)
    expect(out!.entries).toHaveLength(0)
  })

  it('renders pending requests with no status / no duration', () => {
    // A request that was still in flight at trace stop has status -1
    // and time -1 (Playwright's sentinel for "unfinished").
    const events = [
      resourceSnapshot({
        url: 'https://x/api/poll',
        method: 'GET',
        monotonicTime: 9900,
        status: -1,
        time: -1,
      }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(1)
    const e = out!.entries[0]!
    expect(e.pending).toBe(true)
    expect(e.status).toBeUndefined()
    expect(e.durationMs).toBeUndefined()
    // Relative timestamp is from the request's _start_ time (not the
    // never-arriving response), so even a pending request has a
    // meaningful negative offset.
    expect(e.relativeMs).toBe(-100)
  })

  it('dedups when a 4xx is ALSO in the recent window', () => {
    // 500 at t=9000 is both a "whole-test 4xx/5xx" AND a "last-5
    // within 3s window" candidate. It should appear exactly once.
    const events = [
      resourceSnapshot({ url: 'https://x/api/boom', monotonicTime: 9000, status: 500 }),
      resourceSnapshot({ url: 'https://x/api/ok', monotonicTime: 9500 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(2)
    expect(out!.entries.filter(e => e.url === 'https://x/api/boom')).toHaveLength(1)
  })

  it('drops events that started after the failure anchor', () => {
    // Teardown noise — a request that started AFTER the failure
    // shouldn't appear in the slice (the analyzer doesn't care what
    // the browser did during cleanup).
    const events = [
      resourceSnapshot({ url: 'https://x/api/early', monotonicTime: 9000 }),
      resourceSnapshot({ url: 'https://x/api/teardown', monotonicTime: 11000 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries.map(e => e.url)).toEqual(['https://x/api/early'])
  })

  it('returns undefined when no events parse at all', () => {
    expect(computeNetworkLogFromTrace('', 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })).toBeUndefined()
  })

  it('skips malformed lines and processes the rest', () => {
    const events = [
      resourceSnapshot({ url: 'https://x/api/a', monotonicTime: 9000, status: 500 }),
    ]
    const stream = ['not json', jsonl(events), 'also not json'].join('\n')
    const out = computeNetworkLogFromTrace(stream, 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(1)
  })

  it('returns undefined when maxLines <= 0', () => {
    const events = [resourceSnapshot({ url: 'https://x/api/a', monotonicTime: 9000 })]
    expect(computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 0,
    })).toBeUndefined()
  })

  it('honors recentCount = 1 by keeping just the most recent in-window call', () => {
    const events = [
      resourceSnapshot({ url: 'https://x/api/a', monotonicTime: 9000 }),
      resourceSnapshot({ url: 'https://x/api/b', monotonicTime: 9500 }),
      resourceSnapshot({ url: 'https://x/api/c', monotonicTime: 9800 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), 10000, {
      recentCount: 1,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(1)
    expect(out!.entries[0]!.url).toBe('https://x/api/c')
  })
})

describe('computeNetworkLogFromTrace — whole-test mode (no failure anchor)', () => {
  it('with failureStartTime undefined, anchors on the last event and keeps every 4xx/5xx for the whole test', () => {
    // A PASSING test: no failure, errors spread across the run. The
    // anchor falls back to the max event time so nothing is dropped and
    // all 4xx/5xx surface.
    const events = [
      resourceSnapshot({ url: '/api/early-500', status: 500, monotonicTime: 1000 }),
      resourceSnapshot({ url: '/api/ok', status: 200, monotonicTime: 5000 }),
      resourceSnapshot({ url: '/api/late-404', status: 404, monotonicTime: 9000 }),
    ]
    const out = computeNetworkLogFromTrace(jsonl(events), undefined, {
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    const urls = out!.entries.map(e => e.url)
    // Both errors captured regardless of when they fired — the 500 at the
    // very start would have been dropped by a failure anchor.
    expect(urls).toContain('/api/early-500')
    expect(urls).toContain('/api/late-404')
  })

  it('returns undefined when there are no network events at all', () => {
    expect(computeNetworkLogFromTrace('', undefined, { recentCount: 5, recentWindowSeconds: 3, maxLines: 10 }))
      .toBeUndefined()
  })
})

describe('truncateUrl', () => {
  it('keeps the full URL verbatim — host + path + query (operators want the whole thing)', () => {
    const url = 'https://example.com/api/items?status=active&page=2'
    expect(truncateUrl(url)).toBe(url)
  })

  it('keeps a long (non-secret) query string in full (well under the safety cap)', () => {
    const url = 'https://example.com/api/poll?q=' + 'x'.repeat(300)
    expect(truncateUrl(url)).toBe(url)
  })

  it('redacts secret query values (token/sig) while keeping the URL structure', () => {
    const out = truncateUrl('https://x/api/asset?id=42&token=abc123&sig=deadbeef')
    expect(out).toBe('https://x/api/asset?id=42&token=[redacted]&sig=[redacted]')
  })

  it('passes a non-absolute path through unchanged', () => {
    expect(truncateUrl('/just/a/path?x=1')).toBe('/just/a/path?x=1')
  })

  it('clips only a pathological URL (huge data: URI) at the 2 KB safety cap', () => {
    const huge = 'data:image/png;base64,' + 'A'.repeat(5000)
    const out = truncateUrl(huge)
    expect(out.length).toBeLessThanOrEqual(2048)
    expect(out.endsWith('…')).toBe(true)
    expect(out.startsWith('data:image/png;base64,')).toBe(true)
  })
})

describe('loadNetworkLog (disk integration)', () => {
  let runDir = ''
  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-netlog-int-'))
    fs.mkdirSync(path.join(runOutputDir(runDir), 'test-results'), { recursive: true })
  })
  afterEach(() => {
    try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  })

  /** Seed a slug dir with `error-context.md` + a multi-entry trace
   * zip containing `trace.trace` (carrying the failure anchor) and
   * `trace.network` (carrying the resource events). */
  function seedSlugDir(slug: string, opts: {
    testName: string
    traceTraceJsonl: string
    networkJsonl: string
  }) {
    const dir = path.join(runOutputDir(runDir), 'test-results', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'error-context.md'),
      `# Test info\n- Name: spec >> ${opts.testName}\n\n# Page snapshot\n\`\`\`\n- generic: x\n\`\`\`\n`,
    )
    fs.writeFileSync(path.join(dir, 'trace.zip'), buildMultiEntryZip([
      { name: 'trace.trace', data: Buffer.from(opts.traceTraceJsonl) },
      { name: 'trace.network', data: Buffer.from(opts.networkJsonl) },
    ]))
  }

  it('loads the network log for the matching test', () => {
    // Failure at t=10000 (Locator.click failed). Two clean calls
    // within the 3s window — output is both.
    const traceTrace = jsonl([
      { type: 'before', callId: 'a', startTime: 1000, class: 'Page', method: 'goto' },
      { type: 'after', callId: 'a', endTime: 1010 },
      { type: 'before', callId: 'b', startTime: 10000, class: 'Locator', method: 'click' },
      { type: 'after', callId: 'b', endTime: 10010, error: { message: 'not visible' } },
    ])
    const network = jsonl([
      resourceSnapshot({ url: 'https://x/api/items', monotonicTime: 8500 }),
      resourceSnapshot({ url: 'https://x/api/poll', monotonicTime: 9500 }),
    ])
    seedSlugDir('slug-1', {
      testName: 'Click Flow',
      traceTraceJsonl: traceTrace,
      networkJsonl: network,
    })
    const out = loadNetworkLog({
      runDir,
      testName: 'Click Flow',
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })
    expect(out).toBeDefined()
    expect(out!.entries).toHaveLength(2)
    expect(out!.entries.map(e => e.url)).toEqual(['https://x/api/items', 'https://x/api/poll'])
    expect(out!.isGap).toBe(false)
  })

  it('returns undefined when no slug dir matches the test name', () => {
    const traceTrace = jsonl([
      { type: 'before', callId: 'a', startTime: 1000, class: 'P', method: 'g' },
      { type: 'after', callId: 'a', endTime: 1010, error: { message: 'x' } },
    ])
    const network = jsonl([resourceSnapshot({ url: 'https://x/api/x', monotonicTime: 500 })])
    seedSlugDir('slug-1', { testName: 'Other', traceTraceJsonl: traceTrace, networkJsonl: network })
    expect(loadNetworkLog({
      runDir,
      testName: 'Nothing',
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })).toBeUndefined()
  })

  it('returns undefined when trace has no failure anchor', () => {
    // The before/after pair has no error — analyzer wouldn't be
    // running here, but defensive: the loader returns undefined.
    const traceTrace = jsonl([
      { type: 'before', callId: 'a', startTime: 1000, class: 'P', method: 'g' },
      { type: 'after', callId: 'a', endTime: 1010 },
    ])
    const network = jsonl([resourceSnapshot({ url: 'https://x/api/x', monotonicTime: 500 })])
    seedSlugDir('slug-1', { testName: 'NoAnchor', traceTraceJsonl: traceTrace, networkJsonl: network })
    expect(loadNetworkLog({
      runDir,
      testName: 'NoAnchor',
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })).toBeUndefined()
  })

  it('returns undefined when testName is omitted', () => {
    expect(loadNetworkLog({
      runDir,
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    } as any)).toBeUndefined()
  })

  it('returns undefined when run dir does not exist', () => {
    expect(loadNetworkLog({
      runDir: '/never/existed',
      testName: 'x',
      recentCount: 5,
      recentWindowSeconds: 3,
      maxLines: 10,
    })).toBeUndefined()
  })
})

describe('env knob resolvers', () => {
  const KEYS = [
    'ANALYZER_NETWORK_ENABLED',
    'ANALYZER_NETWORK_RECENT_COUNT',
    'ANALYZER_NETWORK_GAP_WINDOW_SECONDS',
    'ANALYZER_NETWORK_MAX_LINES',
  ] as const
  const saved: Partial<Record<typeof KEYS[number], string | undefined>> = {}

  beforeEach(() => {
    for (const key of KEYS) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  })
  afterEach(() => {
    for (const key of KEYS) {
      const v = saved[key]
      if (v === undefined) delete process.env[key]
      else process.env[key] = v
    }
  })

  it('resolveNetworkLogEnabled defaults to true', () => {
    expect(resolveNetworkLogEnabled()).toBe(true)
  })

  it.each(['false', '0', 'off', 'no'])('resolveNetworkLogEnabled treats %s as off', v => {
    process.env.ANALYZER_NETWORK_ENABLED = v
    expect(resolveNetworkLogEnabled()).toBe(false)
  })

  it('resolveNetworkLogRecentCount defaults / clamps / falls back', () => {
    expect(resolveNetworkLogRecentCount()).toBe(DEFAULT_RECENT_COUNT)
    process.env.ANALYZER_NETWORK_RECENT_COUNT = '99'
    expect(resolveNetworkLogRecentCount()).toBe(MAX_RECENT_COUNT)
    for (const bad of ['', '0', '-1', '1.5', 'garbage']) {
      process.env.ANALYZER_NETWORK_RECENT_COUNT = bad
      expect(resolveNetworkLogRecentCount()).toBe(DEFAULT_RECENT_COUNT)
    }
    process.env.ANALYZER_NETWORK_RECENT_COUNT = '8'
    expect(resolveNetworkLogRecentCount()).toBe(8)
  })

  it('resolveNetworkLogGapWindowSeconds defaults / clamps / accepts fractional', () => {
    expect(resolveNetworkLogGapWindowSeconds()).toBe(DEFAULT_GAP_WINDOW_SECONDS)
    process.env.ANALYZER_NETWORK_GAP_WINDOW_SECONDS = '99'
    expect(resolveNetworkLogGapWindowSeconds()).toBe(MAX_GAP_WINDOW_SECONDS)
    process.env.ANALYZER_NETWORK_GAP_WINDOW_SECONDS = '1.5'
    expect(resolveNetworkLogGapWindowSeconds()).toBe(1.5)
    for (const bad of ['', '0', '-1', 'garbage']) {
      process.env.ANALYZER_NETWORK_GAP_WINDOW_SECONDS = bad
      expect(resolveNetworkLogGapWindowSeconds()).toBe(DEFAULT_GAP_WINDOW_SECONDS)
    }
  })

  it('resolveNetworkLogMaxLines defaults / clamps / falls back', () => {
    expect(resolveNetworkLogMaxLines()).toBe(DEFAULT_MAX_LINES)
    process.env.ANALYZER_NETWORK_MAX_LINES = '99'
    expect(resolveNetworkLogMaxLines()).toBe(MAX_MAX_LINES)
    for (const bad of ['', '0', '-1', '1.5', 'garbage']) {
      process.env.ANALYZER_NETWORK_MAX_LINES = bad
      expect(resolveNetworkLogMaxLines()).toBe(DEFAULT_MAX_LINES)
    }
    process.env.ANALYZER_NETWORK_MAX_LINES = '20'
    expect(resolveNetworkLogMaxLines()).toBe(20)
  })
})
