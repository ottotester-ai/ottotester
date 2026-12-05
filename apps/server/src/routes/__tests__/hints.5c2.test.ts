/**
 * `/api/hints` — operator-pinned structured-field surface.
 *
 * Covers:
 *   - POST /api/hints accepts entity/state/hintKind/proposalStatus
 *   - POST validates the (entity, state) "both or neither" rule
 *   - POST validates the hintKind + proposalStatus enums
 *   - POST stamps a fingerprint when (entity, state) are present
 *   - PATCH /api/hints/:id/structured-fields updates the structured
 *     tags without resetting confirmation counts
 *   - PATCH re-stamps the fingerprint when entity/state change
 *   - PATCH clears the fingerprint when either half is removed
 *
 * The underlying Hint Mongoose model is mocked; this suite isolates
 * the route's own orchestration + validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  existsByIdInWorkspace: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  insertHint: vi.fn<(...args: unknown[]) => Promise<string>>(),
  updateHintStructuredFields: vi.fn<(...args: unknown[]) => Promise<void>>(),
  HintExists: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  HintFindById: vi.fn<(...args: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/variants/variantRepository.js', () => ({
  existsByIdInWorkspace: (...args: unknown[]) => hoisted.existsByIdInWorkspace(...args),
}))

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  insertHint: (...args: unknown[]) => hoisted.insertHint(...args),
  updateHintStructuredFields: (...args: unknown[]) => hoisted.updateHintStructuredFields(...args),
  // Other exports referenced by the route module but unused in these tests
  findActiveForVariant: vi.fn(),
  findAllForVariant: vi.fn(),
  supersedeHint: vi.fn(),
  reactivateHint: vi.fn(),
  deactivateHint: vi.fn(),
  deleteAllForVariant: vi.fn(),
}))

vi.mock('@server/domain/hints/efficacy.js', () => ({
  deriveHintEfficacy: () => ({ efficacyRate: 0.5, bucket: 'unrated', adoptionRate: null }),
}))

vi.mock('@server/db/models/index.js', () => ({
  Hint: {
    exists: (...args: unknown[]) => hoisted.HintExists(...args),
    findById: (...args: unknown[]) => hoisted.HintFindById(...args),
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
  hoisted.insertHint.mockReset()
  hoisted.updateHintStructuredFields.mockReset()
  hoisted.HintExists.mockReset()
  hoisted.HintFindById.mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('POST /api/hints — 5F structured fields', () => {
  it('creates a hint with structured fields and stamps a fingerprint', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    hoisted.insertHint.mockResolvedValueOnce('h-1')

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        pattern: 'Use the canonical Add-To-Cart button',
        entity: 'cart',
        state: 'has-items',
        hintKind: 'state-precondition',
        proposalStatus: 'active',
      }),
    })

    expect(res.status).toBe(201)
    expect(hoisted.insertHint).toHaveBeenCalledOnce()
    const call = hoisted.insertHint.mock.calls[0]![0] as Record<string, unknown>
    expect(call).toMatchObject({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      entity: 'cart',
      state: 'has-items',
      hintKind: 'state-precondition',
      proposalStatus: 'active',
    })
    // Fingerprint should be a 16-hex-char hash (the truncated
    // SHA-256 from `computeFingerprint`).
    expect(call.fingerprint).toMatch(/^[0-9a-f]{16}$/)
  })

  it('400s when only entity is supplied (no state) — both-or-neither rule', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        entity: 'cart',
        // state omitted
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/entity and state must be supplied together/)
    expect(hoisted.insertHint).not.toHaveBeenCalled()
  })

  it('400s when only state is supplied (no entity)', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        state: 'has-items',
      }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.insertHint).not.toHaveBeenCalled()
  })

  it('400s on invalid hintKind', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        hintKind: 'not-a-real-kind',
      }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/hintKind must be one of/)
    expect(hoisted.insertHint).not.toHaveBeenCalled()
  })

  it('400s on invalid proposalStatus', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        proposalStatus: 'in-review',
      }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/proposalStatus must be one of/)
  })

  it('creates a legacy-shape hint (no structured fields, no fingerprint) when none are supplied', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    hoisted.insertHint.mockResolvedValueOnce('h-legacy')

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        category: 'interaction',
        pattern: 'something',
      }),
    })

    expect(res.status).toBe(201)
    const call = hoisted.insertHint.mock.calls[0]![0] as Record<string, unknown>
    expect(call.entity).toBeUndefined()
    expect(call.state).toBeUndefined()
    expect(call.fingerprint).toBeUndefined()
    expect(call.hintKind).toBeUndefined()
    expect(call.proposalStatus).toBeUndefined()
  })

  it('re-pinning the same scope produces the same fingerprint (determinism)', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    hoisted.insertHint.mockResolvedValue('h')

    const body = {
      variantId: 'v-1',
      category: 'interaction',
      entity: 'order',
      state: 'paid',
    }
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    expect(hoisted.insertHint).toHaveBeenCalledTimes(2)
    const fp1 = (hoisted.insertHint.mock.calls[0]![0] as Record<string, unknown>).fingerprint
    const fp2 = (hoisted.insertHint.mock.calls[1]![0] as Record<string, unknown>).fingerprint
    expect(fp1).toBe(fp2)
  })

  it('trims entity/state before fingerprinting — "cart" and "cart " produce the same fingerprint', async () => {
    // The fingerprint
    // determinism guarantee requires post-trim equivalence.
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    hoisted.insertHint.mockResolvedValue('h')

    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: 'cart', state: 'has-items' }),
    })
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Same scope with leading/trailing whitespace.
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: '  cart  ', state: '\thas-items\n' }),
    })

    const fp1 = (hoisted.insertHint.mock.calls[0]![0] as Record<string, unknown>).fingerprint
    const fp2 = (hoisted.insertHint.mock.calls[1]![0] as Record<string, unknown>).fingerprint
    expect(fp1).toBe(fp2)
    // Also verify the trimmed value (not the padded one) was persisted.
    expect((hoisted.insertHint.mock.calls[1]![0] as Record<string, unknown>).entity).toBe('cart')
    expect((hoisted.insertHint.mock.calls[1]![0] as Record<string, unknown>).state).toBe('has-items')
  })

  it('400s when entity is a non-string (e.g. number)', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: 123, state: 'has-items' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.insertHint).not.toHaveBeenCalled()
  })

  it('400s when entity is whitespace-only (empty after trim)', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: '   ', state: 'has-items' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.insertHint).not.toHaveBeenCalled()
  })

  it('different scopes produce different fingerprints', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    hoisted.insertHint.mockResolvedValue('h')

    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: 'order', state: 'paid' }),
    })
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', category: 'interaction', entity: 'subscription', state: 'subscribed' }),
    })

    const fp1 = (hoisted.insertHint.mock.calls[0]![0] as Record<string, unknown>).fingerprint
    const fp2 = (hoisted.insertHint.mock.calls[1]![0] as Record<string, unknown>).fingerprint
    expect(fp1).not.toBe(fp2)
  })
})

describe('PATCH /api/hints/:id/structured-fields — operator edits', () => {
  it('updates hintKind without touching entity/state or fingerprint', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    hoisted.updateHintStructuredFields.mockResolvedValueOnce(undefined)

    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hintKind: 'fresh-data-needed' }),
    })

    expect(res.status).toBe(200)
    expect(hoisted.updateHintStructuredFields).toHaveBeenCalledWith('h-1', {
      hintKind: 'fresh-data-needed',
      proposalStatus: undefined,
    })
    // No HintFindById call — fingerprint logic isn't engaged
    // when entity/state aren't in the request.
    expect(hoisted.HintFindById).not.toHaveBeenCalled()
  })

  it('re-stamps the fingerprint when entity/state are changed', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    hoisted.HintFindById.mockReturnValueOnce({
      lean: () =>
        Promise.resolve({
          variantId: 'v-1',
          entity: 'order',
          state: 'paid',
        }),
    })
    hoisted.updateHintStructuredFields.mockResolvedValueOnce(undefined)

    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity: 'subscription', state: 'subscribed' }),
    })

    expect(res.status).toBe(200)
    const call = hoisted.updateHintStructuredFields.mock.calls[0]![1] as Record<string, unknown>
    expect(call.entity).toBe('subscription')
    expect(call.state).toBe('subscribed')
    expect(call.fingerprint).toMatch(/^[0-9a-f]{16}$/)
  })

  it('clears the fingerprint when state is set to null (half-scope)', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    hoisted.HintFindById.mockReturnValueOnce({
      lean: () =>
        Promise.resolve({
          variantId: 'v-1',
          entity: 'order',
          state: 'paid',
        }),
    })
    hoisted.updateHintStructuredFields.mockResolvedValueOnce(undefined)

    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: null }),
    })

    expect(res.status).toBe(200)
    const call = hoisted.updateHintStructuredFields.mock.calls[0]![1] as Record<string, unknown>
    expect(call.state).toBeNull()
    expect(call.fingerprint).toBeNull() // explicit clear
  })

  it('404s when the hint does not exist in the caller workspace', async () => {
    hoisted.HintExists.mockResolvedValueOnce(false)
    const res = await fetch(`${url}/h-missing/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hintKind: 'fresh-data-needed' }),
    })
    expect(res.status).toBe(404)
    expect(hoisted.updateHintStructuredFields).not.toHaveBeenCalled()
  })

  it('400s on invalid hintKind enum value', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hintKind: 'not-a-real-kind' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateHintStructuredFields).not.toHaveBeenCalled()
  })

  it('accepts null for clearing hintKind / proposalStatus', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    hoisted.updateHintStructuredFields.mockResolvedValueOnce(undefined)
    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hintKind: null, proposalStatus: null }),
    })
    expect(res.status).toBe(200)
    expect(hoisted.updateHintStructuredFields).toHaveBeenCalledWith('h-1', {
      hintKind: null,
      proposalStatus: null,
    })
  })

  it('trims entity/state on update — same scope re-stamps to same fingerprint', async () => {
    hoisted.HintExists.mockResolvedValue(true)
    hoisted.HintFindById.mockReturnValue({
      lean: () => Promise.resolve({ variantId: 'v-1', entity: 'order', state: 'paid' }),
    })
    hoisted.updateHintStructuredFields.mockResolvedValue(undefined)

    await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity: 'cart', state: 'has-items' }),
    })
    await fetch(`${url}/h-2/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity: '  cart  ', state: '\thas-items\n' }),
    })
    const fp1 = (hoisted.updateHintStructuredFields.mock.calls[0]![1] as Record<string, unknown>).fingerprint
    const fp2 = (hoisted.updateHintStructuredFields.mock.calls[1]![1] as Record<string, unknown>).fingerprint
    expect(fp1).toBe(fp2)
  })

  it('400s when entity is a non-string on PATCH (e.g. number)', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity: 42 }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateHintStructuredFields).not.toHaveBeenCalled()
  })

  it('400s when entity is empty-string on PATCH (rejected to disambiguate from null/clear)', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entity: '' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateHintStructuredFields).not.toHaveBeenCalled()
  })

  it('proposalStatus=\"dismissed\" is accepted (operator dismissing a proposed hint)', async () => {
    hoisted.HintExists.mockResolvedValueOnce(true)
    hoisted.updateHintStructuredFields.mockResolvedValueOnce(undefined)
    const res = await fetch(`${url}/h-1/structured-fields`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proposalStatus: 'dismissed' }),
    })
    expect(res.status).toBe(200)
    expect(hoisted.updateHintStructuredFields).toHaveBeenCalledWith('h-1', {
      hintKind: undefined,
      proposalStatus: 'dismissed',
    })
  })
})
