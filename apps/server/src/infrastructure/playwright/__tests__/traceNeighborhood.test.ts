/**
 * Trace event neighborhood — tests for the Playwright trace loader.
 *
 * Split into three layers:
 *   1. `computeNeighborhoodFromTrace` — pure parser, no I/O. Locks the
 *      "find failure anchor → walk preceding before-events → return
 *      last N" behavior with small JSONL fixtures.
 *   2. `readTraceTraceFromZip` — zip inflater. Builds a minimal valid
 *      zip in-process and asserts the loader can pull `trace.trace`
 *      out of it.
 *   3. `loadTraceNeighborhood` — disk-walking entry point. Uses a real
 *      OS temp dir + a synthetic Playwright run-dir layout
 *      (`test-results/<slug>/error-context.md` + `trace.zip`), mirrors
 *      the test pattern in `failureGrounding.test.ts`.
 *   4. Env knobs (`ANALYZER_TRACE_NEIGHBORHOOD_*`) — kill switch +
 *      count clamping.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import {
  computeNeighborhoodFromTrace,
  readTraceTraceFromZip,
  readTraceStream,
  loadTraceNeighborhood,
  resolveTraceNeighborhoodEnabled,
  resolveTraceNeighborhoodCount,
  resolveHealerTraceNeighborhoodEnabled,
  resolveHealerTraceNeighborhoodCount,
  resolveHealAuditTraceNeighborhoodEnabled,
  resolveHealAuditTraceNeighborhoodCount,
  DEFAULT_TRACE_NEIGHBORHOOD_COUNT,
  DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT,
  MAX_TRACE_NEIGHBORHOOD_COUNT,
} from '@server/infrastructure/playwright/traceNeighborhood.js'

/** Build a minimal "store" zip containing exactly one file (`name` →
 * `data`) using compression method 0 (no deflate). Returns the zip
 * bytes. Sufficient for the loader tests — Playwright zips use
 * deflate in practice, but the loader supports method 0 too. The
 * deflate path is exercised by the dedicated deflate test below. */
function buildStoreZip(name: string, data: Buffer): Buffer {
  return buildZip(name, data, /* deflate */ false)
}

function buildDeflateZip(name: string, data: Buffer): Buffer {
  return buildZip(name, data, /* deflate */ true)
}

function buildZip(name: string, data: Buffer, deflate: boolean): Buffer {
  const nameBuf = Buffer.from(name, 'utf-8')
  const body = deflate ? zlib.deflateRawSync(data) : data
  const compressedSize = body.length
  const uncompressedSize = data.length
  const compressionMethod = deflate ? 8 : 0

  // Local file header (30 bytes + name + extra)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // version
  local.writeUInt16LE(0, 6) // flags
  local.writeUInt16LE(compressionMethod, 8)
  local.writeUInt16LE(0, 10) // mod time
  local.writeUInt16LE(0, 12) // mod date
  local.writeUInt32LE(0, 14) // crc32 (set to 0; loader doesn't verify)
  local.writeUInt32LE(compressedSize, 18)
  local.writeUInt32LE(uncompressedSize, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28) // extra len

  const localBlock = Buffer.concat([local, nameBuf, body])
  const cdOffset = localBlock.length

  // Central directory entry (46 bytes + name + extra + comment)
  const cd = Buffer.alloc(46)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4) // version made by
  cd.writeUInt16LE(20, 6) // version needed
  cd.writeUInt16LE(0, 8) // flags
  cd.writeUInt16LE(compressionMethod, 10)
  cd.writeUInt16LE(0, 12) // mod time
  cd.writeUInt16LE(0, 14) // mod date
  cd.writeUInt32LE(0, 16) // crc32
  cd.writeUInt32LE(compressedSize, 20)
  cd.writeUInt32LE(uncompressedSize, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt16LE(0, 30) // extra
  cd.writeUInt16LE(0, 32) // comment
  cd.writeUInt16LE(0, 34) // disk number
  cd.writeUInt16LE(0, 36) // internal attrs
  cd.writeUInt32LE(0, 38) // external attrs
  cd.writeUInt32LE(0, 42) // local header offset

  const cdBlock = Buffer.concat([cd, nameBuf])
  const cdSize = cdBlock.length

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4) // disk
  eocd.writeUInt16LE(0, 6) // disk with cd start
  eocd.writeUInt16LE(1, 8) // entries on this disk
  eocd.writeUInt16LE(1, 10) // total entries
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20) // comment len

  return Buffer.concat([localBlock, cdBlock, eocd])
}

/** Build a multi-entry deflate zip (method 8). Sibling of `buildZip` above
 * and of `networkLog.test.ts`'s builder; kept local per the rule of three
 * (this is the second use — extract only on a third). Used by the
 * chunk-prefix resolution tests below. */
function buildMultiEntryZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localBlocks: Buffer[] = []
  const cdBlocks: Buffer[] = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf-8')
    const body = zlib.deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    const localBlock = Buffer.concat([local, nameBuf, body])
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    cdBlocks.push(Buffer.concat([cd, nameBuf]))
    localBlocks.push(localBlock)
    offset += localBlock.length
  }
  const localConcat = Buffer.concat(localBlocks)
  const cdConcat = Buffer.concat(cdBlocks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdConcat.length, 12)
  eocd.writeUInt32LE(localConcat.length, 16)
  return Buffer.concat([localConcat, cdConcat, eocd])
}

/**
 * Trace-entry-name resolution. The Playwright test runner prefixes
 * per-test trace chunks with an ordinal (`0-trace.trace`); the loaders used to
 * ask for the unprefixed name and read every runner trace back empty. These
 * lock the resolver matrix Codex called out: single prefixed chunk, multiple
 * ordinal chunks (concatenated with a newline boundary), and the unprefixed
 * library-API fallback.
 */
describe('readTraceStream — chunk-prefix resolution', () => {
  let tmpDir: string
  let tmpFile: string
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readtracestream-'))
    tmpFile = path.join(tmpDir, 'trace.zip')
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('resolves a single runner chunk (0-trace.trace) when asked for trace.trace', () => {
    fs.writeFileSync(tmpFile, buildMultiEntryZip([
      { name: 'test.trace', data: Buffer.from('IGNORE-ME') },
      { name: '0-trace.trace', data: Buffer.from('CHUNK0') },
      { name: '0-trace.network', data: Buffer.from('NET0') },
    ]))
    expect(readTraceStream(tmpFile, 'trace.trace', path.dirname(tmpFile))).toBe('CHUNK0')
    expect(readTraceStream(tmpFile, 'trace.network', path.dirname(tmpFile))).toBe('NET0')
  })

  it('concatenates multiple ordinal chunks in numeric order with a newline boundary', () => {
    // Out-of-order in the zip (10 before 2) to prove numeric — not lexical — sort.
    fs.writeFileSync(tmpFile, buildMultiEntryZip([
      { name: '10-trace.trace', data: Buffer.from('TEN') },
      { name: '0-trace.trace', data: Buffer.from('ZERO') },
      { name: '2-trace.trace', data: Buffer.from('TWO') },
    ]))
    expect(readTraceStream(tmpFile, 'trace.trace', path.dirname(tmpFile))).toBe('ZERO\nTWO\nTEN')
  })

  it('prefers prefixed chunks over an unprefixed entry when both exist', () => {
    fs.writeFileSync(tmpFile, buildMultiEntryZip([
      { name: 'trace.trace', data: Buffer.from('UNPREFIXED') },
      { name: '0-trace.trace', data: Buffer.from('PREFIXED') },
    ]))
    expect(readTraceStream(tmpFile, 'trace.trace', path.dirname(tmpFile))).toBe('PREFIXED')
  })

  it('falls back to the unprefixed entry for library-API traces', () => {
    fs.writeFileSync(tmpFile, buildDeflateZip('trace.trace', Buffer.from('LIBRARY-API')))
    expect(readTraceStream(tmpFile, 'trace.trace', path.dirname(tmpFile))).toBe('LIBRARY-API')
  })

  it('returns undefined when neither prefixed nor unprefixed entry exists', () => {
    fs.writeFileSync(tmpFile, buildDeflateZip('resources/x.png', Buffer.from('nope')))
    expect(readTraceStream(tmpFile, 'trace.trace', path.dirname(tmpFile))).toBeUndefined()
  })
})

describe('computeNeighborhoodFromTrace', () => {
  /** Build a JSONL trace string from a list of synthetic events.
   * Each `before` event auto-pairs with its callId; the failure
   * anchor is whichever `after` is supplied with a non-empty error. */
  function trace(events: Array<Record<string, unknown>>): string {
    return events.map(e => JSON.stringify(e)).join('\n')
  }

  it('returns undefined when there is no failure-anchor after event', () => {
    const jsonl = trace([
      { type: 'before', callId: 'a', startTime: 100, class: 'Locator', method: 'click' },
      { type: 'after', callId: 'a', endTime: 110 }, // no error → not the anchor
    ])
    expect(computeNeighborhoodFromTrace(jsonl, 5)).toBeUndefined()
  })

  it('returns undefined when failure anchor has no preceding before events', () => {
    const jsonl = trace([
      { type: 'before', callId: 'a', startTime: 100, class: 'Locator', method: 'click' },
      { type: 'after', callId: 'a', endTime: 110, error: { message: 'boom' } },
    ])
    expect(computeNeighborhoodFromTrace(jsonl, 5)).toBeUndefined()
  })

  it('returns the last N pre-failure actions in chronological order', () => {
    const jsonl = trace([
      { type: 'before', callId: 'a', startTime: 1000, class: 'Page', method: 'goto', params: { url: 'https://x' } },
      { type: 'after', callId: 'a', endTime: 1010 },
      { type: 'before', callId: 'b', startTime: 2000, class: 'Locator', method: 'click', params: { selector: 'button' } },
      { type: 'after', callId: 'b', endTime: 2010 },
      { type: 'before', callId: 'c', startTime: 3000, class: 'Locator', method: 'fill', params: { selector: 'input', value: 'hi' } },
      { type: 'after', callId: 'c', endTime: 3010 },
      { type: 'before', callId: 'd', startTime: 4000, class: 'expect', method: 'toHaveText', params: { selector: 'h1', expected: 'Welcome' } },
      { type: 'after', callId: 'd', endTime: 4010, error: { message: 'expected Welcome, got Loading' } },
    ])
    const out = computeNeighborhoodFromTrace(jsonl, 5)
    expect(out).toBeDefined()
    expect(out!.map(a => a.action)).toEqual(['Page.goto', 'Locator.click', 'Locator.fill'])
    // Failing action itself is excluded.
    expect(out!.every(a => a.action !== 'expect.toHaveText')).toBe(true)
    // Timestamps are signed-negative ms relative to failure (4000).
    expect(out![0].timestampMs).toBe(-3000)
    expect(out![1].timestampMs).toBe(-2000)
    expect(out![2].timestampMs).toBe(-1000)
  })

  it('respects the count cap by trimming oldest first', () => {
    const events: Array<Record<string, unknown>> = []
    for (let i = 0; i < 10; i++) {
      events.push({ type: 'before', callId: `c${i}`, startTime: i * 1000, class: 'Locator', method: 'click' })
      events.push({ type: 'after', callId: `c${i}`, endTime: i * 1000 + 10 })
    }
    events.push({ type: 'before', callId: 'fail', startTime: 11000, class: 'expect', method: 'toBeVisible' })
    events.push({ type: 'after', callId: 'fail', endTime: 11010, error: { message: 'not visible' } })
    const out = computeNeighborhoodFromTrace(trace(events), 3)
    expect(out).toBeDefined()
    expect(out!).toHaveLength(3)
    // Last 3 before failure: callIds c7, c8, c9 (startTimes 7000, 8000, 9000).
    expect(out!.map(a => a.timestampMs)).toEqual([-4000, -3000, -2000])
  })

  it('extracts selector and arg from params', () => {
    const jsonl = trace([
      { type: 'before', callId: 'a', startTime: 100, class: 'Locator', method: 'fill', params: { selector: '#email', value: 'me@example.com' } },
      { type: 'after', callId: 'a', endTime: 110 },
      { type: 'before', callId: 'b', startTime: 200, class: 'expect', method: 'toBeVisible', params: { selector: '#submit' } },
      { type: 'after', callId: 'b', endTime: 210, error: { message: 'fail' } },
    ])
    const out = computeNeighborhoodFromTrace(jsonl, 5)!
    expect(out[0]).toMatchObject({
      action: 'Locator.fill',
      selector: '#email',
      arg: 'me@example.com',
    })
  })

  it('skips parse errors gracefully', () => {
    const jsonl = [
      'not json',
      JSON.stringify({ type: 'before', callId: 'a', startTime: 100, class: 'Locator', method: 'click' }),
      'also not json',
      JSON.stringify({ type: 'after', callId: 'a', endTime: 110, error: { message: 'boom' } }),
    ].join('\n')
    // Despite garbage lines we still locate the failure anchor … but
    // it has no preceding before events (only 'a' itself), so undefined.
    expect(computeNeighborhoodFromTrace(jsonl, 5)).toBeUndefined()
  })

  it('returns undefined when count <= 0', () => {
    const jsonl = trace([
      { type: 'before', callId: 'a', startTime: 100, class: 'Page', method: 'goto' },
      { type: 'after', callId: 'a', endTime: 110 },
      { type: 'before', callId: 'b', startTime: 200, class: 'expect', method: 'fail' },
      { type: 'after', callId: 'b', endTime: 210, error: { message: 'x' } },
    ])
    expect(computeNeighborhoodFromTrace(jsonl, 0)).toBeUndefined()
  })
})

describe('readTraceTraceFromZip', () => {
  let tmpFile = ''
  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `ottotester-trace-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`)
  })
  afterEach(() => {
    try { fs.unlinkSync(tmpFile) } catch { /* best effort */ }
  })

  it('reads a stored (no-compression) trace.trace entry', () => {
    const payload = Buffer.from('{"type":"before","callId":"a","startTime":100}\n')
    fs.writeFileSync(tmpFile, buildStoreZip('trace.trace', payload))
    expect(readTraceTraceFromZip(tmpFile, path.dirname(tmpFile))).toBe(payload.toString('utf-8'))
  })

  it('reads a deflated trace.trace entry', () => {
    const payload = Buffer.from(JSON.stringify({ type: 'before', callId: 'a' }) + '\n')
    fs.writeFileSync(tmpFile, buildDeflateZip('trace.trace', payload))
    expect(readTraceTraceFromZip(tmpFile, path.dirname(tmpFile))).toBe(payload.toString('utf-8'))
  })

  it('returns undefined when the zip has no trace.trace entry', () => {
    fs.writeFileSync(tmpFile, buildStoreZip('other.txt', Buffer.from('hi')))
    expect(readTraceTraceFromZip(tmpFile, path.dirname(tmpFile))).toBeUndefined()
  })

  it('returns undefined when the file is not a zip', () => {
    fs.writeFileSync(tmpFile, Buffer.from('this is not a zip file'))
    expect(readTraceTraceFromZip(tmpFile, path.dirname(tmpFile))).toBeUndefined()
  })

  it('returns undefined when the file does not exist', () => {
    expect(readTraceTraceFromZip('/no/such/path.zip', path.dirname('/no/such/path.zip'))).toBeUndefined()
  })
})

describe('loadTraceNeighborhood (disk integration)', () => {
  let runDir = ''
  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-trace-int-'))
    fs.mkdirSync(path.join(runDir, 'out', 'test-results'), { recursive: true })
  })
  afterEach(() => {
    try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  })

  function seedSlugDir(slug: string, opts: { testName: string; traceZip?: Buffer }) {
    const dir = path.join(runDir, 'out', 'test-results', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'error-context.md'),
      `# Test info\n- Name: spec >> ${opts.testName}\n\n# Page snapshot\n\`\`\`\n- generic: x\n\`\`\`\n`,
    )
    if (opts.traceZip) {
      fs.writeFileSync(path.join(dir, 'trace.zip'), opts.traceZip)
    }
  }

  it('loads the neighborhood for the matching test', () => {
    const jsonl = [
      JSON.stringify({ type: 'before', callId: 'a', startTime: 1000, class: 'Page', method: 'goto' }),
      JSON.stringify({ type: 'after', callId: 'a', endTime: 1010 }),
      JSON.stringify({ type: 'before', callId: 'b', startTime: 2000, class: 'expect', method: 'toBeVisible' }),
      JSON.stringify({ type: 'after', callId: 'b', endTime: 2010, error: { message: 'not visible' } }),
    ].join('\n')
    seedSlugDir('slug-1', {
      testName: 'Search Filter Test',
      traceZip: buildDeflateZip('trace.trace', Buffer.from(jsonl)),
    })
    const out = loadTraceNeighborhood({
      runDir,
      testName: 'Search Filter Test',
      count: 5,
    })
    expect(out).toBeDefined()
    expect(out!).toHaveLength(1)
    expect(out![0].action).toBe('Page.goto')
  })

  it('returns undefined when no slug dir matches the testName', () => {
    seedSlugDir('slug-1', {
      testName: 'Other Test',
      traceZip: buildDeflateZip('trace.trace', Buffer.from('{}\n')),
    })
    expect(loadTraceNeighborhood({ runDir, testName: 'Nothing Matches', count: 5 })).toBeUndefined()
  })

  it('returns undefined when matched dir has no trace zip', () => {
    seedSlugDir('slug-1', { testName: 'No Trace Test' })
    expect(loadTraceNeighborhood({ runDir, testName: 'No Trace Test', count: 5 })).toBeUndefined()
  })

  it('returns undefined when testName is not provided', () => {
    expect(loadTraceNeighborhood({ runDir, count: 5 } as any)).toBeUndefined()
  })

  it('reads the trace it is given, not the first one found by name', () => {
    const traceOf = (method: string) => buildDeflateZip('trace.trace', Buffer.from([
      JSON.stringify({ type: 'before', callId: 'a', startTime: 1000, class: 'Page', method }),
      JSON.stringify({ type: 'after', callId: 'a', endTime: 1010 }),
      JSON.stringify({ type: 'before', callId: 'b', startTime: 2000, class: 'expect', method: 'toBeVisible' }),
      JSON.stringify({ type: 'after', callId: 'b', endTime: 2010, error: { message: 'not visible' } }),
    ].join('\n')))
    // Two copies of one test, as an own copy of a chain runs it (ADR 0041).
    seedSlugDir('a-shared', { testName: 'Create an employee', traceZip: traceOf('goto') })
    seedSlugDir('b-copy', { testName: 'Create an employee', traceZip: traceOf('click') })
    const tracePath = path.join(runDir, 'out', 'test-results', 'b-copy', 'trace.zip')

    expect(loadTraceNeighborhood({ runDir, testName: 'Create an employee', tracePath, count: 5 })![0].action).toBe('Page.click')
    expect(loadTraceNeighborhood({ runDir, tracePath, count: 5 })![0].action).toBe('Page.click')
  })

  it('returns undefined when runDir does not exist', () => {
    expect(loadTraceNeighborhood({
      runDir: '/this/path/never/existed',
      testName: 'anything',
      count: 5,
    })).toBeUndefined()
  })
})

describe('env knob resolvers', () => {
  let savedEnabled: string | undefined
  let savedCount: string | undefined
  beforeEach(() => {
    savedEnabled = process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
    savedCount = process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT
    delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
    delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT
  })
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
    else process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED = savedEnabled
    if (savedCount === undefined) delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT
    else process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT = savedCount
  })

  it('resolveTraceNeighborhoodEnabled defaults to true', () => {
    expect(resolveTraceNeighborhoodEnabled()).toBe(true)
  })

  it.each(['false', '0', 'off', 'no'])('resolveTraceNeighborhoodEnabled treats %s as off', v => {
    process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED = v
    expect(resolveTraceNeighborhoodEnabled()).toBe(false)
  })

  it('resolveTraceNeighborhoodCount defaults to DEFAULT_TRACE_NEIGHBORHOOD_COUNT', () => {
    expect(resolveTraceNeighborhoodCount()).toBe(DEFAULT_TRACE_NEIGHBORHOOD_COUNT)
  })

  it('clamps count to MAX_TRACE_NEIGHBORHOOD_COUNT', () => {
    process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT = '99'
    expect(resolveTraceNeighborhoodCount()).toBe(MAX_TRACE_NEIGHBORHOOD_COUNT)
  })

  it('falls back to default on non-positive / non-integer / unparseable values', () => {
    for (const v of ['-1', '0', '1.5', 'garbage', '']) {
      process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT = v
      expect(resolveTraceNeighborhoodCount()).toBe(DEFAULT_TRACE_NEIGHBORHOOD_COUNT)
    }
  })

  it('accepts a valid in-range integer', () => {
    process.env.ANALYZER_TRACE_NEIGHBORHOOD_COUNT = '7'
    expect(resolveTraceNeighborhoodCount()).toBe(7)
  })
})

describe('healer env knob resolvers', () => {
  let savedEnabled: string | undefined
  let savedCount: string | undefined
  // the "reads its OWN env var" test also mutates the ANALYZER kill
  // switch to prove isolation, so save/restore it here too.
  let savedAnalyzerEnabled: string | undefined
  beforeEach(() => {
    savedEnabled = process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
    savedCount = process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT
    savedAnalyzerEnabled = process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
    delete process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
    delete process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT
    delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
  })
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
    else process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED = savedEnabled
    if (savedCount === undefined) delete process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT
    else process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT = savedCount
    if (savedAnalyzerEnabled === undefined) delete process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED
    else process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED = savedAnalyzerEnabled
  })

  it('healer count default is 8 (deeper than the analyzer default of 5)', () => {
    expect(DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT).toBe(8)
    expect(resolveHealerTraceNeighborhoodCount()).toBe(DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT)
  })

  it('healer kill switch defaults to on and reads its OWN env var', () => {
    expect(resolveHealerTraceNeighborhoodEnabled()).toBe(true)
    // analyzer's var must NOT affect the healer resolver
    process.env.ANALYZER_TRACE_NEIGHBORHOOD_ENABLED = 'false'
    expect(resolveHealerTraceNeighborhoodEnabled()).toBe(true)
    process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED = 'off'
    expect(resolveHealerTraceNeighborhoodEnabled()).toBe(false)
  })

  it('healer count clamps to the shared cap and falls back on bad values', () => {
    process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT = '99'
    expect(resolveHealerTraceNeighborhoodCount()).toBe(MAX_TRACE_NEIGHBORHOOD_COUNT)
    for (const v of ['-1', '0', '1.5', 'garbage', '']) {
      process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT = v
      expect(resolveHealerTraceNeighborhoodCount()).toBe(DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT)
    }
    process.env.HEALER_TRACE_NEIGHBORHOOD_COUNT = '6'
    expect(resolveHealerTraceNeighborhoodCount()).toBe(6)
  })
})

describe('heal-audit env knob resolvers', () => {
  // The heal-quality auditor gets a DEDICATED knob (separate from the
  // healer's) so an operator can tune the auditor's copy independently.
  // These tests prove the resolver reads its OWN env var and is not
  // affected by the healer's or analyzer's.
  let savedEnabled: string | undefined
  let savedCount: string | undefined
  let savedHealerEnabled: string | undefined
  beforeEach(() => {
    savedEnabled = process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED
    savedCount = process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT
    savedHealerEnabled = process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
    delete process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED
    delete process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT
    delete process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
  })
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED
    else process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED = savedEnabled
    if (savedCount === undefined) delete process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT
    else process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT = savedCount
    if (savedHealerEnabled === undefined) delete process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED
    else process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED = savedHealerEnabled
  })

  it('heal-audit count defaults to the same window as the healer (8)', () => {
    expect(resolveHealAuditTraceNeighborhoodCount()).toBe(DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT)
  })

  it('heal-audit kill switch defaults to on and reads its OWN env var', () => {
    expect(resolveHealAuditTraceNeighborhoodEnabled()).toBe(true)
    // the healer's var must NOT affect the auditor resolver — the whole
    // point of the dedicated knob.
    process.env.HEALER_TRACE_NEIGHBORHOOD_ENABLED = 'false'
    expect(resolveHealAuditTraceNeighborhoodEnabled()).toBe(true)
    process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_ENABLED = 'off'
    expect(resolveHealAuditTraceNeighborhoodEnabled()).toBe(false)
  })

  it('heal-audit count clamps to the shared cap and falls back on bad values', () => {
    process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT = '99'
    expect(resolveHealAuditTraceNeighborhoodCount()).toBe(MAX_TRACE_NEIGHBORHOOD_COUNT)
    for (const v of ['-1', '0', '1.5', 'garbage', '']) {
      process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT = v
      expect(resolveHealAuditTraceNeighborhoodCount()).toBe(DEFAULT_HEALER_TRACE_NEIGHBORHOOD_COUNT)
    }
    process.env.HEAL_AUDIT_TRACE_NEIGHBORHOOD_COUNT = '3'
    expect(resolveHealAuditTraceNeighborhoodCount()).toBe(3)
  })
})

/**
 * Where a `goto` landed. The trace's action record shows a goto as
 * written (`goto('/')`); these check that the loader adds the page that
 * actually opened, matched by the goto's own page and main frame, and
 * adds nothing when the match is missing or unclear.
 */
describe('goto landed address', () => {
  const PAGE = 'page@1'
  const MAIN = 'frame@main'

  /** A goto (`g`, 100 to 200 ms) on PAGE/MAIN, then a fill that fails,
   * so the goto is in the neighborhood. `snapshot: false` leaves out the
   * goto's page snapshot, so its page and frame are unknown. */
  function gotoTrace(opts: { url?: string; snapshot?: boolean } = {}): string {
    const events: Array<Record<string, unknown>> = [
      { type: 'before', callId: 'g', startTime: 100, class: 'Frame', method: 'goto', params: { url: opts.url ?? '/' } },
      { type: 'after', callId: 'g', endTime: 200 },
      { type: 'before', callId: 'c', startTime: 300, class: 'Locator', method: 'fill', params: { selector: '#q' } },
      { type: 'after', callId: 'c', endTime: 400, error: { message: 'element not found' } },
    ]
    if (opts.snapshot !== false) {
      events.splice(1, 0,
        { type: 'frame-snapshot', snapshot: { callId: 'g', phase: 'before', pageId: PAGE, frameId: MAIN, isMainFrame: true, frameUrl: 'about:blank' } },
        { type: 'frame-snapshot', snapshot: { callId: 'g', phase: 'before', pageId: PAGE, frameId: 'frame@child', isMainFrame: false, frameUrl: 'about:blank' } },
      )
    }
    return events.map(e => JSON.stringify(e)).join('\n')
  }

  /** One `trace.network` line. Defaults: a 200 document request on
   * PAGE/MAIN at 150 ms. */
  function request(over: { url: string; time?: number; status?: number; page?: string; frame?: string; type?: string }): string {
    return JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        pageref: over.page ?? PAGE,
        _frameref: over.frame ?? MAIN,
        _resourceType: over.type ?? 'document',
        _monotonicTime: over.time ?? 150,
        request: { method: 'GET', url: over.url },
        response: { status: over.status ?? 200 },
        time: 20,
      },
    })
  }

  const gotoOf = (actions: ReturnType<typeof computeNeighborhoodFromTrace>) =>
    actions!.find(a => a.action === 'Frame.goto')!

  it('adds the address a relative goto opened', () => {
    const actions = computeNeighborhoodFromTrace(gotoTrace(), 5, request({ url: 'https://ppubs.uspto.gov/' }))
    const goto = gotoOf(actions)
    expect(goto.arg).toBe('/')
    expect(goto.landedUrl).toBe('https://ppubs.uspto.gov/')
    expect(goto.landedStatus).toBeUndefined()
  })

  it('follows two redirects to the final address', () => {
    const network = [
      request({ url: 'http://site.test/', time: 110, status: 301 }),
      request({ url: 'https://site.test/', time: 120, status: 302 }),
      request({ url: 'https://site.test/basic/', time: 130, status: 200 }),
    ].join('\n')
    expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBe('https://site.test/basic/')
  })

  it('adds the status when the page answered with an error', () => {
    const goto = gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, request({ url: 'https://site.test/missing', status: 404 })))
    expect(goto.landedUrl).toBe('https://site.test/missing')
    expect(goto.landedStatus).toBe(404)
  })

  it('ignores a second page loading during the goto', () => {
    const network = [
      request({ url: 'https://popup.test/ad', time: 140, page: 'page@2', frame: 'frame@other' }),
      request({ url: 'https://site.test/home', time: 160 }),
      request({ url: 'https://popup.test/later', time: 170, page: 'page@2', frame: 'frame@other' }),
    ].join('\n')
    expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBe('https://site.test/home')
  })

  it('takes the main frame, not an iframe loading during the goto', () => {
    const network = [
      request({ url: 'https://site.test/home', time: 150 }),
      request({ url: 'https://widgets.test/frame', time: 170, frame: 'frame@child' }),
    ].join('\n')
    expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBe('https://site.test/home')
  })

  it('ignores requests that are not page loads or fall outside the goto', () => {
    const network = [
      request({ url: 'https://site.test/app.js', time: 160, type: 'script' }),
      request({ url: 'https://site.test/before', time: 90 }),
      request({ url: 'https://site.test/after', time: 250 }),
    ].join('\n')
    expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBeUndefined()
  })

  it('adds nothing when two separate page loads happen in one goto', () => {
    const network = [
      request({ url: 'https://site.test/one', time: 150, status: 200 }),
      request({ url: 'https://site.test/two', time: 180, status: 200 }),
    ].join('\n')
    expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBeUndefined()
  })

  it('adds nothing when the page load got no response', () => {
    // Playwright records a pending, aborted or failed request with a
    // status of 0 or less.
    for (const status of [-1, 0]) {
      const network = request({ url: 'https://site.test/slow', status })
      expect(gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, network)).landedUrl).toBeUndefined()
    }
  })

  it('adds nothing when the goto has no page snapshot to name its page', () => {
    const actions = computeNeighborhoodFromTrace(gotoTrace({ snapshot: false }), 5, request({ url: 'https://site.test/' }))
    expect(gotoOf(actions).landedUrl).toBeUndefined()
  })

  it('returns the same actions as before when nothing matches', () => {
    const withoutNetwork = computeNeighborhoodFromTrace(gotoTrace(), 5)
    const withNoMatch = computeNeighborhoodFromTrace(gotoTrace(), 5, request({ url: 'https://site.test/', page: 'page@9' }))
    expect(withNoMatch).toEqual(withoutNetwork)
    expect(gotoOf(withoutNetwork).landedUrl).toBeUndefined()
  })

  it('keeps only the origin and path of the landed address', () => {
    const goto = gotoOf(computeNeighborhoodFromTrace(gotoTrace(), 5, request({ url: 'https://u:p@site.test/cb?code=abc&state=xyz#t=1' })))
    expect(goto.landedUrl).toBe('https://site.test/cb')
  })

  it('reads the landed address from a runner trace on disk', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottotester-trace-landed-'))
    try {
      const dir = path.join(runDir, 'out', 'test-results', 'slug-landed')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'error-context.md'), '# Test info\n- Name: spec >> Landed Test\n')
      fs.writeFileSync(path.join(dir, 'trace.zip'), buildMultiEntryZip([
        { name: '0-trace.trace', data: Buffer.from(gotoTrace()) },
        { name: '0-trace.network', data: Buffer.from(request({ url: 'https://ppubs.uspto.gov/' })) },
      ]))
      const actions = loadTraceNeighborhood({ runDir, testName: 'Landed Test', count: 5 })
      expect(gotoOf(actions).landedUrl).toBe('https://ppubs.uspto.gov/')
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })
})
