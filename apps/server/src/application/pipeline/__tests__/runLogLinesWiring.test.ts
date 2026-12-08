/**
 * The main run's line for a test that failed. Driving the whole
 * `executeTestRun` needs a browser and an app, so the lookup the run does
 * is `failedRunLine`, tested here with values; and a source guard checks
 * the run's ✗ line calls it with the run's tests and logs what it returns,
 * in the style of `setupStepSummaryWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { failedRunLine, planStepsForResult } from '../runLogLines.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'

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
      tests, undefined,
    )).toBe(
      'run · failed · test: Filter loans by date · step 2: Pick "Returned" in Status · ' +
      "the step's element never appeared · look at step 2 in the app, then edit the step or the test")
  })

  it("finds the plan by the test's own name, not another test's", () => {
    expect(failedRunLine({ name: 'Add a shelf', status: 'failed', failedStep: 'Pick "Returned" in Status', failureKind: 'timeout' }, tests, undefined))
      .toBe('run · error · test: Add a shelf · a step not in the plan · the test ran out of time · look at what the step waits for in the app')
  })

  it('is nothing for a test that passed', () => {
    expect(failedRunLine({ name: 'Add a shelf', status: 'passed' }, tests, undefined)).toBeUndefined()
  })
})

describe('planStepsForResult, for two tests that share a title', () => {
  const twins = [
    { _id: 'tc-a', name: 'Add a shelf', file: 'tests/add-a-shelf.spec.ts', mcpSteps: [{ perform: 'Open shelves A' }] },
    { _id: 'tc-b', name: 'Add a shelf', file: 'tests/add-a-shelf-2.spec.ts', mcpSteps: [{ perform: 'Open shelves B' }] },
  ]

  it("goes by the test id in the result's spec header first", () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'))
    try {
      fs.mkdirSync(path.join(runDir, 'tests'))
      // The header names B, though the file is A's.
      fs.writeFileSync(path.join(runDir, 'tests', 'add-a-shelf.spec.ts'), ensureProvenanceHeader("test('Add a shelf', async () => {})\n", 'tc-b'))
      expect(planStepsForResult({ name: 'Add a shelf', file: path.join(runDir, 'tests', 'add-a-shelf.spec.ts') }, twins, runDir)).toEqual([{ perform: 'Open shelves B' }])
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('then by the spec file and title', () => {
    const runDir = path.join(os.tmpdir(), 'no-such-run')
    expect(planStepsForResult({ name: 'Add a shelf', file: path.join(runDir, 'tests', 'add-a-shelf-2.spec.ts') }, twins, runDir)).toEqual([{ perform: 'Open shelves B' }])
  })

  it('and by the title alone only when one test has it', () => {
    expect(planStepsForResult({ name: 'Add a shelf' }, twins, undefined)).toBeUndefined()
    expect(planStepsForResult({ name: 'Add a shelf' }, [twins[0]!], undefined)).toEqual([{ perform: 'Open shelves A' }])
  })
})

describe("the run's ✗ line", () => {
  it("is followed by failedRunLine's line, with the run's tests", () => {
    const at = orchestrator.indexOf("`${result.status === 'passed' ? '✓' : '✗'} ${result.name}")
    expect(at).toBeGreaterThan(-1)
    const after = orchestrator.slice(at, at + 600)
    expect(after).toMatch(/const failedLine = failedRunLine\(result, mcpTestCases, runDir\)/)
    expect(after).toMatch(/if \(failedLine\) log\(progress, 'warn', failedLine\)/)
  })
})
