/**
 * Real-Mongoose integration tests for plugging a second tracker into the
 * shared issue import.
 *
 * A fake tracker is added to the registry with no secret field, its own
 * filter language, its own filter check and its own error rule. It is then
 * connected, reloaded, edited, re-checked, bound, browsed and synced through
 * the real services and real models. Nothing outside this file names it: the
 * point is that the shared import needs no edit to take a new tracker.
 *
 * The second half pauses a sync sweep mid-read, makes an admin edit, and
 * resumes it, to show the sweep's late writes are refused once the scope has
 * moved on. The version check lives in a Mongo filter, so only a real
 * database can prove it.
 *
 * Only the import queue is mocked (`enqueueIssueIngest`, `listLatestFinishedIssues`):
 * what happens after an issue is queued is the transport's business.
 *
 * Skips when Mongo isn't reachable on the dev port (27018).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  InboundIssueProvider,
  ProviderDescriptor,
  ExternalIssue,
  IssuePage,
  ListIssuesOptions,
} from '@server/infrastructure/issueTracking/inbound.js'

const h = vi.hoisted(() => ({
  enqueue: vi.fn(),
  listImported: vi.fn(),
  listIssues: vi.fn<(opts: ListIssuesOptions) => Promise<IssuePage>>(),
}))
vi.mock('@server/application/externalIssueProposer/index.js', () => ({ enqueueIssueIngest: h.enqueue }))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', async (importOriginal) => ({
  isRevisionHandled: (await importOriginal<typeof import('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js')>()).isRevisionHandled,
  listLatestFinishedIssues: h.listImported,
}))

const TEST_DB = 'ottotester-fake-tracker-integration-test'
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

const { registerInboundProvider } = await import('@server/infrastructure/issueTracking/index.js')
const svc = await import('@server/application/issueTracking/index.js')
const binding = await import('@server/application/issueTracking/binding.js')
const { runIssueSyncSweep } = await import('@server/application/issueTracking/sync.js')
const appRepo = await import('@server/domain/applications/applicationRepository.js')
const trackerRepo = await import('@server/domain/issueTrackers/index.js')
const { Application } = await import('@server/db/models/Application.js')
const { IssueTrackerConnection } = await import('@server/db/models/IssueTrackerConnection.js')

const WS = 'ws-fake-tracker'
const log = () => {}

const descriptor: ProviderDescriptor = {
  provider: 'faketracker',
  displayName: 'Fake Tracker',
  logoKey: 'fake',
  projectNoun: 'board',
  issueTypeNoun: 'kind',
  filterLanguage: 'fakeql',
  capabilities: { inboundIssues: true },
  classificationScheme: 'issueType',
  credentialSchema: [{ key: 'account', label: 'Account' }],
  pagination: 'cursor',
}

const adapter: InboundIssueProvider = {
  async validateConnection(conn) {
    return conn.credentials.account
      ? { ok: true }
      : { ok: false, reason: 'invalid_credentials', message: 'No account.' }
  },
  async listProjects() { return [{ id: 'b1', key: 'B1', name: 'Board one' }] },
  async listProjectIssueTypes() { return [{ id: 'k1', name: 'Feature' }] },
  async listProjectFields() { return [] },
  async listIssues(_conn, opts) { return h.listIssues(opts) },
  async getIssue() { throw new Error('not used') },
  // Its own filter language: it refuses a "!" and nothing else.
  checkScopeFilter: (text) => (text.includes('!') ? 'No exclamation marks.' : null),
  // Its own error shape: "FAKE-AUTH ..." means the sign-in was refused.
  classifyError: (err) => {
    const msg = err instanceof Error ? err.message : String(err)
    return msg.startsWith('FAKE-AUTH')
      ? { kind: 'sign_in_rejected', permanent: true, reason: 'refused' }
      : { kind: 'other', permanent: false, reason: msg }
  },
}

function fakeIssue(id: string, updatedAt: string): ExternalIssue {
  return {
    provider: 'faketracker', connectionId: 'x', externalId: id, displayKey: `B1#${id}`,
    projectId: 'b1', projectKey: 'B1', projectName: 'Board one', type: { id: 'k1', name: 'Feature' },
    status: 'open', summary: `issue ${id}`, description: '', fields: {}, labels: [], revisionToken: updatedAt, updatedAt,
  }
}

let unregister: () => void = () => {}

beforeAll(async () => {
  unregister = registerInboundProvider({ provider: adapter, descriptor })
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  unregister()
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  h.enqueue.mockReset().mockResolvedValue({ kind: 'enqueued' })
  h.listImported.mockReset().mockResolvedValue([])
  h.listIssues.mockReset()
  if (!mongoReachable) return
  await Application.deleteMany({})
  await IssueTrackerConnection.deleteMany({})
})

/** Connect the fake tracker and bind a fresh app to it, the way the binding
 * save route writes: the binding and a scope-version increment in one update. */
async function connectAndBind(): Promise<{ appId: string; connectionId: string }> {
  const created = await svc.connect(WS, 'faketracker', { account: 'acme' })
  if (created.status !== 'created') throw new Error(`connect: ${created.status}`)
  const app = await appRepo.create({ workspaceId: WS, name: 'Fake app' })
  await appRepo.applyUpdateOperatorsByIdInWorkspace(app._id, WS, {
    setFields: {
      issueSource: {
        connectionId: created.connection.id, projectKeys: ['B1'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['k1'], syncEnabled: true, scopeFilter: 'kind = feature', lastSyncedAt: null,
      },
    },
    unsetFields: {},
    incFields: { issueSourceScopeVersion: 1 },
  })
  return { appId: app._id, connectionId: created.connection.id }
}

async function readApp(appId: string) {
  return Application.findById(appId).lean()
}

describe.skipIf(!mongoReachable)('a second tracker with no secret, end to end', () => {
  it('connects, reloads, edits, re-checks and lists projects with no secret stored', async () => {
    const created = await svc.connect(WS, 'faketracker', { account: 'acme' })
    expect(created).toMatchObject({ status: 'created', connection: { provider: 'faketracker', hasSecret: false } })
    if (created.status !== 'created') return

    const reloaded = await trackerRepo.findOneByIdInWorkspace(created.connection.id, WS)
    expect(reloaded?.secret).toBeUndefined()
    expect(reloaded?.providerConfig).toEqual({ account: 'acme' })

    const edited = await svc.updateCredentials(created.connection.id, WS, { account: 'acme-two' })
    expect(edited).toMatchObject({ status: 'updated', connection: { hasSecret: false } })
    expect((await trackerRepo.findOneByIdInWorkspace(created.connection.id, WS))?.providerConfig).toEqual({ account: 'acme-two' })

    expect(await svc.revalidate(created.connection.id, WS)).toEqual({ ok: true })
    expect(await svc.listProjects(created.connection.id, WS)).toEqual([{ id: 'b1', key: 'B1', name: 'Board one' }])
  })

  it('refuses a provider the registry does not know, at the model', async () => {
    await expect(IssueTrackerConnection.create({ workspaceId: WS, provider: 'not-registered', providerConfig: {} }))
      .rejects.toThrow(/unknown issue-tracker provider/)
  })

  it('binds with its own filter check, browses and syncs through the shared import', async () => {
    const { appId, connectionId } = await connectAndBind()

    // Its own filter language: the shared check defers to the tracker.
    expect(binding.checkScopeFilterText('faketracker', 'kind = feature!')).toBe('No exclamation marks.')
    expect(await binding.validateBinding(connectionId, WS, {
      projectKeys: ['B1'], requirementIssueTypeIds: ['k1'], defectIssueTypeIds: [],
    })).toEqual({ ok: true })

    // Browse passes the filter through unchanged.
    h.listIssues.mockResolvedValueOnce({ issues: [fakeIssue('1', '2026-07-01T00:00:00.000Z')] })
    const page = await binding.listIssues(connectionId, WS, { projectKeys: ['B1'], issueTypeIds: ['k1'], limit: 10, rawFilter: 'kind = feature' })
    expect(page?.issues).toHaveLength(1)
    expect(h.listIssues.mock.calls[0][0]).toMatchObject({ rawFilter: 'kind = feature' })

    // Sync queues the issue and saves its position, and a success leaves no failure line.
    h.listIssues.mockResolvedValueOnce({ issues: [fakeIssue('1', '2026-07-01T00:00:00.000Z')] })
    const res = await runIssueSyncSweep(log)
    expect(res).toMatchObject({ bindingsProcessed: 1, issuesEnqueued: 1, bindingsFailed: 0 })
    expect(h.enqueue.mock.calls[0][0]).toMatchObject({ provider: 'faketracker', externalId: '1' })
    const after = await readApp(appId)
    expect(after?.issueSource?.lastSyncedAt?.toISOString()).toBe('2026-07-01T00:00:00.000Z')
    expect(after?.issueSource?.lastSyncError ?? null).toBeNull()
  })

  it("uses the tracker's own error rule for the failure line, and a later success clears it", async () => {
    const { appId } = await connectAndBind()

    h.listIssues.mockRejectedValueOnce(new Error('FAKE-AUTH token gone'))
    await runIssueSyncSweep(log)
    expect((await readApp(appId))?.issueSource?.lastSyncError).toMatchObject({ messageKey: 'sign_in_rejected' })

    h.listIssues.mockResolvedValueOnce({ issues: [] })
    await runIssueSyncSweep(log)
    expect((await readApp(appId))?.issueSource?.lastSyncError ?? null).toBeNull()
  })

  it('a deleted connection reads as removed', async () => {
    const { appId, connectionId } = await connectAndBind()
    await trackerRepo.deleteOneByIdInWorkspace(connectionId, WS)
    await runIssueSyncSweep(log)
    expect((await readApp(appId))?.issueSource?.lastSyncError).toMatchObject({ messageKey: 'connection_removed' })
    expect(h.listIssues).not.toHaveBeenCalled()
  })
})

describe.skipIf(!mongoReachable)('edits made while a sweep is paused mid-read', () => {
  /** Start a sweep whose first page read waits until released. */
  function pausedSweep(outcome: 'page' | 'error') {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let reached!: () => void
    const atRead = new Promise<void>((r) => { reached = r })
    h.listIssues.mockImplementationOnce(async () => {
      reached()
      await gate
      if (outcome === 'error') throw new Error('FAKE-AUTH token gone')
      return { issues: [fakeIssue('1', '2026-07-01T00:00:00.000Z')] }
    })
    const done = runIssueSyncSweep(log)
    return { atRead, release, done }
  }

  const NEW_SCOPE = {
    classificationScheme: 'issueType', projectKeys: ['B1', 'B2'], requirementIssueTypeIds: ['k1'],
    syncEnabled: true, lastSyncedAt: null, lastSyncError: null,
  }

  async function editScope(appId: string, connectionId: string) {
    await appRepo.applyUpdateOperatorsByIdInWorkspace(appId, WS, {
      setFields: { issueSource: { connectionId, ...NEW_SCOPE } }, unsetFields: {}, incFields: { issueSourceScopeVersion: 1 },
    })
  }
  async function remove(appId: string) {
    await appRepo.applyUpdateOperatorsByIdInWorkspace(appId, WS, {
      setFields: {}, unsetFields: { issueSource: '' }, incFields: { issueSourceScopeVersion: 1 },
    })
  }

  it.each([
    ['a scope edit', async (appId: string, connectionId: string) => editScope(appId, connectionId)],
    ['a removal', async (appId: string) => remove(appId)],
    ['a removal and re-add', async (appId: string, connectionId: string) => { await remove(appId); await editScope(appId, connectionId) }],
  ])('after %s, the old sweep writes no position or result, and the next sweep starts from the beginning', async (_label, edit) => {
    const { appId, connectionId } = await connectAndBind()
    const sweep = pausedSweep('page')
    await sweep.atRead
    await edit(appId, connectionId)
    sweep.release()
    await sweep.done

    const after = await readApp(appId)
    expect(after?.issueSource?.lastSyncedAt ?? null).toBeNull()
    expect(after?.issueSource?.lastSyncError ?? null).toBeNull()

    if (after?.issueSource) {
      h.listIssues.mockResolvedValueOnce({ issues: [] })
      await runIssueSyncSweep(log)
      const opts = h.listIssues.mock.calls.at(-1)![0]
      expect(opts.updatedSince).toBeUndefined()
      expect(opts.projectKeys).toEqual(['B1', 'B2'])
    }
  })

  it('a failure from a sweep that started before the edit leaves no failure line', async () => {
    const { appId, connectionId } = await connectAndBind()
    const sweep = pausedSweep('error')
    await sweep.atRead
    await editScope(appId, connectionId)
    sweep.release()
    await sweep.done
    expect((await readApp(appId))?.issueSource?.lastSyncError ?? null).toBeNull()
  })

  it('without an edit, the same paused sweep does write its position', async () => {
    const { appId } = await connectAndBind()
    const sweep = pausedSweep('page')
    await sweep.atRead
    sweep.release()
    await sweep.done
    expect((await readApp(appId))?.issueSource?.lastSyncedAt?.toISOString()).toBe('2026-07-01T00:00:00.000Z')
  })

  it('two saves at the same moment get different scope versions', async () => {
    const { appId, connectionId } = await connectAndBind()
    const before = (await readApp(appId))?.issueSourceScopeVersion ?? 0
    const save = () => appRepo.applyUpdateOperatorsByIdInWorkspace(appId, WS, {
      setFields: { issueSource: { connectionId, ...NEW_SCOPE } }, unsetFields: {}, incFields: { issueSourceScopeVersion: 1 },
    })
    const [a, b] = await Promise.all([save(), save()])
    expect(new Set([a?.issueSourceScopeVersion, b?.issueSourceScopeVersion]).size).toBe(2)
    expect((await readApp(appId))?.issueSourceScopeVersion).toBe(before + 2)
  })
})

describe.skipIf(!mongoReachable)('a binding save next to a sync', () => {
  async function save(appId: string, connectionId: string, resetSyncPosition: boolean, extra: Record<string, unknown> = {}) {
    const writes = appRepo.issueSourceBindingWrites(
      { connectionId, projectKeys: ['B1'], classificationScheme: 'issueType', requirementIssueTypeIds: ['k1'], syncEnabled: true, ...extra },
      { resetSyncPosition },
    )
    await appRepo.applyUpdateOperatorsByIdInWorkspace(appId, WS, { ...writes, incFields: { issueSourceScopeVersion: 1 } })
  }

  it('keeps a failure the sync wrote after the save read the app', async () => {
    const { appId, connectionId } = await connectAndBind()
    // The sync records a failure; the save, which read the app before that,
    // then lands. Its write must not undo the sync's.
    await appRepo.recordIssueSourceSyncResult(appId, 1, 'unreachable')
    await save(appId, connectionId, false)
    expect((await readApp(appId))?.issueSource?.lastSyncError).toMatchObject({ messageKey: 'unreachable' })
  })

  it('keeps the live sync position when the scope is unchanged, and clears it when it changed', async () => {
    const { appId, connectionId } = await connectAndBind()
    await appRepo.advanceIssueSourceSyncCursor(appId, new Date('2026-07-03T00:00:00.000Z'), 1)
    await save(appId, connectionId, false)
    expect((await readApp(appId))?.issueSource?.lastSyncedAt?.toISOString()).toBe('2026-07-03T00:00:00.000Z')
    await save(appId, connectionId, true)
    expect((await readApp(appId))?.issueSource?.lastSyncedAt ?? null).toBeNull()
  })

  it('removes a field the new binding no longer carries, like a cleared filter', async () => {
    const { appId, connectionId } = await connectAndBind()
    expect((await readApp(appId))?.issueSource?.scopeFilter).toBe('kind = feature')
    await save(appId, connectionId, true)
    expect((await readApp(appId))?.issueSource?.scopeFilter).toBeUndefined()
  })

  it('creates the binding on an app that had none', async () => {
    const app = await appRepo.create({ workspaceId: WS, name: 'fresh' })
    await save(app._id, 'c-x', true, { scopeFilter: 'a = b' })
    expect((await readApp(app._id))?.issueSource).toMatchObject({ connectionId: 'c-x', projectKeys: ['B1'], scopeFilter: 'a = b', lastSyncedAt: null })
  })
})
