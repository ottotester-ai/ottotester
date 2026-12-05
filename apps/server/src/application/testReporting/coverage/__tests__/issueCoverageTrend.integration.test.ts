/**
 * The per-unit coverage capture and the recounted trend, against REAL
 * Mongoose on the BI connection.
 *
 * What lives in Mongo, and so needs a real database: the unique
 * (run, unit) key, the rule that a capture record is written only after
 * every row lands (a duplicate key part-way through an ordered insert is
 * a real failure, not a mocked one), and the window and run-id reads the
 * trend makes. The main-database reads behind the unit states (the app,
 * its imported issues, its ideas) are stubbed; the rollup and the
 * membership rule run for real.
 *
 * Each test drives runs through `writeIssueCoverageSnapshot`, changes the
 * app's settings, and reads `getRecountedIssueCoverageTrend`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

const TEST_DB = 'ottotester-coverage-recount-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const hoisted = vi.hoisted(() => ({
  app: null as Record<string, unknown> | null,
  imported: [] as Array<Record<string, unknown>>,
  /** candidate id → coverage state. */
  ideaStates: [] as Array<{ candidateTestId: string; state: string; status: string }>,
  partLinked: [] as Array<{ candidateTestId: string; referenceDocId: string; sourcePartId: string }>,
  issueLinked: [] as Array<{ candidateTestId: string; linkedExternalId: string }>,
}))

vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    effectiveDocumentKind: actual.effectiveDocumentKind,
    findOneByIdInWorkspace: async () => (hoisted.app ? structuredClone(hoisted.app) : null),
  }
})
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', () => ({
  listAllImportedIssues: async () => hoisted.imported,
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  listIssueLinkedCandidates: async () => hoisted.issueLinked,
  listPartLinkedCandidates: async () => hoisted.partLinked,
}))
vi.mock('@server/application/testReporting/coverage/candidateCoverage.js', () => ({
  getCandidateCoverage: async () => ({ byCandidate: hoisted.ideaStates }),
}))

const { connectBiDB, disconnectBiDB, getBiConnection } = await import('@server/db/biConnection.js')
const { getCoverageUnitSnapshotModel } = await import('@server/db/biModels/CoverageUnitSnapshot.js')
const { getCoverageCaptureRecordModel } = await import('@server/db/biModels/CoverageCaptureRecord.js')
const { getIssueCoverageSnapshotModel } = await import('@server/db/biModels/IssueCoverageSnapshot.js')
const { writeIssueCoverageSnapshot, getRecountedIssueCoverageTrend } = await import(
  '@server/application/testReporting/coverage/issueCoverageSnapshot.js'
)

const mongoReachable = await probeBiMongo(TEST_BI_URI)
if (!mongoReachable) {
  console.warn(`[issueCoverageTrend.integration] BI Mongo not reachable at ${TEST_BI_URI} — skipping`)
}

/** Every row this file writes carries this workspace, so cleanup never
 * touches another file's rows if the cached connection is shared. */
const WS = 'ws-coverage-recount-integration'
const APP = 'app-recount'
const VARIANT = 'var-recount'
const CONN = 'conn-current'

async function clearOwnRows(): Promise<void> {
  await getCoverageUnitSnapshotModel().deleteMany({ workspaceId: WS })
  await getCoverageCaptureRecordModel().deleteMany({ workspaceId: WS })
  await getIssueCoverageSnapshotModel().deleteMany({ workspaceId: WS })
}

beforeEach(async () => {
  if (!mongoReachable) return
  await clearOwnRows()
  hoisted.app = null
  hoisted.imported = []
  hoisted.ideaStates = []
  hoisted.partLinked = []
  hoisted.issueLinked = []
})

afterAll(async () => {
  if (!mongoReachable) return
  await clearOwnRows()
  // Drop the database only when it is this file's own; a cached
  // connection could be pointing at another file's database.
  const db = getBiConnection().db
  if (db?.databaseName === TEST_DB) await db.dropDatabase()
  await disconnectBiDB()
})

// ── Fixtures ──────────────────────────────────────────────────────────

function doc(id: string, kind: string, partIds: string[], missing: string[] = []) {
  return {
    id,
    filename: `${id}.docx`,
    kind,
    // Confirmed by a person, so its parts count.
    partsConfirmedAt: new Date('2026-10-01T00:00:00Z'),
    parts: partIds.map(p => ({
      id: p,
      title: p,
      ...(missing.includes(p) ? { missingFromSourceAt: new Date('2026-10-01T00:00:00Z') } : {}),
    })),
  }
}

function binding(over: Record<string, unknown> = {}) {
  return { connectionId: CONN, requirementIssueTypeIds: ['story'], defectIssueTypeIds: ['bug'], ...over }
}

function issue(externalId: string, issueType: string) {
  return { provider: 'jira', externalId, displayKey: externalId, issueType, revisionToken: 'r1' }
}

/** Mark the unit's single idea as passing (covered) or leave it with no
 * idea (no test). */
function coverPart(docId: string, partId: string) {
  const id = `idea-${docId}-${partId}`
  hoisted.ideaStates.push({ candidateTestId: id, state: 'passing', status: 'ready' })
  hoisted.partLinked.push({ candidateTestId: id, referenceDocId: docId, sourcePartId: partId })
}
function coverIssue(externalId: string) {
  const id = `idea-${externalId}`
  hoisted.ideaStates.push({ candidateTestId: id, state: 'passing', status: 'ready' })
  hoisted.issueLinked.push({ candidateTestId: id, linkedExternalId: externalId })
}

const T0 = Date.parse('2026-10-01T00:00:00Z')
let runSeq = 0

async function finishRun(n: number): Promise<string> {
  const runId = `run-${++runSeq}`
  await writeIssueCoverageSnapshot({
    runId,
    workspaceId: WS,
    applicationId: APP,
    variantId: VARIANT,
    capturedAt: new Date(T0 + n * 3_600_000),
  })
  return runId
}

const trend = (dimension: 'requirement' | 'defect') =>
  getRecountedIssueCoverageTrend(WS, VARIANT, dimension, T0 - 1)

describe.skipIf(!mongoReachable)('per-unit capture', () => {
  it('saves every unit, Reference parts and unmapped issues included, then a record with the count', async () => {
    hoisted.app = {
      referenceDocs: [doc('guide', 'reference', ['g1', 'g2']), doc('spec', 'requirements', ['s1'])],
      issueSource: binding(),
    }
    hoisted.imported = [issue('OTS-1', 'story'), issue('OTS-2', 'epic')] // epic is unmapped
    const runId = await finishRun(1)

    const rows = await getCoverageUnitSnapshotModel().find({ runId }).lean()
    expect(rows.map(r => `${r.unitKind}:${r.unitId}`).sort()).toEqual([
      'issue:OTS-1', 'issue:OTS-2', 'part:g1', 'part:g2', 'part:s1',
    ])
    expect(rows.find(r => r.unitId === 'OTS-2')).toMatchObject({ connectionId: CONN, issueTypeId: 'epic' })
    expect(rows.find(r => r.unitId === 'g1')).toMatchObject({ documentId: 'guide' })
    const record = await getCoverageCaptureRecordModel().findOne({ runId }).lean()
    expect(record).toMatchObject({ unitCount: 5, applicationId: APP, variantId: VARIANT })
    // The per-run totals are still written for their other readers.
    expect(await getIssueCoverageSnapshotModel().countDocuments({ runId })).toBe(2)
  })

  it('rejects a second row for the same unit in the same run', async () => {
    const base = {
      workspaceId: WS, applicationId: APP, variantId: VARIANT, runId: 'run-dup',
      capturedAt: new Date(T0), unitKind: 'part' as const, unitId: 'p1', documentId: 'd', state: 'covered' as const,
    }
    await getCoverageUnitSnapshotModel().create({ _id: 'u-1', ...base })
    await expect(getCoverageUnitSnapshotModel().create({ _id: 'u-2', ...base })).rejects.toThrow(/duplicate key/)
    // The same unit id as an issue is a different unit.
    await getCoverageUnitSnapshotModel().create({ _id: 'u-3', ...base, unitKind: 'issue' as const, documentId: undefined })
  })

  it('writes no record when a row fails part-way, and that run is not drawn', async () => {
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1', 's2', 's3'])] }
    coverPart('spec', 's1')
    await finishRun(1)
    // Plant a row for the second unit of the next run, so the ordered
    // insert lands s1 and then fails on s2.
    const failing = `run-${runSeq + 1}`
    await getCoverageUnitSnapshotModel().create({
      _id: 'planted', workspaceId: 'ws-other', applicationId: APP, variantId: VARIANT, runId: failing,
      capturedAt: new Date(T0), unitKind: 'part', unitId: 's2', documentId: 'spec', state: 'no-test',
    })
    const log = vi.fn()
    await writeIssueCoverageSnapshot({
      runId: `run-${++runSeq}`, workspaceId: WS, applicationId: APP, variantId: VARIANT,
      capturedAt: new Date(T0 + 2 * 3_600_000), log,
    })
    await getCoverageUnitSnapshotModel().deleteOne({ _id: 'planted' })

    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to save coverage units/))
    expect(await getCoverageUnitSnapshotModel().countDocuments({ runId: failing, workspaceId: WS })).toBe(1)
    expect(await getCoverageCaptureRecordModel().countDocuments({ runId: failing })).toBe(0)
    await finishRun(3)

    const points = await trend('requirement')
    expect(points.map(p => p.runId)).not.toContain(failing)
    expect(points).toHaveLength(2)
  })

  it('skips a run whose record names more rows than are saved', async () => {
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1', 's2'])] }
    const kept = await finishRun(1)
    const broken = await finishRun(2)
    await getCoverageUnitSnapshotModel().deleteOne({ runId: broken, unitId: 's2' })
    expect((await trend('requirement')).map(p => p.runId)).toEqual([kept])
  })

  it('draws a run with zero units as zero', async () => {
    hoisted.app = { referenceDocs: [] }
    const runId = await finishRun(1)
    expect(await getCoverageCaptureRecordModel().findOne({ runId }).lean()).toMatchObject({ unitCount: 0 })
    expect(await trend('requirement')).toEqual([
      expect.objectContaining({ runId, total: 0, coveredCount: 0, coveredPct: 0 }),
    ])
  })

  it('does not draw runs saved before per-unit capture', async () => {
    // A totals-only snapshot, the only thing an older run has.
    await getIssueCoverageSnapshotModel().create({
      _id: 'old-total', workspaceId: WS, applicationId: APP, variantId: VARIANT, runId: 'run-old',
      dimension: 'requirement', capturedAt: new Date(T0), total: 5, coveredCount: 5, coveredPct: 100,
      schemaVersion: 2,
    })
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1'])] }
    const runId = await finishRun(1)
    expect((await trend('requirement')).map(p => p.runId)).toEqual([runId])
  })
})

describe.skipIf(!mongoReachable)('the trend uses today’s settings for every run', () => {
  it('counts a document switched from Reference to Requirements in all 6 earlier runs', async () => {
    hoisted.app = { referenceDocs: [doc('checkout', 'reference', ['c1', 'c2', 'c3', 'c4'])] }
    coverPart('checkout', 'c1')
    for (let i = 1; i <= 6; i++) await finishRun(i)
    expect((await trend('requirement')).every(p => p.total === 0)).toBe(true)

    hoisted.app = { referenceDocs: [doc('checkout', 'requirements', ['c1', 'c2', 'c3', 'c4'])] }
    const points = await trend('requirement')
    expect(points).toHaveLength(6)
    for (const p of points) expect(p).toMatchObject({ total: 4, coveredCount: 1, coveredPct: 25 })
  })

  it('a relabel alone (document kind and issue-type mapping) leaves no step in either trend', async () => {
    const before = {
      referenceDocs: [doc('spec', 'requirements', ['s1', 's2']), doc('bugs', 'defects', ['b1'])],
      issueSource: binding(),
    }
    hoisted.app = before
    hoisted.imported = [issue('OTS-1', 'story'), issue('OTS-2', 'bug')]
    coverPart('spec', 's1')
    coverIssue('OTS-2')
    for (let i = 1; i <= 3; i++) await finishRun(i)

    // Swap everything: the spec becomes defects, the bug list requirements,
    // and the two issue types trade dimensions. The units and their states
    // are unchanged.
    hoisted.app = {
      referenceDocs: [doc('spec', 'defects', ['s1', 's2']), doc('bugs', 'requirements', ['b1'])],
      issueSource: binding({ requirementIssueTypeIds: ['bug'], defectIssueTypeIds: ['story'] }),
    }
    for (let i = 4; i <= 6; i++) await finishRun(i)

    for (const dimension of ['requirement', 'defect'] as const) {
      const points = await trend(dimension)
      expect(points).toHaveLength(6)
      const shape = points.map(p => [p.total, p.coveredCount])
      expect(new Set(shape.map(s => s.join('/'))).size).toBe(1)
    }
    // And the values are today's: requirements = b1 + OTS-2 (covered).
    expect((await trend('requirement'))[0]).toMatchObject({ total: 2, coveredCount: 1 })
    // defects = s1 (covered), s2, OTS-1.
    expect((await trend('defect'))[0]).toMatchObject({ total: 3, coveredCount: 1 })
  })

  it('drops a deleted document from every point', async () => {
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1']), doc('old', 'requirements', ['o1', 'o2'])] }
    for (let i = 1; i <= 3; i++) await finishRun(i)
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1'])] }
    for (const p of await trend('requirement')) expect(p.total).toBe(1)
  })

  it('drops from every point a part removed from its document, and one kept only as no longer in the document', async () => {
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1', 's2', 's3'])] }
    coverPart('spec', 's2')
    for (let i = 1; i <= 3; i++) await finishRun(i)
    // s3 removed; s2 kept only because its idea still points at it, which
    // keeps the link but never counts.
    hoisted.app = { referenceDocs: [doc('spec', 'requirements', ['s1', 's2'], ['s2'])] }
    for (const p of await trend('requirement')) expect(p).toMatchObject({ total: 1, coveredCount: 0 })
  })

  it('drops issues from a connection the app no longer uses', async () => {
    hoisted.app = { referenceDocs: [], issueSource: binding() }
    hoisted.imported = [issue('OTS-1', 'story'), issue('OTS-2', 'story')]
    for (let i = 1; i <= 3; i++) await finishRun(i)
    hoisted.app = { referenceDocs: [], issueSource: binding({ connectionId: 'conn-new' }) }
    for (const p of await trend('requirement')) expect(p.total).toBe(0)
  })
})

describe.skipIf(!mongoReachable)('a tracker that sorts by label', () => {
  const labelBinding = (req: string[], def: string[]) => ({
    connectionId: CONN, classificationScheme: 'label', requirementLabelIds: req, defectLabelIds: def,
  })
  const labeled = (externalId: string, issueLabelIds: string[]) => ({
    provider: 'gh', externalId, displayKey: externalId, issueType: '', issueLabelIds, revisionToken: 'r1',
  })

  it('saves each issue with its labels, and a swap of the two labels moves them in every saved run', async () => {
    hoisted.app = { referenceDocs: [], issueSource: labelBinding(['R'], ['D']) }
    hoisted.imported = [labeled('GH-1', ['R']), labeled('GH-2', ['D']), labeled('GH-3', ['R', 'D'])]
    coverIssue('GH-1')
    const runId = await finishRun(1)
    expect((await getCoverageUnitSnapshotModel().findOne({ runId, unitId: 'GH-2' }).lean())?.issueLabelIds).toEqual(['D'])

    // As captured: one requirement (covered) and one defect; the issue with
    // both labels counts nowhere.
    expect((await trend('requirement'))[0]).toMatchObject({ total: 1, coveredCount: 1 })
    expect((await trend('defect'))[0]).toMatchObject({ total: 1, coveredCount: 0 })

    // Swap the labels: the saved run recounts under the swapped headings.
    hoisted.app = { referenceDocs: [], issueSource: labelBinding(['D'], ['R']) }
    expect((await trend('requirement'))[0]).toMatchObject({ total: 1, coveredCount: 0 })
    expect((await trend('defect'))[0]).toMatchObject({ total: 1, coveredCount: 1 })
  })

  it('live coverage sorts with the same rule', async () => {
    const { getIssueCoverageForDimensions } = await import('@server/application/testReporting/coverage/issueCoverage.js')
    hoisted.app = { referenceDocs: [], issueSource: labelBinding(['R'], ['D']) }
    hoisted.imported = [labeled('GH-1', ['R']), labeled('GH-2', ['D']), labeled('GH-3', ['R', 'D'])]
    const live = await getIssueCoverageForDimensions({
      workspaceId: WS, applicationId: APP, variantId: VARIANT, dimensions: ['requirement', 'defect'],
    })
    expect(live.requirement.byIssue.map((r) => r.displayKey)).toEqual(['GH-1'])
    expect(live.defect.byIssue.map((r) => r.displayKey)).toEqual(['GH-2'])
  })
})

describe.skipIf(!mongoReachable)('an issue whose mapped section was removed', () => {
  const ghBinding = { connectionId: CONN, classificationScheme: 'label', requirementLabelIds: ['R'], defectLabelIds: [] }

  it('counts as uncovered, live and in a saved run, even with a passing test from before', async () => {
    const { getIssueCoverageForDimensions } = await import('@server/application/testReporting/coverage/issueCoverage.js')
    hoisted.app = { referenceDocs: [], issueSource: ghBinding }
    const gh = (emptySection: boolean) => ({
      provider: 'github', externalId: 'GH-9', displayKey: 'GH-9', issueType: '', issueLabelIds: ['R'], revisionToken: 'r2',
      notPlanned: false, ...(emptySection ? { emptySection: true } : {}),
    })
    coverIssue('GH-9')
    hoisted.imported = [gh(false)]
    const live = () => getIssueCoverageForDimensions({ workspaceId: WS, applicationId: APP, variantId: VARIANT, dimensions: ['requirement'] })
    expect((await live()).requirement).toMatchObject({ total: 1, coveredCount: 1 })

    hoisted.imported = [gh(true)]
    const now = await live()
    expect(now.requirement).toMatchObject({ total: 1, coveredCount: 0 })
    expect(now.requirement.byIssue[0]).toMatchObject({ displayKey: 'GH-9', state: 'no-test' })

    const runId = await finishRun(1)
    expect((await getCoverageUnitSnapshotModel().findOne({ runId, unitId: 'GH-9' }).lean())?.state).toBe('no-test')
    expect((await trend('requirement'))[0]).toMatchObject({ runId, total: 1, coveredCount: 0 })
  })
})

describe.skipIf(!mongoReachable)('an issue closed as not planned', () => {
  const ghBinding = { connectionId: CONN, classificationScheme: 'label', requirementLabelIds: ['R'], defectLabelIds: [] }
  const ghIssue = (externalId: string, notPlanned: boolean) => ({
    provider: 'github', externalId, displayKey: externalId, issueType: '', issueLabelIds: ['R'], notPlanned, revisionToken: 'r1',
  })

  it('is left out of live coverage and of a saved run, which keeps the status it had then', async () => {
    const { getIssueCoverageForDimensions } = await import('@server/application/testReporting/coverage/issueCoverage.js')
    hoisted.app = { referenceDocs: [], issueSource: ghBinding }
    hoisted.imported = [ghIssue('GH-1', false), ghIssue('GH-2', true)]
    const live = () => getIssueCoverageForDimensions({ workspaceId: WS, applicationId: APP, variantId: VARIANT, dimensions: ['requirement'] })
    expect((await live()).requirement.byIssue.map((r) => r.displayKey)).toEqual(['GH-1'])

    const runId = await finishRun(1)
    expect((await getCoverageUnitSnapshotModel().findOne({ runId, unitId: 'GH-2' }).lean())?.notPlanned).toBe(true)

    // Reopened: live coverage counts it again, the run saved before still doesn't.
    hoisted.imported = [ghIssue('GH-1', false), ghIssue('GH-2', false)]
    expect((await live()).requirement.byIssue.map((r) => r.displayKey).sort()).toEqual(['GH-1', 'GH-2'])
    expect((await trend('requirement'))[0]).toMatchObject({ runId, total: 1 })
  })
})
