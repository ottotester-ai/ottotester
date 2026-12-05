/**
 * GitHub Issues sync across separate sweeps, against real Mongo, with the
 * real GitHub adapter (GitHub's replies stubbed). With a page cap of one,
 * ten GitHub pages of only pull requests come back as one empty page; the
 * sweep saves its bookmark, and the next sweep carries on from it instead
 * of reading the same ten pages again.
 *
 * Mocked: the App sign-in source (no real install here) and the import
 * queue. Skips when Mongo isn't reachable on the dev port (27018).
 */
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ enqueue: vi.fn(), listFinished: vi.fn() }))
vi.mock('@server/application/issueTracking/credentialSources.js', () => ({
  credentialsFromSource: async () => ({ token: 'ghs_test', installationId: '42', issuesPermission: 'read', account: 'acme' }),
}))
vi.mock('@server/application/externalIssueProposer/index.js', () => ({ enqueueIssueIngest: h.enqueue }))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js')>()),
  listLatestFinishedIssues: h.listFinished,
  hasPendingForIssue: async () => false,
}))

const TEST_DB = 'ottotester-github-sync-integration-test'
async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(`mongodb://localhost:27018/${TEST_DB}`, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const mongoReachable = await probeMongo()

const svc = await import('@server/application/issueTracking/index.js')
const { runIssueSyncSweep } = await import('@server/application/issueTracking/sync.js')
const appRepo = await import('@server/domain/applications/applicationRepository.js')
const { Application } = await import('@server/db/models/Application.js')

const WS = 'ws-github-sync'
const REPO = '77'
const log = () => {}

let seq = 0
const item = (number: number, updated: string, isPr: boolean) => ({
  id: 5000 + ++seq, number, title: `#${number}`, body: '## Acceptance criteria\nworks', state: 'open', state_reason: null,
  labels: [{ id: 1, name: 'enhancement' }], updated_at: updated, repository_url: 'https://api.github.com/repos/acme/web',
  ...(isPr ? { pull_request: {} } : {}),
})

/** An in-memory repository served the way GitHub's issue list is: update
 * time ascending, `since` inclusive, numbered pages of `per_page`. It holds
 * 1,000 pull requests (ten GitHub pages) and then one issue. Returns the
 * URLs read. */
function stubRepo() {
  const prs = Array.from({ length: 1000 }, (_, k) => ({ ...item(k + 1, `2026-07-01T00:${String(Math.floor(k / 60)).padStart(2, '0')}:${String(k % 60).padStart(2, '0')}Z`, true), id: 100_000 + k }))
  const all = [...prs, { ...item(999, '2026-07-02T00:00:00Z', false), id: 200_000 }]
  const read: URL[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    // The label check after a sync reads the repository's labels.
    if (url.pathname.endsWith('/labels')) return new Response(JSON.stringify([{ id: 1, name: 'enhancement' }]), { status: 200 })
    read.push(url)
    const since = url.searchParams.get('since')
    const per = Number(url.searchParams.get('per_page') ?? '30')
    const page = Number(url.searchParams.get('page') ?? '1')
    const rows = all.filter((x) => !since || x.updated_at >= since)
    return new Response(JSON.stringify(rows.slice((page - 1) * per, page * per)), { status: 200 })
  })
  return read
}

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
  vi.unstubAllEnvs()
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!mongoReachable)('GitHub sync across sweeps', () => {
  it('carries on from the saved bookmark past ten pages of pull requests', async () => {
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    h.enqueue.mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])

    const created = await svc.connect(WS, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: WS, name: 'web' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: [REPO], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, WS, { ...writes, incFields: { issueSourceScopeVersion: 1 } })

    // Sweep one: one page allowed, which reads GitHub pages 1-10 and finds
    // only pull requests. The bookmark is saved.
    const first = stubRepo()
    await runIssueSyncSweep(log)
    expect(first).toHaveLength(10)
    expect(h.enqueue).not.toHaveBeenCalled()
    expect((await Application.findById(app._id).lean())?.issueSource?.syncBookmark?.cursor).toBeTruthy()
    vi.restoreAllMocks()

    // Sweep two: carries on from the last pull request's time, not from the
    // start, and queues the issue.
    const second = stubRepo()
    await runIssueSyncSweep(log)
    // Each read after the first starts at the last item's time and repeats
    // that one item, so ten reads use 991 of the pull requests.
    expect(second[0]!.searchParams.get('since')).toBe('2026-07-01T00:16:30Z')
    expect(second[0]!.searchParams.get('page')).toBeNull()
    expect(h.enqueue).toHaveBeenCalledTimes(1)
    expect(h.enqueue.mock.calls[0][0]).toMatchObject({ provider: 'github', displayKey: 'acme/web#999', readHandle: '77/999' })
    // The listing finished, so the bookmark is gone.
    expect((await Application.findById(app._id).lean())?.issueSource?.syncBookmark ?? null).toBeNull()
  })

  it('keeps no bookmark once every repository is read to the end, so a finished repository is read again', async () => {
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '1')
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])
    const created = await svc.connect('ws-two-repos', 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: 'ws-two-repos', name: 'two' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: ['77', '78'], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, 'ws-two-repos', { ...writes, incFields: { issueSourceScopeVersion: 1 } })

    // Repository 77 has one issue; 78 has only a pull request.
    let repo77 = [item(1, '2026-07-01T00:00:00Z', false)]
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/labels')) return new Response('[]', { status: 200 })
      const items = url.pathname.includes('/repositories/77/') ? repo77 : [item(2, '2026-07-01T00:00:01Z', true)]
      return new Response(JSON.stringify(items), { status: 200 })
    })
    const bookmark = async () => (await Application.findById(app._id).lean())?.issueSource?.syncBookmark ?? null
    // The earlier test's app syncs repository 77 too; count only this app.
    const mine = () => h.enqueue.mock.calls.map((c) => c[0]).filter((i) => i.applicationId === app._id)

    // Both repositories read to the end on the first page, so no bookmark
    // is kept; a second sweep finds nothing new and keeps none either.
    await runIssueSyncSweep(log)
    expect(mine()).toHaveLength(1)
    expect(await bookmark()).toBeNull()
    await runIssueSyncSweep(log)
    expect(await bookmark()).toBeNull()

    // Repository 77 gets a new issue. With the bookmark gone the next sweep
    // reads every repository again and finds it.
    repo77 = [item(1, '2026-07-01T00:00:00Z', false), item(3, '2026-07-05T00:00:00Z', false)]
    // One issue per page and one page per sweep, so it may take a sweep or
    // two; with a stale bookmark, repository 77 would never be read at all.
    for (let i = 0; i < 3 && !mine().some((x) => x.displayKey === 'acme/web#3'); i++) await runIssueSyncSweep(log)
    expect(mine().map((i) => i.displayKey)).toContain('acme/web#3')
  })

  it('an edit inside a large same-time group makes the next sync read that group again', async () => {
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '100')
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])
    const ws = 'ws-same-time'
    const created = await svc.connect(ws, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: ws, name: 'tie' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: ['90'], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, ws, { ...writes, incFields: { issueSourceScopeVersion: 1 } })

    // 150 issues share one update time T.
    const T = '2026-07-01T00:00:00Z'
    let rows = Array.from({ length: 150 }, (_, k) => ({ ...item(k + 1, T, false), id: 300_000 + k }))
    const read: URL[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/labels')) return new Response(JSON.stringify([{ id: 1, name: 'enhancement' }]), { status: 200 })
      read.push(url)
      const since = url.searchParams.get('since')
      const per = Number(url.searchParams.get('per_page') ?? '30')
      const page = Number(url.searchParams.get('page') ?? '1')
      const sorted = rows.filter((x) => !since || x.updated_at >= since).sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id - b.id))
      return new Response(JSON.stringify(sorted.slice((page - 1) * per, page * per)), { status: 200 })
    })
    const saved = async () => (await Application.findById(app._id).lean())?.issueSource

    await runIssueSyncSweep(log) // the first 100 of the group
    // Issue 1, already read, is edited and leaves the group.
    rows = [...rows.slice(1), { ...rows[0]!, updated_at: '2026-07-09T00:00:00Z', title: 'edited' }]
    await runIssueSyncSweep(log) // the rest of the group, by page number, then issue 1 again
    expect((await saved())?.syncBookmark ?? null).toBeNull()
    expect(new Date((await saved())!.lastSyncedAt!).getTime()).toBe(Date.parse(T) - 1)

    // The next sync starts before T, so the group is read again.
    read.length = 0
    await runIssueSyncSweep(log)
    // Earlier tests' apps sync in the same sweep; look only at this repository.
    const mine = read.filter((u) => u.pathname.includes('/repositories/90/'))
    expect(Date.parse(mine[0]!.searchParams.get('since')!)).toBeLessThan(Date.parse(T))
  })

  it('an issue added to a repository that finished early, while another is still read, is found by the next listing', async () => {
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '1')
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])
    const ws = 'ws-early-finish'
    const created = await svc.connect(ws, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: ws, name: 'early' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: ['91', '92'], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, ws, { ...writes, incFields: { issueSourceScopeVersion: 1 } })

    // Real-looking times: GitHub stamps an issue when it is written.
    const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const repos: Record<string, Array<ReturnType<typeof item>>> = {
      91: [],
      92: [{ ...item(1, at(600_000), false), id: 410_001 }, { ...item(2, at(540_000), false), id: 410_002 }],
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/labels')) return new Response(JSON.stringify([{ id: 1, name: 'enhancement' }]), { status: 200 })
      const m = /\/repositories\/(\d+)\/issues$/.exec(url.pathname)
      const since = url.searchParams.get('since')
      const per = Number(url.searchParams.get('per_page') ?? '30')
      const page = Number(url.searchParams.get('page') ?? '1')
      const rows = (repos[m?.[1] ?? ''] ?? []).filter((x) => !since || x.updated_at >= since)
        .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id - b.id))
      return new Response(JSON.stringify(rows.slice((page - 1) * per, page * per)), { status: 200 })
    })
    const mine = () => h.enqueue.mock.calls.map((c) => c[0]).filter((i) => i.applicationId === app._id).map((i) => i.readHandle)

    await runIssueSyncSweep(log) // repository 91 is empty and finishes; 92 gives one issue
    expect(mine()).toEqual(['92/1'])
    // While 92 is still being read, each repository gets a new issue, 91's first.
    await new Promise((r) => setTimeout(r, 1100))
    repos[91] = [{ ...item(7, at(0), false), id: 410_007 }]
    await new Promise((r) => setTimeout(r, 1100))
    repos[92] = [...repos[92]!, { ...item(3, at(0), false), id: 410_003 }]
    // The listing carries on with 92 only, and ends.
    for (let i = 0; i < 4 && !mine().includes('92/3'); i++) await runIssueSyncSweep(log)
    expect(mine()).toContain('92/3')
    // The next listing starts before the first one began, so 91's issue is found.
    for (let i = 0; i < 4 && !mine().includes('91/7'); i++) await runIssueSyncSweep(log)
    expect(mine()).toContain('91/7')
  }, 20_000)

  it('a repository renamed after its issues were read shows them under the new name after the next sync', async () => {
    const { ExternalIssueProposalOutbox } = await import('@server/db/models/ExternalIssueProposalOutbox.js')
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    const ws = 'ws-renamed-repo'
    const created = await svc.connect(ws, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: ws, name: 'renamed' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: ['95'], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, ws, { ...writes, incFields: { issueSourceScopeVersion: 1 } })
    // The saved sync time is already past the issue's last update.
    await appRepo.advanceIssueSourceSyncCursor(app._id, new Date('2026-08-01T00:00:00Z'), 1)
    await ExternalIssueProposalOutbox.create({
      _id: 'renamed-1', workspaceId: ws, applicationId: app._id, provider: 'github', connectionId: created.connection.id,
      projectId: '95', externalId: '9500', displayKey: 'acme/web#5', readHandle: '95/5', issueType: '', revisionToken: 'R1',
      status: 'sent', attempts: 1, transport: 'external-issue-proposer', payload: {}, importResult: 'imported',
    })
    h.listFinished.mockImplementation(async (appId: string) => appId === app._id
      ? [{ provider: 'github', externalId: '9500', displayKey: 'acme/web#5', readHandle: '95/5', issueType: '', issueLabelIds: ['1'], revisionToken: 'R1', importResult: 'imported', notPlanned: false }]
      : [])
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/labels')) return new Response(JSON.stringify([{ id: 1, name: 'enhancement' }]), { status: 200 })
      if (url.pathname === '/repositories/95') return new Response(JSON.stringify({ id: 95, full_name: 'acme/site' }), { status: 200 })
      // The issue hasn't changed since the saved time, so the listing is empty.
      return new Response('[]', { status: 200 })
    })
    await runIssueSyncSweep(log)
    expect((await ExternalIssueProposalOutbox.findById('renamed-1').lean())?.displayKey).toBe('acme/site#5')
    expect(h.enqueue.mock.calls.filter((c) => c[0].applicationId === app._id)).toEqual([])
  })

  it('a rate limit is saved as a pause, and sweeps before the reset leave GitHub alone', async () => {
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])
    const ws = 'ws-paused'
    const created = await svc.connect(ws, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: ws, name: 'paused' })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: created.connection.id, projectKeys: ['96'], classificationScheme: 'label', requirementLabelIds: ['1'], syncEnabled: true },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, ws, { ...writes, incFields: { issueSourceScopeVersion: 1 } })
    const reads: string[] = []
    let limited = true
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (!url.pathname.includes('/repositories/96')) return new Response('[]', { status: 200 })
      reads.push(url.pathname)
      if (limited) return new Response('{}', { status: 429, headers: { 'retry-after': '600' } })
      return new Response('[]', { status: 200 })
    })
    await runIssueSyncSweep(log)
    const saved = (await Application.findById(app._id).lean())?.issueSource
    expect(saved?.lastSyncError?.messageKey).toBe('rate_limited')
    expect(new Date(saved!.retryNotBefore!).getTime()).toBeGreaterThan(Date.now() + 500_000)

    // Before the reset: the binding is read from the database and skipped.
    reads.length = 0
    limited = false
    await runIssueSyncSweep(log)
    expect(reads).toEqual([])

    // After the reset time: it syncs, and the pause is cleared.
    await Application.updateOne({ _id: app._id }, { $set: { 'issueSource.retryNotBefore': new Date(Date.now() - 1000) } })
    await runIssueSyncSweep(log)
    expect(reads.length).toBeGreaterThan(0)
    expect((await Application.findById(app._id).lean())?.issueSource?.lastSyncError ?? null).toBeNull()
  })

  it('a scoped scan across sweeps imports every issue, including one moved into an edited issue\'s place', async () => {
    const { _resetGitHubFieldCache } = await import('@server/infrastructure/issueTracking/githubInbound.js')
    _resetGitHubFieldCache()
    vi.stubEnv('ISSUE_SYNC_PAGE_SIZE', '100')
    h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
    h.listFinished.mockResolvedValue([])
    const ws = 'ws-scoped-scan'
    const created = await svc.connect(ws, 'github', {})
    if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
    const app = await appRepo.create({ workspaceId: ws, name: 'scoped' })
    const writes = appRepo.issueSourceBindingWrites(
      {
        connectionId: created.connection.id, projectKeys: ['97'], classificationScheme: 'label', requirementLabelIds: ['1'],
        syncEnabled: true, scopeFilter: 'label:enhancement',
      },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, ws, { ...writes, incFields: { issueSourceScopeVersion: 1 } })

    // Five pages: 150 issues share one update time, then 350 more.
    const T = '2026-07-01T00:00:00Z'
    const at = (k: number) => new Date(Date.UTC(2026, 6, 2) + k * 1000).toISOString().replace('.000Z', 'Z')
    let rows = [
      ...Array.from({ length: 150 }, (_, k) => ({ ...item(k + 1, T, false), id: 600_000 + k, created_at: T })),
      ...Array.from({ length: 350 }, (_, k) => ({ ...item(151 + k, at(k), false), id: 600_150 + k, created_at: at(k) })),
    ]
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/labels')) return new Response(JSON.stringify([{ id: 1, name: 'enhancement' }]), { status: 200 })
      if (url.pathname === '/repositories/97') return new Response(JSON.stringify({ id: 97, full_name: 'acme/web' }), { status: 200 })
      if (url.pathname === '/repos/acme/web') return new Response(JSON.stringify({ id: 97 }), { status: 200 })
      if (url.pathname !== '/search/issues') return new Response('[]', { status: 200 })
      const q = url.searchParams.get('q')!
      expect(q).toContain('repo:acme/web')
      expect(q).toContain('(label:enhancement)')
      const from = /updated:>=(\S+)/.exec(q)?.[1]
      const exact = /updated:(\S+)\.\.\S+/.exec(q)?.[1]
      const per = Number(url.searchParams.get('per_page'))
      const page = Number(url.searchParams.get('page') ?? '1')
      const sorted = rows.filter((x) => (!from || x.updated_at >= from) && (!exact || x.updated_at === exact))
        .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id - b.id))
      return new Response(JSON.stringify({ total_count: sorted.length, incomplete_results: false, items: sorted.slice((page - 1) * per, page * per) }), { status: 200 })
    })
    const mine = () => new Set(h.enqueue.mock.calls.map((c) => c[0]).filter((i) => i.applicationId === app._id).map((i) => i.readHandle))

    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '1')
    await runIssueSyncSweep(log) // the first page: 100 of the 150
    // Issue 1, on that page, is edited: it leaves the group for a later time.
    rows = [...rows.slice(1), { ...rows[0]!, updated_at: at(400), title: 'edited' }]
    vi.stubEnv('MAX_ISSUE_SYNC_PAGES_PER_SWEEP', '2')
    // Until the scan ends: no bookmark left.
    const bookmark = async () => (await Application.findById(app._id).lean())?.issueSource?.syncBookmark ?? null
    for (let i = 0; i < 8; i++) {
      await runIssueSyncSweep(log)
      if (!(await bookmark())) break
    }
    expect(await bookmark()).toBeNull()
    for (let k = 1; k <= 500; k++) expect(mine().has(`97/${k}`)).toBe(true)
    // Issue 1 was queued twice: once before the edit, once after.
    expect(h.enqueue.mock.calls.filter((c) => c[0].applicationId === app._id && c[0].readHandle === '97/1')).toHaveLength(2)
  }, 30_000)

  it('a scope change drops a bookmark into the old scope', async () => {
    const app = await appRepo.create({ workspaceId: WS, name: 'web2' })
    await Application.updateOne({ _id: app._id }, {
      $set: { issueSource: { connectionId: 'c', projectKeys: [REPO], classificationScheme: 'label', requirementLabelIds: ['1'], syncBookmark: { cursor: 'x', since: null } } },
    })
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId: 'c', projectKeys: [REPO, '78'], classificationScheme: 'label', requirementLabelIds: ['1'] },
      { resetSyncPosition: true },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, WS, { ...writes, incFields: { issueSourceScopeVersion: 1 } })
    expect((await Application.findById(app._id).lean())?.issueSource?.syncBookmark ?? null).toBeNull()
  })
})
