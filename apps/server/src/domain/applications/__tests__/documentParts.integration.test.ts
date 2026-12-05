/**
 * Document parts: real-Mongoose behavior.
 *
 * Parts are what requirement and defect coverage counts for a document,
 * so their ids must survive a re-read, a part whose test ideas are in use
 * must never vanish, and every legacy test idea must end up with a part.
 * These rules live in filtered updates and in fields being absent on disk,
 * which a mocked model would accept whatever they said, so they run
 * against a live database: matching on re-read, keep-in-use, idea
 * ownership on a re-read that keeps an existing idea, the boot pass
 * (catch-all part, resume after interruption, a repeat that writes
 * nothing), and switching a document's kind with no re-read.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-document-parts-integration'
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
  describe.skip('document parts — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { Application } = await import('@server/db/models/Application.js')
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const appRepo = await import('@server/domain/applications/applicationRepository.js')
  const candRepo = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { backfillDocumentParts } = await import('@server/db/migrations/backfillDocumentParts.js')
  const { getIssueCoverage } = await import('@server/application/testReporting/coverage/issueCoverage.js')
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-document-parts'
  const VARIANT = 'variant-A'
  let seq = 0

  function refDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
    seq += 1
    return {
      id: `doc-${seq}`,
      filename: 'Checkout-requirements.docx',
      text: 'content',
      mimeType: 'text/markdown',
      sizeBytes: 7,
      originalSizeBytes: 7,
      contentHash: 'hash',
      extractorVersion: 'passthrough@1',
      uploadedAt: new Date(),
      uploadedBy: 'u1',
      source: 'user',
      // Confirmed by a person, for this text, so its parts count.
      partsConfirmedAt: new Date(),
      partsContentHash: over.contentHash ?? 'hash',
      ...over,
    }
  }
  async function makeAppWithDoc(docOver: Record<string, unknown> = {}) {
    const doc = refDoc(docOver)
    const app = await Application.create({ workspaceId: WS, name: `App ${seq}`, referenceDocs: [doc] })
    return { appId: app._id as string, docId: doc.id as string }
  }
  async function rawDoc(appId: string, docId: string): Promise<Record<string, unknown>> {
    const raw = await mongoose.connection.db!.collection('applications').findOne({ _id: appId as never })
    const docs = (raw as { referenceDocs?: Array<Record<string, unknown>> } | null)?.referenceDocs
    const found = docs?.find(d => d.id === docId)
    if (!found) throw new Error('doc not found')
    return found
  }
  type Part = { id: string; title: string; missingFromSourceAt?: Date }
  const partsOf = async (appId: string, docId: string) => (await rawDoc(appId, docId)).parts as Part[] | undefined
  const idByTitle = (parts: Part[]) => Object.fromEntries(parts.map(p => [p.title, p.id]))
  /** Save a model split by its titles, the way a read of an unstructured
   * document does, and return the saved parts. */
  async function saveTitles(
    appId: string,
    docId: string,
    titles: string[],
    mode: Parameters<typeof appRepo.saveReferenceDocParts>[3],
  ): Promise<Part[]> {
    const res = await appRepo.saveReferenceDocParts(appId, docId, titles.map(title => ({ title, origin: 'model' as const })), mode)
    if (res.kind !== 'saved') throw new Error(`save failed: ${res.kind}`)
    return res.parts
  }

  async function propose(
    appId: string,
    docId: string,
    ideas: Array<{ name: string; sourceSectionTitle?: string; sourcePartId?: string }>,
  ): Promise<string[]> {
    const res = await candRepo.upsertProposedCandidates({
      workspaceId: WS, applicationId: appId, referenceDocId: docId, proposerVersion: 'test@1',
      candidates: ideas.map(i => ({ description: `about ${i.name}`, tags: [], ...i })),
    })
    return res.candidateIds
  }
  /** A test in some variant built from `candidateTestId`; raw insert, only
   * the link matters to the keep-in-use rule. */
  async function linkTest(appId: string, candidateTestId: string, opts: { passing?: boolean } = {}) {
    const scriptId = opts.passing ? `script-${candidateTestId}` : undefined
    await mongoose.connection.db!.collection('testcases').insertOne({
      _id: `tc-${candidateTestId}` as never,
      workspaceId: WS, applicationId: appId, variantId: VARIANT, candidateTestId,
      name: `test for ${candidateTestId}`, type: 'test', updatedAt: new Date(),
      ...(scriptId ? { testScriptId: scriptId } : {}),
    })
    if (scriptId) {
      await mongoose.connection.db!.collection('testscripts').insertOne({
        _id: scriptId as never, variantId: VARIANT, healthStatus: 'passing',
      })
    }
  }
  const idea = (id: string) => CandidateTest.findById(id).lean().exec()
  const outboxCount = () => mongoose.connection.db!.collection('candidateproposaloutboxes').countDocuments()

  beforeEach(async () => {
    await Application.deleteMany({})
    await CandidateTest.deleteMany({})
    await mongoose.connection.db!.collection('testcases').deleteMany({})
    await mongoose.connection.db!.collection('testscripts').deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('saving parts on a read', () => {
    it('a re-read returning the same titles keeps every id, matching case and spacing loosely', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const first = await saveTitles(appId, docId, ['Search options', 'Saved searches'], { keepPartIds: new Set() })
      const again = await saveTitles(appId, docId, ['  search   OPTIONS ', 'Saved searches'], { keepPartIds: new Set() })
      expect(again!.map(p => p.id)).toEqual(first!.map(p => p.id))
      expect((await partsOf(appId, docId))!.map(p => p.title)).toEqual(['Search options', 'Saved searches'])
    })

    it('a part the re-read did not return is removed when nothing uses it, and a new title gets a new id', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const first = idByTitle((await saveTitles(appId, docId, ['A', 'B'], { keepPartIds: new Set() }))!)
      const next = await saveTitles(appId, docId, ['A', 'C'], { keepPartIds: new Set() })
      expect(next!.map(p => p.title)).toEqual(['A', 'C'])
      expect(next![0]!.id).toBe(first.A)
      expect(Object.values(first)).not.toContain(next![1]!.id)
    })

    it('a part whose ideas are in use is kept and marked no longer in the document; the first date stays; a later read that returns it clears the mark', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const parts = idByTitle((await saveTitles(appId, docId, ['Gift cards', 'Discounts'], { keepPartIds: new Set() }))!)
      const [used] = await propose(appId, docId, [{ name: 'Pay with a gift card', sourcePartId: parts['Gift cards'] }])
      await linkTest(appId, used!)

      const inUse = await candRepo.listReferencedPartIds(appId, docId)
      expect([...inUse]).toEqual([parts['Gift cards']])

      await saveTitles(appId, docId, ['Discounts'], { keepPartIds: inUse })
      const kept = (await partsOf(appId, docId))!.find(p => p.id === parts['Gift cards'])
      expect(kept?.missingFromSourceAt).toBeInstanceOf(Date)
      const firstMark = kept!.missingFromSourceAt!.getTime()

      await saveTitles(appId, docId, ['Discounts'], { keepPartIds: inUse })
      const stillKept = (await partsOf(appId, docId))!.find(p => p.id === parts['Gift cards'])
      expect(stillKept!.missingFromSourceAt!.getTime()).toBe(firstMark)

      await saveTitles(appId, docId, ['Gift cards', 'Discounts'], { keepPartIds: inUse })
      const back = (await partsOf(appId, docId))!.find(p => p.id === parts['Gift cards'])
      expect(back?.missingFromSourceAt).toBeUndefined()
    })

    it('a part whose only idea is unused but user-edited survives a re-read that drops it, and the idea still counts', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'requirements' })
      const parts = idByTitle((await saveTitles(appId, docId, ['Gift cards', 'Discounts'], { keepPartIds: new Set() }))!)
      const [edited, unused] = await propose(appId, docId, [
        { name: 'Pay with a gift card', sourcePartId: parts['Gift cards'] },
        { name: 'Apply a code', sourcePartId: parts.Discounts },
      ])
      await CandidateTest.updateOne({ _id: edited }, { $set: { userEdited: true } })

      // What the re-read route does first: clear the unedited, unused ideas.
      await candRepo.clearProposedForReferenceDoc(appId, docId)
      expect(await idea(unused!)).toBeNull()

      // The re-read returns neither title.
      const referenced = await candRepo.listReferencedPartIds(appId, docId)
      await saveTitles(appId, docId, ['Something new'], { keepPartIds: referenced })

      const saved = (await partsOf(appId, docId))!
      const gift = saved.find(p => p.id === parts['Gift cards'])
      expect(gift?.missingFromSourceAt).toBeInstanceOf(Date)
      expect(saved.find(p => p.id === parts.Discounts)).toBeUndefined()
      expect((await idea(edited!))?.sourcePartId).toBe(parts['Gift cards'])

      // Kept for its link, but a part no longer in the document never counts.
      const r = await getIssueCoverage({ workspaceId: WS, applicationId: appId, variantId: VARIANT, dimension: 'requirement' })
      expect(r.byIssue.find(row => row.source === 'document' && row.partId === parts['Gift cards'])).toBeUndefined()
    })

    it('a read with no parts saves an empty list, not a missing one', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await saveTitles(appId, docId, [], { keepPartIds: new Set() })
      expect(await partsOf(appId, docId)).toEqual([])
    })
  })

  describe('parts from the document structure', () => {
    type Keyed = { id: string; title: string; sourceKey?: string; origin?: string }
    const doc = (title: string, sourceKey: string) => ({ title, sourceKey, origin: 'document' as const })
    async function saveKeyed(
      appId: string,
      docId: string,
      parts: Array<ReturnType<typeof doc>>,
      opts: { textHash?: string; keep?: Set<string> } = {},
    ) {
      return appRepo.saveReferenceDocParts(appId, docId, parts, { keepPartIds: opts.keep ?? new Set() },
        opts.textHash !== undefined ? { textHash: opts.textHash } : {})
    }
    const savedParts = async (appId: string, docId: string) => (await partsOf(appId, docId)) as Keyed[]

    it('a part keeps its id when its text changes but its key does not, and takes the new title', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await saveKeyed(appId, docId, [doc('REQ-1 Log in', 'id:REQ-1'), doc('REQ-2 Log out', 'id:REQ-2')])
      const before = await savedParts(appId, docId)
      await saveKeyed(appId, docId, [doc('REQ-1 Sign in with email', 'id:REQ-1'), doc('REQ-2 Log out', 'id:REQ-2')])
      const after = await savedParts(appId, docId)
      expect(after.map(p => p.id)).toEqual(before.map(p => p.id))
      expect(after[0]).toMatchObject({ title: 'REQ-1 Sign in with email', sourceKey: 'id:REQ-1', origin: 'document' })
    })

    it('two parts with the same title but different keys stay two parts, and are never merged by title', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await saveKeyed(appId, docId, [doc('Login', 'h:admin/login'), doc('Login', 'h:customer/login')])
      const first = await savedParts(appId, docId)
      expect(first).toHaveLength(2)
      expect(new Set(first.map(p => p.id)).size).toBe(2)

      // A new key with a title an existing keyed part has gets a new id.
      await saveKeyed(appId, docId, [doc('Login', 'h:admin/login'), doc('Login', 'h:partner/login')])
      const second = await savedParts(appId, docId)
      expect(second[0]!.id).toBe(first[0]!.id)
      expect(first.map(p => p.id)).not.toContain(second[1]!.id)
    })

    it('a part saved before keys existed is matched once by title, then carries the key and origin', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const legacy = await saveTitles(appId, docId, ['Log in', 'Search'], { keepPartIds: new Set() })
      await mongoose.connection.db!.collection('applications').updateOne(
        { _id: appId as never, 'referenceDocs.id': docId },
        { $unset: { 'referenceDocs.$.parts.$[].origin': '' } },
      )
      await saveKeyed(appId, docId, [doc('Log in', 'h:log in'), doc('Search', 'h:search')])
      const after = await savedParts(appId, docId)
      expect(after.map(p => p.id)).toEqual(legacy.map(p => p.id))
      expect(after[0]).toMatchObject({ sourceKey: 'h:log in', origin: 'document' })
    })

    it('a model split matched by title to a keyed part keeps the key and origin', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await saveKeyed(appId, docId, [doc('Search', 'h:search')])
      const [part] = await saveTitles(appId, docId, ['search'], 'keep-all')
      expect(part).toMatchObject({ title: 'Search', sourceKey: 'h:search', origin: 'document' })
    })

    it('records the text the parts came from, and refuses to save against changed text', async () => {
      const { appId, docId } = await makeAppWithDoc({ contentHash: 'v1' })
      expect((await saveKeyed(appId, docId, [doc('A', 'h:a')], { textHash: 'v1' })).kind).toBe('saved')
      expect((await rawDoc(appId, docId)).partsContentHash).toBe('v1')

      await mongoose.connection.db!.collection('applications').updateOne(
        { _id: appId as never, 'referenceDocs.id': docId },
        { $set: { 'referenceDocs.$.contentHash': 'v2' } },
      )
      expect(await saveKeyed(appId, docId, [doc('B', 'h:b')], { textHash: 'v1' })).toEqual({ kind: 'text-changed' })
      expect((await savedParts(appId, docId)).map(p => p.title)).toEqual(['A'])
      expect((await rawDoc(appId, docId)).partsContentHash).toBe('v1')
    })

    it('a deleted document is not found, with or without a text check', async () => {
      const { appId } = await makeAppWithDoc()
      expect(await saveKeyed(appId, 'gone', [doc('A', 'h:a')], { textHash: 'hash' })).toEqual({ kind: 'not-found' })
      expect(await saveKeyed(appId, 'gone', [doc('A', 'h:a')])).toEqual({ kind: 'not-found' })
    })

    it('tells a read whether the text is still the one it started from', async () => {
      const { appId, docId } = await makeAppWithDoc({ contentHash: 'v1' })
      expect(await appRepo.checkReferenceDocText(appId, docId, 'v1')).toBe('current')
      expect(await appRepo.checkReferenceDocText(appId, docId, 'v0')).toBe('text-changed')
      expect(await appRepo.checkReferenceDocText(appId, 'gone', 'v1')).toBe('not-found')
    })

    it('the boot pass records no text, so the next read rebuilds its parts', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsContentHash: undefined })
      await saveTitles(appId, docId, ['A'], 'keep-all')
      expect((await rawDoc(appId, docId)).partsContentHash).toBeUndefined()
    })
  })

  describe('a person confirming the parts', () => {
    const quoted = (title: string) => ({ title, quote: title, origin: 'model' as const })
    async function saveQuoted(appId: string, docId: string, titles: string[]) {
      const res = await appRepo.saveReferenceDocParts(appId, docId, titles.map(quoted), { keepPartIds: new Set() }, { textHash: 'hash' })
      if (res.kind !== 'saved') throw new Error(res.kind)
      return idByTitle(res.parts)
    }

    it('counts the kept parts, unticks the rest, and stamps the document', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in', 'Glossary', 'Log out'])
      const res = await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!, ids['Log out']!], 'hash')
      expect(res).toEqual({ kind: 'confirmed', excludedPartIds: [ids.Glossary] })
      const raw = await rawDoc(appId, docId)
      expect(raw.partsConfirmedAt).toBeInstanceOf(Date)
      expect((raw.parts as Part[]).map(p => [p.title, (p as { excluded?: boolean }).excluded ?? false]))
        .toEqual([['Log in', false], ['Glossary', true], ['Log out', false]])
    })

    it('cannot keep a part with no quote, and leaves a part no longer in the document as it was', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in'])
      await mongoose.connection.db!.collection('applications').updateOne(
        { _id: appId as never, 'referenceDocs.id': docId },
        { $push: { 'referenceDocs.$.parts': { $each: [
          { id: 'no-quote', title: 'Old part', origin: 'model' },
          { id: 'gone', title: 'Gone', quote: 'Gone', origin: 'model', missingFromSourceAt: new Date() },
        ] } } } as never,
      )
      const res = await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!, 'no-quote', 'gone'], 'hash')
      expect(res).toEqual({ kind: 'confirmed', excludedPartIds: ['no-quote'] })
      const gone = ((await rawDoc(appId, docId)).parts as Array<{ id: string; excluded?: boolean }>).find(p => p.id === 'gone')
      expect(gone?.excluded).toBeUndefined()
    })

    it('a refresh that changes the text drops the confirmation, and a review of the old list is refused', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'requirements', partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in', 'Glossary'])
      await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!, ids.Glossary!], 'hash')
      const input = { workspaceId: WS, applicationId: appId, variantId: VARIANT, dimension: 'requirement' as const }
      expect((await getIssueCoverage(input)).total).toBe(2)

      const refreshed = await appRepo.updateReferenceDocContent(appId, WS, docId, {
        text: 'new content', sizeBytes: 11, originalSizeBytes: 11, mimeType: 'text/markdown',
        extractorVersion: 'passthrough@1', contentHash: 'hash-2', fetchedAt: new Date(),
      }, 1e9, 1e9)
      expect(refreshed.kind).toBe('ok')
      expect((await rawDoc(appId, docId)).partsConfirmedAt).toBeUndefined()
      expect((await getIssueCoverage(input)).total).toBe(0)
      expect((await getIssueCoverage(input)).documentsAwaitingReview).toBe(1)

      // A panel still open on the old list cannot confirm it or untick anything.
      expect(await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!], 'hash')).toEqual({ kind: 'text-changed' })
      const raw = await rawDoc(appId, docId)
      expect(raw.partsConfirmedAt).toBeUndefined()
      expect((raw.parts as Array<{ excluded?: boolean }>).some(p => p.excluded)).toBe(false)
    })

    it('a stale confirmation stamp on a list from older text never counts', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'requirements' })
      await saveQuoted(appId, docId, ['Log in'])
      await mongoose.connection.db!.collection('applications').updateOne(
        { _id: appId as never, 'referenceDocs.id': docId },
        { $set: { 'referenceDocs.$.contentHash': 'hash-2', 'referenceDocs.$.partsConfirmedAt': new Date() } },
      )
      const r = await getIssueCoverage({ workspaceId: WS, applicationId: appId, variantId: VARIANT, dimension: 'requirement' })
      expect(r.total).toBe(0)
      expect(r.documentsAwaitingReview).toBe(1)
    })

    it('refuses a review of an older list, changing nothing', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in'])
      expect(await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!], 'older-hash')).toEqual({ kind: 'text-changed' })
      expect((await rawDoc(appId, docId)).partsConfirmedAt).toBeUndefined()
      expect(await appRepo.confirmReferenceDocParts(appId, 'no-such-doc', [], 'hash')).toEqual({ kind: 'not-found' })
    })

    it('a new list for the text asks for a new review, but keeps a part unticked', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in', 'Glossary'])
      await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!], 'hash')
      await saveQuoted(appId, docId, ['Log in', 'Glossary'])
      const raw = await rawDoc(appId, docId)
      expect(raw.partsConfirmedAt).toBeUndefined()
      expect((raw.parts as Array<{ title: string; excluded?: boolean }>).find(p => p.title === 'Glossary')?.excluded).toBe(true)
    })

    it('archives the active proposed tests of unticked parts only, and is safe to run again', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const [a, b] = await propose(appId, docId, [
        { name: 'Glossary test', sourcePartId: 'part-glossary' },
        { name: 'Login test', sourcePartId: 'part-login' },
      ])
      expect(await candRepo.archiveProposedForParts(appId, docId, ['part-glossary'])).toBe(1)
      expect((await idea(a!))?.active).toBe(false)
      expect((await idea(b!))?.active).toBe(true)
      expect(await candRepo.archiveProposedForParts(appId, docId, ['part-glossary'])).toBe(0)
    })

    it('saves the type picked in the review with the confirm, and a refused review changes neither', async () => {
      const { appId, docId } = await makeAppWithDoc({ partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Log in'])
      expect(await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!], 'older-hash', 'requirements'))
        .toEqual({ kind: 'text-changed' })
      let raw = await rawDoc(appId, docId)
      expect(raw.kind).toBeUndefined()
      expect(raw.partsConfirmedAt).toBeUndefined()
      await appRepo.confirmReferenceDocParts(appId, docId, [ids['Log in']!], 'hash', 'requirements')
      raw = await rawDoc(appId, docId)
      expect(raw.kind).toBe('requirements')
      expect(raw.partsConfirmedAt).toBeInstanceOf(Date)
    })

    it('confirming a Reference document archives the unticked parts\' tests and adds nothing to coverage', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'reference', partsConfirmedAt: undefined })
      const ids = await saveQuoted(appId, docId, ['Search', 'Glossary'])
      const [search, glossary] = await propose(appId, docId, [
        { name: 'Search test', sourcePartId: ids.Search },
        { name: 'Glossary test', sourcePartId: ids.Glossary },
      ])
      const res = await appRepo.confirmReferenceDocParts(appId, docId, [ids.Search!], 'hash')
      if (res.kind !== 'confirmed') throw new Error(res.kind)
      expect(await candRepo.archiveProposedForParts(appId, docId, res.excludedPartIds)).toBe(1)
      expect((await idea(search!))?.active).toBe(true)
      expect((await idea(glossary!))?.active).toBe(false)
      const r = await getIssueCoverage({ workspaceId: WS, applicationId: appId, variantId: VARIANT, dimension: 'requirement' })
      expect(r.total).toBe(0)
      expect(r.documentsAwaitingReview).toBe(0)
    })
  })

  describe('which part a test idea belongs to', () => {
    it('a new idea is stamped with its part', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const [id] = await propose(appId, docId, [{ name: 'Apply a code', sourcePartId: 'part-1' }])
      expect((await idea(id!))?.sourcePartId).toBe('part-1')
    })

    it('a re-read whose proposal matches an existing idea leaves that idea in its part', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const [original] = await propose(appId, docId, [{ name: 'Apply a code', sourcePartId: 'part-1' }])
      await linkTest(appId, original!)
      // The route clears unused ideas before a re-read; this one is in use.
      await candRepo.clearProposedForReferenceDoc(appId, docId)

      const [matched] = await propose(appId, docId, [{ name: 'Apply a code', sourcePartId: 'part-2' }])
      expect(matched).toBe(original)
      expect((await idea(original!))?.sourcePartId).toBe('part-1')
    })

    it('deleting the document clears the part on the ideas it keeps', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const [id] = await propose(appId, docId, [{ name: 'Apply a code', sourcePartId: 'part-1' }])
      await linkTest(appId, id!)
      await candRepo.cascadeReferenceDocDelete(appId, docId, WS)
      const row = await idea(id!)
      expect(row?.wasOrphaned).toBe(true)
      expect(row?.sourcePartId).toBeUndefined()
    })
  })

  describe('the boot pass', () => {
    it('builds parts from section labels, puts blank labels in one catch-all part named after the document, and assigns every idea, with no proposer job', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const ids = await propose(appId, docId, [
        { name: 'one', sourceSectionTitle: 'Search options' },
        { name: 'two', sourceSectionTitle: '  search OPTIONS' },
        { name: 'three', sourceSectionTitle: 'Saved searches' },
        { name: 'four', sourceSectionTitle: '   ' },
        { name: 'five', sourceSectionTitle: '' },
        { name: 'six' },
      ])
      const before = await outboxCount()

      const res = await backfillDocumentParts()

      const parts = (await partsOf(appId, docId))!
      expect(parts.map(p => p.title).sort()).toEqual(['Checkout-requirements.docx', 'Saved searches', 'Search options'])
      const byTitle = idByTitle(parts)
      const partOf = async (id: string) => (await idea(id))?.sourcePartId
      expect(await partOf(ids[0]!)).toBe(byTitle['Search options'])
      expect(await partOf(ids[1]!)).toBe(byTitle['Search options'])
      expect(await partOf(ids[2]!)).toBe(byTitle['Saved searches'])
      for (const i of [3, 4, 5]) expect(await partOf(ids[i]!)).toBe(byTitle['Checkout-requirements.docx'])
      expect(res).toMatchObject({ documentsUpdated: 1, ideasAssigned: 6, failed: 0 })
      expect(await outboxCount()).toBe(before)
    })

    it('finishes a document whose parts were saved but whose ideas were not all assigned, reusing the saved ids', async () => {
      const { appId, docId } = await makeAppWithDoc()
      const saved = idByTitle((await saveTitles(appId, docId, ['Search options'], 'keep-all'))!)
      const [assigned, missed, other] = await propose(appId, docId, [
        { name: 'one', sourceSectionTitle: 'Search options', sourcePartId: saved['Search options'] },
        { name: 'two', sourceSectionTitle: 'Search options' },
        { name: 'three', sourceSectionTitle: 'Saved searches' },
      ])

      await backfillDocumentParts()

      const byTitle = idByTitle((await partsOf(appId, docId))!)
      expect(byTitle['Search options']).toBe(saved['Search options'])
      expect((await idea(assigned!))?.sourcePartId).toBe(saved['Search options'])
      expect((await idea(missed!))?.sourcePartId).toBe(saved['Search options'])
      expect((await idea(other!))?.sourcePartId).toBe(byTitle['Saved searches'])
    })

    it('a repeat run writes nothing, and a document with no ideas gets an empty list', async () => {
      const { appId, docId } = await makeAppWithDoc()
      await propose(appId, docId, [{ name: 'one', sourceSectionTitle: 'A' }])
      const empty = await makeAppWithDoc()

      await backfillDocumentParts()
      expect(await partsOf(empty.appId, empty.docId)).toEqual([])
      const partsAfterFirst = await partsOf(appId, docId)

      const res = await backfillDocumentParts()
      expect(res).toMatchObject({ documentsUpdated: 0, ideasAssigned: 0 })
      expect(await partsOf(appId, docId)).toEqual(partsAfterFirst)
    })
  })

  describe('counting', () => {
    it('switching a document from Reference to Requirements counts its parts on the next load, with no re-read or proposer job', async () => {
      const { appId, docId } = await makeAppWithDoc({ kind: 'reference' })
      const parts = idByTitle((await saveTitles(appId, docId, ['A', 'B', 'C'], { keepPartIds: new Set() }))!)
      const [ready] = await propose(appId, docId, [
        { name: 'covers A', sourcePartId: parts.A },
        { name: 'idea for B', sourcePartId: parts.B },
      ])
      await linkTest(appId, ready!, { passing: true })
      const before = await outboxCount()
      const input = { workspaceId: WS, applicationId: appId, variantId: VARIANT, dimension: 'requirement' as const }

      expect((await getIssueCoverage(input)).total).toBe(0)

      await appRepo.setReferenceDocKind(appId, WS, docId, 'requirements')
      const r = await getIssueCoverage(input)
      expect(r.total).toBe(3)
      expect(r.coveredCount).toBe(1)
      expect(r.byIssue.find(row => row.source === 'document' && row.partId === parts.B))
        .toMatchObject({ state: 'has-candidate', ideaCount: 1, scriptedCount: 0 })
      expect(await outboxCount()).toBe(before)
    })
  })
}
