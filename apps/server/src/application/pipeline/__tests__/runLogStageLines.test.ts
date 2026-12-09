/**
 * Each stage's first and last run log lines: a stage word and a result
 * word, counts the code knows, and nothing else.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import {
  finishDoneParts,
  finishStartedParts,
  planDoneParts,
  planEndedEarlyParts,
  planStartedParts,
  repairDoneParts,
  repairStartedParts,
  reviewEdgeParts,
  runDoneParts,
  runLogLine,
  runLogWordsFor,
  runStartedParts,
  runStoppedParts,
  setupEndedParts,
  setupStartedParts,
  writeStartedParts,
  FINALIZE_FAILED_REASON,
} from '../runLogLines.js'
import { dedupeAndWarn, savedCounts, summarizeResults } from '../resultDedup.js'

describe('the stage start and end lines', () => {
  it('gives setup a start and an end, passed or not', () => {
    expect(runLogLine(setupStartedParts('librarian', 3))).toBe('setup · started · signing in first as librarian, for 3 tests')
    expect(runLogLine(setupEndedParts('Sign in as librarian', true, 2.04))).toBe('setup · done · test: Sign in as librarian · passed (2.0s)')
    expect(runLogLine(setupEndedParts('Sign in as librarian', false, 9))).toBe(
      "setup · failed · test: Sign in as librarian · didn't pass (9.0s) · the tests that need it are skipped",
    )
  })

  it('puts a fixed reason the code knows in place of the time', () => {
    const line = runLogLine(setupEndedParts('Sign in as librarian', false, 30, 'Sign in ran out of time after 30s.'))
    expect(line).toBe('setup · failed · test: Sign in as librarian · Sign in ran out of time after 30s. · the tests that need it are skipped')
  })

  it('ends a planning that stopped early', () => {
    expect(runLogLine(planEndedEarlyParts())).toBe('plan · stopped · planning ended before a plan was saved')
  })

  it('counts the plan, the writing and the run', () => {
    expect(runLogLine(planStartedParts())).toBe('plan · started · planning tests')
    expect(runLogLine(planDoneParts(1))).toBe('plan · done · planned 1 test')
    expect(runLogLine(writeStartedParts(3))).toBe('write · started · writing 3 tests')
    expect(runLogLine(runStartedParts(2))).toBe('run · started · running 2 tests')
    expect(runLogLine(runStartedParts(2, { row: 2, of: 3 }))).toBe('run · started · running 2 tests on data row 2 of 3')
    expect(runLogLine(runDoneParts({ total: 2, passed: 1, failed: 1, skipped: 0 }))).toBe('run · done · 2 tests: 1 passed, 1 failed, 0 skipped')
    expect(runLogLine(runDoneParts({ total: 1, passed: 1, failed: 0, skipped: 0 }, { row: 2, of: 3 }))).toBe(
      'run · done · data row 2 of 3 · 1 test: 1 passed, 0 failed, 0 skipped',
    )
  })

  it('counts the repair', () => {
    expect(runLogLine(repairStartedParts(2, 0))).toBe('repair · started · repairing 2 failing tests')
    expect(runLogLine(repairStartedParts(1, 1))).toBe('repair · started · repairing 1 failing test and fixing 1 cleanup')
    expect(runLogLine(repairDoneParts(1, 1))).toBe('repair · done · repaired 1 test · 1 test still failing')
    expect(runLogLine(repairDoneParts(2, 0))).toBe('repair · done · repaired 2 tests')
  })

  it('names the review that starts and ends', () => {
    expect(runLogLine(reviewEdgeParts('plan-quality', 'started'))).toBe('review · started · the plan review started')
    expect(runLogLine(reviewEdgeParts('heal-quality', 'done'))).toBe('review · done · the repair review ended')
  })

  it('ends the run with every count it saves', () => {
    expect(runLogLine(finishStartedParts())).toBe('finish · started · saving the results')
    expect(runLogLine(finishDoneParts({ total: 3, passed: 2, failed: 0, skipped: 1, generationFailed: 1, setupFailed: 2 }))).toBe(
      'finish · done · 3 tests: 2 passed, 0 failed, 1 skipped · 1 test not written · 2 setup steps failed',
    )
  })

  it('ends a run its save failed on a stopped line with a fixed reason', () => {
    expect(runLogLine(runStoppedParts(FINALIZE_FAILED_REASON))).toMatch(/^finish · stopped · The run's tests couldn't be saved at its end/)
  })

  it('gives every line its words as data', () => {
    expect(runLogWordsFor(setupEndedParts('Sign in', true, 1))).toEqual({ stage: 'setup', result: 'done', test: 'Sign in' })
    expect(runLogWordsFor(finishDoneParts({ total: 0, passed: 0, failed: 0, skipped: 0 }))).toEqual({ stage: 'finish', result: 'done' })
  })
})

describe('savedCounts', () => {
  const result = (name: string, status: 'passed' | 'failed' | 'skipped', setupStep = false) =>
    ({ id: name, name, status, setupStep, steps: [], duration: 1, category: 'crud' as const })

  it('counts a repeated result once, as the save does', () => {
    const counts = savedCounts([result('A', 'failed'), result('A', 'passed'), result('B', 'passed')])
    expect(counts).toMatchObject({ total: 2, passed: 2, failed: 0 })
  })

  it('gives the counts the run save computes from the same results', () => {
    // The save: `summarizeResults(dedupeAndWarn(progress.results), progress.summary)`.
    const results = [result('A', 'failed'), result('A', 'passed'), result('B', 'skipped'), result('Sign in', 'failed', true)]
    const prior = { generationFailed: 2 }
    expect(savedCounts(results, prior)).toEqual(summarizeResults(dedupeAndWarn(results), prior))
  })

  it('counts a failed setup step apart, and keeps the not-written count', () => {
    const counts = savedCounts([result('Sign in', 'failed', true), result('B', 'skipped')], { generationFailed: 1 })
    expect(counts).toEqual({ total: 1, passed: 0, failed: 0, skipped: 1, setupFailed: 1, generationFailed: 1 })
  })
})

describe('where the run step says it started', () => {
  const orchestrator = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'orchestrator.ts'), 'utf-8')

  it('says it when the first test begins, after the sign-in steps, and at the latest when the pass ends', () => {
    // Sign-in steps aren't reported as begun, so their setup lines come first.
    expect(orchestrator).toMatch(/onTestBegin: \(test\) => \{\n\s*sayRunStarted\(\)/)
    expect(orchestrator).toMatch(/progress\.currentTest = undefined\n\s*sayRunStarted\(\)/)
    expect([...orchestrator.matchAll(/runStartedParts\(/g)]).toHaveLength(1)
  })
})

describe('where each stage ends', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const read = (file: string) => readFileSync(resolve(here, file), 'utf-8')
  const orchestrator = read('../orchestrator.ts')

  it('says the finish stage started, once, before the counts on every path', () => {
    expect(orchestrator).toMatch(/const sayFinalCounts = \(\): void => \{\n\s*if \(finalCountsSaid\) return\n\s*finalCountsSaid = true\n\s*sayFinishStarted\(\)/)
  })

  it('says the counts before the stopped line of a run that stops on an error', () => {
    // The catch keeps what it stopped on; the run's end says both, in order.
    expect(orchestrator).toMatch(/\} catch \(err\) \{\n\s*progress\.status = 'failed'\n[\s\S]{0,400}?stoppedOn = \{ err \}/)
    expect(orchestrator).toMatch(/sayFinalCounts\(\)\n\s*if \(stoppedOn\) logRunStopped\(progress, stoppedOn\.err\)/)
  })

  it('saves and publishes the failed status of a run whose save failed at the end', () => {
    const finalize = orchestrator.slice(orchestrator.indexOf('async function finalizeRunRepo('))
    const body = finalize.slice(0, finalize.indexOf('\n}\n'))
    expect(body).toContain("progress.status = 'failed'\n      progress.errorReason = FINALIZE_FAILED_REASON")
    // The last thing it does: every caller saves the run's status from it.
    expect(body.trimEnd().endsWith('onProgress(progress)')).toBe(true)
  })

  it('ends a planning that stopped early, and starts writing before its checks leave tests out', () => {
    expect(read('../../agents/planner.ts')).toContain("if (!agentSuccess) logRunLine(log, 'warn', planEndedEarlyParts())")
    const generator = read('../../agents/generator.ts')
    expect(generator.indexOf('logRunLine(log, \'info\', writeStartedParts(writingTotal))')).toBeLessThan(generator.indexOf('generationFailedPreflight.push('))
    expect([...generator.matchAll(/writeDoneParts\([^,]+, writingTotal,/g)]).toHaveLength(2)
  })
})
