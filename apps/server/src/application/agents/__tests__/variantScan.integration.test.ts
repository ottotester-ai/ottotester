/**
 * Real-Mongoose test for rescans started through the API (`variantScan.ts`).
 *
 * The guarantees here are the database's, so only a real update shows them:
 * one scan of a variant at a time from either way of asking, a screen
 * rescan joining a scan already running, an old scan unable to overwrite a
 * newer one's state, the startup step, and `scanJob` refused on create and
 * update. The scanner itself is faked, with a scan that ends when a test
 * says, so a test can hold one running.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const scanner = vi.hoisted(() => {
  /** Each scan waits on a promise the test settles. */
  const pending: Array<{ resolve: (r: unknown) => void; reject: (e: unknown) => void }> = []
  return {
    pending,
    limitMs: 900_000,
    scanVariantUrl: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject })
        }),
    ),
  }
})

vi.mock('@server/application/agents/scanner.js', () => ({
  scanVariantUrl: scanner.scanVariantUrl,
  scanTimeLimitMs: () => scanner.limitMs,
}))
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({
    allowedModelsForWorkspace: async () => ({}),
    recordOutOfRunSpend: async () => ({ accounted: false }),
    requireCredits: async () => undefined,
  }),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: async () => 'org-1',
}))
const promote = vi.hoisted(() => vi.fn(async () => ({ anyPromoted: false })))
vi.mock('@server/domain/applications/applicationContextPromote.js', () => ({
  autoPromoteAppContextToApplication: promote,
}))

const TEST_DB = 'ottotester-variant-scan-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

if (!mongoReachable) {
  describe.skip('variant scans — real Mongoose', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { Variant } = await import('@server/db/models/Variant.js')
  const repo = await import('@server/domain/variants/variantRepository.js')
  const { SsrfBlockedError } = await import('@server/infrastructure/urlFetch/index.js')
  const scans = await import('../variantScan.js')

  const WS = 'ws-1'
  const result = (summary: string) => ({
    applicationSummary: summary,
    scanLimited: false,
    authRequired: false,
    authFields: [],
    renderingType: 'spa',
    framework: 'react',
    applicationDomain: 'retail',
    applicationUsageContext: 'shoppers buy things',
    scannedAt: new Date(),
  })

  /** Let the background work reach its next await. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 30))

  async function waitForState(id: string, state: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if ((await repo.findScanJob(id, WS))?.state === state) return
      await settle()
    }
    throw new Error(`scan of ${id} never reached ${state}`)
  }

  beforeAll(async () => {
    await Variant.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await Variant.deleteMany({})
    scanner.pending.length = 0
    scanner.scanVariantUrl.mockClear()
    scanner.limitMs = 900_000
    promote.mockClear()
    await Variant.create({ _id: 'v-1', workspaceId: WS, applicationId: 'app-1', name: 'Staging', baseUrl: 'https://staging.example.com' })
  })

  describe('variant scans — real Mongoose', () => {
    it('two background starts at once: one scan runs, and both answer its id', async () => {
      const [a, b] = await Promise.all([
        scans.startVariantRescan(WS, 'v-1', 'u-1'),
        scans.startVariantRescan(WS, 'v-1', 'u-2'),
      ])
      await settle()
      expect([a?.alreadyRunning, b?.alreadyRunning].sort()).toEqual([false, true])
      expect(a?.scanId).toBe(b?.scanId)
      expect(scanner.scanVariantUrl).toHaveBeenCalledTimes(1)
      scanner.pending[0].resolve(result('A shop'))
      await waitForState('v-1', 'done')
    })

    it('a background scan saves its result, fills the app context, and reads done', async () => {
      const started = await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      scanner.pending[0].resolve(result('A shop'))
      await waitForState('v-1', 'done')
      const saved = await Variant.findById('v-1').lean()
      expect(saved?.scan?.applicationSummary).toBe('A shop')
      expect(saved?.scanJob).toMatchObject({ id: started?.scanId, state: 'done', startedBy: 'u-1' })
      expect(promote).toHaveBeenCalledWith('app-1', expect.objectContaining({ applicationSummary: 'A shop' }))
    })

    it('a screen rescan joins a running background scan, answers with its result, and the scanner runs once', async () => {
      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      const variant = (await repo.findOneByIdInWorkspace('v-1', WS))!
      const waiting = scans.rescanAndWait(WS, variant, 'u-2', { pollMs: 10 })
      await settle()
      scanner.pending[0].resolve(result('Joined shop'))

      const outcome = await waiting
      expect(outcome).toMatchObject({ ok: true, result: { applicationSummary: 'Joined shop' } })
      expect(scanner.scanVariantUrl).toHaveBeenCalledTimes(1)
    })

    it('a joined scan that fails answers with that scan\'s own message', async () => {
      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      const variant = (await repo.findOneByIdInWorkspace('v-1', WS))!
      const waiting = scans.rescanAndWait(WS, variant, 'u-2', { pollMs: 10 })
      await settle()
      scanner.pending[0].reject(new SsrfBlockedError('169.254.169.254'))

      expect(await waiting).toEqual({ ok: false, status: 400, error: scans.SCAN_FAILURE.refusedAddress })
      expect(scanner.scanVariantUrl).toHaveBeenCalledTimes(1)
    })

    it('a joined scan that fails, then a retry starting before the next look, still answers with the failure', async () => {
      // An earlier scan saved a result, so a wrong answer would be a success.
      await scans.startVariantRescan(WS, 'v-1', 'u-0')
      await settle()
      scanner.pending[0].resolve(result('Old shop'))
      await waitForState('v-1', 'done')

      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      const variant = (await repo.findOneByIdInWorkspace('v-1', WS))!
      const waiting = scans.rescanAndWait(WS, variant, 'u-2', { pollMs: 250 })
      await settle()
      // Between two looks: the joined scan fails, and a retry starts.
      scanner.pending[1].reject(new SsrfBlockedError('169.254.169.254'))
      await waitForState('v-1', 'failed')
      const retry = await scans.startVariantRescan(WS, 'v-1', 'u-3')
      expect(retry?.alreadyRunning).toBe(false)

      expect(await waiting).toEqual({ ok: false, status: 400, error: scans.SCAN_FAILURE.refusedAddress })
      await settle()
      scanner.pending[2].resolve(result('Retried shop'))
      await waitForState('v-1', 'done')
    })

    it('a joined scan replaced twice before the next look answers that it was replaced, never a success', async () => {
      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      const variant = (await repo.findOneByIdInWorkspace('v-1', WS))!
      const waiting = scans.rescanAndWait(WS, variant, 'u-2', { pollMs: 400 })
      await settle()
      scanner.pending[0].reject(new Error('page fetch failed'))
      await waitForState('v-1', 'failed')
      await scans.startVariantRescan(WS, 'v-1', 'u-3')
      await settle()
      scanner.pending[1].resolve(result('Second'))
      await waitForState('v-1', 'done')
      await scans.startVariantRescan(WS, 'v-1', 'u-4')

      expect(await waiting).toEqual({ ok: false, status: 500, error: scans.SCAN_FAILURE.replaced })
      await settle()
      scanner.pending[2].resolve(result('Third'))
      await waitForState('v-1', 'done')
    })

    it('a joined wait gives up once the running scan is past the longest a scan can take', async () => {
      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      scanner.limitMs = 50
      const variant = (await repo.findOneByIdInWorkspace('v-1', WS))!
      expect(await scans.rescanAndWait(WS, variant, 'u-2', { pollMs: 10 })).toEqual({
        ok: false,
        status: 500,
        error: scans.SCAN_FAILURE.tooLong,
      })
      scanner.pending[0].resolve(result('Late'))
      await waitForState('v-1', 'done')
    })

    it('an old scan ending late cannot overwrite a newer scan\'s state', async () => {
      await repo.startScanJob('v-1', WS, { id: 'old' })
      await repo.finishScanJob('v-1', 'old', { state: 'done' })
      await repo.startScanJob('v-1', WS, { id: 'new' })

      await repo.finishScanJob('v-1', 'old', { state: 'failed', error: 'late' })

      expect(await repo.findScanJob('v-1', WS)).toMatchObject({ id: 'new', state: 'running' })
    })

    it('startup marks an interrupted scan failed, and a new start works', async () => {
      await repo.startScanJob('v-1', WS, { id: 'interrupted' })

      expect(await scans.reapInterruptedVariantScans()).toBe(1)
      expect(await repo.findScanJob('v-1', WS)).toMatchObject({
        id: 'interrupted',
        state: 'failed',
        error: scans.SCAN_FAILURE.serverRestarted,
      })
      const started = await scans.startVariantRescan(WS, 'v-1', 'u-1')
      expect(started?.alreadyRunning).toBe(false)
      await settle()
      scanner.pending[0].resolve(result('Again'))
      await waitForState('v-1', 'done')
    })

    it("a scan that lost its claim mid-scan saves nothing over the newer scan's result", async () => {
      // Scan A is running; a restart elsewhere marks it failed, and scan B
      // claims the variant. A then finishes after all.
      await scans.startVariantRescan(WS, 'v-1', 'u-1')
      await settle()
      await scans.reapInterruptedVariantScans()
      await scans.startVariantRescan(WS, 'v-1', 'u-2')
      await settle()
      scanner.pending[1].resolve(result('Newer shop'))
      await waitForState('v-1', 'done')

      scanner.pending[0].resolve(result('Stale shop'))
      await settle()

      const saved = await Variant.findById('v-1').lean()
      expect(saved?.scan?.applicationSummary).toBe('Newer shop')
      expect(promote).toHaveBeenCalledTimes(1)
    })

    it('answers null for a variant in another workspace', async () => {
      expect(await scans.startVariantRescan('ws-other', 'v-1', 'u-1')).toBeNull()
      expect(scanner.scanVariantUrl).not.toHaveBeenCalled()
    })

    it('create and update refuse scanJob', async () => {
      await expect(
        repo.create({ _id: 'v-2', workspaceId: WS, applicationId: 'app-1', name: 'X', baseUrl: 'https://x.example.com', scanJob: { id: 'f' } } as never),
      ).rejects.toThrow(/scanJob/)
      await expect(repo.updateOneByIdInWorkspace('v-1', WS, { scanJob: null })).rejects.toThrow(/scanJob/)
      expect(await repo.findScanJob('v-1', WS)).toBeUndefined()
    })
  })
}
