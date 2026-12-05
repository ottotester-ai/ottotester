/**
 * Tests for `getRunIssueEntries` — the per-test
 * console/network event query behind the in-app Issues card. Pins the
 * non-empty-array query predicate, the testCaseId join, the fail-first
 * sort (shared with the detailed run), and the empty-response shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const findSpy = vi.fn<(filter: unknown, projection: unknown) => unknown>()
const testExecLeanSpy = vi.fn<() => Promise<unknown[]>>()
const testScriptFindLeanSpy =
  vi.fn<() => Promise<Array<{ _id: string; testCaseId: string }>>>()
testScriptFindLeanSpy.mockResolvedValue([])

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    find: (filter: unknown, projection: unknown) => {
      findSpy(filter, projection)
      return { lean: () => testExecLeanSpy() }
    },
  },
}))
vi.mock('@server/db/models/TestScript.js', () => ({
  TestScript: { find: () => ({ lean: () => testScriptFindLeanSpy() }) },
}))
vi.mock('@server/infrastructure/playwright/fixtureFilter.js', () => ({
  FIXTURE_PATH_REGEX: /\/_fixtures\//,
}))

import { getRunIssueEntries } from '../runIssues.js'

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    _id: 't1',
    testName: 'a test',
    testFile: 'tests/example.spec.ts',
    status: 'passed',
    consoleLogEntries: [
      { kind: 'console-error', message: 'boom', relativeMs: 800 },
    ],
    networkLogEntries: [],
    ...overrides,
  }
}

beforeEach(() => {
  findSpy.mockReset()
  testExecLeanSpy.mockReset()
  testScriptFindLeanSpy.mockReset().mockResolvedValue([])
})

describe('getRunIssueEntries', () => {
  it('returns an empty list when no rows captured anything', async () => {
    testExecLeanSpy.mockResolvedValueOnce([])
    const out = await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    expect(out).toEqual({ runId: 'run-1', tests: [] })
  })

  it('queries workspace + run + fixture-exclusion + a non-empty-array predicate', async () => {
    testExecLeanSpy.mockResolvedValueOnce([])
    await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    const [filter] = findSpy.mock.calls[0]! as [Record<string, unknown>, unknown]
    expect(filter.workspaceId).toBe('ws-1')
    expect(filter.runId).toBe('run-1')
    expect(filter.testFile).toEqual({ $not: /\/_fixtures\// })
    // Only rows whose console OR network array has element 0 — the
    // idiomatic "array is non-empty" match.
    expect(filter.$or).toEqual([
      { 'consoleLogEntries.0': { $exists: true } },
      { 'networkLogEntries.0': { $exists: true } },
    ])
  })

  it('maps a row to the card shape, defaulting missing arrays to []', async () => {
    testExecLeanSpy.mockResolvedValueOnce([
      row({
        _id: 'x',
        testName: 'checkout',
        status: 'passed',
        consoleLogEntries: [
          { kind: 'console-error', message: 'oops', relativeMs: 800 },
        ],
        networkLogEntries: undefined, // absent → []
      }),
    ])
    const out = await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    expect(out.tests).toHaveLength(1)
    expect(out.tests[0]).toMatchObject({
      testId: 'x',
      testName: 'checkout',
      testFile: 'tests/example.spec.ts',
      status: 'passed',
      console: [{ kind: 'console-error', message: 'oops', relativeMs: 800 }],
      network: [],
    })
  })

  it('sorts fail-first within a file, then by name (shared comparator)', async () => {
    testExecLeanSpy.mockResolvedValueOnce([
      row({ _id: 'p', testName: 'z-pass', status: 'passed' }),
      row({ _id: 'f', testName: 'a-fail', status: 'failed' }),
      row({ _id: 'p2', testName: 'a-pass', status: 'passed' }),
    ])
    const out = await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    // failed first, then passing alphabetical.
    expect(out.tests.map((t) => t.testId)).toEqual(['f', 'p2', 'p'])
  })

  it('resolves testCaseId via the TestScript join', async () => {
    testExecLeanSpy.mockResolvedValueOnce([
      row({ _id: 'x', testScriptId: 'script-1' }),
    ])
    testScriptFindLeanSpy.mockResolvedValueOnce([
      { _id: 'script-1', testCaseId: 'case-9' },
    ])
    const out = await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    expect(out.tests[0].testCaseId).toBe('case-9')
  })

  it('leaves testCaseId absent for a cascade-orphan (script deleted)', async () => {
    testExecLeanSpy.mockResolvedValueOnce([
      row({ _id: 'x', testScriptId: 'gone' }),
    ])
    testScriptFindLeanSpy.mockResolvedValueOnce([]) // no matching script
    const out = await getRunIssueEntries({ workspaceId: 'ws-1', runId: 'run-1' })
    expect('testCaseId' in out.tests[0]).toBe(false)
  })
})
