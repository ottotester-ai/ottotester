/**
 * Importing Test Data from another variant, against real Mongoose and a
 * real file store on disk.
 *
 * Real Mongo because what this has to prove only exists against real
 * rows: the unique (variant, original set) index that stops a second copy,
 * an insert racing another insert, a guarded update that adds columns,
 * and credentials stored with their secrets still encrypted. Real files
 * because a copy's uploaded files must be its own bytes, still readable
 * after the original set and its files are gone.
 *
 * One module function is wrapped so a test can make the import stop
 * partway: the copy of the Nth set.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-import-data'

const fail = vi.hoisted(() => ({ setCopyAt: 0, setCopies: 0 }))

vi.mock('@server/domain/testDataSets/index.js', async importOriginal => {
  const real = await importOriginal<typeof import('@server/domain/testDataSets/index.js')>()
  return {
    ...real,
    copySetToVariant: async (...args: Parameters<typeof real.copySetToVariant>) => {
      fail.setCopies += 1
      if (fail.setCopyAt > 0 && fail.setCopies === fail.setCopyAt) throw new Error('write refused')
      return real.copySetToVariant(...args)
    },
  }
})

// A Set write keeps the repositories current; here it only records which
// Sets were reported.
const reported = vi.hoisted(() => ({ setIds: [] as string[] }))
vi.mock('@server/infrastructure/git/appRepo.js', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/infrastructure/git/appRepo.js')>()),
  keepTestDataCurrent: async (_ws: string, refs: { setIds?: string[] }) => {
    reported.setIds.push(...(refs.setIds ?? []))
  },
}))

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

const WS = 'ws-import'
// File keys take only hex digits and hyphens, as a real organization id has.
const ORG = 'a1b2c3d4-0000-4000-8000-00000000000a'
const APP = 'app-import'
const LOCAL = 'var-local'
const DEV = 'var-dev'
const STG = 'var-stg'
const USER = 'u-importer'
const variants = {
  local: { _id: LOCAL, name: 'Local', applicationId: APP, baseUrl: 'http://localhost:3000' },
  dev: { _id: DEV, name: 'Hosted dev', applicationId: APP, baseUrl: 'https://dev.acme.test' },
  stg: { _id: STG, name: 'Staging', applicationId: APP, baseUrl: 'https://staging.acme.test' },
}

let fileDir = ''

async function mods() {
  const repo = await import('@server/domain/testDataSets/index.js')
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { TestData } = await import('@server/db/models/TestData.js')
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { encryptSecret, decryptSecret } = await import('@server/infrastructure/crypto/secretField.js')
  const { DiskSharedSetFileStore } = await import('@server/infrastructure/runArtifacts/index.js')
  const { importTestData } = await import('../importTestData.js')
  return { repo, TestDataSet, TestData, TestCase, encryptSecret, decryptSecret, DiskSharedSetFileStore, importTestData }
}

async function store() {
  const { DiskSharedSetFileStore } = await mods()
  return new DiskSharedSetFileStore(fileDir)
}

async function runImport(
  from: typeof variants.local,
  to: typeof variants.local,
  opts: { copyCredentials?: boolean; store?: import('@server/infrastructure/runArtifacts/index.js').SharedSetFileStore } = {},
) {
  const { importTestData } = await mods()
  return importTestData(
    { workspaceId: WS, orgId: ORG, source: from, target: to, actorUserId: USER, copyCredentials: opts.copyCredentials ?? true },
    { store: opts.store ?? await store() },
  )
}

/** A Local set with two rows, both used, and the given extra columns. */
async function addSet(name: string, variantId: string | null = LOCAL): Promise<string> {
  const { repo } = await mods()
  const set = await repo.createTestDataSet({
    workspaceId: WS,
    name,
    createdBy: 'u-owner',
    ...(variantId ? { variantId, applicationId: APP } : {}),
    columns: [
      { name: 'email', type: 'string', sensitive: false },
      { name: 'password', type: 'string', sensitive: true },
    ],
  })
  await repo.appendRowsBulk(WS, set._id, [
    { id: 'row-1', values: { email: 'ann@acme.test', password: 'a1' }, consumed: true },
    { id: 'row-2', values: { email: 'bo@acme.test', password: 'b2' }, consumed: true },
  ])
  return set._id
}

/** Add a file column to a set, with one stored file on row-1. */
async function addFile(setId: string, bytes: Buffer): Promise<{ columnId: string; sha: string }> {
  const { repo, TestDataSet } = await mods()
  await repo.addColumn(WS, setId, { name: 'photo', type: 'file' })
  const set = await TestDataSet.findById(setId).lean()
  const columnId = set!.columns.find(c => c.name === 'photo')!.id!
  const sha = createHash('sha256').update(bytes).digest('hex')
  await (await store()).put(ORG, setId, columnId, sha, 'image/png', bytes)
  await TestDataSet.collection.updateOne(
    { _id: setId as never, 'rows.id': 'row-1' },
    { $set: { [`rows.$.fileValues.${columnId}`]: { sha256: sha, size: bytes.length, originalName: 'a.png', detectedMime: 'image/png', uploadedMime: 'image/png', scanResult: 'clean', scanProvider: 'mock', uploadedAt: new Date() } } },
  )
  return { columnId, sha }
}

async function setsOn(variantId: string) {
  const { TestDataSet } = await mods()
  return TestDataSet.find({ variantId }).lean()
}

beforeAll(async () => {
  if (!available) return
  await mongoose.connection.dropDatabase()
  const { TestDataSet } = await mods()
  await TestDataSet.syncIndexes()
})

afterAll(async () => {
  if (!available) return
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!available) return
  fail.setCopyAt = 0
  fail.setCopies = 0
  const db = mongoose.connection.db!
  for (const c of ['testdatasets', 'testdata', 'testcases', 'variants', 'auditEvents']) {
    await db.collection(c).deleteMany({})
  }
  await db.collection('variants').insertMany(
    Object.values(variants).map(v => ({ ...v, workspaceId: WS, status: 'development' })) as never[],
  )
  fileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'import-test-data-'))
})

describe.skipIf(!available)('importing Test Data from another variant', () => {
  it("copies Local's own sets with every row unused, recording the original, and leaves sets of no variant", async () => {
    const original = await addSet('Customers')
    await addSet('Shared', null)

    const result = await runImport(variants.local, variants.dev)

    expect(result.stoppedAt).toBeUndefined()
    expect(result.sets.map(s => [s.name, s.kind])).toEqual([['Customers', 'copied']])
    const [copy] = await setsOn(DEV)
    expect(await setsOn(DEV)).toHaveLength(1)
    expect(copy!.copiedFromSetId).toBe(original)
    expect(copy!.copiedFromVariantId).toBe(LOCAL)
    expect(copy!.applicationId).toBe(APP)
    // Made by the same hand as the original; changed last by the importer.
    expect(copy!.createdBy).toBe('u-owner')
    expect(copy!.lastModifiedBy).toBe(USER)
    expect(copy!.rows.map(r => [r.id, r.values, r.consumed])).toEqual([
      ['row-1', { email: 'ann@acme.test', password: 'a1' }, false],
      ['row-2', { email: 'bo@acme.test', password: 'b2' }, false],
    ])
    // The original is untouched: its rows stay used.
    const { TestDataSet } = await mods()
    expect((await TestDataSet.findById(original).lean())!.rows.every(r => r.consumed)).toBe(true)
  })

  it("copies uploaded files as the copy's own, still readable after the original is deleted", async () => {
    const original = await addSet('Products')
    const bytes = Buffer.from('a real png, honestly')
    const { columnId, sha } = await addFile(original, bytes)

    const result = await runImport(variants.local, variants.dev)
    expect(result.filesCopied).toBe(1)

    const { repo } = await mods()
    await repo.deleteTestDataSet(WS, original)
    await (await store()).deleteSet(ORG, original)

    const [copy] = await setsOn(DEV)
    const stored = await buffer(await (await store()).openReadStream(ORG, String(copy!._id), columnId, sha))
    expect(stored.equals(bytes)).toBe(true)
  })

  it('records the first set on a copy of a copy, and finds each variant\'s copy from any of them', async () => {
    const original = await addSet('Customers')
    await runImport(variants.local, variants.dev)
    const [devCopy] = await setsOn(DEV)

    await runImport(variants.dev, variants.stg)
    const [stgCopy] = await setsOn(STG)
    expect(stgCopy!.copiedFromSetId).toBe(original)
    expect(stgCopy!.copiedFromVariantId).toBe(DEV)

    const { repo } = await mods()
    expect(String((await repo.findCopyOf(WS, original, STG))!._id)).toBe(String(stgCopy!._id))
    expect(String((await repo.findCopyOf(WS, String(stgCopy!._id), DEV))!._id)).toBe(String(devCopy!._id))
    // Back to where it started: the original itself.
    expect(String((await repo.findCopyOf(WS, String(devCopy!._id), LOCAL))!._id)).toBe(original)
    expect(await repo.findCopyOf('ws-other', original, STG)).toBeNull()
  })

  it("adds the original's new columns on a repeat, with its values, and keeps values changed on Hosted dev", async () => {
    const original = await addSet('Customers')
    await runImport(variants.local, variants.dev)
    const { repo } = await mods()
    const [copy] = await setsOn(DEV)
    await repo.updateRowValues(WS, String(copy!._id), 'row-1', { password: 'changed-on-dev' })
    await repo.addColumn(WS, original, { name: 'phone', type: 'string' })
    await repo.updateRowValues(WS, original, 'row-1', { phone: '555-0100' })
    await repo.updateRowValues(WS, original, 'row-2', { phone: '555-0199', password: 'changed-on-local' })

    reported.setIds.length = 0
    const again = await runImport(variants.local, variants.dev)

    expect(again.sets.map(s => [s.kind, s.addedColumns])).toEqual([['columnsAdded', ['phone']]])
    // Tests may already read the copy, and the import saves no history.
    expect(reported.setIds).toEqual([String(copy!._id)])
    const after = await setsOn(DEV)
    expect(after).toHaveLength(1)
    expect(after[0]!.columns.map(c => c.name)).toEqual(['$CONSUMED', 'email', 'password', 'phone'])
    expect(after[0]!.rows.map(r => r.values)).toEqual([
      { email: 'ann@acme.test', password: 'changed-on-dev', phone: '555-0100' },
      // Only the new column comes over: a value changed on Local since stays as copied.
      { email: 'bo@acme.test', password: 'b2', phone: '555-0199' },
    ])

    const third = await runImport(variants.local, variants.dev)
    expect(third.sets.map(s => s.kind)).toEqual(['unchanged'])
  })

  it('keeps an edit made on Hosted dev while a repeat import adds a column', async () => {
    const original = await addSet('Customers')
    await runImport(variants.local, variants.dev)
    const { repo, TestDataSet } = await mods()
    await repo.addColumn(WS, original, { name: 'phone', type: 'string' })
    await repo.updateRowValues(WS, original, 'row-1', { phone: '555-0100' })
    const [copy] = await setsOn(DEV)
    // Someone edits the copy after the import read it and before it writes.
    const realUpdateOne = TestDataSet.updateOne.bind(TestDataSet)
    let edited = false
    const spy = vi.spyOn(TestDataSet, 'updateOne').mockImplementation(((filter: any, update: any, opts?: any) => {
      if (!edited && String(filter?._id) === String(copy!._id)) {
        edited = true
        return TestDataSet.collection
          .updateOne({ _id: copy!._id as never, 'rows.id': 'row-2' }, { $set: { 'rows.$.values.email': 'edited@dev.test', updatedAt: new Date(Date.now() + 5) } })
          .then(() => realUpdateOne(filter, update, opts))
      }
      return realUpdateOne(filter, update, opts)
    }) as never)

    try {
      const again = await runImport(variants.local, variants.dev)
      expect(again.sets.map(s => s.kind)).toEqual(['columnsAdded'])
    } finally {
      spy.mockRestore()
    }

    const after = (await setsOn(DEV))[0]!
    expect(after.columns.map(c => c.name)).toContain('phone')
    expect(after.rows.map(r => r.values.email)).toEqual(['ann@acme.test', 'edited@dev.test'])
    expect(after.rows[0]!.values.phone).toBe('555-0100')
  })

  it('does not add back a column renamed on Hosted dev', async () => {
    await addSet('Customers')
    await runImport(variants.local, variants.dev)
    const { repo } = await mods()
    const [copy] = await setsOn(DEV)
    await repo.renameColumn(WS, String(copy!._id), 'email', 'login')

    const again = await runImport(variants.local, variants.dev)

    expect(again.sets.map(s => s.kind)).toEqual(['unchanged'])
    expect((await setsOn(DEV))[0]!.columns.map(c => c.name)).toEqual(['$CONSUMED', 'login', 'password'])
  })

  it('keeps what finished when an import stops partway, and copies only the rest on the next one', async () => {
    await addSet('One')
    await addSet('Two')
    await addSet('Three')
    fail.setCopyAt = 2

    const first = await runImport(variants.local, variants.dev)

    expect(first.stoppedAt).toBe('copying the set "Two"')
    expect(first.sets.map(s => s.name)).toEqual(['One'])
    expect(first.setCount).toBe(3)
    expect((await setsOn(DEV)).map(s => s.name)).toEqual(['One'])

    fail.setCopyAt = 0
    const second = await runImport(variants.local, variants.dev)

    expect(second.stoppedAt).toBeUndefined()
    expect(second.sets.map(s => [s.name, s.kind])).toEqual([['One', 'unchanged'], ['Two', 'copied'], ['Three', 'copied']])
    expect((await setsOn(DEV)).map(s => s.name).sort()).toEqual(['One', 'Three', 'Two'])
  })

  it("stores a set's files on the next import when the last one stopped after saving the set", async () => {
    const original = await addSet('Products')
    const bytes = Buffer.from('photo bytes')
    const { columnId, sha } = await addFile(original, bytes)
    const real = await store()
    const refusing = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      put: async () => { throw new Error('disk full') },
    })

    const first = await runImport(variants.local, variants.dev, { store: refusing })

    expect(first.stoppedAt).toBe('copying the files of "Products"')
    expect(first.stoppedDuring).toBe('sets')
    const [copy] = await setsOn(DEV)
    expect((await real.head(ORG, String(copy!._id), columnId, sha)).exists).toBe(false)
    // The saved copy is reported, and recorded, though its files are not.
    expect(first.sets.map(s => [s.name, s.kind])).toEqual([['Products', 'copied']])
    expect(first.setsFinished).toBe(0)
    const audit = await mongoose.connection.db!.collection('auditEvents').find({ action: 'testData.imported' }).toArray()
    expect(audit[0]).toMatchObject({ result: 'failure', after: { sets: [{ copySetId: String(copy!._id), kind: 'copied' }] } })

    const second = await runImport(variants.local, variants.dev)

    expect(second.stoppedAt).toBeUndefined()
    expect(second.filesCopied).toBe(1)
    expect(await setsOn(DEV)).toHaveLength(1)
    expect((await real.head(ORG, String(copy!._id), columnId, sha)).exists).toBe(true)
  })

  it('copies each set and credential once when two imports run at once', async () => {
    const { TestData, encryptSecret } = await mods()
    await addSet('One')
    await addSet('Two')
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-buyer', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [{ name: 'default', method: 'basic', username: 'b', password: encryptSecret('pw') }] }],
    })

    const both = await Promise.all([runImport(variants.local, variants.dev), runImport(variants.local, variants.dev)])

    // Neither stops: the one that loses a race carries on with the winner's copy.
    expect(both.map(r => r.stoppedAt)).toEqual([undefined, undefined])
    expect((await setsOn(DEV)).map(s => s.name).sort()).toEqual(['One', 'Two'])
    const dev = await TestData.findById(DEV).lean()
    expect(dev!.credentials.map(c => c.id)).toEqual(['c-buyer'])
  })

  it('copies the roles Hosted dev lacks as one credential, keeps secrets as saved, and moves sign-in pages', async () => {
    const { TestData, TestCase, encryptSecret, decryptSecret } = await mods()
    const adminBuyerPassword = encryptSecret('admin-pw')!
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [
        {
          id: 'c-admin-buyer', roles: ['Admin', 'Buyer'], role: 'Admin', key: 'Admin', label: 'Store staff',
          steps: [{ name: 'default', method: 'basic', username: 'staff', password: adminBuyerPassword, loginUrl: 'http://localhost:3000/login?next=%2F', suggestedLoginUrl: 'http://localhost:3000/signin' }],
        },
        {
          id: 'c-viewer', roles: ['Viewer'], role: 'Viewer', key: 'Viewer',
          steps: [{ name: 'default', method: 'basic', username: 'v', password: encryptSecret('viewer-pw'), loginUrl: 'https://idp.example.com/authorize' }],
        },
      ],
    })
    await TestData.collection.insertOne({
      _id: DEV as never,
      workspaceId: WS,
      credentials: [{ id: 'd-admin', roles: ['Admin'], role: 'Admin', key: 'Admin', steps: [{ name: 'default', method: 'basic', username: 'dev-admin' }] }],
    })
    // A Hosted dev test that asks for a role no credential there has yet.
    await TestCase.collection.insertOne({ _id: 'tc-buyer' as never, workspaceId: WS, variantId: DEV, applicationId: APP, name: 'Buy', type: 'test', role: 'Buyer', status: 'planned' })

    const result = await runImport(variants.local, variants.dev)

    expect(result.credentials).toEqual([
      { id: 'c-admin-buyer', kind: 'added', copiedRoles: ['Buyer'], keptRoles: ['Admin'] },
      { id: 'c-viewer', kind: 'added', copiedRoles: ['Viewer'], keptRoles: [] },
    ])
    const stored = (await TestData.findById(DEV).lean())!.credentials as any[]
    expect(stored.map(c => c.id)).toEqual(['d-admin', 'c-admin-buyer', 'c-viewer'])
    expect(stored[0]).toMatchObject({ roles: ['Admin'], key: 'Admin' })
    const buyer = stored[1]
    // Hosted dev's admin already holds the key "Admin", so the copy takes its first copied role.
    expect(buyer).toMatchObject({ roles: ['Buyer'], role: 'Buyer', key: 'Buyer', label: 'Store staff' })
    expect(buyer.steps[0].password).toBe(adminBuyerPassword)
    expect(decryptSecret(buyer.steps[0].password)).toBe('admin-pw')
    expect(buyer.steps[0].loginUrl).toBe('https://dev.acme.test/login?next=%2F')
    expect(buyer.steps[0].suggestedLoginUrl).toBeUndefined()
    // A sign-in page on another site stays where it is.
    expect(stored[2]).toMatchObject({ roles: ['Viewer'], key: 'Viewer' })
    expect(stored[2].steps[0].loginUrl).toBe('https://idp.example.com/authorize')
    expect(decryptSecret(stored[2].steps[0].password)).toBe('viewer-pw')
    // The waiting test is linked to the new credential.
    expect((await TestCase.findById('tc-buyer').lean())!.loginId).toBe('c-admin-buyer')
  })

  it('keeps a fixed key Hosted dev does not use, and adds a role the credential gained on the next import', async () => {
    const { TestData, encryptSecret } = await mods()
    const step = { name: 'default', method: 'basic', username: 'b', password: encryptSecret('pw') }
    // Renamed since it was made: its key is still the first name.
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-shopper', roles: ['Buyer'], role: 'Buyer', key: 'Shopper', steps: [step] }],
    })

    await runImport(variants.local, variants.dev)
    let dev = (await TestData.findById(DEV).lean())!.credentials as any[]
    expect(dev).toHaveLength(1)
    expect(dev[0]).toMatchObject({ id: 'c-shopper', roles: ['Buyer'], key: 'Shopper' })

    await TestData.collection.updateOne(
      { _id: LOCAL as never },
      { $set: { 'credentials.0.roles': ['Buyer', 'Returns'] } },
    )
    const again = await runImport(variants.local, variants.dev)

    expect(again.credentials).toEqual([{ id: 'c-shopper', kind: 'rolesAdded', copiedRoles: ['Returns'], keptRoles: ['Buyer'] }])
    dev = (await TestData.findById(DEV).lean())!.credentials as any[]
    expect(dev).toHaveLength(1)
    expect(dev[0]).toMatchObject({ id: 'c-shopper', roles: ['Buyer', 'Returns'], key: 'Shopper' })
  })

  it('decides again when the credentials change while an import reads them, so a role is never added twice', async () => {
    const { TestData, encryptSecret } = await mods()
    const step = { name: 'default', method: 'basic', username: 'b', password: encryptSecret('pw') }
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-buyer', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [step] }],
    })
    await TestData.collection.insertOne({
      _id: DEV as never,
      workspaceId: WS,
      credentials: [{ id: 'd-admin', roles: ['Admin'], role: 'Admin', key: 'Admin', steps: [step] }],
    })
    // Between the import's read and its write, someone saves a Buyer
    // credential on Hosted dev: another import, or the Credentials tab.
    const realUpdateOne = TestData.collection.updateOne.bind(TestData.collection)
    let raced = false
    const spy = vi.spyOn(TestData.collection, 'updateOne').mockImplementation((async (filter: any, update: any, opts?: any) => {
      if (!raced && String(filter?._id) === DEV) {
        raced = true
        await realUpdateOne({ _id: DEV as never }, { $push: { credentials: { id: 'd-buyer', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [step] } } } as never)
      }
      return realUpdateOne(filter, update, opts)
    }) as never)

    let result
    try {
      result = await runImport(variants.local, variants.dev)
    } finally {
      spy.mockRestore()
    }

    expect(raced).toBe(true)
    expect(result.stoppedAt).toBeUndefined()
    expect(result.credentials).toEqual([{ id: 'c-buyer', kind: 'alreadyThere', copiedRoles: [], keptRoles: ['Buyer'] }])
    const dev = (await TestData.findById(DEV).lean())!.credentials as any[]
    expect(dev.map(c => c.id)).toEqual(['d-admin', 'd-buyer'])
  })

  it('gives each role one credential when two variants import into Hosted dev at once', async () => {
    const { TestData, encryptSecret } = await mods()
    const step = { name: 'default', method: 'basic', username: 'b', password: encryptSecret('pw') }
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-local', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [step] }],
    })
    await TestData.collection.insertOne({
      _id: STG as never,
      workspaceId: WS,
      credentials: [{ id: 'c-stg', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [step] }],
    })

    const both = await Promise.all([runImport(variants.local, variants.dev), runImport(variants.stg, variants.dev)])

    expect(both.map(r => r.stoppedAt)).toEqual([undefined, undefined])
    const dev = (await TestData.findById(DEV).lean())!.credentials as any[]
    expect(dev).toHaveLength(1)
    expect(dev[0]!.roles).toEqual(['Buyer'])
  })

  it('links waiting tests on the next import when linking failed after the credentials were saved', async () => {
    const { TestData, TestCase, encryptSecret } = await mods()
    const { testCaseRepo } = await import('@server/domain/testCases/index.js')
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-buyer', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [{ name: 'default', method: 'basic', password: encryptSecret('pw') }] }],
    })
    await TestCase.collection.insertOne({ _id: 'tc-buyer' as never, workspaceId: WS, variantId: DEV, applicationId: APP, name: 'Buy', type: 'test', role: 'Buyer', status: 'planned' })
    const spy = vi.spyOn(testCaseRepo, 'linkUnlinkedToLogins').mockRejectedValueOnce(new Error('write refused'))

    let first
    try {
      first = await runImport(variants.local, variants.dev)
    } finally {
      spy.mockRestore()
    }

    expect(first.stoppedDuring).toBe('linking')
    // Saved before the stop, so reported and recorded.
    expect(first.credentials).toEqual([{ id: 'c-buyer', kind: 'added', copiedRoles: ['Buyer'], keptRoles: [] }])
    const audit = await mongoose.connection.db!.collection('auditEvents').find({ action: 'testData.imported' }).toArray()
    expect(audit[0]).toMatchObject({ result: 'failure', after: { credentials: [{ id: 'c-buyer', kind: 'added' }] } })
    expect((await TestCase.findById('tc-buyer').lean())!.loginId).toBeUndefined()

    const second = await runImport(variants.local, variants.dev)

    expect(second.stoppedAt).toBeUndefined()
    expect(second.credentials.map(c => c.kind)).toEqual(['alreadyThere'])
    expect((await TestCase.findById('tc-buyer').lean())!.loginId).toBe('c-buyer')
  })

  it('copies only the sets when credentials are left out', async () => {
    const { TestData, encryptSecret } = await mods()
    await addSet('Customers')
    await TestData.collection.insertOne({
      _id: LOCAL as never,
      workspaceId: WS,
      credentials: [{ id: 'c-buyer', roles: ['Buyer'], key: 'Buyer', steps: [{ name: 'default', method: 'basic', password: encryptSecret('pw') }] }],
    })

    const result = await runImport(variants.local, variants.dev, { copyCredentials: false })

    expect(result.credentialsSkipped).toBe(true)
    expect(result.credentials).toEqual([])
    expect(await setsOn(DEV)).toHaveLength(1)
    expect(await TestData.findById(DEV).lean()).toBeNull()
  })

  it('writes one audit entry saying who imported, from where to where, and what was copied', async () => {
    const original = await addSet('Customers')

    await runImport(variants.local, variants.dev)

    const rows = await mongoose.connection.db!.collection('auditEvents').find({ action: 'testData.imported' }).toArray()
    expect(rows).toHaveLength(1)
    const [copy] = await setsOn(DEV)
    expect(rows[0]).toMatchObject({
      actorUserId: USER,
      targetType: 'variant_test_data',
      targetId: DEV,
      result: 'success',
      meta: { sourceVariantId: LOCAL, targetVariantId: DEV, credentialsSkipped: false },
      after: { sets: [{ sourceSetId: original, copySetId: String(copy!._id), kind: 'copied', addedColumns: [] }], credentials: [] },
    })
  })
})

describe.skipIf(!available)('copying one Set with an id chosen first', () => {
  async function copyOf(setId: string, opts: { id?: string; keepExisting?: boolean }) {
    const { repo, TestDataSet } = await mods()
    const source = await TestDataSet.findById(setId).lean()
    return repo.copySetToVariant({
      workspaceId: WS, source: source!, sourceVariantId: LOCAL, target: { variantId: DEV, applicationId: APP }, actorUserId: USER, ...opts,
    })
  }

  it('makes the new copy under the id given', async () => {
    const original = await addSet('Customers')
    const made = await copyOf(original, { id: 'set-chosen-1' })
    expect(made.kind).toBe('copied')
    expect((await setsOn(DEV)).map(s => [String(s._id), s.copiedFromSetId])).toEqual([['set-chosen-1', original]])
  })

  it("with keepExisting, leaves the target's copy as it is, adding no column the source gained", async () => {
    const { repo } = await mods()
    const original = await addSet('Customers')
    await copyOf(original, {})
    const [before] = await setsOn(DEV)
    await repo.addColumn(WS, original, { name: 'phone', type: 'string' })

    const kept = await copyOf(original, { id: 'set-not-used', keepExisting: true })
    expect(kept.kind).toBe('unchanged')
    const after = await setsOn(DEV)
    expect(after).toEqual([before])
    // Without it, the copy gains the column, as an import of Test Data does.
    expect((await copyOf(original, {})).kind).toBe('columnsAdded')
  })
})

