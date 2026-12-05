/**
 * `POST /api/test-cases/:id/retry` route — re-check a
 * sign-in-blocked test and clear or refresh it.
 *
 * The route composes already-tested pieces (the credential env, the
 * sign-in preflight, `canRetrySignInBlock`); this suite pins the
 * orchestration only this route owns:
 *   - gating: only a retryable (sign-in) block is acted on; anything else
 *     is a 409 with no write;
 *   - pass → `clearBlock`; still-failing → `markBlocked(_, reason, 'sign-in')`;
 *   - not-found / cross-workspace → 404.
 *
 * Every router dependency is mocked so importing it pulls no real Mongoose
 * models in (mirrors testCases.restore's mock-the-import-surface pattern).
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
  syncDeleted: vi.fn<(...a: unknown[]) => Promise<string[]>>(async () => []),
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
    syncDeletedPrerequisiteBlocks: (...a: unknown[]) => hoisted.syncDeleted(...a),
    syncCanonicalById: vi.fn(),
  },
}))
// The route runs the shared sign-in check; its own loading of logins and
// sign-in steps is tested with the check itself.
vi.mock('@server/application/fixtures/signInPreflight.js', () => ({
  canRetrySignInBlock: (...a: unknown[]) => hoisted.canRetry(...a),
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  findSignInBlocksForTests: async (...a: unknown[]) => hoisted.findBlocks(...a),
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseOrId: vi.fn(), listByWorkspaceLean: vi.fn(), findByTestCaseOrIdLean: vi.fn(),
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
  vi.resetModules()
  await startServer()
})
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

const blocked = { _id: 'tc1', workspaceId: 'ws-1', variantId: 'v1', status: 'blocked', blockedKind: 'sign-in', blockedReason: 'x' }

describe('POST /api/test-cases/:id/retry', () => {
  it('404 when the test case is not found', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/tcX/retry`, { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('404 when the test case is in another workspace', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...blocked, workspaceId: 'ws-other' })
    const res = await fetch(`${url}/tc1/retry`, { method: 'POST' })
    expect(res.status).toBe(404)
  })

  it('409 and no write when the block is not retryable', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...blocked, blockedKind: 'generation' })
    hoisted.canRetry.mockReturnValueOnce(false)
    const res = await fetch(`${url}/tc1/retry`, { method: 'POST' })
    expect(res.status).toBe(409)
    expect(hoisted.clearBlock).not.toHaveBeenCalled()
    expect(hoisted.markBlocked).not.toHaveBeenCalled()
  })

  it('clears the block when the sign-in now passes', async () => {
    hoisted.findById.mockResolvedValueOnce(blocked).mockResolvedValueOnce({ ...blocked, status: 'planned' })
    hoisted.canRetry.mockReturnValueOnce(true).mockReturnValueOnce(false)
    hoisted.findBlocks.mockReturnValueOnce([]) // preflight passes
    const res = await fetch(`${url}/tc1/retry`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(hoisted.clearBlock).toHaveBeenCalledWith('tc1')
    expect(hoisted.markBlocked).not.toHaveBeenCalled()
    // A test a deleted prerequisite test cut off is blocked for that
    // instead (ADR 0041), checked right after the clear.
    expect(hoisted.syncDeleted).toHaveBeenCalledWith(blocked.variantId, ['tc1'])
    expect(hoisted.syncDeleted.mock.invocationCallOrder[0]).toBeGreaterThan(hoisted.clearBlock.mock.invocationCallOrder[0])
    // No prepared logins are passed, so the check loads the current ones.
    expect(hoisted.findBlocks).toHaveBeenCalledWith(blocked.variantId, [blocked])
    const body = await res.json() as { canRetrySignInBlock: boolean }
    expect(body.canRetrySignInBlock).toBe(false)
  })

  it('refreshes the reason (sign-in) when it still fails', async () => {
    hoisted.findById.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked)
    hoisted.canRetry.mockReturnValueOnce(true).mockReturnValueOnce(true)
    hoisted.findBlocks.mockReturnValueOnce([{ testCaseId: 'tc1', testCaseName: 'T', reason: 'still no sign-in details' }])
    const res = await fetch(`${url}/tc1/retry`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(hoisted.markBlocked).toHaveBeenCalledWith('tc1', 'still no sign-in details', 'sign-in')
    expect(hoisted.clearBlock).not.toHaveBeenCalled()
  })
})
