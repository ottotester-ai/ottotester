/**
 * Tests for the run-detail orchestrator's pure helper.
 *
 * `buildRunDetailReport` is exercised by the live render (and would
 * require mocking testReporting + repos to unit-test). This covers the
 * one helper with real branching — the product/broken/uncategorized
 * defect classifier — which is the server-side mirror of the frontend
 * `DefectTypeSplit` classifier. Keeping their rules in lockstep is
 * load-bearing for the report's headline numbers.
 */
import { describe, it, expect } from 'vitest'
import { classifyDefects, buildIssuesSummary } from '../runDetail'
import type { RunIssueTest } from '@server/application/testReporting/index.js'

function issueTest(over: Partial<RunIssueTest>): RunIssueTest {
  return {
    testId: over.testId ?? 't',
    testName: over.testName ?? 'a test',
    testFile: over.testFile ?? 'a.spec.ts',
    status: over.status ?? 'passed',
    console: over.console ?? [],
    network: over.network ?? [],
  }
}

describe('classifyDefects', () => {
  it('returns zeros for an empty input', () => {
    expect(classifyDefects([])).toEqual({
      product: 0,
      broken: 0,
      uncategorized: 0,
    })
  })

  it('counts assertion-failure as a product defect', () => {
    expect(
      classifyDefects([{ errorType: 'assertion-failure', count: 4 }]),
    ).toEqual({ product: 4, broken: 0, uncategorized: 0 })
  })

  it('counts selector / timeout / navigation / network as broken', () => {
    expect(
      classifyDefects([
        { errorType: 'selector-not-found', count: 3 },
        { errorType: 'timeout', count: 2 },
        { errorType: 'navigation-error', count: 1 },
        { errorType: 'network-error', count: 5 },
      ]),
    ).toEqual({ product: 0, broken: 11, uncategorized: 0 })
  })

  it('counts unknown / synthesized / new types as uncategorized', () => {
    expect(
      classifyDefects([
        { errorType: 'unknown', count: 2 },
        { errorType: 'uncategorized', count: 1 },
        { errorType: 'something-new', count: 3 },
      ]),
    ).toEqual({ product: 0, broken: 0, uncategorized: 6 })
  })

  it('sums across a mixed input', () => {
    expect(
      classifyDefects([
        { errorType: 'assertion-failure', count: 4 },
        { errorType: 'selector-not-found', count: 9 },
        { errorType: 'timeout', count: 5 },
        { errorType: 'unknown', count: 2 },
      ]),
    ).toEqual({ product: 4, broken: 14, uncategorized: 2 })
  })
})

describe('buildIssuesSummary', () => {
  it('returns undefined when no test captured anything (section omitted)', () => {
    expect(buildIssuesSummary([])).toBeUndefined()
  })

  it('rolls up counts, per-test rows, and testCount', () => {
    const out = buildIssuesSummary([
      issueTest({
        testId: 'f',
        testName: 'checkout',
        status: 'failed',
        console: [
          { kind: 'console-error', message: 'a', relativeMs: 1 },
          { kind: 'console-warn', message: 'b', relativeMs: 2 },
        ],
        network: [{ method: 'GET', url: '/x', status: 500, relativeMs: 3, pending: false }],
      }),
      issueTest({
        testId: 'p',
        testName: 'browse',
        status: 'passed',
        network: [{ method: 'GET', url: '/y', status: 404, relativeMs: 4, pending: false }],
      }),
    ])
    expect(out).toEqual({
      consoleCount: 2,
      networkCount: 2,
      testCount: 2,
      more: 0,
      tests: [
        { testName: 'checkout', status: 'failed', consoleCount: 2, networkCount: 1 },
        { testName: 'browse', status: 'passed', consoleCount: 0, networkCount: 1 },
      ],
    })
  })

  it('caps the affected-test list and reports the overflow in `more`', () => {
    const many = Array.from({ length: 18 }, (_, i) =>
      issueTest({
        testId: `t${i}`,
        testName: `t${i}`,
        console: [{ kind: 'console-error', message: 'x', relativeMs: i }],
      }),
    )
    const out = buildIssuesSummary(many)!
    expect(out.testCount).toBe(18) // true total preserved
    expect(out.tests).toHaveLength(15) // capped list
    expect(out.more).toBe(3)
    expect(out.consoleCount).toBe(18) // counts span ALL tests, not just listed
  })
})
