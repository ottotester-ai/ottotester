/**
 * A document's read status on a real database: `retrying` and `failed`
 * save why the read failed, `retrying` saves when the next try is,
 * `failed` saves how many tries were made, and every other status clears
 * all of it. The status writer lists each field to set or unset one at a
 * time, so a field missing from a list keeps a stale value; that only
 * shows against a real Mongo. Probe-and-skip on local Mongo (27018);
 * runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-reference-doc-read-status-integration'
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
  describe.skip('reference doc read status — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { Application } = await import('@server/db/models/Application.js')
  const appRepo = await import('@server/domain/applications/applicationRepository.js')
  const { afterAll, beforeEach } = await import('vitest')

  async function makeAppWithDoc(): Promise<{ appId: string; docId: string }> {
    const doc: Record<string, unknown> = {
      id: 'doc-1', filename: 'spec.pdf', text: 'content', mimeType: 'application/pdf',
      sizeBytes: 7, originalSizeBytes: 7, contentHash: 'hash', extractorVersion: 'unpdf@1.x',
      uploadedAt: new Date(), uploadedBy: 'u1', source: 'user', extractionStatus: 'extracting',
    }
    const app = await Application.create({ workspaceId: 'ws-read-status', name: 'App', referenceDocs: [doc] })
    return { appId: app._id as string, docId: doc.id as string }
  }
  async function rawDoc(appId: string): Promise<Record<string, unknown>> {
    const raw = await mongoose.connection.db!.collection('applications').findOne({ _id: appId as never })
    return (raw as unknown as { referenceDocs: Array<Record<string, unknown>> }).referenceDocs[0]!
  }

  beforeEach(async () => { await Application.deleteMany({}) })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('reference doc read status', () => {
    it('saves why and when on retrying, then how many tries on failed, dropping the retry time', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const retryAt = new Date(Date.now() + 120_000)
      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'retrying', {
        failureReason: 'raw provider text', failureKind: 'no-response', retryAt,
      })
      expect(await rawDoc(appId)).toMatchObject({
        extractionStatus: 'retrying', extractionFailureKind: 'no-response',
        extractionFailureReason: 'raw provider text', extractionRetryAt: retryAt,
      })

      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'failed', {
        failureReason: 'raw provider text', failureKind: 'no-response', tries: 2,
      })
      const failed = await rawDoc(appId)
      expect(failed).toMatchObject({ extractionStatus: 'failed', extractionFailureKind: 'no-response', extractionTries: 2 })
      expect(failed.extractionRetryAt).toBeUndefined()
    })

    it('clears every failure field when the next try starts', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'retrying', {
        failureReason: 'raw', failureKind: 'busy', retryAt: new Date(),
      })
      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'extracting')
      const doc = await rawDoc(appId)
      expect(doc.extractionStatus).toBe('extracting')
      for (const f of ['extractionFailureReason', 'extractionFailureKind', 'extractionRetryAt', 'extractionTries']) {
        expect(doc[f], f).toBeUndefined()
      }
    })

    it('saves read progress, keeps it through a failure, and clears it on a plain re-read or when the read finishes', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const progress = {
        contentHash: 'hash', partIds: ['p1', 'p2', 'p3'], partsDone: 2, roundSize: 6,
        missingIds: ['kept-1'], backgroundContext: 'summary', suggestedKind: 'requirements' as const, skippedByKindCount: 1,
      }
      await appRepo.saveReferenceDocReadProgress(appId, docId, progress)
      expect((await rawDoc(appId)).readProgress).toEqual(progress)

      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'failed', { failureKind: 'busy', tries: 2 })
      expect((await rawDoc(appId)).readProgress).toEqual(progress)

      await appRepo.clearReferenceDocReadProgress(appId, docId)
      expect((await rawDoc(appId)).readProgress).toBeUndefined()

      await appRepo.saveReferenceDocReadProgress(appId, docId, progress)
      await appRepo.markReferenceDocExtracted(appId, docId, { proposerVersion: 'v' })
      expect((await rawDoc(appId)).readProgress).toBeUndefined()
    })

    it('clears every failure field when the read finishes', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await appRepo.setReferenceDocExtractionStatus(appId, docId, 'failed', {
        failureReason: 'raw', failureKind: 'other', tries: 2,
      })
      await appRepo.markReferenceDocExtracted(appId, docId, { proposerVersion: 'v' })
      const doc = await rawDoc(appId)
      expect(doc.extractionStatus).toBe('done')
      for (const f of ['extractionFailureReason', 'extractionFailureKind', 'extractionRetryAt', 'extractionTries']) {
        expect(doc[f], f).toBeUndefined()
      }
    })
  })
}
