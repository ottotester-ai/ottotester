/**
 * A file uploaded to a Test Data Set reaches the variant export, through
 * the real write path: `setFileCell` saves the file's reference the way an
 * upload does, and the export puts the file's bytes beside its Set and
 * names it in the Set's settings file. A login that can't be decrypted
 * refuses the export by name, through the real save the export starts with.
 *
 * Real Mongoose against a local Mongo, a real git repository and the disk
 * file store in a temp folder: the shape a stored cell has is decided by
 * the database write, which a mocked model would only imitate. Skipped
 * when Mongo is unreachable, like the other integration suites.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import mongoose from 'mongoose'
import { buffer } from 'stream/consumers'
import { TestCase } from '@server/db/models/TestCase.js'
import { addColumn, addRow, createTestDataSet, findById, setFileCell } from '@server/domain/testDataSets/index.js'
import { createBinding } from '@server/domain/dataBindings/index.js'
import { getSharedSetFileStore, resetSharedSetFileStoreForTests } from '@server/infrastructure/runArtifacts/index.js'
import { TestData } from '@server/db/models/TestData.js'
import { createRepoArchive, ExportReadError, openExport } from '../repoArchive.js'
import { parseTestDataSet, setFileName } from '../serializers.js'

// A key for this install, so a password saved under another key fails to
// decrypt the way it does on a real install. Read on first use.
process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const TEST_DB = 'ottotester-export-test-data-integration'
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
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[exportTestData.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const APP = { _id: 'app-export-files', name: 'Export Files', workspaceId: 'ws-export-files' }
const VARIANT = 'variant-export-files'
const BYTES = Buffer.from('%PDF-1.4 a receipt')
const SHA = createHash('sha256').update(BYTES).digest('hex')
// The file store keys files by org id, which it takes only as hex.
const ORG_ID = 'aaaaaaaabbbbccccddddeeeeffff0000'

describe.skipIf(!reachable)('an uploaded file in the variant export — real Mongoose, git and file store', () => {
  let stateDir: string

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI)
  })
  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase()
      await mongoose.disconnect()
    }
  })
  beforeEach(async () => {
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'otto-export-files-'))
    process.env.OTTOTESTER_STATE_DIR = stateDir
    resetSharedSetFileStoreForTests()
    await mongoose.connection.db!.dropDatabase()
  })
  afterEach(async () => {
    delete process.env.OTTOTESTER_STATE_DIR
    resetSharedSetFileStoreForTests()
    await fsp.rm(stateDir, { recursive: true, force: true })
  })

  it('holds the bytes of a file saved through setFileCell, beside its Set, named in its settings', async () => {
    await mongoose.connection.db!.collection('applications').insertOne(APP as never)
    await TestCase.create({
      _id: 'tc-export-files', workspaceId: APP.workspaceId, planId: 'plan-1', applicationId: APP._id, variantId: VARIANT,
      name: 'Upload a receipt', mcpSteps: [{ perform: 'Attach the receipt', expect: [] }], file: 'tests/upload-a-receipt.spec.ts',
    })
    const set = await createTestDataSet({ workspaceId: APP.workspaceId, name: 'Receipts', createdBy: 'u1' })
    await addColumn(APP.workspaceId, set._id, { name: 'receipt', type: 'file' })
    const row = await addRow(APP.workspaceId, set._id, {})
    if (!row.ok) throw new Error('row not added')
    await createBinding({ workspaceId: APP.workspaceId, scriptId: 's-1', testCaseId: 'tc-export-files', setId: set._id, fieldMappings: { receipt: 'receipt' } })

    const ref = {
      sha256: SHA, size: BYTES.length, originalName: 'receipt.pdf', detectedMime: 'application/pdf',
      uploadedMime: 'application/pdf', scanResult: 'clean' as const, scanProvider: 'mock', uploadedAt: new Date('2026-11-20T10:00:00.000Z'),
    }
    const saved = await setFileCell(APP.workspaceId, set._id, row.rowId, 'receipt', ref, 'u1', { fileGeneration: 0 })
    if (!saved.ok) throw new Error(`file not saved: ${saved.reason}`)
    await getSharedSetFileStore().put(ORG_ID, set._id, saved.columnId, SHA, 'application/pdf', BYTES)

    const passphrase = 'a long enough passphrase'
    const zipStream = await createRepoArchive(APP, {
      variantId: VARIANT,
      orgId: ORG_ID,
      passphrase,
      manifest: { application: { id: APP._id, name: APP.name }, variant: { id: VARIANT, name: 'Staging' }, exportedAt: new Date().toISOString(), ottotesterVersion: 'test' },
    })
    const zip = await openExport(new Uint8Array(await buffer(zipStream as Readable)), passphrase)

    const dir = [...zip.keys()].find((n) => n.endsWith('/settings.yaml'))!.replace('/settings.yaml', '')
    const filePath = `${dir}/${setFileName(ref)}`
    expect(zip.get(filePath)).toEqual(BYTES)

    // The settings name the file in the cell's own shape: one reference.
    const back = parseTestDataSet(zip.get(`${dir}/data.csv`)!.toString('utf8'), zip.get(`${dir}/settings.yaml`)!.toString('utf8'))
    const stored = await findById(APP.workspaceId, set._id)
    const storedCell = (stored!.rows[0].fileValues as unknown as Record<string, unknown>)[saved.columnId]
    expect(back.rows[0].fileValues).toEqual({ [saved.columnId]: storedCell })
    expect(back.files.map((f) => f.path)).toEqual([setFileName(ref)])
  })

  it("refuses by name when a login can't be decrypted, though the save reads the same logins first", async () => {
    await mongoose.connection.db!.collection('applications').insertOne(APP as never)
    await mongoose.connection.db!.collection('variants').insertOne({ _id: VARIANT as never, workspaceId: APP.workspaceId, applicationId: APP._id, name: 'Staging' })
    // A planned value makes the save read the variant's logins, to keep
    // their secrets out of the test's file.
    await TestCase.create({
      _id: 'tc-export-login', workspaceId: APP.workspaceId, planId: 'plan-1', applicationId: APP._id, variantId: VARIANT,
      name: 'Sign in', mcpSteps: [{ perform: 'Sign in', expect: [] }], file: 'tests/sign-in.spec.ts',
      plannedDataFields: [{ key: 'user', value: 'pat', source: 'fill' }],
    })
    // A password encrypted under some other key.
    const foreign = 'enc:v1:' + Buffer.alloc(48, 7).toString('base64')
    await TestData.collection.insertOne({
      _id: VARIANT as never,
      workspaceId: APP.workspaceId,
      credentials: [{ id: 'bad', label: 'Shopper', roles: ['Shopper'], key: 'Shopper', steps: [{ name: 'default', method: 'basic', username: 'u', password: foreign }] }],
    })

    const made = createRepoArchive(APP, {
      variantId: VARIANT,
      orgId: ORG_ID,
      passphrase: 'a long enough passphrase',
      manifest: { application: { id: APP._id, name: APP.name }, variant: { id: VARIANT, name: 'Staging' }, exportedAt: new Date().toISOString(), ottotesterVersion: 'test' },
    })
    await expect(made).rejects.toThrow(ExportReadError)
    await expect(made).rejects.toThrow(
      "The login for Shopper on Staging can't be read, so its password can't be exported. Save it again on the Credentials tab, then export.",
    )
  })
})
