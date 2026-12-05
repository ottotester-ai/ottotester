/**
 * Suggestions a test was built from are never deleted out from under it —
 * real-Mongoose integration.
 *
 * A test remembers its suggestion in `TestCase.candidateTestId`, and
 * coverage reads that link. Every path that deletes suggestions now asks
 * whether a test, in ANY variant, uses one first. These run the real
 * repository against a live database, because the rule lives in filtered
 * deletes and updates that a mocked model would happily accept.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-candidate-keeplinked-integration'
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
  describe.skip('keep suggestions that tests use — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const repo = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-keeplinked'
  const APP = 'app-keeplinked'
  const DOC = 'doc-1'
  const ISSUE = { linkedProvider: 'jira', linkedConnectionId: 'c-1', linkedExternalId: '100' }
  const ISSUE_LINK = {
    ...ISSUE, linkedDisplayKey: 'PROJ-1', linkedIssueType: '10', linkedRevisionToken: 'rev-1',
  }

  const testCases = () => mongoose.connection.db!.collection('testcases')

  /** A test in some variant that was built from `candidateTestId`. Raw
   * insert: only the link matters to the rule under test. */
  async function linkTest(candidateTestId: string, variantId = 'variant-B') {
    await testCases().insertOne({
      _id: `tc-${candidateTestId}-${variantId}` as never,
      applicationId: APP, variantId, candidateTestId, name: `test for ${candidateTestId}`,
    })
  }

  async function proposeFromDoc(names: string[], referenceDocId = DOC): Promise<string[]> {
    const res = await repo.upsertProposedCandidates({
      workspaceId: WS, applicationId: APP, referenceDocId, proposerVersion: 'test@1',
      candidates: names.map(name => ({ name, description: `about ${name}`, tags: [] })),
    })
    return res.candidateIds
  }

  async function proposeFromIssue(names: string[]): Promise<string[]> {
    const res = await repo.upsertProposedCandidates({
      workspaceId: WS, applicationId: APP, proposerVersion: 'test@1', issueLink: ISSUE_LINK,
      candidates: names.map(name => ({ name, description: `about ${name}`, tags: [] })),
    })
    return res.candidateIds
  }

  const get = (id: string) => CandidateTest.findById(id).lean().exec()

  beforeEach(async () => {
    await CandidateTest.deleteMany({})
    await testCases().deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('re-reading a source', () => {
    it('keeps a suggestion a test in another variant uses, and marks it pending', async () => {
      const [used, unused] = await proposeFromDoc(['Search by number', 'Search by date'])
      await linkTest(used!)

      const res = await repo.clearProposedForReferenceDoc(APP, DOC)

      expect(res).toEqual({ deleted: 1, kept: 1 })
      expect(await get(unused!)).toBeNull()
      const kept = await get(used!)
      expect(kept?._id).toBe(used)
      expect(kept?.sourceCheckPendingAt).toBeInstanceOf(Date)
    })

    it('still keeps edited suggestions, without marking them pending', async () => {
      const [edited] = await proposeFromDoc(['Search by title'])
      await CandidateTest.updateOne({ _id: edited }, { $set: { userEdited: true } })

      await repo.clearProposedForReferenceDoc(APP, DOC)

      const row = await get(edited!)
      expect(row).not.toBeNull()
      expect(row?.sourceCheckPendingAt).toBeUndefined()
    })

    it('"Suggest again" clears document suggestions but never Jira ones', async () => {
      const [fromDoc] = await proposeFromDoc(['Search by number'])
      const [fromIssue] = await proposeFromIssue(['Sign in with SSO'])

      const res = await repo.clearProposedForApplication(APP)

      expect(res.deleted).toBe(1)
      expect(await get(fromDoc!)).toBeNull()
      expect(await get(fromIssue!)).not.toBeNull()
    })

    it('a suggestion counts for its revision only when saved after the given time', async () => {
      const before = new Date(Date.now() - 60_000)
      await proposeFromIssue(['Reset a password'])
      const after = new Date(Date.now() + 60_000)
      expect(await repo.hasCandidateForIssueRevision(APP, 'jira', 'c-1', '100', 'rev-1')).toBe(true)
      expect(await repo.hasCandidateForIssueRevision(APP, 'jira', 'c-1', '100', 'rev-1', before)).toBe(true)
      expect(await repo.hasCandidateForIssueRevision(APP, 'jira', 'c-1', '100', 'rev-1', after)).toBe(false)
    })

    it('a changed Jira issue keeps the suggestions tests use, pending', async () => {
      const [used, unused] = await proposeFromIssue(['Sign in with SSO', 'Sign out'])
      await linkTest(used!)

      const res = await repo.clearProposedForIssue(APP, 'jira', 'c-1', '100')

      expect(res).toEqual({ deleted: 1, kept: 1, keptIds: [used] })
      expect(await get(unused!)).toBeNull()
      expect((await get(used!))?.sourceCheckPendingAt).toBeInstanceOf(Date)
    })

    it('an issue whose mapped content is gone settles a used suggestion as no longer in the issue', async () => {
      const [used] = await proposeFromIssue(['Sign in with a passkey'])
      await linkTest(used!)

      const { keptIds } = await repo.clearProposedForIssue(APP, 'jira', 'c-1', '100')
      await repo.settleSourceCheck(
        { applicationId: APP, linkedProvider: 'jira', linkedConnectionId: 'c-1', linkedExternalId: '100' },
        keptIds,
      )

      const row = await get(used!)
      expect(row?.missingFromSourceAt).toBeInstanceOf(Date)
      expect(row?.sourceCheckPendingAt).toBeUndefined()
    })

    it('a new re-read clears a match left by an earlier one that never settled', async () => {
      const [used] = await proposeFromDoc(['Search by number'])
      await linkTest(used!)
      await repo.clearProposedForReferenceDoc(APP, DOC)
      await repo.markSeenInSource([used!])

      await repo.clearProposedForReferenceDoc(APP, DOC)

      expect((await get(used!))?.seenInSourceAt).toBeUndefined()
    })
  })

  describe('settling a re-read', () => {
    async function pendingTrio() {
      const [seen, missing, unproved] = await proposeFromDoc(['Seen again', 'Gone', 'Unclear'])
      for (const id of [seen!, missing!, unproved!]) await linkTest(id)
      await repo.clearProposedForReferenceDoc(APP, DOC)
      return { seen: seen!, missing: missing!, unproved: unproved! }
    }

    it('clears the mark on a match, sets it on a proved absence, and leaves the rest alone', async () => {
      const { seen, missing, unproved } = await pendingTrio()
      const earlier = new Date('2026-01-01T00:00:00Z')
      await CandidateTest.updateMany(
        { _id: { $in: [seen, unproved] } },
        { $set: { missingFromSourceAt: earlier } },
      )

      await repo.markSeenInSource([seen])
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [missing])

      expect((await get(seen))?.missingFromSourceAt).toBeUndefined()
      expect((await get(missing))?.missingFromSourceAt).toBeInstanceOf(Date)
      // Not proved either way: the earlier mark stands.
      expect((await get(unproved))?.missingFromSourceAt).toEqual(earlier)
      for (const id of [seen, missing, unproved]) {
        const row = await get(id)
        expect(row?.sourceCheckPendingAt).toBeUndefined()
        expect(row?.seenInSourceAt).toBeUndefined()
      }
    })

    it('a match wins over a "missing" from the same run', async () => {
      const { seen } = await pendingTrio()
      await repo.markSeenInSource([seen])
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [seen])
      expect((await get(seen))?.missingFromSourceAt).toBeUndefined()
    })

    it('keeps the first date when a suggestion is still missing', async () => {
      const { missing } = await pendingTrio()
      const first = new Date('2026-02-02T00:00:00Z')
      await CandidateTest.updateOne({ _id: missing }, { $set: { missingFromSourceAt: first } })
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [missing])
      expect((await get(missing))?.missingFromSourceAt).toEqual(first)
    })

    it('settling with nothing proved, as a retry does, sets no new mark', async () => {
      const { seen, missing } = await pendingTrio()
      await repo.markSeenInSource([seen])
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC })
      expect((await get(missing))?.missingFromSourceAt).toBeUndefined()
      expect((await get(missing))?.sourceCheckPendingAt).toBeUndefined()
    })

    it('touches only the source it settles', async () => {
      const { missing } = await pendingTrio()
      const [other] = await proposeFromDoc(['Other doc scenario'], 'doc-2')
      await linkTest(other!)
      await repo.clearProposedForReferenceDoc(APP, 'doc-2')

      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [missing, other!])

      const otherRow = await get(other!)
      expect(otherRow?.missingFromSourceAt).toBeUndefined()
      expect(otherRow?.sourceCheckPendingAt).toBeInstanceOf(Date)
    })

    it('is safe to run twice', async () => {
      const { seen, missing } = await pendingTrio()
      await repo.markSeenInSource([seen])
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [missing])
      const once = await get(missing)
      await repo.settleSourceCheck({ applicationId: APP, referenceDocId: DOC }, [missing])
      expect((await get(missing))?.missingFromSourceAt).toEqual(once?.missingFromSourceAt)
    })

    it('lists only the pending suggestions of the source, with their fingerprint', async () => {
      const { seen, missing, unproved } = await pendingTrio()
      const [notPending] = await proposeFromDoc(['Never used'], DOC)
      const pending = await repo.listPendingInSource({ applicationId: APP, referenceDocId: DOC })
      expect(pending.map(p => p._id).sort()).toEqual([seen, missing, unproved].sort())
      expect(pending.map(p => p._id)).not.toContain(notPending)
      expect(pending.every(p => typeof p.contentHash === 'string')).toBe(true)
    })
  })

  describe('removing a source', () => {
    it('a deleted document orphans the suggestions tests use instead of deleting them', async () => {
      const [used, unused] = await proposeFromDoc(['Search by number', 'Search by date'])
      await linkTest(used!)
      await CandidateTest.updateOne({ _id: used }, { $set: { missingFromSourceAt: new Date() } })

      const res = await repo.cascadeReferenceDocDelete(APP, DOC, WS)

      expect(res).toEqual({ deleted: 1, orphaned: 1 })
      expect(await get(unused!)).toBeNull()
      const kept = await get(used!)
      expect(kept).toMatchObject({ wasOrphaned: true, referenceDocId: null })
      // "document deleted" replaces "no longer in the document".
      expect(kept?.missingFromSourceAt).toBeUndefined()
    })

    it('a document delete sent for another workspace changes nothing', async () => {
      const [unused] = await proposeFromDoc(['Search by owner'])

      const res = await repo.cascadeReferenceDocDelete(APP, DOC, 'ws-someone-else')

      expect(res).toEqual({ deleted: 0, orphaned: 0 })
      expect(await get(unused!)).toMatchObject({ referenceDocId: DOC })
    })

    it('a removed Jira issue orphans the suggestions tests use', async () => {
      const [used, unused] = await proposeFromIssue(['Sign in with SSO', 'Sign out'])
      await linkTest(used!)

      const res = await repo.cascadeIssueDelete(APP, 'jira', 'c-1', '100')

      expect(res).toEqual({ deleted: 1, orphaned: 1 })
      expect(await get(unused!)).toBeNull()
      expect(await get(used!)).toMatchObject({ wasOrphaned: true, linkedExternalId: null })
    })
  })

  describe('deleting one suggestion', () => {
    it('refuses when a test uses it, and deletes nothing', async () => {
      const [used] = await proposeFromDoc(['Search by number'])
      await linkTest(used!, 'variant-C')

      await expect(repo.hardDelete(used!)).rejects.toBeInstanceOf(repo.CandidateInUseError)
      expect(await get(used!)).not.toBeNull()
    })

    it('deletes one no test uses', async () => {
      const [unused] = await proposeFromDoc(['Search by date'])
      await repo.hardDelete(unused!)
      expect(await get(unused!)).toBeNull()
    })
  })

  describe('deleting every suggestion of an app', () => {
    it('deletes every source, edited and archived, and keeps the ones tests use untouched', async () => {
      const [usedDoc, freeDoc, editedDoc] = await proposeFromDoc(['Used', 'Free', 'Edited'])
      const [freeIssue, usedArchived, freeArchived] = await proposeFromIssue(['From Jira', 'Archived but used', 'Archived and unused'])
      const manual = await repo.createUserCandidate({
        workspaceId: WS, applicationId: APP, name: 'Typed in', description: 'by hand',
      })
      await CandidateTest.updateOne({ _id: editedDoc }, { $set: { userEdited: true } })
      await repo.softDelete(usedArchived!)
      await repo.softDelete(freeArchived!)
      await linkTest(usedDoc!)
      await linkTest(usedArchived!)
      const otherApp = await repo.createUserCandidate({
        workspaceId: WS, applicationId: 'app-other', name: 'Elsewhere', description: 'other app',
      })

      const res = await repo.hardDeleteAllForApp(APP)

      expect(res).toEqual({ deleted: 5, kept: 2 })
      for (const id of [freeDoc!, editedDoc!, freeIssue!, freeArchived!, manual._id]) expect(await get(id)).toBeNull()
      const keptActive = await get(usedDoc!)
      expect(keptActive?.active).toBe(true)
      expect(keptActive?.sourceCheckPendingAt).toBeUndefined()
      expect((await get(usedArchived!))?.active).toBe(false)
      expect(await get(otherApp._id)).not.toBeNull()
    })

    it('deletes nothing when every suggestion is in use', async () => {
      const [used] = await proposeFromDoc(['Used'])
      await linkTest(used!)
      expect(await repo.hardDeleteAllForApp(APP)).toEqual({ deleted: 0, kept: 1 })
    })
  })
}
