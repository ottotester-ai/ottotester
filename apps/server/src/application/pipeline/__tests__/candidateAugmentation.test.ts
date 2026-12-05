/**
 * Pure-unit tests for the candidate-augmentation helpers.
 * Three exported functions are pinned here:
 *
 *   - `deriveK` — K = min(maxTestCases, hardKCap), defensively
 *     clamped to >= 1. The retrieval call's K parameter is
 *     load-bearing for the candidate-vs-novel coverage trade-off;
 *     a typo'd 0 in AppSettings could otherwise produce empty
 *     retrieval results.
 *   - `buildQueryText` — `(testCaseName + agentPrompt)` shape the
 *     retrieval-side embedding receives. Pin the format (newline
 *     separator, blank-side handling) so a refactor of the
 *     concatenation doesn't accidentally drift the retrieval
 *     contract.
 *   - `truncateBackgroundsLongestFirst` — allocation algorithm
 *     across N background-context blocks under a single char cap.
 *     This is the trickiest piece of 3B's render-side math; pin
 *     the behavior so an iterative-algorithm refactor doesn't
 *     produce silently-different truncation shapes.
 *
 * The orchestrator-level integration (env flag, retrieval call,
 * log write) is exercised end-to-end via the planner-pipeline
 * tests; pure-unit coverage here is enough for the math.
 */
import { describe, it, expect } from 'vitest'
import {
  deriveK,
  buildQueryText,
  truncateBackgroundsLongestFirst,
} from '../candidateAugmentation.js'

describe('deriveK', () => {
  it('returns maxTestCases when it is the smaller of the two', () => {
    expect(deriveK(5, 15)).toBe(5)
  })

  it('returns hardKCap when it is the smaller of the two', () => {
    expect(deriveK(50, 15)).toBe(15)
  })

  it('clamps to at least 1 if maxTestCases is 0 (defensive)', () => {
    // An admin override that sneaks a 0 through past validation
    // shouldn't crash retrieval with K=0. Validation catches this
    // at the PUT route layer (PUT validator requires > 0); the
    // floor here is defense-in-depth.
    expect(deriveK(0, 15)).toBe(1)
  })

  it('clamps to at least 1 if both inputs are 0', () => {
    expect(deriveK(0, 0)).toBe(1)
  })

  it('handles a hardKCap of 1', () => {
    expect(deriveK(10, 1)).toBe(1)
  })
})

describe('buildQueryText', () => {
  it('joins name and prompt with a blank line', () => {
    expect(buildQueryText('Login flow', 'Test the MFA path')).toBe(
      'Login flow\n\nTest the MFA path',
    )
  })

  it('returns just the name when prompt is empty', () => {
    expect(buildQueryText('Login flow', '')).toBe('Login flow')
  })

  it('returns just the prompt when name is empty', () => {
    expect(buildQueryText('', 'Test the MFA path')).toBe('Test the MFA path')
  })

  it('returns empty string when both are empty', () => {
    expect(buildQueryText('', '')).toBe('')
  })

  it('trims leading/trailing whitespace before joining', () => {
    expect(buildQueryText('  Login flow  ', '\n\nTest the MFA path\n')).toBe(
      'Login flow\n\nTest the MFA path',
    )
  })

  it('treats whitespace-only as empty', () => {
    expect(buildQueryText('   ', '\t\n')).toBe('')
  })
})

describe('truncateBackgroundsLongestFirst', () => {
  it('returns inputs verbatim when total length is under cap', () => {
    const out = truncateBackgroundsLongestFirst(
      [
        { filename: 'a.md', backgroundContext: 'AAAAA' },
        { filename: 'b.md', backgroundContext: 'BBB' },
      ],
      100,
    )
    expect(out).toEqual([
      { filename: 'a.md', backgroundContext: 'AAAAA', truncated: false },
      { filename: 'b.md', backgroundContext: 'BBB', truncated: false },
    ])
  })

  it('returns inputs verbatim when total exactly equals cap', () => {
    // Boundary: 5+3=8 == cap → no truncation.
    const out = truncateBackgroundsLongestFirst(
      [
        { filename: 'a.md', backgroundContext: 'AAAAA' },
        { filename: 'b.md', backgroundContext: 'BBB' },
      ],
      8,
    )
    expect(out.every(b => !b.truncated)).toBe(true)
  })

  it('truncates the single block exceeding the cap', () => {
    const out = truncateBackgroundsLongestFirst(
      [{ filename: 'a.md', backgroundContext: 'A'.repeat(100) }],
      30,
    )
    expect(out[0]!.backgroundContext.length).toBe(30)
    expect(out[0]!.truncated).toBe(true)
  })

  it('truncates the longest block first when multiple exist', () => {
    // total = 50+20+10 = 80; cap = 60; excess = 20. The longest
    // (50) absorbs the excess; the others stay verbatim.
    const out = truncateBackgroundsLongestFirst(
      [
        { filename: 'long.md', backgroundContext: 'L'.repeat(50) },
        { filename: 'mid.md', backgroundContext: 'M'.repeat(20) },
        { filename: 'short.md', backgroundContext: 'S'.repeat(10) },
      ],
      60,
    )
    const byName = new Map(out.map(b => [b.filename, b]))
    expect(byName.get('long.md')!.backgroundContext.length).toBe(30) // 50 - 20
    expect(byName.get('long.md')!.truncated).toBe(true)
    expect(byName.get('mid.md')!.backgroundContext.length).toBe(20)
    expect(byName.get('mid.md')!.truncated).toBe(false)
    expect(byName.get('short.md')!.backgroundContext.length).toBe(10)
    expect(byName.get('short.md')!.truncated).toBe(false)
  })

  it('iteratively truncates when the longest cannot absorb all excess', () => {
    // total = 30+30+30 = 90; cap = 30; excess = 60. Each block is
    // reduced in turn. After truncating block 1 to 0 (saves 30),
    // block 2 becomes longest and is truncated to 0 (saves 30
    // more) → total now = 30, equals cap. Block 3 retains its
    // original 30 chars.
    const out = truncateBackgroundsLongestFirst(
      [
        { filename: 'a.md', backgroundContext: 'A'.repeat(30) },
        { filename: 'b.md', backgroundContext: 'B'.repeat(30) },
        { filename: 'c.md', backgroundContext: 'C'.repeat(30) },
      ],
      30,
    )
    const total = out.reduce((s, b) => s + b.backgroundContext.length, 0)
    expect(total).toBe(30)
    // Exactly two blocks should be truncated (any two — the algo
    // picks the longest at each step, but ties break by index).
    const truncatedCount = out.filter(b => b.truncated).length
    expect(truncatedCount).toBe(2)
  })

  it('preserves the order of input blocks (no sorting in the result)', () => {
    // Block order matters for the prompt builder's alphabetical
    // sort downstream — but truncation should NOT reorder the
    // input; that's the prompt builder's job. Verify the result
    // preserves insertion order.
    const out = truncateBackgroundsLongestFirst(
      [
        { filename: 'zebra.md', backgroundContext: 'X'.repeat(100) },
        { filename: 'alpha.md', backgroundContext: 'X'.repeat(10) },
      ],
      50,
    )
    expect(out[0]!.filename).toBe('zebra.md')
    expect(out[1]!.filename).toBe('alpha.md')
  })

  it('returns empty array for empty input', () => {
    expect(truncateBackgroundsLongestFirst([], 100)).toEqual([])
  })
})
