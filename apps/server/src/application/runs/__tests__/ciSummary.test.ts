/**
 * ciSummary — pure transformer from internal ITestRun → CI-friendly
 * external shape. Locks the contract that external CI callers depend on.
 */
import { describe, it, expect } from 'vitest'
import { toCiSummary } from '@server/application/runs/ciSummary.js'
import type { ITestRun, ITestResult } from '@server/db/models/TestRun.js'

function makeRun(overrides: Partial<ITestRun> = {}): ITestRun {
  return {
    _id: 'r-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'v-1',
    templateId: '',
    status: 'completed',
    results: [],
    startedAt: new Date('2026-05-17T01:00:00Z'),
    completedAt: new Date('2026-05-17T01:05:00Z'),
    duration: 300_000,
    summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
    costCents: 0,
    ...overrides,
  } as unknown as ITestRun
}

function result(name: string, status: ITestResult['status'], error?: string): ITestResult {
  return {
    id: `tr-${name}`, runId: 'r-1', category: 'crud', name, status,
    steps: [], duration: 1000, error,
  }
}

describe('toCiSummary', () => {
  it('maps internal status onto CI vocabulary', () => {
    expect(toCiSummary(makeRun({ status: 'pending' as any })).status).toBe('queued')
    expect(toCiSummary(makeRun({ status: 'running' as any })).status).toBe('running')
    expect(toCiSummary(makeRun({ status: 'cancelled' as any })).status).toBe('cancelled')
    expect(toCiSummary(makeRun({ status: 'failed' as any })).status).toBe('errored')
  })

  it('completed + zero failures → passed', () => {
    const sum = toCiSummary(makeRun({
      status: 'completed' as any,
      summary: { total: 3, passed: 3, failed: 0, skipped: 0 },
    }))
    expect(sum.status).toBe('passed')
  })

  it('completed + one or more failures → failed', () => {
    const sum = toCiSummary(makeRun({
      status: 'completed' as any,
      summary: { total: 3, passed: 2, failed: 1, skipped: 0 },
    }))
    expect(sum.status).toBe('failed')
  })

  it('completed + a failed sign-in or setup step → failed, though no test failed', () => {
    // The tests that needed the step were skipped, so `failed` is 0.
    const sum = toCiSummary(makeRun({
      status: 'completed' as any,
      summary: { total: 3, passed: 0, failed: 0, skipped: 3, setupFailed: 1 },
    }))
    expect(sum.status).toBe('failed')
  })

  it('returns ISO 8601 dates', () => {
    const sum = toCiSummary(makeRun())
    expect(sum.startedAt).toBe('2026-05-17T01:00:00.000Z')
    expect(sum.completedAt).toBe('2026-05-17T01:05:00.000Z')
    expect(sum.durationMs).toBe(300_000)
  })

  it('omits completedAt when the run is still in flight', () => {
    const sum = toCiSummary(makeRun({ status: 'running' as any, completedAt: undefined }))
    expect(sum.completedAt).toBeUndefined()
  })

  it('extracts only failing tests into failingTests', () => {
    const sum = toCiSummary(makeRun({
      results: [
        result('login passes', 'passed'),
        result('bad creds shows error', 'failed', 'expected 401, got 500'),
        result('skipped on mobile', 'skipped'),
      ],
    }))
    expect(sum.failingTests).toHaveLength(1)
    expect(sum.failingTests[0]).toMatchObject({
      name: 'bad creds shows error',
      category: 'crud',
      error: 'expected 401, got 500',
    })
  })

  it("links the run's page absolutely, from FRONTEND_URL", () => {
    const saved = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://app.example.test'
    try {
      const sum = toCiSummary(makeRun({ _id: 'run-abc' } as any))
      expect(sum.runUrl).toBe('https://app.example.test/workspaces/ws-1/variants/v-1/runs/run-abc')
    } finally {
      if (saved === undefined) delete process.env.FRONTEND_URL
      else process.env.FRONTEND_URL = saved
    }
  })

  it('leaves the link out for a run saved without its variant, rather than a broken one', () => {
    const sum = toCiSummary(makeRun({ _id: 'run-abc', variantId: '' } as any))
    expect(sum).not.toHaveProperty('runUrl')
  })

  it('emits artifact URLs relative to /api/', () => {
    const sum = toCiSummary(makeRun({ _id: 'run-abc' } as any))
    // The report route needs a file name; a bare `report/` answers 404.
    expect(sum.artifacts.htmlReportUrl).toBe('/api/runs/run-abc/report/index.html')
  })

  it('sends no trace download link, since no route serves one', () => {
    const sum = toCiSummary(makeRun({ _id: 'run-abc' } as any))
    expect(sum.artifacts).not.toHaveProperty('tracesZipUrl')
  })

  it('never exposes the raw per-run cost — costCents is absent from the CI contract', () => {
    // Runs saved before ADR 0039 still carry a cost on disk, but the
    // customer-facing CI summary must not surface it; OttoTester measures
    // usage in AI credits.
    const sum = toCiSummary(makeRun({ costCents: 47 } as any))
    expect('costCents' in sum).toBe(false)
  })
})

describe("toCiSummary — why the run stopped", () => {
  it("gives the run's saved reason, as its page does, and leaves it out for a run that ran normally", () => {
    const reason = "Couldn't run the tests — a test file didn't compile or load.\n\ntests/login.spec.ts:5\nSyntaxError: Unexpected token"
    expect(toCiSummary(makeRun({ status: 'failed', errorReason: reason } as Partial<ITestRun>)).errorReason).toBe(reason)
    expect('errorReason' in toCiSummary(makeRun())).toBe(false)
  })
})
