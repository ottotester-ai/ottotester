/**
 * `DELETE /api/hints?variantId=...` route — bulk-delete every hint
 * for a variant ("Delete Agent Memory" on the Hints page).
 *
 * This is a destructive workspace-scoped endpoint, so the route
 * behaviors that matter here are:
 *
 *   - 400 when `variantId` is missing — no work attempted, no repo
 *     call.
 *   - 404 when the supplied `variantId` is not in the caller's
 *     workspace — the cross-tenant guard. No repo call.
 *   - 200 on success, response is `{ success: true, deleted: N }`
 *     from the repo, and the repo is called with the caller's
 *     workspaceId as the scope.
 *
 * The underlying `Hint.deleteMany` is exercised by Mongo; this suite
 * mocks the repo to isolate the route's own orchestration.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// Explicit generic signatures keep vitest 4's stricter mock typing
// from rejecting the spread-of-unknown wrapper pattern, mirroring
// `testCases.restore.test.ts`.
const hoisted = vi.hoisted(() => ({
  existsByIdInWorkspace: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  deleteAllForVariant: vi.fn<(...args: unknown[]) => Promise<number>>(),
  reactivateAllForVariant: vi.fn<(...args: unknown[]) => Promise<number>>(),
}))

vi.mock('@server/domain/variants/variantRepository.js', () => ({
  existsByIdInWorkspace: (...args: unknown[]) => hoisted.existsByIdInWorkspace(...args),
}))

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  // Only the two bulk paths are exercised here; the other exports are
  // referenced by sibling routes the module imports but are never
  // called by the handlers under test.
  deleteAllForVariant: (...args: unknown[]) => hoisted.deleteAllForVariant(...args),
  reactivateAllForVariant: (...args: unknown[]) => hoisted.reactivateAllForVariant(...args),
  findActiveForVariant: vi.fn(),
  findAllForVariant: vi.fn(),
  insertHint: vi.fn(),
  supersedeHint: vi.fn(),
  reactivateHint: vi.fn(),
  deactivateHint: vi.fn(),
}))

vi.mock('@server/domain/hints/efficacy.js', () => ({
  deriveHintEfficacy: () => ({ efficacyRate: 0.5, bucket: 'unrated', adoptionRate: null }),
}))

vi.mock('@server/db/models/index.js', () => ({
  Hint: {
    exists: vi.fn(),
    updateMany: vi.fn(),
    findOneAndDelete: vi.fn(),
  },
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
  const mod = await import('@server/routes/hints.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/hints', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/hints`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.existsByIdInWorkspace.mockReset()
  hoisted.deleteAllForVariant.mockReset()
  hoisted.reactivateAllForVariant.mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('DELETE /api/hints?variantId=... — bulk delete agent memory for a variant', () => {
  it('400s when variantId is missing — no repo call', async () => {
    const res = await fetch(url, { method: 'DELETE' })
    expect(res.status).toBe(400)
    expect(hoisted.existsByIdInWorkspace).not.toHaveBeenCalled()
    expect(hoisted.deleteAllForVariant).not.toHaveBeenCalled()
  })

  it('404s when variantId is not in the caller workspace — no delete', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(false)
    const res = await fetch(`${url}?variantId=v-cross-tenant`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(hoisted.existsByIdInWorkspace).toHaveBeenCalledWith('v-cross-tenant', 'ws-1')
    expect(hoisted.deleteAllForVariant).not.toHaveBeenCalled()
  })

  it('200s on success, returns { success, deleted }, and scopes by workspace', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    hoisted.deleteAllForVariant.mockResolvedValueOnce(7)
    const res = await fetch(`${url}?variantId=v-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ success: true, deleted: 7 })
    // The variantId AND the caller's workspaceId are both threaded
    // through — a misrouted variantId can't reach across tenants.
    expect(hoisted.deleteAllForVariant).toHaveBeenCalledWith('v-1', 'ws-1')
  })
})

/**
 * "Reactivate all" goes through the repository.
 *
 * The handler used to run its own `Hint.updateMany`, which set the flag
 * and left `deactivationReason` behind — a note brought back that way
 * read as removed while it was live. The repository owns the rule now,
 * and what this suite protects is that the route keeps asking it rather
 * than growing a second query. Mutation check: put the inline
 * `updateMany` back and the delegation assertions fail.
 */
describe('PATCH /api/hints/reactivate-all', () => {
  const patch = (body: unknown) =>
    fetch(`${url}/reactivate-all`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('400s without a variantId, and asks the repository for nothing', async () => {
    const res = await patch({})
    expect(res.status).toBe(400)
    expect(hoisted.reactivateAllForVariant).not.toHaveBeenCalled()
  })

  it('400s for a variant that is not text, and changes nothing', async () => {
    // Were the check missing, the workspace lookup would say yes and the
    // object would reach the repository as a query.
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    for (const variantId of [{ $ne: null }, ['v-1'], 7]) {
      const res = await patch({ variantId })
      expect(res.status).toBe(400)
    }
    expect(hoisted.reactivateAllForVariant).not.toHaveBeenCalled()
    hoisted.existsByIdInWorkspace.mockReset()
  })

  it('404s for a variant outside the caller workspace', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(false)
    const res = await patch({ variantId: 'v-cross-tenant' })
    expect(res.status).toBe(404)
    expect(hoisted.reactivateAllForVariant).not.toHaveBeenCalled()
  })

  it('delegates with the caller workspace and reports the count', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    hoisted.reactivateAllForVariant.mockResolvedValueOnce(4)
    const res = await patch({ variantId: 'v-1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, reactivated: 4 })
    expect(hoisted.reactivateAllForVariant).toHaveBeenCalledWith('v-1', 'ws-1')
  })
})

describe('POST /api/hints', () => {
  it('400s for a variant that is not text, before any lookup', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    const res = await fetch(`${url}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: { $ne: null }, category: 'navigation', pattern: 'p' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.existsByIdInWorkspace).not.toHaveBeenCalled()
    hoisted.existsByIdInWorkspace.mockReset()
  })
})
