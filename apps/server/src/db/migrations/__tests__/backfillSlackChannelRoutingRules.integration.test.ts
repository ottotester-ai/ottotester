/**
 * Real-Mongoose integration test for the routing-rule migration's
 * orphan-index drop AND legacy-row collapse.
 *
 * **Why this exists.** The mocked sibling test pins the call shape
 * (`dropIndex('integrationId_1_…_runType_1')`) but it cannot confirm
 * the index is actually GONE from a real collection post-migration.
 * The dogfood incident that motivated this PR was specifically that
 * Mongoose creates the new 3-tuple index but does not drop the old
 * 4-tuple one, so the collection ends up enforcing BOTH and customers
 * see E11000 on the second add for a pair. A mocked test cannot catch
 * a regression of that exact class — only a real-Mongo test can.
 *
 * The suite drives the migration against a real Mongo instance, then
 * asserts via `listIndexes()` that the 4-tuple orphan is absent post-
 * migration AND the 3-tuple unique index is present (the schema's
 * declared index materialized).
 *
 * **Skip-when-unreachable.** Mirrors the sibling integration test
 * pattern: probe Mongo at file load, skip the suite if it isn't
 * reachable on the conventional dev port (`27018`). CI brings up the
 * Mongo container; host-side runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-slack-routing-migration-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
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
  'backfillSlackChannelRoutingRules — real Mongoose migration',
  () => {
    it('drops the orphan 4-tuple unique index AND keeps the 3-tuple unique index', async () => {
      const db = mongoose.connection.db!
      const coll = db.collection('slackchannelroutingrules')

      // Seed the orphan 4-tuple unique index by name to simulate the
      // pre-PR state (Mongoose left it behind when the schema's
      // declared unique-index shape changed).
      await coll.createIndex(
        { integrationId: 1, applicationId: 1, variantId: 1, runType: 1 },
        {
          unique: true,
          name: 'integrationId_1_applicationId_1_variantId_1_runType_1',
        },
      )

      // Pre-condition: the orphan index is in fact present.
      const indexesBefore = await coll.listIndexes().toArray()
      const orphanBefore = indexesBefore.find(
        (i) => i.name === 'integrationId_1_applicationId_1_variantId_1_runType_1',
      )
      expect(orphanBefore).toBeDefined()

      // Lazy-load: model registration happens AFTER mongoose.connect.
      // The migration's first pass is the index drop; run it.
      const { backfillSlackChannelRoutingRules } = await import(
        '../backfillSlackChannelRoutingRules.js'
      )
      const result = await backfillSlackChannelRoutingRules()

      expect(result.orphanIndexDropped).toBe(true)

      // Post-condition: the orphan 4-tuple index is gone. This is the
      // load-bearing assertion that mocks cannot make.
      const indexesAfter = await coll.listIndexes().toArray()
      const orphanAfter = indexesAfter.find(
        (i) => i.name === 'integrationId_1_applicationId_1_variantId_1_runType_1',
      )
      expect(orphanAfter).toBeUndefined()

      // The model's declared index (`(integrationId, applicationId,
      // variantId)`) should also be present. Mongoose auto-creates
      // indexes on first model use; an explicit `syncIndexes` is the
      // belt-and-braces way to materialize them on the test fixture.
      const { SlackChannelRoutingRule } = await import(
        '@server/db/models/SlackChannelRoutingRule.js'
      )
      await SlackChannelRoutingRule.syncIndexes()

      const indexesAfterSync = await coll.listIndexes().toArray()
      const newUnique = indexesAfterSync.find(
        (i) => i.name === 'integrationId_1_applicationId_1_variantId_1',
      )
      expect(newUnique).toBeDefined()
      expect(newUnique?.unique).toBe(true)

      // And the orphan is still absent after `syncIndexes` — Mongoose
      // creates the new one without re-creating the orphan.
      const orphanAfterSync = indexesAfterSync.find(
        (i) => i.name === 'integrationId_1_applicationId_1_variantId_1_runType_1',
      )
      expect(orphanAfterSync).toBeUndefined()
    })

    it('re-running the migration after the index is already gone is a no-op (orphanIndexDropped: false)', async () => {
      // Clean slate.
      await mongoose.connection.db!.dropDatabase()

      const { backfillSlackChannelRoutingRules } = await import(
        '../backfillSlackChannelRoutingRules.js'
      )
      const r = await backfillSlackChannelRoutingRules()
      // The orphan was never present on this fresh DB.
      expect(r.orphanIndexDropped).toBe(false)
      expect(r.legacyGroupsMerged).toBe(0)
    })

    it('collapses a Slice-4 split pair (real Mongo) into one row with runTypes union + events OR-union', async () => {
      // Clean slate.
      await mongoose.connection.db!.dropDatabase()

      const db = mongoose.connection.db!
      const coll = db.collection('slackchannelroutingrules')

      // Seed two raw legacy-shape rows for the same (channel, app,
      // variant): one discovery, one replay. Use direct collection
      // inserts so we bypass the new schema's `runTypes`-required
      // validation (the legacy shape predates the validator).
      // Loose-cast the `_id` to string because the model uses `String`
      // _ids (per `randomUUID()`) but the raw collection driver typing
      // expects ObjectId by default. The legacy collection contains
      // string ids — same shape the production code lives with.
      await coll.insertMany([
        {
          _id: 'a-id' as unknown as never,
          workspaceId: 'ws-1',
          integrationId: 'int-1',
          applicationId: 'app-1',
          variantId: 'var-1',
          runType: 'discovery',
          events: { 'run.failed': true, 'run.regressed': false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          _id: 'b-id' as unknown as never,
          workspaceId: 'ws-1',
          integrationId: 'int-1',
          applicationId: 'app-1',
          variantId: 'var-1',
          runType: 'replay',
          events: { 'run.regressed': true, 'run.completed': false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ])

      const { backfillSlackChannelRoutingRules } = await import(
        '../backfillSlackChannelRoutingRules.js'
      )
      const r = await backfillSlackChannelRoutingRules()
      expect(r.legacyGroupsMerged).toBe(1)
      expect(r.legacyRowsDeleted).toBe(1)

      // The winner survives with merged state.
      const survivors = await coll
        .find({ integrationId: 'int-1', applicationId: 'app-1', variantId: 'var-1' })
        .toArray()
      expect(survivors).toHaveLength(1)
      const winner = survivors[0]!
      expect(String(winner._id)).toBe('a-id') // lexicographically lowest
      expect(new Set(winner.runTypes as string[])).toEqual(
        new Set(['discovery', 'replay']),
      )
      // OR-union semantics: run.failed=true on a, run.regressed=true on
      // b ⇒ both ON; run.completed=false on b only ⇒ stays false.
      expect(winner.events).toEqual({
        'run.failed': true,
        'run.regressed': true,
        'run.completed': false,
      })
      // The legacy scalar is unset.
      expect(winner.runType).toBeUndefined()
    })
  },
)
