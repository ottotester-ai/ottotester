/**
 * CandidateTest external-issue provenance — real-Mongoose integration.
 *
 * Exercises the REAL canonical builder (`upsertProposedCandidates`, not a
 * mock) to prove it stamps the generic `linked*` fields at creation, plus
 * the ingest's idempotency + supersede-stale helpers against a live model.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-candidate-issuelink-integration'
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
  describe.skip('candidate issue-link — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const {
    upsertProposedCandidates,
    findById,
    hasCandidateForIssueRevision,
    clearProposedForIssue,
    cascadeIssueDelete,
  } = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-issuelink-test'
  const LINK = {
    linkedProvider: 'jira', linkedConnectionId: 'c-1', linkedExternalId: '100',
    linkedDisplayKey: 'PROJ-1', linkedIssueType: '10', linkedRevisionToken: 'rev-1',
    linkedIssueSummary: 'Sign in', linkedProjectId: 'p-1', linkedProjectKey: 'PROJ',
  }

  beforeEach(async () => {
    await CandidateTest.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('external-issue provenance', () => {
    it('the real builder stamps the link fields (no referenceDocId) at creation', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-jira', proposerVersion: 'test@1',
        issueLink: LINK,
        candidates: [{ name: 'Sign in works', description: 'd', intent: 'happy-path', tags: [] }],
      })
      const row = await findById(res.candidateIds[0])
      expect(row).toMatchObject({
        linkedProvider: 'jira', linkedExternalId: '100', linkedDisplayKey: 'PROJ-1',
        linkedRevisionToken: 'rev-1', linkedIssueSummary: 'Sign in', linkedProjectKey: 'PROJ',
        source: 'proposed',
      })
      expect(row?.referenceDocId ?? null).toBeNull() // single-source
    })

    it('hasCandidateForIssueRevision gates idempotency by the imported revision', async () => {
      await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-idem', proposerVersion: 'test@1', issueLink: LINK,
        candidates: [{ name: 'Sign in works', description: 'd', tags: [] }],
      })
      expect(await hasCandidateForIssueRevision('app-idem', 'jira', 'c-1', '100', 'rev-1')).toBe(true)
      expect(await hasCandidateForIssueRevision('app-idem', 'jira', 'c-1', '100', 'rev-2')).toBe(false)
    })

    it('clearProposedForIssue removes the issue\'s proposed candidates (supersede-stale)', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-clear', proposerVersion: 'test@1', issueLink: LINK,
        candidates: [{ name: 'Sign in works', description: 'd', tags: [] }],
      })
      const { deleted } = await clearProposedForIssue('app-clear', 'jira', 'c-1', '100')
      expect(deleted).toBe(1)
      expect(await findById(res.candidateIds[0])).toBeNull()
    })
  })

  describe('cascadeIssueDelete — deleted upstream issue', () => {
    it('hard-deletes auto-generated candidates but ORPHANS (keeps) user-edited ones', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-del', proposerVersion: 'test@1', issueLink: LINK,
        candidates: [
          { name: 'Auto A', description: 'd', tags: [] },
          { name: 'Edited B', description: 'd', tags: [] },
        ],
      })
      const [autoId, editedId] = res.candidateIds
      // Simulate an operator edit on the second candidate.
      await CandidateTest.updateOne({ _id: editedId }, { $set: { userEdited: true } })

      const out = await cascadeIssueDelete('app-del', 'jira', 'c-1', '100')
      expect(out).toEqual({ deleted: 1, orphaned: 1 })

      // Auto-generated → gone.
      expect(await findById(autoId)).toBeNull()

      // User-edited → preserved, detached from the deleted issue's coverage,
      // but the display key is retained as an "originally from PROJ-1" breadcrumb.
      const kept = await findById(editedId)
      expect(kept).toMatchObject({
        wasOrphaned: true,
        linkedProvider: null,
        linkedConnectionId: null,
        linkedExternalId: null,
        linkedRevisionToken: null,
        linkedDisplayKey: 'PROJ-1', // retained breadcrumb
      })
    })

    it('does not touch candidates linked to a DIFFERENT issue', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-del2', proposerVersion: 'test@1',
        issueLink: { ...LINK, linkedExternalId: '200', linkedDisplayKey: 'PROJ-2' },
        candidates: [{ name: 'Other', description: 'd', tags: [] }],
      })
      const out = await cascadeIssueDelete('app-del2', 'jira', 'c-1', '100') // different externalId
      expect(out).toEqual({ deleted: 0, orphaned: 0 })
      expect(await findById(res.candidateIds[0])).not.toBeNull()
    })
  })
}
