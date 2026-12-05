/**
 * /api/print/snapshot/:id — public snapshot retrieval:
 *   - 200 with envelope on a valid id that resolves to a snapshot
 *   - 400 on a non-UUID id (rejected before hitting Mongo)
 *   - 404 on a valid UUID that doesn't resolve
 *   - 500 surfaces the underlying error message
 *
 * The endpoint is intentionally session-less — the opaque snapshot id
 * is the cap. The UUID-shape check is the only gate before the Mongo
 * lookup; that's what makes the endpoint safe to expose publicly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express, { type Express } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const getSnapshotSpy = vi.fn()

vi.mock('@server/infrastructure/pdf/printSnapshots.js', () => ({
  getSnapshot: (id: string) => getSnapshotSpy(id),
}))

const { default: printSnapshotsRouter } = await import(
  '@server/routes/printSnapshots.js'
)

let server: Server | null = null
let baseUrl = ''

beforeEach(async () => {
  getSnapshotSpy.mockReset()
  const app: Express = express()
  app.use('/api/print', printSnapshotsRouter)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server!.close((err) => (err ? reject(err) : resolve())),
    )
    server = null
  }
})

const VALID_UUID = 'e8a8b5d2-1234-4abc-9def-1234567890ab'

describe('GET /api/print/snapshot/:id', () => {
  it('returns 400 on a non-UUID id without hitting the store', async () => {
    const res = await fetch(`${baseUrl}/api/print/snapshot/not-a-uuid`)
    expect(res.status).toBe(400)
    expect(getSnapshotSpy).not.toHaveBeenCalled()
  })

  it('rejects a UUID v1-shaped id (wrong version digit)', async () => {
    // Version digit (the 13th nibble) must be `4` — try `1`.
    const res = await fetch(
      `${baseUrl}/api/print/snapshot/e8a8b5d2-1234-1abc-9def-1234567890ab`,
    )
    expect(res.status).toBe(400)
    expect(getSnapshotSpy).not.toHaveBeenCalled()
  })

  it('returns 404 when the snapshot is missing or expired', async () => {
    getSnapshotSpy.mockResolvedValueOnce(null)
    const res = await fetch(`${baseUrl}/api/print/snapshot/${VALID_UUID}`)
    expect(res.status).toBe(404)
    expect(getSnapshotSpy).toHaveBeenCalledWith(VALID_UUID)
  })

  it('returns the snapshot envelope on a valid id', async () => {
    getSnapshotSpy.mockResolvedValueOnce({
      id: VALID_UUID,
      workspaceId: 'ws-1',
      generatedByUserId: 'user-1',
      definitionId: 'variant-quality',
      definitionVersion: 1,
      viewModel: { foo: 'bar' },
      createdAt: new Date('2026-05-22T18:30:00Z'),
    })
    const res = await fetch(`${baseUrl}/api/print/snapshot/${VALID_UUID}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      definitionId: 'variant-quality',
      definitionVersion: 1,
      viewModel: { foo: 'bar' },
      generatedAt: '2026-05-22T18:30:00.000Z',
    })
  })

  it('returns 500 with the underlying message when the store throws', async () => {
    getSnapshotSpy.mockRejectedValueOnce(new Error('Mongo is sad'))
    const res = await fetch(`${baseUrl}/api/print/snapshot/${VALID_UUID}`)
    expect(res.status).toBe(500)
    const body = (await res.json()) as { message?: string }
    expect(body.message).toBe('Mongo is sad')
  })
})
