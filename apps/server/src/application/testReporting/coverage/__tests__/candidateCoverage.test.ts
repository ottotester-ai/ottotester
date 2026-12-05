/**
 * Tests for the one Test Coverage calculation.
 *
 * Pure-data tests: every repository read is mocked at module load. The
 * repository queries themselves (the `$nin` that finds uncounted tests,
 * the variant scope) run against real Mongo in
 * `domain/candidateTests/__tests__/addAsSuggestion.integration.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  listActiveForApp: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  listByCandidateIds: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  listUncountedTestIds: vi.fn<(...args: unknown[]) => Promise<string[]>>(),
  findScriptsByIds: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
}))

vi.mock('@server/domain/candidateTests/index.js', () => ({
  listActiveForApp: (...args: unknown[]) => hoisted.listActiveForApp(...args),
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    listByCandidateIds: (...args: unknown[]) => hoisted.listByCandidateIds(...args),
    listUncountedTestIds: (...args: unknown[]) => hoisted.listUncountedTestIds(...args),
  },
}))

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByIds: (...args: unknown[]) => hoisted.findScriptsByIds(...args),
}))

import { getCandidateCoverage } from '@server/application/testReporting/coverage/candidateCoverage.js'

// ── Fixtures ──────────────────────────────────────────────────────────

function candidate(id: string, name: string, source: 'proposed' | 'user-created' = 'proposed') {
  return { _id: id, name, source }
}

function linked(opts: {
  id: string
  candidateTestId: string
  name?: string
  scriptId?: string
  type?: 'test' | 'fixture'
  updatedAt?: Date
}) {
  return {
    _id: opts.id,
    candidateTestId: opts.candidateTestId,
    testName: opts.name ?? opts.id,
    testScriptId: opts.scriptId,
    type: opts.type ?? 'test',
    updatedAt: opts.updatedAt ?? new Date('2026-01-01'),
  }
}

function script(id: string, healthStatus?: string) {
  return { _id: id, healthStatus }
}

const WORKSPACE = 'ws-1'
const APP = 'app-1'
const VARIANT = 'var-1'
const run = () => getCandidateCoverage({ workspaceId: WORKSPACE, applicationId: APP, variantId: VARIANT })

beforeEach(() => {
  hoisted.listActiveForApp.mockReset().mockResolvedValue([])
  hoisted.listByCandidateIds.mockReset().mockResolvedValue([])
  hoisted.listUncountedTestIds.mockReset().mockResolvedValue([])
  hoisted.findScriptsByIds.mockReset().mockResolvedValue([])
})

// ── The four statuses ─────────────────────────────────────────────────

describe('getCandidateCoverage: one status per suggestion', () => {
  it('counts coverage as scripted + ready and passing as ready only', async () => {
    hoisted.listActiveForApp.mockResolvedValue([
      candidate('c-prop', 'Proposed one'),
      candidate('c-plan', 'Planned one'),
      candidate('c-scr', 'Scripted one'),
      candidate('c-ready', 'Ready one'),
    ])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't-plan', candidateTestId: 'c-plan' }),
      linked({ id: 't-scr', candidateTestId: 'c-scr', scriptId: 's-scr' }),
      linked({ id: 't-ready', candidateTestId: 'c-ready', scriptId: 's-ready' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([script('s-scr', 'unknown'), script('s-ready', 'passing')])

    const r = await run()
    const status = Object.fromEntries(r.byCandidate.map(b => [b.candidateTestId, b.status]))
    expect(status).toEqual({ 'c-prop': 'proposed', 'c-plan': 'planned', 'c-scr': 'scripted', 'c-ready': 'ready' })
    expect(r.summary).toEqual({ total: 4, proposed: 1, planned: 1, scripted: 1, ready: 1 })
    // Requirement and defect coverage roll up `state`; an issue counts as
    // covered on `passing`, which only a ready suggestion has.
    const state = Object.fromEntries(r.byCandidate.map(b => [b.candidateTestId, b.state]))
    expect(state).toEqual({ 'c-prop': 'no-test', 'c-plan': 'no-test', 'c-scr': 'authored', 'c-ready': 'passing' })
    expect(r.authoredCount).toBe(2)
    expect(r.passingCount).toBe(1)
    expect(r.authoredPct).toBe(50)
    expect(r.passingPct).toBe(25)
  })

  it('a test whose script was deleted makes its suggestion planned, not scripted', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't1', candidateTestId: 'c1', scriptId: 's-gone' }),
    ])
    // The script lookup finds nothing: the id points at a deleted script.
    hoisted.findScriptsByIds.mockResolvedValue([])

    const r = await run()
    expect(r.byCandidate[0].status).toBe('planned')
    expect(r.byCandidate[0].state).toBe('no-test')
    expect(r.byCandidate[0].links[0].testScriptId).toBeUndefined()
    expect(r.authoredCount).toBe(0)
  })

  it('a sign-in helper linked to a suggestion does not change its status', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 'helper', candidateTestId: 'c1', scriptId: 's-helper', type: 'fixture' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([script('s-helper', 'passing')])

    const r = await run()
    expect(r.byCandidate[0].status).toBe('proposed')
    expect(r.byCandidate[0].links).toEqual([])
    expect(r.passingCount).toBe(0)
  })

  it('a failing script and a newer unknown one: state failing, status scripted', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    // The failing script sits between two unknown ones in every order the
    // calculation could read them, so only "any failing" gives `failing`.
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't-a', name: 'A', candidateTestId: 'c1', scriptId: 's-a', updatedAt: new Date('2026-01-01') }),
      linked({ id: 't-old', name: 'B', candidateTestId: 'c1', scriptId: 's-fail', updatedAt: new Date('2026-02-01') }),
      linked({ id: 't-new', name: 'C', candidateTestId: 'c1', scriptId: 's-new', updatedAt: new Date('2026-03-01') }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([
      script('s-a', 'unknown'), script('s-fail', 'failing'), script('s-new', 'unknown'),
    ])

    const r = await run()
    expect(r.byCandidate[0].status).toBe('scripted')
    expect(r.byCandidate[0].state).toBe('failing')
    expect(r.byCandidate[0].testCaseId).toBe('t-new')
  })

  it('any passing script makes the suggestion ready, and its link is listed first', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't-a', name: 'Alpha', candidateTestId: 'c1', scriptId: 's-fail' }),
      linked({ id: 't-z', name: 'Zulu', candidateTestId: 'c1', scriptId: 's-pass' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([script('s-fail', 'failing'), script('s-pass', 'passing')])

    const r = await run()
    expect(r.byCandidate[0].status).toBe('ready')
    expect(r.byCandidate[0].state).toBe('passing')
    expect(r.byCandidate[0].links.map(l => l.testCaseName)).toEqual(['Zulu', 'Alpha'])
  })

  it('a scripted suggestion whose scripts are blocked or unknown is authored, not failing', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't1', candidateTestId: 'c1', scriptId: 's1' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([script('s1', 'blocked')])

    const r = await run()
    expect(r.byCandidate[0].state).toBe('authored')
  })
})

// ── Uncounted tests ───────────────────────────────────────────────────

describe('getCandidateCoverage: tests that count toward no suggestion', () => {
  it('asks for uncounted tests against exactly the active suggestions it counts', async () => {
    // An archived suggestion is not in the active list, so a test linked to
    // it is uncounted by construction: the repository excludes only these ids.
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A'), candidate('c2', 'B')])
    hoisted.listUncountedTestIds.mockResolvedValue(['t-unlinked', 't-archived-link'])

    const r = await run()
    expect(hoisted.listUncountedTestIds).toHaveBeenCalledWith(WORKSPACE, APP, VARIANT, ['c1', 'c2'])
    expect(r.uncountedTestIds).toEqual(['t-unlinked', 't-archived-link'])
  })

  it('still reports uncounted tests when there are no suggestions at all', async () => {
    hoisted.listUncountedTestIds.mockResolvedValue(['t1', 't2'])

    const r = await run()
    expect(r.totalActiveCandidates).toBe(0)
    expect(r.authoredPct).toBe(0)
    expect(r.uncountedTestIds).toEqual(['t1', 't2'])
    expect(hoisted.listUncountedTestIds).toHaveBeenCalledWith(WORKSPACE, APP, VARIANT, [])
  })
})

// ── Scope, shape, ordering ────────────────────────────────────────────

describe('getCandidateCoverage: scope and shape', () => {
  it('reads tests in this variant and workspace only', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    await getCandidateCoverage({ workspaceId: 'ws-OTHER', applicationId: APP, variantId: VARIANT })
    expect(hoisted.listActiveForApp).toHaveBeenCalledWith('ws-OTHER', APP)
    expect(hoisted.listByCandidateIds).toHaveBeenCalledWith('ws-OTHER', APP, VARIANT, ['c1'])
  })

  it('does not look up scripts when no linked test has one', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A')])
    hoisted.listByCandidateIds.mockResolvedValue([linked({ id: 't1', candidateTestId: 'c1' })])
    await run()
    expect(hoisted.findScriptsByIds).not.toHaveBeenCalled()
  })

  it('percentages are integers and never NaN', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A'), candidate('c2', 'B'), candidate('c3', 'C')])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't1', candidateTestId: 'c1', scriptId: 's1' }),
      linked({ id: 't2', candidateTestId: 'c2', scriptId: 's2' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([script('s1', 'passing'), script('s2', 'unknown')])
    const r = await run()
    expect(r.authoredPct).toBe(67)
    expect(r.passingPct).toBe(33)
  })

  it('orders failing first, then gaps, then scripted, then passing; by name within', async () => {
    hoisted.listActiveForApp.mockResolvedValue([
      candidate('c1', 'Charlie'),
      candidate('c2', 'Alpha'),
      candidate('c3', 'Bravo'),
      candidate('c4', 'Delta'),
    ])
    hoisted.listByCandidateIds.mockResolvedValue([
      linked({ id: 't-alpha', candidateTestId: 'c2', scriptId: 's-pass' }),
      linked({ id: 't-bravo', candidateTestId: 'c3', scriptId: 's-fail' }),
      linked({ id: 't-charlie', candidateTestId: 'c1', scriptId: 's-unknown' }),
    ])
    hoisted.findScriptsByIds.mockResolvedValue([
      script('s-pass', 'passing'),
      script('s-fail', 'failing'),
      script('s-unknown', 'unknown'),
    ])
    const r = await run()
    expect(r.byCandidate.map(b => b.name)).toEqual(['Bravo', 'Delta', 'Charlie', 'Alpha'])
  })

  it('carries the suggestion source through', async () => {
    hoisted.listActiveForApp.mockResolvedValue([candidate('c1', 'A', 'user-created')])
    const r = await run()
    expect(r.byCandidate[0].source).toBe('user-created')
  })
})
