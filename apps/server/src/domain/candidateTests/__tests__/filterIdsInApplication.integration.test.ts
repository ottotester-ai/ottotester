/**
 * `filterIdsInApplication` — real-Mongoose behavior.
 *
 * This is the tenancy gate on per-run candidate picks. Picks once could
 * only reach the planner from a saved template, which is resolved
 * through a workspace-gated route, so the ids were vouched for by the time
 * anyone read them. Picks now arrive in a request body, and a request body is
 * vouched for by nothing.
 *
 * The builder tests cover the WIRING — that the builder calls this and honors
 * the answer — with the repository mocked. They cannot cover the query itself,
 * and the query is the part that actually enforces the rule. A filter that
 * silently matched everything would pass every one of those tests.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-candidate-pick-scope'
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
  describe.skip('filterIdsInApplication — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const { filterIdsInApplication } = await import(
    '@server/domain/candidateTests/candidateTestRepository.js'
  )
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-scope'
  const APP = 'app-scope'

  async function seed(
    id: string,
    over: Partial<{ workspaceId: string; applicationId: string; active: boolean }> = {},
  ): Promise<string> {
    await CandidateTest.create({
      _id: id,
      workspaceId: over.workspaceId ?? WS,
      applicationId: over.applicationId ?? APP,
      name: id,
      description: 'seeded',
      tags: [],
      source: 'proposed',
      active: over.active ?? true,
      contentHash: `h-${id}`,
      proposerVersion: 'propose-candidates@1',
    })
    return id
  }

  describe('filterIdsInApplication — real-Mongoose integration', () => {
    beforeEach(async () => {
      await CandidateTest.deleteMany({})
    })

    afterAll(async () => {
      await mongoose.connection.dropDatabase()
      await mongoose.disconnect()
    })

    it('keeps ids that belong to this app in this workspace', async () => {
      await seed('a')
      await seed('b')
      expect(await filterIdsInApplication(['a', 'b'], WS, APP)).toEqual(['a', 'b'])
    })

    it('drops an id from another workspace', async () => {
      await seed('mine')
      await seed('theirs', { workspaceId: 'ws-other' })
      expect(await filterIdsInApplication(['mine', 'theirs'], WS, APP)).toEqual(['mine'])
    })

    it('drops an id from another application in the same workspace', async () => {
      await seed('mine')
      await seed('other-app', { applicationId: 'app-other' })
      expect(await filterIdsInApplication(['mine', 'other-app'], WS, APP)).toEqual(['mine'])
    })

    it('drops an archived candidate', async () => {
      await seed('live')
      await seed('archived', { active: false })
      expect(await filterIdsInApplication(['live', 'archived'], WS, APP)).toEqual(['live'])
    })

    it('drops an id that does not exist at all', async () => {
      await seed('real')
      expect(await filterIdsInApplication(['real', 'invented'], WS, APP)).toEqual(['real'])
    })

    it('preserves the caller order rather than Mongo emit order', async () => {
      // The planner treats the pick list as priority order, so re-ordering it
      // would quietly re-rank the operator's choices.
      await seed('a')
      await seed('b')
      await seed('c')
      expect(await filterIdsInApplication(['c', 'a', 'b'], WS, APP)).toEqual(['c', 'a', 'b'])
    })

    it('returns nothing for an empty list without querying', async () => {
      expect(await filterIdsInApplication([], WS, APP)).toEqual([])
    })
  })
}
