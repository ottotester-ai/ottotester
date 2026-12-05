/**
 * "Was this Jira revision already imported?" against a real database.
 *
 * A job is queued with the revision seen at the time, but imports whatever
 * the issue says when it runs. The skip must therefore read the revision
 * the job recorded as processed, never the queued one, or a revision that
 * changed while queued would be paid for twice. Probe-and-skip on local
 * Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-issue-completed-revision-integration'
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
  describe.skip('completed Jira revision — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { ExternalIssueProposalOutbox } = await import('@server/db/models/ExternalIssueProposalOutbox.js')
  const repo = await import('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js')
  const { afterAll, beforeEach } = await import('vitest')

  const KEY = ['app-1', 'jira', 'c-1', '100'] as const

  /** A queue row, inserted raw: only the fields the lookup reads matter. */
  async function job(id: string, fields: Record<string, unknown>) {
    await ExternalIssueProposalOutbox.collection.insertOne({
      _id: id as never,
      applicationId: 'app-1', provider: 'jira', connectionId: 'c-1', externalId: '100',
      ...fields,
    })
  }

  beforeEach(async () => {
    await ExternalIssueProposalOutbox.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  it('a job queued at R1 that imported R2 counts as having imported R2, not R1', async () => {
    await job('row-1', { revisionToken: 'R1', status: 'inFlight' })
    await repo.recordProcessedIssue('row-1', { result: 'imported', revisionToken: 'R2', issueType: 't', issueLabelIds: [] })
    await ExternalIssueProposalOutbox.updateOne({ _id: 'row-1' }, { $set: { status: 'sent' } })

    expect(await repo.hasCompletedRevision(...KEY, 'R2', 0)).toBe(true)
    expect(await repo.hasCompletedRevision(...KEY, 'R1', 0)).toBe(false)
  })

  it('an unfinished job does not count, even with the revision recorded', async () => {
    await job('row-2', { revisionToken: 'R2', processedRevisionToken: 'R2', status: 'inFlight' })
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 0)).toBe(false)
  })

  // A row from before the read revision was kept counts by the revision it
  // was queued with, as sync always did. Revisions only move forward (Jira's
  // is the update time), so a job queued at the current revision imported
  // that revision.
  it('an older finished job with no recorded revision counts by the revision it was queued with', async () => {
    await job('row-3', { revisionToken: 'R2', status: 'sent' })
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 0)).toBe(true)
    expect(await repo.hasCompletedRevision(...KEY, 'R3', 0)).toBe(false)
  })

  it('another issue\'s finished job does not count', async () => {
    await job('row-4', { externalId: '200', revisionToken: 'R2', processedRevisionToken: 'R2', status: 'sent' })
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 0)).toBe(false)
  })

  it('a skip counts only while the sorting it was decided under is unchanged', async () => {
    await job('row-5', { revisionToken: 'R2', status: 'inFlight' })
    await repo.recordProcessedIssue('row-5', {
      result: 'skipped', revisionToken: 'R2', issueType: '', issueLabelIds: ['r', 'd'], reason: 'both', scopeVersion: 3,
    })
    await ExternalIssueProposalOutbox.updateOne({ _id: 'row-5' }, { $set: { status: 'sent' } })
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 3)).toBe(true)
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 4)).toBe(false)
  })

  it('an import still counts after the sorting changes', async () => {
    await job('row-6', { revisionToken: 'R2', processedRevisionToken: 'R2', importResult: 'imported', status: 'sent' })
    expect(await repo.hasCompletedRevision(...KEY, 'R2', 9)).toBe(true)
  })

  describe('the latest finished job per issue, skips included', () => {
    let n = 0
    async function finished(externalId: string, fields: Record<string, unknown>) {
      n++
      await job(`f-${n}`, {
        externalId, displayKey: `X-${externalId}`, projectId: 'p', revisionToken: `R${n}`, issueType: 't',
        status: 'sent', createdAt: new Date(Date.UTC(2026, 6, n)), ...fields,
      })
    }

    it('an issue whose latest job skipped it leaves the imported set, even with an older import on record', async () => {
      await finished('100', { importResult: 'imported', issueLabelIds: ['R'] })
      await finished('100', { importResult: 'skipped', skipReason: 'has no requirement or defect label', skipScopeVersion: 1 })
      await finished('200', { importResult: 'imported', issueLabelIds: ['D'] })
      const all = await repo.listAllImportedIssues('app-1', 'c-1')
      expect(all.map((r) => r.externalId)).toEqual(['200'])
      expect(all[0]).toMatchObject({ issueLabelIds: ['D'], importResult: 'imported' })
      const latest = await repo.listLatestFinishedIssues('app-1', 'c-1')
      expect(latest.find((r) => r.externalId === '100')).toMatchObject({ importResult: 'skipped', skipScopeVersion: 1 })
    })

    it('a row from before skips existed reads as an import with no labels', async () => {
      await finished('300', {})
      expect(await repo.listAllImportedIssues('app-1', 'c-1')).toEqual([
        expect.objectContaining({ externalId: '300', importResult: 'imported', issueLabelIds: [] }),
      ])
    })

    it('the status poll says a finished job was skipped, and why', async () => {
      await finished('100', { importResult: 'skipped', skipReason: 'has both a requirement label and a defect label' })
      const [s] = await repo.getLatestStatusForIssues('app-1', 'jira', 'c-1', ['100'])
      expect(s).toMatchObject({ status: 'sent', importResult: 'skipped', skipReason: 'has both a requirement label and a defect label' })
    })

    it('recording an import after a skip clears the skip reason', async () => {
      await job('row-x', { revisionToken: 'R9', status: 'inFlight', skipReason: 'old', skipScopeVersion: 2 })
      await repo.recordProcessedIssue('row-x', { result: 'imported', revisionToken: 'R9', issueType: '', issueLabelIds: ['R'] })
      const row = await ExternalIssueProposalOutbox.findById('row-x').lean()
      expect(row).toMatchObject({ importResult: 'imported', processedRevisionToken: 'R9', issueLabelIds: ['R'] })
      expect(row?.skipReason).toBeUndefined()
      expect(row?.skipScopeVersion).toBeUndefined()
    })
  })

  describe('GitHub fields on import rows', () => {
    it('saves "not planned" from the read and returns it with the read handle', async () => {
      await job('gh-1', {
        externalId: '900', displayKey: 'acme/web#9', projectId: 'p', revisionToken: 'R1', issueType: '',
        readHandle: '77/9', status: 'inFlight', createdAt: new Date(Date.UTC(2026, 8, 1)),
      })
      await repo.recordProcessedIssue('gh-1', { result: 'imported', revisionToken: 'R1', issueType: '', issueLabelIds: ['R'], notPlanned: true })
      await ExternalIssueProposalOutbox.updateOne({ _id: 'gh-1' }, { $set: { status: 'sent' } })
      const [row] = (await repo.listAllImportedIssues('app-1', 'c-1')).filter((r) => r.externalId === '900')
      expect(row).toMatchObject({ notPlanned: true, readHandle: '77/9' })
    })

    it('a rename updates the display key on every row of the issue', async () => {
      await job('gh-2', { externalId: '901', displayKey: 'old/web#1', projectId: 'p', revisionToken: 'R1', issueType: '', status: 'sent' })
      await job('gh-3', { externalId: '901', displayKey: 'old/web#1', projectId: 'p', revisionToken: 'R2', issueType: '', status: 'sent' })
      await repo.updateImportedIssueDisplayKey('app-1', 'c-1', '901', 'new/web#1')
      const rows = await ExternalIssueProposalOutbox.find({ externalId: '901' }).lean()
      expect(rows.map((r) => r.displayKey)).toEqual(['new/web#1', 'new/web#1'])
    })

    it('only the latest finished job counts: a revision that comes back after another is not done', async () => {
      const KEY3 = ['app-1', 'jira', 'c-1', '903'] as const
      const at = (s: number) => new Date(Date.UTC(2026, 9, 1, 0, 0, s))
      await job('abA-1', { externalId: '903', displayKey: 'a/b#3', projectId: 'p', revisionToken: 'A', processedRevisionToken: 'A', issueType: '', status: 'sent', createdAt: at(1), updatedAt: at(1) })
      expect(await repo.hasCompletedRevision(...KEY3, 'A', 0)).toBe(true)
      await job('abA-2', { externalId: '903', displayKey: 'a/b#3', projectId: 'p', revisionToken: 'B', processedRevisionToken: 'B', issueType: '', status: 'sent', createdAt: at(2), updatedAt: at(3) })
      expect(await repo.hasCompletedRevision(...KEY3, 'A', 0)).toBe(false)
      expect(await repo.hasCompletedRevision(...KEY3, 'B', 0)).toBe(true)
      expect(await repo.latestFinishedImportAt(...KEY3)).toEqual(at(3))
    })

    it('a moved issue gets its new key and read handle on every row', async () => {
      await job('mv-1', { externalId: '905', displayKey: 'acme/web#5', readHandle: '77/5', projectId: 'p', revisionToken: 'A', issueType: '', status: 'sent' })
      await job('mv-2', { externalId: '905', displayKey: 'acme/web#5', readHandle: '77/5', projectId: 'p', revisionToken: 'B', issueType: '', status: 'pending' })
      await repo.updateImportedIssueDisplayKey('app-1', 'c-1', '905', 'acme/api#9', '78/9')
      const rows = await ExternalIssueProposalOutbox.find({ externalId: '905' }).lean()
      expect(rows.map((r) => [r.displayKey, r.readHandle])).toEqual([['acme/api#9', '78/9'], ['acme/api#9', '78/9']])
    })

    it('the finish time of the latest import stays put when a rename rewrites its row', async () => {
      const KEY4 = ['app-1', 'jira', 'c-1', '904'] as const
      const finished = new Date(Date.UTC(2026, 9, 1, 0, 0, 5))
      await job('rn-1', { externalId: '904', displayKey: 'old/x#4', projectId: 'p', revisionToken: 'A', issueType: '', status: 'sent', createdAt: finished, sentAt: finished, updatedAt: finished })
      await repo.updateImportedIssueDisplayKey('app-1', 'c-1', '904', 'new/x#4')
      expect((await ExternalIssueProposalOutbox.findById('rn-1').lean())?.displayKey).toBe('new/x#4')
      expect(await repo.latestFinishedImportAt(...KEY4)).toEqual(finished)
    })

    it('records the sections an import had nothing in, and clears them on a later import', async () => {
      await job('gh-4', { externalId: '902', displayKey: 'a/b#2', projectId: 'p', revisionToken: 'R1', issueType: '', status: 'inFlight' })
      await repo.recordProcessedIssue('gh-4', { result: 'imported', revisionToken: 'R1', issueType: '', issueLabelIds: [], emptySectionFieldIds: ['section:acceptance criteria'] })
      expect((await ExternalIssueProposalOutbox.findById('gh-4').lean())?.emptySectionFieldIds).toEqual(['section:acceptance criteria'])
      await ExternalIssueProposalOutbox.updateOne({ _id: 'gh-4' }, { $set: { status: 'sent' } })
      const listed = async () => (await repo.listAllImportedIssues('app-1', 'c-1')).find((r) => r.externalId === '902')
      expect((await listed())?.emptySection).toBe(true)
      await repo.recordProcessedIssue('gh-4', { result: 'imported', revisionToken: 'R2', issueType: '', issueLabelIds: [] })
      expect((await ExternalIssueProposalOutbox.findById('gh-4').lean())?.emptySectionFieldIds).toBeUndefined()
      expect((await listed())?.emptySection).toBeUndefined()
    })
  })

  describe('a rate-limited import job (the "try again at" outcome)', () => {
    it('ten replies within 24 hours never fail the job or use an attempt; past 24 hours the next is an ordinary failure', async () => {
      const { dispatchOne } = await import('@server/application/outbox/index.js')
      await job('rl-1', {
        externalId: '950', displayKey: 'a/b#1', projectId: 'p', revisionToken: 'R1', issueType: '',
        status: 'inFlight', attempts: 0, transport: 'external-issue-proposer', payload: {},
      })
      const row = async () => (await ExternalIssueProposalOutbox.findById('rl-1').lean())!
      const deferredFor = (seconds: number) => ({
        name: 'external-issue-proposer',
        dispatch: async () => ({ kind: 'deferred' as const, reason: 'GitHub asked OttoTester to slow down', retryAt: new Date(Date.now() + seconds * 1000) }),
      })
      const cfg = (seconds: number) => ({
        outbox: repo.externalIssueProposalOutboxRepository, getTransport: () => deferredFor(seconds), backoffSeconds: [30, 120],
      })
      for (let i = 0; i < 10; i++) {
        expect(await dispatchOne(await row() as never, cfg(600) as never)).toBe('deferred')
      }
      let r = await row()
      expect(r).toMatchObject({ status: 'pending', attempts: 0 })
      expect(r.deferredSeconds).toBeGreaterThanOrEqual(5990)
      expect(r.retryAfter!.getTime()).toBeGreaterThan(Date.now())

      // The queue does not hand the job out before the reset time, and does after it.
      const claimIds = async (now: Date) => {
        const ids: string[] = []
        for (let i = 0; i < 20; i++) {
          const c = await repo.externalIssueProposalOutboxRepository.claimOne({ now })
          if (!c) break
          ids.push(String(c._id))
        }
        return ids
      }
      expect(await claimIds(new Date())).not.toContain('rl-1')
      expect(await claimIds(new Date(r.retryAfter!.getTime() + 1000))).toContain('rl-1')
      await ExternalIssueProposalOutbox.updateOne({ _id: 'rl-1' }, { $set: { status: 'inFlight' } })

      // The total is now near the limit: the next long wait would pass it.
      await ExternalIssueProposalOutbox.updateOne({ _id: 'rl-1' }, { $set: { deferredSeconds: 86_000 } })
      await dispatchOne(await row() as never, cfg(3600) as never)
      r = await row()
      expect(r.attempts).toBe(1)
      expect(r.deferredSeconds).toBe(86_000)
    })
  })
}
