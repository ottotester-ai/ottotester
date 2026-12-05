/**
 * The app scan's address rule, end to end through its real download.
 *
 * The scan downloads through the link-fetch module's guarded download
 * under `APP_UNDER_TEST_POLICY`: the four cloud metadata addresses are
 * refused at every hop and in every written form, and everything else,
 * this machine included, is read as before. These tests run the whole
 * scan against a real loopback server with no test exemption, which is
 * itself the proof that this machine stays reachable.
 *
 * The model calls, tracing and framework rules are mocked: only the
 * download and what the scan reads from it are under test. The rule's
 * address classes are covered in `addressPolicy.test.ts`, and a name that
 * answers with a metadata address in `urlFetch.dnsAnswer.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  detectMock: vi.fn(),
  bundleMock: vi.fn(),
  callLlmMock: vi.fn(),
}))

vi.mock('@server/infrastructure/frameworkDetection/index.js', () => ({
  detectTechnologies: hoisted.detectMock,
  joinedDisplayNames: (detections: Array<{ displayName: string }>) =>
    detections.map((d) => d.displayName).join(', '),
  detectTechnologiesInBundle: hoisted.bundleMock,
  mergeDetections: (a: unknown[], b: unknown[]) => [...a, ...b],
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

vi.mock('@server/infrastructure/search/searchProvider.js', () => ({
  getSearchProvider: () => null,
  _resetSearchProviderForTest: vi.fn(),
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({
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
const { SsrfBlockedError } = await import('@server/infrastructure/urlFetch/index.js')

const BILLING = { billing: { orgId: 'org-test' } }

const servers: Server[] = []

function serve(handler: Parameters<typeof createServer>[1]): Promise<{ origin: string; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(handler)
    servers.push(server)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ origin: `http://127.0.0.1:${port}`, port })
    })
  })
}

beforeEach(() => {
  hoisted.detectMock.mockReset()
  hoisted.detectMock.mockReturnValue([])
  hoisted.bundleMock.mockReset()
  hoisted.bundleMock.mockReturnValue([])
  hoisted.callLlmMock.mockReset()
  // The model calls bail at once: these tests are about the download.
  hoisted.callLlmMock.mockResolvedValue({ toolCall: undefined })
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
})

const LOGIN_FORM = `<html><body>
  <form><input type="text" name="username"><input type="password" name="password"></form>
</body></html>`

describe('the app scan refuses the cloud metadata addresses', () => {
  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::a9fe:a9fe]/',
    'http://169.254.170.2/v2/credentials',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/',
  ])('refuses %s before connecting', async (address) => {
    await expect(scanVariantUrl(address, BILLING)).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('does not follow a redirect to one', async () => {
    const { origin } = await serve((_req, res) => {
      res.statusCode = 302
      res.setHeader('location', 'http://169.254.169.254/latest/meta-data/')
      res.end()
    })

    await expect(scanVariantUrl(`${origin}/`, BILLING)).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})

describe('the app scan still reads the app under test', () => {
  it('reads an app on this machine, by address and by the name localhost', async () => {
    const { origin, port } = await serve((_req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end(LOGIN_FORM)
    })

    const byAddress = await scanVariantUrl(`${origin}/`, BILLING)
    const byName = await scanVariantUrl(`http://localhost:${port}/`, BILLING)

    expect(byAddress.authRequired).toBe(true)
    expect(byName.authRequired).toBe(true)
  })

  it('reads the body of a sign-in page that answers 401', async () => {
    const { origin } = await serve((_req, res) => {
      res.statusCode = 401
      res.setHeader('content-type', 'text/html')
      res.end(LOGIN_FORM)
    })

    const result = await scanVariantUrl(`${origin}/`, BILLING)

    expect(result.authRequired).toBe(true)
    expect(result.authFields).toEqual(expect.arrayContaining(['username', 'password']))
  })

  it('follows a redirect inside the app and hands its headers to the detector', async () => {
    const { origin } = await serve((req, res) => {
      if (req.url === '/') {
        res.statusCode = 302
        res.setHeader('location', '/web/index.php/auth/login')
        return res.end()
      }
      res.setHeader('content-type', 'text/html')
      res.setHeader('x-powered-by', 'PHP/8.2')
      res.setHeader('set-cookie', ['orangehrm=abc; path=/', 'theme=light'])
      res.end(LOGIN_FORM)
    })

    await scanVariantUrl(`${origin}/`, BILLING)

    expect(hoisted.detectMock).toHaveBeenCalledTimes(1)
    const arg = hoisted.detectMock.mock.calls[0][0] as { url: string; headers: Record<string, string> }
    expect(arg.headers['x-powered-by']).toBe('PHP/8.2')
    expect(arg.headers['set-cookie']).toBe('orangehrm=abc; path=/, theme=light')
  })
})

describe('a bundle on a cloud metadata address', () => {
  it('is not fetched, and the scan keeps what the page and its headers showed', async () => {
    // A script-drawn shell whose entry script points at the metadata
    // service. The page itself is on this machine and readable.
    const { origin } = await serve((_req, res) => {
      res.setHeader('content-type', 'text/html')
      res.setHeader('x-powered-by', 'Express')
      res.end(`<!doctype html><html><head><title>App</title></head><body><div id="root"></div>
<script type="module" src="http://169.254.169.254/assets/index.js"></script></body></html>`)
    })
    hoisted.detectMock.mockImplementation(({ headers }: { headers: Record<string, string> }) =>
      headers['x-powered-by'] === 'Express'
        ? [{ slug: 'express', displayName: 'Express', confidence: 100, categories: [] }]
        : [],
    )

    const result = await scanVariantUrl(`${origin}/`, BILLING)

    // The bundle read was refused before connecting, so there was no
    // bundle text to ask the detector about.
    expect(hoisted.bundleMock).not.toHaveBeenCalled()
    expect(result.framework).toBe('Express')
    expect(result.renderingType).toBe('spa')
  })
})
