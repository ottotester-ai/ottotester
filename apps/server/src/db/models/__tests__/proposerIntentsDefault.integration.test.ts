/**
 * Per-document `proposerIntents` — real-Mongoose behavior.
 *
 * The allowed-kinds choice moved off the application onto each reference
 * doc. Several things need a real schema + a real save to prove:
 *   • the field is ABSENT on disk on a new doc, never `[]` (an empty array
 *     is truthy and would travel to the proposer as "a filter is in force");
 *   • `setReferenceDocProposerIntents` stores and clears it; and
 *   • it marks an ALREADY-READ doc stale (staleReason `settings`) while
 *     leaving a not-yet-read doc alone — a branch that reads the live
 *     document, so only an integration test reaches it; and
 *   • it refuses a zip of existing tests and writes nothing.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'
import type { TestIntent } from '@server/db/models/TestPlan.js'

const TEST_DB = 'ottotester-proposer-intents-perdoc'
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
  describe.skip('per-document proposerIntents — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { Application } = await import('@server/db/models/Application.js')
  const { setReferenceDocProposerIntents, findReferenceDoc } = await import(
    '@server/domain/applications/applicationRepository.js'
  )
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-perdoc-intents'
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
    const app = await Application.create({
      workspaceId: WS,
      name: `App ${seq}`,
      referenceDocs: [doc],
    })
    return { appId: app._id as string, docId: doc.id as string }
  }
  async function rawDoc(appId: string, docId: string): Promise<Record<string, unknown> | undefined> {
    const raw = await mongoose.connection.db
      ?.collection('applications')
      .findOne({ _id: appId as never })
    const docs = (raw as { referenceDocs?: Array<Record<string, unknown>> } | null)?.referenceDocs
    return docs?.find(d => d.id === docId)
  }

  beforeEach(async () => {
    await Application.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('per-document proposerIntents — real-Mongoose integration', () => {
    it('is absent on a new doc, not an empty array', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const d = await rawDoc(appId, docId)
      expect(d && 'proposerIntents' in d).toBe(false)
    })

    it('stores a subset on the doc via the setter, and findReferenceDoc returns it', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const res = await setReferenceDocProposerIntents(appId, WS, docId, ['negative', 'edge-case'])
      expect(res.kind).toBe('ok')
      const found = await findReferenceDoc(appId, docId)
      expect(found?.proposerIntents).toEqual(['negative', 'edge-case'])
    })

    it('clears the override with null → absent on disk', async () => {
      const { appId, docId } = await makeAppWithDoc({ proposerIntents: ['negative'] })
      await setReferenceDocProposerIntents(appId, WS, docId, null)
      const d = await rawDoc(appId, docId)
      expect(d && 'proposerIntents' in d).toBe(false)
    })

    it('marks an ALREADY-READ doc stale (staleReason settings) when its kinds change', async () => {
      const { appId, docId } = await makeAppWithDoc({ extractionStatus: 'done' })
      await setReferenceDocProposerIntents(appId, WS, docId, ['happy-path', 'negative'])
      const d = await rawDoc(appId, docId)
      expect(d?.suggestionsStale).toBe(true)
      expect(d?.staleReason).toBe('settings')
    })

    it('does NOT mark a not-yet-read doc stale', async () => {
      const { appId, docId } = await makeAppWithDoc() // no extractionStatus
      await setReferenceDocProposerIntents(appId, WS, docId, ['negative'])
      const d = await rawDoc(appId, docId)
      expect(d?.suggestionsStale ?? false).toBeFalsy()
      expect('staleReason' in (d ?? {})).toBe(false)
    })

    it('is a no-op when the same kinds are set again — no needless stale nudge', async () => {
      const { appId, docId } = await makeAppWithDoc({
        extractionStatus: 'done',
        proposerIntents: ['negative'],
      })
      // The doc starts not stale; setting the same override must not raise it.
      const res = await setReferenceDocProposerIntents(appId, WS, docId, ['negative'])
      expect(res.kind).toBe('ok')
      const d = await rawDoc(appId, docId)
      expect(d?.suggestionsStale ?? false).toBeFalsy()
    })

    it.each<[string, TestIntent[] | null, Record<string, unknown>]>([
      ['chosen', ['negative'], {}],
      ['cleared with none saved', null, {}],
      ['equal to the ones saved', ['negative'], { proposerIntents: ['negative'] }],
      ['cleared with some saved', null, { proposerIntents: ['negative'] }],
    ])('refuses kinds %s for a zip of existing tests, and writes nothing', async (_name, kinds, saved) => {
      const { appId, docId } = await makeAppWithDoc({ extractionStatus: 'done', contents: 'existing-tests', ...saved })
      const before = await rawDoc(appId, docId)
      const res = await setReferenceDocProposerIntents(appId, WS, docId, kinds)
      expect(res.kind).toBe('existing-tests')
      expect(await rawDoc(appId, docId)).toEqual(before)
      expect(before).toMatchObject({ contents: 'existing-tests', extractionStatus: 'done' })
    })

    it('returns not-found for a missing doc', async () => {
      const { appId } = await makeAppWithDoc()
      const res = await setReferenceDocProposerIntents(appId, WS, 'nope', ['negative'])
      expect(res.kind).toBe('not-found')
    })

    it('refuses a kind outside the three (schema enum is the last line of defense)', async () => {
      await expect(
        Application.create({
          workspaceId: WS,
          name: 'bad',
          referenceDocs: [refDoc({ proposerIntents: ['sideways'] })],
        }),
      ).rejects.toThrow()
    })
  })
}
