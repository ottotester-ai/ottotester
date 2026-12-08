/**
 * The main run's line for a test that failed. Driving the whole
 * `executeTestRun` needs a browser and an app, so the lookup the run does
 * is `failedRunLine`, tested here with values; and a source guard checks
 * the run's ✗ line calls it with both of the run's test lists and the same
 * maps the health write uses, in the style of
 * `setupStepSummaryWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { failedRunLine, planStepsForResult } from '../runLogLines.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const orchestrator = fs.readFileSync(path.resolve(here, '..', 'orchestrator.ts'), 'utf-8')

const runDir = path.join(os.tmpdir(), 'no-such-run')
const noMaps = { replayScriptIdByName: new Map<string, string>(), testNameToId: new Map<string, string>(), runDir }

const loans = { _id: 'tc-loans', testScriptId: 'sc-loans', mcpSteps: [{ perform: 'Open the loans page' }, { perform: 'Pick "Returned" in Status' }] }
const failed = { name: 'Filter loans by date', status: 'failed' as const, failedStep: 'Pick "Returned" in Status', failureKind: 'selector-not-found' as const }

describe('failedRunLine', () => {
  it("names the failed test's plan step, by its number and words, and a fixed reason", () => {
    const maps = { ...noMaps, testNameToId: new Map([['Filter loans by date', 'tc-loans']]) }
    expect(failedRunLine(failed, [loans], maps)).toBe(
      'run · failed · test: Filter loans by date · step 2: Pick "Returned" in Status · ' +
      "the step's element never appeared · look at step 2 in the app, then edit the step or the test")
  })

  it('finds a replayed test by its script, so a suite or replay keeps its plan step', () => {
    const maps = { ...noMaps, replayScriptIdByName: new Map([['Filter loans by date', 'sc-loans']]) }
    expect(failedRunLine(failed, [loans], maps)).toContain('step 2: Pick "Returned" in Status')
  })

  it("names no script text when the test's plan isn't found", () => {
    const line = failedRunLine({ ...failed, failedStep: 'Type "pw-8812-secret" into Password' }, [loans], noMaps)
    expect(line).toBe(
      "run · failed · test: Filter loans by date · a step of this test (its plan wasn't found) · " +
      "the step's element never appeared · look at the step in the app, then edit the step or the test")
  })

  it('is nothing for a test that passed', () => {
    expect(failedRunLine({ name: 'Add a shelf', status: 'passed' }, [loans], noMaps)).toBeUndefined()
  })
})

describe('planStepsForResult, for two tests that share a title', () => {
  const a = { _id: 'tc-a', testScriptId: 'sc-a', mcpSteps: [{ perform: 'Open shelves A' }] }
  const b = { _id: 'tc-b', testScriptId: 'sc-b', mcpSteps: [{ perform: 'Open shelves B' }] }

  it("goes by the test id in the result's spec header first", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'))
    try {
      fs.mkdirSync(path.join(dir, 'tests'))
      // The name maps say A; the spec's own header says B.
      fs.writeFileSync(path.join(dir, 'tests', 'add-a-shelf.spec.ts'), ensureProvenanceHeader("test('Add a shelf', async () => {})\n", 'tc-b'))
      const maps = { replayScriptIdByName: new Map<string, string>(), testNameToId: new Map([['Add a shelf', 'tc-a']]), runDir: dir }
      expect(planStepsForResult({ name: 'Add a shelf', file: path.join(dir, 'tests', 'add-a-shelf.spec.ts') }, [a, b], maps)).toEqual(b.mcpSteps)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('then by its spec file, before its title', () => {
    const maps = {
      ...noMaps,
      replayScriptIdByName: new Map([['Add a shelf', 'sc-a']]),
      scriptIdByKey: new Map([[resultKeyOf('tests/add-a-shelf-2.spec.ts', 'Add a shelf'), 'sc-b']]),
    }
    expect(planStepsForResult({ name: 'Add a shelf', file: path.join(runDir, 'tests', 'add-a-shelf-2.spec.ts') }, [a, b], maps)).toEqual(b.mcpSteps)
  })
})

describe("the run's ✗ line", () => {
  it("is followed by failedRunLine's line, with both test lists and the health write's maps", () => {
    const at = orchestrator.indexOf("`${result.status === 'passed' ? '✓' : '✗'} ${result.name}")
    expect(at).toBeGreaterThan(-1)
    const after = orchestrator.slice(at, at + 600)
    expect(after).toMatch(/const failedLine = failedRunLine\(result, testsForLines, lineMaps\)/)
    expect(after).toMatch(/if \(failedLine\) log\(progress, 'warn', failedLine\)/)
    expect(orchestrator).toMatch(/const testsForLines = \[\.\.\.new Map\(\[\.\.\.mcpTestCases, \.\.\.executeTestCases\]/)
    expect(orchestrator).toMatch(/const lineMaps = \{ replayScriptIdByName, testNameToId, runDir, scriptIdByKey: replayScriptIdByKey \}/)
  })
})
