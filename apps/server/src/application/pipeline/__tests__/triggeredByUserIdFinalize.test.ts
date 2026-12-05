/**
 * Source guards for the orchestrator's `triggeredByUserId`
 * capture.
 *
 * The triggering user's stable id is captured once at run start (a
 * `startTestRun` param stored on `RunningTest`) and persisted at finalize
 * to BOTH durable homes — `TestRun` (via `runRepo.updateRunStatus`) and
 * `RunMetrics` (threaded into `materializeRunMetrics`). RunMetrics is
 * load-bearing: S4's per-user spend recompute rebuilds `byUser` from it,
 * so the id must land there, not only on TestRun.
 *
 * Driving the full `executeTestRun` needs a browser + app; these
 * source-order guards (matching `coverageSnapshotOrdering.test.ts`'s
 * inspection style) instead lock the wiring so a refactor can't silently
 * drop either write or split the single capture into two.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '../orchestrator.ts'), 'utf-8')

describe('triggeredByUserId capture', () => {
  it('startTestRun takes a triggeredByUserId param, defaulting to empty', () => {
    // A defaulted trailing param — so automated callers that pass nothing
    // (scheduler / CI / pipeline) compile unchanged and stay unattributed.
    expect(orchestrator).toMatch(/triggeredByUserId:\s*string\s*=\s*''/)
  })

  it('stores triggeredByUserId on the RunningTest', () => {
    // The runningTest object literal carries the field alongside userId.
    const objAt = orchestrator.indexOf('runningTests.set(runId, runningTest)')
    const objStart = orchestrator.lastIndexOf('const runningTest', objAt)
    const block = orchestrator.slice(objStart, objAt)
    expect(block).toMatch(/triggeredByUserId,/)
  })

  it('threads triggeredByUserId into the RunMetrics materialize at finalize', () => {
    // RunMetrics is the durable source S4 rebuilds byUser from — the id
    // must reach the materialize call, keyed off the RunningTest.
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    const block = orchestrator.slice(metricsAt, metricsAt + 900)
    expect(block).toMatch(/triggeredByUserId:\s*runningTest\.triggeredByUserId/)
  })

  // Whitespace-tolerant matcher for the specific finalize TestRun write —
  // `runRepo.updateRunStatus(runningTest.id, { triggeredByUserId: ... })`.
  // Only this write targets `triggeredByUserId`, so it's unambiguous among
  // the orchestrator's several `updateRunStatus` calls.
  const TESTRUN_WRITE =
    /runRepo\.updateRunStatus\(runningTest\.id,\s*\{\s*triggeredByUserId:\s*runningTest\.triggeredByUserId/

  it('persists triggeredByUserId onto the TestRun at finalize, gated on presence', () => {
    // Gated so an automated run (empty id) writes nothing and the field
    // stays absent (→ `system` in S4), rather than persisting ''.
    expect(orchestrator).toMatch(/if\s*\(runningTest\.triggeredByUserId\)\s*\{/)
    expect(orchestrator).toMatch(TESTRUN_WRITE)
  })

  it('does both persistence writes inside the run-level finally', () => {
    // The finally is anchored by its `endRunTrace(trace, ...)`; both the
    // TestRun write and the RunMetrics materialize follow it.
    const finallyAnchor = orchestrator.indexOf('observability.endRunTrace(trace,')
    const testRunWriteAt = orchestrator.search(TESTRUN_WRITE)
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    expect(finallyAnchor).toBeGreaterThan(-1)
    expect(testRunWriteAt).toBeGreaterThan(finallyAnchor)
    expect(metricsAt).toBeGreaterThan(finallyAnchor)
  })
})
