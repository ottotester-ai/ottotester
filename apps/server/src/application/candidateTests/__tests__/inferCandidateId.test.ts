/**
 * Per-run TestCase → CandidateTest attribution helpers.
 *
 * Pins the heuristic the planner uses to stamp `candidateTestId` on
 * each TestCase it persists (the historical backfill applies the same
 * rules):
 *
 *   - `loadRetrievalNameMapForRun(runId)` → name → candidateId Map
 *     - one Mongo round-trip, best-effort (returns empty Map on error)
 *     - merges duplicates: first insertion wins, never overwrites
 *     - returns empty when runId is undefined (the eval-harness path
 *       that records retrievals outside a real TestRun)
 *   - `inferCandidateId(name, nameMap)` → candidate id | undefined
 *     - exact (case-insensitive, trimmed) match only — conservative
 *       on purpose to keep false-positive attribution at zero
 *     - returns undefined for missing / empty / unknown names —
 *       caller passes the value straight to upsertByName which
 *       honors undefined as "leave unstamped"
 *   - `resolveCandidateLink(name, pickIdByName, retrievalNameMap)`
 *     → candidate id | undefined
 *     - the EXPLICIT operator pick wins over the retrieval heuristic,
 *       so a planner-produced test that matches a SELECTED candidate
 *       links by the pick's UUID even if retrieval surfaced a
 *       different candidate of the same name
 *     - falls back to `inferCandidateId` for a non-pick test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const cretFind = vi.fn<(filter: Record<string, unknown>) => {
  select: (s: string) => { lean: () => { exec: () => Promise<unknown> } }
}>()

vi.mock('@server/db/models/CandidateRetrieval.js', () => ({
  CandidateRetrieval: {
    find: (filter: Record<string, unknown>) => cretFind(filter),
  },
}))

const {
  loadRetrievalNameMapForRun,
  inferCandidateId,
  resolveCandidateLink,
} = await import('../inferCandidateId.js')

// Helper to mock the find().select().lean().exec() chain with a payload.
function mockRetrievals(payload: Array<{ results: Array<{ candidateId: string; candidateName: string; injected?: boolean }> }>) {
  // Default `injected: true` for backward-compatible tests that don't
  // care about the gating behavior — the dedicated injected-filter
  // test below sets the flag explicitly per row.
  const normalized = payload.map(p => ({
    results: p.results.map(r => ({ ...r, injected: r.injected ?? true })),
  }))
  cretFind.mockImplementation(() => ({
    select: () => ({
      lean: () => ({ exec: async () => normalized }),
    }),
  }))
}

beforeEach(() => {
  cretFind.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('loadRetrievalNameMapForRun', () => {
  it('returns an empty map when runId is undefined (eval-harness path)', async () => {
    const map = await loadRetrievalNameMapForRun(undefined)
    expect(map.size).toBe(0)
    expect(cretFind).not.toHaveBeenCalled()
  })

  it('queries by runId and builds a name → candidateId map (normalized to lower-case + trim)', async () => {
    mockRetrievals([
      { results: [
        { candidateId: 'cand-a', candidateName: '  Login as Admin  ' },
        { candidateId: 'cand-b', candidateName: 'Search for User' },
      ]},
    ])
    const map = await loadRetrievalNameMapForRun('run-1')
    expect(cretFind).toHaveBeenCalledWith({ runId: 'run-1' })
    expect(map.get('login as admin')).toBe('cand-a')
    expect(map.get('search for user')).toBe('cand-b')
    expect(map.size).toBe(2)
  })

  it('merges across multiple retrieval log rows — first insertion wins on name collision', async () => {
    // Two retrieval passes in the same run with overlapping candidates.
    // The first row's mapping holds — re-retrieval shouldn't flip
    // an existing attribution.
    mockRetrievals([
      { results: [{ candidateId: 'cand-original', candidateName: 'Shared name' }] },
      { results: [{ candidateId: 'cand-later', candidateName: 'Shared name' }] },
    ])
    const map = await loadRetrievalNameMapForRun('run-2')
    expect(map.get('shared name')).toBe('cand-original')
  })

  it('returns an empty map on DB error rather than throwing (best-effort)', async () => {
    cretFind.mockImplementation(() => ({
      select: () => ({
        lean: () => ({ exec: async () => { throw new Error('mongo blip') } }),
      }),
    }))
    const map = await loadRetrievalNameMapForRun('run-bad')
    expect(map.size).toBe(0)
  })

  it('handles empty results array per row without crashing', async () => {
    mockRetrievals([{ results: [] }, { results: [] }])
    const map = await loadRetrievalNameMapForRun('run-empty')
    expect(map.size).toBe(0)
  })

  it('excludes retrieval rows where `injected` is false (below-threshold candidates not rendered to the planner)', async () => {
    // The retrieval log records EVERY candidate considered — including
    // below-threshold ones with `injected: false`. Those were never
    // visible to the planner, so a same-name test case can't have
    // been adopted from them. Stamping attribution against a
    // non-injected candidate is exactly the false positive the
    // heuristic exists to prevent.
    cretFind.mockImplementation(() => ({
      select: () => ({
        lean: () => ({ exec: async () => [{
          results: [
            { candidateId: 'cand-shown', candidateName: 'Visible to planner', injected: true },
            { candidateId: 'cand-hidden', candidateName: 'Below threshold', injected: false },
          ],
        }] }),
      }),
    }))
    const map = await loadRetrievalNameMapForRun('run-mixed')
    expect(map.get('visible to planner')).toBe('cand-shown')
    expect(map.has('below threshold')).toBe(false)
  })
})

describe('inferCandidateId', () => {
  const nameMap = new Map<string, string>([
    ['login as admin', 'cand-a'],
    ['search for user', 'cand-b'],
  ])

  it('returns the candidate id for an exact-name match', () => {
    expect(inferCandidateId('Login as Admin', nameMap)).toBe('cand-a')
  })

  it('case-insensitive — caller name in any casing still resolves', () => {
    expect(inferCandidateId('LOGIN AS ADMIN', nameMap)).toBe('cand-a')
    expect(inferCandidateId('login as admin', nameMap)).toBe('cand-a')
  })

  it('whitespace-tolerant — leading/trailing whitespace still resolves', () => {
    expect(inferCandidateId('  Login as Admin  ', nameMap)).toBe('cand-a')
  })

  it('returns undefined for a name that wasn\'t retrieved', () => {
    expect(inferCandidateId('Unknown test case', nameMap)).toBeUndefined()
  })

  it('returns undefined for empty / undefined input', () => {
    expect(inferCandidateId(undefined, nameMap)).toBeUndefined()
    expect(inferCandidateId('', nameMap)).toBeUndefined()
    expect(inferCandidateId('   ', nameMap)).toBeUndefined()
  })

  it('returns undefined when nameMap is empty (no retrievals this run)', () => {
    const empty = new Map<string, string>()
    expect(inferCandidateId('Login as Admin', empty)).toBeUndefined()
  })
})

describe('resolveCandidateLink — explicit pick wins over retrieval inference', () => {
  const retrievalMap = new Map<string, string>([
    ['login as admin', 'retrieved-cand'],
    ['search for user', 'retrieved-search'],
  ])

  it('links by the operator pick UUID when the produced test matches a SELECTED candidate', () => {
    const pickMap = new Map<string, string>([['login as admin', 'pick-uuid']])
    // The pick wins even though retrieval surfaced a DIFFERENT candidate
    // of the same name — the operator explicitly chose this one.
    expect(resolveCandidateLink('Login as Admin', pickMap, retrievalMap)).toBe('pick-uuid')
  })

  it('pick match is deterministic even when the planner renames around casing/whitespace', () => {
    const pickMap = new Map<string, string>([['checkout flow', 'pick-checkout']])
    expect(resolveCandidateLink('  CHECKOUT Flow ', pickMap, retrievalMap)).toBe('pick-checkout')
  })

  it('falls back to retrieval name-inference for a NON-pick test the planner invented', () => {
    const pickMap = new Map<string, string>([['login as admin', 'pick-uuid']])
    // "Search for user" was retrieved but NOT picked — the heuristic
    // applies as usual.
    expect(resolveCandidateLink('Search for User', pickMap, retrievalMap)).toBe('retrieved-search')
  })

  it('returns undefined when the name matches neither a pick nor a retrieval', () => {
    const pickMap = new Map<string, string>([['login as admin', 'pick-uuid']])
    expect(resolveCandidateLink('Some brand new test', pickMap, retrievalMap)).toBeUndefined()
  })

  it('returns undefined for empty / undefined input', () => {
    const pickMap = new Map<string, string>([['x', 'y']])
    expect(resolveCandidateLink(undefined, pickMap, retrievalMap)).toBeUndefined()
    expect(resolveCandidateLink('', pickMap, retrievalMap)).toBeUndefined()
    expect(resolveCandidateLink('   ', pickMap, retrievalMap)).toBeUndefined()
  })

  it('with no picks at all, behaves identically to inferCandidateId (back-compat)', () => {
    const noPicks = new Map<string, string>()
    expect(resolveCandidateLink('Login as Admin', noPicks, retrievalMap)).toBe('retrieved-cand')
    expect(resolveCandidateLink('Unknown', noPicks, retrievalMap)).toBeUndefined()
  })
})
