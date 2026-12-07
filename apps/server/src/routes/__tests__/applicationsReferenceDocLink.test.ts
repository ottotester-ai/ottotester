/**
 * Route tests for reference-doc links:
 *   POST /:id/reference-docs/link      — add by link
 *   POST /:id/reference-docs/:docId/refresh — refresh a link doc
 *
 * The SSRF-hardened fetcher (`urlFetch`) is mocked so we control the
 * fetched bytes + content-type deterministically; the REAL text
 * extraction (`extractHtml` / `resolveRemoteDocumentType` / `extractText`)
 * runs, so these also cover the type-resolution precedence end to end.
 * The application repo + proposer enqueue are stubbed (mirroring the
 * existing reference-doc route tests) so each test pins the HTTP
 * contract without a DB.
 */
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response as ExpressResponse,
} from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractText } from '@server/infrastructure/textExtraction/index.js'
import {
  compoundFileBytes,
  makePptx,
  makeWorkbook,
  XLSX_MIME,
} from '@server/infrastructure/textExtraction/__tests__/_officeFiles.js'

// ── Auth middleware stub (a hoisted flag toggles the user off for the
// auth-gate test). ──
const authState = vi.hoisted(() => ({ setUser: true }))
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
      if (authState.setUser) {
        req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      }
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-default' }
      next()
    },
}))

vi.mock('@server/application/capacity/planCapacity.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/capacity/planCapacity.js')
  >('@server/application/capacity/planCapacity.js')
  return { ...actual, requirePlanCapacity: vi.fn().mockResolvedValue(undefined) }
})

const applicationState = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn(),
  findReferenceDocBySourceUrl: vi.fn(),
  pushReferenceDoc: vi.fn(),
  updateReferenceDocContent: vi.fn(),
}))
// The kind rule stays real, so the reply's type is the one the app read
// gives the same document.
vi.mock('@server/domain/applications/applicationRepository.js', async () => ({
  effectiveDocumentKind: (
    await vi.importActual<typeof import('@server/domain/applications/applicationRepository.js')>(
      '@server/domain/applications/applicationRepository.js',
    )
  ).effectiveDocumentKind,
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: applicationState.findOneByIdInWorkspace,
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  pushReferenceDoc: applicationState.pushReferenceDoc,
  pullReferenceDoc: vi.fn(),
  findReferenceDocBySourceUrl: applicationState.findReferenceDocBySourceUrl,
  updateReferenceDocContent: applicationState.updateReferenceDocContent,
}))

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))

const proposerState = vi.hoisted(() => ({
  enqueueProposerForReferenceDoc: vi.fn().mockResolvedValue({ kind: 'enqueued' }),
}))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: proposerState.enqueueProposerForReferenceDoc,
}))

// Candidate repo is imported by the router barrel; stub the surface.
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: vi.fn(),
  listForApplication: vi.fn(),
  countForApplication: vi.fn().mockResolvedValue(0),
  createUserCandidate: vi.fn(),
  updateCandidate: vi.fn(),
  softDelete: vi.fn(),
  hardDelete: vi.fn(),
  cascadeApplicationDelete: vi.fn(),
  cascadeReferenceDocDelete: vi.fn(),
  clearProposedForReferenceDoc: vi.fn(),
  clearProposedForApplication: vi.fn(),
  CANDIDATE_TEST_TAGS: [],
}))

// ── urlFetch mock — real error classes preserved so the route's
// `instanceof` checks match; only `fetchRemoteDocument` is intercepted. ──
const fetchState = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/urlFetch/index.js')
  >('@server/infrastructure/urlFetch/index.js')
  return { ...actual, fetchRemoteDocument: fetchState.fetchRemoteDocument }
})

// ── The saved "Links OttoTester can read" card, read fresh per link.
// Defaults to nothing set: internal network blocked, no lists. ──
type LinkSettings = Awaited<
  ReturnType<typeof import('@server/db/models/AppSettings.js').readReferenceDocLinkSettings>
>
const NOTHING_SET: LinkSettings = {
  internalAddresses: { value: 'blocked', source: 'builtIn' },
  defaultInternalAddresses: 'blocked',
  alwaysAllow: [],
  neverRead: [],
}
const settingsState = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@server/db/models/AppSettings.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/db/models/AppSettings.js')
  >('@server/db/models/AppSettings.js')
  return { ...actual, readReferenceDocLinkSettings: settingsState.read }
})

// ── The browser fallback, mocked here; its real behavior is covered by
// renderPage.test.ts against real Chromium. ──
const renderState = vi.hoisted(() => ({ renderPage: vi.fn() }))
vi.mock('@server/infrastructure/urlFetch/renderPage.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/urlFetch/renderPage.js')
  >('@server/infrastructure/urlFetch/renderPage.js')
  return { ...actual, renderPage: renderState.renderPage }
})

const applicationsRouter = (await import('@server/routes/applications.js')).default

interface LinkResponseBody {
  error?: string
  message?: string
  docId?: string
  origin?: string
  sourceUrl?: string
  extractionStatus?: string
  suggestionsStale?: boolean
  effectiveKind?: string
  kindSource?: string
}
const readBody = async (res: Response): Promise<LinkResponseBody> =>
  (await res.json()) as LinkResponseBody

let server: ReturnType<typeof createServer>
let baseUrl: string

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
      next()
    },
    applicationsRouter,
  )
  return app
}

beforeEach(async () => {
  authState.setUser = true
  Object.values(applicationState).forEach(m => m.mockReset())
  proposerState.enqueueProposerForReferenceDoc.mockReset().mockResolvedValue({ kind: 'enqueued' })
  fetchState.fetchRemoteDocument.mockReset()
  renderState.renderPage.mockReset()
  delete process.env.REFERENCE_DOC_LINK_RENDER_ENABLED
  settingsState.read.mockReset().mockResolvedValue(NOTHING_SET)
  applicationState.findReferenceDocBySourceUrl.mockResolvedValue(null)
  await new Promise<void>((resolve) => {
    server = createServer(mountApp())
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function postLink(url: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs/link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
function postRefresh(docId: string): Promise<Response> {
  return fetch(
    `${baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs/${docId}/refresh`,
    { method: 'POST' },
  )
}

const HTML_BYTES = Buffer.from(
  '<!doctype html><html><head><title>Search Spec</title></head><body>' +
    '<nav>Home Pricing</nav><article><h1>Search Spec</h1>' +
    '<p>The search box returns matching records within two seconds and links each result to its full record page.</p>' +
    '<p>An empty query shows a clear empty state instead of an error.</p></article>' +
    '<footer>All rights reserved</footer></body></html>',
  'utf8',
)

const SCRIPT_ONLY_PAGE = Buffer.from(
  '<!doctype html><html><head><title>Help</title><script src="/main.js"></script></head>' +
    '<body><app-root></app-root><noscript></noscript></body></html>',
  'utf8',
)
const DRAWN_PAGE =
  '<!doctype html><html><head><title>Help</title></head><body><app-root><article>' +
  '<h1>Searching trademarks</h1><p>Type a word mark and press Search to see every matching record and its status.</p>' +
  '</article></app-root></body></html>'
const NEEDS_BROWSER = "That page shows its text only in a web browser, and we couldn't read it. Save the page as a PDF and upload that instead."

describe('POST /reference-docs/link — pages that draw their text with JavaScript', () => {
  beforeEach(() => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
  })

  it('starts no browser for a page whose HTML already has readable text', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES, contentType: 'text/html', finalUrl: 'https://wiki.acme.com/qa/search',
    })
    const res = await postLink('/x', { url: 'https://wiki.acme.com/qa/search' })
    expect(res.status).toBe(201)
    expect(renderState.renderPage).not.toHaveBeenCalled()
  })

  it('reads a script-only page in the browser, under the same address rule, and saves the drawn text', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: SCRIPT_ONLY_PAGE, contentType: 'text/html', finalUrl: 'https://tm.example.gov/help',
    })
    renderState.renderPage.mockResolvedValue(DRAWN_PAGE)
    const res = await postLink('/x', { url: 'https://tm.example.gov/help' })
    expect(res.status).toBe(201)
    const [renderedUrl, renderOptions] = renderState.renderPage.mock.calls[0]!
    expect(renderedUrl).toBe('https://tm.example.gov/help')
    expect(renderOptions.policy).toBe(fetchState.fetchRemoteDocument.mock.calls[0]![1].policy)
    expect(renderOptions).toMatchObject({ timeoutMs: 15_000, maxBytes: 20 * 1024 * 1024 })
    const pushedDoc = applicationState.pushReferenceDoc.mock.calls[0]![2]
    expect(pushedDoc.text).toMatch(/press Search to see every matching record/)
  })

  it('says the page needs a browser when it is still empty after rendering', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: SCRIPT_ONLY_PAGE, contentType: 'text/html', finalUrl: 'https://tm.example.gov/help',
    })
    renderState.renderPage.mockResolvedValue(SCRIPT_ONLY_PAGE.toString('utf8'))
    const res = await postLink('/x', { url: 'https://tm.example.gov/help' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(NEEDS_BROWSER)
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
  })

  it('says the same when the render hits its deadline', async () => {
    const { PageRenderError } = await import('@server/infrastructure/urlFetch/renderPage.js')
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: SCRIPT_ONLY_PAGE, contentType: 'text/html', finalUrl: 'https://tm.example.gov/help',
    })
    renderState.renderPage.mockRejectedValue(new PageRenderError('timeout'))
    const res = await postLink('/x', { url: 'https://tm.example.gov/help' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(NEEDS_BROWSER)
  })

  it('starts no browser when the fallback is turned off, and says the page needs one', async () => {
    process.env.REFERENCE_DOC_LINK_RENDER_ENABLED = 'false'
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: SCRIPT_ONLY_PAGE, contentType: 'text/html', finalUrl: 'https://tm.example.gov/help',
    })
    const res = await postLink('/x', { url: 'https://tm.example.gov/help' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(NEEDS_BROWSER)
    expect(renderState.renderPage).not.toHaveBeenCalled()
  })

  it('keeps the shared message for a link that fails while downloading', async () => {
    const { FetchTimeoutError } = await import('@server/infrastructure/urlFetch/index.js')
    fetchState.fetchRemoteDocument.mockRejectedValue(new FetchTimeoutError(10000))
    const res = await postLink('/x', { url: 'https://tm.example.gov/help' })
    expect((await readBody(res)).message).toMatch(/couldn't open that link — it may need a sign-in/)
    expect(renderState.renderPage).not.toHaveBeenCalled()
  })
})

describe('POST /reference-docs/link — add by link', () => {
  it('adds an HTML page: 201, origin=link, and enqueues the proposer AFTER the push', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES,
      contentType: 'text/html; charset=utf-8',
      finalUrl: 'https://wiki.acme.com/qa/search',
    })

    const res = await postLink('/x', { url: 'https://wiki.acme.com/qa/search' })
    expect(res.status).toBe(201)
    const body = await readBody(res)
    expect(body.origin).toBe('link')
    expect(body.sourceUrl).toBe('https://wiki.acme.com/qa/search')
    expect(body.extractionStatus).toBe('pending')
    // Not read yet, so nobody has said what it counts as.
    expect(body).toMatchObject({ effectiveKind: 'reference', kindSource: 'none' })
    // Ordering: push happened before the proposer enqueue.
    expect(applicationState.pushReferenceDoc).toHaveBeenCalledTimes(1)
    expect(proposerState.enqueueProposerForReferenceDoc).toHaveBeenCalledTimes(1)
    const pushOrder = applicationState.pushReferenceDoc.mock.invocationCallOrder[0]!
    const enqOrder = proposerState.enqueueProposerForReferenceDoc.mock.invocationCallOrder[0]!
    expect(pushOrder).toBeLessThan(enqOrder)
    // The pushed doc carries the extracted main-content text.
    const pushedDoc = applicationState.pushReferenceDoc.mock.calls[0]![2]
    expect(pushedDoc.text).toMatch(/matching records within two seconds/i)
    expect(pushedDoc.text).not.toMatch(/All rights reserved/i)
  })

  it("names the doc after the page's title, keeping a title's first line when a later one holds a slash", async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: Buffer.from(HTML_BYTES.toString('utf8').replace('<title>Search Spec</title>', '<title>Guide\nSetup / Troubleshooting</title>')),
      contentType: 'text/html; charset=utf-8',
      finalUrl: 'https://wiki.acme.com/qa/guide',
    })

    const res = await postLink('/x', { url: 'https://wiki.acme.com/qa/guide' })
    expect(res.status).toBe(201)
    expect(applicationState.pushReferenceDoc.mock.calls[0]![2].filename).toBe('Guide Troubleshooting')
  })

  it('adds a text file at a URL (same extracted text as an upload)', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: Buffer.from('Given a user, when they log in, then they see the dashboard.', 'utf8'),
      contentType: 'text/plain',
      finalUrl: 'https://files.acme.com/spec.txt',
    })
    const res = await postLink('/x', { url: 'https://files.acme.com/spec.txt' })
    expect(res.status).toBe(201)
    const pushedDoc = applicationState.pushReferenceDoc.mock.calls[0]![2]
    expect(pushedDoc.text).toContain('they see the dashboard')
    expect(pushedDoc.mimeType).toBe('text/plain')
  })

  it('refuses an internal/unsafe link with a plain reason and saves nothing', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const { SsrfBlockedError } = await import('@server/infrastructure/urlFetch/index.js')
    fetchState.fetchRemoteDocument.mockRejectedValue(new SsrfBlockedError('169.254.169.254'))
    const res = await postLink('/x', { url: 'https://redirects-to-metadata.example/' })
    expect(res.status).toBe(400)
    const body = await readBody(res)
    expect(body.message).toMatch(/couldn't open that link/i)
    // Never leak the internal IP.
    expect(JSON.stringify(body)).not.toMatch(/169\.254/)
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('rejects a non-http(s) scheme up front without fetching', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const res = await postLink('/x', { url: 'file:///etc/passwd' })
    expect(res.status).toBe(400)
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('refuses a blocked address typed as numbers with the shared message, not "valid web address"', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const res = await postLink('/x', { url: 'http://10.0.0.5/spec' })
    expect(res.status).toBe(400)
    const body = await readBody(res)
    expect(body.message).toMatch(/couldn't open that link/i)
    expect(body.message).not.toMatch(/valid web address/i)
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('lets a private address through the early check when the internal network is allowed, and fetches under that rule', async () => {
    settingsState.read.mockResolvedValue({
      ...NOTHING_SET,
      internalAddresses: { value: 'allowed', source: 'doc' },
    })
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES,
      contentType: 'text/html',
      finalUrl: 'http://10.0.0.5/spec',
    })
    const res = await postLink('/x', { url: 'http://10.0.0.5/spec' })
    expect(res.status).toBe(201)
    const options = fetchState.fetchRemoteDocument.mock.calls[0]![1]
    expect(options.policy.internalAddresses).toBe('allowed')
  })

  it('refuses a Never read site at the early check', async () => {
    settingsState.read.mockResolvedValue({ ...NOTHING_SET, neverRead: ['*.example.com'] })
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const res = await postLink('/x', { url: 'https://docs.example.com/spec' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toMatch(/couldn't open that link/i)
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('refuses every link, rather than reading it, when a saved list line no longer parses', async () => {
    settingsState.read.mockResolvedValue({ ...NOTHING_SET, neverRead: ['https://hand-edited.example/page'] })
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const res = await postLink('/x', { url: 'https://wiki.acme.com/qa/search' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toMatch(/couldn't open that link/i)
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('refuses an unsupported content type', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      contentType: 'image/png',
      finalUrl: 'https://x/logo.png',
    })
    const res = await postLink('/x', { url: 'https://x/logo.png' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(
      "We can't read that kind of file yet. Upload it as a PDF, Word, Excel, Markdown, text or CSV file instead.",
    )
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
  })

  it('enforces the per-app size cap', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({
      kind: 'file-cap-exceeded',
      existingTotalOriginalBytes: 24 * 1024 * 1024,
    })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES, contentType: 'text/html', finalUrl: 'https://x/',
    })
    const res = await postLink('/x', { url: 'https://x/big' })
    expect(res.status).toBe(400)
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('refuses an already-saved link with a 409 pointing at Refresh', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.findReferenceDocBySourceUrl.mockResolvedValue({ id: 'doc-existing' })
    const res = await postLink('/x', { url: 'https://wiki.acme.com/qa/search' })
    expect(res.status).toBe(409)
    const body = await readBody(res)
    expect(body.message).toMatch(/already saved/i)
    expect(body.message).toMatch(/refresh/i)
    expect(body.docId).toBe('doc-existing')
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('returns 401 when the request carries no authenticated user', async () => {
    authState.setUser = false
    const res = await postLink('/x', { url: 'https://x/' })
    expect(res.status).toBe(401)
  })
})

describe('POST /reference-docs/link — Excel workbooks', () => {
  const WORKBOOK = [{ name: 'Requirements', rows: [['ID', 'Requirement'], ['R1', 'A user can search by title']] }]

  beforeEach(() => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    applicationState.pushReferenceDoc.mockResolvedValue({ kind: 'ok', app: {} })
  })

  it('saves the same text as uploading the workbook, by content-type or by .xlsx address', async () => {
    const bytes = await makeWorkbook(WORKBOOK)
    const uploaded = await extractText({ filename: 'requirements.xlsx', mimeType: XLSX_MIME, buffer: bytes })
    const served = [
      { contentType: XLSX_MIME, url: 'https://files.acme.com/export?id=7' },
      { contentType: 'application/octet-stream', url: 'https://files.acme.com/requirements.xlsx' },
      { contentType: '', url: 'https://files.acme.com/download' },
    ]
    for (const [i, { contentType, url }] of served.entries()) {
      fetchState.fetchRemoteDocument.mockResolvedValueOnce({ bytes, contentType, finalUrl: url })
      const res = await postLink('/x', { url })
      expect(res.status).toBe(201)
      const pushedDoc = applicationState.pushReferenceDoc.mock.calls[i]![2]
      expect(pushedDoc.text).toBe(uploaded.text)
      expect(pushedDoc.mimeType).toBe(XLSX_MIME)
    }
  })

  it('refuses a PowerPoint file served with no type or extension, and saves nothing', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: await makePptx(),
      contentType: 'application/octet-stream',
      finalUrl: 'https://files.acme.com/download',
    })
    const res = await postLink('/x', { url: 'https://files.acme.com/download' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(
      "We can't read that kind of file yet. Upload it as a PDF, Word, Excel, Markdown, text or CSV file instead.",
    )
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
  })

  it('refuses a password-protected workbook with the reason and fix an upload gets', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: compoundFileBytes(),
      contentType: 'application/octet-stream',
      finalUrl: 'https://files.acme.com/requirements.xlsx',
    })
    const res = await postLink('/x', { url: 'https://files.acme.com/requirements.xlsx' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(
      'That spreadsheet is password-protected or saved in the older .xls format. ' +
        'Remove the password, or save it as .xlsx, and upload it again.',
    )
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
  })

  it('refuses a workbook that unpacks past the limit with the reason and fix an upload gets', async () => {
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: await makeWorkbook(WORKBOOK, { padding: 51 * 1024 * 1024 }),
      contentType: XLSX_MIME,
      finalUrl: 'https://files.acme.com/requirements.xlsx',
    })
    const res = await postLink('/x', { url: 'https://files.acme.com/requirements.xlsx' })
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toBe(
      'That spreadsheet is too large to read: its contents unpack to more than 50 MB. ' +
        'Split the workbook into smaller files and upload them separately.',
    )
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
  })
})

describe('POST /reference-docs/:docId/refresh', () => {
  const linkDoc = {
    id: 'doc-1',
    origin: 'link',
    sourceUrl: 'https://wiki.acme.com/qa/search',
    text: 'old',
  }

  it('updates the snapshot, sets suggestionsStale, and does NOT enqueue the proposer', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      referenceDocs: [linkDoc],
    })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES, contentType: 'text/html', finalUrl: 'https://wiki.acme.com/qa/search',
    })
    applicationState.updateReferenceDocContent.mockResolvedValue({ kind: 'ok', suggestionsStale: true })
    const res = await postRefresh('doc-1')
    expect(res.status).toBe(200)
    expect((await readBody(res)).suggestionsStale).toBe(true)
    // Refresh re-reads from the STORED sourceUrl…
    expect(fetchState.fetchRemoteDocument).toHaveBeenCalledWith(
      'https://wiki.acme.com/qa/search',
      expect.anything(),
    )
    // …and spends ZERO proposer/AI calls.
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('reads a script-drawn page in the browser, the same way as Add', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [linkDoc] })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: SCRIPT_ONLY_PAGE, contentType: 'text/html', finalUrl: 'https://wiki.acme.com/qa/search',
    })
    renderState.renderPage.mockResolvedValue(DRAWN_PAGE)
    applicationState.updateReferenceDocContent.mockResolvedValue({ kind: 'ok', suggestionsStale: true })
    const res = await postRefresh('doc-1')
    expect(res.status).toBe(200)
    expect(renderState.renderPage).toHaveBeenCalledWith('https://wiki.acme.com/qa/search', expect.anything())
    expect(JSON.stringify(applicationState.updateReferenceDocContent.mock.calls[0])).toMatch(/press Search to see every matching record/)
  })

  it('re-reads under the same saved rule as Add', async () => {
    settingsState.read.mockResolvedValue({
      ...NOTHING_SET,
      internalAddresses: { value: 'allowed', source: 'env' },
      alwaysAllow: ['127.0.0.1/32'],
    })
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [linkDoc] })
    fetchState.fetchRemoteDocument.mockResolvedValue({
      bytes: HTML_BYTES, contentType: 'text/html', finalUrl: 'https://wiki.acme.com/qa/search',
    })
    applicationState.updateReferenceDocContent.mockResolvedValue({ kind: 'ok', suggestionsStale: false })
    const res = await postRefresh('doc-1')
    expect(res.status).toBe(200)
    const options = fetchState.fetchRemoteDocument.mock.calls[0]![1]
    expect(options.policy.internalAddresses).toBe('allowed')
    expect(settingsState.read).toHaveBeenCalledTimes(1)
  })

  it('a failed re-read leaves the prior snapshot intact (no write)', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      referenceDocs: [linkDoc],
    })
    const { FetchTimeoutError } = await import('@server/infrastructure/urlFetch/index.js')
    fetchState.fetchRemoteDocument.mockRejectedValue(new FetchTimeoutError(10000))
    const res = await postRefresh('doc-1')
    expect(res.status).toBe(400)
    expect(applicationState.updateReferenceDocContent).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('refuses to refresh a non-link (upload) doc', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      referenceDocs: [{ id: 'doc-1', origin: 'upload' }],
    })
    const res = await postRefresh('doc-1')
    expect(res.status).toBe(400)
    expect((await readBody(res)).message).toMatch(/added by link/i)
    expect(fetchState.fetchRemoteDocument).not.toHaveBeenCalled()
  })

  it('404s when the doc is not found', async () => {
    applicationState.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
    const res = await postRefresh('missing')
    expect(res.status).toBe(404)
  })
})
