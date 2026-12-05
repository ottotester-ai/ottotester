/**
 * `PUT /api/test-cases/:id`, a person's save from the test editor. The
 * route hands the Test Case fields to `testCaseRepo.applyEdit` and says
 * whether script text came with the save: a save with it is a hand edit of
 * the script, which keeps the test written; a save without it is a step
 * edit, which the repository turns into a request for a new script.
 *
 * Every router dependency is mocked, as in testCases.retry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findById: vi.fn<(...a: unknown[]) => unknown>(),
  clearBlock: vi.fn<(...a: unknown[]) => Promise<void>>(),
  markBlocked: vi.fn<(...a: unknown[]) => Promise<void>>(),
  canRetry: vi.fn<(...a: unknown[]) => boolean>(),
  findBlocks: vi.fn<(...a: unknown[]) => unknown[]>(),
  resolveSetup: vi.fn<(...a: unknown[]) => Promise<Set<string>>>(),
  applyEdit: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  findScript: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}))

// The copy-between-variants routes in this file are tested in
// testCaseCopy.integration.test.ts; here they stay out of the way.
vi.mock('@server/application/testCopy/importTests.js', () => ({
  importLimits: () => ({ maxPackedBytes: 1024, maxUnpackedBytes: 1024 }),
  openImport: vi.fn(),
  ExportTooLargeError: class ExportTooLargeError extends Error {},
  NotAnExportError: class NotAnExportError extends Error {},
  NotATestsExportError: class NotATestsExportError extends Error {},
  WrongPassphraseError: class WrongPassphraseError extends Error {},
}))
vi.mock('@server/application/testCopy/copyTests.js', () => {
  class Refusal extends Error {}
  return {
    copiesForHistory: vi.fn(async () => new Map()),
    previewCopy: vi.fn(), copyTests: vi.fn(), undoCopy: vi.fn(),
    CopyBlockedError: Refusal, HistoryNotSavedError: Refusal, CopyRolledBackError: Refusal,
    CopyNotUndoableError: Refusal, CopyUndoInterruptedError: Refusal, CopyTooLargeError: Refusal,
  }
})
vi.mock('@server/domain/variants/variantRepository.js', () => ({}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({}))
vi.mock('@server/infrastructure/audit/index.js', () => ({ auditedAction: vi.fn(), AUDIT_ACTIONS: {}, AUDIT_TARGET_TYPES: {} }))
vi.mock('../../db/models/index.js', () => ({
  TestCase: { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
  Application: { findById: () => ({ select: () => ({ lean: async () => null }) }) },
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findById: (...a: unknown[]) => hoisted.findById(...a),
    clearBlock: (...a: unknown[]) => hoisted.clearBlock(...a),
    markBlocked: (...a: unknown[]) => hoisted.markBlocked(...a),
    syncCanonicalById: vi.fn(),
    applyEdit: (...a: unknown[]) => hoisted.applyEdit(...a),
  },
}))
vi.mock('@server/application/fixtures/signInPreflight.js', () => ({
  canRetrySignInBlock: (...a: unknown[]) => hoisted.canRetry(...a),
  findSignInPreflightBlocks: (...a: unknown[]) => hoisted.findBlocks(...a),
  resolveSignInSetupRoles: (...a: unknown[]) => hoisted.resolveSetup(...a),
}))
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({ getCredentials: vi.fn(async () => []) }))
vi.mock('@server/application/fixtures/runtime.js', () => ({ composeCredentialEnv: vi.fn(() => ({})), applyFixtureLoginUrls: vi.fn() }))
vi.mock('@server/application/fixtures/service.js', () => ({ getFixturePlans: vi.fn(async () => []) }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseOrId: (...a: unknown[]) => hoisted.findScript(...a), findScriptCodeByTestCaseId: vi.fn(async () => ({ scriptCode: 'old()' })),
  listByWorkspaceLean: vi.fn(), findByTestCaseOrIdLean: vi.fn(),
  deleteByVariant: vi.fn(), deleteByTestCaseId: vi.fn(),
}))
vi.mock('@server/infrastructure/git/historyRead.js', () => ({ listHistoryForTestCase: vi.fn(), readRevisionForTestCase: vi.fn() }))
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/testCases.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/test-cases', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-cases`
}

beforeEach(async () => {
  Object.values(hoisted).forEach((fn) => fn.mockReset())
  hoisted.resolveSetup.mockResolvedValue(new Set<string>())
  vi.resetModules()
  await startServer()
})
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

const written = { _id: 'tc1', workspaceId: 'ws-1', variantId: 'v1', status: 'scripted' }
const put = (body: unknown) => fetch(`${url}/tc1`, {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

describe('PUT /api/test-cases/:id', () => {
  it('passes a step-only save to the repository as a step edit', async () => {
    hoisted.findById.mockResolvedValue(written)
    hoisted.applyEdit.mockResolvedValue({ rewriteScript: true })
    const steps = [{ perform: 'Click Preview', expect: [] }]
    expect((await put({ name: 'Open', mcpSteps: steps })).status).toBe(200)
    expect(hoisted.applyEdit).toHaveBeenCalledWith('tc1', 'ws-1', { name: 'Open', description: undefined, mcpSteps: steps }, { scriptSent: false })
    expect(hoisted.findScript).not.toHaveBeenCalled()
  })

  it('says the script was sent when the save edits the script too, and saves the script', async () => {
    hoisted.findById.mockResolvedValue(written)
    hoisted.applyEdit.mockResolvedValue({ rewriteScript: false })
    const script = { scriptCode: 'old()', save: vi.fn(async () => undefined) }
    hoisted.findScript.mockResolvedValue(script)
    expect((await put({ mcpSteps: [], scriptCode: 'new()' })).status).toBe(200)
    expect(hoisted.applyEdit.mock.calls[0]![3]).toEqual({ scriptSent: true })
    expect(script.scriptCode).toBe('new()')
    expect(script.save).toHaveBeenCalled()
  })

  it('404s for a test in another workspace, saving nothing', async () => {
    hoisted.findById.mockResolvedValue({ ...written, workspaceId: 'ws-2' })
    expect((await put({ name: 'x' })).status).toBe(404)
    expect(hoisted.applyEdit).not.toHaveBeenCalled()
  })
})
