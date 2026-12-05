/**
 * Provides labels on normal tests, against real Mongoose (ADR 0041).
 *
 * Only a real index can refuse a second provider, and only a real document
 * can reach `upsertByName`'s overwrite branch, so a mocked model reaches
 * none of this:
 *
 *   - the startup index sync drops the old setup-step-only label index and
 *     builds the one that covers both types;
 *   - one label per variant, whichever type provides it;
 *   - `upsertByName` writes a label on its overwrite branch, as `create`
 *     does, and keeps the saved one when the plan leaves it out;
 *   - the provider reads `findProvidersForVariant` and
 *     `findProviderByStateId` cover both types, and `addStateIdIfAbsent`
 *     never moves a label.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-prerequisite-labels-integration-test'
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
  describe.skip('Provides labels on normal tests: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = { workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1' }
  const row = (name: string, extra: Record<string, unknown> = {}) => testCaseRepo.create({ ...base, name, ...extra } as never)

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await TestCase.deleteMany({})
    await TestCase.syncIndexes()
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('the label index', () => {
    it('is swapped at startup: the old setup-step-only index is dropped and the one for both types built', async () => {
      await TestCase.collection.dropIndex('variantId_1_stateId_1_unique')
      await TestCase.collection.createIndex(
        { variantId: 1, type: 1, stateId: 1 },
        { unique: true, partialFilterExpression: { type: 'fixture', stateId: { $exists: true, $type: 'string' } }, name: 'variantId_1_type_1_stateId_1_unique' },
      )

      await TestCase.syncIndexes()

      const names = (await TestCase.collection.indexes()).map(i => i.name)
      expect(names).toContain('variantId_1_stateId_1_unique')
      expect(names).not.toContain('variantId_1_type_1_stateId_1_unique')
    })

    it('refuses a second provider of one label in a variant, whichever type provides it', async () => {
      await row('Leave is pending', { type: 'fixture', stateId: 'leave:pending' })
      await expect(row('Make a pending leave request', { type: 'test', stateId: 'leave:pending' }))
        .rejects.toMatchObject({ code: 11000 })
      // Another variant may use the same label.
      await testCaseRepo.create({ ...base, variantId: 'variant-2', name: 'Make a pending leave request', type: 'test', stateId: 'leave:pending' } as never)
      // Tests with no label are unaffected.
      await row('Search the directory')
      await row('Open the dashboard')
      expect(await TestCase.countDocuments({})).toBe(4)
    })
  })

  describe('upsertByName', () => {
    it('writes a label on the overwrite branch, and keeps the saved one when the plan leaves it out', async () => {
      const first = await testCaseRepo.upsertByName({ ...base, name: 'Create an employee' } as never)
      expect(first.stateId).toBeUndefined()

      const labelled = await testCaseRepo.upsertByName({ ...base, name: 'Create an employee', stateId: 'employee:exists' } as never)
      expect(labelled._id).toBe(first._id)
      expect(labelled.stateId).toBe('employee:exists')

      const again = await testCaseRepo.upsertByName({ ...base, name: 'Create an employee' } as never)
      expect(again.stateId).toBe('employee:exists')
    })

    it('saves own copies on both branches: written when sent, cleared by an empty list, kept when left out', async () => {
      const copies = [{ stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'city', value: 'Houston' }, { stateId: 'employee:exists', key: 'note', value: '' }] }]
      const created = await testCaseRepo.upsertByName({ ...base, name: 'Terminate an employee', ownCopies: copies } as never)
      expect((await testCaseRepo.findById(created._id))?.ownCopies).toEqual(copies)

      await testCaseRepo.upsertByName({ ...base, name: 'Terminate an employee' } as never)
      expect((await testCaseRepo.findById(created._id))?.ownCopies).toEqual(copies)

      await testCaseRepo.upsertByName({ ...base, name: 'Terminate an employee', ownCopies: [{ stateId: 'employee:active' }] } as never)
      expect((await testCaseRepo.findById(created._id))?.ownCopies).toEqual([{ stateId: 'employee:active' }])

      await testCaseRepo.upsertByName({ ...base, name: 'Terminate an employee', ownCopies: [] } as never)
      expect((await testCaseRepo.findById(created._id))?.ownCopies).toBeUndefined()

      await testCaseRepo.setOwnCopies(created._id, copies)
      expect((await testCaseRepo.findById(created._id))?.ownCopies).toEqual(copies)
    })
  })

  describe('provider reads', () => {
    it('lists providers of both types with the labels their links point to', async () => {
      const signIn = await row('Sign in as Admin', { type: 'fixture', role: 'Admin' })
      const exists = await row('Create an employee', { stateId: 'employee:exists', dependencies: [signIn._id] })
      await row('Make the employee active', { stateId: 'employee:active', dependencies: [signIn._id, exists._id] })
      await row('Leave is pending', { type: 'fixture', stateId: 'leave:pending' })
      await row('Search the directory', { dependencies: [signIn._id] })

      const providers = await testCaseRepo.findProvidersForVariant(base.variantId)
      // Rows written within one millisecond share a creation time, so the
      // order is compared by label.
      expect(providers.map(p => ({ name: p.name, type: p.type, stateId: p.stateId, requires: p.requires }))
        .sort((a, b) => a.stateId.localeCompare(b.stateId))).toEqual([
        { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: ['employee:exists'] },
        { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [] },
        { name: 'Leave is pending', type: 'fixture', stateId: 'leave:pending', requires: [] },
      ])
      expect((await testCaseRepo.findProviderByStateId(base.variantId, 'employee:active'))?.name).toBe('Make the employee active')
      expect((await testCaseRepo.findProviderByStateId(base.variantId, 'leave:pending'))?.name).toBe('Leave is pending')
      expect(await testCaseRepo.findProviderByStateId(base.variantId, 'order:paid')).toBeNull()

      const dependents = await testCaseRepo.findDependentsOf(base.variantId, [exists._id])
      expect(dependents.map(d => d.name)).toEqual(['Make the employee active'])
    })

    it('adds a label to a test that has none, and never replaces one', async () => {
      const plain = await row('Create an employee')
      const labelled = await row('Make the employee active', { stateId: 'employee:active' })

      expect(await testCaseRepo.addStateIdIfAbsent(plain._id, 'employee:exists')).toBe(true)
      expect(await testCaseRepo.addStateIdIfAbsent(labelled._id, 'employee:other')).toBe(false)

      expect((await testCaseRepo.findById(plain._id))?.stateId).toBe('employee:exists')
      expect((await testCaseRepo.findById(labelled._id))?.stateId).toBe('employee:active')
    })

    it('saves a from and a handOn field, and describes a provider\'s fields without their values', async () => {
      const exists = await row('Create an employee', {
        stateId: 'employee:exists',
        plannedDataFields: [
          { key: 'employeeFirstName', value: 'Ada', source: 'fill', freshPerRun: true },
          { key: 'employeeId', source: 'handOn' },
          { key: 'photo', source: 'fill', kind: 'file' },
        ],
      })
      const active = await row('Make the employee active', {
        stateId: 'employee:active',
        dependencies: [exists._id],
        plannedDataFields: [{ key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } }],
      })

      // Real Mongoose keeps both: a field missing from the subschema is stripped.
      expect((await testCaseRepo.findById(active._id))?.plannedDataFields).toEqual([
        { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
      ])
      const providers = await testCaseRepo.findProvidersForVariant(base.variantId)
      expect(Object.fromEntries(providers.map(p => [p.stateId, p.fields]))).toEqual({
        'employee:exists': [
          { key: 'employeeFirstName', source: 'fill', kind: 'text', hasFrom: false },
          { key: 'employeeId', source: 'handOn', kind: 'text', hasFrom: false },
          { key: 'photo', source: 'fill', kind: 'file', hasFrom: false },
        ],
        'employee:active': [{
          key: 'employeeFirstName', source: 'fill', kind: 'text', hasFrom: true,
          from: { stateId: 'employee:exists', key: 'employeeFirstName' },
        }],
      })
    })

    it('hands the run groups each dependent\'s own copies', async () => {
      const create = await row('Create an employee', { stateId: 'employee:exists' })
      await row('Terminate an employee', { dependencies: [create._id], ownCopies: [{ stateId: 'employee:exists' }] })
      await row('Update an employee', { dependencies: [create._id] })

      const { dependents } = await testCaseRepo.findProvidersWithDependents(base.variantId)
      expect(Object.fromEntries(dependents.map(d => [d.name, d.ownCopies]))).toEqual({
        'Terminate an employee': [{ stateId: 'employee:exists' }],
        'Update an employee': undefined,
      })
    })
  })
}
