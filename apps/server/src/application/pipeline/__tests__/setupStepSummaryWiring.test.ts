/**
 * Source guards for how a run's summary is built and read when a sign-in
 * or seed step is among its results.
 *
 * `summarizeResults` leaves setup steps out of the counts and counts a
 * failed one in `setupFailed`; its own tests pin that. What they cannot
 * pin is that every place a run's summary is made calls it, and that the
 * run-failed and run-completed alerts read `setupFailed` too. A hand-built
 * summary left in one of those places would count the sign-in step as a
 * test again, and
 * an alert gated on `failed` alone would stay silent for a run whose
 * sign-in failed. Driving the whole `executeTestRun` needs a browser and
 * an app, so these read the source, in the style of
 * `triggeredByUserIdFinalize.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { generationFailedSentence, runSummaryHasFailure } from '@ottotester/shared-types'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(resolve(here, '..', '..', '..', rel), 'utf-8')

const orchestrator = src('application/pipeline/orchestrator.ts')

/** A summary counted by hand from results, the shape the builder replaced. */
const HAND_COUNTED = /summary = \{[^}]*results\.filter\(/

describe('every run summary goes through summarizeResults', () => {
  it.each([
    'application/pipeline/orchestrator.ts',
    'application/pipeline/healRunner.ts',
    'application/pipeline/multiRowRunner.ts',
  ])('%s builds no summary by hand', (file) => {
    const code = src(file)
    expect(code).not.toMatch(HAND_COUNTED)
    expect(code).toMatch(/progress\.summary = summarizeResults\(progress\.results/)
  })

  it.each([
    'application/runs/launchRun.ts',
    'application/runs/dispatchPipelineRun.ts',
    'application/ci/triggerDispatcher.ts',
    'application/scheduling/dispatcher.ts',
    'routes/v1/runs.ts',
  ])('%s saves the summary rebuilt from the run results', (file) => {
    // Rebuilt from the in-memory results, which still carry each result's
    // spec file, so the saved summary leaves setup steps out too.
    const code = src(file)
    expect(code).toMatch(/dedupeAndWarn\(progress\.results/)
    expect(code).toMatch(/summarizeResults\(dedupedResults, progress\.summary\)/)
  })
})

/** The run-failed alert sent from the run's summary, after its tests ran.
 * The connection limit sends its own, with its reason, earlier in the file. */
const summaryAlertAt = orchestrator.indexOf("eventType: 'run.failed',", orchestrator.indexOf('if (runSummaryHasFailure(summary)'))

describe('the run-failed alert', () => {
  const alertAt = summaryAlertAt
  const gate = orchestrator.lastIndexOf('if (', alertAt)

  it('fires on a failed setup step, not only on a failed test', () => {
    expect(alertAt).toBeGreaterThan(-1)
    // A run the connection limit failed has sent its own run.failed.
    expect(orchestrator.slice(gate, gate + 80)).toMatch(/^if \(runSummaryHasFailure\(summary\) && !connectionLimitFailed\)/)
  })

  it('tells the renderers how many setup steps failed', () => {
    expect(orchestrator.slice(alertAt, alertAt + 400)).toMatch(/setupFailedCount: summary\.setupFailed/)
  })
})

describe('the run-completed alert', () => {
  // Fires on every finished run, beside run.failed. Without the count its
  // renderers would say "0 failed" for a run whose sign-in failed.
  const alertAt = orchestrator.indexOf("eventType: 'run.completed',")

  it('tells the renderers how many setup steps failed', () => {
    expect(alertAt).toBeGreaterThan(-1)
    expect(orchestrator.slice(alertAt, alertAt + 700)).toMatch(/setupFailedCount: summary\.setupFailed/)
    // One helper sends it, and the run's normal end calls it.
    expect(orchestrator).toMatch(/await notifyRunCompleted\(issues\)/)
  })
})

// Tests the generator could not write never ran. The alerts say how many,
// and the count does not make a run fail.
describe('tests that were not written', () => {
  it('reach both run alerts as a count', () => {
    const failedAt = summaryAlertAt
    const completedAt = orchestrator.indexOf("eventType: 'run.completed',")
    expect(orchestrator.slice(failedAt, failedAt + 600)).toMatch(/generationFailedCount: summary\.generationFailed/)
    expect(orchestrator.slice(completedAt, completedAt + 1000)).toMatch(/generationFailedCount: summary\.generationFailed/)
  })

  it('reach the crash alert as a count', () => {
    const crashAt = orchestrator.indexOf("severity: 'critical',")
    expect(crashAt).toBeGreaterThan(-1)
    expect(orchestrator.slice(crashAt, crashAt + 400)).toMatch(/generationFailedCount: generationFailures\.length/)
  })

  it('are counted while the tests run, so the healer has a count to keep', () => {
    // Both rebuilds during the run pass the count in. The healer passes on
    // the summary it is given, so without these it would keep nothing.
    // The last count is the one the save makes (`savedCounts`), so the
    // final line and the saved run agree.
    const during = orchestrator.match(/progress\.summary = (summarizeResults|savedCounts)\(progress\.results, \{ generationFailed: generationFailures\.length \}\)/g) ?? []
    expect(during.length).toBeGreaterThanOrEqual(3)
    expect(orchestrator).toContain('progress.summary = savedCounts(progress.results, { generationFailed: generationFailures.length })')
    expect(orchestrator).not.toMatch(/progress\.summary = summarizeResults\(progress\.results\)/)
  })

  it('send the run-completed alert from both early exits, where nothing ran', () => {
    // A run that wrote none of its tests, and a run that only writes tests,
    // stop before the main alert. Each still says how many weren't written.
    // Sent once the run's end is saved.
    const exits = orchestrator.split('generationFailed: generationFailures.length,\n      }\n      onProgress(progress)')
    expect(exits.length).toBe(3)
    for (const after of exits.slice(1)) {
      expect(after.slice(0, 300)).toMatch(/if \(generationFailures\.length > 0[^)]*\) afterSave\.push\(\(\) => notifyRunCompleted\(\)\)\s*\n\s*return/)
    }
  })

  it('do not make a run fail', () => {
    expect(runSummaryHasFailure({ failed: 0, generationFailed: 3 } as never)).toBe(false)
    expect(runSummaryHasFailure({ failed: 1, generationFailed: 3 } as never)).toBe(true)
  })

  it('are said in one sentence, or none when every test was written', () => {
    expect(generationFailedSentence(1)).toBe('1 test was not written, so it did not run.')
    expect(generationFailedSentence(3)).toBe('3 tests were not written, so they did not run.')
    expect(generationFailedSentence(0)).toBeNull()
    expect(generationFailedSentence(undefined)).toBeNull()
  })
})
