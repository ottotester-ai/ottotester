/**
 * The file OttoTester keeps for itself (`reservedSpecFile.ts`), refused on
 * every write that can set a test's file, against real Mongoose. An update
 * skips the schema's own check, and a bulk insert skips the repository's,
 * so only a real model reaches both. And the read a run makes first, for a
 * test saved with the file before any of this. A file outside the tests
 * folder is refused on the same writes.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { isReservedSpecFile, isUnsafeSpecFile, RESERVED_SPEC_FILE_MESSAGE, SEED_SPEC_PATH, UNSAFE_SPEC_FILE_MESSAGE } from '@server/db/models/reservedSpecFile.js'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({ resolveLoginForRole: async () => undefined }))

/** Every way the path can be spelled that a file system may treat as one. */
const SPELLINGS = [SEED_SPEC_PATH, 'tests/_OttoTester-Seed.spec.ts', 'tests\\_ottotester-seed.spec.ts', './tests//_ottotester-seed.spec.ts', 'tests/admin/../_ottotester-seed.spec.ts', ' tests/_ottotester-seed.spec.ts ']

describe('isReservedSpecFile', () => {
  it.each(SPELLINGS)('knows the path as %j', (file) => {
    expect(isReservedSpecFile(file)).toBe(true)
  })

  it.each([
    'tests/seed.spec.ts', 'tests/seed-list-search.spec.ts', 'tests/admin/_ottotester-seed.spec.ts', '_ottotester-seed.spec.ts',
    'tests/ottotester-seed.spec.ts', 'tests/_ottotester-seed.spec.tsx', '', undefined, null, 5,
  ])('leaves %j to a person', (file) => {
    expect(isReservedSpecFile(file)).toBe(false)
  })
})

/** Files that would put a spec outside the run folder, or in its output
 * folder, where test code may write. */
const UNSAFE = ['out/x.spec.ts', 'OUT/x.spec.ts', 'out\\x.spec.ts', './out/x.spec.ts', 'out//x.spec.ts', './/out/x.spec.ts', 'tests/../out/x.spec.ts',
  '.auth/x.spec.ts', '.AUTH/x.spec.ts', '.auth\\x.spec.ts', './.auth/x.spec.ts', '.auth//x.spec.ts', '/etc/cron.d/x.spec.ts', '../outside.spec.ts', 'tests/../../outside.spec.ts', 'tests\\..\\..\\outside.spec.ts', 'C:\\x.spec.ts', 'c:x.spec.ts', '\\\\host\\share\\x.spec.ts', '.', './', 'tests/']

describe('isUnsafeSpecFile', () => {
  it.each(UNSAFE)('refuses %j', (file) => {
    expect(isUnsafeSpecFile(file)).toBe(true)
  })

  it.each(['tests/login.spec.ts', 'tests/admin/users.spec.ts', 'tests\\admin\\users.spec.ts', 'tests/a..b.spec.ts', '..login.spec.ts', 'tests/out/x.spec.ts', 'tests/.auth/x.spec.ts', 'output/x.spec.ts', 'auth/x.spec.ts', '', undefined, null])('allows %j', (file) => {
    expect(isUnsafeSpecFile(file)).toBe(false)
  })
})

const TEST_DB = 'ottotester-reserved-spec-file-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

if (!mongoReachable) {
  describe.skip('a test with the reserved file: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = { workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1' }
  const refused = { name: 'ValidationError', message: expect.stringContaining(RESERVED_SPEC_FILE_MESSAGE) }

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await TestCase.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('a save that gives a test the reserved file', () => {
    it.each(SPELLINGS)('is refused when it creates one (%j), and nothing is saved', async (file) => {
      await expect(testCaseRepo.create({ ...base, name: 'Search', file } as never)).rejects.toMatchObject(refused)
      await expect(testCaseRepo.upsertByName({ ...base, name: 'Search', file } as never)).rejects.toMatchObject(refused)
      expect(await TestCase.countDocuments({})).toBe(0)
    })

    it('is refused when a plan, a copy or a setup step replaces a saved one, which keeps its file', async () => {
      const file = SEED_SPEC_PATH
      const test = await testCaseRepo.create({ ...base, name: 'Search', file: 'tests/search.spec.ts' } as never)
      const signIn = await testCaseRepo.create({ ...base, name: 'Log in', type: 'fixture', role: 'Admin', file: 'tests/_fixtures/admin.spec.ts' } as never)
      const setup = await testCaseRepo.create({ ...base, name: 'Open a leave', type: 'fixture', stateId: 'leave:open', file: 'tests/_fixtures/leave.spec.ts' } as never)

      await expect(testCaseRepo.upsertByName({ ...base, name: 'Search', file } as never)).rejects.toMatchObject(refused)
      await expect(testCaseRepo.overwrite(test._id, { ...test, file })).rejects.toMatchObject(refused)
      await expect(testCaseRepo.upsertFixturePlanByRole({ ...base, name: 'Log in', role: 'Admin', file } as never)).rejects.toMatchObject(refused)
      await expect(testCaseRepo.upsertFixturePlanByStateId({ ...base, name: 'Open a leave', stateId: 'leave:open', file } as never)).rejects.toMatchObject(refused)

      const files = await TestCase.find({}).select('file').lean<Array<{ _id: string; file: string }>>()
      expect(new Map(files.map(f => [f._id, f.file]))).toEqual(new Map([
        [test._id, 'tests/search.spec.ts'], [signIn._id, 'tests/_fixtures/admin.spec.ts'], [setup._id, 'tests/_fixtures/leave.spec.ts'],
      ]))
    })

    it('is refused in a bulk copy, whose other rows aren\'t saved either', async () => {
      const row = (name: string, file: string) => ({ _id: name, ...base, name, file })
      await expect(TestCase.insertMany([row('Search', 'tests/search.spec.ts'), row('Start', SEED_SPEC_PATH)])).rejects.toMatchObject({ name: 'ValidationError' })
      expect(await TestCase.countDocuments({})).toBe(0)
    })

    it('is held back by an import', () => {
      const row = { _id: 't-1', ...base, name: 'Start', mcpSteps: [], snapshots: [] }
      expect(testCaseRepo.fieldRefused({ ...row, file: SEED_SPEC_PATH })).toBe('file')
      expect(testCaseRepo.fieldRefused({ ...row, file: 'tests/start.spec.ts' })).toBeNull()
    })
  })

  describe('a test saved with an unsafe file before it was refused', () => {
    it('is found for the run to stop on, and only on its own variant', async () => {
      await testCaseRepo.create({ ...base, name: 'Search', file: 'tests/search.spec.ts' } as never)
      await testCaseRepo.create({ ...base, name: 'Layout', file: 'tests/layout.spec.ts' } as never)
      const old = await testCaseRepo.create({ ...base, name: 'Old', file: 'tests/old.spec.ts' } as never)
      const other = await testCaseRepo.create({ ...base, variantId: 'variant-2', name: 'Other', file: 'tests/other.spec.ts' } as never)
      await TestCase.collection.updateOne({ _id: old._id as never }, { $set: { file: '.auth/old.spec.ts' } })
      await TestCase.collection.updateOne({ _id: other._id as never }, { $set: { file: 'out/other.spec.ts' } })
      expect((await testCaseRepo.findWithUnsafeSpecFile('variant-1')).map(t => t.name)).toEqual(['Old'])
    })

    it('comes back through a restore of its saved copy, and only that', async () => {
      const test = await testCaseRepo.create({ ...base, name: 'Search', file: 'tests/search.spec.ts' } as never)
      const saved = { ...test, file: 'out/search.spec.ts' }
      await expect(testCaseRepo.overwrite(test._id, saved)).rejects.toMatchObject({ name: 'ValidationError' })
      expect(await testCaseRepo.overwrite(test._id, saved, { restoringSavedCopy: true })).toBe(true)
      expect((await TestCase.findById(test._id).lean<{ file: string }>())!.file).toBe('out/search.spec.ts')
    })
  })

  describe('a save that gives a test a file outside the tests folder', () => {
    const unsafe = { name: 'ValidationError', message: expect.stringContaining(UNSAFE_SPEC_FILE_MESSAGE) }

    it.each(UNSAFE)('is refused when it creates or replaces one (%j), and nothing changes', async (file) => {
      await expect(testCaseRepo.create({ ...base, name: 'Search', file } as never)).rejects.toMatchObject(unsafe)
      const test = await testCaseRepo.create({ ...base, name: 'Search', file: 'tests/search.spec.ts' } as never)
      await expect(testCaseRepo.upsertByName({ ...base, name: 'Search', file } as never)).rejects.toMatchObject(unsafe)
      await expect(testCaseRepo.overwrite(test._id, { ...test, file })).rejects.toMatchObject(unsafe)
      const files = await TestCase.find({}).select('file').lean<Array<{ file: string }>>()
      expect(files.map(f => f.file)).toEqual(['tests/search.spec.ts'])
    })

    it('is refused in a bulk copy, and held back by an import', async () => {
      const row = { _id: 't-1', ...base, name: 'Start', mcpSteps: [], snapshots: [] }
      await expect(TestCase.insertMany([{ ...row, file: '../outside.spec.ts' }])).rejects.toMatchObject({ name: 'ValidationError' })
      expect(await TestCase.countDocuments({})).toBe(0)
      expect(testCaseRepo.fieldRefused({ ...row, file: '/etc/x.spec.ts' })).toBe('file')
    })
  })

  describe('a test saved with the reserved file before it was refused', () => {
    it('is found for its own variant only, whatever the file\'s letter case', async () => {
      const saved = (id: string, variantId: string, file: string) => ({ _id: id, ...base, variantId, name: id, file, createdAt: new Date() })
      // As an earlier release wrote it: past the checks.
      await TestCase.collection.insertMany([
        saved('old', 'variant-1', 'tests/_OTTOTESTER-seed.spec.ts'),
        saved('nested', 'variant-1', 'tests/admin/_ottotester-seed.spec.ts'),
        saved('other', 'variant-2', SEED_SPEC_PATH),
        saved('seed', 'variant-1', 'tests/seed.spec.ts'),
      ] as never)
      expect((await testCaseRepo.findWithReservedSpecFile('variant-1')).map(r => r._id)).toEqual(['old'])
    })
  })
}
