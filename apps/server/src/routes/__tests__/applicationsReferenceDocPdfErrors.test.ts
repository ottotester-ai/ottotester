/**
 * POST /api/workspaces/:wid/applications/:id/reference-docs — route-
 * level mapping of PDF-specific extractor errors to 400 responses.
 *
 * The extractor's structured errors (`UnsupportedFormatError`,
 * `EmptyExtractionError`, and the new `EncryptedPdfError` /
 * `PdfTooManyPagesError`) all share the same shape: a stable `code`
 * + a user-facing `message`, both surfaced verbatim in the 400 JSON
 * body. The route's catch block treats all four uniformly. These
 * tests pin the route side of that contract for the two PDF types
 * and their spreadsheet counterparts (`EncryptedSpreadsheetError`,
 * `SpreadsheetTooLargeError`)
 * — the extractor unit tests already cover that the right class is
 * thrown for the right input; this file covers what the HTTP API
 * does WITH that class.
 *
 * The extractor is mocked so each test can deterministically force
 * one of the error classes without constructing real password-
 * protected or 51-page PDFs at test time. Multer still parses the
 * multipart body, so the test posts a small placeholder buffer with
 * the relevant `.pdf` filename + MIME — the mocked extractor decides
 * the outcome from there.
 *
 * It is also the only test of the upload route, so the success reply's
 * shape is pinned here too, at the end.
 */
import express, {
  type Express,
  type NextFunction,
  type Request,
  // Alias to avoid shadowing the global `Response` returned by `fetch` —
  // this file uses both Express's res-type (for middleware stubs below)
  // and the global Response (from helper return types).
  type Response as ExpressResponse,
} from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ──────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-default' }
      next()
    },
}))

// ── Plan-capacity guard stub ──────────────────────────────────────

vi.mock('@server/application/capacity/planCapacity.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/capacity/planCapacity.js')
  >('@server/application/capacity/planCapacity.js')
  return {
    ...actual,
    requirePlanCapacity: vi.fn().mockResolvedValue(undefined),
  }
})

// ── Application repo stub. The route reaches `pushReferenceDoc`
// only on the success path; the extraction-error tests below never
// get there. We stub it anyway so the import surface resolves, and
// pin in each test that the repo is NOT called when extraction
// rejects (defensive: a future regression that elides the error
// branch and falls through to the repo would corrupt the
// referenceDocs array with garbage extraction output). ──

const applicationState = vi.hoisted(() => ({
  pushReferenceDoc: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', async () => ({
  // Real, so the success reply's type is the one the app read gives.
  effectiveDocumentKind: (
    await vi.importActual<typeof import('@server/domain/applications/applicationRepository.js')>(
      '@server/domain/applications/applicationRepository.js',
    )
  ).effectiveDocumentKind,
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  pushReferenceDoc: applicationState.pushReferenceDoc,
  removeReferenceDoc: vi.fn(),
}))

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProvider: vi.fn(),
}))

// The candidate-proposer enqueue runs only on the success path; the
// extraction-error tests below never reach it. Stub so the import
// resolves and assert non-invocation in each test.
const proposerState = vi.hoisted(() => ({
  enqueueProposerForReferenceDoc: vi.fn(),
}))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: proposerState.enqueueProposerForReferenceDoc,
}))

// ── Extractor mock — preserves the real error classes (so the
// route's `instanceof` checks still match) but replaces `extractText`
// with a per-test mock. `importActual` lets us re-export the real
// error constructors; only the dispatcher itself is intercepted. ──

const extractorState = vi.hoisted(() => ({
  extractText: vi.fn(),
}))
vi.mock('@server/infrastructure/textExtraction/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/textExtraction/index.js')
  >('@server/infrastructure/textExtraction/index.js')
  return {
    ...actual,
    extractText: extractorState.extractText,
  }
})

const applicationsRouter = (
  await import('@server/routes/applications.js')
).default

// ── Harness ────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  extractorState.extractText.mockReset()
  applicationState.pushReferenceDoc.mockReset()
  proposerState.enqueueProposerForReferenceDoc.mockReset()

  const app: Express = express()
  app.use(express.json())
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      const wid = req.params.wid
      ;(req as Request & { workspaceId?: string }).workspaceId =
        typeof wid === 'string' ? wid : Array.isArray(wid) ? wid[0] : undefined
      next()
    },
    applicationsRouter,
  )

  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

/** Builds a multipart/form-data body uploading a single 'file' part —
 * a placeholder buffer (the extractor is mocked, so byte content
 * doesn't matter; only the filename + MIME multer surfaces does). */
async function postPdf(opts: {
  baseUrl: string
  filename: string
  mimeType: string
}): Promise<Response> {
  const form = new FormData()
  // Tiny buffer; multer accepts any non-empty body. The extractor
  // mock decides what happens next.
  form.append(
    'file',
    new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: opts.mimeType }),
    opts.filename,
  )
  return fetch(`${opts.baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs`, {
    method: 'POST',
    body: form,
  })
}

describe('POST /reference-docs — PDF-specific error mapping', () => {
  it('returns 400 with the error code + message when extraction throws EncryptedPdfError', async () => {
    const { EncryptedPdfError } = await import('@server/infrastructure/textExtraction/index.js')
    extractorState.extractText.mockRejectedValueOnce(new EncryptedPdfError('locked.pdf'))

    const res = await postPdf({ baseUrl, filename: 'locked.pdf', mimeType: 'application/pdf' })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('encrypted-pdf')
    // The "remove the password" hint is the user-actionable part of the
    // surface — pin its presence so a future message rewording can't
    // silently drop it.
    expect(body.message).toMatch(/remove the password/i)
    expect(body.message).toContain('locked.pdf')
    // The repo + proposer must NOT have been touched on the error path.
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('returns 400 with the error code + message when extraction throws PdfTooManyPagesError', async () => {
    const { PdfTooManyPagesError } = await import('@server/infrastructure/textExtraction/index.js')
    extractorState.extractText.mockRejectedValueOnce(
      new PdfTooManyPagesError('huge.pdf', 73, 50),
    )

    const res = await postPdf({ baseUrl, filename: 'huge.pdf', mimeType: 'application/pdf' })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('pdf-too-many-pages')
    // Both numbers surface — the user needs to see WHAT the cap is and
    // by HOW MUCH they exceeded it.
    expect(body.message).toContain('73')
    expect(body.message).toContain('50')
    expect(body.message).toContain('huge.pdf')
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('returns 500 for unexpected extractor failures (not a structured user-facing error)', async () => {
    // Defensive: pdfjs can throw on truly malformed PDFs in ways the
    // extractor doesn't translate to a structured error class. The
    // route must NOT surface those as 400 — they belong on the 500
    // branch. Pinning this ensures a future addition of another
    // structured class doesn't accidentally collapse all errors to
    // the user-facing 400 surface.
    extractorState.extractText.mockRejectedValueOnce(new Error('pdfjs internal blew up'))

    const res = await postPdf({ baseUrl, filename: 'corrupt.pdf', mimeType: 'application/pdf' })

    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('Extraction failed')
    expect(body.message).toContain('pdfjs internal blew up')
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })
})

describe('POST /reference-docs — spreadsheet error mapping', () => {
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

  it('returns 400 with the error code + message when extraction throws EncryptedSpreadsheetError', async () => {
    const { EncryptedSpreadsheetError } = await import('@server/infrastructure/textExtraction/index.js')
    extractorState.extractText.mockRejectedValueOnce(new EncryptedSpreadsheetError('locked.xlsx'))

    const res = await postPdf({ baseUrl, filename: 'locked.xlsx', mimeType: XLSX })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('encrypted-spreadsheet')
    expect(body.message).toBe(
      '"locked.xlsx" is password-protected or saved in the older .xls format. ' +
        'Remove the password, or save it as .xlsx, and upload it again.',
    )
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('returns 400 with the error code + message when extraction throws SpreadsheetTooLargeError', async () => {
    const { SpreadsheetTooLargeError } = await import('@server/infrastructure/textExtraction/index.js')
    extractorState.extractText.mockRejectedValueOnce(new SpreadsheetTooLargeError('huge.xlsx', { rows: 10_001 }))

    const res = await postPdf({ baseUrl, filename: 'huge.xlsx', mimeType: XLSX })

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('spreadsheet-too-large')
    expect(body.message).toContain('"huge.xlsx" has 10,001 filled rows')
    expect(body.message).toContain('10,000-row limit')
    expect(applicationState.pushReferenceDoc).not.toHaveBeenCalled()
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })
})

describe('POST /reference-docs — success reply', () => {
  it('says the new document counts as reference, set by nobody, the same as the next app read', async () => {
    extractorState.extractText.mockResolvedValueOnce({ text: 'A user can reset a password.', extractorVersion: 'test-1' })
    applicationState.pushReferenceDoc.mockResolvedValueOnce({ kind: 'ok', app: {} })

    const res = await postPdf({ baseUrl, filename: 'story.pdf', mimeType: 'application/pdf' })

    expect(res.status).toBe(201)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      filename: 'story.pdf',
      extractionStatus: 'pending',
      effectiveKind: 'reference',
      kindSource: 'none',
    })
    // The reply carries the document's details, never its text.
    expect(body.text).toBeUndefined()
    expect(proposerState.enqueueProposerForReferenceDoc).toHaveBeenCalledTimes(1)
  })
})
