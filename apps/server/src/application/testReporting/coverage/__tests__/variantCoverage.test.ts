/**
 * Tests for `getVariantCoverage`, the one entry point every coverage
 * number on screen reads.
 *
 * The proposed-test calculation is mocked; the requirement and defect
 * rollup runs for real on top of it, so these tests check that the two
 * are composed from ONE read and that the totals are passed through
 * unchanged. Their own rules are tested beside this file.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  findApp: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  getCandidateCoverage: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  listPartLinkedCandidates: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  const { effectiveDocumentKind } = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    findOneByIdInWorkspace: (...a: unknown[]) => hoisted.findApp(...a),
    effectiveDocumentKind,
  }
})
vi.mock('@server/domain/candidateTests/index.js', () => ({
  listIssueLinkedCandidates: vi.fn().mockResolvedValue([]),
  listPartLinkedCandidates: (...a: unknown[]) => hoisted.listPartLinkedCandidates(...a),
}))
vi.mock('@server/domain/candidateTests/externalIssueProposalOutboxRepository.js', () => ({
  listAllImportedIssues: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/application/testReporting/coverage/candidateCoverage.js', () => ({
  getCandidateCoverage: (...a: unknown[]) => hoisted.getCandidateCoverage(...a),
}))

import { getVariantCoverage } from '@server/application/testReporting/coverage/index.js'

const INPUT = { workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'var-1' }

function doc(id: string, kind: string, parts: number) {
  return {
    id,
    filename: `${id}.docx`,
    kind,
    partsConfirmedAt: new Date('2026-10-01T00:00:00Z'),
    parts: Array.from({ length: parts }, (_, i) => ({ id: `${id}-p${i + 1}`, title: `Part ${i + 1}` })),
  }
}

beforeEach(() => {
  hoisted.findApp.mockReset()
  hoisted.getCandidateCoverage.mockReset()
  hoisted.listPartLinkedCandidates.mockReset()

  // Two requirement parts and one defect part. The first requirement part
  // has a passing proposed test; the defect part has a scripted one.
  hoisted.findApp.mockResolvedValue({
    issueSource: undefined,
    referenceDocs: [doc('spec', 'requirements', 2), doc('bugs', 'defects', 1)],
  })
  hoisted.listPartLinkedCandidates.mockResolvedValue([
    { candidateTestId: 'c1', referenceDocId: 'spec', sourcePartId: 'spec-p1' },
    { candidateTestId: 'c2', referenceDocId: 'bugs', sourcePartId: 'bugs-p1' },
  ])
  hoisted.getCandidateCoverage.mockResolvedValue({
    totalActiveCandidates: 3,
    authoredCount: 2,
    passingCount: 1,
    authoredPct: 67,
    passingPct: 33,
    byCandidate: [
      { candidateTestId: 'c1', status: 'ready', state: 'passing' },
      { candidateTestId: 'c2', status: 'scripted', state: 'authored' },
      { candidateTestId: 'c3', status: 'proposed', state: 'no-test' },
    ],
  })
})

describe('getVariantCoverage', () => {
  it('works every number out from one read of the proposed tests', async () => {
    await getVariantCoverage(INPUT)
    expect(hoisted.getCandidateCoverage).toHaveBeenCalledTimes(1)
    expect(hoisted.getCandidateCoverage).toHaveBeenCalledWith(INPUT)
  })

  it('returns requirement and defect coverage from that read', async () => {
    const r = await getVariantCoverage(INPUT)
    expect(r.requirements).toMatchObject({ dimension: 'requirement', total: 2, coveredCount: 1, coveredPct: 50 })
    expect(r.defects).toMatchObject({ dimension: 'defect', total: 1, coveredCount: 0 })
    // The defect part's proposed test is scripted but not passing.
    expect(r.defects.byIssue[0]).toMatchObject({ state: 'failing', scriptedCount: 1 })
  })

  it('passes the proposed-test totals through unchanged', async () => {
    const r = await getVariantCoverage(INPUT)
    expect(r).toMatchObject({ applicationId: 'app-1', variantId: 'var-1' })
    expect(r.proposedTests).toEqual({ total: 3, scripted: 2, passing: 1, scriptedPct: 67, passingPct: 33 })
  })

  it('counts a requirement part with no proposed test as uncovered', async () => {
    const r = await getVariantCoverage(INPUT)
    const empty = r.requirements.byIssue.find(row => row.source === 'document' && row.partId === 'spec-p2')
    expect(empty).toMatchObject({ state: 'no-test', ideaCount: 0 })
  })
})
