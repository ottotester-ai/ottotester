/**
 * Tests for `buildAnalyzerUserPrompt`.
 *
 * The grounding fields (`testSource`, `pageSnapshot`) are optional —
 * legacy callers without them still produce a valid prompt. When
 * present, each renders as a labeled fenced section so the LLM can
 * reason from concrete DOM + code rather than the bare error string.
 */
import { describe, it, expect } from 'vitest'
import { buildAnalyzerUserPrompt } from '@server/application/agents/prompts/analyzer.js'

describe('buildAnalyzerUserPrompt', () => {
  it('renders the error block alone when no grounding is present', () => {
    const out = buildAnalyzerUserPrompt({
      appName: 'TestApp',
      failures: [
        {
          testName: 'login flow',
          file: 'tests/login.spec.ts',
          error: 'Error: expect(locator).toBeVisible() failed',
        },
      ],
    })
    expect(out).toContain('## login flow')
    expect(out).toContain('Error: expect(locator).toBeVisible() failed')
    expect(out).not.toContain('Test source')
    expect(out).not.toContain('Page snapshot')
  })

  it('renders the test source section when testSource is provided', () => {
    const out = buildAnalyzerUserPrompt({
      appName: 'TestApp',
      failures: [
        {
          testName: 't',
          file: 'tests/t.spec.ts',
          error: 'err',
          testSource: 'await expect(page.getByText("Closed")).toBeVisible()',
        },
      ],
    })
    expect(out).toContain('Test source')
    expect(out).toContain('getByText("Closed")')
  })

  it('renders the page snapshot section when pageSnapshot is provided', () => {
    const out = buildAnalyzerUserPrompt({
      appName: 'TestApp',
      failures: [
        {
          testName: 't',
          file: 'tests/t.spec.ts',
          error: 'err',
          pageSnapshot: '- generic: hi\n- button: Closed',
        },
      ],
    })
    expect(out).toContain('Page snapshot')
    expect(out).toContain('button: Closed')
  })

  it('nudges the model to ground its hints when the snapshot is present', () => {
    const out = buildAnalyzerUserPrompt({
      appName: 'TestApp',
      failures: [
        {
          testName: 't',
          file: 'tests/t.spec.ts',
          error: 'err',
          pageSnapshot: '- generic: hi',
        },
      ],
    })
    expect(out).toMatch(/ground your hints/i)
  })

  it('renders multiple failures back-to-back with their own grounding', () => {
    const out = buildAnalyzerUserPrompt({
      appName: 'TestApp',
      failures: [
        { testName: 'a', file: 'tests/a.spec.ts', error: 'errA', testSource: 'sourceA' },
        { testName: 'b', file: 'tests/b.spec.ts', error: 'errB', pageSnapshot: 'snapB' },
      ],
    })
    expect(out).toContain('## a')
    expect(out).toContain('sourceA')
    expect(out).toContain('## b')
    expect(out).toContain('snapB')
  })

  // Richer-input rendering. Each new optional field renders its
  // own labeled block only when present; absence is byte-for-byte
  // identical to the earlier output for the legacy fields.
  describe('richer input rendering', () => {
    it('renders the trace-neighborhood block as a numbered list with timestamps and a failure marker', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'flow',
            file: 'tests/flow.spec.ts',
            error: 'expect failed',
            traceNeighborhood: [
              { action: 'Page.goto', arg: 'https://example.com', timestampMs: -1500 },
              { action: 'Locator.click', selector: 'button.search', timestampMs: -900 },
              { action: 'expect.toHaveText', selector: 'h1', arg: 'Welcome', timestampMs: -100 },
            ],
          },
        ],
      })
      expect(out).toContain('Actions leading up to failure (last 3)')
      expect(out).toMatch(/1\. Page\.goto/)
      expect(out).toMatch(/2\. Locator\.click/)
      expect(out).toMatch(/3\. expect\.toHaveText/)
      // Footer anchor for the failure — the failing action itself is
      // EXCLUDED from the list, so the marker lands on a separate
      // footer line rather than on the last numbered action (which
      // succeeded and merely preceded the failure).
      expect(out).toContain('↑ failed immediately after the last action above')
      expect(out).not.toMatch(/3\..*← failed here/)
      // Timestamps render as signed seconds, e.g. `-1.5s`.
      expect(out).toMatch(/-1\.5s/)
    })

    it('shows where a goto landed, through the shared renderer', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'flow',
            file: 'tests/flow.spec.ts',
            error: 'expect failed',
            traceNeighborhood: [
              { action: 'Frame.goto', arg: '/', landedUrl: 'https://ppubs.uspto.gov/', timestampMs: -1500 },
            ],
          },
        ],
      })
      expect(out).toContain("1. Frame.goto('/') → loaded https://ppubs.uspto.gov/")
    })

    it('renders the sibling-failures block when siblings.count >= 1', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'focal',
            file: 'tests/search/focal.spec.ts',
            error: 'Element ambiguous',
            siblings: {
              count: 4,
              samples: ['search-by-keyword', 'filter-by-status', 'sort-by-date'],
              dominantDirectory: 'tests/search',
            },
          },
        ],
      })
      expect(out).toContain('Sibling failures in this run')
      expect(out).toContain('4 other tests')
      expect(out).toContain('search-by-keyword')
      expect(out).toContain('tests/search')
    })

    it('omits the sibling block when siblings.count is 0 (defensive — caller should have already dropped)', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'lone',
            file: 'tests/lone.spec.ts',
            error: 'lone error',
            siblings: { count: 0, samples: [] },
          },
        ],
      })
      expect(out).not.toContain('Sibling failures in this run')
    })

    it('renders the screenshot presence note when screenshot is set', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 't',
            file: 'tests/t.spec.ts',
            error: 'err',
            screenshot: { bytes: Buffer.from('img'), mediaType: 'image/png' },
          },
        ],
      })
      expect(out).toContain('Failure screenshot')
      // First (and only) screenshot in batch → image index 1.
      expect(out).toContain('image 1')
    })

    it('tags multi-failure batches with per-failure image indices that match attachment order', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          // No screenshot — gets no index, no note.
          { testName: 'no-shot', file: 'tests/a.spec.ts', error: 'err-a' },
          // First screenshot in the batch → image 1.
          {
            testName: 'shot-1',
            file: 'tests/b.spec.ts',
            error: 'err-b',
            screenshot: { bytes: Buffer.from('b'), mediaType: 'image/png' },
          },
          // Second screenshot in the batch → image 2.
          {
            testName: 'shot-2',
            file: 'tests/c.spec.ts',
            error: 'err-c',
            screenshot: { bytes: Buffer.from('c'), mediaType: 'image/png' },
          },
        ],
      })
      // shot-1's block should mention "image 1" and shot-2's block
      // should mention "image 2" — and these labels appear in the
      // right order in the prompt so the analyzer can pair them with
      // attachments collected in the same order by `extractFromFailures`.
      const idx1 = out.indexOf('shot-1')
      const idx2 = out.indexOf('shot-2')
      const idxImg1 = out.indexOf('image 1')
      const idxImg2 = out.indexOf('image 2')
      expect(idx1).toBeLessThan(idxImg1)
      expect(idxImg1).toBeLessThan(idx2)
      expect(idx2).toBeLessThan(idxImg2)
    })

    it('emits no new blocks when none of the richer-input fields are present', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          { testName: 't', file: 'tests/t.spec.ts', error: 'err' },
        ],
      })
      expect(out).not.toContain('Actions leading up to failure')
      expect(out).not.toContain('Sibling failures in this run')
      expect(out).not.toContain('Failure screenshot')
    })
  })

  // Network-log block rendering. Tests cover all four output
  // variants the renderer branches on (standard list / gap one-liner /
  // gap + errors-outside-window / nothing) plus the per-line formatting
  // for finished + pending entries.
  describe('network-log rendering', () => {
    it('renders the standard list when entries are present and isGap is false', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'flow',
            file: 'tests/flow.spec.ts',
            error: 'expect failed',
            networkLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { method: 'GET', url: '/api/items', status: 200, durationMs: 142, relativeMs: -2300, pending: false },
                { method: 'POST', url: '/api/save', status: 500, durationMs: 89, relativeMs: -400, pending: false },
              ],
            },
          },
        ],
      })
      expect(out).toContain('Network activity around failure')
      expect(out).toContain('GET')
      expect(out).toContain('/api/items')
      expect(out).toContain('200')
      expect(out).toContain('142ms')
      expect(out).toContain('-2.3s')
      expect(out).toContain('POST')
      expect(out).toContain('/api/save')
      expect(out).toContain('500')
    })

    it('renders the gap one-liner alone when entries is empty + isGap is true', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'quiet',
            file: 'tests/quiet.spec.ts',
            error: 'timeout',
            networkLog: { isGap: true, gapWindowSeconds: 3, entries: [] },
          },
        ],
      })
      expect(out).toMatch(/Network:.*no requests in the 3s before failure/)
      // No standard list heading.
      expect(out).not.toContain('Network activity around failure')
      expect(out).not.toContain('Network errors')
    })

    it('renders gap one-liner + errors-outside-window list when both signals present', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'old-error',
            file: 'tests/old.spec.ts',
            error: 'final assertion failed',
            networkLog: {
              isGap: true,
              gapWindowSeconds: 3,
              entries: [
                { method: 'GET', url: '/api/early', status: 500, durationMs: 70, relativeMs: -8300, pending: false },
              ],
            },
          },
        ],
      })
      expect(out).toMatch(/Network:.*no requests in the 3s before failure/)
      expect(out).toContain('Network errors (4xx/5xx) earlier in the test')
      expect(out).toContain('/api/early')
      expect(out).toContain('500')
    })

    it('renders pending requests with "pending" + em-dash for duration', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'inflight',
            file: 'tests/inflight.spec.ts',
            error: 'timeout',
            networkLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { method: 'GET', url: '/api/poll/job-id', relativeMs: -100, pending: true },
              ],
            },
          },
        ],
      })
      expect(out).toContain('pending')
      // Em-dash for the duration column.
      expect(out).toContain('—')
      expect(out).toContain('-0.1s')
    })

    it('renders the gap one-liner with the threaded gapWindowSeconds (not the env default)', () => {
      // The gap window is threaded
      // through `NetworkLog.gapWindowSeconds` (set by the loader) so
      // the rendered one-liner can't drift from the value the loader
      // actually used. Verify a non-default fractional value renders
      // literally (1.5 → "1.5s", not "1s" or "2s").
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'fractional-window',
            file: 'tests/x.spec.ts',
            error: 'timeout',
            networkLog: { isGap: true, gapWindowSeconds: 1.5, entries: [] },
          },
        ],
      })
      expect(out).toContain('no requests in the 1.5s before failure')
    })

    it('omits the network block entirely when networkLog is absent', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          { testName: 't', file: 'tests/t.spec.ts', error: 'err' },
        ],
      })
      expect(out).not.toContain('Network activity around failure')
      expect(out).not.toContain('Network:')
      expect(out).not.toContain('Network errors')
    })
  })

  // Console-log block rendering. Tests mirror
  // the network-log block shape: same four output variants (standard
  // list / gap one-liner / gap + earlier-in-test errors / nothing)
  // plus per-line formatting for the three kinds (pageError,
  // console.error, console.warn).
  describe('console-log rendering', () => {
    it('renders the standard list when entries are present and isGap is false', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'flow',
            file: 'tests/flow.spec.ts',
            error: 'click timeout',
            consoleLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { kind: 'console-warn', message: 'Deprecated XHR usage', relativeMs: -2200 },
                {
                  kind: 'pageError',
                  errorName: 'TypeError',
                  message: 'Cannot read properties of null (reading "click")',
                  source: 'checkout.bundle.js:1102',
                  relativeMs: -300,
                },
              ],
            },
          },
        ],
      })
      expect(out).toContain('Console activity around failure')
      // pageError rendered with error name prefix.
      expect(out).toContain('TypeError: Cannot read properties of null')
      // Source location rendered with `@` separator.
      expect(out).toContain('@checkout.bundle.js:1102')
      // warn kind renders with the short tag.
      expect(out).toContain('warn')
      expect(out).toContain('Deprecated XHR usage')
      // Relative-seconds rendering.
      expect(out).toContain('-2.2s')
      expect(out).toContain('-0.3s')
    })

    it('renders the gap one-liner alone when entries is empty + isGap is true', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'quiet',
            file: 'tests/quiet.spec.ts',
            error: 'timeout',
            consoleLog: { isGap: true, gapWindowSeconds: 3, entries: [] },
          },
        ],
      })
      expect(out).toMatch(/Console:.*no error\/warning output in the 3s before failure/)
      // No standard list heading; no earlier-in-test variant either.
      expect(out).not.toContain('Console activity around failure')
      expect(out).not.toContain('Console errors (pageError')
    })

    it('renders gap one-liner + earlier-in-test errors list when both signals are present', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'old-error',
            file: 'tests/old.spec.ts',
            error: 'final assertion failed',
            consoleLog: {
              isGap: true,
              gapWindowSeconds: 3,
              entries: [
                {
                  kind: 'pageError',
                  errorName: 'ReferenceError',
                  message: 'undeclaredFn is not defined',
                  relativeMs: -8300,
                },
              ],
            },
          },
        ],
      })
      expect(out).toMatch(/Console:.*no error\/warning output in the 3s before failure/)
      expect(out).toContain('Console errors (pageError / console.error) earlier in the test')
      expect(out).toContain('ReferenceError: undeclaredFn is not defined')
    })

    it('renders a console.error row without a name prefix (only pageErrors carry errorName)', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'flow',
            file: 'tests/flow.spec.ts',
            error: 'timeout',
            consoleLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                {
                  kind: 'console-error',
                  message: 'Failed to load resource: 404',
                  relativeMs: -1000,
                },
              ],
            },
          },
        ],
      })
      // The error kind renders the message verbatim — no `<name>:` prefix.
      expect(out).toContain('error')
      expect(out).toContain('Failed to load resource: 404')
      // Must NOT have started the line with a colon-prefixed name.
      expect(out).not.toMatch(/: Failed to load resource/)
    })

    it('renders the gap one-liner with the threaded gapWindowSeconds (not the env default)', () => {
      // Same contract the network log enforces — the
      // window value comes from the loader-set field on ConsoleLog,
      // so a non-default fractional value renders literally.
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'fractional-window',
            file: 'tests/x.spec.ts',
            error: 'timeout',
            consoleLog: { isGap: true, gapWindowSeconds: 1.5, entries: [] },
          },
        ],
      })
      expect(out).toContain('no error/warning output in the 1.5s before failure')
    })

    it('omits the console block entirely when consoleLog is absent', () => {
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          { testName: 't', file: 'tests/t.spec.ts', error: 'err' },
        ],
      })
      expect(out).not.toContain('Console activity around failure')
      expect(out).not.toContain('Console:')
      expect(out).not.toContain('Console errors')
    })

    it('renders console + network blocks together when both signals are present, console after network', () => {
      // Ordering matters — engineers debug "what calls fired, then
      // what the page reported about them" — so the renderer slots
      // the console block AFTER the network block. Locks the order
      // by checking string indices.
      const out = buildAnalyzerUserPrompt({
        appName: 'App',
        failures: [
          {
            testName: 'both',
            file: 'tests/both.spec.ts',
            error: 'timeout',
            networkLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { method: 'GET', url: '/api/ok', status: 200, durationMs: 50, relativeMs: -1000, pending: false },
              ],
            },
            consoleLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { kind: 'console-warn', message: 'something', relativeMs: -500 },
              ],
            },
          },
        ],
      })
      const networkIdx = out.indexOf('Network activity around failure')
      const consoleIdx = out.indexOf('Console activity around failure')
      expect(networkIdx).toBeGreaterThan(-1)
      expect(consoleIdx).toBeGreaterThan(-1)
      expect(consoleIdx).toBeGreaterThan(networkIdx)
    })
  })
})
