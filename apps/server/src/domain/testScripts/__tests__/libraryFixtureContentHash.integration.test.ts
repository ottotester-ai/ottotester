/**
 * Real-Mongoose integration test for the library-fixture copy-on-select
 * persistence path.
 *
 * **Why this exists.** The bug it guards against was a schema-constraint
 * violation that a mocked-model test cannot catch: `TestScript.testCaseId`
 * is `required: true`, and Mongoose rejects the empty string on a required
 * string path. The old code created the script first with a placeholder
 * `testCaseId: ''` and backfilled later, so `findOrCreateByContentHash`'s
 * create branch threw at run kickoff for any library-bound fixture not
 * already persisted. Mongoose validators only fire against a live model,
 * which is exactly why the gap shipped — so this test drives the real
 * repository functions against a real connection.
 *
 * What this test pins:
 *   - `findOrCreateByContentHash` persists a fresh script carrying the
 *     real `testCaseId` (the create branch that used to throw).
 *   - `markScripted` links the script back to its fixture plan and flips
 *     the plan to 'scripted' with `writtenAt` stamped.
 *   - The reuse-by-hash branch returns the same row and repairs a
 *     differing `testCaseId` back-reference (absorbing the deleted
 *     `setTestCaseId` helper's behavior).
 *
 * **Skip-when-unreachable.** Mirrors the sibling integration tests: probe
 * Mongo at file load on the conventional dev port (27018), skip if absent.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { TestCase } from '@server/db/models/TestCase.js'

const TEST_DB = 'ottotester-library-fixture-content-hash-integration-test'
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

const WS = 'ws-1303'
const APP = 'app-1303'
const VARIANT = 'variant-1303'
const PLAN = 'plan-1303'

/** Create the fixture plan first, mirroring the production ordering in
 * `copyLibraryFixtureToVariant`: no `testScriptId`, status defaults to
 * 'planned'. */
async function makeFixturePlan(role: string) {
  return testCaseRepo.upsertFixturePlanByRole({
    workspaceId: WS,
    planId: PLAN,
    applicationId: APP,
    variantId: VARIANT,
    name: `Login as ${role}`,
    role,
    type: 'fixture',
  })
}

describe.skipIf(!mongoReachable)(
  'library-fixture content-hash persistence',
  () => {
    beforeEach(async () => {
      await TestScript.deleteMany({})
      await TestCase.deleteMany({})
    })

    it('persists a fresh script carrying the real testCaseId (the create branch that used to throw)', async () => {
      const tc = await makeFixturePlan('admin')
      expect(tc.testScriptId).toBeUndefined()
      expect(tc.status).toBe('planned')

      // Before the fix this threw: `TestScript validation failed:
      // testCaseId: Path \`testCaseId\` is required.`
      const script = await testScriptRepo.findOrCreateByContentHash({
        workspaceId: WS,
        applicationId: APP,
        variantId: VARIANT,
        testCaseId: tc._id,
        hash: 'hash-admin-v1',
        name: 'Login as admin',
        scriptCode: '// admin login spec',
        createdByRunId: 'run-1',
      })

      expect(script.testCaseId).toBe(tc._id)

      // Round-trip through Mongo, not just the in-memory document.
      const reread = await TestScript.findById(script._id).lean<{ testCaseId: string }>()
      expect(reread).not.toBeNull()
      expect(reread!.testCaseId).toBe(tc._id)
    })

    it('markScripted links the script to its plan and flips status to scripted', async () => {
      const tc = await makeFixturePlan('admin')
      const script = await testScriptRepo.findOrCreateByContentHash({
        workspaceId: WS,
        applicationId: APP,
        variantId: VARIANT,
        testCaseId: tc._id,
        hash: 'hash-admin-v1',
        name: 'Login as admin',
        scriptCode: '// admin login spec',
        createdByRunId: 'run-1',
      })

      await testCaseRepo.markScripted(tc._id, script._id)

      const reread = await TestCase.findById(tc._id).lean<{
        testScriptId?: string
        status: string
        writtenAt?: Date
      }>()
      expect(reread!.testScriptId).toBe(script._id)
      expect(reread!.status).toBe('scripted')
      expect(reread!.writtenAt).toBeInstanceOf(Date)
    })

    it('reuses an existing script by content hash and repairs a differing testCaseId', async () => {
      const tc1 = await makeFixturePlan('admin')
      const first = await testScriptRepo.findOrCreateByContentHash({
        workspaceId: WS,
        applicationId: APP,
        variantId: VARIANT,
        testCaseId: tc1._id,
        hash: 'hash-admin-v1',
        name: 'Login as admin',
        scriptCode: '// admin login spec',
        createdByRunId: 'run-1',
      })

      // Same hash, different testCaseId → returns the SAME row (dedup by
      // hash) but repairs the back-reference to the new id.
      const second = await testScriptRepo.findOrCreateByContentHash({
        workspaceId: WS,
        applicationId: APP,
        variantId: VARIANT,
        testCaseId: 'tc-different',
        hash: 'hash-admin-v1',
        name: 'Login as admin',
        scriptCode: '// admin login spec',
        createdByRunId: 'run-2',
      })

      expect(second._id).toBe(first._id)
      expect(second.testCaseId).toBe('tc-different')

      const count = await TestScript.countDocuments({ hash: 'hash-admin-v1' })
      expect(count).toBe(1)
    })
  },
)
