/**
 * Tests for the two locked downloads: Export Tests
 * (`POST /api/workspaces/:workspaceId/applications/:id/variants/:variantId/tests.zip`)
 * and the application download (`POST .../applications/:id/repo.zip`).
 *
 * Pins the HTTP wrapping: the passphrase from the body, the rights they ask
 * for, the variant ownership check, the refusals and their messages, the
 * audit row, the file name, and that the archive builder is asked for
 * exactly that variant. What goes into the zip is covered by
 * `repoArchive.test.ts` against a real git repo.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
// Records the permission each route asks for, and refuses the one named
// in `denied` the way the real gate does.

const perms = vi.hoisted(() => ({ denied: null as string | null }))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const gate = (perm?: string) => (req: Request, res: Response, next: NextFunction) => {
    if (perm && perm === perms.denied) return res.status(403).json({ error: 'Forbidden' })
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
    next()
  }
  return { requirePermission: gate, requireWorkspacePermission: gate }
})

// ── Repo + service stubs ──────────────────────────────────────────────

const state = vi.hoisted(() => ({
  findApp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findVariant: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCoverage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  createArchive: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => state.findApp(...args),
  create: vi.fn(),
  listByWorkspace: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
}))

vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => state.findVariant(...args),
  listByApp: vi.fn(),
  countByApp: vi.fn(),
}))

vi.mock('@server/application/testReporting/coverage/index.js', () => ({
  getVariantCoverage: (...args: unknown[]) => state.getCoverage(...args),
}))

// Modules the router transitively imports — stub them so the import
// succeeds without firing real work.
vi.mock('@server/application/capacity/planCapacity.js', () => ({
  requirePlanCapacity: vi.fn().mockResolvedValue(undefined),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
  resolveSlug: vi.fn().mockResolvedValue('org-app'),
}))
vi.mock('@server/infrastructure/git/repoArchive.js', () => {
  class RepoNotReadyError extends Error {}
  class NothingToExportError extends Error {}
  class ExportReadError extends Error {}
  return {
    RepoNotReadyError,
    NothingToExportError,
    ExportReadError,
    MIN_PASSPHRASE_LENGTH: 12,
    createRepoArchive: (...args: unknown[]) => state.createArchive(...args),
  }
})
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProvider: vi.fn(),
}))
vi.mock('@server/infrastructure/textExtraction/index.js', () => ({
  extractText: vi.fn(),
  UnsupportedFormatError: class UnsupportedFormatError extends Error {},
  EmptyExtractionError: class EmptyExtractionError extends Error {},
  EncryptedPdfError: class EncryptedPdfError extends Error {},
  PdfTooManyPagesError: class PdfTooManyPagesError extends Error {},
}))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: vi.fn(),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: vi.fn(),
  listForApplication: vi.fn(),
  countForApplication: vi.fn(),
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
vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: { find: vi.fn(() => ({ select: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) })) },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByIds: vi.fn().mockResolvedValue([]),
  findScriptCodeByTestCaseId: vi.fn(),
}))
vi.mock('@server/domain/slack/routingRules/index.js', () => ({}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({}))
vi.mock('@server/domain/ci/integrations/index.js', () => ({}))
vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({}))
vi.mock('@server/infrastructure/github/index.js', () => ({
  isGitHubAppConfigured: vi.fn(),
  getInstallation: vi.fn(),
}))
vi.mock('@server/application/notifications/workspaceSlackChannels.js', () => ({
  listWorkspaceSlackChannels: vi.fn(),
}))

// Records each audited action with its outcome, as the real helper does:
// once the work settles. The passphrase must never be in one.
const audits = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))
vi.mock('@server/infrastructure/audit/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/audit/index.js')>()),
  auditedAction: async (ctx: Record<string, unknown>, fn: () => Promise<unknown>) => {
    try {
      const result = await fn()
      audits.rows.push({ ...ctx, result: 'success' })
      return result
    } catch (err) {
      audits.rows.push({ ...ctx, result: 'failure', failureReason: err instanceof Error ? err.message : String(err) })
      throw err
    }
  },
}))

const applicationsRouter = (await import('@server/routes/applications.js')).default
const { NothingToExportError, RepoNotReadyError } = await import('@server/infrastructure/git/repoArchive.js')

// ── Harness ───────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer> | null = null
let baseUrl = ''

/** A stand-in for the locked zip: a stream of the given bytes. */
function fakeArchive(content: string) {
  return Readable.from([Buffer.from(content)])
}

/** A zip that sends a first part, then fails, as a git read can partway. */
function archiveThatFails() {
  let sent = false
  return new Readable({
    read() {
      if (!sent) {
        sent = true
        this.push(Buffer.from('PART'))
      } else {
        this.destroy(new Error('git read failed'))
      }
    },
  })
}

beforeEach(async () => {
  perms.denied = null
  state.findApp.mockReset()
  state.findVariant.mockReset()
  state.createArchive.mockReset()
  audits.rows.length = 0

  const app: Express = express()
  app.use(express.json())
  app.use('/api/applications', applicationsRouter)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/applications`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
  }
})

const APP = { _id: 'app-1', name: 'App', workspaceId: 'ws-1' }

const PASSPHRASE = 'correct horse battery staple'
const VARIANT = { _id: 'var-1', name: 'Staging', applicationId: 'app-1', workspaceId: 'ws-1', baseUrl: 'https://staging.example.com' }

/** POST a download with a JSON body. */
function post(path: string, body: unknown = { passphrase: PASSPHRASE }) {
  return fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

describe('POST /:id/variants/:variantId/tests.zip (Export Tests)', () => {
  it('streams the locked zip built for exactly that variant, named for the app and variant, and audits it', async () => {
    state.findApp.mockResolvedValue(APP)
    state.findVariant.mockResolvedValue(VARIANT)
    state.createArchive.mockResolvedValue(fakeArchive('ZIPBYTES'))

    const res = await post('/app-1/variants/var-1/tests.zip')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="app-staging-tests.zip"')
    expect(await res.text()).toBe('ZIPBYTES')
    expect(state.createArchive).toHaveBeenCalledWith(APP, {
      variantId: 'var-1',
      orgId: 'org-1',
      passphrase: PASSPHRASE,
      manifest: {
        application: { id: 'app-1', name: 'App' },
        variant: { id: 'var-1', name: 'Staging', address: 'https://staging.example.com' },
        exportedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        ottotesterVersion: expect.any(String),
      },
    })
    await vi.waitFor(() => expect(audits.rows).toEqual([{
      action: 'testCases.exported',
      actorUserId: 'u-1',
      actorOrgId: 'org-1',
      targetType: 'variant',
      targetId: 'var-1',
      meta: { applicationId: 'app-1', variantId: 'var-1', kind: 'variant' },
      result: 'success',
    }]))
    expect(JSON.stringify(audits.rows)).not.toContain(PASSPHRASE)
  })

  it('audits a zip that fails partway as a failed export, and cuts the download off', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      state.findApp.mockResolvedValue(APP)
      state.findVariant.mockResolvedValue(VARIANT)
      state.createArchive.mockResolvedValue(archiveThatFails())

      const body = await post('/app-1/variants/var-1/tests.zip').then((res) => res.text()).catch(() => 'cut off')
      expect(body).not.toBe('PART')
      await vi.waitFor(() => expect(audits.rows).toEqual([
        expect.objectContaining({ action: 'testCases.exported', targetId: 'var-1', result: 'failure', failureReason: 'git read failed' }),
      ]))
      expect(errors.mock.calls.map((c) => [c[0], c[1]])).toContainEqual(['%s zip stream error:', 'POST /applications/app-1/variants/var-1/tests.zip'])
    } finally {
      errors.mockRestore()
    }
  })

  it.each([
    ['no passphrase', {}],
    ['a passphrase shorter than 12 characters', { passphrase: 'short pass' }],
    ['a passphrase that is not text', { passphrase: 123456789012345 }],
  ])('refuses %s, before reading anything', async (_label, body) => {
    const res = await post('/app-1/variants/var-1/tests.zip', body)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { message: string }).message).toBe('Use a passphrase of at least 12 characters.')
    expect(state.findApp).not.toHaveBeenCalled()
    expect(state.createArchive).not.toHaveBeenCalled()
  })

  it('404 when the variant belongs to a different application', async () => {
    state.findApp.mockResolvedValue(APP)
    state.findVariant.mockResolvedValue({ ...VARIANT, applicationId: 'app-OTHER' })

    const res = await post('/app-1/variants/var-1/tests.zip')
    expect(res.status).toBe(404)
    expect(state.createArchive).not.toHaveBeenCalled()
  })

  it('404 when the variant id is not a valid id', async () => {
    state.findApp.mockResolvedValue(APP)
    state.findVariant.mockRejectedValue(new Error('Cast to ObjectId failed'))

    const res = await post('/app-1/variants/not-an-id/tests.zip')
    expect(res.status).toBe(404)
    expect(state.createArchive).not.toHaveBeenCalled()
  })

  it.each([
    ['nothing in the repo for this variant', () => new NothingToExportError('org-app', 'var-1')],
    ['no repo for the application yet', () => new RepoNotReadyError('no repo')],
  ])('409 with a reason when there is %s', async (_label, makeErr) => {
    state.findApp.mockResolvedValue(APP)
    state.findVariant.mockResolvedValue(VARIANT)
    state.createArchive.mockRejectedValue(makeErr())

    const res = await post('/app-1/variants/var-1/tests.zip')
    expect(res.status).toBe(409)
    const body = await res.json() as { message: string }
    expect(body.message).toBe('This variant has no tests to export yet. Add or generate a test first.')
  })

  it('refuses with its own plain reason when something the export holds cannot be read', async () => {
    const { ExportReadError } = await import('@server/infrastructure/git/repoArchive.js')
    const reason = "The login for Shopper on Staging can't be read, so its password can't be exported. Save it again on the Credentials tab, then export."
    state.findApp.mockResolvedValue(APP)
    state.findVariant.mockResolvedValue(VARIANT)
    state.createArchive.mockRejectedValue(new ExportReadError(reason))

    const res = await post('/app-1/variants/var-1/tests.zip')
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toBe(reason)
  })

  it.each(['testData.write', 'credentials.readPlaintext'])(
    'is refused for a person without %s, as a Reviewer is, on both downloads',
    async (permission) => {
      perms.denied = permission
      state.findApp.mockResolvedValue(APP)

      expect((await post('/app-1/variants/var-1/tests.zip')).status).toBe(403)
      expect((await post('/app-1/repo.zip')).status).toBe(403)
      expect(state.createArchive).not.toHaveBeenCalled()
    },
  )

  it('is no longer offered as a GET, which would put a passphrase in the address', async () => {
    const res = await fetch(`${baseUrl}/app-1/variants/var-1/tests.zip`)
    expect(res.status).toBe(404)
  })
})

describe('POST /:id/repo.zip (the application download)', () => {
  it('streams the locked zip of the whole application and audits it against the application', async () => {
    state.findApp.mockResolvedValue(APP)
    state.createArchive.mockResolvedValue(fakeArchive('APPZIP'))

    const res = await post('/app-1/repo.zip')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="org-app-repo.zip"')
    expect(await res.text()).toBe('APPZIP')
    expect(state.createArchive).toHaveBeenCalledWith(APP, expect.objectContaining({ passphrase: PASSPHRASE, orgId: 'org-1' }))
    expect(state.createArchive.mock.calls[0][1]).not.toHaveProperty('variantId')
    await vi.waitFor(() => expect(audits.rows).toEqual([
      expect.objectContaining({ targetType: 'application', targetId: 'app-1', meta: { applicationId: 'app-1', kind: 'application' }, result: 'success' }),
    ]))
  })

  it('audits a zip that fails partway as a failed export', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      state.findApp.mockResolvedValue(APP)
      state.createArchive.mockResolvedValue(archiveThatFails())

      await post('/app-1/repo.zip').then((res) => res.text()).catch(() => 'cut off')
      await vi.waitFor(() => expect(audits.rows).toEqual([
        expect.objectContaining({ targetType: 'application', result: 'failure', failureReason: 'git read failed' }),
      ]))
    } finally {
      errors.mockRestore()
    }
  })

  it('refuses a passphrase shorter than 12 characters', async () => {
    const res = await post('/app-1/repo.zip', { passphrase: 'short' })
    expect(res.status).toBe(400)
    expect(state.createArchive).not.toHaveBeenCalled()
  })
})
