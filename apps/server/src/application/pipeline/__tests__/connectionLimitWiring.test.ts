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
      "progress.status = runningTest.cancelled ? 'cancelled' : 'completed'\n      await failIfConnectionsRefused()",
      "progress.status = 'completed'\n      await failIfConnectionsRefused()",
      "progress.status = loadFailure ? 'failed' : 'completed'\n    await failIfConnectionsRefused()",
    ]
    for (const site of sites) expect(orchestrator).toContain(site)
    expect([...orchestrator.matchAll(/await failIfConnectionsRefused\(\)/g)]).toHaveLength(3)
    // No other place marks a run completed.
    expect([...orchestrator.matchAll(/progress\.status = [^\n]*'completed'/g)]).toHaveLength(3)
  })

  it('reads the count before the run user is released, which removes it', () => {
    const helper = orchestrator.indexOf('const failIfConnectionsRefused = async')
    expect(helper).toBeGreaterThan(orchestrator.indexOf('const runUser = await reserveRunUser()'))
    expect(orchestrator.lastIndexOf('await failIfConnectionsRefused()')).toBeLessThan(orchestrator.indexOf('await runUser.release()'))
  })

  it('fails the run with the fixed reason, saved on the run, and keeps the test results', () => {
    const helper = orchestrator.slice(orchestrator.indexOf('const failIfConnectionsRefused = async'))
    const body = helper.slice(0, helper.indexOf('\n  }\n'))
    expect(body).toContain("if (progress.status !== 'completed') return")
    expect(body).toContain('refused = await runUser.connectionsRefused()')
    expect(body).toContain("progress.status = 'failed'")
    expect(body).toContain('progress.errorReason = CONNECTION_LIMIT_REASON')
    expect(body).toContain('runRepo.updateRunStatus(runningTest.id, { errorReason: CONNECTION_LIMIT_REASON })')
    expect(body).not.toContain('progress.results')
  })
})
