/**
 * Pipeline-ordering guard: a test's console and network counts are worked
 * out once after the run, then again after each heal check for the
 * results that check saved.
 *
 * A heal check re-runs tests, and each re-run writes fresh traces and a
 * fresh test result. Counts worked out only before the heal loop describe
 * a run that is no longer the test's latest. Counts worked out for every
 * test clear the good counts of tests a check never re-ran, because the
 * first pass deleted their traces. And counts worked out once the whole
 * loop ends miss a check whose traces the next check overwrote. So the
 * orchestrator hands its count to the heal loop as `onCheckFinished`,
 * which runs it after each check for every result that check saved. The
 * heal loop's side is covered in `healRunner.checkPass.test.ts`, and the
 * `runPass` filter in `issuesSummaryComputation.test.ts`.
 *
 * A run that uses every row of its Set runs each later row in a pass of
 * its own, which saves that row's results apart. The orchestrator hands
 * the same count to the row runner as `onRowPassFinished`, which runs it
 * after each row's pass for that row's results alone, before the run's
 * files are uploaded. The row runner's side is in `multiRowRunner.test.ts`
 * and the row filter in `issuesSummaryComputation.test.ts`.
 *
 * Code-inspection style mirrors `coverageSnapshotOrdering.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '../orchestrator.ts'), 'utf-8')

const FIRST_PASS = 'await computeRunIssues()'
const HEAL_LOOP = 'const healResult = await runHealLoop({'
const AFTER_EACH_CHECK = 'onCheckFinished: computeRunIssues,'
const ROW_RUNNER = 'const rowReports = await runMultiRowExecution({'
const AFTER_EACH_ROW = 'onRowPassFinished: dataRowIndex => computeRunIssues(undefined, dataRowIndex),'

describe('issue counts around the heal loop', () => {
  it('works the counts out for the whole run before the heal loop', () => {
    const firstAt = orchestrator.indexOf(FIRST_PASS)
    const healAt = orchestrator.indexOf(HEAL_LOOP)
    expect(firstAt).toBeGreaterThan(-1)
    expect(healAt).toBeGreaterThan(-1)
    expect(firstAt).toBeLessThan(healAt)
  })

  it('hands the count to the heal loop, to run after each check', () => {
    const healAt = orchestrator.indexOf(HEAL_LOOP)
    const call = orchestrator.slice(healAt, orchestrator.indexOf('allVerifiedHeals = healResult.verifiedHeals', healAt))
    expect(call).toContain(AFTER_EACH_CHECK)
  })

  it("hands the count to the row runner, to run after each later row's pass", () => {
    const rowsAt = orchestrator.indexOf(ROW_RUNNER)
    expect(rowsAt).toBeGreaterThan(orchestrator.indexOf(HEAL_LOOP))
    const call = orchestrator.slice(rowsAt, orchestrator.indexOf('log: (level', rowsAt))
    expect(call).toContain(AFTER_EACH_ROW)
  })

  it('has no other pass', () => {
    expect(orchestrator.split('await computeRunIssues(').length - 1).toBe(1)
    expect(orchestrator.split('computeRunIssues').length - 1).toBe(4)
    expect(orchestrator.split('await computeIssuesSummaryForRun(').length - 1).toBe(1)
  })

  it("hands the check's pass, or the row, through to the count", () => {
    const start = orchestrator.indexOf('const computeRunIssues = async (runPass?: string, dataRowIndex?: number)')
    expect(start).toBeGreaterThan(-1)
    const block = orchestrator.slice(start, orchestrator.indexOf(FIRST_PASS))
    expect(block).toContain('await computeIssuesSummaryForRun({')
    expect(block).toContain('...(runPass ? { runPass } : {})')
    expect(block).toContain('...(dataRowIndex !== undefined ? { dataRowIndex } : {})')
  })
})
