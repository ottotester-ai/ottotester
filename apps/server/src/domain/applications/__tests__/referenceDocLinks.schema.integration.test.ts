/**
 * Real-Mongoose integration test for link-sourced reference docs.
 *
 * Mongoose's schema defaults + optional-field behavior only fire
 * against a live model, so these invariants need a real DB:
 *   - `origin` defaults to `'upload'` on a doc that omits it (no
 *     migration).
 *   - The four additive link fields round-trip.
 *   - `findReferenceDocBySourceUrl` matches only link docs by URL.
 *   - `updateReferenceDocContent` (Refresh) sets `suggestionsStale`
 *     only when the content changed, re-validates caps against the
 *     size delta, and writes only on success (a cap-busting refresh
 *     leaves the old snapshot intact).
 *   - `markReferenceDocExtracted` clears `suggestionsStale`.
 *
 * Skip-when-unreachable: probe Mongo on the dev port (27018) at load
 * and skip the suite if it isn't up — matching the sibling schema
 * integration tests.
 */
import mongoose from 'mongoose'
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Application, type IReferenceDoc } from '@server/db/models/Application.js'
import {
  findReferenceDocBySourceUrl,
  updateReferenceDocContent,
  markReferenceDocExtracted,
} from '../applicationRepository.js'

const TEST_DB = 'ottotester-reference-doc-links-schema-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`
const TEXT_CAP = 500 * 1024
const ORIGINAL_CAP = 25 * 1024 * 1024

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

const hash = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

/** Build a persisted app carrying one link doc + one upload doc.
 * Returns the ids for the assertions. */
async function seedApp(linkText: string): Promise<{
  appId: string
  workspaceId: string
  linkDocId: string
  uploadDocId: string
  sourceUrl: string
}> {
  const workspaceId = randomUUID()
  const linkDocId = randomUUID()
  const uploadDocId = randomUUID()
  const sourceUrl = 'https://wiki.acme.com/qa/search-requirements'
  const linkDoc: IReferenceDoc = {
    id: linkDocId,
    filename: 'Search requirements',
    text: linkText,
    mimeType: 'text/html',
    sizeBytes: Buffer.byteLength(linkText, 'utf8'),
    originalSizeBytes: Buffer.byteLength(linkText, 'utf8'),
    contentHash: hash(linkText),
    extractorVersion: 'readability@0.x',
    uploadedAt: new Date(),
    uploadedBy: 'u-1',
    source: 'user',
    origin: 'link',
    sourceUrl,
    fetchedAt: new Date(),
  }
  // NOTE: `origin` is DELIBERATELY omitted from the upload doc to prove
  // the schema default fills it in.
  const uploadDoc = {
    id: uploadDocId,
    filename: 'prd.pdf',
    text: 'uploaded pdf text',
    mimeType: 'application/pdf',
    sizeBytes: 17,
    originalSizeBytes: 2048,
    contentHash: hash('uploaded pdf text'),
    extractorVersion: 'unpdf@1.x',
    uploadedAt: new Date(),
    uploadedBy: 'u-1',
    source: 'user' as const,
  }
  await Application.create({
    _id: randomUUID(),
    workspaceId,
    name: 'Acme',
    referenceDocs: [linkDoc, uploadDoc as unknown as IReferenceDoc],
  })
  const app = await Application.findOne({ workspaceId }).lean<{ _id: string } | null>()
  return { appId: app!._id, workspaceId, linkDocId, uploadDocId, sourceUrl }
}

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})
afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})
beforeEach(async () => {
  if (mongoReachable) await Application.deleteMany({})
})

describe.skipIf(!mongoReachable)('reference-doc links — schema + repo', () => {
  it('defaults origin to "upload" on a doc that omits it; round-trips link fields', async () => {
    const { appId, uploadDocId, linkDocId, sourceUrl } = await seedApp('hello world')
    const app = await Application.findById(appId).lean<{ referenceDocs: IReferenceDoc[] }>()
    const upload = app!.referenceDocs.find(d => d.id === uploadDocId)!
    const link = app!.referenceDocs.find(d => d.id === linkDocId)!
    expect(upload.origin).toBe('upload')
    expect(upload.sourceUrl).toBeUndefined()
    expect(link.origin).toBe('link')
    expect(link.sourceUrl).toBe(sourceUrl)
    expect(link.fetchedAt).toBeInstanceOf(Date)
  })

  it('findReferenceDocBySourceUrl matches only the link doc, by URL', async () => {
    const { appId, linkDocId, sourceUrl } = await seedApp('hello world')
    const found = await findReferenceDocBySourceUrl(appId, sourceUrl)
    expect(found?.id).toBe(linkDocId)
    const miss = await findReferenceDocBySourceUrl(appId, 'https://other.example/x')
    expect(miss).toBeNull()
  })

  it('Refresh sets suggestionsStale=true and updates the snapshot when content changed', async () => {
    const { appId, workspaceId, linkDocId } = await seedApp('old content')
    const newText = 'brand new content, different from before'
    const result = await updateReferenceDocContent(
      appId, workspaceId, linkDocId,
      {
        text: newText,
        sizeBytes: Buffer.byteLength(newText, 'utf8'),
        originalSizeBytes: Buffer.byteLength(newText, 'utf8'),
        mimeType: 'text/html',
        extractorVersion: 'readability@0.x',
        contentHash: hash(newText),
        fetchedAt: new Date(),
      },
      TEXT_CAP, ORIGINAL_CAP,
    )
    expect(result).toEqual({ kind: 'ok', suggestionsStale: true })
    const app = await Application.findById(appId).lean<{ referenceDocs: IReferenceDoc[] }>()
    const doc = app!.referenceDocs.find(d => d.id === linkDocId)!
    expect(doc.text).toBe(newText)
    expect(doc.suggestionsStale).toBe(true)
    expect(doc.contentHash).toBe(hash(newText))
  })

  it('Refresh with identical content does NOT raise stale and preserves an earlier stale flag', async () => {
    const { appId, workspaceId, linkDocId } = await seedApp('same content')
    // Pre-set stale from a prior (unaddressed) change.
    await Application.updateOne(
      { _id: appId, 'referenceDocs.id': linkDocId },
      { $set: { 'referenceDocs.$.suggestionsStale': true } },
    )
    const same = 'same content'
    const result = await updateReferenceDocContent(
      appId, workspaceId, linkDocId,
      {
        text: same,
        sizeBytes: Buffer.byteLength(same, 'utf8'),
        originalSizeBytes: Buffer.byteLength(same, 'utf8'),
        mimeType: 'text/html',
        extractorVersion: 'readability@0.x',
        contentHash: hash(same),
        fetchedAt: new Date(),
      },
      TEXT_CAP, ORIGINAL_CAP,
    )
    expect(result).toEqual({ kind: 'ok', suggestionsStale: false })
    const app = await Application.findById(appId).lean<{ referenceDocs: IReferenceDoc[] }>()
    const doc = app!.referenceDocs.find(d => d.id === linkDocId)!
    // A no-change refresh must not clear an earlier still-unaddressed nudge.
    expect(doc.suggestionsStale).toBe(true)
  })

  it('Refresh refuses to bust the text cap and leaves the old snapshot intact', async () => {
    const { appId, workspaceId, linkDocId } = await seedApp('tiny')
    const huge = 'x'.repeat(TEXT_CAP + 10)
    const result = await updateReferenceDocContent(
      appId, workspaceId, linkDocId,
      {
        text: huge,
        sizeBytes: Buffer.byteLength(huge, 'utf8'),
        originalSizeBytes: Buffer.byteLength(huge, 'utf8'),
        mimeType: 'text/html',
        extractorVersion: 'readability@0.x',
        contentHash: hash(huge),
        fetchedAt: new Date(),
      },
      TEXT_CAP, ORIGINAL_CAP,
    )
    expect(result.kind).toBe('text-cap-exceeded')
    const app = await Application.findById(appId).lean<{ referenceDocs: IReferenceDoc[] }>()
    const doc = app!.referenceDocs.find(d => d.id === linkDocId)!
    expect(doc.text).toBe('tiny') // untouched
  })

  it('Refresh returns not-found for an unknown doc', async () => {
    const { appId, workspaceId } = await seedApp('x')
    const result = await updateReferenceDocContent(
      appId, workspaceId, 'no-such-doc',
      {
        text: 'y', sizeBytes: 1, originalSizeBytes: 1, mimeType: 'text/html',
        extractorVersion: 'readability@0.x', contentHash: hash('y'), fetchedAt: new Date(),
      },
      TEXT_CAP, ORIGINAL_CAP,
    )
    expect(result.kind).toBe('not-found')
  })

  it('markReferenceDocExtracted clears suggestionsStale on proposer completion', async () => {
    const { appId, linkDocId } = await seedApp('x')
    await Application.updateOne(
      { _id: appId, 'referenceDocs.id': linkDocId },
      { $set: { 'referenceDocs.$.suggestionsStale': true } },
    )
    await markReferenceDocExtracted(appId, linkDocId, { proposerVersion: 'propose-candidates@1' })
    const app = await Application.findById(appId).lean<{ referenceDocs: IReferenceDoc[] }>()
    const doc = app!.referenceDocs.find(d => d.id === linkDocId)!
    expect(doc.suggestionsStale).toBe(false)
    expect(doc.extractionStatus).toBe('done')
  })
})
