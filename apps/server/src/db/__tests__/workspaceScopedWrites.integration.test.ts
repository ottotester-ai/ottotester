/**
 * Writes to workspace-scoped models, against real Mongo through the real
 * create and update builders:
 *   - a request body with a Mongo operator (`$set`) or a dotted path
 *     (`config.token`) is refused by every plain create and update, and
 *     nothing is written;
 *   - an update can't move a record into another workspace, because
 *     `WORKSPACE_ID_FIELD` is immutable;
 *   - the startup backfill can still fill in a missing workspace id, and
 *     never moves one that is set.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-workspace-scoped-writes-integration'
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
const reachable = await probeMongo()

const { NonFieldKeyError } = await import('@server/db/scoped.js')
const variantRepo = await import('@server/domain/variants/variantRepository.js')
const suiteRepo = await import('@server/domain/testSuites/suiteRepository.js')
const scriptRepo = await import('@server/domain/testScripts/scriptRepository.js')
const runTemplateRepo = await import('@server/domain/runTemplates/runTemplateRepository.js')
const runRepo = await import('@server/domain/testRuns/runRepository.js')
const scheduledRunRepo = await import('@server/domain/scheduledRuns/scheduledRunRepository.js')
const applicationRepo = await import('@server/domain/applications/applicationRepository.js')
const { migrateDefaultWorkspace } = await import('@server/db/migrations/defaultWorkspace.js')
const { MIGRATION_WORKSPACE_NAME } = await import('@server/db/models/Workspace.js')

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const col = (model: string) => mongoose.model(model).collection
const OPERATOR = { $set: { name: 'changed', workspaceId: 'ws-other' } }
const DOTTED = { 'config.token': 'x' }

describe.skipIf(!reachable)('plain writes take field names only', () => {
  beforeEach(async () => {
    for (const m of ['Variant', 'TestSuite', 'TestScript', 'RunTemplate', 'TestRun', 'ScheduledRun']) await col(m).deleteMany({})
    const now = new Date()
    const base = { workspaceId: 'ws-1', name: 'orig', createdAt: now, updatedAt: now }
    await col('Variant').insertOne({ _id: 'v-1' as never, ...base })
    await col('TestSuite').insertOne({ _id: 's-1' as never, ...base })
    await col('TestScript').insertOne({ _id: 'sc-1' as never, ...base })
    await col('RunTemplate').insertOne({ _id: 't-1' as never, ...base })
    await col('TestRun').insertOne({ _id: 'r-1' as never, ...base })
    await col('ScheduledRun').insertOne({ _id: 'sr-1' as never, ...base })
  })

  const updates: Array<[string, string, string, (patch: Record<string, unknown>) => Promise<unknown>]> = [
    ['variants', 'Variant', 'v-1', (p) => variantRepo.updateOneByIdInWorkspace('v-1', 'ws-1', p)],
    ['test suites', 'TestSuite', 's-1', (p) => suiteRepo.updateOneByIdInWorkspace('s-1', 'ws-1', p)],
    ['test scripts', 'TestScript', 'sc-1', (p) => scriptRepo.updateOneByIdInWorkspace('sc-1', 'ws-1', p)],
    ['run templates', 'RunTemplate', 't-1', (p) => runTemplateRepo.updateOneByIdInWorkspace('t-1', 'ws-1', p)],
    ['schedules', 'ScheduledRun', 'sr-1', (p) => scheduledRunRepo.updateById('sr-1', p)],
  ]

  for (const [label, model, id, update] of updates) {
    it.each([['an operator', OPERATOR], ['a dotted path', DOTTED]])(`${label}: update refuses %s and writes nothing`, async (_k, patch) => {
      const before = await col(model).findOne({ _id: id as never })
      await expect(update(patch)).rejects.toBeInstanceOf(NonFieldKeyError)
      expect(await col(model).findOne({ _id: id as never })).toEqual(before)
    })
  }

  it.each([['an operator', OPERATOR], ['a dotted path', DOTTED]])('test runs: update refuses %s and writes nothing', async (_k, patch) => {
    const before = await col('TestRun').findOne({ _id: 'r-1' as never })
    expect(await runRepo.updateOneByIdInWorkspace('r-1', 'ws-1', patch)).toEqual({ kind: 'invalid' })
    expect(await col('TestRun').findOne({ _id: 'r-1' as never })).toEqual(before)
  })

  const creates: Array<[string, string, (extra: Record<string, unknown>) => Promise<unknown>]> = [
    ['variants', 'Variant', (x) => variantRepo.create({ _id: 'v-new', workspaceId: 'ws-1', applicationId: 'a', name: 'new', baseUrl: 'https://x', ...x } as never)],
    ['test suites', 'TestSuite', (x) => suiteRepo.create({ workspaceId: 'ws-1', applicationId: 'a', variantId: 'v', name: 'new', ...x } as never)],
    ['run templates', 'RunTemplate', (x) => runTemplateRepo.create({ kind: 'replay', workspaceId: 'ws-1', name: 'new', ...x } as never)],
    ['test runs', 'TestRun', (x) => runRepo.create({ _id: 'r-new', workspaceId: 'ws-1', name: 'new', ...x } as never)],
    ['schedules', 'ScheduledRun', (x) => scheduledRunRepo.create({ workspaceId: 'ws-1', name: 'new', ...x } as never)],
  ]
  for (const [label, model, create] of creates) {
    it.each([['an operator', OPERATOR], ['a dotted path', DOTTED]])(`${label}: create refuses %s and saves nothing`, async (_k, extra) => {
      await expect(create(extra)).rejects.toBeInstanceOf(NonFieldKeyError)
      expect(await col(model).countDocuments({ name: 'new' })).toBe(0)
    })
  }
})

describe.skipIf(!reachable)('a record stays in its workspace', () => {
  beforeEach(async () => {
    await col('Variant').deleteMany({})
    await col('Application').deleteMany({})
    const now = new Date()
    await col('Variant').insertOne({ _id: 'v-1' as never, workspaceId: 'ws-A', name: 'orig', createdAt: now, updatedAt: now })
    await col('Application').insertOne({ _id: 'app-1' as never, workspaceId: 'ws-A', name: 'Shop', createdAt: now, updatedAt: now })
  })

  it('an update naming another workspace saves the other fields and leaves the workspace', async () => {
    await variantRepo.updateOneByIdInWorkspace('v-1', 'ws-A', { workspaceId: 'ws-B', name: 'renamed' })
    expect(await col('Variant').findOne({ _id: 'v-1' as never })).toMatchObject({ workspaceId: 'ws-A', name: 'renamed' })
    expect(await variantRepo.findOneByIdInWorkspace('v-1', 'ws-B')).toBeNull()
  })

  it('the same holds for applications', async () => {
    await applicationRepo.updateOneByIdInWorkspace('app-1', 'ws-A', { workspaceId: 'ws-B', name: 'Storefront' })
    expect(await col('Application').findOne({ _id: 'app-1' as never })).toMatchObject({ workspaceId: 'ws-A', name: 'Storefront' })
  })
})

describe.skipIf(!reachable)('the startup backfill still fills a missing workspace', () => {
  beforeEach(async () => {
    await col('Variant').deleteMany({})
    await col('Workspace').deleteMany({})
    await col('Workspace').insertOne({ _id: 'ws-mig' as never, name: MIGRATION_WORKSPACE_NAME, createdAt: new Date(), updatedAt: new Date() })
    await col('Variant').insertMany([
      { _id: 'old-1' as never, name: 'old' },
      { _id: 'old-2' as never, name: 'old' },
      { _id: 'set-1' as never, name: 'set', workspaceId: 'ws-kept' },
    ])
  })

  it('fills missing ids, keeps a set one, and changes nothing on a rerun', async () => {
    const first = await migrateDefaultWorkspace()
    expect(first.perModel.find((m) => m.collection === col('Variant').collectionName)?.backfilled).toBe(2)
    expect(await col('Variant').findOne({ _id: 'old-1' as never })).toMatchObject({ workspaceId: 'ws-mig' })
    expect(await col('Variant').findOne({ _id: 'set-1' as never })).toMatchObject({ workspaceId: 'ws-kept' })
    const second = await migrateDefaultWorkspace()
    expect(second.perModel.every((m) => m.backfilled === 0)).toBe(true)
    expect(await col('Variant').findOne({ _id: 'set-1' as never })).toMatchObject({ workspaceId: 'ws-kept' })
  })
})
