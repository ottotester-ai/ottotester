/**
 * Scanner wiring for the framework detector. Pins the contract between
 * `scanVariantUrl` and `infrastructure/frameworkDetection/`:
 *
 *   - Response headers ARE forwarded to the detector, a repeated header
 *     joined into one string, so signatures that read `x-powered-by` or a
 *     cookie fire.
 *   - The detector's `DetectedTech[]` output is comma-joined into
 *     `IScanResult.framework`, which `getFrameworkRules(framework)` reads.
 *
 * The page comes from the shared stand-in for the scan's download
 * (`_scanDownload.ts`).
 *
 * The detector is mocked here. Its own signatures are tested against
 * sample pages in `infrastructure/frameworkDetection/__tests__/`, and the
 * prompts they turn on in the prompt rules' tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { answerEveryDownload, downloaded } from './_scanDownload.js'

const hoisted = vi.hoisted(() => ({
  detectMock: vi.fn(),
  joinedMock: vi.fn(),
  callLlmMock: vi.fn(),
  bundleMock: vi.fn(),
}))

vi.mock('@server/infrastructure/frameworkDetection/index.js', () => ({
  detectTechnologies: hoisted.detectMock,
  joinedDisplayNames: hoisted.joinedMock,
  // The scanner also asks the detector about a bundle's text.
  detectTechnologiesInBundle: hoisted.bundleMock,
  mergeDetections: (a: unknown[], b: unknown[]) => [...a, ...b],
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

const download = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/urlFetch/index.js')>()),
  fetchRemoteDocument: download.fetchRemoteDocument,
}))

vi.mock('@server/infrastructure/search/searchProvider.js', () => ({
  getSearchProvider: () => null,
  _resetSearchProviderForTest: vi.fn(),
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({
    // Real scanner.ts calls these on the resolved provider; stub both
    // so the scan-span lifecycle short-circuits cleanly without
    // depending on a real OTel provider in the test process.
    startScanTrace: () => null,
    endScanTrace: () => {},
  }),
}))

vi.mock('../resolveAgentConfig.js', () => ({
  resolveAgentConfig: () => ({
    provider: 'openai',
    model: 'gpt-4o-mini',
    source: 'env',
    temperature: 0,
  }),
}))

const { scanVariantUrl } = await import('@server/application/agents/scanner.js')

beforeEach(() => {
  download.fetchRemoteDocument.mockReset()
  hoisted.detectMock.mockReset()
  hoisted.joinedMock.mockReset()
  hoisted.callLlmMock.mockReset()
  hoisted.bundleMock.mockReset()
  hoisted.bundleMock.mockReturnValue([])
  // Default detector behavior: an empty detection list. Tests that
  // care about specific framework signals override per-case.
  hoisted.detectMock.mockReturnValue([])
  hoisted.joinedMock.mockImplementation(
    (detections: Array<{ displayName: string }>) =>
      detections.map(d => d.displayName).join(', '),
  )
  // Force the LLM calls to bail fast — these tests don't care about
  // the Call 1 / Call 2 path, only the detector wiring.
  hoisted.callLlmMock.mockResolvedValue({ toolCall: undefined })
})

describe('scanVariantUrl — framework detection wiring', () => {
  it('forwards response headers to the detector when present', async () => {
    answerEveryDownload(download.fetchRemoteDocument, {
      html: '<html><body></body></html>',
      headers: {
        'x-powered-by': 'Next.js',
        'content-type': 'text/html; charset=utf-8',
        server: 'cloudflare',
      },
    })
    hoisted.detectMock.mockReturnValueOnce([
      { slug: 'next-js', displayName: 'Next.js', confidence: 100, categories: [] },
      { slug: 'cloudflare', displayName: 'Cloudflare', confidence: 100, categories: [] },
    ])

    await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(hoisted.detectMock).toHaveBeenCalledTimes(1)
    const detectArg = hoisted.detectMock.mock.calls[0][0] as { headers: Record<string, string> }
    expect(detectArg.headers['x-powered-by']).toBe('Next.js')
    expect(detectArg.headers['server']).toBe('cloudflare')
  })

  it('propagates the comma-joined display-name list into IScanResult.framework', async () => {
    answerEveryDownload(download.fetchRemoteDocument, { html: '<html></html>' })
    hoisted.detectMock.mockReturnValueOnce([
      { slug: 'next-js', displayName: 'Next.js', confidence: 100, categories: [] },
      { slug: 'react', displayName: 'React', confidence: 100, categories: [] },
      { slug: 'tailwind-css', displayName: 'Tailwind CSS', confidence: 75, categories: [] },
    ])

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    // The detector's output is joined via the joinedDisplayNames
    // helper; the resulting string is what flows downstream to
    // getFrameworkRules in the planner/generator/healer prompts.
    expect(result.framework).toBe('Next.js, React, Tailwind CSS')
  })

  it('joins a repeated header into one string, the way a browser does', async () => {
    // Node hands a repeated header such as `set-cookie` over as a list.
    // The detector's rules match against one string per header.
    answerEveryDownload(download.fetchRemoteDocument, {
      html: '<html></html>',
      headers: { 'set-cookie': ['laravel_session=abc', 'XSRF-TOKEN=def'] },
    })

    await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    const detectArg = hoisted.detectMock.mock.calls[0][0] as { headers: Record<string, string> }
    expect(detectArg.headers['set-cookie']).toBe('laravel_session=abc, XSRF-TOKEN=def')
  })

  it('empty detection list produces an empty framework string (not undefined)', async () => {
    answerEveryDownload(download.fetchRemoteDocument, { html: '<html></html>' })
    hoisted.detectMock.mockReturnValueOnce([])

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    // IScanResult.framework is `string` (not `string | undefined`) —
    // empty list joins to '' and the field is always present.
    // Downstream getFrameworkRules('') returns '' so no rule section
    // is emitted for a non-detection scan, which is the right
    // behavior.
    expect(result.framework).toBe('')
  })
})

/**
 * The SPA shell is wired through, not just detectable.
 *
 * The unit tests in `scannerSpaDetection.test.ts` prove the predicate, the
 * bundle matcher and the read cap each work. These prove the scan actually
 * CONSULTS them — the gap where every piece is correct and nothing is
 * connected.
 */
describe('scanVariantUrl — client-rendered shell', () => {
  const SHELL = `<!doctype html><html><head><title>FOIA</title></head>
<body><div id="root"></div>
<script type="module" crossorigin src="/assets/index-abc123.js"></script>
</body></html>`

  /** Downloads answer with the shell, and the bundle with its text. */
  function serveShellAndBundle(bundleText: string): void {
    download.fetchRemoteDocument.mockImplementation(async (target: string) =>
      downloaded(target, { html: String(target).includes('/assets/') ? bundleText : SHELL }),
    )
  }

  it('reports spa and a LIMITED scan for a shell', async () => {
    serveShellAndBundle('nothing interesting')

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(result.renderingType).toBe('spa')
    // The one that changes behavior: the orchestrator skips its context
    // inference when a scan is limited, so the planner explores instead of
    // trusting a reading of a near-empty page.
    expect(result.scanLimited).toBe(true)
  })

  it('asks the detector about the bundle and reports what it finds', async () => {
    serveShellAndBundle('window.__REACT_DEVTOOLS_GLOBAL_HOOK__')
    hoisted.bundleMock.mockReturnValue([
      { slug: 'react', displayName: 'React', confidence: 100, categories: [] },
    ])

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(hoisted.bundleMock).toHaveBeenCalledTimes(1)
    expect(hoisted.bundleMock.mock.calls[0][0]).toContain('__REACT_DEVTOOLS_GLOBAL_HOOK__')
    expect(result.framework).toBe('React')
  })

  it('does not fetch a bundle for a server-rendered page', async () => {
    // A page that already said what it is costs no extra request.
    answerEveryDownload(download.fetchRemoteDocument, {
      html: `<html><body>${'Real content. '.repeat(200)}</body></html>`,
    })

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    expect(download.fetchRemoteDocument).toHaveBeenCalledTimes(1)
    expect(hoisted.bundleMock).not.toHaveBeenCalled()
    expect(result.renderingType).toBe('server-rendered')
    expect(result.scanLimited).toBe(false)
  })

  it('survives a bundle that cannot be fetched, keeping what the page showed', async () => {
    download.fetchRemoteDocument.mockImplementation(async (target: string) => {
      if (String(target).includes('/assets/')) throw new Error('ECONNREFUSED')
      return downloaded(target, { html: SHELL, headers: { 'x-powered-by': 'Express' } })
    })
    hoisted.detectMock.mockReturnValueOnce([
      { slug: 'express', displayName: 'Express', confidence: 100, categories: [] },
    ])

    const result = await scanVariantUrl('https://example.com', { billing: { orgId: 'org-test' } })

    // The bundle is an enrichment. Failing to read it costs only what the
    // bundle would have added, not what the page and headers showed, and
    // not the scan.
    expect(hoisted.bundleMock).not.toHaveBeenCalled()
    expect(result.framework).toBe('Express')
    expect(result.renderingType).toBe('spa')
    expect(result.scanLimited).toBe(true)
  })
})
