/**
 * Source guards: a run whose test code went over the connection limit
 * (`TEST_CONNECTIONS_PER_SECOND`) ends failed, with the fixed reason,
 * wherever it would otherwise end as completed. The count is read from
 * the run's own user (`connectionsRefused`, proven in the fence's
 * container test) before that user is released. Nothing drives the whole
 * run in a test yet, so these read the source, in the style of
 * `setupBlockedResumeWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

describe('a run over the connection limit', () => {
  it('is checked right after each place a run is marked completed', () => {
    const sites = [
      // Every path says its stopped line after its test counts.
      "progress.status = runningTest.cancelled ? 'cancelled' : 'completed'\n      await failIfConnectionsRefused(false)",
      "progress.status = 'completed'\n      await failIfConnectionsRefused(false)",
      "progress.status = loadFailure ? 'failed' : 'completed'\n    await failIfConnectionsRefused(false)",
    ]
    for (const site of sites) expect(orchestrator).toContain(site)
    expect([...orchestrator.matchAll(/await failIfConnectionsRefused\((false)?\)/g)]).toHaveLength(3)
    // No other place marks a run completed.
    expect([...orchestrator.matchAll(/progress\.status = [^\n]*'completed'/g)]).toHaveLength(3)
  })

  it('reads the count before the run user is released, which removes it', () => {
    const helper = orchestrator.indexOf('const failIfConnectionsRefused = async')
    expect(helper).toBeGreaterThan(orchestrator.indexOf('const runUser = await reserveRunUser()'))
    expect(orchestrator.lastIndexOf('await failIfConnectionsRefused(')).toBeLessThan(orchestrator.indexOf('await runUser.release()'))
  })

  const helper = () => {
    const from = orchestrator.slice(orchestrator.indexOf('const failIfConnectionsRefused = async'))
    return from.slice(0, from.indexOf('\n  }\n'))
  }

  it('fails the run with the fixed reason, saved on the run, and keeps the test results', () => {
    const body = helper()
    expect(body).toContain("if (progress.status !== 'completed' && !alreadyFailed) return")
    expect(body).toContain('const refused = await runUser.connectionsRefused()')
    expect(body).toContain('reason = CONNECTION_LIMIT_REASON')
    expect(body).toContain("progress.status = 'failed'")
    expect(body).toContain('progress.errorReason = reason')
    expect(body).toContain('runRepo.updateRunStatus(runningTest.id, { errorReason: reason })')
    expect(body).not.toContain('progress.results')
  })

  it("fails the run, with its own reason, when the count can't be read", () => {
    const body = helper()
    const caught = body.indexOf('} catch (err) {')
    expect(caught).toBeGreaterThan(body.indexOf('runUser.connectionsRefused()'))
    const handler = body.slice(caught, body.indexOf("progress.status = 'failed'"))
    expect(handler).toContain('reason = CONNECTION_LIMIT_UNCHECKED_REASON')
    // Its only early return is for a run that already failed, which keeps
    // its own reason. A completed run falls through to the failure below.
    expect([...handler.matchAll(/return/g)]).toHaveLength(1)
    const kept = handler.indexOf('if (alreadyFailed) {')
    expect(kept).toBeGreaterThan(0)
    expect(handler.indexOf('return', kept)).toBeLessThan(handler.indexOf('reason = CONNECTION_LIMIT_UNCHECKED_REASON'))
  })

  it('saves the limit reason over a load failure, which is still logged', () => {
    const block = orchestrator.slice(orchestrator.indexOf('    if (loadFailure) {'))
    const logged = block.indexOf('Run could not execute its tests')
    const guarded = block.indexOf('if (!connectionLimitFailed) {')
    expect(logged).toBeGreaterThan(0)
    expect(guarded).toBeGreaterThan(logged)
    expect(block.indexOf('maskForRunLog(loadFailure.operatorMessage, runningTest)')).toBeGreaterThan(guarded)
    expect(block.indexOf('progress.errorReason = errorReason')).toBeGreaterThan(guarded)
    expect(block.indexOf('getErrorReporter().captureException')).toBeGreaterThan(guarded)
  })

  it('sends run.failed with the reason, and never run.completed or a second run.failed', () => {
    const body = helper()
    expect(body).toContain("eventType: 'run.failed'")
    expect(body).toContain('errorMessage: reason')
    expect(orchestrator).toContain('if (generationFailures.length > 0 && !connectionLimitFailed) afterSave.push(() => notifyRunCompleted())')
    expect(orchestrator).toContain('if (!connectionLimitFailed) await notifyRunCompleted(issues)')
    expect(orchestrator).toContain('if (runSummaryHasFailure(summary) && !connectionLimitFailed) {')
    // The other early exit sends run.completed only for a completed run.
    expect(orchestrator).toContain("if (generationFailures.length > 0 && progress.status === 'completed') afterSave.push(() => notifyRunCompleted())")
    // Each is sent once the run's end is saved.
    expect([...orchestrator.matchAll(/notifyRunCompleted\((issues)?\)/g)]).toHaveLength(3)
  })

  it('ends the run with its stopped line, after its counts on every path', () => {
    expect(orchestrator).toMatch(/progress\.errorReason = reason\s*if \(sayStopped\) logRunLine\([^\n]*runStoppedParts\(reason\)\)/)
    // By the run's status, so a load failure ends the same way.
    expect(orchestrator).toMatch(/sayFinalCounts\(\)\n\s*if \(stoppedOn\) logRunStopped\(progress, stoppedOn\.err\)\n\s*else if \(progress\.status === 'failed'\) logRunLine\(sayLine, 'error', runStoppedParts\(progress\.errorReason\)\)/)
    // Every path ends there, once, after the Git save.
    expect([...orchestrator.matchAll(/await endRun\(\)/g)]).toHaveLength(1)
  })
})
