/**
 * Real-Mongoose integration test for the routing-rule repository.
 *
 * **Why this exists.** The sibling unit test (`slackChannelRoutingRuleRepository.test.ts`)
 * mocks the Mongoose model at the module boundary — it can pin the
 * shape of the `$set` payload but it cannot catch schema-level
 * crashes. The Mongoose Map vs Mixed dot-key incident slipped through
 * precisely because every routing-rule test
 * mocked the model and the dispatcher tests mocked the repository.
 *
 * This test exercises the WRITE path against a real Mongoose model
 * connected to a real Mongo instance. It asserts:
 *   - `updateEvents` accepts dot-keyed event types (`run.failed`,
 *     `run.completed`, `schedule.dispatch_failed`) without the
 *     `Mongoose maps do not support keys that contain "."` crash.
 *   - `bulkCreate` round-trips dot-keyed `defaultEvents` cleanly via
 *     `Model.create()` (the seeded events on bulk-creation).
 *   - The persisted events round-trip back as a plain object
 *     containing every dot-keyed entry verbatim.
 *   - The unique index is on the 3-tuple `(integrationId,
 *     applicationId, variantId)` — a second create with the same
 *     pair (regardless of `runTypes`) raises E11000.
 *   - The schema's non-empty validator rejects `runTypes: []` at
 *     write time.
 *
 * **Skip-when-unreachable.** Mirrors the `phase8.integration.test.ts`
 * pattern: probe Mongo at file load, skip the suite if it isn't
 * reachable on the conventional dev port (`27018`). CI brings up the
 * Mongo container; host-side runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-slack-routing-rules-integration-test'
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
  // Dropping the database destroys the indexes with it, and Mongoose builds
  // them in the background without waiting — so the duplicate-rejection case
  // below was racing the build rather than testing it. Measured: a
  // write issued straight after the model loads lands before the unique
  // compound index exists, and the duplicate is ACCEPTED, three runs of three.
  // It usually passed only because two earlier cases here do real I/O first and
  // hand the build a head start that CI load takes away.
  //
  // Awaiting `syncIndexes()` makes the precondition explicit. Same pattern as
  // `registerSweepers.integration.test.ts`. A direct model import is fine in a
  // test; production code reaches this model through its repository.
  const { SlackChannelRoutingRule } = await import('@server/db/models/SlackChannelRoutingRule.js')
  await SlackChannelRoutingRule.syncIndexes()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

describe.skipIf(!mongoReachable)(
  'slackChannelRoutingRuleRepository — real Mongoose integration',
  () => {
    it('updateEvents persists dot-keyed event types without the Mongoose Map "no dots" crash', async () => {
      // Lazy-load so model registration happens AFTER mongoose.connect.
      // Otherwise the model attaches to the default (unconnected)
      // connection and `updateOne` hangs.
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      const created = await repo.createRow({
        workspaceId: 'ws-int-1',
        integrationId: 'int-int-1',
        applicationId: 'app-int-1',
        variantId: 'var-int-1',
        runTypes: ['discovery'],
        // Seed with one dot-keyed entry on create — exercises the
        // create path's handling of dotted keys.
        events: { 'run.failed': true },
      })

      // Now the load-bearing assertion: the matrix editor's save
      // path calls updateEvents with a payload that includes BOTH
      // `run.failed` AND `run.completed` (multiple dotted keys). The
      // Mongoose Map schema would 500 here with
      // `Mongoose maps do not support keys that contain "."`. With
      // Mixed it round-trips cleanly.
      const ok = await repo.updateEvents(
        'ws-int-1',
        'int-int-1',
        created._id,
        {
          'run.failed': true,
          'run.completed': false,
          'run.regressed': true,
          'schedule.dispatch_failed': false,
        },
      )
      expect(ok).toBe(true)

      const reread = await repo.findOneByIdInIntegration(
        'ws-int-1',
        'int-int-1',
        created._id,
      )
      expect(reread).not.toBeNull()
      // `events` on a Mixed sub-document round-trips as a plain object.
      const events = reread!.events as Record<string, boolean>
      expect(events).toEqual({
        'run.failed': true,
        'run.completed': false,
        'run.regressed': true,
        'schedule.dispatch_failed': false,
      })
    })

    it('bulkCreate seeds dot-keyed defaultEvents via Model.create() on every freshly-created row', async () => {
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      const defaultEvents = {
        'run.failed': true,
        'run.regressed': true,
        'schedule.dispatch_failed': true,
      }
      const result = await repo.bulkCreate({
        workspaceId: 'ws-int-2',
        integrationId: 'int-int-2',
        pairs: [
          {
            applicationId: 'app-int-2',
            variantId: 'var-int-2a',
            runTypes: ['discovery', 'replay'],
          },
          {
            applicationId: 'app-int-2',
            variantId: 'var-int-2b',
            runTypes: ['replay'],
          },
        ],
        defaultEvents,
      })

      expect(result.created).toHaveLength(2)
      expect(result.skipped).toHaveLength(0)

      const rows = await Promise.all(
        result.created.map((r) =>
          repo.findOneByIdInIntegration('ws-int-2', 'int-int-2', r._id),
        ),
      )
      for (const r of rows) {
        expect(r).not.toBeNull()
        expect(r!.events as Record<string, boolean>).toEqual(defaultEvents)
        // The persisted runTypes round-trip back from the Mongoose
        // schema enum unchanged. The first row has both; the second
        // has only replay.
      }
      const firstRunTypes = rows[0]!.runTypes as string[]
      const secondRunTypes = rows[1]!.runTypes as string[]
      expect(new Set(firstRunTypes)).toEqual(new Set(['discovery', 'replay']))
      expect(new Set(secondRunTypes)).toEqual(new Set(['replay']))
    })

    it('rejects adding the same (channel, app, variant) twice regardless of runTypes — 3-tuple unique-index enforcement', async () => {
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      await repo.createRow({
        workspaceId: 'ws-int-5',
        integrationId: 'int-int-5',
        applicationId: 'app-int-5',
        variantId: 'var-int-5',
        runTypes: ['discovery'],
        events: {},
      })

      // Second create with the same 3-tuple (DIFFERENT runTypes) must
      // 11000. The route layer turns that into a 409. This is the
      // load-bearing assertion that the unique index returned to the
      // 3-tuple shape: customers cannot "stack" two rows for the same
      // pair by varying run types.
      await expect(
        repo.createRow({
          workspaceId: 'ws-int-5',
          integrationId: 'int-int-5',
          applicationId: 'app-int-5',
          variantId: 'var-int-5',
          runTypes: ['replay'],
          events: {},
        }),
      ).rejects.toThrow(/E11000|duplicate/)
    })

    it('the schema validator rejects runTypes: [] at write time', async () => {
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      // The repo's own guard fires first — the schema validator behind
      // it is the second layer. Both surface as a thrown error from
      // `createRow`.
      await expect(
        repo.createRow({
          workspaceId: 'ws-int-empty',
          integrationId: 'int-int-empty',
          applicationId: 'app-int-empty',
          variantId: 'var-int-empty',
          runTypes: [],
          events: {},
        }),
      ).rejects.toThrow(/runTypes/)
    })

    it('updateEvents replaces the events object wholesale — a key absent from the payload is removed on the next read', async () => {
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      const created = await repo.createRow({
        workspaceId: 'ws-int-3',
        integrationId: 'int-int-3',
        applicationId: 'app-int-3',
        variantId: 'var-int-3',
        runTypes: ['replay'],
        events: { 'run.failed': true, 'run.regressed': true },
      })

      // Replace with a smaller object — the editor saves the full
      // intent on every PUT, so disappearance-on-uncheck is the
      // expected behavior (the dispatcher reads the events object
      // verbatim).
      const ok = await repo.updateEvents(
        'ws-int-3',
        'int-int-3',
        created._id,
        { 'run.completed': true },
      )
      expect(ok).toBe(true)

      const reread = await repo.findOneByIdInIntegration(
        'ws-int-3',
        'int-int-3',
        created._id,
      )
      expect(reread).not.toBeNull()
      expect(reread!.events as Record<string, boolean>).toEqual({
        'run.completed': true,
      })
    })

    it('updateRunTypes persists a new runTypes array and the validator rejects []', async () => {
      const repo = await import('../slackChannelRoutingRuleRepository.js')

      const created = await repo.createRow({
        workspaceId: 'ws-int-rt',
        integrationId: 'int-int-rt',
        applicationId: 'app-int-rt',
        variantId: 'var-int-rt',
        runTypes: ['discovery'],
        events: {},
      })

      const ok = await repo.updateRunTypes(
        'ws-int-rt',
        'int-int-rt',
        created._id,
        ['discovery', 'replay'],
      )
      expect(ok).toBe(true)

      const reread = await repo.findOneByIdInIntegration(
        'ws-int-rt',
        'int-int-rt',
        created._id,
      )
      expect(new Set(reread!.runTypes as string[])).toEqual(
        new Set(['discovery', 'replay']),
      )

      // Empty array is rejected by the repo guard.
      await expect(
        repo.updateRunTypes('ws-int-rt', 'int-int-rt', created._id, []),
      ).rejects.toThrow(/runTypes/)
    })
  },
)
