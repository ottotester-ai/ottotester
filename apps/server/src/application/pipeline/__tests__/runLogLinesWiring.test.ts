/**
 * The main run's line for a test that failed (#92). Driving the whole
 * `executeTestRun` needs a browser and an app, so the lookup the run does
 * is `failedRunLine`, tested here with values; and a source guard checks
 * the run's ✗ line calls it with the run's tests and logs what it returns,
 * in the style of `setupStepSummaryWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import { failedRunLine } from '../runLogLines.js'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

const tests = [
  { name: 'Add a shelf', mcpSteps: [{ perform: 'Open the shelves page' }] },
  { name: 'Filter loans by date', mcpSteps: [{ perform: 'Open the loans page' }, { perform: 'Pick "Returned" in Status' }] },
]

describe('failedRunLine', () => {
  it("names the failed test's plan step, by its number and words, and a fixed reason", () => {
    expect(failedRunLine(
      { name: 'Filter loans by date', status: 'failed', failedStep: 'Pick "Returned" in Status', failureKind: 'selector-not-found', error: 'Expected s3cret' } as never,
      tests,
    )).toBe(
      'run · failed · test: Filter loans by date · step 2: Pick "Returned" in Status · ' +
      "the step's element never appeared · look at step 2 in the app, then edit the step or the test")
  })

  it("finds the plan by the test's own name, not another test's", () => {
    expect(failedRunLine({ name: 'Add a shelf', status: 'failed', failedStep: 'Pick "Returned" in Status', failureKind: 'timeout' }, tests))
      .toBe('run · error · test: Add a shelf · a step not in the plan · the test ran out of time · look at what the step waits for in the app')
  })

  it('is nothing for a test that passed', () => {
    expect(failedRunLine({ name: 'Add a shelf', status: 'passed' }, tests)).toBeUndefined()
  })
})

describe("the run's ✗ line", () => {
  it("is followed by failedRunLine's line, with the run's tests", () => {
    const at = orchestrator.indexOf("`${result.status === 'passed' ? '✓' : '✗'} ${result.name}")
    expect(at).toBeGreaterThan(-1)
    const after = orchestrator.slice(at, at + 600)
    expect(after).toMatch(/const failedLine = failedRunLine\(result, mcpTestCases\)/)
    expect(after).toMatch(/if \(failedLine\) log\(progress, 'warn', failedLine\)/)
  })
})
