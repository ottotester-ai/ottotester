/**
 * /api/admin/run-artifacts/retention route tests.
 *
 * Smoke tests exercising the validation + the 200/207 split. Mocks
 * the AppSettings + lifecycle + stats + audit + auth dependencies at
 * the module boundary so the test runs without Mongo, S3, or a
 * signed-in session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  resolveRunArtifactMaxAgeDays: vi.fn(() => 90 as number),
  resolveTraceRetentionDays: vi.fn(() => 60 as number),
  getCachedAppSettings: vi.fn(() => null as unknown),
  updateAppSettings: vi.fn(async (_set: Record<string, unknown>) => ({})),
  loadAppSettingsCache: vi.fn(async () => undefined),
  applyLifecyclePolicy: vi.fn(async (_d: number) => ({
    applied: true,
    syncedAt: '2026-05-24T00:00:00.000Z',
    maxAgeDays: 90,
  })),
  getLifecycleState: vi.fn(async () => ({
    configured: true,
    appliedMaxAgeDays: 90,
    enabled: true,
  })),
  getActiveArtifactBucket: vi.fn(
    () => 'ottotester-test-artifacts' as string | null,
  ),
  getCachedBucketStats: vi.fn(async () => ({
    objects: 0,
    totalBytes: 0,
    refreshedAt: '2026-05-24T00:00:00.000Z',
  })),
  bustBucketStatsCache: vi.fn(() => undefined),
  getRunArtifactDiskFolder: vi.fn(() => null as string | null),
  audited: vi.fn(
    async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
  ),
}))

vi.mock('@server/db/models/AppSettings.js', () => ({
  APP_SETTINGS_SINGLETON_ID: 'app',
  DEFAULT_RUN_ARTIFACT_MAX_AGE_DAYS: 90,
  RUN_ARTIFACT_MAX_AGE_MAX: 3650,
  RUN_ARTIFACT_MAX_AGE_MIN: 7,
  TRACE_RETENTION_MIN: 1,
  TRACE_RETENTION_MAX: 3650,
  getCachedAppSettings: () => hoisted.getCachedAppSettings(),
  loadAppSettingsCache: () => hoisted.loadAppSettingsCache(),
  resolveRunArtifactMaxAgeDays: () => hoisted.resolveRunArtifactMaxAgeDays(),
  resolveTraceRetentionDays: () => hoisted.resolveTraceRetentionDays(),
  updateAppSettings: (set: Record<string, unknown>) =>
    hoisted.updateAppSettings(set),
}))
vi.mock('@server/infrastructure/runArtifacts/lifecycleManager.js', () => ({
  applyLifecyclePolicy: (d: number) => hoisted.applyLifecyclePolicy(d),
  getLifecycleState: () => hoisted.getLifecycleState(),
  getActiveArtifactBucket: () => hoisted.getActiveArtifactBucket(),
}))
vi.mock('@server/infrastructure/runArtifacts/bucketStats.js', () => ({
  getCachedBucketStats: () => hoisted.getCachedBucketStats(),
  bustBucketStatsCache: () => hoisted.bustBucketStatsCache(),
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getRunArtifactDiskFolder: () => hoisted.getRunArtifactDiskFolder(),
}))
vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: (meta: unknown, fn: () => Promise<unknown>) =>
    hoisted.audited(meta, fn),
  AUDIT_ACTIONS: { appSettings: { updated: 'appSettings.updated' } },
  AUDIT_TARGET_TYPES: { app_settings: 'app_settings' },
}))
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (
    req: { user?: { id: string } },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = { id: 'test-user' }
    next()
  },
  requireSuperadmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}))

let app: Express
let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  vi.clearAllMocks()
  // Re-prime the hoisted defaults — clearAllMocks() drops them.
  hoisted.resolveRunArtifactMaxAgeDays.mockReturnValue(90)
  hoisted.resolveTraceRetentionDays.mockReturnValue(60)
  hoisted.getCachedAppSettings.mockReturnValue(null)
  hoisted.loadAppSettingsCache.mockResolvedValue(undefined)
  hoisted.applyLifecyclePolicy.mockResolvedValue({
    applied: true,
    syncedAt: '2026-05-24T00:00:00.000Z',
    maxAgeDays: 90,
  })
  hoisted.getLifecycleState.mockResolvedValue({
    configured: true,
    appliedMaxAgeDays: 90,
    enabled: true,
  })
  hoisted.getActiveArtifactBucket.mockReturnValue('ottotester-test-artifacts')
  hoisted.getCachedBucketStats.mockResolvedValue({
    objects: 0,
    totalBytes: 0,
    refreshedAt: '2026-05-24T00:00:00.000Z',
  })
  hoisted.getRunArtifactDiskFolder.mockReturnValue(null)
  hoisted.audited.mockImplementation(async (_meta, fn) => fn())

  // Fresh require so the route picks up the per-test mocks.
  vi.resetModules()
  const mod = await import('../runArtifacts.js')
  app = express()
  app.use(express.json())
  app.use('/api/admin/run-artifacts', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}/api/admin/run-artifacts`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  )
})

describe('GET /retention', () => {
  it('returns the resolved retention plus bucket + lifecycle + stats', async () => {
    const res = await fetch(`${baseUrl}/retention`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.maxAgeDays).toBe(90)
    expect(body.source).toBe('default')
    expect(body.softCapDays).toBe(83)
    expect(body.bucket).toBe('ottotester-test-artifacts')
    expect(body.store).toBe('s3')
    expect(body.diskFolder).toBeNull()
    expect(body.lifecycle).toMatchObject({ configured: true, enabled: true })
    expect(body.stats).toMatchObject({ objects: 0, totalBytes: 0 })
    expect(body.range).toEqual({ min: 7, max: 3650 })
    // Trace-retention fields ride alongside maxAgeDays.
    expect(body.traceRetentionDays).toBe(60)
    expect(body.traceSource).toBe('default')
    expect(body.traceRange).toEqual({ min: 1, max: 3650 })
  })

  it('reports traceSource: doc when traceRetentionDays is pinned', async () => {
    hoisted.getCachedAppSettings.mockReturnValue({
      runArtifacts: { traceRetentionDays: 30 },
    })
    hoisted.resolveTraceRetentionDays.mockReturnValue(30)
    const res = await fetch(`${baseUrl}/retention`)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.traceRetentionDays).toBe(30)
    expect(body.traceSource).toBe('doc')
  })

  it('reports source: doc when a value is pinned in AppSettings', async () => {
    hoisted.getCachedAppSettings.mockReturnValue({
      runArtifacts: { maxAgeDays: 30 },
    })
    hoisted.resolveRunArtifactMaxAgeDays.mockReturnValue(30)
    const res = await fetch(`${baseUrl}/retention`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.maxAgeDays).toBe(30)
    expect(body.source).toBe('doc')
    expect(body.softCapDays).toBe(23)
  })

  it('reports the disk store, its folder, and no lifecycle when on disk', async () => {
    hoisted.getActiveArtifactBucket.mockReturnValue(null)
    hoisted.getRunArtifactDiskFolder.mockReturnValue('/data/artifacts')
    const res = await fetch(`${baseUrl}/retention`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.store).toBe('disk')
    expect(body.diskFolder).toBe('/data/artifacts')
    expect(body.bucket).toBeNull()
    expect(body.lifecycle).toEqual({ skipped: 'disk-store' })
  })
})

describe('PUT /retention', () => {
  it('persists a valid value and returns 200 with the fresh shape', async () => {
    hoisted.updateAppSettings.mockResolvedValue({})
    // After the write, the resolver returns the new value.
    hoisted.resolveRunArtifactMaxAgeDays
      .mockReturnValueOnce(120)
      .mockReturnValue(120)
    hoisted.getCachedAppSettings.mockReturnValue({
      runArtifacts: { maxAgeDays: 120 },
    })

    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 120 }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.maxAgeDays).toBe(120)
    expect(hoisted.updateAppSettings).toHaveBeenCalledWith({
      'runArtifacts.maxAgeDays': 120,
    })
    expect(hoisted.applyLifecyclePolicy).toHaveBeenCalledWith(120)
    expect(hoisted.bustBucketStatsCache).toHaveBeenCalled()
    expect(hoisted.loadAppSettingsCache).toHaveBeenCalled()
  })

  it('returns 400 on a value outside the valid range', async () => {
    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 5 }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toMatch(/\[7, 3650\]/)
    expect(hoisted.updateAppSettings).not.toHaveBeenCalled()
  })

  it('returns 400 on a non-integer value', async () => {
    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 90.5 }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateAppSettings).not.toHaveBeenCalled()
  })

  it('persists traceRetentionDays alone WITHOUT re-syncing the S3 lifecycle', async () => {
    hoisted.updateAppSettings.mockResolvedValue({})
    hoisted.resolveTraceRetentionDays.mockReturnValue(45)
    hoisted.getCachedAppSettings.mockReturnValue({
      runArtifacts: { traceRetentionDays: 45 },
    })

    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ traceRetentionDays: 45 }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.traceRetentionDays).toBe(45)
    expect(hoisted.updateAppSettings).toHaveBeenCalledWith({
      'runArtifacts.traceRetentionDays': 45,
    })
    // maxAgeDays untouched → no lifecycle re-sync.
    expect(hoisted.applyLifecyclePolicy).not.toHaveBeenCalled()
  })

  it('persists both maxAgeDays and traceRetentionDays in one PUT', async () => {
    hoisted.updateAppSettings.mockResolvedValue({})
    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 120, traceRetentionDays: 45 }),
    })
    expect(res.status).toBe(200)
    expect(hoisted.updateAppSettings).toHaveBeenCalledWith({
      'runArtifacts.maxAgeDays': 120,
      'runArtifacts.traceRetentionDays': 45,
    })
    // maxAgeDays present → lifecycle re-synced.
    expect(hoisted.applyLifecyclePolicy).toHaveBeenCalledWith(120)
  })

  it('returns 400 on a traceRetentionDays below the range', async () => {
    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ traceRetentionDays: 0 }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toMatch(/\[1, 3650\]/)
    expect(hoisted.updateAppSettings).not.toHaveBeenCalled()
  })

  it('returns 400 when neither field is provided', async () => {
    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateAppSettings).not.toHaveBeenCalled()
  })

  it('returns 207 + lifecycleError when the S3 sync fails after DB commits', async () => {
    hoisted.updateAppSettings.mockResolvedValue({})
    hoisted.applyLifecyclePolicy.mockRejectedValue(
      new Error('throttled — try again in 30s'),
    )

    const res = await fetch(`${baseUrl}/retention`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxAgeDays: 60 }),
    })
    expect(res.status).toBe(207)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.lifecycleError).toMatch(/throttled/)
    // DB write still committed.
    expect(hoisted.updateAppSettings).toHaveBeenCalledWith({
      'runArtifacts.maxAgeDays': 60,
    })
  })
})
