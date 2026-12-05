/**
 * Test Coverage for one (workspace, application, variant): the one
 * calculation every coverage number on screen reads.
 *
 * The Proposed tab's bar, badge, row statuses and summary line, the
 * dashboard Test Coverage card and its trend, and requirement and defect
 * coverage all come from here. There used to be two calculations (this
 * one and an inline one in the scripted-status route) that meant
 * different things by "covered" and "passing", so the numbers on one
 * screen disagreed. Keeping a single source is the point of this module.
 *
 * The rule, per active suggestion, looking only at its linked tests in
 * this variant and ignoring sign-in helpers:
 *
 *   - proposed — no linked test
 *   - planned  — a linked test, but none has a script that still exists
 *   - scripted — at least one linked script exists, none is passing
 *   - ready    — at least one linked script's stored health is passing
 *
 * Coverage = (scripted + ready) / active suggestions.
 * Passing  = ready / active suggestions.
 *
 * Passing reads the linked script's stored health, never a search of
 * runs by test name, so two tests with the same name cannot credit each
 * other here. (Health is still written upstream by matching results to
 * tests by name; that is a separate concern.)
 *
 * Why an app-wide denominator with variant-scoped numerators?
 * Suggestions have no `variantId` (one set per app), so every variant
 * measures against the same list. Archived suggestions are not counted
 * at all, and neither are their tests; restoring one brings both back.
 *
 * Pure data: no auth, no side effects. The HTTP routes gate tenancy
 * before calling in. Reads go through the owning repositories only.
 */
import { listActiveForApp } from '@server/domain/candidateTests/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'

/** A suggestion's status in one variant. The maturity ladder the row
 * badges, the Status filter and the summary line use. */
export type CandidateCoverageStatus = 'proposed' | 'planned' | 'scripted' | 'ready'

/** The coarser state requirement and defect coverage roll up. Derived
 * from the linked scripts' health, in this order: any passing →
 * `passing`; else any failing → `failing`; else any script → `authored`;
 * else `no-test`. A known failure is never hidden behind a newer script
 * whose health is unknown. */
export type CandidateCoverageState = 'no-test' | 'authored' | 'passing' | 'failing'

/** One linked test of a suggestion in this variant, for the detail
 * panel's "Scripted as" card. `testScriptId` and `healthStatus` are
 * absent when the test has no script, or its script no longer exists. */
export interface CandidateCoverageLink {
  testCaseId: string
  testCaseName: string
  testScriptId?: string
  healthStatus?: string
}

/** One suggestion's coverage in this variant. */
export interface CandidateCoverageRow {
  candidateTestId: string
  name: string
  source: 'proposed' | 'user-created'
  status: CandidateCoverageStatus
  state: CandidateCoverageState
  /** The most recently updated linked test, when there is one. */
  testCaseId?: string
  /** Every linked test (sign-in helpers excluded), passing ones first,
   * then by name. Empty for a proposed suggestion. */
  links: CandidateCoverageLink[]
}

/** The count of suggestions in each status. `total` is the number of
 * active suggestions, so the four always add up to it. */
export interface CandidateCoverageSummary {
  total: number
  proposed: number
  planned: number
  scripted: number
  ready: number
}

/** What the coverage routes return and every surface reads.
 * Percentages are integers 0-100, already rounded. */
export interface CandidateCoverageResult {
  applicationId: string
  variantId: string
  totalActiveCandidates: number
  /** Covered suggestions: scripted + ready. The `authored` name is the
   * code identifier the snapshot collection already stores; what it
   * counts changed with snapshot schema version 2. */
  authoredCount: number
  /** Ready suggestions. */
  passingCount: number
  authoredPct: number
  passingPct: number
  summary: CandidateCoverageSummary
  /** Tests in this variant (sign-in helpers excluded) that count toward
   * no active suggestion: unlinked, linked to a suggestion that no
   * longer exists, or linked to an archived one. The list behind the
   * summary line's count and its "Show them" filter, so the two match. */
  uncountedTestIds: string[]
  byCandidate: CandidateCoverageRow[]
}

/** Health value that makes a script count as passing. */
const PASSING = 'passing'
/** Health value that makes a script count as failing. */
const FAILING = 'failing'

/** Map a status and the linked scripts' health to the coarse state.
 * Exported for the unit tests. */
export function stateFrom(
  status: CandidateCoverageStatus,
  healths: ReadonlyArray<string | undefined>,
): CandidateCoverageState {
  if (status === 'ready') return 'passing'
  if (status === 'scripted') return healths.some(h => h === FAILING) ? 'failing' : 'authored'
  return 'no-test'
}

/** Compute Test Coverage for one (workspaceId, applicationId, variantId).
 *
 * Tenancy is enforced inside every repository read: a mismatched
 * workspace returns no rows, not someone else's data. The caller must
 * still gate on membership and permission. */
export async function getCandidateCoverage(input: {
  workspaceId: string
  applicationId: string
  variantId: string
}): Promise<CandidateCoverageResult> {
  const { workspaceId, applicationId, variantId } = input

  // 1) The denominator: every active suggestion under this app.
  const candidates = await listActiveForApp(workspaceId, applicationId)
  const candidateIds = candidates.map(c => c._id)

  // 2) Linked tests in THIS variant, and the tests that count toward
  //    nothing. Sign-in helpers are dropped from the linked set here:
  //    they set up a session, they do not check a requirement.
  const [linkedRows, uncountedTestIds] = await Promise.all([
    testCaseRepo.listByCandidateIds(workspaceId, applicationId, variantId, candidateIds),
    testCaseRepo.listUncountedTestIds(workspaceId, applicationId, variantId, candidateIds),
  ])
  const linkedTests = linkedRows.filter(tc => tc.type !== 'fixture')

  // 3) Which linked scripts still exist, and their stored health. A test
  //    can point at a script that was deleted; that test has no script.
  const scriptIds = Array.from(new Set(
    linkedTests
      .map(tc => tc.testScriptId)
      .filter((s): s is string => typeof s === 'string' && s.length > 0),
  ))
  const scripts = scriptIds.length === 0 ? [] : await testScriptRepo.findByIds(scriptIds)
  const healthByScriptId = new Map<string, string | undefined>()
  for (const s of scripts) healthByScriptId.set(String(s._id), s.healthStatus)

  const testsByCandidate = new Map<string, typeof linkedTests>()
  for (const tc of linkedTests) {
    const list = testsByCandidate.get(tc.candidateTestId)
    if (list) list.push(tc)
    else testsByCandidate.set(tc.candidateTestId, [tc])
  }

  // 4) One status per suggestion.
  const summary: CandidateCoverageSummary = {
    total: candidates.length, proposed: 0, planned: 0, scripted: 0, ready: 0,
  }
  const byCandidate: CandidateCoverageRow[] = candidates.map(c => {
    const tests = testsByCandidate.get(c._id) ?? []
    const links: CandidateCoverageLink[] = tests.map(tc => {
      const exists = tc.testScriptId !== undefined && healthByScriptId.has(tc.testScriptId)
      return {
        testCaseId: tc._id,
        testCaseName: tc.testName,
        ...(exists ? {
          testScriptId: tc.testScriptId,
          healthStatus: healthByScriptId.get(tc.testScriptId!),
        } : {}),
      }
    })
    links.sort((a, b) => {
      const ap = a.healthStatus === PASSING ? 0 : 1
      const bp = b.healthStatus === PASSING ? 0 : 1
      return ap !== bp ? ap - bp : a.testCaseName.localeCompare(b.testCaseName)
    })

    const scripted = links.filter(l => l.testScriptId !== undefined)
    const status: CandidateCoverageStatus =
      tests.length === 0 ? 'proposed'
        : scripted.some(l => l.healthStatus === PASSING) ? 'ready'
          : scripted.length > 0 ? 'scripted'
            : 'planned'
    summary[status]++

    let latest: (typeof tests)[number] | undefined
    for (const tc of tests) if (!latest || tc.updatedAt > latest.updatedAt) latest = tc

    return {
      candidateTestId: c._id,
      name: c.name,
      source: c.source,
      status,
      state: stateFrom(status, scripted.map(l => l.healthStatus)),
      ...(latest ? { testCaseId: latest._id } : {}),
      links,
    }
  })

  // 5) Stable ordering: failing first, then the gaps, then the covered.
  const STATE_ORDER: Record<CandidateCoverageState, number> = {
    failing: 0,
    'no-test': 1,
    authored: 2,
    passing: 3,
  }
  byCandidate.sort((a, b) => {
    const so = STATE_ORDER[a.state] - STATE_ORDER[b.state]
    return so !== 0 ? so : a.name.localeCompare(b.name)
  })

  // 6) Headline counts. Integer percentages with a zero-denominator
  //    guard, so the response is never NaN.
  const totalActiveCandidates = candidates.length
  const authoredCount = summary.scripted + summary.ready
  const passingCount = summary.ready
  const pct = (n: number) =>
    totalActiveCandidates === 0 ? 0 : Math.round((n / totalActiveCandidates) * 100)

  return {
    applicationId,
    variantId,
    totalActiveCandidates,
    authoredCount,
    passingCount,
    authoredPct: pct(authoredCount),
    passingPct: pct(passingCount),
    summary,
    uncountedTestIds,
    byCandidate,
  }
}
