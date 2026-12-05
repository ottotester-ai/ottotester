/**
 * Real-Mongoose integration test for the Variant's `notificationOverrides`
 * field.
 *
 * **Why this exists.** Mongoose's enum / required-field validators only
 * fire against a real model. The route-layer test can pin request/
 * response wiring with mocks, but the schema-level invariants (the enum
 * on `event`, the required `channelId`, the absent-by-default contract
 * for the additive-optional field) need a live model to verify.
 *
 * What this test pins:
 *   - A full overrides array round-trips via `updateNotificationOverrides`.
 *   - An empty array writes successfully (the "drop every override"
 *     wire shape from the frontend).
 *   - An invalid `event` value (a string outside the App-binding
 *     vocabulary) is rejected by `runValidators: true`.
 *   - A missing `channelId` is rejected by the required validator.
 *   - The field is absent on a freshly-created Variant
 *     (additive-optional contract — no migration, no default empty
 *     array materialized on existing rows).
 *
 * **Skip-when-unreachable.** Probe Mongo at file load, skip the
 * suite if it isn't reachable on the
 * conventional dev port (27018).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-variant-notif-overrides-schema-int-test'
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

describe.skipIf(!mongoReachable)(
  'Variant schema — notificationOverrides',
  () => {
    beforeEach(async () => {
      const { Variant } = await import('@server/db/models/Variant.js')
      await Variant.deleteMany({})
    })

    async function createBareVariant(workspaceId: string, applicationId = 'app-1') {
      const repo = await import('../variantRepository.js')
      return repo.create({
        _id: `var-${Math.random().toString(36).slice(2, 10)}`,
        workspaceId,
        applicationId,
        name: 'Test variant',
        baseUrl: 'https://example.com',
      })
    }

    it('round-trips a full notificationOverrides array', async () => {
      const repo = await import('../variantRepository.js')
      const v = await createBareVariant('ws-int-1')

      const updated = await repo.updateNotificationOverrides(
        v._id,
        'ws-int-1',
        [
          { event: 'run.failed', channelId: 'C_RELEASE_INCIDENTS' },
          { event: 'run.completed', channelId: 'C_RELEASE_TEAM' },
        ],
      )

      expect(updated).not.toBeNull()
      expect(updated!.notificationOverrides).toHaveLength(2)
      expect(updated!.notificationOverrides![0]).toMatchObject({
        event: 'run.failed',
        channelId: 'C_RELEASE_INCIDENTS',
      })
      expect(updated!.notificationOverrides![1]).toMatchObject({
        event: 'run.completed',
        channelId: 'C_RELEASE_TEAM',
      })

      // Re-read to verify Mongo state, not just the in-memory doc.
      const reread = await repo.findOneByIdInWorkspace(v._id, 'ws-int-1')
      expect(reread!.notificationOverrides).toHaveLength(2)
      expect(reread!.notificationOverrides![0].channelId).toBe(
        'C_RELEASE_INCIDENTS',
      )
    })

    it('writes an empty array successfully — drop-every-override path', async () => {
      const repo = await import('../variantRepository.js')
      const v = await createBareVariant('ws-int-2')

      // Seed with one row first.
      await repo.updateNotificationOverrides(v._id, 'ws-int-2', [
        { event: 'run.failed', channelId: 'C1' },
      ])
      // Then clear.
      const cleared = await repo.updateNotificationOverrides(
        v._id,
        'ws-int-2',
        [],
      )

      expect(cleared!.notificationOverrides).toEqual([])
    })

    it('rejects an event value outside the App-binding vocabulary', async () => {
      const repo = await import('../variantRepository.js')
      const v = await createBareVariant('ws-int-3')

      await expect(
        repo.updateNotificationOverrides(v._id, 'ws-int-3', [
          // Cast through unknown — TS would reject `run.bogus` at the
          // type level; we're exercising the runtime enum here.
          { event: 'run.bogus' as 'run.failed', channelId: 'C1' },
        ]),
      ).rejects.toThrow(/run\.bogus|enum/i)
    })

    it('rejects an override row missing channelId', async () => {
      const repo = await import('../variantRepository.js')
      const v = await createBareVariant('ws-int-4')

      await expect(
        repo.updateNotificationOverrides(v._id, 'ws-int-4', [
          // Cast through unknown — TS requires `channelId`, we
          // exercise the runtime validator.
          { event: 'run.failed' } as unknown as {
            event: 'run.failed'
            channelId: string
          },
        ]),
      ).rejects.toThrow(/channelId/i)
    })

    it('leaves notificationOverrides absent on a freshly-created Variant (additive-optional)', async () => {
      const repo = await import('../variantRepository.js')
      const v = await createBareVariant('ws-int-5')

      const reread = await repo.findOneByIdInWorkspace(v._id, 'ws-int-5')
      // Field absent in the persisted doc — additive-optional
      // contract. The schema does NOT auto-materialize an empty array
      // (we'd lose the "never touched" signal otherwise).
      expect(reread!.notificationOverrides).toBeUndefined()
    })
  },
)
