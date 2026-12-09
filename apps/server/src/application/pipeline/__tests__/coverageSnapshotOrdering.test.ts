/**
 * Pipeline-ordering guard: the Test Coverage snapshot
 * is written at finalize AFTER `materializeRunMetrics`.
 *
 * The snapshot must run after the run's RunMetrics materialize so the
 * figures reflect this run's outcome. The snapshot reads live coverage
 * at call time (proven in
 * `application/testReporting/coverage/__tests__/candidateCoverageSnapshot.test.ts`), so the
 * load-bearing correctness property is "called at finalize, after the
 * reporter has written this run's TestExecutions." This source-order
 * guard locks the documented finalize sequencing so a future refactor
 * can't silently move the snapshot write before the metrics rollup.
 *
 * Code-inspection style mirrors `allRowsUnifiedSource.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '../orchestrator.ts'), 'utf-8')

describe('Test Coverage snapshot finalize ordering', () => {
  it('writes the snapshot after materializeRunMetrics', () => {
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    const snapshotAt = orchestrator.indexOf('await writeCandidateCoverageSnapshot({')
    expect(metricsAt).toBeGreaterThan(-1)
    expect(snapshotAt).toBeGreaterThan(-1)
    // The snapshot call must appear after the metrics materialize call.
    expect(snapshotAt).toBeGreaterThan(metricsAt)
  })

  it('threads the best-effort logger into the snapshot write', () => {
    // The writer must receive a `log` so its swallow-on-failure path is
    // observable (and never throws into the run pipeline).
    const block = orchestrator.slice(
      orchestrator.indexOf('await writeCandidateCoverageSnapshot({'),
      orchestrator.indexOf('await writeCandidateCoverageSnapshot({') + 400,
    )
    expect(block).toMatch(/log:\s*\(level, msg(, \.\.\.rest)?\) =>/)
  })
})

describe('Requirements coverage snapshot finalize ordering', () => {
  it('writes the issue snapshot after materializeRunMetrics', () => {
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    const issueAt = orchestrator.indexOf('await writeIssueCoverageSnapshot({')
    expect(metricsAt).toBeGreaterThan(-1)
    expect(issueAt).toBeGreaterThan(-1)
    expect(issueAt).toBeGreaterThan(metricsAt)
  })

  it('writes the issue snapshot beside the candidate snapshot, from the same captured time', () => {
    // Both snapshots must observe ONE finalized state — same `capturedAt`
    // — so the two trends never disagree about the run's outcome. The
    // guard: a single `coverageCapturedAt` is minted once, then passed to
    // both writes, and the issue write follows the candidate write.
    const capturedDecl = orchestrator.indexOf('const coverageCapturedAt = new Date()')
    const candidateAt = orchestrator.indexOf('await writeCandidateCoverageSnapshot({')
    const issueAt = orchestrator.indexOf('await writeIssueCoverageSnapshot({')
    expect(capturedDecl).toBeGreaterThan(-1)
    expect(capturedDecl).toBeLessThan(candidateAt)
    expect(issueAt).toBeGreaterThan(candidateAt)
    // Both writes reference the shared capture time.
    const candidateBlock = orchestrator.slice(candidateAt, candidateAt + 400)
    const issueBlock = orchestrator.slice(issueAt, issueAt + 400)
    expect(candidateBlock).toMatch(/capturedAt:\s*coverageCapturedAt/)
    expect(issueBlock).toMatch(/capturedAt:\s*coverageCapturedAt/)
  })

  it('threads the best-effort logger into the issue snapshot write', () => {
    const block = orchestrator.slice(
      orchestrator.indexOf('await writeIssueCoverageSnapshot({'),
      orchestrator.indexOf('await writeIssueCoverageSnapshot({') + 400,
    )
    expect(block).toMatch(/log:\s*\(level, msg(, \.\.\.rest)?\) =>/)
  })
})

describe('BI rollup finalize placement', () => {
  // Generation-only / plan-only / resume-all-green runs `return` from the
  // `scriptCount === 0` early exit, which is inside the run's try — so it
  // still hits the `finally`, but it skipped the main-body BI rollup,
  // leaving those runs with no `bi.runMetrics` doc. The rollup moved into
  // the `finally` to fire on every completion path. These source-order
  // guards (matching this file's inspection style) lock that placement so
  // a refactor can't silently push it back ahead of the early return.
  it('materializes runMetrics inside the run-level finally', () => {
    // The run-level finally is anchored by its `endRunTrace(trace, ...)`.
    const finallyAnchor = orchestrator.indexOf('observability.endRunTrace(trace,')
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    expect(finallyAnchor).toBeGreaterThan(-1)
    expect(metricsAt).toBeGreaterThan(finallyAnchor)
  })

  it('materializes exactly once — moved, not duplicated', () => {
    const calls = orchestrator.split('await materializeRunMetrics({').length - 1
    expect(calls).toBe(1)
  })

  it('runs the rollup before usage accounting (which reads RunMetrics.totalCostCents)', () => {
    const metricsAt = orchestrator.indexOf('await materializeRunMetrics({')
    const usageAt = orchestrator.indexOf('await entitlement().recordRunSpend({')
    expect(metricsAt).toBeGreaterThan(-1)
    expect(usageAt).toBeGreaterThan(metricsAt)
  })
})

describe('late charge lookups finalize placement', () => {
  // A lookup adds a charge to a run's RunMetrics and to the organization's
  // spend. Queued after usage accounting, it can only ever find a run whose
  // cost is saved and billed, so a charge never lands while either write is
  // in progress. Queued earlier, recordRunSpend could read a total that
  // already includes a charge and the lookup would add it a second time.
  it('queues the lookups after usage accounting', () => {
    const usageAt = orchestrator.indexOf('await entitlement().recordRunSpend({')
    const lookupsAt = orchestrator.indexOf('await queueCallChargeLookups({')
    expect(usageAt).toBeGreaterThan(-1)
    expect(lookupsAt).toBeGreaterThan(usageAt)
  })

  it('queues them in one place', () => {
    expect(orchestrator.split('await queueCallChargeLookups({').length - 1).toBe(1)
  })
})
