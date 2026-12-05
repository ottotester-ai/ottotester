/**
 * A tracker that sorts issues by label, end to end against real Mongo: bind,
 * sync, the import job that writes suggested tests, live coverage, and a
 * saved run recounted after the labels are swapped.
 *
 * The tracker is a fake added to the registry here, with no secret. Nothing
 * outside this file names it, which is the point: the shared import takes a
 * label tracker without an edit to any shared file.
 *
 * Mocked: only what would call a model (writing and embedding suggestions,
 * the proposal dedup, token accounting). The outbox rows, suggested tests,
 * coverage reads and the saved coverage all use the real code and database.
 *
 * Skips when Mongo isn't reachable on the dev port (27018).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  InboundIssueProvider,
  ProviderDescriptor,
  ExternalIssue,
} from '@server/infrastructure/issueTracking/inbound.js'

const h = vi.hoisted(() => ({
  proposeCandidates: vi.fn(),
}))
vi.mock('@server/application/candidateProposer/proposeCandidates.js', () => ({
  proposeCandidates: (...a: unknown[]) => h.proposeCandidates(...a),
}))
vi.mock('@server/application/candidateProposer/proposalDedup.js', () => ({
  dedupeProposalBatch: async ({ candidates }: { candidates: unknown[] }) => ({
    survivors: candidates,
    survivingIndices: candidates.map((_, i) => i),
    counters: { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 },
    sourceCheck: { seenIds: [], missingIds: [] },
  }),
}))
vi.mock('@server/domain/candidateTests/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/candidateTests/index.js')>()),
  tryEmbedCandidate: async () => null,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/workspaces/workspaceRepository.js')>()),
  getOrgIdForWorkspace: async () => null,
}))
vi.mock('@server/application/agents/tokenTracker.js', () => ({ TokenTracker: class { asUsageSink() { return {} } getCalls() { return [] } } }))
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({ canSignNotes: async () => false }))

const TEST_DB = 'ottotester-label-tracker-integration-test'
const TEST_BI_DB = 'ottotester-label-tracker-integration-test-bi'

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

const { registerInboundProvider } = await import('@server/infrastructure/issueTracking/index.js')
const svc = await import('@server/application/issueTracking/index.js')
const { runIssueSyncSweep } = await import('@server/application/issueTracking/sync.js')
const appRepo = await import('@server/domain/applications/applicationRepository.js')
const outboxRepo = await import('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js')
const { ExternalIssueProposalOutbox } = await import('@server/db/models/ExternalIssueProposalOutbox.js')
const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
const { externalIssueProposerTransport } = await import('@server/application/externalIssueProposer/transport.js')
const { getIssueCoverageForDimensions } = await import('@server/application/testReporting/coverage/issueCoverage.js')
const { writeIssueCoverageSnapshot, getRecountedIssueCoverageTrend } = await import(
  '@server/application/testReporting/coverage/issueCoverageSnapshot.js'
)
const { connectBiDB, disconnectBiDB, getBiConnection } = await import('@server/db/biConnection.js')

const WS = 'ws-label-tracker'
const VARIANT = 'var-label'
const log = () => {}

/** The tracker's issues, by id; tests change their labels between steps. */
const issues = new Map<string, ExternalIssue>()

function labeled(id: string, labels: string[], rev: string): ExternalIssue {
  return {
    provider: 'labeltracker', connectionId: 'x', externalId: id, displayKey: `web#${id}`,
    projectId: 'p1', projectKey: 'acme/web', projectName: 'web', type: { id: '', name: '' },
    labels: labels.map((l) => ({ id: l, name: l === 'R' ? 'feature' : l === 'D' ? 'bug' : l })),
    status: 'open', summary: `issue ${id}`, description: `body ${id}`, fields: { summary: `issue ${id}` },
    revisionToken: rev, updatedAt: rev,
  }
}

const descriptor: ProviderDescriptor = {
  provider: 'labeltracker', displayName: 'Label Tracker', logoKey: 'labeltracker',
  projectNoun: 'repository', issueTypeNoun: 'label',
  capabilities: { inboundIssues: true }, classificationScheme: 'label',
  credentialSchema: [{ key: 'account', label: 'Account' }], pagination: 'cursor',
}
const adapter: InboundIssueProvider = {
  async validateConnection() { return { ok: true } },
  async listProjects() { return [{ id: 'p1', key: 'acme/web', name: 'web' }] },
  async listProjectIssueTypes() { return [{ id: 'R', name: 'feature' }, { id: 'D', name: 'bug' }] },
  async listProjectFields() { return [] },
  async listIssues(_conn, opts) {
    // No type filter for a label tracker: the shared import sorts.
    expect(opts.issueTypeIds).toBeUndefined()
    return { issues: [...issues.values()] }
  },
  async getIssue(_conn, { displayKey }) {
    const found = [...issues.values()].find((i) => i.displayKey === displayKey)
    if (!found) throw new Error(`[labeltracker] getIssue(${displayKey}): 404`)
    return found
  },
}

let unregister: () => void = () => {}
beforeAll(async () => {
  unregister = registerInboundProvider({ provider: adapter, descriptor })
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  process.env.MONGODB_BI_URI = `mongodb://localhost:27018/${TEST_BI_DB}`
  await connectBiDB()
})
afterAll(async () => {
  unregister()
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  const bi = getBiConnection().db
  if (bi?.databaseName === TEST_BI_DB) await bi.dropDatabase()
  await disconnectBiDB()
  await mongoose.disconnect()
})

/** Run every queued import job, as the dispatcher would, then mark it
 * finished the way the dispatcher does for a `sent` outcome. */
async function runQueuedImports(): Promise<string[]> {
  const rows = await ExternalIssueProposalOutbox.find({ applicationId: appId, status: 'pending' }).lean()
  const outcomes: string[] = []
  for (const row of rows) {
    const out = await externalIssueProposerTransport.dispatch(row as never)
    outcomes.push(`${row.externalId}:${out.kind}`)
    await ExternalIssueProposalOutbox.updateOne(
      { _id: row._id },
      { $set: { status: out.kind === 'sent' ? 'sent' : out.kind === 'dead' ? 'dead' : 'pending' } },
    )
  }
  return outcomes.sort()
}

async function saveBinding(req: string[], def: string[]) {
  const writes = appRepo.issueSourceBindingWrites(
    {
      connectionId, projectKeys: ['acme/web'], classificationScheme: 'label',
      requirementLabelIds: req, defectLabelIds: def, syncEnabled: true,
      requirementContentFields: ['summary'], defectContentFields: ['summary'],
    },
    { resetSyncPosition: true },
  )
  await appRepo.applyUpdateOperatorsByIdInWorkspace(appId, WS, { ...writes, incFields: { issueSourceScopeVersion: 1 } })
}

const coverage = () => getIssueCoverageForDimensions({
  workspaceId: WS, applicationId: appId, variantId: VARIANT, dimensions: ['requirement', 'defect'],
})
const keys = (rows: Array<{ displayKey: string }>) => rows.map((r) => r.displayKey).sort()

let appId = ''
let connectionId = ''

describe.skipIf(!mongoReachable)('a label tracker, end to end', () => {
  it('binds, syncs, imports and counts each issue under the right heading', async () => {
    h.proposeCandidates.mockImplementation(async ({ sourceDimension }: { sourceDimension: string }) => ({
      output: { candidates: [{ name: `a ${sourceDimension} test`, description: 'd', tags: [], steps: [] }], backgroundContext: '' },
      modelId: 'm', proposerVersion: 'propose@1',
    }))
    const created = await svc.connect(WS, 'labeltracker', { account: 'acme' })
    if (created.status !== 'created') throw new Error(created.status)
    connectionId = created.connection.id
    appId = (await appRepo.create({ workspaceId: WS, name: 'web app' }))._id
    await saveBinding(['R'], ['D'])

    issues.set('1', labeled('1', ['R'], '2026-07-01T00:00:01Z'))
    issues.set('2', labeled('2', ['D'], '2026-07-01T00:00:02Z'))
    issues.set('3', labeled('3', [], '2026-07-01T00:00:03Z'))
    issues.set('4', labeled('4', ['R', 'D'], '2026-07-01T00:00:04Z'))
    await runIssueSyncSweep(log)
    // Neither label: never queued. Both: queued so its skip is recorded.
    expect(await runQueuedImports()).toEqual(['1:sent', '2:sent', '4:sent'])

    // Suggested tests are written under the issue's own heading.
    const tests = await CandidateTest.find({ applicationId: appId }).lean()
    expect(tests.map((t) => [t.linkedExternalId, t.name]).sort()).toEqual([['1', 'a requirement test'], ['2', 'a defect test']])

    // The both-labels issue shows as skipped, with the reason.
    const [status] = await outboxRepo.getLatestStatusForIssues(appId, 'labeltracker', connectionId, ['4'])
    expect(status).toMatchObject({ importResult: 'skipped', skipReason: 'has both a requirement label and a defect label' })

    const live = await coverage()
    expect(keys(live.requirement.byIssue)).toEqual(['web#1'])
    expect(keys(live.defect.byIssue)).toEqual(['web#2'])
  })

  it('a saved run recounts under the swapped headings after the labels are swapped', async () => {
    await writeIssueCoverageSnapshot({ runId: 'run-label-1', workspaceId: WS, applicationId: appId, variantId: VARIANT, capturedAt: new Date('2026-07-02T00:00:00Z') })
    const before = await getRecountedIssueCoverageTrend(WS, VARIANT, 'requirement', 0)
    expect(before[0]).toMatchObject({ total: 1 })

    await saveBinding(['D'], ['R'])
    const live = await coverage()
    expect(keys(live.requirement.byIssue)).toEqual(['web#2'])
    expect(keys(live.defect.byIssue)).toEqual(['web#1'])
    const [req] = await getRecountedIssueCoverageTrend(WS, VARIANT, 'requirement', 0)
    const [def] = await getRecountedIssueCoverageTrend(WS, VARIANT, 'defect', 0)
    expect(req).toMatchObject({ runId: 'run-label-1', total: 1 })
    expect(def).toMatchObject({ runId: 'run-label-1', total: 1 })
    await saveBinding(['R'], ['D'])
  })

  it('an issue that loses its label leaves coverage, and its suggested tests are kept', async () => {
    issues.set('1', labeled('1', [], '2026-07-03T00:00:00Z'))
    await runIssueSyncSweep(log)
    expect(await runQueuedImports()).toContain('1:sent')
    const live = await coverage()
    expect(keys(live.requirement.byIssue)).toEqual([])
    expect(await CandidateTest.countDocuments({ applicationId: appId, linkedExternalId: '1' })).toBe(1)
  })

  it('a skipped issue is not queued again until the sorting changes, then imports', async () => {
    await runIssueSyncSweep(log)
    expect(await ExternalIssueProposalOutbox.countDocuments({ applicationId: appId, externalId: '4', status: 'pending' })).toBe(0)

    // Removing D from the defect labels makes issue 4 a requirement.
    await saveBinding(['R'], [])
    await runIssueSyncSweep(log)
    expect(await runQueuedImports()).toContain('4:sent')
    const live = await coverage()
    expect(keys(live.requirement.byIssue)).toContain('web#4')
    // An issue imported at the same revision was not queued again.
    expect(await ExternalIssueProposalOutbox.countDocuments({ applicationId: appId, externalId: '2' })).toBe(1)
  })
})
