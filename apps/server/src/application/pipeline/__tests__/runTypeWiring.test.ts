/**
 * Source guards for the run's kind, `runType`.
 *
 * The Runs list names a run by the `runType` its record carries, and
 * Reports counts it by the `runType` on its analytics records. The two
 * agree only if both come from one value, worked out once by the rule a
 * request that names no tests plans and writes them. Driving the whole
 * pipeline needs a browser and an app, so these read the source, in the
 * style of `plannedTestCountsWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

describe("the run's kind", () => {
  it('is worked out once, from the rule that a request naming no tests plans and writes them', () => {
    expect(orchestrator).toContain('const isAiMode = !request.testCaseIds?.length')
    expect(orchestrator).toContain("const runType: RunType = isAiMode ? 'discovery' : 'replay'")
    expect(orchestrator.split("isAiMode ? 'discovery' : 'replay'")).toHaveLength(2)
  })

  it('is saved on the run before any setup step, so a run that fails in setup still has it', () => {
    const body = orchestrator.slice(orchestrator.indexOf('async function executeTestRun('))
    const stamp = body.indexOf('runRepo.updateRunStatus(runningTest.id, { runType })')
    const firstWait = body.search(/\bawait\b/)
    expect(stamp).toBeGreaterThan(0)
    expect(stamp).toBeLessThan(firstWait)
  })

  it('is the value every analytics record carries', () => {
    // No record works it out again inline; the one declaration above is
    // the only place `isAiMode` meets `runType`.
    expect(orchestrator).not.toMatch(/runType: (?!RunType =)[^,\n]*isAiMode/)
    expect(orchestrator.split('runType,').length - 1).toBeGreaterThanOrEqual(10)
  })
})
