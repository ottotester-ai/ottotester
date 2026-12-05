/**
 * `TestCase` timestamps — real-Mongoose behavior.
 *
 * The model used to declare `createdAt` / `updatedAt` as plain fields with
 * `default: Date.now`, so every write had to remember to bump `updatedAt` by
 * hand. Of the 23 write operations against the model, roughly 8 did. The
 * others left the field holding whatever the last remembering write set,
 * which is why a "last changed" date built on it would have been confidently
 * wrong. `{ timestamps: true }` moved that to Mongoose.
 *
 * This has to be an INTEGRATION test. The thing under test is schema
 * behavior — Mongoose injecting `$set.updatedAt` into an update that says
 * nothing about timestamps — and a mocked model cannot inject anything.
 *
 * It also has to use a BARE `updateOne` rather than a repository call.
 * Writes happen outside `caseRepository` (`routes/testCases.ts` and
 * `routes/testPlans.ts` both hit the model directly), so a test that went
 * through the repository would pass while those paths stayed broken —
 * exactly the regression this guards.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-testcase-timestamps'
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
  describe.skip('TestCase timestamps — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-testcase-timestamps'
  let seq = 0

  /** A minimally valid TestCase. Only the required fields matter here; the
   * timestamps are deliberately NOT passed, because proving they appear
   * without being asked for is half the point. */
  async function makeCase(): Promise<string> {
    const id = `tc-${++seq}`
    await TestCase.create({
      _id: id,
      workspaceId: WS,
      planId: 'plan-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      name: `case ${seq}`,
    })
    return id
  }

  /** Read the two fields straight off the document, bypassing any repository
   * shaping that might fill them in on the way out. */
  async function stamps(id: string): Promise<{ createdAt: Date; updatedAt: Date }> {
    const row = await TestCase.findById(id).lean<{ createdAt: Date; updatedAt: Date }>().exec()
    if (!row) throw new Error(`missing ${id}`)
    return { createdAt: row.createdAt, updatedAt: row.updatedAt }
  }

  describe('TestCase timestamps — real-Mongoose integration', () => {
    beforeEach(async () => {
      await TestCase.deleteMany({ workspaceId: WS })
    })

    afterAll(async () => {
      await mongoose.connection.dropDatabase()
      await mongoose.disconnect()
    })

    it('sets both on insert without being asked', async () => {
      const id = await makeCase()
      const { createdAt, updatedAt } = await stamps(id)
      expect(createdAt).toBeInstanceOf(Date)
      expect(updatedAt).toBeInstanceOf(Date)
    })

    it('moves updatedAt on a bare updateOne that never mentions it', async () => {
      const id = await makeCase()
      const before = await stamps(id)

      // The whole guard. This is the shape of the ~15 write paths that never
      // set the field: an ordinary `$set` of some unrelated column.
      await new Promise(r => setTimeout(r, 15))
      await TestCase.updateOne({ _id: id }, { $set: { description: 'changed' } })

      const after = await stamps(id)
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    })

    it('leaves createdAt alone when the row changes', async () => {
      const id = await makeCase()
      const before = await stamps(id)

      await new Promise(r => setTimeout(r, 15))
      await TestCase.updateOne({ _id: id }, { $set: { description: 'changed again' } })

      const after = await stamps(id)
      expect(after.createdAt.getTime()).toBe(before.createdAt.getTime())
    })

    it('moves updatedAt through updateMany too', async () => {
      // `caseRepository` resets statuses in bulk via `updateMany`, and that
      // path never set the field either.
      const id = await makeCase()
      const before = await stamps(id)

      await new Promise(r => setTimeout(r, 15))
      await TestCase.updateMany({ workspaceId: WS }, { $set: { status: 'planned' } })

      const after = await stamps(id)
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    })
  })
}
