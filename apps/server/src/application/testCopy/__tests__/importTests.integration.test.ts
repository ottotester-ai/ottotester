/**
 * Importing tests from an export, end to end: a variant on one install is
 * exported with the real Export Tests builder, and imported into a variant
 * on another. Two workspaces stand in for the two installs: nothing the
 * import reads is shared between them except the zip.
 *
 * Real Mongo, a real git repository and a real file store on disk, because
 * the import writes tests, scripts, links, Sets, files and logins, and each
 * write's shape is decided by the database and the store, which a mock
 * would only imitate. Skipped when Mongo is unreachable; runs in CI.
 */
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { buffer } from 'node:stream/consumers'
import type { Readable } from 'node:stream'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter, configure } from '@zip.js/zip.js'

// A key for both installs, so a login saved on one reads on the other.
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')
configure({ useWebWorkers: false })

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-import-tests'

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

// Install 1: where the tests are made.
const WS_A = 'ws-laptop'
const ORG_A = 'aaaaaaaa-0000-4000-8000-00000000000a'
const APP_A = { _id: 'app-laptop', name: 'Demo Shop', workspaceId: WS_A }
const LOCAL = { _id: 'var-local', name: 'Local', baseUrl: 'http://localhost:3000' }
// Install 2: where they are imported.
const WS_B = 'ws-team'
const ORG_B = 'bbbbbbbb-0000-4000-8000-00000000000b'
const APP_B = { _id: 'app-team', name: 'Demo Shop', workspaceId: WS_B }
const STG = { _id: 'var-stg', name: 'Staging', baseUrl: 'https://staging.acme.test', status: 'development' as const }
const USER = 'u-tester'
const PASSPHRASE = 'correct horse battery staple'
const person = { userId: USER, author: { kind: 'user' as const, name: 'Casey Morgan', email: 'casey@example.test', userId: USER } }

const RECEIPT = Buffer.from('%PDF-1.4 a receipt')
const RECEIPT_SHA = createHash('sha256').update(RECEIPT).digest('hex')

let stateDir = ''

async function mods() {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { TestScript, hashTestScript } = await import('@server/db/models/TestScript.js')
  const { TestSuite } = await import('@server/db/models/TestSuite.js')
  const { TestData } = await import('@server/db/models/TestData.js')
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { TestCopy } = await import('@server/db/models/TestCopy.js')
  const { DataBinding } = await import('@server/db/models/DataBinding.js')
  const sets = await import('@server/domain/testDataSets/index.js')
  const { createBinding } = await import('@server/domain/dataBindings/index.js')
  const { encryptSecret, decryptSecret } = await import('@server/infrastructure/crypto/secretField.js')
  const { getSharedSetFileStore, resetSharedSetFileStoreForTests } = await import('@server/infrastructure/runArtifacts/index.js')
  const { createRepoArchive, openExport } = await import('@server/infrastructure/git/repoArchive.js')
  const imp = await import('../importTests.js')
  const copy = await import('../copyTests.js')
  return {
    TestCase, TestScript, hashTestScript, TestSuite, TestData, TestDataSet, TestCopy, DataBinding,
    sets, createBinding, encryptSecret, decryptSecret, getSharedSetFileStore, resetSharedSetFileStoreForTests, createRepoArchive, openExport, imp, copy,
  }
}

/** The file store both installs use here: the server's own, on disk under
 * the test's state folder. Keys hold each organization's id. */
function store() {
  return mods().then(m => m.getSharedSetFileStore())
}

function scriptFor(id: string, body = 'await page.click("Pay")'): string {
  return `// testCaseId=${id}\n// DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.\n\n` +
    `test('t', async ({ page }) => {\n  const data = await readData('${id}')\n  ${body}\n})\n`
}

async function addTest(ws: string, app: string, variantId: string, row: Record<string, unknown>, scripted = true): Promise<void> {
  const m = await mods()
  await m.TestCase.create({
    workspaceId: ws, applicationId: app, variantId, planId: `plan-${variantId}`, type: 'test',
    status: scripted ? 'scripted' : 'planned', mcpSteps: [{ perform: `Do ${row.name}`, expect: [] }], ...row,
  })
  if (scripted) {
    await m.TestScript.create({
      workspaceId: ws, applicationId: app, variantId, testCaseId: String(row._id), name: String(row.name),
      scriptCode: scriptFor(String(row._id)), hash: m.hashTestScript(String(row.name), []), createdByRunId: 'run-seed',
    })
  }
}

/** Install 1's Local variant: an order test that reads a Set with a secret
 * and a file and needs a prerequisite, a gift card test that signs in as
 * Buyer, a Checkout suite, and an Admin and a Buyer login. */
async function seedLaptop(): Promise<{ setId: string }> {
  const m = await mods()
  const db = mongoose.connection.db!
  await db.collection('applications').insertOne(APP_A as never)
  await db.collection('variants').insertOne({ ...LOCAL, workspaceId: WS_A, applicationId: APP_A._id, status: 'development' } as never)
  const login = (id: string, role: string, password: string, page: string) => ({
    id, role, roles: [role], key: role, steps: [{ name: 'default', method: 'basic', username: role.toLowerCase(), password: m.encryptSecret(password), loginUrl: page }],
  })
  await m.TestData.collection.insertOne({
    _id: LOCAL._id as never,
    workspaceId: WS_A,
    credentials: [
      login('login-admin', 'Admin', 'pw-admin', 'http://localhost:3000/login'),
      login('login-buyer', 'Buyer', 'pw-buyer', 'http://localhost:3000/buyer/login'),
    ],
  })

  await addTest(WS_A, APP_A._id, LOCAL._id, { _id: 'pre-1', name: 'Create customer', role: 'Admin', stateId: 'customer:created', file: 'tests/create-customer.spec.ts' })
  await addTest(WS_A, APP_A._id, LOCAL._id, { _id: 'order-1', name: 'Place an order', role: 'Admin', dependencies: ['pre-1'], file: 'tests/place-an-order.spec.ts' })
  await addTest(WS_A, APP_A._id, LOCAL._id, { _id: 'gift-1', name: 'Buy a gift card', role: 'Buyer', file: 'tests/buy-a-gift-card.spec.ts' })
  await m.TestSuite.create({ _id: 'suite-1', workspaceId: WS_A, applicationId: APP_A._id, variantId: LOCAL._id, name: 'Checkout', testCaseIds: ['order-1'] })

  const set = await m.sets.createTestDataSet({
    workspaceId: WS_A, name: 'Cards', createdBy: 'u-owner', variantId: LOCAL._id, applicationId: APP_A._id,
    columns: [{ name: 'card', type: 'string', sensitive: true }],
  })
  await m.sets.addColumn(WS_A, set._id, { name: 'receipt', type: 'file' })
  const row = await m.sets.addRow(WS_A, set._id, { values: { card: '4242 4242 4242 4242' } })
  if (!row.ok) throw new Error('row not added')
  const ref = {
    sha256: RECEIPT_SHA, size: RECEIPT.length, originalName: 'receipt.pdf', detectedMime: 'application/pdf',
    uploadedMime: 'application/pdf', scanResult: 'clean' as const, scanProvider: 'mock', uploadedAt: new Date('2026-11-20T10:00:00.000Z'),
  }
  const saved = await m.sets.setFileCell(WS_A, set._id, row.rowId, 'receipt', ref, 'u1', { fileGeneration: 0 })
  if (!saved.ok) throw new Error(`file not saved: ${saved.reason}`)
  await (await store()).put(ORG_A, set._id, saved.columnId, RECEIPT_SHA, 'application/pdf', RECEIPT)
  await m.createBinding({ workspaceId: WS_A, scriptId: 's-1', testCaseId: 'order-1', setId: set._id, fieldMappings: { card: 'card', receipt: 'receipt' } })
  return { setId: set._id }
}

/** Install 2's Staging variant, with its own Admin login. */
async function seedTeam(): Promise<void> {
  const m = await mods()
  const db = mongoose.connection.db!
  await db.collection('workspaces').insertOne({ _id: WS_B as never, orgId: ORG_B, name: 'Team' })
  await db.collection('applications').insertOne(APP_B as never)
  await db.collection('variants').insertOne({ ...STG, workspaceId: WS_B, applicationId: APP_B._id } as never)
  await m.TestData.collection.insertOne({
    _id: STG._id as never,
    workspaceId: WS_B,
    credentials: [{ id: 'login-stg-admin', role: 'Admin', roles: ['Admin'], key: 'Admin', steps: [{ name: 'default', method: 'basic', username: 'stg', password: m.encryptSecret('stg-admin') }] }],
  })
}

async function exportLocal(): Promise<Uint8Array> {
  const m = await mods()
  const zip = await m.createRepoArchive(APP_A, {
    variantId: LOCAL._id,
    orgId: ORG_A,
    passphrase: PASSPHRASE,
    manifest: {
      application: { id: APP_A._id, name: APP_A.name },
      variant: { id: LOCAL._id, name: LOCAL.name, address: LOCAL.baseUrl },
      exportedAt: '2026-11-20T12:00:00.000Z',
      ottotesterVersion: 'test',
    },
  })
  return new Uint8Array(await buffer(zip as Readable))
}

/** The same export with some files changed or removed, locked again. */
async function edited(zip: Uint8Array, change: (files: Map<string, Buffer>) => void): Promise<Uint8Array> {
  const m = await mods()
  const files = await m.openExport(zip, PASSPHRASE)
  change(files)
  const writer = new ZipWriter(new BlobWriter('application/zip'), { password: PASSPHRASE, encryptionStrength: 3 })
  for (const [name, body] of files) await writer.add(name, new Uint8ArrayReader(new Uint8Array(body)))
  return new Uint8Array(await (await writer.close()).arrayBuffer())
}

async function openInto(zip: Uint8Array, over: { passphrase?: string; store?: unknown } = {}) {
  const m = await mods()
  return m.imp.openImport(
    {
      workspaceId: WS_B, orgId: ORG_B, actorUserId: USER, application: APP_B, target: STG,
      zip, passphrase: over.passphrase ?? PASSPHRASE,
    },
    { store: (over.store as never) ?? await store() },
  )
}

async function stagingTests() {
  const m = await mods()
  return m.TestCase.find({ variantId: STG._id }).lean()
}

async function stagingLogins(): Promise<Array<{ id: string; roles: string[]; steps: Array<{ password?: string; loginUrl?: string }> }>> {
  const m = await mods()
  return ((await m.TestData.collection.findOne({ _id: STG._id as never }))?.credentials ?? []) as never
}

beforeEach(async () => {
  if (!available) return
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'import-tests-'))
  process.env.OTTOTESTER_STATE_DIR = stateDir
  await mongoose.connection.db!.dropDatabase()
  const m = await mods()
  m.resetSharedSetFileStoreForTests()
  await m.TestCopy.syncIndexes()
  await m.TestDataSet.syncIndexes()
})

afterEach(async () => {
  if (!available) return
  delete process.env.MAX_TEST_IMPORT_UNPACKED_MB
  delete process.env.OTTOTESTER_STATE_DIR
  ;(await mods()).resetSharedSetFileStoreForTests()
  await fsp.rm(stateDir, { recursive: true, force: true })
})

afterAll(async () => {
  if (!available) return
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!available)('importing tests from an export made on another install', () => {
  it('summarizes what it would add and keep, changing nothing', async () => {
    await seedLaptop()
    await seedTeam()
    const opened = await openInto(await exportLocal())
    const preview = await opened.preview()

    expect(preview.blocks).toEqual([])
    expect(preview.newTests.map(t => t.name).sort()).toEqual(['Buy a gift card', 'Create customer', 'Place an order'])
    expect(preview.replacedTests).toEqual([])
    expect(preview.heldBack).toEqual([])
    expect(preview.sets).toEqual({ added: ['Cards'], kept: [] })
    expect(preview.logins).toEqual({ added: ['Buyer'], kept: ['Admin'] })
    expect(preview.export).toEqual({ applicationName: 'Demo Shop', variantName: 'Local', exportedAt: '2026-11-20T12:00:00.000Z', madeByNewer: false })
    expect(await stagingTests()).toEqual([])
    expect((await stagingLogins()).map(l => l.id)).toEqual(['login-stg-admin'])
  })

  it("takes the other install's address out of the scripts it brings in", async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    await m.TestScript.updateOne({ testCaseId: 'order-1' }, { $set: { scriptCode: scriptFor('order-1', 'await expect(page).toHaveURL(/http:\\/\\/localhost:3000\\/orders(\\?|$)/)') } })

    await (await openInto(await exportLocal())).run(person)

    const order = (await stagingTests()).find(t => t.name === 'Place an order')!
    const code = (await m.TestScript.findOne({ testCaseId: order._id }).lean())!.scriptCode
    expect(code).toContain(String.raw`toHaveURL(appUrl(/\/orders(\?|$)/))`)
    expect(code).not.toContain('localhost')
  })

  it('adds the tests with their scripts, Test Data, files and the missing login, and keeps the target login untouched', async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    const loginsBefore = await stagingLogins()

    const result = await (await openInto(await exportLocal())).run(person)
    expect(result.added).toBe(3)
    expect(result.addedSetIds).toHaveLength(1)
    expect(result.addedLoginIds).toHaveLength(1)

    const tests = await stagingTests()
    const byName = new Map(tests.map(t => [t.name, t]))
    const order = byName.get('Place an order')!
    const pre = byName.get('Create customer')!
    const gift = byName.get('Buy a gift card')!
    // Each script names its new test, and each test signs in with the
    // target's login for its role: Staging's own Admin, the added Buyer.
    for (const t of [order, pre, gift]) {
      expect((await m.TestScript.findOne({ testCaseId: t._id }).lean())!.scriptCode).toContain(`readData('${t._id}')`)
    }
    expect(order).toMatchObject({ status: 'scripted', loginId: 'login-stg-admin', copiedFromTestCaseId: 'order-1', dependencies: [String(pre._id)] })
    expect(gift.loginId).toBe(result.addedLoginIds[0])

    // The login keeps its password, its sign-in page moved to Staging's
    // address, and the target's own login is exactly as it was.
    const logins = await stagingLogins()
    expect(logins[0]).toEqual(loginsBefore[0])
    expect(logins[1]).toMatchObject({ id: result.addedLoginIds[0], roles: ['Buyer'] })
    expect(m.decryptSecret(logins[1]!.steps[0]!.password)).toBe('pw-buyer')
    expect(logins[1]!.steps[0]!.loginUrl).toBe('https://staging.acme.test/buyer/login')

    // The Set comes with its secret value and its file's bytes, and the
    // order test reads it.
    const set = await m.TestDataSet.findById(result.addedSetIds[0]).lean()
    expect(set).toMatchObject({ workspaceId: WS_B, variantId: STG._id, name: 'Cards' })
    expect(set!.rows[0]!.values).toMatchObject({ card: '4242 4242 4242 4242' })
    const receiptColumn = set!.columns.find(c => c.name === 'receipt')!.id!
    expect(await buffer(await (await store()).openReadStream(ORG_B, String(set!._id), receiptColumn, RECEIPT_SHA))).toEqual(RECEIPT)
    expect(await m.DataBinding.findOne({ testCaseId: order._id }).lean()).toMatchObject({ setId: String(set!._id) })

    // The suite, by name, with its member.
    expect(await m.TestSuite.findOne({ variantId: STG._id, name: 'Checkout' }).lean()).toMatchObject({ testCaseIds: [String(order._id)] })
  })

  it('adds a Set made from a form as one, with its form and the form files', async () => {
    const m = await mods()
    const { setId } = await seedLaptop()
    await seedTeam()
    await m.TestDataSet.updateOne({ _id: setId }, {
      $set: {
        formSchema: {
          formId: 'SF424_4_0', name: 'Application for Federal Assistance', fieldIdPattern: 'doubleDash',
          sourceFiles: [{ name: 'json_schema.json', text: '{"type":"object"}' }],
          importedAt: new Date('2026-11-20T09:00:00.000Z'), importedByUserId: 'u-owner',
        },
      },
    })

    const result = await (await openInto(await exportLocal())).run(person)
    expect((await m.TestDataSet.findById(result.addedSetIds[0]).lean())!.formSchema).toMatchObject({
      formId: 'SF424_4_0', name: 'Application for Federal Assistance', fieldIdPattern: 'doubleDash',
      sourceFiles: [{ name: 'json_schema.json', text: '{"type":"object"}' }],
    })
  })

  describe('a Set of rows a form should refuse', () => {
    const FORM = {
      formId: 'SF424_4_0', name: 'Application for Federal Assistance', fieldIdPattern: 'doubleDash' as const,
      sourceFiles: [{ name: 'json_schema.json', text: '{"type":"object"}' }],
      importedAt: new Date('2026-11-20T09:00:00.000Z'), importedByUserId: 'u-owner',
    }
    const refusedRow = { values: { card: '' }, variationKey: 'refuse::card::required', label: 'Card (card) left empty', refusal: { path: 'card', rule: 'required' as const } }

    /** On the laptop, the order test reads the rows to refuse of the form's
     * Set. On the team's install, Staging has its own Set for that form. */
    async function seedForm() {
      const m = await mods()
      const { setId } = await seedLaptop()
      await seedTeam()
      await m.TestDataSet.updateOne({ _id: setId }, { $set: { formSchema: FORM } })
      const refused = await m.sets.createTestDataSet({
        workspaceId: WS_A, name: 'Cards: should be refused', createdBy: 'u-owner', variantId: LOCAL._id, applicationId: APP_A._id,
        columns: [{ name: 'card', type: 'string', sensitive: false }, { name: 'receipt', type: 'file', sensitive: false }],
        rows: [refusedRow], refusedRowsOf: setId,
      })
      await m.DataBinding.updateOne({ testCaseId: 'order-1' }, { $set: { setId: refused._id } })
      const teamForm = await m.sets.createTestDataSet({
        workspaceId: WS_B, name: 'Team cards', createdBy: USER, variantId: STG._id, applicationId: APP_B._id,
        columns: [{ name: 'card', type: 'string', sensitive: false }], rows: [{ values: { card: '4000 0000 0000 0002' } }], formSchema: FORM,
      })
      return { m, teamForm }
    }

    it("points at the target's own Set for the form, which another install's id can't name", async () => {
      const { m, teamForm } = await seedForm()
      const result = await (await openInto(await exportLocal())).run(person)
      const added = (await m.TestDataSet.find({ _id: { $in: result.addedSetIds } }).lean()).find(s => s.name === 'Cards: should be refused')!
      expect(added.refusedRowsOf).toBe(teamForm._id)
      expect(added.rows[0]!.refusal).toEqual({ path: 'card', rule: 'required' })
      const order = await m.TestCase.findOne({ variantId: STG._id, name: 'Place an order' }).lean()
      expect(await m.DataBinding.findOne({ testCaseId: order!._id }).lean()).toMatchObject({ setId: String(added._id) })
    })

    it('uses the rows to refuse that Set already has, rather than making a second', async () => {
      const { m, teamForm } = await seedForm()
      const teamRefused = await m.sets.createTestDataSet({
        workspaceId: WS_B, name: 'Team cards: should be refused', createdBy: USER, variantId: STG._id, applicationId: APP_B._id,
        // Every column the order test's link reads, or the import holds it back.
        columns: [{ name: 'card', type: 'string', sensitive: false }, { name: 'receipt', type: 'file', sensitive: false }],
        rows: [refusedRow], refusedRowsOf: teamForm._id,
      })
      const result = await (await openInto(await exportLocal())).run(person)
      expect(await m.TestDataSet.countDocuments({ workspaceId: WS_B, refusedRowsOf: teamForm._id })).toBe(1)
      const order = await m.TestCase.findOne({ variantId: STG._id, name: 'Place an order' }).lean()
      expect(await m.DataBinding.findOne({ testCaseId: order!._id }).lean()).toMatchObject({ setId: teamRefused._id })
      expect(result.addedSetIds).not.toContain(teamRefused._id)
    })
  })

  it('replaces the same tests when imported again after a rename, keeping the Set and login it added before', async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    const first = await (await openInto(await exportLocal())).run(person)

    await m.TestCase.updateOne({ _id: 'gift-1' }, { $set: { name: 'Buy a gift voucher' } })
    await m.TestScript.updateOne({ testCaseId: 'gift-1' }, { $set: { name: 'Buy a gift voucher', hash: m.hashTestScript('Buy a gift voucher', []) } })
    const opened = await openInto(await exportLocal())
    const preview = await opened.preview()
    expect(preview.newTests).toEqual([])
    expect(preview.replacedTests.map(t => t.name).sort()).toEqual(['Buy a gift voucher', 'Create customer', 'Place an order'])
    expect(preview.sets).toEqual({ added: [], kept: ['Cards'] })
    expect(preview.logins).toEqual({ added: [], kept: ['Admin', 'Buyer'] })

    const again = await opened.run(person)
    expect(again.replaced).toBe(3)
    expect((await stagingTests()).map(t => t.name).sort()).toEqual(['Buy a gift voucher', 'Create customer', 'Place an order'])
    expect(await m.TestDataSet.countDocuments({ variantId: STG._id })).toBe(1)
    expect((await stagingLogins()).map(l => l.id)).toEqual(['login-stg-admin', first.addedLoginIds[0]])
  })

  it("is saved to each test's history as an import from the export, which Undo names too", async () => {
    const m = await mods()
    const { listHistoryForTestCase } = await import('@server/infrastructure/git/historyRead.js')
    await seedLaptop()
    await seedTeam()
    const result = await (await openInto(await exportLocal())).run(person)
    const order = (await stagingTests()).find(t => t.name === 'Place an order')!

    const [entry] = await listHistoryForTestCase(APP_B, order as never)
    expect(entry!.message).toBe('Imported from Demo Shop · Local')
    expect((await m.copy.copiesForHistory(WS_B, APP_B._id, [entry!.fullSha])).get(entry!.fullSha))
      .toEqual({ copyId: result.copyId, undoable: true, kind: 'import' })

    expect((await m.copy.undoCopy(result.copyId, WS_B, person)).kind).toBe('import')
    const { simpleGit } = await import('simple-git')
    const { getRepoPath } = await import('@server/infrastructure/git/stateLayout.js')
    const { resolveSlug } = await import('@server/infrastructure/git/appRepo.js')
    expect((await simpleGit(getRepoPath(await resolveSlug(APP_B))).log({ maxCount: 1 })).latest!.message).toBe('Undid the import from Demo Shop · Local')
  })

  it('on Undo, removes the tests, the Set and the login it added', async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    const result = await (await openInto(await exportLocal())).run(person)

    const set = (await m.TestDataSet.findById(result.addedSetIds[0]).lean())!
    const receipt = set.columns.find(c => c.name === 'receipt')!.id!
    expect((await (await store()).head(ORG_B, String(set._id), receipt, RECEIPT_SHA)).exists).toBe(true)

    await m.copy.undoCopy(result.copyId, WS_B, person)
    expect(await stagingTests()).toEqual([])
    expect(await m.TestDataSet.countDocuments({ variantId: STG._id })).toBe(0)
    expect((await stagingLogins()).map(l => l.id)).toEqual(['login-stg-admin'])
    // The Set's uploaded file goes with it.
    expect((await (await store()).head(ORG_B, String(set._id), receipt, RECEIPT_SHA)).exists).toBe(false)
  })

  it('refuses an Undo that would remove Test Data from someone who may not change it', async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    const result = await (await openInto(await exportLocal())).run(person)

    await expect(m.copy.undoCopy(result.copyId, WS_B, person, { mayRemoveTestData: false })).rejects.toMatchObject({ reason: 'notAllowed' })
    expect(await stagingTests()).toHaveLength(3)
  })

  it('takes back everything it added when a write fails partway, its stored files included', async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    // The file is stored, then the store fails, as a disk that fills up does.
    const real = await store()
    const stored: Array<[string, string, string, string]> = []
    const failing = Object.assign(Object.create(real), {
      put: async (orgId: string, setId: string, columnId: string, sha: string, type: string, body: Buffer) => {
        await real.put(orgId, setId, columnId, sha, type, body)
        stored.push([orgId, setId, columnId, sha])
        throw new Error('disk full')
      },
    })

    await expect((await openInto(await exportLocal(), { store: failing })).run(person)).rejects.toBeInstanceOf(m.copy.CopyRolledBackError)
    expect(await stagingTests()).toEqual([])
    expect(await m.TestDataSet.countDocuments({ variantId: STG._id })).toBe(0)
    expect((await stagingLogins()).map(l => l.id)).toEqual(['login-stg-admin'])
    expect(stored).toHaveLength(1)
    expect((await real.head(...stored[0]!)).exists).toBe(false)
  })

  it("stops before writing a login when the target's logins change meanwhile, leaving the new one alone", async () => {
    const m = await mods()
    await seedLaptop()
    await seedTeam()
    // While the Set's file is stored, before the logins are written,
    // someone gives Staging a Buyer login of its own.
    const real = await store()
    const meanwhile = Object.assign(Object.create(real), {
      put: async (...args: Parameters<typeof real.put>) => {
        await real.put(...args)
        await m.TestData.collection.updateOne(
          { _id: STG._id as never },
          { $push: { credentials: { id: 'login-other', role: 'Buyer', roles: ['Buyer'], key: 'Buyer', steps: [{ name: 'default', method: 'basic', username: 'o' }] } } } as never,
        )
      },
    })

    await expect((await openInto(await exportLocal(), { store: meanwhile })).run(person)).rejects.toBeInstanceOf(m.copy.CopyRolledBackError)
    expect((await stagingLogins()).map(l => l.id)).toEqual(['login-stg-admin', 'login-other'])
    expect(await stagingTests()).toEqual([])
  })

  describe('holding back a test that cannot come in, and the tests that need it', () => {
    it('holds back a test whose script is missing, and one that needs it', async () => {
      await seedLaptop()
      await seedTeam()
      const zip = await edited(await exportLocal(), files => {
        files.delete('tests/_cases/var-local/create-customer.spec.ts')
      })
      const preview = await (await openInto(zip)).preview()
      expect(preview.heldBack).toEqual([
        { name: 'Create customer', reason: 'Its script is missing from the export.' },
        { name: 'Place an order', reason: 'It needs "Create customer", which is held back.' },
      ])
      expect(preview.newTests.map(t => t.name)).toEqual(['Buy a gift card'])
      // The Set only the held-back test reads isn't added.
      expect(preview.sets.added).toEqual([])
    })

    it('holds back a test whose Test Data Set is missing from the export', async () => {
      await seedLaptop()
      await seedTeam()
      const zip = await edited(await exportLocal(), files => {
        for (const name of [...files.keys()]) if (name.startsWith('tests/_sets/')) files.delete(name)
      })
      const preview = await (await openInto(zip)).preview()
      expect(preview.heldBack).toEqual([{ name: 'Place an order', reason: 'Its Test Data Set is missing from the export.' }])
      expect(preview.newTests.map(t => t.name).sort()).toEqual(['Buy a gift card', 'Create customer'])
    })

    it.each([
      ['missing from the export', (files: Map<string, Buffer>) => {
        for (const name of [...files.keys()]) if (name.includes('/files/')) files.delete(name)
      }, 'A file of its Test Data Set "Cards" is missing from the export.'],
      ["not what the export says it is", (files: Map<string, Buffer>) => {
        for (const name of [...files.keys()]) if (name.includes('/files/')) files.set(name, Buffer.from('changed'))
      }, 'A file of its Test Data Set "Cards" doesn\'t match what the export says it is.'],
    ])('holds back a test whose Set has a file %s, and imports the rest', async (_label, change, reason) => {
      const m = await mods()
      await seedLaptop()
      await seedTeam()
      const opened = await openInto(await edited(await exportLocal(), change))
      const preview = await opened.preview()
      expect(preview.heldBack).toEqual([{ name: 'Place an order', reason }])
      expect(preview.sets.added).toEqual([])

      const result = await opened.run(person)
      expect(result.added).toBe(2)
      expect((await stagingTests()).map(t => t.name).sort()).toEqual(['Buy a gift card', 'Create customer'])
      expect(await m.TestDataSet.countDocuments({ variantId: STG._id })).toBe(0)
    })

    it('imports an older test that a copy brings up to date, rather than holding it back', async () => {
      const m = await mods()
      await seedLaptop()
      await seedTeam()
      // Planned before intents were narrowed: stored as is, refused on a new write.
      await m.TestCase.collection.updateOne({ _id: 'gift-1' as never }, { $set: { intent: 'validation' } })

      const opened = await openInto(await exportLocal())
      expect((await opened.preview()).heldBack).toEqual([])
      await opened.run(person)
      expect((await stagingTests()).find(t => t.name === 'Buy a gift card')!.intent).toBe('negative')
    })

    it('uses a matching target test in place of a held-back prerequisite', async () => {
      await seedLaptop()
      await seedTeam()
      await addTest(WS_B, APP_B._id, STG._id, { _id: 'pre-stg', name: 'Create customer', role: 'Admin', stateId: 'customer:created' })
      const zip = await edited(await exportLocal(), files => {
        files.delete('tests/_cases/var-local/create-customer.spec.ts')
      })
      const opened = await openInto(zip)
      expect((await opened.preview()).heldBack.map(h => h.name)).toEqual(['Create customer'])
      await opened.run(person)
      const order = (await stagingTests()).find(t => t.name === 'Place an order')!
      expect(order.dependencies).toEqual(['pre-stg'])
    })

    it('holds back a test with a value this install refuses, skipping a field it does not know', async () => {
      await seedLaptop()
      await seedTeam()
      const zip = await edited(await exportLocal(), files => {
        const name = 'tests/_cases/var-local/buy-a-gift-card.yaml'
        const yaml = files.get(name)!.toString('utf8')
        files.set(name, Buffer.from(yaml.replace('type: test', 'type: hologram')))
        const pre = 'tests/_cases/var-local/create-customer.yaml'
        files.set(pre, Buffer.from(files.get(pre)!.toString('utf8') + 'colour: blue\n'))
      })
      const preview = await (await openInto(zip)).preview()
      expect(preview.heldBack).toEqual([
        { name: 'Buy a gift card', reason: "It holds a value this install can't read, in its type. A newer OttoTester made it." },
      ])
      expect(preview.newTests.map(t => t.name).sort()).toEqual(['Create customer', 'Place an order'])
    })

    it.each(['../../escape.spec.ts', 'out/escape.spec.ts', '.auth/escape.spec.ts'])('holds back a test whose file is outside the tests folder (%j), saying so, and creates no such test', async (file) => {
      await seedLaptop()
      await seedTeam()
      const zip = await edited(await exportLocal(), files => {
        const name = 'tests/_cases/var-local/buy-a-gift-card.yaml'
        const yaml = files.get(name)!.toString('utf8')
        expect(yaml).toMatch(/^file: .*$/m)
        files.set(name, Buffer.from(yaml.replace(/^file: .*$/m, `file: ${file}`)))
      })
      const preview = await (await openInto(zip)).preview()
      expect(preview.heldBack).toEqual([{ name: 'Buy a gift card', reason: 'Its file is outside the tests folder.' }])
      await (await openInto(zip)).run(person)
      const names = (await stagingTests()).map(t => t.name)
      expect(names).toContain('Place an order')
      expect(names).not.toContain('Buy a gift card')
    })

    it("holds back a test whose Set on the target lacks a column it reads, leaving that Set as it is", async () => {
      const m = await mods()
      const { setId } = await seedLaptop()
      await seedTeam()
      // Staging already has its copy of Cards, without the receipt column.
      const targetSet = await m.sets.createTestDataSet({
        workspaceId: WS_B, name: 'Staging cards', createdBy: 'u-team', variantId: STG._id, applicationId: APP_B._id,
        columns: [{ name: 'card', type: 'string', sensitive: true }],
      })
      await m.TestDataSet.updateOne({ _id: targetSet._id }, { $set: { copiedFromSetId: setId } })
      const before = await m.TestDataSet.findById(targetSet._id).lean()

      const opened = await openInto(await exportLocal())
      const preview = await opened.preview()
      expect(preview.heldBack).toEqual([
        { name: 'Place an order', reason: 'The Test Data Set "Staging cards" on Staging has no column "receipt".' },
      ])
      await opened.run(person)
      expect(await m.TestDataSet.findById(targetSet._id).lean()).toEqual(before)
    })
  })

  describe('refusing a file', () => {
    it('says "Wrong passphrase." and reads nothing', async () => {
      const m = await mods()
      await seedLaptop()
      await seedTeam()
      await expect(openInto(await exportLocal(), { passphrase: 'not the right passphrase' })).rejects.toThrow('Wrong passphrase.')
      void m
    })

    it("refuses a file that isn't an export", async () => {
      await seedTeam()
      await expect(openInto(new Uint8Array(Buffer.from('just some text')))).rejects.toThrow("This file isn't an OttoTester export.")
    })

    it("refuses a zip that isn't one variant's export", async () => {
      await seedTeam()
      const writer = new ZipWriter(new BlobWriter('application/zip'), { password: PASSPHRASE, encryptionStrength: 3 })
      await writer.add('notes.txt', new TextReader('hello'))
      const zip = new Uint8Array(await (await writer.close()).arrayBuffer())
      await expect(openInto(zip)).rejects.toThrow("This file isn't an OttoTester export.")
    })

    it.each([
      ['logins.yaml', 'list of logins'],
      ['suites.yaml', 'list of suites'],
    ])('refuses an export whose %s cannot be read, in plain words', async (file, words) => {
      await seedLaptop()
      await seedTeam()
      const zip = await edited(await exportLocal(), files => {
        files.set(file, Buffer.from('formatVersion: 1\n'))
      })
      await expect(openInto(zip)).rejects.toThrow(`This export's ${words} can't be read, so nothing was imported.`)
    })

    it('refuses an export that unpacks to more than MAX_TEST_IMPORT_UNPACKED_MB', async () => {
      await seedLaptop()
      await seedTeam()
      const zip = await exportLocal()
      process.env.MAX_TEST_IMPORT_UNPACKED_MB = '0.001'
      await expect(openInto(zip)).rejects.toThrow('more than this install takes')
    })
  })
})
