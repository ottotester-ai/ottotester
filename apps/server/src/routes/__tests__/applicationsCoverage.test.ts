/**
 * Tests for `GET /api/workspaces/:workspaceId/applications/:id/coverage?variantId=...`,
 * the one coverage route.
 *
 * (The router is mounted under the workspace-scoped base in production;
 * the harness below mounts it at `/api/applications` directly since the
 * auth stub injects `req.workspaceId`. `variantId` is a required query
 * param, not a path segment — see the route's contract note.)
 *
 * Pins the route wiring: workspace + variant tenancy defense, query
 * param validation, status mapping, and that the compute is called
 * with the params resolved from the URL.
 *
 * Compute itself is mocked here — its semantics are covered by
 * `application/testReporting/coverage/__tests__/variantCoverage.test.ts` and
 * the calculations it composes. This file exercises only the HTTP wrapping.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
    next()
  }
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

// ── Repo + service stubs ──────────────────────────────────────────────

const state = vi.hoisted(() => ({
  findApp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findVariant: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCoverage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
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
}))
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

const applicationsRouter = (await import('@server/routes/applications.js')).default

// ── Harness ───────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer> | null = null
let baseUrl = ''

beforeEach(async () => {
  state.findApp.mockReset()
  state.findVariant.mockReset()
  state.getCoverage.mockReset()

  const app: Express = express()
  app.use(express.json())
  app.use('/api/applications', applicationsRouter)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}/api/applications`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
  }
})

// ── Tests ─────────────────────────────────────────────────────────────

describe('GET /:id/coverage', () => {
  it('200 — returns the compute result when app + variant exist', async () => {
    state.findApp.mockResolvedValue({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' })
    state.findVariant.mockResolvedValue({ _id: 'var-1', applicationId: 'app-1', workspaceId: 'ws-1' })
    const issues = (dimension: string) => ({
      applicationId: 'app-1', variantId: 'var-1', dimension, total: 0, coveredCount: 0, coveredPct: 0, byIssue: [],
    })
    const payload = {
      applicationId: 'app-1',
      variantId: 'var-1',
      requirements: issues('requirement'),
      defects: issues('defect'),
      proposedTests: { total: 2, scripted: 1, passing: 0, scriptedPct: 50, passingPct: 0 },
    }
    state.getCoverage.mockResolvedValue(payload)

    const res = await fetch(`${baseUrl}/app-1/coverage?variantId=var-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(payload)
    expect(state.getCoverage).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
    })
  })

  it('400 — when variantId query parameter is missing', async () => {
    const res = await fetch(`${baseUrl}/app-1/coverage`)
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/variantId/)
    expect(state.findApp).not.toHaveBeenCalled()
  })

  it('404 — when the application does not exist in the caller workspace', async () => {
    state.findApp.mockResolvedValue(null)
    const res = await fetch(`${baseUrl}/app-MISSING/coverage?variantId=var-1`)
    expect(res.status).toBe(404)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/Application not found/)
    expect(state.getCoverage).not.toHaveBeenCalled()
  })

  it('404 — when the variant exists but belongs to a different application', async () => {
    state.findApp.mockResolvedValue({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' })
    state.findVariant.mockResolvedValue({ _id: 'var-1', applicationId: 'app-OTHER', workspaceId: 'ws-1' })
    const res = await fetch(`${baseUrl}/app-1/coverage?variantId=var-1`)
    expect(res.status).toBe(404)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/Variant not found/)
    expect(state.getCoverage).not.toHaveBeenCalled()
  })

  it('404 — when the variant does not exist at all', async () => {
    state.findApp.mockResolvedValue({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' })
    state.findVariant.mockResolvedValue(null)
    const res = await fetch(`${baseUrl}/app-1/coverage?variantId=var-1`)
    expect(res.status).toBe(404)
    expect(state.getCoverage).not.toHaveBeenCalled()
  })

  it('500 — when the compute throws (e.g. Mongo failure)', async () => {
    state.findApp.mockResolvedValue({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' })
    state.findVariant.mockResolvedValue({ _id: 'var-1', applicationId: 'app-1', workspaceId: 'ws-1' })
    state.getCoverage.mockRejectedValue(new Error('Mongo down'))
    const res = await fetch(`${baseUrl}/app-1/coverage?variantId=var-1`)
    expect(res.status).toBe(500)
    const body = await res.json() as { error: string; message?: string }
    expect(body.error).toMatch(/Failed to work out test coverage/)
  })
})

describe('the coverage routes it replaced', () => {
  it.each(['candidate-coverage', 'issue-coverage'])('404 — /:id/%s no longer exists', async (path) => {
    const res = await fetch(`${baseUrl}/app-1/${path}?variantId=var-1`)
    expect(res.status).toBe(404)
    expect(state.getCoverage).not.toHaveBeenCalled()
  })
})
