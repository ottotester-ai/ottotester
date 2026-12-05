/**
 * Real-Mongoose integration test for the run settings' time limits: the
 * save refusing a browser action limit above the time limit per test, the
 * floor on the browser action limit, and the startup update that moves
 * saved settings off a time limit per test OttoTester once shipped.
 *
 * Real Mongo, because the save check merges what a partial update sends
 * with what the row already holds, and because the startup update's
 * filter is the whole point: a mocked model would accept any filter.
 *
 * Skips when the test Mongo isn't reachable, like the other integration
 * tests on the conventional dev port (27018).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-runtemplate-time-limits-integration-test'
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

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const base = { workspaceId: 'ws-1', variantId: 'v-1', applicationId: 'app-1' }

describe.skipIf(!mongoReachable)('run settings time limits', () => {
  beforeEach(async () => {
    const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
    await RunTemplate.deleteMany({})
  })

  describe('a browser action never gets more time than a whole test', () => {
    it('refuses to create settings with the action limit above the limit per test', async () => {
      const repo = await import('../runTemplateRepository.js')
      await expect(repo.create({
        ...base, kind: 'generation', name: 'Create Tests', playwrightTimeout: 60_000, browserStepTimeout: 120_000,
      })).rejects.toThrow(
        "Time limit per browser action: Can't be more than the time limit per test, 60 seconds (1 minute).",
      )
      const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
      expect(await RunTemplate.countDocuments({})).toBe(0)
    })

    it('counts a missing limit per test as the default it will hold', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({ ...base, kind: 'resume', name: 'Resume', browserStepTimeout: 150_000 })
      const saved = (await repo.findById(created._id)) as unknown as { playwrightTimeout: number; browserStepTimeout: number }
      expect(saved.playwrightTimeout).toBe(180_000)
      expect(saved.browserStepTimeout).toBe(150_000)
    })

    it('checks a save that sends one of the two against the saved other, and saves nothing when refused', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({
        ...base, kind: 'generation', name: 'Create Tests', playwrightTimeout: 180_000, browserStepTimeout: 120_000,
      })

      // Lowering only the limit per test under the saved action limit.
      await expect(repo.updateOneByIdInWorkspace(created._id, 'ws-1', { playwrightTimeout: 60_000 }))
        .rejects.toThrow("Can't be more than the time limit per test, 60 seconds (1 minute).")
      // Raising only the action limit over the saved limit per test.
      await expect(repo.updateOneByIdInWorkspace(created._id, 'ws-1', { browserStepTimeout: 200_000 }))
        .rejects.toThrow("Can't be more than the time limit per test, 180 seconds (3 minutes).")

      const after = (await repo.findById(created._id)) as unknown as { playwrightTimeout: number; browserStepTimeout: number }
      expect(after.playwrightTimeout).toBe(180_000)
      expect(after.browserStepTimeout).toBe(120_000)

      // Both together, agreeing, are saved.
      await repo.updateOneByIdInWorkspace(created._id, 'ws-1', { playwrightTimeout: 240_000, browserStepTimeout: 200_000 })
      const both = (await repo.findById(created._id)) as unknown as { playwrightTimeout: number; browserStepTimeout: number }
      expect(both).toMatchObject({ playwrightTimeout: 240_000, browserStepTimeout: 200_000 })
    })

    it('lets settings saved before the action limit existed lower their limit per test', async () => {
      const repo = await import('../runTemplateRepository.js')
      const created = await repo.create({ ...base, kind: 'generation', name: 'Create Tests' })
      await expect(repo.updateOneByIdInWorkspace(created._id, 'ws-1', { playwrightTimeout: 60_000 })).resolves.not.toBeNull()
    })

    it('saves a cleared action limit beside a limit per test under 10 seconds', async () => {
      // What Resume settings with Generate off send for a 7-second limit:
      // the hidden action limit can't fit, so it is cleared.
      const repo = await import('../runTemplateRepository.js')
      const saved = await repo.create({
        ...base, kind: 'resume', name: 'Resume', playwrightTimeout: 180_000, browserStepTimeout: 120_000,
      })
      await expect(repo.updateOneByIdInWorkspace(saved._id, 'ws-1', { playwrightTimeout: 7_000, browserStepTimeout: null }))
        .resolves.not.toBeNull()
      const after = (await repo.findById(saved._id)) as unknown as { playwrightTimeout: number; browserStepTimeout: number | null }
      expect(after.playwrightTimeout).toBe(7_000)
      expect(after.browserStepTimeout ?? null).toBeNull()

      const fresh = await repo.create({ ...base, kind: 'resume', name: 'Fresh', playwrightTimeout: 7_000, browserStepTimeout: null })
      expect(((await repo.findById(fresh._id)) as unknown as { browserStepTimeout: number | null }).browserStepTimeout ?? null).toBeNull()
    })

    it('refuses an action limit under 10 seconds', async () => {
      const repo = await import('../runTemplateRepository.js')
      await expect(repo.create({ ...base, kind: 'generation', name: 'Create Tests', browserStepTimeout: 5_000 })).rejects.toThrow()
    })
  })

  describe('the startup update for the old default limit per test', () => {
    it('moves 5, 10 and 30 seconds to 3 minutes, keeps a chosen number, and changes nothing on a second start', async () => {
      const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
      const { raiseLegacyTemplateTimeouts } = await import('@server/db/migrations/raiseLegacyTemplateTimeouts.js')
      // Written straight to the collection, as settings saved by an older
      // release would be.
      const rows = [
        { _id: 'r-30', kind: 'replay', playwrightTimeout: 30_000 },
        { _id: 'r-10', kind: 'resume', playwrightTimeout: 10_000 },
        { _id: 'r-5', kind: 'generation', playwrightTimeout: 5_000 },
        { _id: 'r-60', kind: 'generation', playwrightTimeout: 60_000 },
        { _id: 'r-240', kind: 'generation', playwrightTimeout: 240_000 },
      ]
      await RunTemplate.collection.insertMany(rows.map(r => ({ ...base, name: r._id, ...r })) as never)

      const lines: string[] = []
      const first = await raiseLegacyTemplateTimeouts((_l, m) => lines.push(m))
      expect(lines.join('\n')).not.toMatch(/skipped/)
      expect(first.raised).toBe(3)
      const byId = async (id: string) =>
        ((await RunTemplate.collection.findOne({ _id: id as never })) as unknown as { playwrightTimeout: number }).playwrightTimeout
      expect(await byId('r-30')).toBe(180_000)
      expect(await byId('r-10')).toBe(180_000)
      expect(await byId('r-5')).toBe(180_000)
      expect(await byId('r-60')).toBe(60_000)
      expect(await byId('r-240')).toBe(240_000)

      const second = await raiseLegacyTemplateTimeouts()
      expect(second.raised).toBe(0)
    })
  })
})
