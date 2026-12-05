/**
 * Which trace the trace, network and console loaders read for a failure in
 * an own copy of a chain (ADR 0041): the failing copy's own, never one
 * found by the test's name, which its other copies share. The loaders are
 * stood in for, so this checks what `loadFailureGrounding` hands them; the
 * loaders reading a given trace are checked in their own tests.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const reads = vi.hoisted(() => ({ trace: [] as unknown[], network: [] as unknown[], console: [] as unknown[] }))

vi.mock('../traceNeighborhood.js', () => ({
  loadTraceNeighborhood: (input: unknown) => { reads.trace.push(input); return [{ action: 'Page.click', timestampMs: -1 }] },
  resolveTraceNeighborhoodEnabled: () => true,
  resolveTraceNeighborhoodCount: () => 5,
}))
vi.mock('../networkLog.js', () => ({
  loadNetworkLog: (input: unknown) => { reads.network.push(input); return { entries: [], isGap: true } },
  resolveNetworkLogEnabled: () => true,
  resolveNetworkLogRecentCount: () => 5,
  resolveNetworkLogGapWindowSeconds: () => 5,
  resolveNetworkLogMaxLines: () => 20,
}))
vi.mock('../consoleLog.js', () => ({
  loadConsoleLog: (input: unknown) => { reads.console.push(input); return { entries: [], isGap: true } },
  resolveConsoleLogEnabled: () => true,
  resolveConsoleLogRecentCount: () => 5,
  resolveConsoleLogGapWindowSeconds: () => 5,
  resolveConsoleLogMaxLines: () => 20,
}))

const { loadFailureGrounding } = await import('../failureGrounding.js')

const COPY_TRACE = '/runs/r1/test-results/create-copy-for-terminate/trace.zip'

beforeEach(() => {
  reads.trace = []
  reads.network = []
  reads.console = []
})

describe('the trace a failure in an own copy is grounded from', () => {
  it('is the failing copy\'s own, for the trace, network and console loaders alike', () => {
    const out = loadFailureGrounding({
      runDir: '/runs/r1', testName: 'Create an employee',
      artifacts: { root: '/runs/r1/out', dir: '/runs/r1/out/test-results/create-copy-for-terminate', tracePath: COPY_TRACE },
    })
    for (const input of [...reads.trace, ...reads.network, ...reads.console]) {
      expect(input).toMatchObject({ tracePath: COPY_TRACE })
    }
    expect([reads.trace.length, reads.network.length, reads.console.length]).toEqual([1, 1, 1])
    expect(out.traceNeighborhood).toHaveLength(1)
    expect(out.networkLog).toBeDefined()
    expect(out.consoleLog).toBeDefined()
  })

  it('is none when that copy recorded no trace: no loader looks one up by name', () => {
    const out = loadFailureGrounding({ runDir: '/runs/r1', testName: 'Create an employee', artifacts: { root: '/runs/r1/out', dir: '/runs/r1/out/test-results/x' } })
    expect([reads.trace.length, reads.network.length, reads.console.length]).toEqual([0, 0, 0])
    expect(out.traceNeighborhood).toBeUndefined()
    expect(out.networkLog).toBeUndefined()
    expect(out.consoleLog).toBeUndefined()
  })

  it('is found by name, as before, for a test with no copies', () => {
    loadFailureGrounding({ runDir: '/runs/r1', testName: 'Search' })
    for (const input of [...reads.trace, ...reads.network, ...reads.console]) {
      expect(input).toMatchObject({ testName: 'Search' })
      expect(input).not.toHaveProperty('tracePath')
    }
    expect([reads.trace.length, reads.network.length, reads.console.length]).toEqual([1, 1, 1])
  })
})
