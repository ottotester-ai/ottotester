/**
 * Real-Mongoose integration test for the flattenTestFilePaths migration:
 * seed foldered / fixture / flat / unsafe cases, run it, and assert
 * the database ended up flattened correctly, the rollback snapshot was
 * written, and a re-run is a no-op. The git re-materialize
 * (`syncApplicationToMain`) is mocked to a spy — the migration's own contract
 * is the database transform; the git refresh is covered by appRepo's tests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'

const { syncSpy } = vi.hoisted(() => ({ syncSpy: vi.fn() }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  syncApplicationToMain: syncSpy,
}))

import { flattenTestFilePaths } from '../flattenTestFilePaths.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-flatten-migration-integration'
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

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[flattenTestFilePaths.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const spec = (imp: string) =>
  `import { test } from '@playwright/test'\n${imp}\ntest('x', async () => {})\n`

suite('flattenTestFilePaths — real Mongoose', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    // Build the unique indexes (esp. testscripts' applicationId+variantId+hash)
    // so the seed faithfully hits the same constraints CI enforces.
    await Promise.all([TestCase.init(), TestScript.init()])
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    const db = mongoose.connection.db!
    await Promise.all([
      db.collection('testcases').deleteMany({}),
      db.collection('testscripts').deleteMany({}),
      db.collection('applications').deleteMany({}),
      db.collection('flattentestfilepaths_rollback').deleteMany({}),
    ])
    syncSpy.mockReset()
    syncSpy.mockResolvedValue({ committed: true, sha: 'deadbeef' })
  })

  async function seedBaseline() {
    const db = mongoose.connection.db!
    await db.collection('applications').insertOne({ _id: 'app-a', name: 'App A', workspaceId: 'ws-1' } as never)
    await db.collection('testcases').insertMany([
      { _id: 'tc-1', name: 'foo', file: 'tests/search/foo.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
      { _id: 'tc-fix', name: 'login', file: 'tests/_fixtures/login.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
      { _id: 'tc-flat', name: 'bar', file: 'tests/bar.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
      { _id: 'tc-unsafe', name: 'baz', file: 'tests/deep/baz.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
    ] as never)
    await db.collection('testscripts').insertMany([
      { _id: 's-1', testCaseId: 'tc-1', applicationId: 'app-a', variantId: 'v-1', hash: 'h1', scriptCode: spec("import { totp } from '../totp'") },
      { _id: 's-fix', testCaseId: 'tc-fix', applicationId: 'app-a', variantId: 'v-1', hash: 'h2', scriptCode: spec("import { totp } from '../totp'") },
      { _id: 's-unsafe', testCaseId: 'tc-unsafe', applicationId: 'app-a', variantId: 'v-1', hash: 'h3', scriptCode: spec("import { r } from '../../root'") },
    ] as never)
  }

  const fileOf = async (id: string) =>
    (await mongoose.connection.db!.collection('testcases').findOne({ _id: id as never }))?.file
  const codeOf = async (id: string) =>
    (await mongoose.connection.db!.collection('testscripts').findOne({ _id: id as never }))?.scriptCode as string

  it('flattens foldered non-fixture cases + rewrites their imports; leaves fixtures/flat/unsafe alone', async () => {
    await seedBaseline()
    const res = await flattenTestFilePaths()

    expect(res.casesFoldered).toBe(2) // tc-1 + tc-unsafe
    expect(res.casesFlattened).toBe(1) // tc-1 only
    expect(res.scriptsRewritten).toBe(1)
    expect(res.skippedUnhandledImport).toBe(1) // tc-unsafe

    expect(await fileOf('tc-1')).toBe('tests/foo.spec.ts')
    expect(await codeOf('s-1')).toContain("from './totp'")
    expect(await codeOf('s-1')).not.toContain("from '../")

    // fixture, already-flat, and unsafe all untouched
    expect(await fileOf('tc-fix')).toBe('tests/_fixtures/login.spec.ts')
    expect(await codeOf('s-fix')).toContain("from '../totp'")
    expect(await fileOf('tc-flat')).toBe('tests/bar.spec.ts')
    expect(await fileOf('tc-unsafe')).toBe('tests/deep/baz.spec.ts')
    expect(await codeOf('s-unsafe')).toContain("from '../../root'")

    // rollback snapshot written (only for the changed pair) + app re-synced
    const rb = await mongoose.connection.db!.collection('flattentestfilepaths_rollback').find({}).toArray()
    expect(rb).toHaveLength(1)
    expect(rb[0].oldFile).toBe('tests/search/foo.spec.ts')
    expect(res.rollbackCollection).toBe('flattentestfilepaths_rollback')
    expect(syncSpy).toHaveBeenCalledTimes(1)
  })

  it('is idempotent — a second run flattens nothing and writes no snapshot', async () => {
    await seedBaseline()
    await flattenTestFilePaths()
    await mongoose.connection.db!.collection('flattentestfilepaths_rollback').deleteMany({})

    const res2 = await flattenTestFilePaths()
    expect(res2.casesFlattened).toBe(0)
    expect(res2.casesFoldered).toBe(1) // only the unsafe one remains foldered
    expect(res2.rollbackCollection).toBeNull()
    const rb = await mongoose.connection.db!.collection('flattentestfilepaths_rollback').countDocuments({})
    expect(rb).toBe(0)
  })

  it('ABORTS on a same-variant path collision and writes nothing', async () => {
    const db = mongoose.connection.db!
    await db.collection('applications').insertOne({ _id: 'app-a', name: 'App A', workspaceId: 'ws-1' } as never)
    await db.collection('testcases').insertMany([
      { _id: 'c1', name: 'dup-a', file: 'tests/a/dup.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
      { _id: 'c2', name: 'dup-b', file: 'tests/b/dup.spec.ts', variantId: 'v-1', applicationId: 'app-a' },
    ] as never)

    const res = await flattenTestFilePaths()
    expect(res.aborted).toBe(true)
    expect(res.casesFlattened).toBe(0)
    expect(await fileOf('c1')).toBe('tests/a/dup.spec.ts')
    expect(await fileOf('c2')).toBe('tests/b/dup.spec.ts')
    expect(syncSpy).not.toHaveBeenCalled()
  })
})
