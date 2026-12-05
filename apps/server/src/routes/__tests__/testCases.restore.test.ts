/**
 * `POST /api/test-cases/:id/restore/:sha` route — covers the script-
 * restore flow added in the version-history follow-up PR.
 *
 * The endpoint composes already-tested helpers (readRevisionForTestCase,
 * syncCanonicalById, buildUserCommit), so this suite focuses on the
 * orchestration behaviors that ONLY this route owns:
 *
 *   - happy path: TestScript.scriptCode is replaced with the revision's
 *     content, save() is called, and syncCanonicalById fires with the
 *     real-user CommitAuthor + the supplied message
 *   - validation rejects requests missing a commit message
 *   - revision lookups that 404 (unknown sha, missing spec at that sha)
 *     propagate as 404 to the client
 *   - cross-workspace access is blocked
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// Explicit generic signatures keep vitest 4's stricter mock typing
// (default Procedure = `(...args: never[]) => unknown`) from rejecting
// the spread-of-unknown wrapper pattern used below.
const hoisted = vi.hoisted(() => ({
  findById: vi.fn<(...args: unknown[]) => unknown>(),
  applicationFindById: vi.fn<(...args: unknown[]) => unknown>(),
  readRevision: vi.fn<(...args: unknown[]) => unknown>(),
  findByTestCaseOrId: vi.fn<(...args: unknown[]) => unknown>(),
  syncCanonical: vi.fn<(...args: unknown[]) => Promise<void>>(),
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
  TestCase: {
    findOne: () => ({ select: () => ({ lean: async () => null }) }),
  },
  Application: {
    findById: (...args: unknown[]) => {
      const exec = hoisted.applicationFindById(...args)
      const chain = {
        select: () => chain,
        lean: () => exec,
      }
      return chain
    },
  },
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findById: (...args: unknown[]) => hoisted.findById(...args),
    syncCanonicalById: (...args: unknown[]) => hoisted.syncCanonical(...args),
  },
}))

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByTestCaseOrId: (...args: unknown[]) => hoisted.findByTestCaseOrId(...args),
  // Symbols required by the route's import surface — unused here.
  listByWorkspaceLean: vi.fn(),
  findByTestCaseOrIdLean: vi.fn(),
  deleteByVariant: vi.fn(),
  deleteByTestCaseId: vi.fn(),
}))

vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  clearTestCaseIdsByScope: vi.fn(),
}))

vi.mock('@server/infrastructure/git/historyRead.js', () => ({
  readRevisionForTestCase: (...args: unknown[]) => hoisted.readRevision(...args),
}))

// The `POST /:id/retry` route added credentialsRepository + the
// fixtures sign-in helpers to this router's import surface. Mock them so
// importing the router here does not pull the real Mongoose models in (this
// suite exercises only the restore route). Symbols mirror the router's imports.
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({
  getCredentials: vi.fn(async () => []),
}))
vi.mock('@server/application/fixtures/runtime.js', () => ({
  composeCredentialEnv: vi.fn(() => ({})),
  applyFixtureLoginUrls: vi.fn(),
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  getFixturePlans: vi.fn(async () => []),
}))
vi.mock('@server/application/fixtures/signInPreflight.js', () => ({
  resolveSignInSetupRoles: vi.fn(async () => new Set<string>()),
  findSignInPreflightBlocks: vi.fn(() => []),
  canRetrySignInBlock: vi.fn(() => false),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'u1', email: 'alice@example.com', name: 'Alice',
    }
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
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/test-cases`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.findById.mockReset()
  hoisted.applicationFindById.mockReset()
  hoisted.readRevision.mockReset()
  hoisted.findByTestCaseOrId.mockReset()
  hoisted.syncCanonical.mockReset().mockImplementation(async () => {})
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

function seedTc(): void {
  hoisted.findById.mockResolvedValueOnce({
    _id: 'tc-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'v-1',
    name: 'Login flow',
  })
  hoisted.applicationFindById.mockResolvedValueOnce({
    _id: 'app-1', name: 'Demo', workspaceId: 'ws-1',
  })
}

describe('POST /api/test-cases/:id/restore/:sha', () => {
  it('replaces script content and syncs canonical with the supplied user identity + message', async () => {
    seedTc()
    hoisted.readRevision.mockResolvedValueOnce({
      sha: 'a3f1c8d0000000000000000000000000000000bb',
      scriptCode: "export const restored = 'v2'\n",
      yamlContent: 'name: Login flow\n',
    })
    const save = vi.fn(async () => {})
    const scriptDoc = {
      _id: 's-1', testCaseId: 'tc-1', workspaceId: 'ws-1',
      scriptCode: 'export const current = 1\n',
      save, toObject: () => ({ _id: 's-1', testCaseId: 'tc-1', scriptCode: scriptDoc.scriptCode, name: 'x' }),
    }
    hoisted.findByTestCaseOrId.mockResolvedValueOnce(scriptDoc)

    const res = await fetch(`${url}/tc-1/restore/a3f1c8d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore: healer pass from a3f1c8d' }),
    })

    expect(res.status).toBe(200)
    expect(scriptDoc.scriptCode).toBe("export const restored = 'v2'\n")
    expect(save).toHaveBeenCalled()
    expect(hoisted.syncCanonical).toHaveBeenCalledTimes(1)
    const [tcId, reason, commit] = hoisted.syncCanonical.mock.calls[0] as [
      string,
      string,
      { author: unknown; message: string },
    ]
    expect(tcId).toBe('tc-1')
    expect(reason).toMatch(/^restore from a3f1c8d$/)
    expect(commit.message).toBe('restore: healer pass from a3f1c8d')
    expect(commit.author).toEqual({
      kind: 'user', name: 'Alice', email: 'alice@example.com', userId: 'u1',
    })
  })

  it('rejects when commitMessage is missing', async () => {
    const res = await fetch(`${url}/tc-1/restore/a3f1c8d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect(hoisted.syncCanonical).not.toHaveBeenCalled()
  })

  it('rejects when commitMessage is blank', async () => {
    const res = await fetch(`${url}/tc-1/restore/a3f1c8d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: '   ' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.syncCanonical).not.toHaveBeenCalled()
  })

  it('404s when the revision sha is unknown', async () => {
    seedTc()
    hoisted.readRevision.mockRejectedValueOnce(new Error('unknown sha'))
    const res = await fetch(`${url}/tc-1/restore/deadbeef`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore' }),
    })
    expect(res.status).toBe(404)
    expect(hoisted.syncCanonical).not.toHaveBeenCalled()
  })

  it('404s when the revision has no spec content (e.g. planner-era commit)', async () => {
    seedTc()
    hoisted.readRevision.mockResolvedValueOnce({
      sha: 'a3f1c8d0000000000000000000000000000000bb',
      scriptCode: null,
      yamlContent: 'name: Login flow\n',
    })
    const res = await fetch(`${url}/tc-1/restore/a3f1c8d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore' }),
    })
    expect(res.status).toBe(404)
    const body = await res.json() as { error?: string }
    expect(body.error).toMatch(/no script at this revision/)
    expect(hoisted.syncCanonical).not.toHaveBeenCalled()
  })

  it('404s when the test case is in a different workspace', async () => {
    hoisted.findById.mockResolvedValueOnce({
      _id: 'tc-other', workspaceId: 'ws-OTHER', applicationId: 'app-1', variantId: 'v-1', name: 'nope',
    })
    const res = await fetch(`${url}/tc-other/restore/a3f1c8d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitMessage: 'restore' }),
    })
    expect(res.status).toBe(404)
    expect(hoisted.readRevision).not.toHaveBeenCalled()
    expect(hoisted.syncCanonical).not.toHaveBeenCalled()
  })
})
