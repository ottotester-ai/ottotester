/**
 * Coverage for one variant: the one entry point every coverage number on
 * screen reads.
 *
 * It returns requirement coverage, defect coverage and the proposed-test
 * totals together, worked out from a single read of the proposed tests'
 * state. The dashboard cards, their gap lists and the Proposed tab's
 * coverage bar all read this through one route, so two screens can never
 * show numbers from two different reads. There used to be three routes
 * (proposed-test coverage, issue coverage per dimension, and the Proposed
 * tab's status) with three caches; this replaces the first two and the
 * status route's coverage figures.
 *
 * It composes the existing calculations and adds no rule of its own:
 * `getCandidateCoverage` decides each proposed test's status, and
 * `getIssueCoverageForDimensions` groups those into requirements and
 * defects. Nothing is saved: every call works the numbers out fresh, so
 * they cannot go stale.
 *
 * Pure data: no auth, no side effects. The route checks workspace,
 * application and variant before calling in.
 */
import { getCandidateCoverage } from './candidateCoverage.js'
import { getIssueCoverageForDimensions, type IssueCoverageResult } from './issueCoverage.js'

/** The proposed-test totals for one variant. Percentages are integers
 * 0-100, already rounded, and 0 when there are no proposed tests. */
export interface ProposedTestTotals {
  /** Active proposed tests for the app. */
  total: number
  /** Of those, the ones with a script in this variant (scripted or ready). */
  scripted: number
  /** Of those, the ones whose script last passed. */
  passing: number
  scriptedPct: number
  passingPct: number
}

/** Every coverage number for one variant. */
export interface VariantCoverage {
  applicationId: string
  variantId: string
  requirements: IssueCoverageResult
  defects: IssueCoverageResult
  proposedTests: ProposedTestTotals
}

/** Work out every coverage number for one (workspace, app, variant) from
 * one read of the proposed tests' state. */
export async function getVariantCoverage(input: {
  workspaceId: string
  applicationId: string
  variantId: string
}): Promise<VariantCoverage> {
  const { applicationId, variantId } = input
  const candidateCoverage = await getCandidateCoverage(input)
  const issues = await getIssueCoverageForDimensions({
    ...input,
    dimensions: ['requirement', 'defect'],
    candidateCoverage,
  })
  return {
    applicationId,
    variantId,
    requirements: issues.requirement,
    defects: issues.defect,
    proposedTests: {
      total: candidateCoverage.totalActiveCandidates,
      scripted: candidateCoverage.authoredCount,
      passing: candidateCoverage.passingCount,
      scriptedPct: candidateCoverage.authoredPct,
      passingPct: candidateCoverage.passingPct,
    },
  }
}
