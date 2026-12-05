/**
 * Ingest never overwrites a real test, real-Mongoose.
 *
 * The strongest safety claim of the link feature: Refresh and
 * Re-propose only ever affect candidate *suggestions* — they never
 * modify or delete a generated `TestCase`/`TestScript`, and Re-propose
 * preserves any candidate the operator edited. This test exercises the
 * real repo functions end to end:
 *
 *   - `updateReferenceDocContent` (the Refresh persistence) touches only
 *     the doc snapshot — a generated TestCase and both candidates are
 *     untouched.
 *   - `clearProposedForReferenceDoc` (the Re-propose wipe) deletes only
 *     the vanilla proposed candidate; the operator-edited candidate and
 *     the generated TestCase survive.
 */
import mongoose from 'mongoose'
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Application, type IReferenceDoc } from '@server/db/models/Application.js'
import { CandidateTest } from '@server/db/models/CandidateTest.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { updateReferenceDocContent } from '../applicationRepository.js'
import { clearProposedForReferenceDoc } from '@server/domain/candidateTests/candidateTestRepository.js'

const TEST_DB = 'ottotester-reference-doc-link-ingest-safety-test'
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
const hash = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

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

describe.skipIf(!mongoReachable)('reference-doc link ingest safety', () => {
  it('a generated test + an operator-edited candidate both survive Refresh + Re-propose', async () => {
    const workspaceId = randomUUID()
    const appId = randomUUID()
    const variantId = randomUUID()
    const docId = randomUUID()
    const oldText = 'original spec text'
    const linkDoc: IReferenceDoc = {
      id: docId,
      filename: 'Spec',
      text: oldText,
      mimeType: 'text/html',
      sizeBytes: Buffer.byteLength(oldText, 'utf8'),
      originalSizeBytes: Buffer.byteLength(oldText, 'utf8'),
      contentHash: hash(oldText),
      extractorVersion: 'readability@0.x',
      uploadedAt: new Date(),
      uploadedBy: 'u-1',
      source: 'user',
      origin: 'link',
      sourceUrl: 'https://wiki.acme.com/spec',
      fetchedAt: new Date(),
    }
    await Application.create({ _id: appId, workspaceId, name: 'Acme', referenceDocs: [linkDoc] })

    // A real generated test (the thing ingest must NEVER touch).
    const generated = await TestCase.create({
      _id: randomUUID(),
      workspaceId,
      planId: randomUUID(),
      applicationId: appId,
      variantId,
      name: 'Generated: search returns results',
    })

    // A vanilla proposed candidate (Re-propose SHOULD wipe this)…
    const vanilla = await CandidateTest.create({
      workspaceId,
      applicationId: appId,
      referenceDocId: docId,
      name: 'Proposed: happy path',
      description: 'auto',
      source: 'proposed',
      userEdited: false,
      active: true,
      contentHash: hash('vanilla'),
      proposerVersion: 'test@1',
    })
    // …and an operator-edited one (Re-propose MUST preserve this).
    const edited = await CandidateTest.create({
      workspaceId,
      applicationId: appId,
      referenceDocId: docId,
      name: 'Edited: important negative case',
      description: 'operator tuned',
      source: 'proposed',
      userEdited: true,
      active: true,
      contentHash: hash('edited'),
      proposerVersion: 'test@1',
    })

    // ── Refresh: replace the saved snapshot. Candidates + test untouched. ──
    const newText = 'updated spec text — content changed'
    const refresh = await updateReferenceDocContent(
      appId, workspaceId, docId,
      {
        text: newText,
        sizeBytes: Buffer.byteLength(newText, 'utf8'),
        originalSizeBytes: Buffer.byteLength(newText, 'utf8'),
        mimeType: 'text/html',
        extractorVersion: 'readability@0.x',
        contentHash: hash(newText),
        fetchedAt: new Date(),
      },
      500 * 1024, 25 * 1024 * 1024,
    )
    expect(refresh).toEqual({ kind: 'ok', suggestionsStale: true })
    // Nothing in the candidate/test space moved.
    expect(await CandidateTest.countDocuments({ applicationId: appId })).toBe(2)
    expect(await TestCase.findById(generated._id)).not.toBeNull()

    // ── Re-propose wipe: only the vanilla proposed candidate goes. ──
    const cleared = await clearProposedForReferenceDoc(appId, docId)
    expect(cleared.deleted).toBe(1)
    expect(await CandidateTest.findById(vanilla._id)).toBeNull() // wiped
    expect(await CandidateTest.findById(edited._id)).not.toBeNull() // preserved
    // The generated test is entirely out of ingest's reach.
    const stillThere = await TestCase.findById(generated._id)
    expect(stillThere).not.toBeNull()
    expect(stillThere!.name).toBe('Generated: search returns results')
  })
})
