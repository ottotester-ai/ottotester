/**
 * Tests for the issue-coverage compute.
 *
 * The compute COMPOSES `getCandidateCoverage` (mocked here to a fixed
 * per-candidate state map) and the two new repo reads (imported issues =
 * the denominator, candidate→issue links). Every dependency is mocked at
 * module load so these are pure rollup tests — same pattern as
 * `candidateCoverage.test.ts` beside it. Each Slice-3 acceptance criterion
 * gets a discrete test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateCoverageState } from '@server/application/testReporting/coverage/candidateCoverage.js'
import type { IssueCoverageRow } from '@server/application/testReporting/coverage/issueCoverage.js'

// ── Dependency mocks ──────────────────────────────────────────────────

const hoisted = vi.hoisted(() => ({
  findApp: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  listAllImportedIssues: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  listIssueLinkedCandidates: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  getCandidateCoverage: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  listPartLinkedCandidates: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  // The real kind rule: the rollup must follow it, not a stand-in.
  const { effectiveDocumentKind } = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    findOneByIdInWorkspace: (...a: unknown[]) => hoisted.findApp(...a),
    effectiveDocumentKind,
  }
})

vi.mock('@server/domain/candidateTests/index.js', () => ({
  listIssueLinkedCandidates: (...a: unknown[]) =>
    hoisted.listIssueLinkedCandidates(...a),
  listPartLinkedCandidates: (...a: unknown[]) =>
    hoisted.listPartLinkedCandidates(...a),
}))

vi.mock(
  '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js',
  () => ({
    listAllImportedIssues: (...a: unknown[]) => hoisted.listAllImportedIssues(...a),
  }),
)

vi.mock('@server/application/testReporting/coverage/candidateCoverage.js', () => ({
  getCandidateCoverage: (...a: unknown[]) => hoisted.getCandidateCoverage(...a),
}))

import {
  getIssueCoverage,
  getIssueCoverageForDimensions,
  issueStateFrom,
  getCoverageUnitStates,
  coverageMembership,
} from '@server/application/testReporting/coverage/issueCoverage.js'

// ── Fixtures ──────────────────────────────────────────────────────────

const WORKSPACE = 'ws-1'
const APP = 'app-1'
const VARIANT = 'var-1'
const CONNECTION = 'conn-1'

/** An app with an issueSource binding wired to both dimensions. */
function appWithBinding(overrides: Record<string, unknown> = {}) {
  return {
    issueSource: {
      connectionId: CONNECTION,
      requirementIssueTypeIds: ['10001'],
      defectIssueTypeIds: ['10004'],
      ...overrides,
    },
  }
}

function imported(externalId: string, displayKey: string, summary?: string, issueType = '10001') {
  return {
    provider: 'jira',
    externalId,
    displayKey,
    issueType,
    revisionToken: 'r1',
    summary,
  }
}

function linked(
  candidateTestId: string,
  linkedExternalId: string,
  linkedIssueSummary?: string,
) {
  return {
    candidateTestId,
    linkedExternalId,
    linkedDisplayKey: linkedExternalId,
    linkedIssueSummary,
  }
}

/** Shape a `getCandidateCoverage` return with only the fields the compute
 * reads (`byCandidate[].candidateTestId` + `.state`). */
function coverage(
  states: Array<{ id: string; state: CandidateCoverageState; status?: string }>,
) {
  return {
    byCandidate: states.map((s) => ({ candidateTestId: s.id, state: s.state, status: s.status })),
  }
}

/** An issue row's external id ('' for a document row). */
function extId(row: IssueCoverageRow): string {
  return row.source === 'issue' ? row.externalId : ''
}

beforeEach(() => {
  hoisted.findApp.mockReset()
  hoisted.listAllImportedIssues.mockReset()
  hoisted.listIssueLinkedCandidates.mockReset()
  hoisted.getCandidateCoverage.mockReset()
  hoisted.listPartLinkedCandidates.mockReset()
  hoisted.listPartLinkedCandidates.mockResolvedValue([])
})

// ── issueStateFrom (the rollup rule in isolation) ─────────────────────

describe('issueStateFrom', () => {
  it('no linked candidate → no-test', () => {
    expect(issueStateFrom([])).toBe('no-test')
  })
  it('any passing → covered (ANY passes, not ALL)', () => {
    expect(issueStateFrom(['failing', 'passing'])).toBe('covered')
    expect(issueStateFrom(['no-test', 'passing'])).toBe('covered')
  })
  it('authored or failing (none passing) → failing', () => {
    expect(issueStateFrom(['failing'])).toBe('failing')
    expect(issueStateFrom(['authored'])).toBe('failing')
    expect(issueStateFrom(['no-test', 'authored'])).toBe('failing')
  })
  it('candidate exists but no test yet (only no-test states) → has-candidate', () => {
    expect(issueStateFrom(['no-test'])).toBe('has-candidate')
    expect(issueStateFrom(['no-test', 'no-test'])).toBe('has-candidate')
  })
})

// ── getIssueCoverage — acceptance criteria ────────────────────────────

describe('getIssueCoverage', () => {
  it('denominator = imported issues; an imported story with zero candidates is a no-test gap', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1', 'Login'),
      imported('OTS-2', 'OTS-2', 'Checkout'),
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([{ id: 'c1', state: 'passing' }]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.total).toBe(2)
    const byId = Object.fromEntries(
      r.byIssue.map((i) => [extId(i), i.state]),
    )
    expect(byId['OTS-1']).toBe('covered')
    expect(byId['OTS-2']).toBe('no-test') // imported but no candidate
  })

  it('covered = ANY linked candidate passing', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1')])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([
        { id: 'c1', state: 'failing' },
        { id: 'c2', state: 'passing' },
      ]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([
      linked('c1', 'OTS-1'),
      linked('c2', 'OTS-1'),
    ])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.byIssue[0].state).toBe('covered')
    expect(r.coveredCount).toBe(1)
    expect(r.coveredPct).toBe(100)
  })

  it('failing when a candidate is authored/failing and none passes', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1')])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([{ id: 'c1', state: 'failing' }]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.byIssue[0].state).toBe('failing')
    expect(r.coveredCount).toBe(0)
  })

  it('has-candidate when a candidate exists but has no test in this variant', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1')])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([{ id: 'c1', state: 'no-test' }]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.byIssue[0].state).toBe('has-candidate')
  })

  it('a linked candidate NOT in the active coverage set is ignored (no membership, no state)', async () => {
    // c-stale links to OTS-1 but isn't in getCandidateCoverage's set
    // (soft-deleted / other app) → OTS-1 rolls up as no-test, not covered.
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1')])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([
      linked('c-stale', 'OTS-1'),
    ])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.byIssue[0].state).toBe('no-test')
  })

  it('dimension selects the type-id set from one unfiltered import read; an unmapped type counts nowhere', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1', undefined, '10001'),
      imported('OTS-2', 'OTS-2', undefined, '10004'),
      imported('OTS-3', 'OTS-3', undefined, '99999'),
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([])

    const req = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(hoisted.listAllImportedIssues).toHaveBeenCalledWith(APP, CONNECTION)
    expect(req.byIssue.map(extId)).toEqual(['OTS-1'])

    const def = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'defect',
    })
    expect(def.byIssue.map(extId)).toEqual(['OTS-2'])
  })

  it('scopes the linked-candidate read to the current connection (no cross-connection collisions)', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1')])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([])

    await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(hoisted.listIssueLinkedCandidates).toHaveBeenCalledWith(WORKSPACE, APP, CONNECTION)
  })

  it('no issueSource binding → canonical empty result, no downstream reads', async () => {
    hoisted.findApp.mockResolvedValue({ issueSource: undefined })

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r).toEqual({
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
      total: 0,
      coveredCount: 0,
      coveredPct: 0,
      byIssue: [],
      documentsAwaitingReview: 0,
    })
    expect(hoisted.listAllImportedIssues).not.toHaveBeenCalled()
    expect(hoisted.getCandidateCoverage).not.toHaveBeenCalled()
  })

  it('no imported issues → empty result, coverage not computed', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.total).toBe(0)
    expect(r.byIssue).toHaveLength(0)
    expect(hoisted.getCandidateCoverage).not.toHaveBeenCalled()
  })

  it('coveredPct is integer 0-100; 0 (not NaN) when total is 0', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1'),
      imported('OTS-2', 'OTS-2'),
      imported('OTS-3', 'OTS-3'),
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([{ id: 'c1', state: 'passing' }]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.coveredPct).toBe(33) // 1 of 3
    expect(Number.isInteger(r.coveredPct)).toBe(true)
  })

  it('summary precedence: outbox summary → candidate summary → displayKey', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1', 'From outbox'), // outbox wins
      imported('OTS-2', 'OTS-2'), // no outbox summary → candidate summary
      imported('OTS-3', 'OTS-3'), // neither → displayKey
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([
        { id: 'c1', state: 'passing' },
        { id: 'c2', state: 'passing' },
      ]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([
      linked('c1', 'OTS-1', 'From candidate'),
      linked('c2', 'OTS-2', 'From candidate 2'),
    ])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    const byId = Object.fromEntries(
      r.byIssue.map((i) => [extId(i), i.summary]),
    )
    expect(byId['OTS-1']).toBe('From outbox')
    expect(byId['OTS-2']).toBe('From candidate 2')
    expect(byId['OTS-3']).toBe('OTS-3')
  })

  it('ordering — no-test, failing, has-candidate, covered; displayKey ascending within a state', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-9', 'OTS-9'), // covered
      imported('OTS-3', 'OTS-3'), // failing
      imported('OTS-7', 'OTS-7'), // no-test
      imported('OTS-1', 'OTS-1'), // no-test
      imported('OTS-5', 'OTS-5'), // has-candidate
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(
      coverage([
        { id: 'cov', state: 'passing' },
        { id: 'fail', state: 'failing' },
        { id: 'hascand', state: 'no-test' },
      ]),
    )
    hoisted.listIssueLinkedCandidates.mockResolvedValue([
      linked('cov', 'OTS-9'),
      linked('fail', 'OTS-3'),
      linked('hascand', 'OTS-5'),
    ])

    const r = await getIssueCoverage({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimension: 'requirement',
    })
    expect(r.byIssue.map(extId)).toEqual([
      'OTS-1',
      'OTS-7', // no-test, key asc
      'OTS-3', // failing
      'OTS-5', // has-candidate
      'OTS-9', // covered
    ])
  })
})

// ── getIssueCoverageForDimensions (shared-compute batch, Slice 4) ──────

describe('getIssueCoverageForDimensions', () => {
  it('computes candidate coverage + linked candidates ONCE for both dimensions', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    // requirement type 10001 → OTS-1 imported; defect type 10004 → OTS-9.
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1', undefined, '10001'),
      imported('OTS-9', 'OTS-9', undefined, '10004'),
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([{ id: 'c1', state: 'passing' }]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimensions: ['requirement', 'defect'],
    })

    // The expensive shared reads run once, not once per dimension.
    expect(hoisted.getCandidateCoverage).toHaveBeenCalledTimes(1)
    expect(hoisted.listIssueLinkedCandidates).toHaveBeenCalledTimes(1)
    // One unfiltered import read; each dimension applies its mapping.
    expect(hoisted.listAllImportedIssues).toHaveBeenCalledTimes(1)
    expect(out.requirement.byIssue[0]).toMatchObject({ externalId: 'OTS-1', state: 'covered' })
    expect(out.defect.byIssue[0]).toMatchObject({ externalId: 'OTS-9', state: 'no-test' })
    expect(out.requirement.dimension).toBe('requirement')
    expect(out.defect.dimension).toBe('defect')
  })

  it('skips the shared compute entirely when no dimension has imported issues', async () => {
    hoisted.findApp.mockResolvedValue(appWithBinding())
    hoisted.listAllImportedIssues.mockResolvedValue([])

    const out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimensions: ['requirement', 'defect'],
    })
    expect(hoisted.getCandidateCoverage).not.toHaveBeenCalled()
    expect(hoisted.listIssueLinkedCandidates).not.toHaveBeenCalled()
    expect(out.requirement.total).toBe(0)
    expect(out.defect.total).toBe(0)
  })

  it('returns empty results for every dimension when there is no binding', async () => {
    hoisted.findApp.mockResolvedValue({ issueSource: undefined })

    const out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE,
      applicationId: APP,
      variantId: VARIANT,
      dimensions: ['requirement', 'defect'],
    })
    expect(hoisted.listAllImportedIssues).not.toHaveBeenCalled()
    expect(out.requirement.total).toBe(0)
    expect(out.defect.total).toBe(0)
  })
})

// ── Document parts as units ───────────────────────────────────────────

/** A reference document with `n` parts (`<id>-p1`..`<id>-pn`). */
/** A document whose parts a person has confirmed, so they count; pass
 * `partsConfirmedAt: undefined` in `kindFields` for one awaiting review. */
function docWithParts(id: string, n: number, kindFields: Record<string, unknown>) {
  return {
    id,
    filename: `${id}.docx`,
    partsConfirmedAt: new Date('2026-10-01T00:00:00Z'),
    ...kindFields,
    parts: Array.from({ length: n }, (_, i) => ({
      id: `${id}-p${i + 1}`,
      title: `Part ${i + 1}`,
    })) as Array<{ id: string; title: string; missingFromSourceAt?: Date; excluded?: boolean }>,
  }
}

function partLinked(candidateTestId: string, referenceDocId: string, sourcePartId: string) {
  return { candidateTestId, referenceDocId, sourcePartId }
}

describe('document parts count toward the matching dimension', () => {
  /** 8 parts; parts 1-4 each have a ready idea, part 5 has a failing
   * scripted idea and a proposed one, the rest have none. */
  function eightPartFixture(kindFields: Record<string, unknown>) {
    hoisted.findApp.mockResolvedValue({ issueSource: undefined, referenceDocs: [docWithParts('spec', 8, kindFields)] })
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([
      { id: 'c1', state: 'passing', status: 'ready' },
      { id: 'c2', state: 'passing', status: 'ready' },
      { id: 'c3', state: 'passing', status: 'ready' },
      { id: 'c4', state: 'passing', status: 'ready' },
      { id: 'c5', state: 'failing', status: 'scripted' },
      { id: 'c6', state: 'no-test', status: 'proposed' },
    ]))
    hoisted.listPartLinkedCandidates.mockResolvedValue([
      partLinked('c1', 'spec', 'spec-p1'),
      partLinked('c2', 'spec', 'spec-p2'),
      partLinked('c3', 'spec', 'spec-p3'),
      partLinked('c4', 'spec', 'spec-p4'),
      partLinked('c5', 'spec', 'spec-p5'),
      partLinked('c6', 'spec', 'spec-p5'),
    ])
  }

  it('a Requirements document with 8 parts, 4 with a ready idea, is 4 of 8 covered', async () => {
    eightPartFixture({ kind: 'requirements' })
    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.total).toBe(8)
    expect(r.coveredCount).toBe(4)
    expect(r.coveredPct).toBe(50)
    const p5 = r.byIssue.find(row => row.source === 'document' && row.partId === 'spec-p5')
    expect(p5).toMatchObject({
      source: 'document', documentId: 'spec', documentFilename: 'spec.docx', partTitle: 'Part 5',
      state: 'failing', ideaCount: 2, scriptedCount: 1, hasFailingTest: true,
    })
  })

  it('the same document marked Reference adds nothing to either dimension', async () => {
    eightPartFixture({ kind: 'reference' })
    const out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimensions: ['requirement', 'defect'],
    })
    expect(out.requirement.total).toBe(0)
    expect(out.defect.total).toBe(0)
    expect(hoisted.getCandidateCoverage).not.toHaveBeenCalled()
  })

  it('a Defects document counts toward defects only', async () => {
    eightPartFixture({ kind: 'defects' })
    const out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimensions: ['requirement', 'defect'],
    })
    expect(out.defect.total).toBe(8)
    expect(out.defect.coveredCount).toBe(4)
    expect(out.requirement.total).toBe(0)
  })

  it('follows the kind rule: the suggestion counts until the user chooses, then the choice wins', async () => {
    eightPartFixture({ suggestedKind: 'defects' })
    let out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimensions: ['requirement', 'defect'],
    })
    expect(out.defect.total).toBe(8)
    expect(out.requirement.total).toBe(0)

    eightPartFixture({ suggestedKind: 'defects', kind: 'requirements' })
    out = await getIssueCoverageForDimensions({
      workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimensions: ['requirement', 'defect'],
    })
    expect(out.requirement.total).toBe(8)
    expect(out.defect.total).toBe(0)
  })

  it('mixes Jira stories and document parts in one list, each naming its source', async () => {
    hoisted.findApp.mockResolvedValue({
      ...appWithBinding(),
      referenceDocs: [docWithParts('spec', 1, { kind: 'requirements' })],
    })
    hoisted.listAllImportedIssues.mockResolvedValue([imported('OTS-1', 'OTS-1', 'Login')])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([{ id: 'c1', state: 'passing', status: 'ready' }]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c1', 'OTS-1')])

    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.total).toBe(2)
    expect(r.byIssue).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'issue', externalId: 'OTS-1', connectionId: CONNECTION, provider: 'jira', state: 'covered', scriptedCount: 1 }),
      expect.objectContaining({ source: 'document', partId: 'spec-p1', displayKey: 'spec.docx', state: 'no-test', ideaCount: 0 }),
    ]))
  })

  it('a part kept only as no longer in the document never counts', async () => {
    const doc = docWithParts('spec', 2, { kind: 'requirements' })
    doc.parts[1] = { ...doc.parts[1]!, missingFromSourceAt: new Date('2026-10-12T00:00:00Z') }
    hoisted.findApp.mockResolvedValue({ issueSource: undefined, referenceDocs: [doc] })
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([{ id: 'c1', state: 'passing', status: 'ready' }]))
    hoisted.listPartLinkedCandidates.mockResolvedValue([partLinked('c1', 'spec', 'spec-p2')])

    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.total).toBe(1)
    expect(r.coveredCount).toBe(0)
    expect(r.byIssue.find(row => row.source === 'document' && row.partId === 'spec-p2')).toBeUndefined()
  })

  it('a document whose parts nobody confirmed counts nowhere, and is reported as waiting', async () => {
    hoisted.findApp.mockResolvedValue({
      issueSource: undefined,
      referenceDocs: [
        docWithParts('spec', 3, { kind: 'requirements', partsConfirmedAt: undefined }),
        docWithParts('done', 2, { kind: 'requirements' }),
      ],
    })
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([]))
    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.total).toBe(2)
    expect(r.documentsAwaitingReview).toBe(1)
  })

  it('an unticked part never counts', async () => {
    const doc = docWithParts('spec', 3, { kind: 'requirements' })
    doc.parts[2] = { ...doc.parts[2]!, excluded: true }
    hoisted.findApp.mockResolvedValue({ issueSource: undefined, referenceDocs: [doc] })
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([]))
    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.total).toBe(2)
    expect(r.documentsAwaitingReview).toBe(0)
  })

  it('an idea pointing at a part id under another document does not count there', async () => {
    hoisted.findApp.mockResolvedValue({
      issueSource: undefined,
      referenceDocs: [docWithParts('a', 1, { kind: 'requirements' })],
    })
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([{ id: 'c1', state: 'passing', status: 'ready' }]))
    hoisted.listPartLinkedCandidates.mockResolvedValue([partLinked('c1', 'b', 'a-p1')])
    const r = await getIssueCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT, dimension: 'requirement' })
    expect(r.coveredCount).toBe(0)
  })
})

// ── The unfiltered unit-state read and today's membership rule ────────

describe('getCoverageUnitStates (what a run saves)', () => {
  it('returns every unit unfiltered: Reference parts and unmapped issues included, each with its state', async () => {
    hoisted.findApp.mockResolvedValue({
      ...appWithBinding(),
      referenceDocs: [
        docWithParts('guide', 2, { kind: 'reference' }),
        docWithParts('spec', 1, { kind: 'requirements' }),
      ],
    })
    hoisted.listAllImportedIssues.mockResolvedValue([
      imported('OTS-1', 'OTS-1', undefined, '10001'),
      imported('OTS-7', 'OTS-7', undefined, '99999'), // unmapped
    ])
    hoisted.getCandidateCoverage.mockResolvedValue(coverage([
      { id: 'c1', state: 'passing', status: 'ready' },
      { id: 'c2', state: 'failing', status: 'scripted' },
    ]))
    hoisted.listIssueLinkedCandidates.mockResolvedValue([linked('c2', 'OTS-7')])
    hoisted.listPartLinkedCandidates.mockResolvedValue([partLinked('c1', 'guide', 'guide-p2')])

    const read = await getCoverageUnitStates({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT })
    const byId = Object.fromEntries(read.units.map(u => [u.unitId, u]))
    expect(Object.keys(byId).sort()).toEqual(['OTS-1', 'OTS-7', 'guide-p1', 'guide-p2', 'spec-p1'])
    expect(byId['guide-p2']).toMatchObject({ unitKind: 'part', documentId: 'guide', state: 'covered' })
    expect(byId['OTS-7']).toMatchObject({
      unitKind: 'issue', connectionId: CONNECTION, issueTypeId: '99999', state: 'failing',
    })
    // The same read decides membership today: only the spec part and the
    // mapped story are requirements.
    const req = read.units.filter(u => read.membership(u, 'requirement')).map(u => u.unitId).sort()
    expect(req).toEqual(['OTS-1', 'spec-p1'])
  })

  it('a missing app has no units', async () => {
    hoisted.findApp.mockResolvedValue(null)
    const read = await getCoverageUnitStates({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT })
    expect(read.units).toEqual([])
    expect(hoisted.getCandidateCoverage).not.toHaveBeenCalled()
  })
})

describe('coverageMembership (today’s settings)', () => {
  const doc = docWithParts('spec', 2, { kind: 'requirements' })
  doc.parts[1] = { ...doc.parts[1]!, missingFromSourceAt: new Date('2026-10-01T00:00:00Z') }
  const isIn = coverageMembership({
    referenceDocs: [doc, docWithParts('bugs', 1, { suggestedKind: 'defects' })],
    issueSource: appWithBinding().issueSource,
  } as never)

  it('counts a part of a confirmed document of the matching kind, but not one kept as no longer in the document', () => {
    expect(isIn({ unitKind: 'part', unitId: 'spec-p1', documentId: 'spec' }, 'requirement')).toBe(true)
    expect(isIn({ unitKind: 'part', unitId: 'spec-p2', documentId: 'spec' }, 'requirement')).toBe(false)
    expect(isIn({ unitKind: 'part', unitId: 'spec-p1', documentId: 'spec' }, 'defect')).toBe(false)
    expect(isIn({ unitKind: 'part', unitId: 'bugs-p1', documentId: 'bugs' }, 'defect')).toBe(true)
  })

  it('drops a removed part and every part of a deleted document', () => {
    expect(isIn({ unitKind: 'part', unitId: 'spec-p9', documentId: 'spec' }, 'requirement')).toBe(false)
    expect(isIn({ unitKind: 'part', unitId: 'gone-p1', documentId: 'gone' }, 'requirement')).toBe(false)
  })

  it('counts an issue only from the current connection and only when its type is mapped', () => {
    expect(isIn({ unitKind: 'issue', unitId: 'OTS-1', connectionId: CONNECTION, issueTypeId: '10001', issueLabelIds: [] }, 'requirement')).toBe(true)
    expect(isIn({ unitKind: 'issue', unitId: 'OTS-1', connectionId: 'conn-old', issueTypeId: '10001', issueLabelIds: [] }, 'requirement')).toBe(false)
    expect(isIn({ unitKind: 'issue', unitId: 'OTS-2', connectionId: CONNECTION, issueTypeId: '10004', issueLabelIds: [] }, 'defect')).toBe(true)
    expect(isIn({ unitKind: 'issue', unitId: 'OTS-3', connectionId: CONNECTION, issueTypeId: '99999', issueLabelIds: [] }, 'requirement')).toBe(false)
  })

  it('counts no issue when the app has no tracker connected', () => {
    const none = coverageMembership({ referenceDocs: [], issueSource: undefined } as never)
    expect(none({ unitKind: 'issue', unitId: 'OTS-1', connectionId: CONNECTION, issueTypeId: '10001', issueLabelIds: [] }, 'requirement')).toBe(false)
  })
})
