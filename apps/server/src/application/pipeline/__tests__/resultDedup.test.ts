/**
 * Unit tests for run-results dedup.
 *
 * Locks down the contract: dedupe by spec file and title (by title alone
 * for a result with no file, as most below are), last-wins, summary
 * recomputed from the deduped array. The bug being prevented is the
 * append-only behavior that surfaced when the heal phase re-ran a
 * previously-failing test and the new "passed" entry got stacked on
 * top of the original "failed" one — inflating result counts and
 * confusing run summaries.
 */
import { describe, it, expect, vi } from 'vitest'
import { dedupeResultsByName, dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'

describe('dedupeResultsByName', () => {
  it('keeps the LAST occurrence of each name', () => {
    // Real shape from run cb6ae541 — same test name, two passes from
    // execute-then-heal-verify. The latest entry is the post-heal
    // outcome and should win.
    const input = [
      { name: 'Find an account by account number', status: 'passed', duration: 1483 },
      { name: 'Login as customer', status: 'passed', duration: 1521 },
      { name: 'Transfer funds between two accounts', status: 'failed', duration: 1098 },
      { name: 'Verify a completed transfer', status: 'failed', duration: 2401 },
      { name: 'Transfer funds between two accounts', status: 'passed', duration: 1059 },
      { name: 'Verify a completed transfer', status: 'passed', duration: 2374 },
      { name: 'seed', status: 'passed', duration: 1419 },
    ]
    const out = dedupeResultsByName(input)
    expect(out).toHaveLength(5)
    // Last-wins: the post-heal "passed" entries replace the original
    // "failed" ones.
    const transfer = out.find(r => r.name === 'Transfer funds between two accounts')
    const verify = out.find(r => r.name === 'Verify a completed transfer')
    expect(transfer?.status).toBe('passed')
    expect(transfer?.duration).toBe(1059)
    expect(verify?.status).toBe('passed')
    expect(verify?.duration).toBe(2374)
  })

  it('returns the input unchanged when there are no duplicates', () => {
    const input = [
      { name: 'A', status: 'passed' },
      { name: 'B', status: 'failed' },
      { name: 'C', status: 'skipped' },
    ]
    const out = dedupeResultsByName(input)
    expect(out).toHaveLength(3)
    expect(out.map(r => r.name)).toEqual(['A', 'B', 'C'])
  })

  it('does not mutate the input', () => {
    const input = [
      { name: 'X', status: 'failed' },
      { name: 'X', status: 'passed' },
    ]
    const inputBefore = JSON.stringify(input)
    dedupeResultsByName(input)
    expect(JSON.stringify(input)).toBe(inputBefore)
  })

  it('handles an empty array', () => {
    expect(dedupeResultsByName([])).toEqual([])
  })

  it('treats whitespace differences in names as distinct (no normalization)', () => {
    // Defensive: dedupe is by exact name match. If the planner emits
    // visually-similar names with whitespace differences, those stay
    // distinct — that's a *separate* planner-quality concern,
    // not a result-collection problem.
    const input = [
      { name: 'Open a record', status: 'passed' },
      { name: 'Open a record ', status: 'passed' }, // trailing space
    ]
    const out = dedupeResultsByName(input)
    expect(out).toHaveLength(2)
  })
})

describe('dedupeResultsByName — by spec file and title', () => {
  const TEAM = '/run/tests/_imported/team-tests/cart.spec.ts'

  it('keeps two tests with one title in two files apart, and still folds a re-run of either', () => {
    const out = dedupeResultsByName([
      { name: 'Add an item', file: '/run/tests/a.spec.ts', status: 'failed' },
      { name: 'Add an item', file: '/run/tests/b.spec.ts', status: 'passed' },
      { name: 'Add an item', file: '/run/tests/a.spec.ts', status: 'passed' },
    ])
    expect(out.map(r => [r.file, r.status])).toEqual([['/run/tests/a.spec.ts', 'passed'], ['/run/tests/b.spec.ts', 'passed']])
  })

  it('keeps every block of one imported file, and a block titled like another test, apart', () => {
    const results = [
      { name: 'Add an item', file: TEAM, status: 'passed' },
      { name: 'Remove an item', file: TEAM, status: 'failed' },
      { name: 'Add an item', file: '/run/tests/add-an-item.spec.ts', status: 'passed' },
    ]
    const onDuplicate = vi.fn()
    expect(dedupeAndWarn(results, onDuplicate)).toHaveLength(3)
    expect(onDuplicate).not.toHaveBeenCalled()
    expect(summarizeResults(results)).toMatchObject({ total: 3, passed: 2, failed: 1 })
  })

  it('keeps a setup step apart from a test of its title in its own file', () => {
    expect(dedupeResultsByName([
      { name: 'Sign in', file: TEAM, status: 'passed', setupStep: true },
      { name: 'Sign in', file: TEAM, status: 'failed' },
    ])).toHaveLength(2)
  })
})

describe('summarizeResults', () => {
  it('recomputes counters from the (deduped) array', () => {
    const out = summarizeResults([
      { name: 'A', status: 'passed' },
      { name: 'B', status: 'passed' },
      { name: 'C', status: 'failed' },
      { name: 'D', status: 'skipped' },
    ])
    expect(out).toEqual({ total: 4, passed: 2, failed: 1, skipped: 1 })
  })

  it('handles unknown statuses by counting them in total only', () => {
    // Defensive: if a future status enum value sneaks through, total
    // still includes it but the per-bucket counters stay accurate.
    const out = summarizeResults([
      { name: 'A', status: 'passed' },
      { name: 'B', status: 'pending' as unknown as 'passed' }, // not a recognized bucket
    ])
    expect(out).toEqual({ total: 2, passed: 1, failed: 0, skipped: 0 })
  })

  it('handles an empty array', () => {
    expect(summarizeResults([])).toEqual({ total: 0, passed: 0, failed: 0, skipped: 0 })
  })

  it('preserves the optional generationFailed count from priorSummary', () => {
    // The dedupe path was once silently dropping
    // generationFailed (AI-mode runs track planner-cases the generator
    // never produced a spec for; not represented in results[]).
    const out = summarizeResults(
      [{ name: 'A', status: 'passed' }, { name: 'B', status: 'failed' }],
      { generationFailed: 3 },
    )
    expect(out).toEqual({ total: 2, passed: 1, failed: 1, skipped: 0, generationFailed: 3 })
  })

  it('does not add generationFailed key when priorSummary is missing or zero', () => {
    expect(summarizeResults([{ name: 'A', status: 'passed' }])).not.toHaveProperty('generationFailed')
    expect(summarizeResults([{ name: 'A', status: 'passed' }], {})).not.toHaveProperty('generationFailed')
    expect(summarizeResults([{ name: 'A', status: 'passed' }], { generationFailed: 0 })).not.toHaveProperty('generationFailed')
  })

  it('integration: dedupe then summarize yields the right counts for the cb6ae541 shape', () => {
    // The bug: before dedup this run persisted total=7, passed=7. The
    // dedupe path should yield total=5, passed=5 (4 unique tests +
    // seed, all post-heal passed).
    const input = [
      { name: 'Find an account', status: 'passed' },
      { name: 'Login as customer', status: 'passed' },
      { name: 'Transfer funds', status: 'failed' },
      { name: 'Verify', status: 'failed' },
      { name: 'Transfer funds', status: 'passed' },
      { name: 'Verify', status: 'passed' },
      { name: 'seed', status: 'passed' },
    ]
    const summary = summarizeResults(dedupeResultsByName(input))
    expect(summary).toEqual({ total: 5, passed: 5, failed: 0, skipped: 0 })
  })
})

describe('summarizeResults — setup steps', () => {
  // Marked by the runner, which knows the run's folder.
  const signIn = (status: string) => ({ name: 'Login as Workspace Admin', status, setupStep: true })
  const seed = (status: string) => ({ name: 'seed', status, setupStep: true })
  const test = (name: string, status: string) => ({ name, status })

  it('counts the 4 tests a run ran, not its sign-in step and seed step (the d5e7e085 shape)', () => {
    const summary = summarizeResults([
      signIn('passed'),
      seed('passed'),
      test('a', 'passed'), test('b', 'passed'), test('c', 'passed'), test('d', 'passed'),
    ])
    expect(summary).toEqual({ total: 4, passed: 4, failed: 0, skipped: 0 })
  })

  it('counts a failed setup step apart, and the tests it skipped as skipped', () => {
    const summary = summarizeResults([
      signIn('failed'),
      seed('passed'),
      test('a', 'skipped'), test('b', 'skipped'),
    ])
    expect(summary).toEqual({ total: 2, passed: 0, failed: 0, skipped: 2, setupFailed: 1 })
  })

  it('never reads a title: a test of the person\'s own called "seed" still counts', () => {
    expect(summarizeResults([{ name: 'seed', status: 'passed' }]))
      .toEqual({ total: 1, passed: 1, failed: 0, skipped: 0 })
  })

  it('keeps a test and a setup step with the same title apart through the dedupe', () => {
    // Without the setup flag in the key, the step (latest) would replace
    // the test and the run would count no tests at all.
    const saved = dedupeResultsByName([test('seed', 'passed'), seed('failed')])
    expect(saved).toHaveLength(2)
    expect(summarizeResults(saved)).toEqual({ total: 1, passed: 1, failed: 0, skipped: 0, setupFailed: 1 })
  })

  it('still folds a heal re-run of the same setup step into one', () => {
    expect(dedupeResultsByName([signIn('failed'), signIn('passed')])).toEqual([signIn('passed')])
  })

  it('keeps generationFailed beside setupFailed', () => {
    expect(summarizeResults([signIn('failed')], { generationFailed: 2 }))
      .toEqual({ total: 0, passed: 0, failed: 0, skipped: 0, setupFailed: 1, generationFailed: 2 })
  })
})

describe('dedupeAndWarn — surfaces regressions instead of silently masking', () => {
  it('does not call onDuplicate when there are no duplicates', () => {
    const onDup = vi.fn()
    const out = dedupeAndWarn(
      [{ name: 'A', status: 'passed' }, { name: 'B', status: 'failed' }],
      onDup,
    )
    expect(onDup).not.toHaveBeenCalled()
    expect(out).toHaveLength(2)
  })

  it('calls onDuplicate with the duplicate names when collapse occurs', () => {
    const onDup = vi.fn()
    dedupeAndWarn(
      [
        { name: 'Transfer funds', status: 'failed' },
        { name: 'Verify', status: 'failed' },
        { name: 'Transfer funds', status: 'passed' },
        { name: 'Verify', status: 'passed' },
      ],
      onDup,
    )
    expect(onDup).toHaveBeenCalledTimes(1)
    expect(onDup).toHaveBeenCalledWith(expect.arrayContaining(['Transfer funds', 'Verify']))
  })

  it('returns the same deduped result whether or not onDuplicate is provided', () => {
    const input = [
      { name: 'X', status: 'failed' },
      { name: 'X', status: 'passed' },
      { name: 'Y', status: 'passed' },
    ]
    expect(dedupeAndWarn(input)).toEqual(dedupeAndWarn(input, () => {}))
  })

  it('integration: cb6ae541 shape triggers a warning even though dedupe returns 5 entries', () => {
    // The dedupe stops the symptom from leaking into persistence,
    // but the warning is what makes future regressions visible.
    const onDup = vi.fn()
    const input = [
      { name: 'Find an account', status: 'passed' },
      { name: 'Login as customer', status: 'passed' },
      { name: 'Transfer funds', status: 'failed' },
      { name: 'Verify', status: 'failed' },
      { name: 'Transfer funds', status: 'passed' },
      { name: 'Verify', status: 'passed' },
      { name: 'seed', status: 'passed' },
    ]
    const out = dedupeAndWarn(input, onDup)
    expect(out).toHaveLength(5)
    expect(onDup).toHaveBeenCalledWith(expect.arrayContaining(['Transfer funds', 'Verify']))
  })
})
