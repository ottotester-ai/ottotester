/**
 * What a reference document counts as: real-Mongoose behavior.
 *
 * The rule (the user's choice, then the proposer's suggestion, then
 * Reference) lives in `effectiveDocumentKind`. These tests run it against
 * documents as they are actually saved, because the three states the
 * screen shows depend on fields being ABSENT on disk: a schema default
 * would quietly turn every old document into "You chose this."
 *
 * Also pins the two writers: a read saves, replaces or clears the
 * suggestion, and the user's choice is saved even when it equals the
 * suggestion (that click confirms it) without touching anything else on
 * the document. Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-document-kind-integration'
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
  describe.skip('what a document counts as — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { Application } = await import('@server/db/models/Application.js')
  const repo = await import('@server/domain/applications/applicationRepository.js')
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-document-kind'
  let seq = 0
  function refDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
    seq += 1
    return {
      id: `doc-${seq}`,
      filename: 'spec.md',
      text: 'content',
      mimeType: 'text/markdown',
      sizeBytes: 7,
      originalSizeBytes: 7,
      contentHash: 'hash',
      extractorVersion: 'passthrough@1',
      uploadedAt: new Date(),
      uploadedBy: 'u1',
      source: 'user',
      ...over,
    }
  }
  async function makeAppWithDoc(docOver: Record<string, unknown> = {}) {
    const doc = refDoc(docOver)
    const app = await Application.create({ workspaceId: WS, name: `App ${seq}`, referenceDocs: [doc] })
    return { appId: app._id as string, docId: doc.id as string }
  }
  async function rawDoc(appId: string, docId: string): Promise<Record<string, unknown>> {
    const raw = await mongoose.connection.db?.collection('applications').findOne({ _id: appId as never })
    const docs = (raw as { referenceDocs?: Array<Record<string, unknown>> } | null)?.referenceDocs
    const found = docs?.find(d => d.id === docId)
    if (!found) throw new Error('doc not found')
    return found
  }
  /** The doc as the read routes see it: through the model, serialized. */
  async function servedDoc(appId: string, docId: string): Promise<Record<string, unknown>> {
    const app = await Application.findById(appId)
    const json = app!.toJSON() as unknown as { referenceDocs: Array<Record<string, unknown>> }
    return json.referenceDocs.find(d => d.id === docId)!
  }

  beforeEach(async () => {
    await Application.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('what a document counts as — real-Mongoose integration', () => {
    it('stores none of the three fields on a new document, which counts as Reference with no note', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const d = await rawDoc(appId, docId)
      expect('kind' in d).toBe(false)
      expect('suggestedKind' in d).toBe(false)
      expect('suggestedKindReason' in d).toBe(false)
      expect(repo.effectiveDocumentKind(await servedDoc(appId, docId)))
        .toEqual({ kind: 'reference', source: 'none' })
    })

    it('counts a document still being read, or whose read failed, as Reference with no note', async () => {
      for (const extractionStatus of ['pending', 'extracting', 'failed']) {
        const { appId, docId } = await makeAppWithDoc({ extractionStatus })
        expect(repo.effectiveDocumentKind(await servedDoc(appId, docId)))
          .toEqual({ kind: 'reference', source: 'none' })
      }
    })

    it('saves a read\'s suggestion and reason, and the suggestion decides the kind', async () => {
      const { appId, docId } = await makeAppWithDoc({ extractionStatus: 'extracting' })
      await repo.markReferenceDocExtracted(appId, docId, {
        proposerVersion: 'test@1',
        suggestedKind: 'requirements',
        suggestedKindReason: 'it lists numbered acceptance criteria',
      })
      const d = await rawDoc(appId, docId)
      expect(d.suggestedKind).toBe('requirements')
      expect(d.suggestedKindReason).toBe('it lists numbered acceptance criteria')
      expect('kind' in d).toBe(false)
      expect(repo.effectiveDocumentKind(await servedDoc(appId, docId)))
        .toEqual({ kind: 'requirements', source: 'suggested' })
    })

    it('cuts a long reason to 160 characters', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await repo.markReferenceDocExtracted(appId, docId, {
        proposerVersion: 'test@1',
        suggestedKind: 'defects',
        suggestedKindReason: 'x'.repeat(400),
      })
      expect((await rawDoc(appId, docId)).suggestedKindReason).toBe('x'.repeat(160))
    })

    it('drops a reason that came without a kind', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await repo.markReferenceDocExtracted(appId, docId, {
        proposerVersion: 'test@1',
        suggestedKindReason: 'orphan reason',
      })
      const d = await rawDoc(appId, docId)
      expect('suggestedKind' in d).toBe(false)
      expect('suggestedKindReason' in d).toBe(false)
    })

    it('a later read with no suggestion removes the earlier one and its reason', async () => {
      const { appId, docId } = await makeAppWithDoc({
        extractionStatus: 'done',
        suggestedKind: 'requirements',
        suggestedKindReason: 'old reason',
      })
      await repo.markReferenceDocExtracted(appId, docId, { proposerVersion: 'test@1' })
      const d = await rawDoc(appId, docId)
      expect('suggestedKind' in d).toBe(false)
      expect('suggestedKindReason' in d).toBe(false)
    })

    it('a later suggestion without a reason removes the earlier reason', async () => {
      const { appId, docId } = await makeAppWithDoc({
        extractionStatus: 'done',
        suggestedKind: 'requirements',
        suggestedKindReason: 'old reason',
      })
      await repo.markReferenceDocExtracted(appId, docId, {
        proposerVersion: 'test@1',
        suggestedKind: 'reference',
      })
      const d = await rawDoc(appId, docId)
      expect(d.suggestedKind).toBe('reference')
      expect('suggestedKindReason' in d).toBe(false)
    })

    it('a read never overwrites the user\'s own choice', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'defects' })
      await repo.markReferenceDocExtracted(appId, docId, {
        proposerVersion: 'test@1',
        suggestedKind: 'reference',
        suggestedKindReason: 'a guide',
      })
      const d = await rawDoc(appId, docId)
      expect(d.kind).toBe('defects')
      expect(repo.effectiveDocumentKind(await servedDoc(appId, docId)))
        .toEqual({ kind: 'defects', source: 'user' })
    })

    it('saves the user\'s choice even when it equals the suggestion, which confirms it', async () => {
      const { appId, docId } = await makeAppWithDoc({
        extractionStatus: 'done',
        suggestedKind: 'reference',
        suggestedKindReason: 'a guide',
      })
      const res = await repo.setReferenceDocKind(appId, WS, docId, 'reference')
      expect(res.kind).toBe('ok')
      const d = await rawDoc(appId, docId)
      expect(d.kind).toBe('reference')
      expect(repo.effectiveDocumentKind(await servedDoc(appId, docId)))
        .toEqual({ kind: 'reference', source: 'user' })
    })

    it('changing the kind leaves the read state, the out-of-date nudge and the suggestion alone', async () => {
      const { appId, docId } = await makeAppWithDoc({
        extractionStatus: 'done',
        suggestedKind: 'reference',
        suggestedKindReason: 'a guide',
        proposerIntents: ['negative'],
      })
      const before = await rawDoc(appId, docId)
      await repo.setReferenceDocKind(appId, WS, docId, 'requirements')
      const after = await rawDoc(appId, docId)
      expect(after.kind).toBe('requirements')
      const { kind: _kind, ...rest } = after
      expect(rest).toEqual(before)
      expect('suggestionsStale' in after).toBe(false)
    })

    it('returns not-found for a missing document or another workspace', async () => {
      const { appId, docId } = await makeAppWithDoc()
      expect((await repo.setReferenceDocKind(appId, WS, 'nope', 'defects')).kind).toBe('not-found')
      expect((await repo.setReferenceDocKind(appId, 'other-ws', docId, 'defects')).kind).toBe('not-found')
    })

    it('refuses a kind outside the three at the schema', async () => {
      await expect(
        Application.create({ workspaceId: WS, name: 'bad', referenceDocs: [refDoc({ kind: 'sideways' })] }),
      ).rejects.toThrow()
      await expect(
        Application.create({ workspaceId: WS, name: 'bad', referenceDocs: [refDoc({ suggestedKind: 'sideways' })] }),
      ).rejects.toThrow()
    })
  })
}
