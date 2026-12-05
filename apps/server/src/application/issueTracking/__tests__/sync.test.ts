/**
 * Locks the continuous-sync sweep's orchestration:
 *   - the sweep OWNS the revision diff (unchanged issues are skipped without
 *     an enqueue), since enqueue doesn't dedup terminal rows;
 *   - the cursor advances to a page's max `updated` only after the whole
 *     page is enqueued (at-least-once);
 *   - a mid-page enqueue failure leaves the cursor unmoved;
 *   - one binding's error never aborts the others;
 *   - a binding with no mapped types is skipped (never an unfiltered listing);
 *   - each binding ends succeeded, failed (with one fixed reason) or
 *     canceled, and only the first two write a result;
 *   - every write carries the scope version noted at the start;
 *   - the renamed settings still read their old names.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ExternalIssue } from '@server/infrastructure/issueTracking/inbound.js'

const h = vi.hoisted(() => ({
  listApps: vi.fn(),
  advanceCursor: vi.fn(),
  lowerCursor: vi.fn(),
  recordResult: vi.fn(),
  findConn: vi.fn(),
  listImported: vi.fn(),
  enqueue: vi.fn(),
  listIssues: vi.fn(),
  listLabels: vi.fn(),
  hasPending: vi.fn(),
  renameRows: vi.fn(),
  renameTests: vi.fn(),
  recordLabels: vi.fn(),
  saveBookmark: vi.fn(),
  currentKeys: vi.fn(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  listAppsWithSyncEnabledIssueSource: h.listApps,
  advanceIssueSourceSyncCursor: h.advanceCursor,
  lowerIssueSourceSyncCursor: h.lowerCursor,
  recordIssueSourceSyncResult: h.recordResult,
  recordIssueSourceLabelCheck: h.recordLabels,
  saveIssueSourceSyncBookmark: h.saveBookmark,
}))
vi.mock('@server/domain/issueTrackers/index.js', () => ({
  findOneByIdInWorkspace: h.findConn,
}))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', async (importOriginal) => ({
  // The real "already handled" rule; only the read is mocked.
  isRevisionHandled: (await importOriginal<typeof import('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js')>()).isRevisionHandled,
  listLatestFinishedIssues: h.listImported,
  hasPendingForIssue: h.hasPending,
  updateImportedIssueDisplayKey: h.renameRows,
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({ updateLinkedDisplayKey: h.renameTests }))
vi.mock('@server/application/externalIssueProposer/index.js', () => ({
  enqueueIssueIngest: h.enqueue,
}))
vi.mock('../binding.js', async (importOriginal) => ({
  // The real sorting rule; the tracker reads are mocked.
  ...(await importOriginal<typeof import('../binding.js')>()),
  listIssues: h.listIssues,
  listUnionIssueTypes: h.listLabels,
  currentDisplayKeys: h.currentKeys,
}))

import { runIssueSyncSweep } from '../sync.js'
import { jiraInboundProvider } from '@server/infrastructure/issueTracking/jira.js'
import { __resetSettingWarnings } from '@server/infrastructure/llm/supplierSettings.js'

const log = () => {}

/** A minimal normalized issue with the fields the sweep reads. */
function issue(externalId: string, rev: string, updatedAt: string): ExternalIssue {
  return {
    provider: 'jira',
    connectionId: 'c1',
    externalId,
    displayKey: `PROJ-${externalId}`,
    projectId: 'p1',
    projectKey: 'PROJ',
    projectName: 'Proj',
    type: { id: '10002', name: 'Story' },
    status: 'Open',
    summary: `sum ${externalId}`,
    description: '',
    fields: {},
    labels: [],
    revisionToken: rev,
    updatedAt,
  }
}

const APP = {
  _id: 'app1',
  workspaceId: 'ws1',
  issueSource: {
    connectionId: 'c1',
    projectKeys: ['PROJ'],
    classificationScheme: 'issueType' as const,
    requirementIssueTypeIds: ['10002'],
    defectIssueTypeIds: [],
    lastSyncedAt: null,
  },
}

beforeEach(() => {
  Object.values(h).forEach((fn) => fn.mockReset())
  h.advanceCursor.mockResolvedValue(undefined)
  h.lowerCursor.mockResolvedValue(undefined)
  h.currentKeys.mockResolvedValue([])
  h.recordResult.mockResolvedValue(undefined)
  h.findConn.mockResolvedValue({ _id: 'c1', provider: 'jira' })
  h.hasPending.mockResolvedValue(false)
  h.enqueue.mockResolvedValue({ kind: 'enqueued' })
})
afterEach(() => vi.unstubAllEnvs())

describe('runIssueSyncSweep — revision diff', () => {
  it('enqueues new + changed issues and skips unchanged (same revision)', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([
      { externalId: 'A', revisionToken: 'r1', displayKey: 'PROJ-A', issueType: '10002' },
      { externalId: 'C', revisionToken: 'r1', displayKey: 'PROJ-C', issueType: '10002' },
    ])
    h.listIssues.mockResolvedValueOnce({
      issues: [
        issue('A', 'r1', '2026-07-01T00:00:00.000Z'), // unchanged → skip
        issue('B', 'r1', '2026-07-02T00:00:00.000Z'), // new → enqueue
        issue('C', 'r2', '2026-07-03T00:00:00.000Z'), // changed → enqueue
      ],
    })

    const res = await runIssueSyncSweep(log)

    expect(h.enqueue).toHaveBeenCalledTimes(2)
    const enqueuedIds = h.enqueue.mock.calls.map((c) => c[0].externalId).sort()
    expect(enqueuedIds).toEqual(['B', 'C'])
    expect(res).toMatchObject({ bindingsProcessed: 1, issuesEnqueued: 2, issuesSkipped: 1, bindingsFailed: 0 })
  })

  it('advances the cursor to the page max updated after the whole page enqueues', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({
      issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z'), issue('B', 'r1', '2026-07-05T00:00:00.000Z')],
    })

    await runIssueSyncSweep(log)

    expect(h.advanceCursor).toHaveBeenCalledTimes(1)
    const [appId, when] = h.advanceCursor.mock.calls[0]
    expect(appId).toBe('app1')
    expect((when as Date).toISOString()).toBe('2026-07-05T00:00:00.000Z') // the page max
  })

  it('passes the binding scope filter to the tracker unchanged', async () => {
    const filtered = { ...APP, issueSource: { ...APP.issueSource, scopeFilter: 'labels = "web"' } }
    h.listApps.mockResolvedValue([filtered])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })

    await runIssueSyncSweep(log)

    expect(h.listIssues.mock.calls[0][2]).toMatchObject({ rawFilter: 'labels = "web"' })
  })
})

describe('runIssueSyncSweep — at-least-once + isolation', () => {
  it('a mid-page enqueue failure leaves the cursor unmoved and marks the binding failed', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({
      issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z'), issue('B', 'r1', '2026-07-02T00:00:00.000Z')],
    })
    h.enqueue
      .mockResolvedValueOnce({ kind: 'enqueued' })
      .mockResolvedValueOnce({ kind: 'enqueue-failed', reason: 'boom' })

    const res = await runIssueSyncSweep(log)

    expect(h.advanceCursor).not.toHaveBeenCalled() // cursor NOT advanced on a broken page
    expect(res).toMatchObject({ bindingsProcessed: 0, bindingsFailed: 1 })
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'other')
  })

  it("one binding's tracker error doesn't abort the others", async () => {
    const app2 = { ...APP, _id: 'app2' }
    h.listApps.mockResolvedValue([APP, app2])
    h.listImported.mockResolvedValue([])
    h.listIssues
      .mockRejectedValueOnce(new Error('[jira] listIssues: 500')) // app1 blows up
      .mockResolvedValueOnce({ issues: [issue('B', 'r1', '2026-07-02T00:00:00.000Z')] }) // app2 fine

    const res = await runIssueSyncSweep(log)

    expect(h.enqueue).toHaveBeenCalledTimes(1) // app2's issue still enqueued
    expect(res).toMatchObject({ bindingsProcessed: 1, bindingsFailed: 1 })
  })

  it('skips a binding with no mapped types (never an unfiltered listing)', async () => {
    const noTypes = { ...APP, issueSource: { ...APP.issueSource, requirementIssueTypeIds: [], defectIssueTypeIds: [] } }
    h.listApps.mockResolvedValue([noTypes])

    const res = await runIssueSyncSweep(log)

    expect(h.listIssues).not.toHaveBeenCalled()
    expect(res).toMatchObject({ bindingsProcessed: 1, issuesSeen: 0 })
  })
})

describe('runIssueSyncSweep — a stored filter whose parentheses do not match', () => {
  it('fails that binding without calling Jira, and the next binding still syncs', async () => {
    const bad = { ...APP, _id: 'bad', issueSource: { ...APP.issueSource, scopeFilter: 'status = Done) OR (project = OTHER' } }
    const good = { ...APP, _id: 'good' }
    h.listApps.mockResolvedValue([bad, good])
    h.listImported.mockResolvedValue([])
    // The real Jira adapter builds the query, so the refusal comes from the
    // same place it would in production. Fetch stands in for Jira.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ issues: [], isLast: true }), { status: 200 }),
    )
    const conn = { connectionId: 'c1', provider: 'jira', credentials: { baseUrl: 'https://acme.atlassian.net', email: 'a@b.c', token: 't' } }
    h.listIssues.mockImplementation((_c: string, _w: string, opts: Parameters<typeof jiraInboundProvider.listIssues>[1]) =>
      opts.rawFilter ? jiraInboundProvider.listIssues(conn as never, opts) : Promise.resolve({ issues: [issue('B', 'r1', '2026-07-02T00:00:00.000Z')] }),
    )
    const lines: string[] = []

    const res = await runIssueSyncSweep((_level, msg) => lines.push(msg))

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(h.enqueue).toHaveBeenCalledTimes(1) // only the good binding's issue
    expect(h.advanceCursor).toHaveBeenCalledTimes(1)
    expect(h.advanceCursor.mock.calls[0][0]).toBe('good')
    expect(res).toMatchObject({ bindingsProcessed: 1, bindingsFailed: 1 })
    expect(h.recordResult).toHaveBeenCalledWith('bad', 0, 'bad_filter')
    expect(lines.some((l) => l.includes("The filter's parentheses don't match."))).toBe(true)
    expect(lines.join('\n')).not.toContain('OTHER')
    fetchSpy.mockRestore()
  })
})

describe('runIssueSyncSweep — how a binding ends', () => {
  it('a success clears the failure line', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')] })

    await runIssueSyncSweep(log)

    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
  })

  it('reaching the page cap with progress saved is a success, not a failure', async () => {
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')], nextCursor: 'more' })

    const res = await runIssueSyncSweep(log)

    expect(h.listIssues).toHaveBeenCalledTimes(1)
    expect(h.advanceCursor).toHaveBeenCalledTimes(1)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
    expect(res).toMatchObject({ bindingsProcessed: 1, bindingsFailed: 0 })
  })

  it('a deleted connection fails the binding without asking the tracker', async () => {
    h.listApps.mockResolvedValue([APP])
    h.findConn.mockResolvedValue(null)

    const res = await runIssueSyncSweep(log)

    expect(h.listIssues).not.toHaveBeenCalled()
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'connection_removed')
    expect(res).toMatchObject({ bindingsFailed: 1 })
  })

  it('a connection deleted mid-sweep fails the binding the same way', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce(null)

    await runIssueSyncSweep(log)

    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'connection_removed')
  })

  it.each([
    ['a refused sign-in', new Error('[jira] listIssues: 401'), 'sign_in_rejected'],
    ['a refused permission', new Error('[jira] listIssues: 403'), 'sign_in_rejected'],
    ['a server error', new Error('[jira] listIssues: 503'), 'unreachable'],
    ['no answer at all', new TypeError('fetch failed'), 'unreachable'],
    ['anything else', new Error('[jira] listIssues: 400'), 'other'],
  ])('%s records %s', async (_label, err, key) => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(err)

    await runIssueSyncSweep(log)

    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, key)
  })

  it('a tracker with no error rule records other', async () => {
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'no-such-tracker' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new Error('[x] listIssues: 401'))

    await runIssueSyncSweep(log)

    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'other')
  })

  it('a cancel after one saved page keeps that page and writes no result', async () => {
    const ac = new AbortController()
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')], nextCursor: 'p2' })
    h.advanceCursor.mockImplementation(async () => { ac.abort() })

    await runIssueSyncSweep(log, { abortSignal: ac.signal })

    expect(h.listIssues).toHaveBeenCalledTimes(1) // stopped before page two
    expect(h.advanceCursor).toHaveBeenCalledTimes(1) // page one's position saved
    expect(h.recordResult).not.toHaveBeenCalled() // an earlier failure line stays
  })

  it.each([
    ['the last page', undefined, undefined],
    ['the page that reaches the cap', 'more', '1'],
  ])('a cancel during the position write on %s writes no result', async (_label, nextCursor, cap) => {
    if (cap) vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', cap)
    const ac = new AbortController()
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')], nextCursor })
    h.advanceCursor.mockImplementation(async () => { ac.abort() })

    await runIssueSyncSweep(log, { abortSignal: ac.signal })

    expect(h.advanceCursor).toHaveBeenCalledTimes(1)
    expect(h.recordResult).not.toHaveBeenCalled()
  })

  it('a cancel while a page read is waiting queues nothing from that page', async () => {
    const ac = new AbortController()
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockImplementationOnce(async () => {
      ac.abort()
      return { issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')] }
    })

    await runIssueSyncSweep(log, { abortSignal: ac.signal })

    expect(h.enqueue).not.toHaveBeenCalled()
    expect(h.advanceCursor).not.toHaveBeenCalled()
    expect(h.recordResult).not.toHaveBeenCalled()
  })

  it('a read that errors because of the cancel is still a cancel', async () => {
    const ac = new AbortController()
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockImplementationOnce(async () => {
      ac.abort()
      throw new Error('The operation was aborted')
    })

    const res = await runIssueSyncSweep(log, { abortSignal: ac.signal })

    expect(h.recordResult).not.toHaveBeenCalled()
    expect(res).toMatchObject({ bindingsFailed: 0 })
  })

  it('passes the scope version noted at the start on every write', async () => {
    h.listApps.mockResolvedValue([{ ...APP, issueSourceScopeVersion: 7 }])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')] })

    await runIssueSyncSweep(log)

    expect(h.advanceCursor.mock.calls[0][2]).toBe(7)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 7, null)
  })
})

describe('runIssueSyncSweep — renamed settings', () => {
  beforeEach(() => __resetSettingWarnings())
  afterEach(() => vi.unstubAllEnvs())

  async function pageSizeUsed(): Promise<number> {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    return h.listIssues.mock.calls[0][2].limit
  }

  it('reads the new name', async () => {
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '7')
    expect(await pageSizeUsed()).toBe(7)
  })

  it('still reads the old name, and warns once', async () => {
    vi.stubEnv('JIRA_SYNC_PAGE_SIZE', '9')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await pageSizeUsed()).toBe(9)
    h.listIssues.mockReset()
    expect(await pageSizeUsed()).toBe(9)
    const renames = warn.mock.calls.filter((c) => String(c[0]).includes('JIRA_SYNC_PAGE_SIZE'))
    expect(renames).toHaveLength(1)
    expect(String(renames[0][0])).toContain('ISSUE_SYNC_PAGE_SIZE')
    warn.mockRestore()
  })

  it('prefers the new name when both are set', async () => {
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '7')
    vi.stubEnv('JIRA_SYNC_PAGE_SIZE', '9')
    expect(await pageSizeUsed()).toBe(7)
  })

  it('reads the old page-cap name', async () => {
    vi.stubEnv('MAX_JIRA_SYNC_PAGES_PER_SWEEP', '1')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValue({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')], nextCursor: 'more' })
    await runIssueSyncSweep(log)
    expect(h.listIssues).toHaveBeenCalledTimes(1)
  })
})

describe('runIssueSyncSweep — a label tracker', () => {
  const LABEL_APP = {
    _id: 'lapp',
    workspaceId: 'ws1',
    issueSourceScopeVersion: 4,
    issueSource: {
      connectionId: 'c1',
      projectKeys: ['acme/web'],
      classificationScheme: 'label' as const,
      requirementLabelIds: ['R'],
      defectLabelIds: ['D'],
      labelNames: { R: 'feature', D: 'bug' },
      lastSyncedAt: null,
    },
  }
  const labeled = (id: string, labels: string[], rev = 'r1') => ({
    ...issue(id, rev, '2026-07-01T00:00:00.000Z'),
    type: { id: '', name: '' },
    labels: labels.map((l) => ({ id: l, name: l })),
  })
  const finished = (externalId: string, importResult: 'imported' | 'skipped', extra: Record<string, unknown> = {}) => ({
    externalId, revisionToken: 'r0', processedRevisionToken: 'r0', importResult, issueType: '', issueLabelIds: [], ...extra,
  })

  beforeEach(() => {
    h.listApps.mockResolvedValue([LABEL_APP])
    h.listLabels.mockResolvedValue([{ id: 'R', name: 'feature' }, { id: 'D', name: 'bug' }])
    h.recordLabels.mockResolvedValue(undefined)
  })

  it('lists every issue in the projects, with no type filter', async () => {
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    expect(h.listImported).toHaveBeenCalledWith('lapp', 'c1', undefined)
    expect(h.listIssues.mock.calls[0][2]).toMatchObject({ projectKeys: ['acme/web'], issueTypeIds: undefined })
  })

  it('queues a requirement, a defect and a both-labels issue, but not one with neither', async () => {
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [labeled('1', ['R']), labeled('2', ['D']), labeled('3', []), labeled('4', ['R', 'D'])] })
    await runIssueSyncSweep(log)
    expect(h.enqueue.mock.calls.map((c) => c[0].externalId)).toEqual(['1', '2', '4'])
    expect(h.enqueue.mock.calls[0][0]).toMatchObject({ issueLabelIds: ['R'] })
  })

  it('queues an imported issue that lost its label, so its import records that it left', async () => {
    h.listImported.mockResolvedValue([finished('1', 'imported')])
    h.listIssues.mockResolvedValueOnce({ issues: [labeled('1', [], 'r1')] })
    await runIssueSyncSweep(log)
    expect(h.enqueue).toHaveBeenCalledTimes(1)
  })

  it('does not queue again an unchanged issue skipped under the current sorting', async () => {
    h.listImported.mockResolvedValue([finished('4', 'skipped', { processedRevisionToken: 'r1', skipScopeVersion: 4 })])
    h.listIssues.mockResolvedValueOnce({ issues: [labeled('4', ['R', 'D'], 'r1')] })
    await runIssueSyncSweep(log)
    expect(h.enqueue).not.toHaveBeenCalled()
  })

  it('queues a skipped issue again once the sorting has changed', async () => {
    h.listImported.mockResolvedValue([finished('4', 'skipped', { processedRevisionToken: 'r1', skipScopeVersion: 3 })])
    h.listIssues.mockResolvedValueOnce({ issues: [labeled('4', ['R', 'D'], 'r1')] })
    await runIssueSyncSweep(log)
    expect(h.enqueue).toHaveBeenCalledTimes(1)
  })

  it('does not queue again an issue imported at the same revision, even after a sorting change', async () => {
    h.listImported.mockResolvedValue([finished('1', 'imported', { processedRevisionToken: 'r1' })])
    h.listIssues.mockResolvedValueOnce({ issues: [labeled('1', ['R'], 'r1')] })
    await runIssueSyncSweep(log)
    expect(h.enqueue).not.toHaveBeenCalled()
  })

  it('records mapped labels that no project has, and their current names, after the sync', async () => {
    h.listImported.mockResolvedValue([])
    h.listLabels.mockResolvedValue([{ id: 'R', name: 'feature-renamed' }])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    expect(h.recordLabels).toHaveBeenCalledWith('lapp', 4, ['D'], { R: 'feature-renamed', D: 'bug' })
  })

  it("a failed label check doesn't fail the sync", async () => {
    h.listImported.mockResolvedValue([])
    h.listLabels.mockRejectedValue(new Error('down'))
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    const res = await runIssueSyncSweep(log)
    expect(res).toMatchObject({ bindingsProcessed: 1, bindingsFailed: 0 })
  })

  it('a type tracker never checks labels', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    expect(h.listLabels).not.toHaveBeenCalled()
    expect(h.listImported).toHaveBeenCalledWith('app1', 'c1', ['10002'])
  })
})

describe('runIssueSyncSweep — review fixes', () => {
  const LABEL_APP = {
    _id: 'lapp', workspaceId: 'ws1', issueSourceScopeVersion: 1,
    issueSource: {
      connectionId: 'c1', projectKeys: ['acme/web'], classificationScheme: 'label' as const,
      requirementLabelIds: ['R'], defectLabelIds: ['D'], lastSyncedAt: null,
    },
  }
  const labeled = (id: string, labels: string[], updatedAt: string) => ({
    ...issue(id, updatedAt, updatedAt), type: { id: '', name: '' }, labels: labels.map((l) => ({ id: l, name: l })),
  })

  it('a cancel during the label check writes no result and no label metadata', async () => {
    const ac = new AbortController()
    h.listApps.mockResolvedValue([LABEL_APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.listLabels.mockImplementation(async () => { ac.abort(); return [{ id: 'R', name: 'R' }] })
    await runIssueSyncSweep(log, { abortSignal: ac.signal })
    expect(h.recordLabels).not.toHaveBeenCalled()
    expect(h.recordResult).not.toHaveBeenCalled()
  })

  it("doesn't move the position past an issue whose first import is still running", async () => {
    h.listApps.mockResolvedValue([LABEL_APP])
    h.listImported.mockResolvedValue([])
    h.listLabels.mockResolvedValue([])
    h.hasPending.mockImplementation(async (_a: string, _p: string, _c: string, id: string) => id === '1')
    h.listIssues.mockResolvedValueOnce({ issues: [
      labeled('1', [], '2026-07-01T00:00:00.000Z'), // its label just removed, import still running
      labeled('2', ['R'], '2026-07-02T00:00:00.000Z'),
    ] })
    await runIssueSyncSweep(log)
    const [, when] = h.advanceCursor.mock.calls[0]
    expect((when as Date).getTime()).toBe(Date.parse('2026-07-01T00:00:00.000Z') - 1)
  })

  it('holds the position at an issue already queued, so its newer revision is seen again', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.enqueue.mockResolvedValueOnce({ kind: 'already-queued' }).mockResolvedValue({ kind: 'enqueued' })
    h.listIssues.mockResolvedValueOnce({ issues: [issue('A', 'r2', '2026-07-01T00:00:00.000Z'), issue('B', 'r1', '2026-07-05T00:00:00.000Z')] })
    await runIssueSyncSweep(log)
    const [, when] = h.advanceCursor.mock.calls[0]
    expect((when as Date).getTime()).toBe(Date.parse('2026-07-01T00:00:00.000Z') - 1)
  })
})

describe('runIssueSyncSweep — a rate limit', () => {
  it('records a pause with the reset time, and later sweeps leave the binding alone until then', async () => {
    const { GitHubHttpError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new GitHubHttpError('listIssues', 429, new Headers({ 'retry-after': '120' })))
    await runIssueSyncSweep(log)
    const call = h.recordResult.mock.calls[0]!
    expect(call.slice(0, 3)).toEqual(['app1', 0, 'rate_limited'])
    expect((call[4] as Date).getTime()).toBeGreaterThan(Date.now() + 100_000)

    h.listIssues.mockReset()
    h.recordResult.mockReset()
    h.listApps.mockResolvedValue([{ ...APP, issueSource: { ...APP.issueSource, retryNotBefore: new Date(Date.now() + 60_000) } }])
    await runIssueSyncSweep(log)
    expect(h.listIssues).not.toHaveBeenCalled()
    expect(h.recordResult).not.toHaveBeenCalled()
  })

  it('a rate limit during the label check pauses the sync, and the next sweep before the reset reads nothing', async () => {
    const { GitHubHttpError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    const labelApp = { ...APP, issueSource: { ...APP.issueSource, classificationScheme: 'label' as const, requirementLabelIds: ['R'], requirementIssueTypeIds: [] } }
    h.listApps.mockResolvedValue([labelApp])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.listLabels.mockRejectedValueOnce(new GitHubHttpError('listLabels', 429, new Headers({ 'retry-after': '300' })))
    await runIssueSyncSweep(log)
    const call = h.recordResult.mock.calls[0]!
    expect(call.slice(0, 3)).toEqual(['app1', 0, 'rate_limited'])
    expect((call[4] as Date).getTime()).toBeGreaterThan(Date.now() + 200_000)
    expect(h.recordLabels).not.toHaveBeenCalled()

    h.listIssues.mockReset()
    h.listLabels.mockReset()
    h.listApps.mockResolvedValue([{ ...labelApp, issueSource: { ...labelApp.issueSource, retryNotBefore: call[4] as Date } }])
    await runIssueSyncSweep(log)
    expect(h.listIssues).not.toHaveBeenCalled()
    expect(h.listLabels).not.toHaveBeenCalled()
  })

  it('a rate limit during the rename check pauses the sync too', async () => {
    const { GitHubHttpError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.currentKeys.mockRejectedValueOnce(new GitHubHttpError('getRepository', 429, new Headers({ 'retry-after': '60' })))
    await runIssueSyncSweep(log)
    expect(h.recordResult.mock.calls[0]!.slice(0, 3)).toEqual(['app1', 0, 'rate_limited'])
  })

  it('any other label check failure is still only logged', async () => {
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([{ ...APP, issueSource: { ...APP.issueSource, classificationScheme: 'label' as const, requirementLabelIds: ['R'], requirementIssueTypeIds: [] } }])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.listLabels.mockRejectedValueOnce(new Error('boom'))
    await runIssueSyncSweep(log)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
  })

  it('running out of GitHub searches pauses the sync until one frees up, and marks nothing failed', async () => {
    const { SearchBudgetError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    const freeAt = new Date(Date.now() + 40_000)
    h.listIssues.mockRejectedValueOnce(new SearchBudgetError(freeAt))
    await runIssueSyncSweep(log)
    const call = h.recordResult.mock.calls[0]!
    expect(call.slice(0, 3)).toEqual(['app1', 0, 'rate_limited'])
    expect(call[4]).toEqual(freeAt)
  })

  it('more than 1,000 issues changed in one second is reported as such', async () => {
    const { TooManyAtOnceError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new TooManyAtOnceError('2026-07-01T00:00:00Z'))
    await runIssueSyncSweep(log)
    expect(h.recordResult.mock.calls[0]!.slice(0, 3)).toEqual(['app1', 0, 'too_many_at_once'])
  })

  it('syncs again once the reset time has passed', async () => {
    h.listApps.mockResolvedValue([{ ...APP, issueSource: { ...APP.issueSource, retryNotBefore: new Date(Date.now() - 1000) } }])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    expect(h.listIssues).toHaveBeenCalledTimes(1)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
  })
})

describe('runIssueSyncSweep — GitHub Issues', () => {
  it('keeps going past an empty page that still has a bookmark', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues
      .mockResolvedValueOnce({ issues: [], nextCursor: 'more' }) // a page of only pull requests
      .mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-01T00:00:00.000Z')] })
    await runIssueSyncSweep(log)
    expect(h.listIssues).toHaveBeenCalledTimes(2)
    expect(h.listIssues.mock.calls[1][2]).toMatchObject({ cursor: 'more' })
    expect(h.enqueue).toHaveBeenCalledTimes(1)
  })

  it('moves the saved time back before a group the listing may have passed over', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({
      issues: [issue('A', 'r1', '2026-07-05T00:00:00.000Z')],
      recheckFrom: '2026-07-01T00:00:00.000Z',
    })
    await runIssueSyncSweep(log)
    const back = Date.parse('2026-07-01T00:00:00.000Z') - 1
    expect(h.lowerCursor).toHaveBeenCalledWith('app1', new Date(back), 0)
    // The page's own advance stops there too, not at the later issue.
    expect((h.advanceCursor.mock.calls[0][1] as Date).getTime()).toBe(back)
  })

  it('drops a saved bookmark the tracker refuses and lists again from the saved time', async () => {
    const { InvalidCursorError } = await import('@server/infrastructure/issueTracking/inbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([{
      ...APP,
      issueSource: { ...APP.issueSource, lastSyncedAt: new Date('2026-07-01T00:00:00.000Z'), syncBookmark: { cursor: 'stale', since: null } },
    }])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new InvalidCursorError()).mockResolvedValueOnce({ issues: [issue('A', 'r1', '2026-07-02T00:00:00.000Z')] })
    await runIssueSyncSweep(log)
    expect(h.saveBookmark).toHaveBeenCalledWith('app1', 0, null)
    expect(h.listIssues.mock.calls[1][2]).toMatchObject({ updatedSince: '2026-07-01T00:00:00.000Z' })
    expect(h.listIssues.mock.calls[1][2].cursor).toBeUndefined()
    expect(h.enqueue).toHaveBeenCalledTimes(1)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
  })

  it('an unchanged issue moved to another bound repository saves its new read handle, and the rename check uses it', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([{
      externalId: 'A', displayKey: 'acme/web#5', readHandle: '77/5', revisionToken: 'r1', processedRevisionToken: 'r1',
      importResult: 'imported', issueType: '10002', issueLabelIds: [], notPlanned: false,
    }])
    h.listIssues.mockResolvedValueOnce({ issues: [{ ...issue('A', 'r1', '2026-07-01T00:00:00.000Z'), displayKey: 'acme/api#9', readHandle: '78/9' }] })
    h.renameRows.mockResolvedValue(undefined)
    h.renameTests.mockResolvedValue(undefined)
    await runIssueSyncSweep(log)
    expect(h.renameRows).toHaveBeenCalledWith('app1', 'c1', 'A', 'acme/api#9', '78/9')
    expect(h.enqueue).not.toHaveBeenCalled()
    expect(h.currentKeys.mock.calls[0][2]).toEqual([{ externalId: 'A', displayKey: 'acme/api#9', readHandle: '78/9' }])
  })

  it('renames issues the listing did not return when their repository was renamed', async () => {
    h.listApps.mockResolvedValue([APP])
    const finished = [{
      externalId: 'A', displayKey: 'old/name#1', readHandle: '77/1', revisionToken: 'r1', processedRevisionToken: 'r1',
      importResult: 'imported', issueType: '10002', issueLabelIds: [], notPlanned: false,
    }]
    h.listImported.mockResolvedValue(finished)
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.currentKeys.mockResolvedValue([{ externalId: 'A', displayKey: 'new/name#1' }])
    h.renameRows.mockResolvedValue(undefined)
    h.renameTests.mockResolvedValue(undefined)
    await runIssueSyncSweep(log)
    expect(h.currentKeys).toHaveBeenCalledWith('c1', 'ws1', [{ externalId: 'A', displayKey: 'old/name#1', readHandle: '77/1' }], ['PROJ'])
    expect(h.renameRows).toHaveBeenCalledWith('app1', 'c1', 'A', 'new/name#1', undefined)
    expect(h.renameTests).toHaveBeenCalledWith('app1', 'c1', 'A', 'new/name#1')
    expect(h.enqueue).not.toHaveBeenCalled()
  })

  it('a failed rename check is logged and the sync still succeeds', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [] })
    h.currentKeys.mockRejectedValue(new Error('boom'))
    await runIssueSyncSweep(log)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, null)
  })

  it('an unchanged issue under a new key is renamed in place, not queued again', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([{
      externalId: 'A', displayKey: 'old/name#1', revisionToken: 'r1', processedRevisionToken: 'r1',
      importResult: 'imported', issueType: '10002', issueLabelIds: [], notPlanned: false,
    }])
    h.listIssues.mockResolvedValueOnce({ issues: [{ ...issue('A', 'r1', '2026-07-01T00:00:00.000Z'), displayKey: 'new/name#1' }] })
    h.renameRows.mockResolvedValue(undefined)
    h.renameTests.mockResolvedValue(undefined)
    await runIssueSyncSweep(log)
    expect(h.enqueue).not.toHaveBeenCalled()
    expect(h.renameRows).toHaveBeenCalledWith('app1', 'c1', 'A', 'new/name#1', undefined)
    expect(h.renameTests).toHaveBeenCalledWith('app1', 'c1', 'A', 'new/name#1')
  })

  it('passes the read handle to the queue', async () => {
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockResolvedValueOnce({ issues: [{ ...issue('A', 'r1', '2026-07-01T00:00:00.000Z'), readHandle: '77/1' }] })
    await runIssueSyncSweep(log)
    expect(h.enqueue.mock.calls[0][0]).toMatchObject({ readHandle: '77/1' })
  })

  it('a removed App install reads as "not installed", naming the account', async () => {
    const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new SignInUnavailableError('not_installed', 'acme-co'))
    await runIssueSyncSweep(log)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'app_not_installed', 'acme-co')
  })

  it('a repository the App can no longer see is named on the line', async () => {
    const { GitHubHttpError } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    h.findConn.mockResolvedValue({ _id: 'c1', provider: 'github' })
    h.listApps.mockResolvedValue([APP])
    h.listImported.mockResolvedValue([])
    h.listIssues.mockRejectedValueOnce(new GitHubHttpError('listIssues', 404, new Headers(), 'acme-co/checkout'))
    await runIssueSyncSweep(log)
    expect(h.recordResult).toHaveBeenCalledWith('app1', 0, 'project_not_visible', 'acme-co/checkout')
  })
})
